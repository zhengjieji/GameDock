import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {execFileSync} from 'node:child_process';
import {appendFileSync,cpSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const dock='ef9644bd023c6ee1bf29487ba68f49d122a73566';
const attempts='4468ae7cc816f481d7c89391497d8fc67a1ce8e5';
const release='8c6649174025fa0ab108cdae2110194eed1f7528';
const seats='d38b9c5847a092433f1ce25050b01743982fb4a0';
const baselines=[
  seats,
  release,
  attempts,
  dock,
  '56675751960d5da7d15b7b71b22691b216011d86',
  '473bf00e8f44a31782a6e9b8ec4097ebeaee572f',
  'd1000f5ab2694af0f95746f61c0cdf2252c440ad',
];
const mode=process.argv[2];
assert(['ai','arrange'].includes(mode),'Expected ai or arrange');
const ai=mode==='ai';
const number=(value,max=2n**31n)=>{
  assert(/^\d+$/.test(value)&&BigInt(value)<max,'Invalid count or seed');
  return String(BigInt(value));
};
const {values}=parseArgs({args:process.argv.slice(3),options:{
  seed:{type:'string'}, baseline:{type:'string',default:'v0.4.0'}, 'target-dir':{type:'string'},
  ...(ai?{pairs:{type:'string'},matches:{type:'boolean'},control:{type:'boolean'},workers:{type:'string'}}:
    {hands:{type:'string'},examples:{type:'string'},endings:{type:'string'}})
}});
const id=({'v0.4.0':'5667575','v0.3.0':'473bf00'})[values.baseline]??values.baseline;
const ref=baselines.find(r=>r.slice(0,7)===id || r===id);
assert(ref,'Unknown baseline');
const short=ref.slice(0,7);
const monorepo=ref===dock || ref===attempts || ref===release || ref===seats;
assert(ai || !monorepo || ref===seats,'The selected GameDock baseline supports ai comparisons only');
assert(!values.matches || ref===release || ref===attempts || ref===seats,'--matches requires a baseline with exchange decisions');
const workers=number(values.workers??'1');
assert(Number(workers)>0&&Number(workers)<=32,'Expected 1 to 32 workers');
const count=number(ai?values.pairs??(values.matches?'104':'2080'):values.hands??'320');
const seed=number(values.seed??(ai?'72198346':'5124017'),2n**64n);
const examples=number(values.examples??'0'),endings=number(values.endings??'0');
assert(Number(count)>0 && Number(examples)<=Number(count));
assert(endings==='0'||short==='5667575'||ref===seats,'--endings requires v0.4.0 or d38b9c5');
const seated=endings!=='0' && ref===seats;
console.log('baseline='+ref);
const dir=mkdtempSync(resolve(tmpdir(),'gd-compare-'));
try {
  const legacy=short==='d1000f5';
  // The temporary runner shares the package name with the game server.
  // Do not overwrite a release binary when reusing a build directory.
  const args=['run','--offline','--locked','--release','--target-dir',resolve(values['target-dir']??dir,'compare')];
  if(monorepo) args.push('--features',ref===dock?'old_levels':'old_attempts');
  if(ai&&legacy) args.push('--features','legacy');
  if(endings!=='0') args.push('--features',seated?'seated':'endings');
  args.push('--',count,seed);
  if(ai) args.push(workers);
  else args.push(examples,endings);
  if(values.control) args.push('--control');
  if(values.matches) args.push('--matches');
  const files=['Cargo.toml','Cargo.lock','src/cards.rs','src/'+mode+'.rs','src/'+mode];
  if(ai) files.push('src/game.rs','src/arrange.rs','src/arrange');
  if(seated) files.push('src/game.rs','src/ai.rs','src/ai');
  for(const file of files) cpSync(resolve(root,file),resolve(dir,file),{recursive:true});
  // Windows locks a running executable. Allow the match, deal and
  // arrangement comparisons to run together with a shared build cache.
  const binary=values.matches?'matches':mode;
  appendFileSync(resolve(dir,'Cargo.toml'),
    '\n[[bin]]\nname = "compare_'+binary+'"\npath = "src/main.rs"\n'+
    '\n[features]\nlegacy = []\nold_levels = []\nold_attempts = ["old_levels"]\nendings = []\nseated = ["endings"]\n');
  // The pre-GameDock history stores each game at repository root.
  const prefix=monorepo?'games/guandan/src/':'src/';
  const original=path=>execFileSync('git',['show',ref+':'+prefix+path],{cwd:root});
  writeFileSync(resolve(dir,'src/old.rs'),original(mode+'.rs'));
  if(!legacy){
    mkdirSync(resolve(dir,'src/old'));
    const names=ai?['plan','table']:['strategy'];
    if(short==='5667575'||monorepo) names.push(...(ai?['endgame']:['layout','options','reserve']));
    if(ai && (ref===attempts||ref===release||ref===seats)) names.push('exchange');
    if(!ai && ref===seats) names.push('finish');
    for(const name of names) {
      const source=original(mode+'/'+name+'.rs').toString();
      // Keep the old AI's own response bounds. Sharing the candidate's
      // estimator can silently make both sides play the same policy.
      const imports='use crate::arrange::Replies;';
      const isolated=ai && name==='table' && source.includes(imports);
      if(isolated){
        mkdirSync(resolve(dir,'src/old/table'));
        writeFileSync(resolve(dir,'src/old/table/strategy.rs'),original('arrange/strategy.rs'));
      }
      writeFileSync(resolve(dir,'src/old',name+'.rs'),isolated?
        source.replace(imports,original('arrange.rs').toString().match(/^const GROUP_PRIORITY:.*$/m)[0]+
          '\nmod strategy; use strategy::Replies;'):source);
    }
  }
  cpSync(resolve(root,'scripts/compare_'+mode+'.rs'),resolve(dir,'src/main.rs'));
  execFileSync('cargo',args,{cwd:dir,stdio:'inherit'});
} finally {
  rmSync(dir,{recursive:true,force:true});
}
