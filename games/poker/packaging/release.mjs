/** Package builds produced by cargo build --release --target TRIPLE. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync,copyFileSync,cpSync,lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {members} from './preflop_pack.mjs';
import {compress,files,scratch,sha256} from './archive.mjs';

export const root=fileURLToPath(new URL('../',import.meta.url));
export const dist=resolve(process.env.POKERLAB_DIST||join(root,'dist'));
export const platforms={
  source:'source','x86_64-pc-windows-gnu':'Windows-x64','x86_64-pc-windows-msvc':'Windows-x64',
  'x86_64-unknown-linux-musl':'Linux-x64','x86_64-unknown-linux-gnu':'Linux-x64-gnu',
  'aarch64-apple-darwin':'macOS-arm64','x86_64-apple-darwin':'macOS-x64'
};
export const version=readFileSync(join(root,'apps/arena-server/Cargo.toml'),'utf8').match(/^version = "([^"]+)"/m)[1];
export const contract='apps/arena-server/openapi.json';

export function target(triple){
  assert(Object.hasOwn(platforms,triple),'Unsupported target '+triple);
  const name='PokerLab-v'+version+'-'+platforms[triple];
  const windows=triple.includes('windows');
  return {name,exe:windows?'pokerlab.exe':'pokerlab',path:join(dist,name+(windows||triple==='source'?'.zip':'.tar.gz'))};
}
function output(command,...args){
  return execFileSync(command,args,{cwd:root,encoding:'utf8',maxBuffer:48<<20,windowsHide:true}).trim();
}
function notices(dest,triple){
  const info=JSON.parse(output('cargo','metadata','--format-version','1','--locked','--filter-platform',triple));
  const lines=['Third-party notices for '+triple,output('rustc','-V'),''];
  for(const pkg of info.packages.filter(p=>p.source)){
    const folder=dirname(pkg.manifest_path),name=pkg.name+'-'+pkg.version;
    lines.push(name+'   '+pkg.license);
    let legal=readdirSync(folder,{withFileTypes:true})
      .filter(f=>f.isFile() && /^(LICENSE|COPYING|COPYRIGHT|NOTICE)/i.test(f.name))
      .map(f=>join(folder,f.name));
    if(!legal.length && name==='winapi-x86_64-pc-windows-gnu-0.4.0'){
      const parent=info.packages.find(p=>p.name==='winapi' && p.version==='0.3.9'
        && p.repository===pkg.repository && p.license===pkg.license);
      legal=['LICENSE-MIT','LICENSE-APACHE'].map(file=>join(dirname(parent.manifest_path),file));
    }
    assert(legal.length,'Missing license for '+name);
    mkdirSync(join(dest,name),{recursive:true});
    for(const path of legal) copyFileSync(path,join(dest,name,basename(path)));
  }
  const std=join(output('rustc','--print','sysroot'),'share/doc/rust');
  copyFileSync(join(std,'COPYRIGHT-library.html'),join(dest,'COPYRIGHT-library.html'));
  cpSync(join(std,'licenses'),join(dest,'licenses'),{recursive:true});
  if(triple.includes('musl')) copyFileSync(join(root,'packaging/musl-COPYRIGHT.txt'),join(dest,'musl-COPYRIGHT.txt'));
  writeFileSync(join(dest,'INDEX.txt'),lines.join('\n')+'\n');
}

export function binaryGuide(data){
  return Buffer.from(data.toString('utf8').replaceAll('(../apps/arena-server/openapi.json)','(openapi.json)')
    .replace(/\]\((?:\.\.\/)?((?:apps\/|tests\/|scripts\/|packaging\/|platform\/|crates\/|\.github\/|Cargo\.toml)[^)]*)\)/g,
      '](https://github.com/zhengjieji/GameDock/blob/main/games/poker/$1)'));
}

const guides=['LICENSE','README.md','README.zh-CN.md','CONTRIBUTING.md','CONTRIBUTING.zh-CN.md','SECURITY.md','SECURITY.zh-CN.md'];
const build=['.dockerignore','.gitattributes','.gitignore','Cargo.lock','Cargo.toml','Dockerfile','compose.yaml'];
const deploy=['Caddyfile','compose.yaml','secured.yaml','README.md','README.zh-CN.md','smoke.cjs','secure_smoke.cjs','Cargo.toml','Cargo.lock'];
const omit=/^(?:node_modules|target|dist|build|\.DS_Store|\.env.*|.*\.log)$/;
function* include(folder,prefix=folder+'/'){
  for(const item of readdirSync(join(root,folder),{withFileTypes:true})){
    if(omit.test(item.name)) continue;
    const path=prefix+item.name;
    if(item.isDirectory()) yield* include(path);
    else{
      assert(item.isFile() && !/(-seat\.json|-account\.json|\.pem|\.key|\.rr1|\.rrcp|\.p12)$/i.test(path),path);
      yield path;
    }
  }
}

export function payload(triple){
  const wanted=new Map();
  for(const filename of [...guides,...deploy.map(f=>'deploy/'+f)]) wanted.set(filename,join(root,filename));
  const dirs=['docs','sdk','deploy/src'];
  if(triple==='source'){
    for(const name of build) wanted.set(name,join(root,name));
    dirs.push('.github','apps','crates','tests','packaging','scripts');
  }
  for(const dir of dirs) for(const f of include(dir)) wanted.set(f,join(root,f));
  wanted.set('docs/openapi.json',join(root,contract));
  if(triple!=='source'){
    const {exe}=target(triple);
    wanted.set(exe,join(root,'target',triple,'release',exe));
    for(const [name,path] of members(join(root,'target/preflop-library'))) wanted.set('preflop-library/'+name,path);
    if(triple.includes('musl')){
      wanted.set('Dockerfile',join(root,'packaging/Dockerfile.binary'));
      wanted.set('compose.yaml',join(root,'compose.yaml'));
    }
  }
  return wanted;
}
export function release(triple){
  const {name,path,exe}=target(triple);
  mkdirSync(dist,{recursive:true});
  scratch(dist,'package-',dir=>{
    const base=join(dir,name);
    for(const [file,source] of payload(triple)){
      assert(lstatSync(source).isFile(),source);
      const dest=join(base,file);
      mkdirSync(dirname(dest),{recursive:true});
      if(triple!=='source' && file.endsWith('.md')) writeFileSync(dest,binaryGuide(readFileSync(source)));
      else copyFileSync(source,dest);
    }
    if(triple!=='source') notices(join(base,'notices'),triple);
    if(path.endsWith('.tar.gz')){
      const folders=new Set([base]);
      for(const file of files(base)){
        const dest=join(base,file);
        chmodSync(dest,file===exe?0o755:0o644);
        for(let p=dirname(dest);p!==base;p=dirname(p)) folders.add(p);
      }
      for(const folder of folders) chmodSync(folder,0o755);
    }
    const staged=join(dir,basename(path));
    compress(dir,name,staged);
    renameSync(staged,path);
  });
  return path;
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  assert(process.argv[2],'Specify source or a target triple');
  if(process.argv[2]==='--name') console.log(target(process.argv[3]).name);
  else for(const triple of process.argv.slice(2)){
    const path=release(triple);
    console.log(await sha256(path),basename(path));
  }
}
