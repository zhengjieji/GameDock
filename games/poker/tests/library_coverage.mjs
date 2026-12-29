/** Answer one blind drill at every registered public position. */
import assert from 'node:assert/strict';
import {PUBLIC_DIGEST,expectedMenu,generate,replay,withServer} from '../scripts/build_preflop_library.mjs';
import {catalog,fingerprint,measure,post,run} from './library_common.mjs';

const choiceFor=(choices,q,i)=>choices.find(c=>c.action==='raise_to' && c.to===q.include_to)??choices[i%choices.length];
async function collect(binary,library,meta,positions,samples){
  const rows=[];
  await withServer(binary,['--preflop-library',library],async url=>{
    await catalog(url,positions);
    for(const [i,{id,request:q}] of positions.entries()){
      const [question,question_ns]=await post(url,'preflop_drill',{...q,deal_seed:45901213+i});
      const {actors,position}=replay(q),choices=expectedMenu(q,position);
      const {hero}=question;
      assert.deepEqual(question,{actors,position,choices,hero},id);
      const choice=choiceFor(choices,q,i);
      const query={...q,answer:choice,hero,seed:940003+i,training_seed:42,max_samples:samples,budget_ms:2000,adaptive:true};
      const {info,model}=await measure(url,query,true);
      assert(model.training_seed===42 && model.train_samples===65536 && model.table.length===169);
      rows.push({id,players:q.players,hero,choice,question_ns,...info});
    }
  });
  return {format:1,rows};
}
function latency(rows,field){
  const times=rows.map(r=>r[field]/1e6).sort((a,b)=>a-b);
  const at=p=>Number(times[Math.ceil(p*times.length)-1].toFixed(3));
  return {p50:at(.50),p95:at(.95),max:at(1)};
}
function summarize(data){
  const {library:meta,rows,samples}=data;
  assert(data.format===1 && Number.isInteger(samples) && samples>=8 && samples<=10000);
  assert.equal(meta.public_sha256,PUBLIC_DIGEST[meta.tier]);
  const positions=generate(meta.tier);
  assert.equal(positions.length,rows.length);
  for(const [i,{id,request:q}] of positions.entries()){
    const row=rows[i];
    assert(/^([2-9TJQKA][cdhs]){2}$/.test(row.hero) && row.hero.slice(0,2)!==row.hero.slice(2));
    assert(row.id===id && row.players===q.players);
    assert.deepEqual(row.choice,choiceFor(expectedMenu(q,replay(q).position),q,i));
    assert(row.source==='library' && /^[a-f0-9]{64}$/.test(row.sha256));
    assert(row.question_ns>0 && row.elapsed_ms>=0 && row.elapsed_ms<=row.http_ns/1e6);
  }
  const by_players={};
  for(let n=2;n<=9;n++) by_players[n]=latency(rows.filter(r=>r.players===n),'http_ns');
  return {hits:rows.length,classes:169*rows.length,evidence_sha256:fingerprint(data),
    question_ms:latency(rows,'question_ns'),answer_ms:latency(rows,'http_ns'),by_players};
}
await run(collect,summarize);
