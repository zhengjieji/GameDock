// node tests/decision-load.cjs reference.exe candidate.exe report.json
// Optional isolated deadline probe: add --probe (not used in trial medians).
// Offline: node tests/decision-load.cjs --summarize combined.json first.json second.json
'use strict';
const {Worker,isMainThread,parentPort,workerData}=require('node:worker_threads');
const {fork}=require('node:child_process');
const {createHash}=require('node:crypto');
const {readFileSync,writeFileSync}=require('node:fs');
const {join,resolve}=require('node:path');
const {once}=require('node:events');
const os=require('node:os');
const assert=require('node:assert/strict');
const {verifySearch,summarizeSearch}=require('./active-timing.cjs');

const round=x=>+x.toFixed(3);
const median=xs=>{
  const sorted=xs.filter(Number.isFinite).sort((a,b)=>a-b),n=sorted.length;
  return n?round((sorted[(n-1)>>1]+sorted[n>>1])/2):null;
};
const config={tables:16,target:640,budget_ms:250,max_samples:512,repeat_every:10};
const probeConfig={...config,target:64,max_samples:10000};
const modes=['alone','contended'],order=['previous','current','current','previous'];
const workers=[];
let child,cancelled=false;

function compete(){
  // Fixed independent CPU work, no file or network access. A worker also
  // stops on its own if the driver's normal cleanup is interrupted.
  const end=Date.now()+90000;
  let x=workerData;
  parentPort.postMessage('ready');
  while(Date.now()<end){
    for(let i=0;i<65536;i++)x=Math.imul(x^i,1664525)+1013904223;
  }
  parentPort.postMessage(x);
}

async function startWorkers(count){
  const ready=[];
  for(let i=0;i<count;i++){
    const w=new Worker(__filename,{workerData:i+1});
    workers.push(w);
    ready.push(once(w,'message'));
  }
  await Promise.all(ready);
}
async function stopWorkers(){
  await Promise.all(workers.splice(0).map(w=>w.terminate()));
}
function abort(){
  cancelled=true;
  process.exitCode=1;
  if(child?.connected)child.disconnect();
  void stopWorkers();
}

async function trial(binary,settings){
  assert.ok(!cancelled,'cancelled');
  const env={...process.env,POKERLAB_BIN:binary,MAX_SAMPLES:String(settings.max_samples),
    BUDGET_MS:String(settings.budget_ms),REPEAT_EVERY:String(settings.repeat_every),POKERLAB_SAMPLE_RSS:'0'};
  const start=performance.now(),cpu=process.cpuUsage();
  child=fork(join(__dirname,'active.cjs'),[String(settings.target)],{env,silent:true,windowsHide:true});
  let stdout='',stderr='';
  child.stdout.on('data',s=>stdout+=s);
  child.stderr.on('data',s=>stderr+=s);
  const timer=setTimeout(abort,30000);
  let code;
  try{
    [code]=await once(child,'close');
  }finally{
    clearTimeout(timer);
    child=null;
  }
  const elapsed=performance.now()-start,usage=process.cpuUsage(cpu);
  assert.ok(!cancelled,'interrupted or exceeded 30 seconds per trial');
  assert.ok(stdout,stderr.slice(0,400)||'missing active report');
  const data=JSON.parse(stdout);
  for(const [k,v] of Object.entries(settings))assert.equal(data[k],v,k);
  assert.equal(code,data.failures||data.applied!==settings.target?1:0,'unexpected active exit code');
  assert.equal(data.http_408.length,data.reply_codes['408']??0);
  const {overall,...groups}=data.groups;
  const mix=Object.fromEntries(Object.entries(groups).filter(([k])=>k.startsWith('street_'))
    .map(([k,v])=>[k,v.search.n]));
  assert.equal(data.timings.new.client.n+data.timings.retry.client.n,overall?.search.n??0);
  assert.equal(data.timings.hit.client.n,overall?.hit.n??0);
  const result={active_exit:code,driver_elapsed_ms:round(elapsed),
    driver_cpu_equivalent:round((usage.user+usage.system)/(1000*elapsed)),...data,groups:undefined,overall,mix};
  verifySearch(result);
  return result;
}

