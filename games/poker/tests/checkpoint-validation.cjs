'use strict';
// All state and solver files belong to local, disposable service processes.
const assert=require('node:assert/strict');
const {setTimeout:sleep}=require('node:timers/promises');
const {crc32}=require('node:zlib');
const fs=require('node:fs');
const path=require('node:path');
const {tmpdir}=require('node:os');
const {spawnSync}=require('node:child_process');
const {createConnection}=require('node:net');
const {once}=require('node:events');
const {run}=require('./service.cjs');
const {deck,deals,near,sum}=require('./equity-oracles.cjs');

async function measure(fn) {
  const start=performance.now();
  const value=await fn();
  return [value,Math.round((performance.now()-start)*1000)/1000];
}

function checkpoints({base,api}) {
  async function request(route='',body=null,status=200,method=null) {
    const binary=Buffer.isBuffer(body);
    const response=await fetch(base+'/api/jobs'+route,{
      method:method||(body==null?'GET':'POST'),
      body:body==null?undefined:binary||typeof body==='string'?body:JSON.stringify(body),
      headers:{'Content-Type':binary?'application/octet-stream':'application/json'},
      redirect:'error',signal:AbortSignal.timeout(120000),
    });
    const type=response.headers.get('content-type');
    if(![status].flat().includes(response.status)) {
      const info=await response.text();
      assert.fail(route+' returned '+response.status+', expected '+status+': '+info.slice(0,120));
    }
    if(type?.startsWith('application/octet-stream')) {
      assert.match(response.headers.get('content-disposition'),/\.rrcp/);
      return Buffer.from(await response.arrayBuffer());
    }
    if(type?.startsWith('text/plain')) {
      assert.equal(response.status,422);
      return response.text();
    }
    return response.json();
  }
  async function wait(id,status='done') {
    const until=performance.now()+30000;
    while(performance.now()<until) {
      const task=await request('/'+id+'?summary=true');
      if([status].flat().includes(task.status)&&(status!=='paused'||(task.checkpoint_ready&&task.checkpoint_iteration===task.current)))
        return request('/'+id);
      assert.ok(!['done','cancelled','error'].includes(task.status),task.error||task.status);
      await sleep(15);
    }
    assert.fail('Job timeout, expected '+status);
  }
  const submit=async q=>(await request('',q,202)).id;
  const solve=async (q,status)=>wait(await submit(q),status);
  const snapshot=id=>request('/'+id+'/checkpoint');
  const view=(id,runout,status)=>request('/'+id+'/view',{runout},status);
  const resume=(id,iterations,extra={},status=202)=>request('/'+id+'/resume',{iterations,...extra},status);
  const pause=(id,on=true)=>request('/'+id,{pause:on},200,'PATCH');
  const cancel=id=>request('/'+id,null,200,'DELETE');
  return {request,wait,submit,solve,snapshot,view,resume,pause,cancel,api,base};
}

function server(fn,args=[],env={}) {
  assert.ok(!process.env.POKERLAB_URL,'Checkpoint validation requires fresh local processes');
  return run(s=>fn(checkpoints(s)),args,env);
}
async function scratch(fn) {
  const dir=fs.mkdtempSync(path.join(tmpdir(),'pokerlab-qa-'));
  try{await fn(dir);} finally {fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});}
}

async function cache(dir) {
  const cfg={board:['2c','5d','8s','Jh','Kc'],oop:['AsAd','7h6h'],ip:['QcQd'],pot:100,stack:200,
    bets:[50],iterations:100,collect_curve:true};
  async function cold(overrides={}) {
    let result;
    await server(async c=>{result=await c.solve({...cfg,...overrides});},[],{POKERLAB_CACHE:dir});
    return result;
  }
  const first=await cold(),second=await cold();
  assert.deepEqual([first.source,second.source],['cpu','disk']);
  assert.deepEqual(first.result,second.result);
  assert.equal(second.result.curve.at(-1).gap,second.result.gap);
  const files=fs.readdirSync(dir).filter(f=>/^study-.*\.json$/.test(f));
  assert.equal(files.length,1);
  fs.writeFileSync(path.join(dir,files[0]),'[');
  assert.equal((await cold()).source,'cpu');
  assert.equal((await cold({stack:300})).source,'cpu');
}

