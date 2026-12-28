'use strict';
const assert=require('node:assert/strict');
// Consume only public timing headers. The body of a cache hit contains
// server_ms and elapsed_ms from its original search, not this HTTP request.
const stages=['acquire','queue','search','validate','commit','total'];

function parseTiming(value) {
  const values={};
  // The server emits a metric name, optional dur and possibly a description.
  // Ignore unknown names, and never interpret an absent duration as zero.
  for(const metric of value.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)){
    const [name,...params]=metric.trim().split(';');
    if(!stages.includes(name.trim()))continue;
    for(const part of params){
      const m=/^\s*dur\s*=\s*(?:"([0-9.]+)"|([0-9.]+))\s*$/i.exec(part);
      if(!m)continue;
      const duration=Number(m[1]??m[2]);
      if(Number.isFinite(duration))values[name.trim()]=duration;
    }
  }
  return values;
}

const searchHeader='x-pokerlab-search';
const outcomes=['complete','deadline','prefix','timeout'];
// Unlike Server-Timing this is a single closed record. In particular a
// repeated Node header (joined with ", ") cannot be treated as one search.
function parseSearch(raw,{budget_ms=2000,max_samples=10000}={}){
  const m=typeof raw==='string'&&/^outcome=(complete|deadline|prefix|timeout);allowance_us=([1-9]\d*);active=([1-9]\d*)(?:;elapsed_us=(0|[1-9]\d*);samples=(0|[1-9]\d*))?$/.exec(raw);
  assert.ok(m&&m[0]===raw,'malformed '+searchHeader);
  const [,outcome,allowance,active,elapsed,samples]=m;
  const value={outcome,allowance_us:Number(allowance),active:Number(active)};
  assert.ok(value.allowance_us<=budget_ms*1000&&value.active<=16,'invalid search allowance or active count');
  if(elapsed===undefined){
    assert.equal(outcome,'timeout','missing engine measurements');
    return value;
  }
  value.elapsed_us=Number(elapsed);
  value.samples=Number(samples);
  assert.ok(Number.isSafeInteger(value.elapsed_us)&&value.samples<=max_samples,'invalid search measurements');
  if(outcome==='prefix')assert.ok(value.samples>=8,'incomplete prefix');
  return value;
}

function distribution(values){
  const n=values.length;
  if(!n)return {n};
  values.sort((a,b)=>a-b);
  const sum=values.reduce((a,b)=>a+b,0);
  const p=q=>values[Math.ceil(n*q)-1];
  return {n,sum,mean:+(sum/n).toFixed(3),min:values[0],p50:p(.5),p95:p(.95),max:p(1)};
}

