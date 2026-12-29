import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,join,resolve} from 'node:path';

export async function sha256(file){
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function scratch(parent,prefix,run){
  const dir=mkdtempSync(join(parent,prefix));
  try {return run(dir);} finally {rmSync(dir,{recursive:true,force:true});}
}

export function* files(folder,prefix=''){
  for(const f of readdirSync(folder,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
    if(f.isDirectory()) yield* files(join(folder,f.name),prefix+f.name+'/');
    else {
      assert(f.isFile(),'Expected regular file '+f.name);
      yield prefix+f.name;
    }
  }
}

const zipTool=process.platform!=='win32';
// Git Bash may put GNU tar ahead of Windows bsdtar, which supports ZIP and drive letters.
export const tar=zipTool?'tar':join(process.env.SystemRoot,'System32','tar.exe');
function run(cmd,args,opts={}){
  const env={...process.env,COPYFILE_DISABLE:'1'};
  for(const k of ['TAR_OPTIONS','ZIPOPT','UNZIPOPT','ZIP','UNZIP']) delete env[k];
  return execFileSync(cmd,args,{windowsHide:true,encoding:'utf8',env,maxBuffer:32<<20,...opts});
}
export function compress(cwd,name,output){
  const archive=resolve(output);
  const zip=archive.endsWith('.zip');
  if(zip && zipTool) run('zip',['-q','-r',archive,name],{cwd});
  else run(tar,[zip?'-acf':'-czf',archive,name],{cwd});
}

// Validate the member list before extracting. Only ordinary files and directories
// beneath the expected root are accepted, including on case-insensitive hosts.
export function inspect(archive,name,runChecks){
  const zip=archive.endsWith('.zip') && zipTool;
  const list=zip?run('unzip',['-Z1',archive]):run(tar,['-tf',archive]);
  const details=zip?run('unzip',['-Z','-l',archive]):run(tar,['-tvf',archive]);
  const entries=list.trimEnd().split(/\r?\n/);
  const meta=details.trimEnd().split(/\r?\n/).filter(s=>!zip||!(/^(Archive:|Zip file size:|\d+ files?,)/.test(s)));
  assert.equal(meta.length,entries.length,'Unexpected archive listing for '+basename(archive));
  const seen=new Set();
  for(const [i,entry] of entries.entries()){
    const item=entry.replace(/\/$/,'');
    assert(item===name || item.startsWith(name+'/'),entry);
    assert(!/[\\:\0-\x1f]/.test(item) && item.split('/').every(s=>s && s!=='.' && s!=='..'),entry);
    const folded=item.normalize('NFKC').toLowerCase();
    assert(!seen.has(folded),'Duplicate path '+entry);
    seen.add(folded);
    assert(!/(-seat\.json|-account\.json|\/\.env.*|\.pem|\.key|\.rr1|\.rrcp|\.p12)$/i.test(item),entry);
    assert(['d','-'].includes(meta[i][0]),'Unexpected link or special file '+entry);
  }
  return scratch(tmpdir(),'pokerlab-verify-',dir=>{
    if(zip) run('unzip',['-q',archive,'-d',dir]);
    else run(tar,['-xf',archive,'-C',dir]);
    const base=join(dir,name);
    const extracted=new Map([...files(base)].map(f=>[f,join(base,f)]));
    for(const f of extracted.keys()) assert(seen.has((name+'/'+f).normalize('NFKC').toLowerCase()),f);
    return runChecks(extracted);
  });
}