const flop=['As','Kd','2h'], line=['Td','7h'], history=[0,17,17,10,10,0];
const replay={
  board:flop,oop:['AhAc'],ip:['KsKh',{combo:'QcQd',weight:.375}],
  pot:100,stack:90,bets:[],min_bet:2,threads:3,algorithm:'dcfr',iterations:3,
  collect_curve:true,root_only:false,export_runout:line,backend:'cpu',exact_actions:[
    {prior:[[0,17,17],[10,10]],path:[0],to:[37,63]},
    {prior:[[17,17],[10,10]],path:[0],to:[23]},
    {prior:[[0,17,17]],path:[],to:[10]},
    {prior:[[17,17]],path:[],to:[10]},
    {prior:[],path:[],to:[17]},{path:[0],to:[17]},
  ],
};
function follow(result,path) {
  let node=result.nodes[0];
  for(const to of path) {
    const edges=node.actions.filter(a=>a.label!=='Fold'&&a.to===to);
    assert.equal(edges.length,1);
    const edge=edges[0];
    if(edge.child===null) assert.equal(edge.runouts.length,1);
    node=result.nodes[edge.child??edge.runouts[0].child];
  }
  return node;
}
function policy(r,cards) {
  assert.deepEqual(r.export_runout,cards);
  near(r.oop_ev+r.ip_ev,100,5e-9);
  assert.equal(r.exported_nodes,r.nodes.length);assert.equal(r.lock_count,3);
  for(const n of r.nodes) assert.deepEqual(n.board,[...flop,...cards].slice(0,n.board.length));
  const locked=r.nodes.flatMap(n=>n.combos.filter(c=>c.locked));
  assert.equal(locked.length,cards.join()===line.join()?3:0);
  if(cards.length<2) return;
  for(const [path,amounts] of [[history,[0,37,63]],[history.slice(1),[0,23]]]) {
    const river=follow(r,path);
    assert.deepEqual(river.board,[...flop,...cards]);
    assert.equal(river.pot,154);
    assert.deepEqual(river.actions.map(a=>a.to),amounts);
  }
  if(locked.length) {
    const row=follow(r,history).combos.find(c=>c.combo==='KsKh');
    assert.ok(row.reach>0&&row.locked);
    assert.deepEqual(row.strategy,[.25,.5,.25]);
    [-27,-64,-90].forEach((v,i)=>near(row.action_ev[i],v,5e-9));
    near(row.ev,-61.25,5e-9);
  }
}

async function inspect(c,id,cfg,prior=0) {
  const state=await c.wait(id);
  const r=state.result;
  assert.deepEqual([r.backend,state.source,state.resumed_from,r.iterations,r.gpu],['cpu','cpu',prior,cfg.iterations,null]);
  assert.ok(state.checkpoint_ready&&state.indexed_view);
  const plan=await c.request('/estimate',cfg);
  assert.ok(plan.complete&&plan.fits);
  for(const k of ['node_count','strategy_cells','exported_nodes']) assert.equal(plan[k],r[k]);
  policy(r,line);
  const n=follow(r,history);
  assert.notEqual(n.id,n.source_id);
  assert.deepEqual(await c.request('/'+id+'/nodes/'+n.id),n);
  const query={node:n.id,combo:'KsKh',board:n.board};
  const path='/'+id+'/strategy';
  const answer=await c.request(path,query);
  assert.deepEqual(answer.row,n.combos.find(x=>x.combo==='KsKh'));
  assert.deepEqual(answer.actions,n.actions.map(({to,label})=>({to,label})));
  await c.request(path,{...query,board:[...flop,...line.toReversed()]},409);
  return r;
}

