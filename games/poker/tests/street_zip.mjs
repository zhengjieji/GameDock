/** Verify direct ZIP reads against separately checked workstation projections.
 * No members are extracted and no original archive is modified. */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,mkdtempSync,openSync,readFileSync,readSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {crc32} from 'node:zlib';
import {build} from '../deploy/secure_smoke.cjs';
import {docker,waitFor} from '../deploy/smoke.cjs';
import {sha256} from '../packaging/archive.mjs';
import {fields,end} from '../packaging/stored.mjs';
import {withServer} from '../scripts/build_preflop_library.mjs';
import {digest} from '../scripts/curriculum.mjs';
import {api,elapsed,LIB} from '../scripts/practice.mjs';
import {projection,sum} from './practice_seek.mjs';
import {PACK} from './street_integrity.mjs';

const eq=assert.deepEqual;
const magic=Buffer.from('RRST\x01\r\n\x1a');
const long=(b,n)=>{
  const value=Number(b.readBigUInt64LE(n));
  assert(Number.isSafeInteger(value));
  return value;
};

// Support both the original mixed ZIP32/64 archives and all-ZIP64 writers.
export function metadata(path){
  const root=basename(path,'.zip')+'/';
  const size=statSync(path).size;
  const fd=openSync(path,'r');
  function read(at,length){
    assert(at>=0 && length>0 && length<=1<<20 && at+length<=size);
    const bytes=Buffer.alloc(length);
    eq(readSync(fd,bytes,0,length,at),length);
    return bytes;
  }
  try{
    const tail=read(size-78,78);
    eq(tail.readUInt32LE(),0x06054b50);
    eq(tail.readUInt16LE(20),56);
    assert(tail.subarray(22,30).equals(magic));
    const offset=long(tail,30),length=long(tail,38);
    const body=read(offset,length);
    eq(digest(body),tail.subarray(46).toString('hex'));
    let count=tail.readUInt16LE(10),start=tail.readUInt32LE(16),bytes=tail.readUInt32LE(12);
    if(start===0xffffffff || bytes===0xffffffff || count===65535){
      const locator=read(size-98,20);
      eq(locator.readUInt32LE(),0x07064b50);
      const record=read(long(locator,8),56);
      eq(record.readUInt32LE(),0x06064b50);
      count=long(record,32);
      start=long(record,48);
      bytes=long(record,40);
    }
    assert(count>0 && count<=363);
    const directory=read(start,bytes),members=new Map();
    let at=0;
    for(let i=0;i<count;i++){
      const b=directory.subarray(at);
      eq(b.readUInt32LE(),0x02014b50);
      eq(b.readUInt16LE(10),0);
      const n=b.readUInt16LE(28),extra=b.readUInt16LE(30);
      const name=b.toString('utf8',46,46+n);
      assert(!members.has(name) && name.startsWith(root));
      let actual=b.readUInt32LE(24),stored=b.readUInt32LE(20),local=b.readUInt32LE(42);
      const more=b.subarray(46+n,46+n+extra);
      for(let p=0;p<more.length;){
        const tag=more.readUInt16LE(p),len=more.readUInt16LE(p+2);
        if(tag===1){
          let pos=0;
          const data=more.subarray(p+4,p+4+len);
          if(actual===0xffffffff){actual=long(data,pos);pos+=8;}
          if(stored===0xffffffff){stored=long(data,pos);pos+=8;}
          if(local===0xffffffff) local=long(data,pos);
        }
        p+=4+len;
      }
      eq(actual,stored);
      const head=read(local,30);
      eq(head.readUInt32LE(),0x04034b50);
      eq(head.readUInt16LE(8),0);
      eq(head.readUInt16LE(26),n);
      eq(read(local+30,n).toString('utf8'),name);
      const position=local+30+n+head.readUInt16LE(28);
      assert(position+actual<=start);
      members.set(name,{offset:position,length:actual});
      at+=46+n+extra+b.readUInt16LE(32);
    }
    eq(at,bytes);
    eq(members.get(root+'streets.json'),{offset,length});
    const list=JSON.parse(body),items=new Map(list.map(row=>[row.entry,row]));
    assert(list.length>0 && list.length===items.size && members.size===list.length*3+3);
    assert(members.has(root+'LICENSE') && members.has(root+'practice-library/practice.rri'));
    for(const [key,row] of items){
      const prefix=root+'practice-library/'+key+'.';
      assert(/^[a-f0-9]{32}$/.test(key) && members.has(prefix+'flop'));
      for(const ext of ['rrcp','seek']){
        const span=row[ext];
        eq(members.get(prefix+ext),{offset:span.offset,length:span.length});
      }
    }
    return items;
  }finally{closeSync(fd);}
}

