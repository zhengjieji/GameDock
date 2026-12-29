/** Verify the staged release against the working tree without executing it. */
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,statSync,writeFileSync} from 'node:fs';
import {basename,join,posix} from 'node:path';
import {binaryGuide,contract,dist,payload,root,target,version} from './release.mjs';
import {inspect,sha256} from './archive.mjs';

function checkMachO(data,arm){
  const u32=i=>data.readUInt32LE(i);
  assert.equal(u32(0),0xfeedfacf);
  assert.equal(u32(4),arm?0x100000c:0x1000007);
  assert.equal(u32(12),2);
  assert(u32(24)&1,'Unresolved symbols');
  let pos=32,signed=false;
  const libraries=[];
  for(let i=0;i<u32(16);i++){
    const cmd=u32(pos),len=u32(pos+4);
    assert(len>=8 && pos+len<=data.length,'Load command bounds');
    if(cmd===12){
      const offset=u32(pos+8);
      assert(offset>=12 && offset<len);
      libraries.push(data.toString('utf8',pos+offset,pos+len).split('\0')[0]);
    }
    if(cmd===0x1d){
      const offset=u32(pos+8),size=u32(pos+12);
      signed=size>0 && offset+size<=data.length;
    }
    pos+=len;
  }
  assert.equal(pos,32+u32(20));
  assert(libraries.includes('/usr/lib/libSystem.B.dylib'));
  assert(libraries.every(s=>s.startsWith('/usr/lib/')||s.startsWith('/System/Library/')));
  assert(!arm||signed,'Missing ARM code signature data');
  console.log('dylibs',libraries,'signature block',signed);
}

function checkTarget(files,triple){
  const {exe}=target(triple);
  const data=readFileSync(files.get(exe));
  const index=readFileSync(files.get('notices/INDEX.txt'),'utf8').trimEnd().split(/\r?\n/);
  assert(index[0].includes(triple) && index.length>3);
  for(const line of index.slice(3)){
    const prefix='notices/'+line.split(/\s+/)[0]+'/';
    assert([...files.keys()].some(f=>f.startsWith(prefix) && statSync(files.get(f)).size),prefix);
  }
  assert(statSync(files.get('notices/COPYRIGHT-library.html')).size);
  if(!triple.includes('windows')) assert.equal(statSync(files.get(exe)).mode&0o777,0o755);
  if(triple.includes('darwin')) checkMachO(data,triple.startsWith('aarch64'));
  else if(triple.includes('windows')) assert.equal(data.toString('ascii',0,2),'MZ');
  else{
    assert.equal(data.toString('ascii',0,4),'\x7fELF');
    if(triple.endsWith('linux-gnu')) assert(data.includes('libcuda.so.1'));
    else assert(files.has('notices/musl-COPYRIGHT.txt'));
  }
  const embedded=[contract];
  for(const name of ['flops.bin','manifest.json','pairs.bin','pairs.json','responses.bin'])
    embedded.push('apps/arena-server/src/jobs/practice/pack/'+name);
  for(const file of readdirSync(join(root,'apps/web'),{withFileTypes:true}))
    if(file.isFile() && /\.(?:html|css|js|json)$/.test(file.name)) embedded.push('apps/web/'+file.name);
  for(const path of embedded){
    const bytes=readFileSync(join(root,path));
    assert(bytes.length && data.includes(bytes),'Stale embedded asset '+path);
  }
}

function checkGuides(files,triple){
  for(const base of ['README','CONTRIBUTING','SECURITY','sdk/README','deploy/README',
    'docs/API-QUICKSTART','docs/SOLVER','docs/ARCHITECTURE','docs/PRACTICE']){
    for(const ext of ['.md','.zh-CN.md']) assert(files.has(base+ext),base+ext);
  }
  for(const file of ['LICENSE','sdk/LICENSE','sdk/client.cjs','sdk/examples/seat_bot.cjs','deploy/Caddyfile',
    'deploy/Cargo.toml','deploy/Cargo.lock','deploy/src/main.rs','deploy/secure_smoke.cjs','deploy/smoke.cjs'])
    assert(files.has(file),file);
  if(triple==='source') for(const file of ['Cargo.toml','Cargo.lock','Dockerfile','.gitattributes','.gitignore',
    '.dockerignore','compose.yaml','apps/arena-server/src/main.rs','scripts/build_preflop_library.mjs','tests/service.cjs'])
    assert(files.has(file),file);
  for(const [f,path] of files){
    if(!f.endsWith('.md')||f.startsWith('notices/')) continue;
    const guide=readFileSync(path,'utf8');
    for(const [,url] of guide.matchAll(/\]\(([^)]*)\)/g)){
      const local=url.split('#')[0];
      if(!local || local.includes(':')) continue;
      const ref=posix.normalize(posix.join(posix.dirname(f),local)).replace(/\/$/,'');
      assert(files.has(ref)||[...files.keys()].some(p=>p.startsWith(ref+'/')),f+' links to missing '+ref);
    }
  }
  const link=triple==='source'?'../'+contract:'openapi.json';
  assert(readFileSync(files.get('docs/API-QUICKSTART.md'),'utf8').includes(']('+link+')'),'OpenAPI link');
}

async function verify(triple,expected){
  const {path,name}=target(triple);
  const hash=await sha256(path);
  if(expected) assert.equal(hash,expected.toLowerCase(),'Archive SHA-256 mismatch');
  inspect(path,name,files=>{
    if(expected){
      // Verification on another Mac need not have a local build of this release.
      assert(triple.includes('darwin'));
      for(const [src,dst] of [['LICENSE','LICENSE'],[contract,'docs/openapi.json']])
        assert(readFileSync(join(root,src)).equals(readFileSync(files.get(dst))),dst);
    }else{
      const wanted=payload(triple);
      for(const [file,src] of wanted){
        assert(files.has(file),file);
        const bytes=readFileSync(src);
        const original=triple!=='source' && file.endsWith('.md') ? binaryGuide(bytes) : bytes;
        assert(original.equals(readFileSync(files.get(file))),file);
      }
      for(const f of files.keys()) assert(wanted.has(f)||(triple!=='source'&&f.startsWith('notices/')),f);
    }
    checkGuides(files,triple);
    if(triple!=='source') checkTarget(files,triple);
  });
  return hash+'  '+basename(path)+'\n';
}

const args=process.argv.slice(2);
const targets=args.length?args:['source','x86_64-pc-windows-gnu','x86_64-unknown-linux-musl',
  'x86_64-unknown-linux-gnu','aarch64-apple-darwin','x86_64-apple-darwin'];
let sums='';
for(const triple of targets) sums+=await verify(triple,process.env.POKERLAB_EXPECTED_SHA256);
process.stdout.write(sums);
if(!args.length) writeFileSync(join(dist,'SHA256SUMS-v'+version),sums);
