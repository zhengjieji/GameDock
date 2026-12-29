'use strict';
// All archive mutations are confined to this test's private temporary directory.
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {createHash,randomBytes}=require('node:crypto');
const {setTimeout:sleep}=require('node:timers/promises');
const fs=require('node:fs');
const path=require('node:path');
const {run}=require('./service.cjs');
const {scratch,bookConfig}=require('./checkpoint-validation.cjs');
const {deck,near,sum}=require('./equity-oracles.cjs');
const {components:{schemas}}=require('../apps/arena-server/openapi.json');
const lib='study/practice-library',pack='study/practice-pack',view=lib+'/view',sweep=lib+'/sweep',open=lib+'/open',flop=lib+'/flop';
const eq=assert.deepEqual;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const shape=(r,schema)=>eq(Object.keys(r).sort(),schemas[schema].required.toSorted());
const flags=dir=>['--workstation','--practice-library',dir];
const zeros=n=>Array(n).fill(0);
const select={runout:[],path:[0,0]};
const malformed=[['Js'],['2s','2s'],['2s','3s','4s'],['xx']];
const small={board:['Js','8h','4c'],oop:['AsAd'],ip:['KsKd'],pot:10,stack:10,bets:[50],
  iterations:1,save_checkpoint:true,export_runout:[]};