async function replayChecks() {
  let archive,original,swapped,cfg;
  await server(async c=>{
    const pilot=(await c.solve({...replay,iterations:1})).result;
    const lock=(h,combo,strategy)=>({node:follow(pilot,h).source_id,combo,strategy});
    cfg={...replay,locks:[lock(history,'KsKh',[.25,.5,.25]),...[37,63].map(to=>lock([...history,to],'AhAc',[0,1]))]};
    const id=await c.submit({...cfg,save_checkpoint:true});
    original=await inspect(c,id,cfg);
    archive=await c.snapshot(id);
    assert.deepEqual((await c.request('/checkpoint-info',archive)).request,cfg);
    for(const runout of [[],['Td'],['Td','8c'],line.toReversed(),line]) {
      const doc=await c.view(id,runout);
      assert.deepEqual(doc.request,{...cfg,export_runout:runout});
      policy(doc.result,runout);
      assert.deepEqual(doc.result.nodes[0].combos,original.nodes[0].combos);
      if(runout[0]==='Td') assert.deepEqual(follow(doc.result,history.slice(0,3)).combos,follow(original,history.slice(0,3)).combos);
      if(runout===line) assert.deepEqual(doc.result,original);
      if(runout[0]==='7h') swapped=doc;
    }
    await c.view(id,['Ah'],422);
    assert.deepEqual(await c.snapshot(id),archive);
  });
  await server(async c=>{
    assert.deepEqual(await c.request('/checkpoint-view?runout=7h,Td',archive),swapped);
    const opened=await c.request('/checkpoint-open?runout=7h,Td',archive,202);
    assert.deepEqual(opened.request,swapped.request);
    assert.deepEqual((await c.wait(opened.id)).result,swapped.result);
    assert.deepEqual((await c.view(opened.id,line)).result,original);
    const resumed=await c.resume(opened.id,8);
    const longer={...cfg,iterations:8};
    assert.deepEqual(resumed.request,longer);
    const extended=await inspect(c,resumed.id,longer,3);
    const fresh=await inspect(c,await c.submit({...longer,save_checkpoint:true}),longer);
    assert.deepEqual(extended,fresh);
  });
  await server(async c=>{
    async function reject(bad) {
      assert.ok((await c.request('/estimate',bad,422)).error);
      const state=await c.solve({...bad,save_checkpoint:true},'error');
      assert.ok(state.error&&!state.checkpoint_ready&&!state.result);
    }
    for(const prior of [null,[0,0],[[]],[[0,17]],[[0,17,0]],[[0,17,17,17]],[[17,17],[11,11]],
      [[0,0],[0,0],[0,0]],[[0,17,17],[10,10]]]) {
      await reject({...replay,exact_actions:[...replay.exact_actions,{prior,path:[0],to:[5]}]});
    }
    const jam=structuredClone(replay);
    jam.exact_actions[3].to.push(73);
    jam.exact_actions.push({prior:[[17,17],[73,73]],path:[],to:[5]});
    await reject(jam);
  });
  // Legacy CPU archives omit the backend. Explicitly selecting a backend on
  // resume must leave the stored game and all scheduled curve points intact.
  delete cfg.backend;
  cfg.iterations=37;
  let reference;
  await server(async c=>{
    const id=await c.submit({...cfg,save_checkpoint:true});
    const first=await inspect(c,id,cfg);
    assert.deepEqual(first.curve.map(p=>p.iterations),[25,37]);
    archive=await c.snapshot(id);
    assert.deepEqual(await c.request('/checkpoint-info',archive),{request:cfg,iterations:37,goal_met:false});
    for(const extra of ['pot=10','locks=','backend=','backend=CUDA','backend=null','backend=cpu&backend=cuda',
      'backend=cpu&iterations=53','backend=cpu&bets=10']) await c.request('/resume?iterations=52&'+extra,archive,409);
    await c.request('/resume?iterations=37&backend=cpu',archive,409);
    await c.resume(id,37,{backend:'cpu'},409);
    for(const extra of [...[null,'','CPU','gpu',true,{cuda:null}].map(backend=>({backend})),
      {backend:'auto',pot:99},{backend:'cpu',locks:[]},{exact_actions:[]}]) await c.resume(id,52,extra,422);
    assert.deepEqual(await c.snapshot(id),archive);
    const end={...cfg,iterations:52};
    reference=await inspect(c,await c.submit({...end,save_checkpoint:true}),end);
    assert.deepEqual(reference.curve.map(p=>p.iterations),[25,50,52]);
  });
  await server(async c=>{
    const {id}=await c.request('/checkpoint-open',archive,202);
    const before=await c.wait(id);
    policy(before.result,line);
    for(const [upload,backend] of [[true,'cuda'],[false,'cuda'],[true],[false],[false,'auto']]) {
      const extra=backend?{backend}:{};
      const start=upload?await c.request('/resume?iterations=52'+(backend?'&backend='+backend:''),archive,202)
        :await c.resume(id,52,extra);
      assert.notEqual(start.id,id);
      assert.equal(start.resumed_from,37);
      const expected={...cfg,iterations:52,...extra};
      assert.deepEqual(start.request,expected);
      if(backend==='cuda'||backend==='auto') {
        const task=await c.wait(start.id,backend==='cuda'?['done','error']:'done');
        if(task.status==='error'){
          assert.match(task.error,/cuda/i);assert.ok(!task.result);
        } else if(task.result.backend==='cuda') {
          assert.equal(task.result.backend,'cuda');
          assert.equal(task.result.gpu.iterations,15);
          policy(task.result,line);
          const portable=({backend,gpu,...report})=>report;
          function equivalent(x,y) {
            if(typeof y==='number') return near(x,y,1e-8);
            if(!y || typeof y!=='object') return assert.equal(x,y);
            assert.deepEqual(Object.keys(x).sort(),Object.keys(y).sort());
            for(const key in y) equivalent(x[key],y[key]);
          }
          equivalent(portable(task.result),portable(reference));
        } else {assert.equal(backend,'auto');assert.deepEqual(task.result,reference);}
      } else assert.deepEqual(await inspect(c,start.id,expected,37),reference);
    }
    assert.deepEqual(await c.snapshot(id),archive);
    assert.deepEqual((await c.wait(id)).result,before.result);
  });
  console.log('PASS multi-street exact sizing, node locks and retained/uploaded CPU resumes');
}

const turn={board:[...flop,'7s'],oop:['AhAc','3c4c'],ip:['KsKh','QdQh'],pot:100,stack:100,
  bets:[50],raises:[100],max_raises:1,threads:2,collect_curve:true};