function fixture(rows){
  const local=[],central=[];
  let start=0,offset=0;
  const body=Buffer.from(JSON.stringify(rows));
  for(const [file,data] of [['pad',Buffer.alloc(256)],['streets.json',body]]){
    const name=Buffer.from(file),head=fields(name,data.length,crc32(data));
    local.push(head,data);
    central.push(fields(name,data.length,crc32(data),start));
    offset=start+head.length;
    start=offset+data.length;
  }
  const directory=Buffer.concat(central),range=Buffer.alloc(16);
  range.writeBigUInt64LE(BigInt(offset));
  range.writeBigUInt64LE(BigInt(body.length),8);
  const comment=Buffer.concat([magic,range,Buffer.from(digest(body),'hex')]);
  return Buffer.concat([...local,directory,end(central.length,start,directory.length,comment)]);
}
export function damagedExamples(binary,entry){
  const item={...entry,seek:{...entry.seek,offset:60,length:40},rrcp:{...entry.rrcp,offset:124,length:40}};
  const examples=[[],[item,item],[{...item,projection:'a'.repeat(64)}],[{...item,entry:'x'}],
    [{...item,seek:{...item.seek,offset:JSON.rawJSON('18446744073709551615')}}],
    [{...item,rrcp:{...item.rrcp,length:2**32}}]];
  const dir=mkdtempSync(join(tmpdir(),'street-validation-'));
  try{
    const path=join(dir,'bad.zip');
    for(const rows of examples){
      writeFileSync(path,fixture(rows));
      const result=spawnSync(resolve(binary),['--bind','127.0.0.1:0','--street-pack',path],
        {cwd:dir,windowsHide:true,timeout:12000,encoding:'utf8'});
      assert(!result.error && result.status>0 && !result.stderr.includes('panicked') && !result.stdout,result.stderr);
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
  return examples.length;
}
async function dockerServer(binary,path,run){
  const name='pokerlab-streets-'+randomUUID();
  const dir=mkdtempSync(join(tmpdir(),'street-container-'));
  try{build(name,binary,join(dir,'image'));}finally{rmSync(dir,{recursive:true,force:true});}
  let id;
  try{
    id=docker(['run','--pull=never','--read-only','--cap-drop=ALL','-d','--mount',
      'type=bind,src='+resolve(path)+',dst=/streets.zip,readonly','-p','127.0.0.1::8787',name,
      '--bind','0.0.0.0:8787','--street-pack','/streets.zip','--no-preflop-library']);
    const address=docker(['port',id,'8787/tcp']);
    assert(/^127\.0\.0\.1:\d+$/.test(address));
    const url=new URL('http://'+address);
    await waitFor(async()=>eq((await api(url,'/api/health')).status,'ok'));
    return await run(url);
  }finally{
    try{if(id) docker(['rm','-f',id]);}finally{docker(['image','rm',name]);}
  }
}

async function compare(url,entry,view,item){
  const {line}=entry,{runout}=view;
  const {request,result,io,seconds,sha256}=await projection(url,PACK+'/view',{entry:entry.entry,line,runout},view.sha256);
  assert(request.save_checkpoint===false);
  eq(request.export_runout,runout);
  eq(result.export_runout,runout);
  eq(result.nodes.length,view.nodes);
  eq(item.rrcp.length,io.archive_bytes);
  for(const k of ['archive_bytes','read_bytes','spans']) eq(view[k],io[k]);
  return {entry:entry.entry,runout,seconds,sha256,...io};
}
async function audit({binary,archive,reference,report,partial,docker:inContainer=false}){
  const members=metadata(archive);
  const {entries}=JSON.parse(readFileSync(reference));
  const checks=new Map(entries.map(r=>[r.entry,r]));
  assert(entries.length===checks.size && (partial||checks.size===120));
  eq(new Set(members.keys()),new Set(checks.keys()));
  let version,rejected=0,elapsed_s;
  const results=[];
  const server=run=>inContainer?dockerServer(binary,archive,run):
    withServer(binary,['--street-pack',resolve(archive),'--no-preflop-library'],run,120000);
  await server(async url=>{
    const health=await api(url,'/api/health');
    version=health.version;
    assert(!health.workstation && !(await api(url,LIB)).enabled);
    const rows=(await api(url,PACK)).entries;
    eq(rows.length,120);
    eq(new Set(rows.filter(r=>'street_bytes' in r).map(r=>r.entry)),new Set(members.keys()));
    for(const row of rows.filter(r=>members.has(r.entry))){
      const item=members.get(row.entry),old=checks.get(row.entry);
      eq(row.street_bytes,item.rrcp.length);
      eq(row.line,old.line);
      for(const ext of ['rrcp','seek']) eq(item[ext].sha256,old.files[ext].sha256);
    }
    const [first]=entries;
    const payload={entry:first.entry,line:first.line,runout:first.views[0].runout};
    const board=rows.find(r=>r.entry===first.entry).board;
    for(const [patch,status] of [[{entry:'0'.repeat(32)},404],[{line:first.line+'-wrong'},409],
      ...[[],['Ac','Ac'],board.slice(0,1),['Ac','Kd','2c'],['XX']].map(runout=>[{runout},422])]){
      await api(url,PACK+'/view',{...payload,...patch},[status]);
      rejected++;
    }
    const absent=rows.find(r=>!members.has(r.entry));
    if(absent){
      const card=['As','2d','3c','4h'].find(c=>!absent.board.includes(c));
      await api(url,PACK+'/view',{entry:absent.entry,line:absent.line,runout:[card]},[404]);
      rejected++;
    }
    for(const endpoint of ['/view','/open']){
      await api(url,LIB+endpoint,payload,[403]);
      rejected++;
    }
    const tasks=entries.flatMap(entry=>entry.views.map(view=>()=>compare(url,entry,view,members.get(entry.entry))));
    const start=performance.now();
    let next=0;
    await Promise.all(Array.from({length:4},async()=>{
      while(next<tasks.length){
        const i=next++;
        results[i]=await tasks[i]();
      }
    }));
    elapsed_s=elapsed(start);
  });
  const invalid=inContainer?null:damagedExamples(binary,members.values().next().value);
  const times=results.map(r=>r.seconds).sort((a,b)=>a-b),n=times.length;
  const summary={version,binary_sha256:await sha256(binary),docker:inContainer,archive:basename(archive),
    bytes:statSync(archive).size,complete:members.size===120,entries:members.size,views:n,workers:4,
    rejected_requests:rejected,invalid_indexes:invalid,elapsed_s,median_s:(times[Math.floor((n-1)/2)]+times[Math.floor(n/2)])/2,
    p95_s:times[Math.ceil(.95*n)-1],max_s:times[n-1],fetched_bytes:sum(results.map(r=>r.read_bytes)),
    full_bytes:sum(results.map(r=>r.archive_bytes))};
  writeFileSync(report,JSON.stringify({...summary,results},null,2)+'\n',{flag:'wx'});
  console.log('PASS',summary);
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {values:args}=parseArgs({options:{binary:{type:'string'},archive:{type:'string'},reference:{type:'string'},
    report:{type:'string'},partial:{type:'boolean'},docker:{type:'boolean'}}});
  assert(args.binary && args.archive && args.reference && args.report);
  await audit(args);
}