async function server(fn,args=[],env={}) {
  await run(async ({base})=>{
    async function api(route,data=null,status=200,session=null,method=null) {
      const headers={'Content-Type':'application/json'};
      if(session)headers['X-Session']=session;
      const res=await fetch(base+'/api/'+route,{method:method||(data?'POST':'GET'),headers,
        body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(40000),redirect:'error'});
      const raw=await res.text();
      assert.equal(res.status,status,route+' expected '+status+' received '+res.status+' '+raw.slice(0,140));
      if(status>=400){assert(raw.length);return;}
      return JSON.parse(raw);
    }
    async function wait(id,session) {
      const end=performance.now()+60000;
      while(performance.now()<end) {
        const status=await api('jobs/'+id,null,200,session);
        if(status.status==='done') {assert(status.checkpoint_ready);return status;}
        assert(!['error','cancelled'].includes(status.status),status.error);
        await sleep(50);
      }
      assert.fail('Practice solve timed out');
    }
    async function solve(config,session) {
      const {id}=await api('jobs',config,202,session);
      return {job:'jobs/'+id,state:await wait(id,session)};
    }
    const remove=(id,status=200)=>api(lib+'/'+id,null,status,null,'DELETE');
    await fn({api,wait,solve,remove});
  },args,env);
}
async function example(api) {
  const {cfg,version}=await bookConfig(api,9,true);
  const line='b2-9-4-6-1-2-200-0-5-13-Js8h4c-'+version+'~m13...0.1!4...0.1!5...0.1';
  const street_menus=['flop','turn','river'].map(street=>({street,bets:[],raises:[],max_raises:0,allow_all_in:true}));
  const config={...cfg,save_checkpoint:true,iterations:1,backend:'cpu',threads:4,collect_curve:true,
    raises:[],max_raises:0,allow_all_in:false,street_menus};
  return {line,config};
}
function compareSweep(doc,query,expected) {
  const {request,result:r}=doc,{nodes}=r,prefix=request.board.concat(query.runout);
  shape(r,'SweepResult');
  eq(r.path,query.path);eq(r.export_runout,query.runout);eq(request.export_runout,query.runout);
  for(const key of ['iterations','oop_ev','ip_ev'])eq(r[key],expected[key]);
  assert(48-prefix.length<=nodes.length&&nodes.length<=52-prefix.length);
  eq(new Set(nodes.map(n=>n.board.at(-1))).size,nodes.length);
  eq(new Set(nodes.map(n=>n.source_id)).size,nodes.length);
  const total=sum(nodes.map(n=>n.weight));
  near(total,total?1:0);
  for(const [i,row] of nodes.entries()) {
    shape(row,'SweepNode');eq(row.id,i);eq(row.board.slice(0,-1),prefix);
    assert(!prefix.includes(row.board.at(-1))&&row.weight>=0&&row.weight<=1);
    for(const a of row.actions)eq(Object.keys(a).sort(),['label','to']);
  }
  let actual=expected.nodes[0];
  for(const i of query.path) {
    const action=actual.actions[i];
    if(action.child==null)eq(action.runouts.length,1);
    actual=expected.nodes[action.child??action.runouts[0].child];
  }
  const match=nodes.find(n=>n.board.join('')===actual.board.join(''));
  for(const key of ['source_id','actor','pot','combos'])eq(match[key],actual[key]);
  eq(match.actions,actual.actions.map(({label,to})=>({label,to})));
}
async function compareIndex(api,saved,config,runout,expected) {
  const {entry,line}=saved,request={...config,export_runout:runout},checks=[];
  for(const body of [{entry,request},{entry,line,runout}]) {
    const doc=await api(view,body),{io}=doc;
    shape(doc,'PracticeViewResult');shape(io,'PracticeViewIO');
    eq(doc.request,request);eq(doc.result,expected);eq(doc.result.iterations,saved.iterations);
    assert(Object.values(io).every(x=>Number.isInteger(x)&&x>0));
    eq(io.archive_bytes,saved.bytes);
    assert(io.read_bytes<saved.bytes&&io.spans<=io.read_bytes);
    checks.push(io);
  }
  eq(...checks);
}
async function permissions(dir) {
  const roles=['member','player','analyst'],keys=roles.map(()=>randomBytes(32).toString('hex'));
  const file=path.join(dir,'accounts.json'),env={POKERLAB_ACCOUNTS:file};
  fs.writeFileSync(file,JSON.stringify(roles.map((role,i)=>({username:role,role,key_hash:hash(keys[i])}))),{mode:0o600});
  await server(async ({api,solve})=>{
    const sessions=[];
    for(const [i,username] of roles.entries())sessions.push((await api('auth/session',{username,key:keys[i]})).session);
    const [member,player,analyst]=sessions;
    const {job,state}=await solve({...small,board:[...small.board,'2d']},analyst);
    assert(state.indexed_view);
    const endpoint=job+'/sweep',{entry,line}=(await api(pack,null,200,member)).entries[0];
    const saved={...select,entry,line};
    for(const [route,query] of [[endpoint,select],[pack+'/sweep',saved],[sweep,saved]]) {
      await api(route,query,401);await api(route,query,403,player);
    }
    await api(endpoint,select,404,member);await api(sweep,saved,403,member);
    const doc=await api(endpoint,select,200,analyst);
    eq(Object.keys(doc).sort(),['request','result']);
    compareSweep(doc,select,(await api(job+'/view',{runout:['7s']},200,analyst)).result);
    eq(doc.result.nodes.length,44);
    for(const node of doc.result.nodes) {
      assert(!['As','Ad','Ks','Kd'].includes(node.board.at(-1)));near(node.weight,1/44);
    }
    await api(endpoint,{...select,runout:['7s']},422,analyst);
    await api(endpoint,{...select,path:zeros(8192)},413,analyst);
    for(let i=0;i<28;i++)await api(pack+'/sweep',saved,404,member);
    await api(pack+'/sweep',saved,429,member);
    await api(endpoint,select,200,analyst);
    await api('auth/session',null,200,analyst,'DELETE');
    await api(endpoint,select,401,analyst);
  },[],env);
  const library=path.join(dir,'library');
  for(const [args,overrides] of [[flags(library).slice(1),{}],[flags(library),env]]) {
    const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
    const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^POKERLAB_/i.test(k)));
    const res=spawnSync(bin,['--bind','127.0.0.1:0',...args],{windowsHide:true,timeout:10000,env:{...clean,...overrides}});
    assert(!res.error&&res.status!==0);
    assert.match(res.stderr.toString(),/--practice-library/);
  }
  console.log('PASS archive roles, ownership, logout, request limits and exclusive workstation modes');
}
async function disabled() {
  await server(async ({api,solve,remove})=>{
    eq(await api(lib),{enabled:false,entries:[]});
    const entry='a'.repeat(32),{line,config}=await example(api);
    await api('jobs/'+entry+'/practice',{line},403);
    await api('jobs/'+entry+'/practice-index',{entry,line},403);
    await api(open,{entry,request:config},403);
    await api(flop,{entry,line,runout:[]},403);
    await api(view,{entry,line,runout:['2s']},403);
    await remove(entry,403);
    const {job,state}=await solve(small),route=job+'/sweep';
    for(const path of [[],[0],[0,-1],[0,1.5],[0,10],[1,0],zeros(4),zeros(33)])await api(route,{...select,path},422);
    for(const runout of [['As'],['Js'],['xx'],['2s','2d']])await api(route,{runout,path:zeros(4)},422);
    for(const body of [{...select,request:small},{path:[0,0]},{runout:[]}])await api(route,body,422);
    eq((await api(job)).result,state.result);
    const river=await solve({...small,board:[...small.board,'2d','7s']});
    assert(!river.state.indexed_view);
    await api(river.job+'/sweep',select,410);await api(river.job+'/view',{runout:[]});
  });
}
async function indexed(dir) {
  let config,line,saved;
  const views=[['2s'],['2s','Th'],['Ac','Ah']],expected=[],reports=[];
  await server(async ({api,solve})=>{
    ({line,config}=await example(api));
    Object.assign(config,{iterations:26,target_gap:10000});
    const {job,state}=await solve(config);
    assert(state.indexed_view&&state.result.iterations===25);
    saved=await api(job+'/practice',{line});
    assert(fs.statSync(path.join(dir,saved.entry+'.seek')).size>0);
    for(const runout of views)expected.push((await api(job+'/view',{runout})).result);
    for(const [i,runout] of [[],['2s']].entries()) {
      const body={runout,path:zeros(3+i)},answer=await api(job+'/sweep',body);
      compareSweep(answer,body,expected[i]);
      reports.push([{...body,entry:saved.entry,line},answer.result]);
    }
    await api(job+'/practice-index',{entry:saved.entry,line},422);
  },flags(dir));
  await server(async ({api,remove})=>{
    const {entry}=saved;
    for(const [body,result] of reports) {
      const doc=await api(sweep,body);
      shape(doc,'PracticeSweepResult');
      eq(doc.result,result);eq(doc.request,{...config,export_runout:body.runout});
      eq(doc.io.archive_bytes,saved.bytes);
      assert(doc.io.read_bytes>0&&doc.io.read_bytes<=saved.bytes);
    }
    const [body]=reports.at(-1),missing='b'.repeat(32),old=line.split('~')[0];
    await api(sweep,{...body,entry:missing},404);await api(sweep,{...body,line:old},409);
    for(const patch of [{path:[0,0]},{runout:['Js']},{request:{}}])await api(sweep,{...body,...patch},422);
    for(const [i,runout] of views.entries())await compareIndex(api,saved,config,runout,expected[i]);
    for(const runout of [[],...malformed]) {
      await api(view,{entry,request:{...config,export_runout:runout}},422);
      await api(view,{entry,line,runout},422);
    }
    await api(view,{entry,line},422);
    await api(view,{entry,line,runout:['2s'],request:config},422);
    await api(view,{entry,line:old,runout:['2s']},409);
    await api(view,{entry,request:{...config,iterations:25,export_runout:['2s']}},409);
    await api(view,{entry:missing,line,runout:['2s']},404);
    eq(await remove(entry),{deleted:true});
    assert(!fs.existsSync(path.join(dir,entry+'.seek')));
    await api(view,{entry,line,runout:['2s']},404);await api(sweep,body,404);
  },flags(dir));
  console.log('PASS early-stop metadata, indexed turns and rivers, sweep equivalence across restart');
}
async function validate() {
  assert(!process.env.POKERLAB_URL,'Practice integrity requires disposable local servers');
  await scratch(permissions);
  await disabled();
  await scratch(dir=>indexed(path.join(dir,'library')));
  await scratch(dir=>restart(path.join(dir,'library')));
  await scratch(dir=>corruption(path.join(dir,'library')));
  if(process.env.POKERLAB_LEGACY_BIN)await scratch(dir=>legacy(path.join(dir,'library')));
  if(process.env.POKERLAB_STREET_PACK)await readOnly();
}
module.exports={validate};
function flip(file,offset=Math.floor(fs.statSync(file).size/2)) {
  const fd=fs.openSync(file,'r+'),buf=Buffer.alloc(1);
  try {
    eq(fs.readSync(fd,buf,0,1,offset),1);
    buf[0]^=1;
    eq(fs.writeSync(fd,buf,0,1,offset),1);
  } finally {fs.closeSync(fd);}
}
async function corruption(dir) {
  await server(async ({api,solve})=>{
    const {line,config}=await example(api),ip=structuredClone(config.ip);
    ip[0].weight/=2;
    const altered=await solve({...config,ip});
    await api(altered.job+'/practice',{line},422);
    eq((await api(lib)).entries,[]);
    const {job}=await solve(config),{entry}=await api(job+'/practice',{line});
    assert.match(entry,/^[a-f0-9]{32}$/);
    const archive=path.join(dir,entry+'.rrcp'),seek=path.join(dir,entry+'.seek'),copy=path.join(dir,entry+'.flop');
    const first={entry,line,runout:['2s','Th']},other={entry,line,runout:['Ac','Ah']};
    const initial=await api(view,first),unrelated=await api(view,other);
    const selector={entry,line,runout:['2s'],path:zeros(4)};
    flip(seek);
    await api(sweep,selector,500);await api(view,first,422);await api(view,other,422);
    flip(seek);
    eq(await api(view,first),initial);
    const turn=initial.result.nodes.find(n=>n.board.length===4);
    eq(turn.source_id,2);
    const header=Buffer.alloc(12),fd=fs.openSync(archive,'r');
    try {eq(fs.readSync(fd,header,0,12,0),12);} finally {fs.closeSync(fd);}
    const offset=12+header.readUInt32LE(8)+Math.floor(initial.io.read_bytes/2);
    flip(archive,offset);
    await api(sweep,selector,500);
    await api(sweep,{entry,line,...select},500);await api(sweep,{...selector,runout:['Ac']});
    await api(view,first,422);eq(await api(view,other),unrelated);await api(open,other,422);
    flip(archive,offset);
    eq(await api(view,first),initial);
    const body={entry,request:config};
    flip(copy,fs.statSync(copy).size-1);await api(flop,body,422);
    flip(copy,fs.statSync(copy).size-1);
    flip(archive,fs.statSync(archive).size-1);
    await api(open,body,422);await api(flop,body);
    fs.truncateSync(archive,1);
    await api(flop,body,422);
  },flags(dir));
  console.log('PASS altered weights, damaged seek index, branch isolation, damaged flop and truncated archive');
}
async function restart(dir) {
  let config,line,saved,first,original;
  await server(async ({api,solve})=>{
    eq(await api(lib),{enabled:true,entries:[]});
    ({config,line}=await example(api));
    assert(JSON.stringify(config).length>8192);
    const {job,state}=await solve(config),save=job+'/practice';
    original=state;
    for(const bad of [line.replace('b2-','b1-'),line.replace('Js','Jd'),line.replace('~m1','-expired~m1'),line.split('~')[0]])
      await api(save,{line:bad},422);
    eq((await api(lib)).entries,[]);
    first=await api(save,{line});saved=await api(save,{line});
    shape(saved,'PracticeEntry');assert.match(saved.entry,/^[a-f0-9]{32}$/);
    assert.notEqual(first.entry,saved.entry);
    eq([saved.line,saved.bytes,saved.iterations],[line,state.checkpoint_bytes,state.result.iterations]);
    near(saved.mean_gap_pct,50*state.result.gap/config.pot);
    for(const k of ['board','pot','stack'])eq(saved[k],config[k]);
    for(const k of ['oop','ip'])eq(saved[k],config[k].length);
    eq((await api(lib)).entries,[saved]);
  },flags(dir));
  await server(async ({api,wait,remove})=>{
    const {entry}=saved;
    eq((await api(lib)).entries,[saved]);
    await remove(first.entry,404);
    for(const route of [open,flop]) {
      await api(route,{entry:first.entry,request:config},404);
      await api(route,{entry,line:line.split('~')[0],runout:[]},409);
      for(const body of [{entry,line},{entry,runout:[]},{entry,line,runout:[],request:config},{entry,request:config,runout:[]}])
        await api(route,body,422);
      for(const cards of malformed)await api(route,{entry,request:{...config,export_runout:cards}},422);
      for(const change of [{iterations:2},{stack:config.stack-1},{oop:config.oop.slice(0,-1)},{backend:'auto'}])
        await api(route,{entry,request:{...config,...change}},409);
    }
    const request={...config,export_runout:['2s']};
    await api(flop,{entry,request},422);await api(flop,{entry,line,runout:['2s']},422);
    for(const body of [{entry,request:config},{entry,line,runout:[]}]) {
      const fast=await api(flop,body);
      shape(fast,'PracticeFlopResult');
      eq(fast.request,config);eq(fast.result,original.result);
    }
    eq((await api(lib)).entries,[saved]);
    const reopened=await api(open,{entry,request},202);
    shape(reopened,'PracticeOpened');
    eq(reopened.request,request);eq(reopened.opened_at,saved.iterations);
    const restored=await wait(reopened.id),job='jobs/'+reopened.id;
    await api(job+'/practice',{line},422);
    eq(restored.opened_at,saved.iterations);eq(restored.result.iterations,saved.iterations);
    assert(restored.result.nodes.some(n=>n.board.join('')===config.board.join('')+'2s'));
    eq((await api(job+'/view',{runout:[]})).result.nodes[0].combos,original.result.nodes[0].combos);
    const again=await api(open,{entry,line,runout:['2s']},202);
    eq(again.request,reopened.request);
    eq((await wait(again.id)).result.nodes,restored.result.nodes);
    eq(await remove(entry),{deleted:true});await remove(entry,404);
    await api(open,{entry,request:config},404);await api(flop,{entry,line,runout:[]},404);
    eq((await api(lib)).entries,[]);
  },flags(dir));
  console.log('PASS saved drill replacement, stale IDs, exact recovery and deletion');
}
async function legacy(dir) {
  let config,line,saved,original,expected,files,seek;
  const runout=['2s','Th'],current=process.env.POKERLAB_BIN;
  try {
    process.env.POKERLAB_BIN=path.resolve(process.env.POKERLAB_LEGACY_BIN);
    await server(async ({api,solve})=>{
      eq((await api('openapi.json')).info.version,'0.36.0');
      ({config,line}=await example(api));
      const {job}=await solve(config);
      saved=await api(job+'/practice',{line});
      expected=(await api(job+'/view',{runout})).result;
      files=['.rrcp','.flop'].map(s=>path.join(dir,saved.entry+s));
      original=files.map(f=>hash(fs.readFileSync(f)));
      seek=path.join(dir,saved.entry+'.seek');
      assert(!fs.existsSync(seek));
    },flags(dir));
  } finally {
    if(current==null)delete process.env.POKERLAB_BIN;
    else process.env.POKERLAB_BIN=current;
  }
  const {entry}=saved,body={entry,line};
  await server(async ({api,wait})=>{
    await api(sweep,{...body,...select},410);
    await api(view,{...body,runout},410);
    await api(view,{entry,request:{...config,export_runout:runout}},410);
    eq((await api(flop,{...body,runout:[]})).request,config);
    const {id}=await api(open,{...body,runout:[]},202);
    await wait(id);
    const full=(await api('jobs/'+id+'/view',{runout})).result;
    const {flop_quality,turn_quality,river_quality,...old}=full;
    eq(old,expected);
    for(const [i,quality] of [flop_quality,turn_quality,river_quality].entries()) {
      const ids=expected.nodes.filter(x=>x.board.length===i+3).map(n=>String(n.id));
      assert(ids.length);eq(Object.keys(quality).sort(),ids.sort());
    }
    expected=full;
    assert(!fs.existsSync(seek));
    const route='jobs/'+id+'/practice-index';
    await api(route,{...body,runout:[]},422);await api(route,{entry},422);
    await api(route,{...body,entry:'c'.repeat(32)},404);
    await api(route,{entry,line:line.split('~')[0]},422);
    for(const file of files) {
      flip(file);await api(route,body,422);assert(!fs.existsSync(seek));flip(file);
    }
    const result=await api(route,body);
    shape(result,'PracticeIndexed');assert(result.indexed&&result.bytes>0);
    eq(result.bytes,fs.statSync(seek).size);
    await api(route,body,422);
    eq((await api(lib)).entries,[saved]);
    eq(files.map(f=>hash(fs.readFileSync(f))),original);
    await compareIndex(api,saved,config,runout,expected);
  },flags(dir));
  await server(async ({api})=>{
    eq((await api(lib)).entries,[saved]);
    await compareIndex(api,saved,config,runout,expected);
  },flags(dir));
}
async function readOnly() {
  await server(async ({api})=>{
    const row=(await api(pack)).entries.find(x=>x.street_bytes),{entry,line}=row;
    const free=deck.filter(c=>!row.board.includes(c));
    let body;
    for(const n of [0,1]) {
      body={entry,line,runout:free.slice(0,n),path:zeros(3+2*n)};
      const doc=await api(pack+'/sweep',body);
      shape(doc,'PracticePackSweepResult');
      assert(!doc.request.save_checkpoint&&doc.io.archive_bytes===row.street_bytes);
      assert(doc.io.read_bytes>0&&doc.io.read_bytes<=row.street_bytes);
      const expected=await api(pack+'/view',{entry,line,runout:free.slice(0,n+1)});
      compareSweep(doc,body,expected.result);
    }
    for(const [patch,status] of [[{path:[0,0]},422],[{line:'different'},409],[{request:{}},422],[{entry:'f'.repeat(32)},404]])
      await api(pack+'/sweep',{...body,...patch},status);
  },['--street-pack',path.resolve(process.env.POKERLAB_STREET_PACK)]);
}
if(require.main===module)validate();