function checksum(body){
  const footer=Buffer.alloc(4);footer.writeUInt32LE(crc32(body));
  return Buffer.concat([body,footer]);
}
async function restart() {
  const files=[];
  await server(async c=>{
    const id=await c.submit({...turn,iterations:1});
    const seed=await c.wait(id);
    assert.ok(!seed.checkpoint_ready);await c.request('/'+id+'/checkpoint',null,409);
    const edge=seed.result.nodes[1].actions[0].runouts.find(r=>r.card==='Ah');
    const locks=[{node:0,combo:'AhAc',strategy:[.25,.75]},{node:edge.child,combo:'3c4c',strategy:[.6,.4]}];
    for(const algorithm of ['cfr_plus','dcfr']) {
      const cfg={...turn,locks,algorithm,iterations:37};
      const job=await c.submit({...cfg,save_checkpoint:true});
      const state=await c.wait(job);
      const data=await c.snapshot(job);
      assert.equal(state.checkpoint_iteration,37);
      assert.equal(data.length,state.checkpoint_bytes);
      assert.equal(data.subarray(0,4).toString(),'RRCP');
      files.push({cfg,data,job});
    }
  });
  await server(async c=>{
    for(const {cfg,data,job} of files) {
      await c.request('/'+job,null,404);
      await c.request('/resume?iterations=82',data.subarray(0,-1),422);
      const bad=Buffer.from(data);bad[bad.length>>1]^=1;
      await c.request('/checkpoint-info',bad,422);
      const size=data.readUInt32LE(8);
      const meta=JSON.parse(data.subarray(12,12+size));
      meta.request.pot++;
      const changed=Buffer.from(JSON.stringify(meta)),prefix=Buffer.from(data.subarray(0,12));
      prefix.writeUInt32LE(changed.length,8);
      await c.request('/resume?iterations=82',checksum(Buffer.concat([prefix,changed,data.subarray(12+size,-4)])),422);
      const start=await c.request('/resume?iterations=82',data,202);
      assert.equal(start.resumed_from,37);
      const expected={...cfg,iterations:82};
      assert.deepEqual(start.request,expected);
      const state=await c.wait(start.id);
      assert.equal(state.checkpoint_iteration,82);
      assert.deepEqual(state.result,(await c.solve(expected)).result);
      assert.deepEqual(state.result.curve.map(r=>r.iterations),[25,50,82]);
      assert.equal((await c.request('/checkpoint-info',await c.snapshot(start.id))).iterations,82);
    }
  });
  for(const collect_curve of [true,false]) await server(async c=>{
    const cfg={...turn,iterations:82,target_gap:1000,save_checkpoint:true,export_runout:[],collect_curve};
    const original=await c.submit(cfg),r=(await c.wait(original)).result;
    assert.equal(r.iterations,25);assert.equal(r.stop_reason,'target');assert.ok(r.gap>0);
    const data=await c.snapshot(original);
    for(const suffix of ['','&target_gap=0']) await c.request('/resume?iterations=52'+suffix,data,409);
    const {id}=await c.request('/checkpoint-open',data,202);
    assert.equal((await c.wait(id)).result.gap,r.gap);
    await c.resume(id,52,{},409);await c.resume(id,25,{target_gap:0},409);
    for(const target_gap of [r.gap,r.gap+1,1000,1001]) await c.resume(id,52,{target_gap},409);
    for(const target_gap of [null,-1,'0',false,{},[]]) await c.resume(id,52,{target_gap},422);
    await c.request('/'+id+'/resume','{"iterations":52,"target_gap":1,"target_gap":0}',422);
    const patch={target_gap:0,backend:'cpu'};
    const child=await c.resume(id,52,patch);
    assert.equal(child.resumed_from,25);
    const expected={...cfg,iterations:52,...patch};delete expected.save_checkpoint;
    assert.deepEqual(child.request,expected);
    const solved=(await c.wait(child.id)).result;
    assert.deepEqual(solved,(await c.solve(expected)).result);
    if(collect_curve) assert.deepEqual(solved.curve[0],r.curve[0]);
    const saved=await c.snapshot(child.id),info=await c.request('/checkpoint-info',saved);
    assert.equal(info.goal_met,false);assert.deepEqual(info.request,expected);
    assert.deepEqual(await c.snapshot(original),data);
    await c.resume(child.id,53,{target_gap:0},409);
    const later=await c.request('/resume?iterations=53',saved,202);
    assert.equal((await c.wait(later.id)).current,53);
  });
  console.log('PASS DCFR and CFR+ restart, convergence target and invalid archive cases');
}

