import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync,cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {basename,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const [binary,target]=process.argv.slice(2);
assert(/^[\w.-]+$/.test(target) && target);
const version=readFileSync(resolve(root,'Cargo.toml'),'utf8').match(/^version\s*=\s*"([^"]+)"/m)[1];
const name='GuanDanLab-v'+version+'-'+target;
const windows=binary.endsWith('.exe');
const exe=windows?'guandanlab.exe':'guandanlab';
const dist=resolve(root,'dist');
mkdirSync(dist,{recursive:true});
const dir=mkdtempSync(resolve(dist,'package-'));
const stage=resolve(dir,name);
const archive=resolve(dist,name+(windows?'.zip':'.tar.gz'));
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
try {
  mkdirSync(stage);
  for(const file of ['README.md','README.zh-CN.md','LICENSE','docs'])
    cpSync(resolve(root,file),resolve(stage,file),{recursive:true});
  cpSync(binary,resolve(stage,exe));
  if(windows){
    writeFileSync(resolve(stage,'Play.cmd'),[
      '@echo off','cd /d "%~dp0"','start "" /b guandanlab.exe','timeout /t 1 /nobreak >nul',
      'start "" http://127.0.0.1:8877/','echo Close this window to stop GuanDanLab.','pause >nul',''
    ].join('\r\n'));
  }else chmodSync(resolve(stage,exe),0o755);
  const check=resolve(dir,'check');
  mkdirSync(check);
  if(windows && process.platform!=='win32'){
    execFileSync('zip',['-qr',archive,name],{cwd:dir});
    execFileSync('unzip',['-q',archive],{cwd:check});
  }else{
    // Git Bash can put GNU tar first. On Windows use the ZIP-capable system bsdtar.
    const tar=process.platform==='win32'?resolve(process.env.SystemRoot,'System32','tar.exe'):'tar';
    execFileSync(tar,[windows?'-acf':'-czf',archive,name],{cwd:dir});
    execFileSync(tar,['-xf',archive],{cwd:check});
  }
  const member=resolve(check,name,exe);
  assert.equal(hash(member),hash(binary));
  if(!windows) assert(statSync(member).mode&0o111);
  console.log(hash(archive),basename(archive));
} finally {
  rmSync(dir,{recursive:true,force:true});
}