function summarize(trials){
  const sum=f=>trials.reduce((n,t)=>n+f(t),0);
  const med=f=>median(trials.map(f));
  const attempts=sum(t=>t.timings.new.attempts+t.timings.retry.attempts);
  const events=trials.flatMap(t=>t.http_408);
  const byStage={};
  for(const e of events){
    const stage=e['x-pokerlab-timeout-stage']??'unreported';
    byStage[stage]=(byStage[stage]??0)+1;
  }
  const search=summarizeSearch(trials);
  return {runs:trials.length,target:sum(t=>t.target),applied:sum(t=>t.applied),
    ...(search?{search}:{}),
    active_failed:sum(t=>t.active_exit),failures:sum(t=>t.failures),timeouts:sum(t=>t.timeouts),
    http_408:events.length,timeout_stages:byStage,search_attempts:attempts,
    retries:sum(t=>t.timings.retry.attempts),hits:sum(t=>t.timings.hit.client.n),
    deadline:sum(t=>t.overall?.deadline??0),fallback:sum(t=>t.overall?.fallback??0),
    full_samples:sum(t=>t.full_samples),median_of_trials:{
      driver_cpu_equivalent:med(t=>t.driver_cpu_equivalent),
      decisions_per_s:med(t=>t.decisions_per_s),mean_samples:med(t=>t.sample_counts.mean),
      selected_se_p95_chips:med(t=>t.selected_se_chips.p95),
      completion_p50_ms:med(t=>t.completion.p50_ms),completion_p95_ms:med(t=>t.completion.p95_ms),
      completion_p99_ms:med(t=>t.completion.p99_ms),hit_p95_ms:med(t=>t.overall?.hit.p95_ms),
      fresh_p95_ms:Object.fromEntries(['acquire','queue','search','validate','commit','total']
        .map(key=>[key,med(t=>t.timings.new.stages[key]?.p95_ms)]))
    }};
}

function aggregate(trials){
  return Object.fromEntries(modes.map(mode=>[mode,Object.fromEntries(['previous','current'].map(build=>
    [build,summarize(trials.filter(t=>t.mode===mode&&t.build===build))]))]));
}

function verifyTrial(t,settings){
  verifySearch(t);
  for(const [k,v] of Object.entries(settings))assert.equal(t[k],v,k);
  assert.equal(t.active_exit,t.failures||t.applied!==t.target?1:0);
  assert.equal(t.http_408.length,t.reply_codes['408']??0);
  assert.equal(t.sample_counts.n,t.completion.n);
  assert.equal(t.full_samples+(t.overall?.deadline??0),t.completion.n);
  assert.equal(t.timings.new.client.n+t.timings.retry.client.n,t.completion.n);
  assert.equal(t.timings.hit.client.n,t.overall?.hit.n??0);
  for(const e of t.http_408){
    assert.ok(Number.isFinite(e.client_ms)&&e.client_ms>=0);
    for(const name of ['server-timing','x-pokerlab-timeout-stage','retry-after'])assert.ok(Object.hasOwn(e,name));
    if(t.build!=='previous'&&e.path==='decisions'){
      assert.ok(e['server-timing']&&Number.isFinite(e.stages_ms.total));
      assert.ok(Number.isFinite(e.stages_ms[e['x-pokerlab-timeout-stage']]));
    }
  }
  if(t.build==='previous')return;
  for(const [kind,group] of Object.entries(t.timings)){
    assert.equal(group.with_header,group.client.n,kind+' missing timing headers');
    assert.equal(group.unparsed,0,kind+' malformed timing');
    assert.equal(group.stages.total?.n??0,group.client.n,kind+' total');
    if(kind==='hit')assert.equal(group.stages.search,undefined,'cache hit includes original search');
  }
}