const paths=[[],['5c'],['5c','Jd'],['5c','Ks'],['Jd','5c']];
function verifyView(q,original,runout,doc,prior) {
  const {result:r}=doc;
  assert.deepEqual(doc.request,{...q,root_only:false,export_runout:runout});
  assert.deepEqual(r.export_runout,runout);
  assert.equal(r.backend,'cpu');assert.equal(r.gpu,null);
  for(const k of ['iterations','stop_reason','algorithm','lock_count','threads','oop_ev','ip_ev','gap',
    'mean_gap_pct','curve','node_count','strategy_cells','accumulator_bytes','pairs']) assert.deepEqual(r[k],original[k],k);
  assert.equal(r.nodes.length,[4,16,52][runout.length]);assert.equal(r.exported_nodes,r.nodes.length);
  let last=-1;
  const children=[];
  for(const [i,n] of r.nodes.entries()) {
    assert.equal(n.id,i);assert.ok(last<n.source_id&&n.source_id<r.node_count);last=n.source_id;
    assert.deepEqual(n.board,q.board.concat(runout).slice(0,n.board.length));
    const previous=prior.get(n.source_id);
    if(previous) for(const k of ['board','pot','actor','combos']) assert.deepEqual(n[k],previous[k]);
    for(const a of n.actions) {
      if(a.child!==null) {
        assert.ok(i<a.child&&a.child<r.nodes.length);children.push(a.child);
        assert.deepEqual(r.nodes[a.child].board,n.board);assert.notEqual(r.nodes[a.child].actor,n.actor);
      }
      if(a.runouts.length) {
        assert.equal(a.runouts.length,1);
        const [{child,card}]=a.runouts;
        assert.ok(i<child&&child<r.nodes.length);children.push(child);
        assert.deepEqual(r.nodes[child].board,[...n.board,card]);assert.equal(r.nodes[child].actor,'oop');
      }
    }
    const hands=q[n.actor].map(row=>row.combo??row).filter(h=>!n.board.includes(h.slice(0,2))&&!n.board.includes(h.slice(2)));
    assert.deepEqual(n.combos.map(x=>x.combo),hands);
    for(const row of n.combos) {
      const lock=q.locks.find(l=>l.node===n.source_id&&l.combo===row.combo);
      assert.equal(row.locked,Boolean(lock));
      if(lock) assert.deepEqual(row.strategy,lock.strategy);
      assert.ok(row.reach>=0&&row.reach<=1);
      assert.equal(row.strategy.length,n.actions.length);assert.equal(row.action_ev.length,n.actions.length);
      assert.ok(row.strategy.every(x=>x>=0&&x<=1));near(sum(row.strategy),1);
      if(row.reach===0) assert.ok(row.action_ev.every(x=>x===null));
      else near(sum(row.strategy.map((p,k)=>p*row.action_ev[k])),row.ev,1e-8);
    }
    const total=sum(n.combos.map(r=>r.reach));
    if(total) near(total,1);
  }
  assert.deepEqual(children.sort((a,b)=>a-b),r.nodes.slice(1).map(n=>n.id));
}

async function indexedViews() {
  const t=2+13*(4+3*48*4);
  const q={board:['Js','8h','4c'],pot:11,stack:195,bets:[50],threads:2,
    oop:['AsKh',{combo:'5c5d',weight:.5},'JdKc'],ip:['QhQc',{combo:'AdKd',weight:.125},'9h8s'],
    iterations:6,backend:'cpu',algorithm:'dcfr',export_runout:[],collect_curve:true,
    locks:[{node:0,combo:'AsKh',strategy:[.25,.75]},{node:t,combo:'AsKh',strategy:[.875,.125]},
      {node:t+2+35*4,combo:'AsKh',strategy:[0,1]}]};
  let data,original;
  const views=[],timings=[];
  await server(async c=>{
    const id=await c.submit({...q,save_checkpoint:true});
    original=(await c.wait(id)).result;data=await c.snapshot(id);
    const prior=new Map();
    for(const runout of paths) {
      const [doc,ms]=await measure(()=>c.view(id,runout));
      verifyView(q,original,runout,doc,prior);
      for(const n of doc.result.nodes) prior.set(n.source_id,n);
      views.push(doc);timings.push({runout,view_ms:ms});
    }
    assert.deepEqual(await c.snapshot(id),data);
  });
  await server(async c=>{
    for(const body of [data.subarray(0,-5),Buffer.concat([data.subarray(0,-4),Buffer.from('extra')])]) {
      const bad=checksum(body);
      await c.request('/checkpoint-info',bad,422);
      const {id}=await c.request('/checkpoint-open',bad,202);
      const error=await c.wait(id,'error');
      assert.ok(error.error&&!error.checkpoint_ready&&!error.indexed_view&&!error.result);
      await c.request('/'+id+'/checkpoint',null,409);await c.view(id,[],409);await c.resume(id,8,{},409);
    }
    const bad=Buffer.from(data);bad[bad.length-1]^=1;
    await c.request('/checkpoint-open',bad,422);
    const [opened,ms]=await measure(async()=>{
      const {id}=await c.request('/checkpoint-open',data,202);
      return {id,state:await c.wait(id)};
    });
    const {id,state}=opened;
    assert.equal(state.opened_at,original.iterations);assert.equal(state.checkpoint_bytes,data.length);
    assert.ok(state.indexed_view&&state.checkpoint_ready&&state.view_index_bytes>0);
    assert.deepEqual(state.result,original);
    for(const [i,runout] of paths.entries()) {
      const [doc,elapsed]=await measure(()=>c.view(id,runout));
      assert.deepEqual(doc,views[i]);
      timings[i].reopened_ms=elapsed;
    }
    assert.deepEqual(await c.wait(id),state);
    console.log('PASS indexed private views, open latency (ms)',ms,'views',JSON.stringify(timings));
  });
}


async function bookConfig(api,n=9,mixed=false) {
  const amounts=mixed?[0,0,0,0,5,0,13,0,0,1]:n===6?[0,0,0,5,0,1]:[0,0,0,0,5,0,1,0,0];
  const history=amounts.map(a=>a>1?{action:'raise_to',to:a}:{action:a?'call':'fold'});
  const {board,oop,ip,pot,stack,min_bet,version}=await api('study/book_ranges',
    {players:n,sb:1,bb:2,buy_in:200,ante:0,history,board:['Js','8h','4c']});
  const cfg={board,oop,ip,pot,stack,min_bet,bets:[50],iterations:200,algorithm:'dcfr',
    threads:8,export_runout:[],backend:'auto',large_tree:true};
  if(mixed) cfg.street_menus=[{street:'flop',bets:[33,75],raises:[70],max_raises:1,allow_all_in:false}];
  return {cfg,version};
}

