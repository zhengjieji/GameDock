'use strict';

const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {once}=require('node:events');
const {parseArgs}=require('node:util');
const os=require('node:os');
const path=require('node:path');
const fs=require('node:fs');
const {docker,run,waitFor}=require('./smoke.cjs');

function build(tag,binary,folder,library){
  fs.mkdirSync(folder);
  fs.copyFileSync(binary,path.join(folder,'pokerlab'));
  const out=path.join(folder,'preflop-library');
  fs.mkdirSync(out);
  const bundled=path.join(path.dirname(binary),'preflop-library');
  if(!library && fs.existsSync(path.join(bundled,'library.json')))library=bundled;
  if(library){
    const index=path.join(library,'library.json');
    const meta=JSON.parse(fs.readFileSync(index,'utf8'));
    fs.copyFileSync(index,path.join(out,'library.json'));
    for(const {key} of meta.entries){
      assert.match(key,/^[a-f0-9]{64}$/);
      const source=path.join(library,key+'.rrpf');
      assert.ok(fs.lstatSync(source).isFile());
      fs.copyFileSync(source,path.join(out,key+'.rrpf'));
    }
  }
  const root=path.dirname(__dirname),notices=path.join(folder,'notices');
  let template=path.join(root,'packaging/Dockerfile.binary');
  if(fs.existsSync(template)){
    fs.mkdirSync(notices);
    fs.copyFileSync(path.join(root,'packaging/musl-COPYRIGHT.txt'),path.join(notices,'musl-COPYRIGHT.txt'));
  }else{
    template=path.join(root,'Dockerfile');
    fs.cpSync(path.join(root,'notices'),notices,{recursive:true});
  }
  fs.copyFileSync(template,path.join(folder,'Dockerfile'));
  fs.copyFileSync(path.join(root,'LICENSE'),path.join(folder,'LICENSE'));
  docker(['build','--network=none','--pull=false','-q','-t',tag,folder]);
}

function admin(...args){
  const exe='pokerlab-admin'+(process.platform==='win32'?'.exe':'');
  const bundled=path.join(__dirname,exe);
  const bin=process.env.POKERLAB_ADMIN_BIN || (fs.existsSync(bundled)?bundled:path.join(__dirname,'target/release',exe));
  execFileSync(bin,args,{stdio:'pipe',windowsHide:true});
}

