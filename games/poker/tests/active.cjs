// Node 20+, closed-loop clients on a private, ephemeral loopback server.
// node tests/active.cjs [total decisions, multiple of 16] [optional JSON output]
'use strict';
const {spawn,execFile}=require('node:child_process');
const {once}=require('node:events');
const {writeFileSync,readFile}=require('node:fs');
const http=require('node:http');
const {performance}=require('node:perf_hooks');
const assert=require('node:assert/strict');
const {decisionTiming,searchHeader}=require('./active-timing.cjs');
const sizes=[2,3,6,9],tables=16,total=Number(process.argv[2]||100000);
assert.ok(Number.isSafeInteger(total)&&total>0&&total%tables===0);
const perTable=total/tables, budget_ms=Number(process.env.BUDGET_MS||250),
  max_samples=Number(process.env.MAX_SAMPLES||8), repeatEvery=Number(process.env.REPEAT_EVERY||10);
assert.ok(Number.isSafeInteger(repeatEvery)&&repeatEvery>0);
const pool=new http.Agent({keepAlive:true,maxSockets:tables,maxFreeSockets:tables});
const bin=process.env.POKERLAB_BIN||('target/release/pokerlab'+(process.platform==='win32'?'.exe':''));
const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.toUpperCase().startsWith('POKERLAB_')));
const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true,env});
// A comparison driver uses IPC so cancelling it also closes this private
// server on Windows, where terminating a parent need not kill its children.
function cancel(){
  pool.destroy();
  server.kill();
  process.exit(1);
}
if(process.channel){
  process.once('disconnect',cancel);
  process.channel.unref();
}
process.once('SIGINT',cancel);
process.once('SIGTERM',cancel);
let url,requests=0,hands=0,rebuys=0,version,failures=0,timeouts=0,inFlight=0,peakInFlight=0;
const errors=[],replyCodes={},metrics=new Map();
const rounded=n=>+n.toFixed(3);
const timing=decisionTiming(latency,{budget_ms,max_samples});
const completion=[],samples=[],selectedSE=[];