async function estimates() {
  let large;
  await server(async ({api,request})=>{
    const six=(await bookConfig(api,6)).cfg,nine=(await bookConfig(api)).cfg,mixed=(await bookConfig(api,9,true)).cfg;
    large={...six,street_menus:mixed.street_menus};
    const huge={...six,bets:[20,50,70,100],raises:[50,100],max_raises:4};
    const estimate=q=>request('/estimate',q);
    for(const [q,nodes,cells,cap,reasons] of [
      [six,85264,198409328,118,['work']],[nine,85264,32144528,739,[]],
      [mixed,255790,63436664,373,[]],[large,255790,595230311,38,['tree_bytes','work']],
      [huge,null,null,0,['node_count','tree_bytes','work']]]) {
      const plan=await estimate(q);
      for(let i=0;i<4;i++) assert.deepEqual(await estimate(q),plan);
      assert.equal(plan.complete,nodes!==null);assert.equal(plan.fits,!reasons.length);
      assert.deepEqual([...plan.reasons].sort(),reasons.sort());assert.equal(plan.max_iterations,cap);
      if(nodes) assert.deepEqual([plan.node_count,plan.strategy_cells],[nodes,cells]);
      else assert.ok(plan.node_count>2e6);
    }
    assert.ok((await estimate({...six,iterations:118})).fits);
    assert.ok(!(await estimate({...six,iterations:119})).fits);
    assert.deepEqual((await estimate({...large,iterations:1})).reasons,['tree_bytes']);
    const p=await estimate({...large,export_runout:['5c','Jd']});
    assert.equal(p.limits.export_bytes,96000000);assert.ok(p.reasons.includes('export_bytes'));
  },['--workstation']);
  await server(async c=>{
    const estimate=patch=>c.request('/estimate',{...large,...patch});
    const reports=[];
    for(const export_runout of paths.slice(0,3)) reports.push(await estimate({export_runout}));
    const [flop,turn,river]=reports;
    assert.ok(reports.every(x=>x.fits&&x.complete));
    assert.deepEqual([flop.max_iterations,flop.tree_bytes,flop.strategy_cells,flop.limits.tree_bytes,flop.limits.work],
      [223,9662835600,595230311,10000000000,360000000000]);
    assert.deepEqual(reports.map(r=>r.exported_nodes),[10,46,154]);
    const all=large.oop.concat(large.ip);
    function size(runout,branches,links,count) {
      const survivors=all.map(x=>x.combo??x).filter(h=>!runout.includes(h.slice(0,2))&&!runout.includes(h.slice(2)));
      assert.equal(survivors.length,count);
      return 4*branches*(1080+2*900+1800)+2*branches*count*(1080+2*72+144+2*36)+links*810;
    }
    assert.equal(all.length,2327);
    assert.equal(flop.export_bytes,14785362+10*1800+all.length*(5*144+13*36));
    assert.equal(turn.export_bytes-flop.export_bytes,size(paths[1],9,27,2231));
    assert.equal(river.export_bytes-turn.export_bytes,size(paths[2],27,0,2139));
    assert.equal(river.limits.export_bytes,256000000);
    assert.ok((await estimate({export_runout:undefined})).reasons.includes('export_bytes'));
    assert.ok((await estimate({iterations:223})).fits);
    assert.deepEqual((await estimate({iterations:224})).reasons,['work']);
    const normal=await estimate({large_tree:false});
    assert.equal(normal.limits.tree_bytes,96000000);assert.ok(normal.reasons.includes('tree_bytes'));
  },['--high-memory']);
  await server(async c=>assert.ok((await c.request('/estimate',large)).reasons.includes('workstation')));
  console.log('PASS structural estimates, memory and work limits, weighted 6/9 player menus');
}

