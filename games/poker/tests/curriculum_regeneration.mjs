/** Paired lesson regeneration, archive binding and direct byte-range reads. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {catalog,decodeQuality,digest,encode,projection} from '../scripts/curriculum.mjs';
import {bind} from '../packaging/street_pack.mjs';
import {tar} from '../packaging/archive.mjs';
import {publish} from '../packaging/stored.mjs';
import {damagedExamples,metadata} from './street_zip.mjs';

let ref;
for(ref of catalog()) if(ref.paired) break;
assert(ref.paired);
const result=structuredClone(ref.result);
result.gpu.setup_ms+=5;
result.flop_quality=decodeQuality(ref.result,ref.vectors);
const check=data=>projection(ref,ref.request,data);
assert(check(result).equals(ref.raw));
const {flop_quality,...profile}=result;
assert(check(profile).equals(ref.raw));
function rejected(change,expected){
  const data=structuredClone(result);
  change(data);
  assert.throws(()=>check(data),expected);
}
rejected(r=>r.gpu.iterations++,/gpu/);
rejected(r=>r.nodes[0].combos.find(h=>h.reach).action_ev[0]+=1e-10,/nodes/);
rejected(r=>r.unexpected=null,/unexpected/);
rejected(r=>r.flop_quality[0].rows.find(Boolean)[1]=.25,/flop_quality/);
rejected(r=>{
  const row=r.flop_quality[0].rows.find(Boolean);
  row[row.length-1]+=1e-10;
},/flop_quality/);
rejected(r=>r.flop_quality[0].extra=true,assert.AssertionError);
rejected(r=>delete r.flop_quality[0],/incomplete flop/);

const entry='b'.repeat(32);
const raw=encode([entry,ref.request,result]);
const record={
  info:{...ref.row.info,entry},sha256:[...Buffer.from(ref.archive,'hex')],
  flop:{sha256:[...Buffer.from(digest(raw),'hex')]}
};
const bound=bind(ref,record,raw);
assert.deepEqual(JSON.parse(bound.raw),[ref.key,ref.request,result]);
assert.equal(Buffer.from(bound.item.flop.sha256).toString('hex'),digest(bound.raw));
record.sha256[0]^=1;
assert.throws(()=>bind(ref,record,raw),/checkpoint/);

const root=mkdtempSync(join(tmpdir(),'pokerlab-zip64-'));
try{
  const names=['practice-library/practice.rri','LICENSE',...['flop','seek','rrcp'].map(ext=>'practice-library/'+ref.key+'.'+ext)];
  const inputs=names.map((file,i)=>{
    const source=join(root,String(i));
    const content=i===2?bound.raw:Buffer.from('source '+file);
    writeFileSync(source,content);
    return {file,source,checksum:digest(content),projection:i>=3?ref.row.sha256:undefined};
  });
  const zip=join(root,'mini.zip');
  await publish(zip,inputs,true);
  const packed=readFileSync(zip);
  const footer=packed.subarray(-56);
  assert.equal(footer.subarray(0,8).toString(),'RRST\x01\r\n\x1a');
  const at=Number(footer.readBigUInt64LE(8));
  const body=packed.subarray(at,at+Number(footer.readBigUInt64LE(16)));
  assert.equal(digest(body),footer.subarray(24).toString('hex'));
  const [row]=JSON.parse(body);
  assert.deepEqual(metadata(zip).get(ref.key),row);
  if(process.env.POKERLAB_BIN){
    const item={...row,rrcp:{...row.rrcp,sha256:ref.archive}};
    assert.equal(damagedExamples(process.env.POKERLAB_BIN,item),6);
  }
  assert.equal(row.projection,ref.row.sha256);
  assert.equal(row.entry,ref.key);
  for(const ext of ['seek','rrcp']){
    const {offset,length,sha256}=row[ext];
    assert.equal(digest(packed.subarray(offset,offset+length)),sha256);
    assert.equal(sha256,inputs.find(x=>x.file.endsWith('.'+ext)).checksum);
  }
  const windows=process.platform==='win32';
  const files=execFileSync(windows?tar:'unzip',windows?['-tf',zip]:['-Z1',zip],{encoding:'utf8'});
  assert.deepEqual(files.trim().split(/\r?\n/),[...names,'streets.json'].map(n=>'mini/'+n));
  const fromZip=execFileSync(windows?tar:'unzip',windows?['-xOf',zip,'mini/'+names[2]]:['-p',zip,'mini/'+names[2]]);
  assert(fromZip.equals(bound.raw));
  await assert.rejects(()=>publish(join(root,'bad.zip'),[{...inputs[0],checksum:'0'.repeat(64)}]),/checksum/);
}finally{rmSync(root,{recursive:true,force:true});}
console.log('Paired regeneration, checkpoint integrity and ZIP64 direct reads passed');