function decisionTiming(latency,limits={}) {
  const events=[],groups={};
  for(const kind of ['new','retry','hit'])groups[kind]={
    attempts:0,http_408:0,client:[],with_header:0,unparsed:0,stages:{},search:{}
  };
  function observe(kind,ms,headers,body,expired){
    if(headers[searchHeader]===undefined)return; // e.g. older release or no worker launched
    assert.ok(kind==='new'||kind==='retry','unexpected search on cache hit or non-decision');
    const value=parseSearch(headers[searchHeader],limits);
    const {outcome,samples,elapsed_us}=value;
    assert.equal(outcome==='timeout',expired,'search outcome differs from HTTP status');
    if(!expired){
      assert.equal(samples,body.samples,'header/body sample count');
      assert.ok(Number.isFinite(body.elapsed_ms)&&body.elapsed_ms>=0);
      assert.equal(elapsed_us,Math.round(body.elapsed_ms*1000),'header/body elapsed time');
      const full=limits.max_samples===undefined?body.stop_reason==='samples':samples===limits.max_samples;
      assert.equal(body.stop_reason,full?'samples':'deadline','header/body sample limit');
      assert.ok(outcome==='prefix'||outcome===(full?'complete':'deadline'),'header/body outcome');
      assert.equal(body.fallback,samples<8);
      assert.equal(body.source,body.fallback?'baseline':'rollout');
    }
    const row=groups[kind].search[outcome]??={
      successes:0,http_408:0,full_samples:0,fallback:0,client:[],
      allowance_us:[],active:[],elapsed_us:[],samples:[]
    };
    if(expired)row.http_408++;
    else{
      row.successes++;
      if(body.stop_reason==='samples')row.full_samples++;
      if(body.fallback)row.fallback++;
    }
    row.client.push(ms);
    row.allowance_us.push(value.allowance_us);
    row.active.push(value.active);
    if(elapsed_us!==undefined){
      row.elapsed_us.push(elapsed_us);
      row.samples.push(samples);
    }
  }
  return {
    begin(kind){groups[kind].attempts++;},
    success(kind,ms,headers,body){
      observe(kind,ms,headers,body,false);
      const group=groups[kind];
      group.client.push(ms);
      const raw=headers['server-timing'];
      if(raw===undefined)return;
      group.with_header++;
      const values=parseTiming(raw);
      if(!Object.keys(values).length)group.unparsed++;
      for(const [name,ms] of Object.entries(values))(group.stages[name]??=[]).push(ms);
    },
    expired(path,attempt,ms,headers){
      if(attempt)groups[attempt.kind].http_408++;
      const raw=headers['server-timing']??null;
      events.push({path,...attempt,client_ms:+ms.toFixed(3),'server-timing':raw,
        [searchHeader]:headers[searchHeader]??null,
        'x-pokerlab-timeout-stage':headers['x-pokerlab-timeout-stage']??null,
        'retry-after':headers['retry-after']??null,stages_ms:raw?parseTiming(raw):{}});
      observe(path==='decisions'?attempt?.kind:null,ms,headers,null,true);
    },
    report(){
      const timings={};
      for(const [kind,{client,stages,search,...counts}] of Object.entries(groups)){
        const buckets={};
        for(const [name,{client,allowance_us,active,elapsed_us,samples,...totals}] of Object.entries(search)){
          const ms=distribution(client.map(t=>Math.round(t*1000)));
          buckets[name]={...totals,
            client:{...latency(client),min_ms:ms.min/1000,max_ms:ms.max/1000,sum_ms:ms.sum/1000},
            allowance_us:distribution(allowance_us),
            active:distribution(active),elapsed_us:distribution(elapsed_us),samples:distribution(samples)};
        }
        timings[kind]={...counts,search:buckets,client:latency(client),stages:Object.fromEntries(
          Object.entries(stages).map(([stage,times])=>[stage,latency(times)]))};
      }
      return {timings,http_408:events};
    }
  };
}
// Reconcile successful HTTP measurements and raw 408 headers independently
// of the per-trial medians. Pre-instrumentation archives have no search key.
function verifySearch(t){
  const timed={new:[],retry:[]};
  for(const event of t.http_408){
    if(t.timings.new.search)assert.ok(Object.hasOwn(event,searchHeader));
    const raw=event[searchHeader];
    if(raw==null)continue;
    assert.ok(event.path==='decisions'&&Object.hasOwn(timed,event.kind));
    const header=parseSearch(raw,t);
    assert.equal(header.outcome,'timeout');
    timed[event.kind].push(header);
  }
  let success=0,full=0,fallback=0;
  for(const [kind,group] of Object.entries(t.timings)){
    const buckets=group.search??{};
    if(kind==='hit'){
      assert.deepEqual(buckets,{});
      continue;
    }
    const expired=timed[kind];
    assert.equal(expired.length,buckets.timeout?.http_408??0);
    assert.ok(expired.length<=group.http_408);
    let count=0;
    for(const [name,b] of Object.entries(buckets)){
      assert.ok(outcomes.includes(name));
      const timeout=name==='timeout',n=b.client.n;
      assert.ok(Number.isSafeInteger(n)&&n>0);
      const {min_ms,max_ms,sum_ms}=b.client;
      assert.ok(Number.isFinite(sum_ms)&&Number.isFinite(max_ms)&&min_ms>=0&&min_ms<=max_ms);
      assert.ok(min_ms*n<=sum_ms+.001&&sum_ms<=max_ms*n+.001);
      assert.equal(b.http_408,timeout?n:0);
      assert.equal(b.successes,timeout?0:n);
      assert.equal(b.allowance_us.n,n);
      assert.equal(b.active.n,n);
      assert.equal(b.samples.n,b.elapsed_us.n);
      if(timeout){
        for(const k of ['allowance_us','active','elapsed_us','samples']){
          assert.deepEqual(b[k],distribution(expired.map(h=>h[k]).filter(x=>x!==undefined)));
        }
      }else{
        assert.equal(b.samples.n,n);
        assert.ok(b.samples.max<=t.max_samples);
        if(name==='prefix')assert.ok(b.samples.min>=8);
        if(name==='complete')assert.equal(b.samples.min,t.max_samples);
        if(name==='deadline')assert.ok(b.samples.max<t.max_samples);
      }
      for(const k of ['full_samples','fallback'])assert.ok(Number.isSafeInteger(b[k])&&b[k]>=0&&b[k]<=b.successes);
      count+=b.successes;
      full+=b.full_samples;
      fallback+=b.fallback;
    }
    assert.ok(count<=group.client.n);
    success+=count;
  }
  if(success&&success===t.completion.n){
    assert.equal(full,t.full_samples);
    assert.equal(fallback,t.overall.fallback);
  }
}