function combine(output,files){
  assert.ok(output&&files.length,'provide an output and at least one raw load report');
  const trials=[],windows=[],probes=[];
  let common;
  for(const file of files){
    assert.notEqual(resolve(file),resolve(output),'do not overwrite a trial report');
    const x=JSON.parse(readFileSync(file,'utf8'));
    const {node,platform,cpu,logical,worker_count,sha256}=x;
    const environment={node,platform,cpu,logical,worker_count,sha256};
    common??=environment;
    assert.deepEqual(environment,common,'host or binary changed between runs');
    assert.deepEqual(x.config,config);
    assert.deepEqual(x.trials.map(t=>[t.mode,t.build]),modes.flatMap(m=>order.map(b=>[m,b])));
    for(const t of x.trials)verifyTrial(t,config);
    assert.deepEqual(x.summary,aggregate(x.trials),'summary differs from individual trials');
    if(files.length>1){
      const first=Date.parse(x.started_at),last=Date.parse(x.finished_at);
      assert.ok(first<last&&(!windows.length||first>=Date.parse(windows.at(-1).finished_at)),
        'expected distinct non-overlapping windows in chronological order');
    }
    windows.push({started_at:x.started_at,finished_at:x.finished_at,summary:x.summary});
    trials.push(...x.trials);
    if(x.separate_probe){
      verifyTrial(x.separate_probe,probeConfig);
      probes.push({window:windows.length,...x.separate_probe});
    }
  }
  const summary=aggregate(trials);
  const probe_search=summarizeSearch(probes);
  const data={...common,config,windows,summary,probes,...(probe_search?{probe_search}:{})};
  writeFileSync(output,JSON.stringify(data,null,2)+'\n');
  console.log('Checked',windows.length,'windows,',trials.length,'main runs,',probes.length,'separate probes');
  if([...trials,...probes].some(t=>t.active_exit))process.exitCode=1;
}

async function main(){
  if(process.argv[2]==='--summarize')return combine(process.argv[3],process.argv.slice(4));
  const [old,current,output,extra]=process.argv.slice(2);
  assert.ok(old&&current&&output&&(!extra||extra==='--probe'),
    'usage: node tests/decision-load.cjs reference candidate output.json [--probe]');
  const bins={previous:resolve(old),current:resolve(current)};
  const count=Math.min(32,os.availableParallelism());
  const report={started_at:new Date().toISOString(),platform:process.platform,cpu:os.cpus()[0].model,
    logical:os.availableParallelism(),
    node:process.version,config,worker_count:count,
    sha256:Object.fromEntries(Object.entries(bins).map(([k,path])=>[k,createHash('sha256').update(readFileSync(path)).digest('hex')])),
    trials:[]};
  process.once('SIGINT',abort);
  process.once('SIGTERM',abort);
  try{
    for(const mode of modes){
      if(mode==='contended')await startWorkers(count);
      for(const build of order){
        const t=await trial(bins[build],config);
        if(mode==='contended')assert.ok(workers.every(w=>w.threadId!==-1),'worker expired');
        report.trials.push({mode,build,...t});
        console.log(mode,build,t.version,t.applied,'applied,',t.timeouts,'timeouts,',
          t.full_samples,'full samples, p99',t.completion.p99_ms,'ms');
      }
    }
    if(extra==='--probe'){
      const probe=await trial(bins.current,probeConfig);
      report.separate_probe=probe;
      console.log('Separate deadline probe:',probe.active_exit,'exit,',probe.http_408.length,'HTTP 408');
    }
  }finally{
    await stopWorkers();
  }
  report.finished_at=new Date().toISOString();
  report.summary=aggregate(report.trials);
  writeFileSync(output,JSON.stringify(report,null,2)+'\n');
  console.log('Recorded',output);
  // A successful retry never turns an active.cjs failure into a pass.
  if(report.trials.some(t=>t.active_exit)||report.separate_probe?.active_exit)process.exitCode=1;
}

if(!isMainThread)compete();
else main().catch(e=>{console.error(e);process.exitCode=1;});