async function check({env,dc,request,gateway,stream},folder,requireLibrary){
  const privateDir=path.join(folder,'private');
  const api=(route,...args)=>request('/api/'+route,...args);
  async function login(name){
    const dir=path.join(privateDir,'admin');
    const filename=fs.readdirSync(dir).find(f=>f.startsWith(name+'-') && f.endsWith('.key'));
    const key=fs.readFileSync(path.join(dir,filename),'utf8').trim();
    const result=await api('auth/session',200,gateway,{username:name,key});
    assert.ok(result.username===name && result.authenticated);
    return {...gateway,'X-Session':result.session};
  }
  const seated=(user,ticket)=>({...user,'X-Room':ticket.room,'X-Token':ticket.token});
  const ready=async()=>(await api('health',200,gateway)).version;
  console.log('PASS TLS, private backend',await ready());
  await api('health',401,{});
  await api('create',401,gateway,{});
  const host=await login('host'),guest=await login('guest');
  await api('jobs',403,guest,{});
  await api('study/preflop_library',403,guest,{});
  const menu=await api('study/preflop_library',200,host,{});
  assert.equal(menu.count,menu.entries.length);
  if(requireLibrary)assert.ok(menu.count);
  if(menu.count){
    const q={...menu.entries[0].request,hero:'AsKh',seed:749,adaptive:true,
      training_seed:menu.training_seed,inspect:true,max_samples:256};
    const study=await api('study/preflop_drill',200,host,q);
    assert.equal(study.adaptive.policy_source,'library');
    assert.equal(study.adaptive.seed,749);
    assert.equal(study.adaptive.table.length,169);
  }
  const h=await api('create',200,host,{name:'PrivateTestHost',capacity:2,bots:0,sb:1,bb:2,
    min_buy_in:20,buy_in:100,max_buy_in:200});
  const g=await api('join',200,guest,{room:h.room,name:'PrivateTestGuest',buy_in:100});
  await api('state',401,seated(guest,h));
  const state=await api('state',200,seated(host,h));
  const start=await api('command',200,seated(host,h),{seq:state.seq,action:'start'});
  const command={seq:start.seq,action:'raise_to',to:20};
  const raised=await api('command',200,seated(host,h),command);
  assert.equal(raised.hand.pot,22);
  await stream({...g,session:guest['X-Session']},async(snapshot,ws)=>{
    assert.equal(snapshot.seq,raised.seq);
    assert.deepEqual(snapshot.hand.seats[0].cards,[]);
    const closed=once(ws,'close',{signal:AbortSignal.timeout(4000)});
    await api('auth/session',200,guest,null,'DELETE');
    await closed;
  });
  console.log('PASS roles, table, authenticated WSS and logout revocation');
  const ciphertext=fs.readFileSync(path.join(privateDir,'state',h.room+'.rr1'));
  assert.ok(ciphertext.length>40);
  for(const text of ['PrivateTestHost','deck',h.token,g.token,host['X-Session']])assert.ok(!ciphertext.includes(text));
  dc('kill','-s','SIGKILL','pokerlab');
  dc('start','pokerlab');
  await waitFor(ready);
  await api('state',401,seated(host,h));
  const restored=seated(await login('host'),h);
  assert.deepEqual(await api('state',200,restored),raised);
  await api('command',409,restored,command);
  assert.deepEqual(await api('state',200,restored),raised);
  dc('stop','pokerlab');
  const archive=path.join(folder,'archive'),recovery=path.join(folder,'recovery');
  fs.mkdirSync(recovery,{mode:0o700});
  fs.cpSync(path.join(privateDir,'server'),path.join(recovery,'server'),{recursive:true});
  for(const [action,dir] of [['create',privateDir],['verify',recovery],['restore',recovery]]){
    admin('backup','--dir',dir,action,archive);
  }
  env.ROOM_PRIVATE_DIR=recovery.replaceAll('\\','/');
  dc('up','-d','--no-build','--pull','never','--force-recreate','pokerlab');
  await waitFor(ready);
  assert.ok(fs.statSync(path.join(recovery,'state/.riverroom.lock')).isFile());
  await api('state',401,restored);
  const recovered=seated(await login('host'),h);
  assert.deepEqual(await api('state',200,recovered),raised);
  await api('command',409,recovered,command);
  assert.deepEqual(await api('state',200,recovered),raised);
  const snapshot=path.join(recovery,'state',h.room+'.rr1');
  const before=fs.readFileSync(snapshot);
  const flop=await api('command',200,seated(await login('guest'),g),{seq:raised.seq,action:'call'});
  assert.equal(flop.hand.street,'flop');
  assert.equal(flop.hand.pot,40);
  assert.notDeepEqual(fs.readFileSync(snapshot),before);
  assert.ok(!fs.existsSync(path.join(recovery,'admin')));
  console.log('PASS encrypted restart, independent restore and exactly-once command');
}

async function main(){
  const {values}=parseArgs({options:{binary:{type:'string'},image:{type:'string'},'preflop-library':{type:'string'}}});
  const {binary,image}=values,library=values['preflop-library'];
  assert.ok(Boolean(binary)!==Boolean(image) && (!library || binary),'Supply --image or --binary [--preflop-library]');
  const project='pokerlab-secure-'+randomBytes(8).toString('hex');
  const tmp=fs.realpathSync(os.tmpdir());
  const folder=fs.mkdtempSync(path.join(tmp,project));
  try{
    const dir=path.join(folder,'private');
    for(const [name,role] of [['host','member'],['guest','player']]){
      admin('accounts','--dir',dir,'add',name,'--role',role);
    }
    if(binary)build(project,binary,path.join(folder,'build'),library);
    try{await run(image||project,project,dir,scope=>check(scope,folder,Boolean(library)));}
    finally{if(binary)docker(['image','rm',project]);}
  }finally{
    assert.equal(fs.realpathSync(folder),folder);
    assert.equal(path.dirname(folder),tmp);
    assert.ok(path.basename(folder).startsWith(project));
    fs.rmSync(folder,{recursive:true,maxRetries:6});
  }
}
if(require.main===module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={build};