// Sample only the private server we created. The load generator itself
// retains latency samples and must be excluded from RSS reporting.
const resources=[];
let monitor;
function sample(start) {
  const t=rounded((performance.now()-start)/1000), http=requests;
  if(process.platform==='win32'){
    execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      '(Get-Process -Id ([int]$env:POKERLAB_QA_PID)).WorkingSet64'],
      {windowsHide:true,env:{...process.env,POKERLAB_QA_PID:String(server.pid)}},
      (err,stdout)=>{if(!err&&Number(stdout)>0)resources.push({t,http,rss:Number(stdout)});});
  } else if(process.platform==='linux'){
    readFile('/proc/'+server.pid+'/status','utf8',(err,value)=>{
      const m=!err&&value.match(/VmRSS:\s*(\d+) kB/);
      if(m)resources.push({t,http,rss:Number(m[1])*1024});
    });
  }
}
function send(path,body,seat,attempt) {
  const data=body?JSON.stringify(body):null;
  const headers={'Content-Type':'application/json'};
  if(seat)Object.assign(headers,{'X-Room':seat.room,'X-Token':seat.token});
  if(data)headers['Content-Length']=Buffer.byteLength(data);
  requests++;
  peakInFlight=Math.max(peakInFlight,++inFlight);
  if(attempt)timing.begin(attempt.kind);
  const sent=performance.now();
  return new Promise((resolve,reject)=>{
    const req=http.request(url+'/api/'+path,{agent:pool,method:data?'POST':'GET',headers,timeout:5000},res=>{
      let raw='';
      res.setEncoding('utf8');
      res.on('data',s=>raw+=s);
      res.on('error',reject);
      res.on('end',()=>{
        replyCodes[res.statusCode]=(replyCodes[res.statusCode]||0)+1;
        if(res.statusCode>=300) {
          if(res.statusCode===408){
            timeouts++;
            try {timing.expired(path,attempt,performance.now()-sent,res.headers);}
            catch(e){return reject(e);}
          }else if(res.headers[searchHeader]!==undefined){
            return reject(Error(path+' search header on HTTP '+res.statusCode));
          }
          return reject(Object.assign(Error(path+' HTTP '+res.statusCode),{status:res.statusCode}));
        }
        let reply;
        try {reply=JSON.parse(raw);} catch {return reject(Error(path+' invalid JSON'));}
        try {
          if(attempt)timing.success(attempt.kind,performance.now()-sent,res.headers,reply);
          else assert.equal(res.headers[searchHeader],undefined,path+' unexpected search header');
        } catch(e){return reject(e);}
        resolve(reply);
      });
    });
    req.on('timeout',()=>{timeouts++;req.destroy(Error(path+' client timeout'));});
    req.on('error',reject);
    req.end(data);
  }).finally(()=>{inFlight--;});
}
function record(keys,kind,ms) {
  for(const key of keys) {
    if(!metrics.has(key))metrics.set(key,{search:[],hit:[],apply:[],server:[],compute:[],fallback:0,deadline:0});
    metrics.get(key)[kind].push(ms);
  }
}
function latency(times) {
  if(!times.length)return {n:0};
  times.sort((a,b)=>a-b);
  const p=k=>rounded(times[Math.ceil(times.length*k)-1]);
  return {n:times.length,p50_ms:p(.5),p95_ms:p(.95),p99_ms:p(.99),max_ms:p(1)};
}
function distribution(values) {
  if(!values.length)return {n:0};
  values.sort((a,b)=>a-b);
  const p=k=>rounded(values[Math.ceil(values.length*k)-1]);
  return {n:values.length,min:rounded(values[0]),p05:p(.05),p50:p(.5),p95:p(.95),max:p(1),
    mean:rounded(values.reduce((a,b)=>a+b,0)/values.length)};
}
function summary(row) {
  return {search:latency(row.search),hit:latency(row.hit),apply:latency(row.apply),
    server:latency(row.server),compute:latency(row.compute),fallback:row.fallback,
    fallback_rate:row.fallback/row.search.length,deadline:row.deadline};
}
function fail(id,op,step,e) {
  failures++;
  if(errors.length<16)errors.push({id,op,step,message:e.message.slice(0,180)});
}
async function runTable(id) {
  const n=sizes[id%sizes.length];
  let step=0,op='create';
  try {
    const host=await send('create',{name:'P0',capacity:n,sb:1,bb:2,bots:0,
      min_buy_in:20,max_buy_in:200,buy_in:100});
    const clients=[host];
    op='join';
    for(let p=1;p<n;p++)clients.push(await send('join',{name:'P'+p,room:host.room,buy_in:100}));
    op='state';
    let state=await send('state',null,host), last=-1;
    while(step<perTable) {
      if(!state.hand || state.hand.street==='finished') {
        for(let p=0;p<n;p++)if(state.players[p].stack<20) {
          op='rebuy';
          state=await send('command',{action:'rebuy',buy_in:100,seq:state.seq},clients[p]);
          rebuys++;
        }
        op='start';
        state=await send('command',{action:'start',seq:state.seq},host);
        hands++;
      }
      const h=state.hand,seq=state.seq,street=h.street;
      assert.ok(seq>last && Number.isSafeInteger(h.actor));
      assert.equal(h.seats.length,n);
      for(const s of h.seats)if(s.roster_index!==state.me)assert.equal(s.cards.length,0);
      const who=clients[h.seats[h.actor].roster_index];
      const keys=['overall','players_'+n,'street_'+street,n+'_'+street];
      // Never replay a private view as input. The server authenticates the
      // current actor on each request using that seat's headers only.
      const decision_id='t'+id+'_'+seq;
      const query={seq,decision_id,budget_ms,max_samples};
      let result;
      op='search';
      const began=performance.now(),context={id,step,seq,players:n,street};
      for(let attempt=0;;attempt++) {
        const t=performance.now();
        try {
          result=await send('decisions',query,who,{...context,kind:attempt?'retry':'new',attempt});
          record(keys,'search',performance.now()-t);
          completion.push(performance.now()-began);
          break;
        } catch(e) {
          if(e.status!==408||attempt>=2)throw e;
          fail(id,op,step,e);
        }
      }
      last=seq;
      version=result.version;
      assert.equal(result.seq,seq);
      assert.equal(result.decision_id,decision_id);
      assert.ok(result.samples<=max_samples && result.samples>=0);
      assert.equal(result.source,result.fallback?'baseline':'rollout');
      assert.equal(result.fallback,result.samples<8);
      assert.ok(result.actions.every(a=>a.visits===result.samples));
      assert.equal(result.action,result.actions[result.selected].action);
      assert.equal(result.to,result.actions[result.selected].to);
      samples.push(result.samples);
      const se=result.actions[result.selected].se;
      if(Number.isFinite(se))selectedSE.push(se);
      record(keys,'server',result.server_ms);
      record(keys,'compute',result.elapsed_ms);
      for(const key of keys) {
        if(result.fallback)metrics.get(key).fallback++;
        if(result.stop_reason==='deadline')metrics.get(key).deadline++;
      }
      if(step%repeatEvery===0) {
        op='hit';
        const t=performance.now();
        const cached=await send('decisions',query,who,{...context,kind:'hit',attempt:0});
        record(keys,'hit',performance.now()-t);
        assert.ok(JSON.stringify(cached)===JSON.stringify(result),'cached payload changed');
      }
      op='apply';
      const t=performance.now();
      state=await send('decisions/apply',{seq,decision_id},who);
      record(keys,'apply',performance.now()-t);
      assert.equal(state.seq,seq+1);
      step++;
    }
  }catch(e){fail(id,op,step,e);}
}

(async()=>{
  try {
    url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    const start=performance.now();
    if(process.env.POKERLAB_SAMPLE_RSS==='1'){
      sample(start);
      monitor=setInterval(()=>sample(start),10000);
    }
    await Promise.all(Array.from({length:tables},(_,i)=>runTable(i)));
    const seconds=(performance.now()-start)/1000;
    const groups=Object.fromEntries([...metrics].sort(([a],[b])=>a.localeCompare(b)).map(([key,row])=>[key,summary(row)]));
    const applied=groups.overall?.apply.n||0;
    const seats=Array.from({length:tables},(_,i)=>sizes[i%sizes.length]).reduce((a,b)=>a+b,0);
    const report={version,resources,tables,table_sizes:sizes,clients:seats,virtual_seats:seats,
      max_sockets:pool.maxSockets,peak_http_in_flight:peakInFlight,target:total,budget_ms,max_samples,
      repeat_every:repeatEvery,requests,hands,rebuys,applied,elapsed_s:rounded(seconds),
      decisions_per_s:rounded(applied/seconds),http_per_s:rounded(requests/seconds),
      reply_codes:replyCodes,timeouts,failures,errors,groups,
      ...timing.report(),completion:latency(completion),sample_counts:distribution(samples),
      full_samples:samples.filter(n=>n===max_samples).length,selected_se_chips:distribution(selectedSE)};
    const data=JSON.stringify(report,null,2)+'\n';
    if(process.argv[3])writeFileSync(process.argv[3],data);
    console.log(JSON.stringify(report));
    if(failures||applied!==total)process.exitCode=1;
  } finally {clearInterval(monitor);pool.destroy();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