function summarizeSearch(trials){
  const groups=trials.flatMap(t=>[t.timings.new,t.timings.retry]);
  if(!groups.some(g=>g.search))return null;
  const summary={
    unreported_successes:groups.reduce((s,g)=>s+g.client.n,0),
    unreported_http_408:groups.reduce((s,g)=>s+g.http_408,0)
  };
  for(const name of outcomes){
    const rows=groups.map(g=>g.search?.[name]).filter(Boolean);
    const sum=fn=>rows.reduce((s,r)=>s+fn(r),0);
    const successes=sum(r=>r.successes),http_408=sum(r=>r.http_408);
    summary.unreported_successes-=successes;
    summary.unreported_http_408-=http_408;
    const n=successes+http_408;
    const bucket=summary[name]={n,successes,http_408,full_samples:sum(r=>r.full_samples),fallback:sum(r=>r.fallback)};
    bucket.client_ms=n?{n,min:Math.min(...rows.map(r=>r.client.min_ms)),max:Math.max(...rows.map(r=>r.client.max_ms)),
      mean:+(sum(r=>r.client.sum_ms)/n).toFixed(3)}:{n:0};
    // Pool sums and counts. Do not average trial medians or treat a timeout
    // with no engine snapshot as a completed zero-sample measurement.
    for(const k of ['allowance_us','active','elapsed_us','samples']){
      const count=sum(r=>r[k].n);
      if(!count){bucket[k]={n:0};continue;}
      const measured=rows.map(r=>r[k]).filter(d=>d.n);
      bucket[k]={n:count,min:Math.min(...measured.map(d=>d.min)),max:Math.max(...measured.map(d=>d.max)),
        mean:+(sum(r=>r[k].sum??0)/count).toFixed(3)};
    }
  }
  return summary;
}
module.exports={decisionTiming,searchHeader,verifySearch,summarizeSearch};