async function importGuards() {
  const bin=path.resolve(process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':''));
  for(const flags of [['--workstation'],['--high-memory'],['--high-memory','--workstation']]) {
    const result=spawnSync(bin,[...flags,'--bind','192.0.2.17:0'],{windowsHide:true,encoding:'utf8',timeout:5000});
    assert.ok(result.status!==0&&result.status!==null);assert.match(result.stderr,/loopback/);
  }
  async function begin(c,route,framing,expected) {
    const {port,host}=new URL(c.base);
    const sock=createConnection({host:'127.0.0.1',port:Number(port)});
    sock.setTimeout(5000,()=>sock.destroy(new Error('Upload guard timeout')));
    await once(sock,'connect');
    const response=async code=>{
      const [head]=await once(sock,'data');
      assert.equal(Number(head.toString().split(' ')[1]),code);
    };
    const status=response(expected);
    sock.write(['POST /api/jobs/'+route+' HTTP/1.1','Host: '+host,'Content-Type: application/octet-stream',
      framing,'Expect: 100-continue','Connection: close','',''].join('\r\n'));
    await status;
    if(expected!==100) sock.destroy();
    return {sock,response};
  }
  await server(async c=>{
    const a=await begin(c,'checkpoint-info','Content-Length: 1',100);
    const b=await begin(c,'resume?iterations=30','Transfer-Encoding: chunked',100);
    try{
      for(const name of ['checkpoint-info','resume?iterations=30']) await begin(c,name,'Content-Length: 1',429);
      await begin(c,'checkpoint-info','Content-Length: 104857601',413);
      const pending=Promise.all([a.response(422),b.response(422)]);
      a.sock.write('x');b.sock.write('1\r\nx\r\n0\r\n\r\n');
      await pending;
      await c.request('/checkpoint-info',Buffer.from('x'),422);
    } finally {a.sock.destroy();b.sock.destroy();}
  });
  for(const [profile,bytes,status] of [['--workstation',5*2**30,413],['--high-memory',10*2**30+1,413],['--high-memory',10*2**30,100]]) {
    await server(async c=>{
      const {sock}=await begin(c,'checkpoint-info','Content-Length: '+bytes,status);
      try{
        if(status===100) await c.request('',{...(await bookConfig(c.api)).cfg,iterations:1,backend:'cpu'},429);
      } finally {sock.destroy();}
    },[profile]);
  }
  console.log('PASS loopback-only profiles, bounded import concurrency and large upload sizes');
}

async function residency() {
  const cfg={board:flop,oop:['AhAc','3c4c'],ip:['KsKh'],pot:100,stack:50,bets:[50],iterations:600,
    root_only:true,save_checkpoint:true,collect_curve:true};
  let partial,paused;
  await server(async c=>{
    const jobs=[];
    for(let i=0;i<4;i++) {
      const id=await c.submit(cfg);jobs.push(id);
      await c.pause(id);await c.wait(id,'paused');
    }
    partial=await c.snapshot(jobs[0]);
    paused=(await c.request('/checkpoint-info',partial)).iterations;
    assert.ok(paused>0&&paused<600);
    assert.match((await c.request('',cfg,429)).error,/4/);
    await c.request('/resume?iterations='+(paused+2),partial,429);
    await c.pause(jobs[0],false);
    const until=performance.now()+5000;
    while((await c.request('/'+jobs[0])).current<=paused){assert.ok(performance.now()<until);await sleep(20);}
    assert.equal((await c.cancel(jobs[0])).status,'cancelled');
    let replacement;
    do {
      await sleep(25);assert.ok(performance.now()<until);
      replacement=await c.request('',{...cfg,iterations:2},[202,429]);
    } while(!replacement.id);
    assert.equal((await c.wait(replacement.id)).current,2);
    for(const id of jobs.slice(1)) await c.cancel(id);
  });
  await server(async c=>{
    const iterations=paused+5;
    const resumed=await c.request('/resume?iterations='+iterations,partial,202);
    const direct=await c.solve({...cfg,iterations,save_checkpoint:false});
    assert.deepEqual((await c.wait(resumed.id)).result,direct.result);
  });
  let q,data,direct;
  await server(async c=>{
    const {cfg}=await bookConfig(c.api);
    q={...cfg,iterations:3,backend:'cpu',oop:cfg.oop.slice(0,7),ip:cfg.ip.slice(-8),save_checkpoint:true};
    await c.request('/estimate',{...q,high_memory:true},422);
    const id=await c.submit(q);const task=await c.wait(id);
    data=await c.snapshot(id);
    assert.ok(data.length>1024*1024&&data.length<100*1024*1024);
    assert.equal(task.checkpoint_bytes,data.length);
    assert.equal((await c.request('/checkpoint-info',data)).iterations,3);
    await c.resume(id,3,{},409);await c.resume(id,4,{bets:[]},422);
    const child=await c.resume(id,5);
    assert.equal(child.resumed_from,3);
    const result=await c.wait(child.id);
    direct=(await c.solve({...q,iterations:5,save_checkpoint:false})).result;
    assert.deepEqual(result.result,direct);
    const upload=await c.request('/resume?iterations=5',data,202);
    assert.deepEqual((await c.wait(upload.id)).result,direct);
  },['--high-memory']);
  await server(async c=>{
    await c.request('',q,409);
    for(const route of ['/checkpoint-info','/checkpoint-view','/resume?iterations=5']) await c.request(route,data,422);
    assert.deepEqual((await c.solve({...q,iterations:5,large_tree:false})).result,direct);
  });
  await server(async c=>{
    const id=await c.submit({...q,iterations:1500});
    await c.pause(id);await c.request('',q,429);
    const small={...q,large_tree:false,iterations:1,bets:[]};
    assert.equal((await c.solve(small)).status,'done');await c.cancel(id);
    const until=performance.now()+5000;
    let replacement;
    do{
      await sleep(25);assert.ok(performance.now()<until);
      replacement=await c.request('',{...small,large_tree:true},[202,429]);
    }while(!replacement.id);
    assert.equal((await c.wait(replacement.id)).status,'done');
  },['--workstation']);
  console.log('PASS pause residency cap, cancellation, checkpoint streaming and separate large-job capacity');
}

const wideBoard=[...flop,'7s'];
const hands=[...deals(deck.filter(c=>!wideBoard.includes(c)),2)].map(x=>x.join(''));
const wide={board:wideBoard,oop:hands.slice(0,512),ip:hands.slice(-512),pot:100,stack:200,bets:[50],raises:[],
  iterations:1,save_checkpoint:true,threads:8,export_runout:[],collect_curve:true,algorithm:'dcfr',backend:'cpu'};
async function increments() {
  async function over(c,id) {
    const failed=await c.wait(id,'error');
    assert.match(failed.error,/Work limit/);
    assert.ok(!failed.result);assert.equal(failed.current,failed.resumed_from);
  }
  let cap,data,view,extended,partial,n;
  await server(async c=>{
    const plan=await c.request('/estimate',wide);
    cap=plan.max_iterations;
    assert.equal(cap,Math.floor(500000000/plan.work_per_pass)-2);assert.ok(cap>1&&cap<9900);
    const beyond={...wide,iterations:cap+1};
    assert.deepEqual((await c.request('/estimate',beyond)).reasons,['work']);
    await over(c,await c.submit(beyond));
    await c.request('/estimate',{...beyond,completed:cap},422);
    const id=await c.submit({...wide,iterations:cap});
    assert.equal((await c.wait(id)).current,cap);
    await c.resume(id,cap+1,{completed:cap},422);
    await c.resume(id,20001,{},409);
    await over(c,(await c.resume(id,2*cap+1)).id);
    const next=await c.resume(id,cap+1);
    assert.equal(next.resumed_from,cap);
    const result=await c.wait(next.id);
    assert.equal(result.checkpoint_iteration,cap+1);
    await c.resume(id,cap+1,{target_gap:0},409);
    assert.ok(result.indexed_view);
    data=await c.snapshot(next.id);view=await c.view(next.id,['Ts']);
    assert.equal(view.result.iterations,cap+1);
  });
  await server(async c=>{
    assert.equal((await c.request('/checkpoint-info',data)).iterations,cap+1);
    assert.deepEqual(await c.request('/checkpoint-view?runout=Ts',data),view);
    const opened=await c.request('/checkpoint-open?runout=Ts',data,202);
    assert.equal(opened.opened_at,cap+1);
    assert.deepEqual((await c.wait(opened.id)).result,view.result);
    await over(c,(await c.request('/resume?iterations='+(2*cap+2),data,202)).id);
    const next=await c.request('/resume?iterations='+(cap+2),data,202);
    assert.equal(next.resumed_from,cap+1);
    extended=(await c.wait(next.id)).result;
  });
  await server(async c=>{
    await over(c,await c.submit({...wide,iterations:cap+1}));
    const direct=await c.solve({...wide,large_tree:true,iterations:cap+2});
    assert.deepEqual(direct.result,extended);
    const big={...wide,bets:[25,50],large_tree:true,iterations:2};
    const plan=await c.request('/estimate',big);
    cap=plan.max_iterations;
    assert.equal(cap,Math.floor(64000000000/plan.work_per_pass)-2);
    const id=await c.submit(big);
    assert.equal((await c.wait(id)).current,2);
    await over(c,(await c.resume(id,cap+3)).id);
    const start=await c.resume(id,cap+2);
    const until=performance.now()+15000;
    while((await c.request('/'+start.id+'?summary=true')).current<=2){
      assert.ok(performance.now()<until);await sleep(10);
    }
    await c.pause(start.id);
    n=(await c.wait(start.id,'paused')).checkpoint_iteration;
    assert.ok(n>2&&n<cap);
    partial=await c.snapshot(start.id);
    await c.cancel(start.id);
  },['--workstation']);
  await server(async c=>{
    const info=await c.request('/checkpoint-info',partial);
    assert.deepEqual([info.iterations,info.request.iterations],[n,cap+2]);
    assert.deepEqual((await c.request('/estimate',info.request)).reasons,['work']);
    const opened=await c.request('/checkpoint-open',partial,202);
    assert.equal((await c.wait(opened.id)).current,n);
    await over(c,(await c.resume(opened.id,n+cap+1)).id);
    assert.equal((await c.wait((await c.resume(opened.id,n+1)).id)).current,n+1);
  },['--workstation']);
  await server(async c=>{
    for(const path of ['/checkpoint-info','/checkpoint-open','/resume?iterations='+(n+1)]) await c.request(path,partial,422);
    const early={...wide,iterations:50,target_gap:1000,collect_curve:false};
    const cap=(await c.request('/estimate',early)).max_iterations;
    const id=await c.submit(early),state=await c.wait(id);
    assert.equal(state.current,25);
    await over(c,(await c.resume(id,25+cap,{target_gap:0})).id);
    const resumed=await c.resume(id,24+cap,{target_gap:0});
    assert.equal((await c.wait(resumed.id)).current,24+cap);
  });
  console.log('PASS 512×512 incremental solver budgets, interrupted work accounting and standalone continuity');
}


async function main() {
  await scratch(cache);
  await replayChecks();
  await restart();
  await indexedViews();
  await estimates();
  await importGuards();
  await residency();
  await increments();
}
module.exports={checkpoints,server,scratch,checksum,bookConfig};
if(require.main===module) main();