// A deterministic parser/collector check that also runs on builds without headers.
if(require.main===module){
  const audit=decisionTiming(samples=>[...samples]);
  const header='acquire;dur=0.05, queue;dur=1, search;dur=247.33, total;dur=250.12';
  for(let i=0;i<18;i++){
    const kind=i?'retry':'new';
    audit.begin(kind);
    audit.expired('decisions',{kind,attempt:i?1:0},253.4567,
      {'server-timing':header,'x-pokerlab-timeout-stage':'search','retry-after':'1'});
  }
  audit.begin('retry');
  audit.success('retry',87,{'server-timing':'search;dur=72.5, commit;dur=0, total;dur=85'});
  audit.begin('new');
  audit.success('new',89,{});
  audit.begin('hit');
  audit.success('hit',3,{'server-timing':'total;dur="0.7";desc="cache, hit"'});
  audit.expired('command',undefined,252,{});
  const {timings:t,http_408:events}=audit.report();
  assert.equal(events.length,19);
  assert.equal(events[17]['server-timing'],header);
  assert.equal(events[17]['x-pokerlab-timeout-stage'],'search');
  assert.equal(events[17]['retry-after'],'1');
  assert.equal(events[17].client_ms,253.457);
  assert.equal(events[18]['server-timing'],null);
  assert.equal(t.retry.http_408,17);
  assert.deepEqual(t.retry.stages,{search:[72.5],commit:[0],total:[85]});
  assert.deepEqual(t.hit.stages,{total:[.7]});
  assert.deepEqual(t.new.stages,{});
  console.log('PASS independent 408 events and decision timing buckets');

  const limits={budget_ms:250,max_samples:512};
  const collect=()=>decisionTiming(xs=>({n:xs.length}),limits);
  const meter=collect();
  const fields=';allowance_us=231893;active=9';
  const wire=(name,n,us)=>'outcome='+name+fields+(us===undefined?'':';elapsed_us='+us+';samples='+n);
  const body=(n,us,max=512)=>({samples:n,elapsed_ms:us/1000,stop_reason:n===max?'samples':'deadline',
    fallback:n<8,source:n<8?'baseline':'rollout'});
  function pass(kind,name,n,us){
    meter.begin(kind);
    meter.success(kind,kind==='retry'?250:247,{[searchHeader]:wire(name,n,us),'server-timing':header},body(n,us+.4));
  }
  pass('new','prefix',8,815);
  pass('new','prefix',512,18000);
  pass('new','complete',512,11542);
  pass('new','deadline',0,0);
  for(const raw of [wire('timeout'),wire('timeout',109,241000)]){
    meter.begin('new');
    meter.expired('decisions',{kind:'new'},260,{[searchHeader]:raw,'server-timing':header});
  }
  pass('retry','prefix',17,2107);
  meter.begin('hit');meter.success('hit',1,{},body(17,2107));
  const trial={...limits,...meter.report(),completion:{n:5},full_samples:2,overall:{fallback:1}};
  verifySearch(trial);
  assert.equal(trial.timings.new.stages.search.n,4);
  assert.equal(trial.timings.new.search.timeout.samples.n,1);
  assert.equal(trial.http_408[0][searchHeader],wire('timeout'));
  assert.equal(trial.http_408[1][searchHeader],wire('timeout',109,241000));
  const result=summarizeSearch([trial]);
  assert.equal(result.unreported_successes,0);
  assert.equal(result.prefix.n,3);
  assert.equal(result.prefix.successes,3);
  assert.equal(result.prefix.full_samples,1);
  assert.deepEqual(result.prefix.client_ms,{n:3,min:247,max:250,mean:248});
  assert.deepEqual(result.prefix.samples,{n:3,min:8,max:512,mean:179});
  assert.equal(result.prefix.elapsed_us.mean,6974);
  assert.equal(result.deadline.fallback,1);
  assert.equal(result.timeout.http_408,2);
  assert.deepEqual(result.timeout.samples,{n:1,min:109,max:109,mean:109});
  trial.http_408[1][searchHeader]=wire('timeout',111,241000);
  assert.throws(()=>verifySearch(trial));
  const good=wire('complete',512,11542);
  const test=(raw,reply=body(512,11542),kind='new')=>collect().success(kind,15,{[searchHeader]:raw},reply);
  for(const raw of [null,'',good+' ',good+', '+good,good+';x=1',good.replace('complete','other'),
      good.replace('active=9','active=0'),good.replace('active=9','active=17'),good.replace('active=9','active=09'),
      good.replace('231893','250001'),good.replace('231893','1e4'),good.replace('11542','-1'),
      good.replace('11542','9007199254740992'),good.replace(';samples=512',''),good.replace(';elapsed_us=11542',''),
      wire('complete'),wire('deadline',512,11542),wire('timeout',512,11542),wire('complete',513,11542)]){
    assert.throws(()=>test(raw));
  }
  assert.throws(()=>test(good,body(512,11542),'hit'));
  assert.throws(()=>test(good,body(512,11542.6)));
  assert.throws(()=>test(good,body(511,11542)));
  assert.throws(()=>test(wire('prefix',7,42),body(7,42)));
  assert.throws(()=>test(wire('complete',7,42),body(7,42)));
  assert.throws(()=>collect().expired('decisions',{kind:'new'},270,{[searchHeader]:good}));
  assert.throws(()=>collect().expired('command',null,270,{[searchHeader]:wire('timeout')}));
  const small=decisionTiming(xs=>xs,{...limits,max_samples:4});
  small.success('new',1,{[searchHeader]:wire('complete',4,120)},body(4,120,4));
  assert.equal(small.report().timings.new.search.complete.fallback,1);
  console.log('PASS search outcomes, header/body checks, paired timeout fields and weighted summaries');
}
