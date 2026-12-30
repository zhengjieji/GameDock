'use strict';
// Exercise every report selector on the public pack. Read the HTTP responses
// sent to Chrome, with no interception, synthetic strategy or browser globals.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const exe=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const near=(a,b,eps=.0000501)=>assert.ok(Math.abs(a-b)<=eps,a+' vs '+b);
function percent(text,value){
  if(text==='<0.01%')assert.ok(value>0&&value<.0001);
  else if(text==='>99.99%')assert.ok(value>.9999&&value<1);
  else near(parseFloat(text)/100,value);
}
function label(a){
  const verb=a.label.split(' ')[0];
  return {Check:'过牌',Fold:'弃牌',Call:'跟注',Bet:'下注',Raise:'加注到','All-in':'全压'}[verb]+
    (/\d$/.test(a.label)?' '+a.label.split(' ').at(-1):'');
}
// Reconstruct both players' commitments from changes in the pot, not from
// the action label, the reported fold EV, or the report's own path parser.
function oracle({request,result},entry){
  const {nodes}=result,all=new Map(),board=request.board.join('');
  assert.equal(board,entry.board.join(''));
  assert.equal(request.pot,entry.pot);
  assert.equal(nodes[0].pot,entry.pot);
  function visit(node,paid,reachable,route){
    const id=route.length===0?'oop':route.join()==='Check'?'ip':'node-'+node.id;
    assert.ok(!all.has(id));
    const mine=paid[node.actor],due=node.pot-request.pot-2*mine;
    assert.equal(node.pot,request.pot+paid.oop+paid.ip);
    assert.ok(due>=0);
    const live=node.combos.filter(h=>h.reach>0);
    const mass=live.reduce((s,h)=>s+h.reach,0);
    assert.equal(reachable,mass>0);
    const avg=f=>live.reduce((s,h)=>s+h.reach*f(h),0)/mass;
    const base=node.actions.findIndex(a=>a.label===(due?'Fold':'Check'));
    assert.ok(base>=0);
    const freq=node.actions.map((a,i)=>avg(h=>h.strategy[i]));
    const ev=node.actions.map((a,i)=>avg(h=>h.action_ev[i])+mine);
    const value=avg(h=>h.ev)+mine;
    if(reachable){
      near(mass,1,1e-8);
      if(due)for(const h of live)near(h.action_ev[base],-mine,1e-8);
      for(const h of live)near(h.ev,h.action_ev.reduce((v,u,i)=>v+u*h.strategy[i],0),1e-8);
    }
    all.set(id,{reachable,pot:node.pot,mine,due,base,combos:live.length,index:node.id,
      actions:node.actions.map(label),freq,ev,value});
    node.actions.forEach((action,i)=>{
      if(action.child==null)return;
      const child=nodes[action.child];
      assert.notEqual(child.actor,node.actor);
      const total=mine+child.pot-node.pot;
      assert.equal(action.to,total);
      visit(child,{...paid,[node.actor]:total},reachable&&freq[i]>0,[...route,action.label]);
    });
  }
  visit(nodes[0],{oop:0,ip:0},true,[]);
  assert.equal(all.size,nodes.length);
  return {board,all};
}
// A line with a single saved board has no comparison group. Inspect its
// real practice result instead, traversing each branch of the range browser.
async function single(p,item,reads,stats){
  await p.reload();
  await p.click('[data-pack-single="'+item.entry+'"]');
  await p.click('[data-answer="0"]');
  await p.waitForSelector('[data-result]');
  assert.equal(reads.length,1);
  const res=reads.shift();
  assert.ok(res.ok());
  assert.equal(res.request().postDataJSON().entry,item.entry);
  const doc=await res.json(),{all}=oracle(doc,item);
  const [lab]=await Promise.all([p.context().waitForEvent('page'),p.click('#study-spot')]);
  await lab.waitForSelector('#browser:visible,#problem:visible');
  assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
  assert.equal(await lab.getAttribute('#ev-current','aria-pressed'),'true');
  if(await lab.isEnabled('#trail [data-step="0"]'))await lab.click('#trail [data-step="0"]');
  const refs=new Map([...all.values()].map(r=>[r.index,r]));
  await lab.click('#range-modes [data-mode="ev"]');
  async function visit(node,depth){
    const ref=refs.get(node.id);
    assert.equal(await lab.locator('#trail button').count(),depth+1);
    assert.equal(+await lab.innerText('#left-stack'),doc.request.stack-ref.mine);
    if(ref.due)assert.equal(+await lab.innerText('#to-call'),ref.due);
    else assert.equal(await lab.locator('#to-call').count(),0);
    stats.nodes++;
    if(ref.reachable){
      stats.hands+=ref.combos;
      assert.equal(parseInt(await lab.innerText('#range-summary')),ref.combos);
      near(+await lab.innerText('#range-summary strong'),ref.value);
      const shares=await lab.locator('#actions [data-focus] b').allTextContents();
      assert.equal(shares.length,ref.freq.length);
      for(const [i,v] of ref.ev.entries()){
        near(parseFloat(shares[i])/100,ref.freq[i],.000501);
        await lab.selectOption('#range-ev',String(i));
        const actual=+await lab.innerText('#range-summary strong');
        near(actual,v);
        stats.actions++;
        if(ref.due&&i===ref.base){
          assert.equal(actual,0);
          stats.folds++;
          if(ref.mine)stats.facingRaises++;
        }
      }
    }else{
      assert.ok(await lab.isVisible('#range-summary .unreachable'));
      stats.excluded++;
    }
    for(const a of node.actions){
      if(a.child==null)continue;
      await lab.click('#actions [data-child="'+a.child+'"]');
      await visit(doc.result.nodes[a.child],depth+1);
      await lab.click('#trail [data-step="'+depth+'"]');
    }
  }
  await visit(doc.result.nodes[0],0);
  await lab.close();
  await p.bringToFront();
  stats.cases++;
}
async function checkPath(p,id,docs,stats){
  await p.selectOption('#flop-actor',id);
  const expected=new Map(docs.map(d=>[d.board,d.all.get(id)]));
  const first=docs[0].all.get(id);
  const live=[...expected.values()].filter(n=>n.reachable);
  const line=await p.innerText('#flop-line');
  assert.match(line,new RegExp('底池 '+first.pot+'\\b'));
  if(first.due)assert.ok(line.includes('已投 '+first.mine+' · 需跟 '+first.due+' '),line);
  stats.paths++;
  stats.nodes+=docs.length;
  stats.excluded+=docs.length-live.length;
  const rows=p.locator('#flop-rows article');
  assert.equal(await rows.count(),live.length);
  if(!live.length)return;
  assert.equal(await p.inputValue('#flop-hand'),'');
  assert.equal(await p.innerText('#flop-reference'),first.due?'与弃牌比较':'与过牌比较');
  const options=await p.locator('#flop-action option').evaluateAll(os=>os.filter(o=>o.value).map(o=>+o.value));
  assert.deepEqual(options,first.actions.map((_,i)=>i).filter(i=>i!==first.base));
  const actual=await rows.evaluateAll(rs=>rs.map(r=>{
    const all=s=>[...r.querySelectorAll(s)].map(b=>b.textContent);
    return {board:r.dataset.board,count:parseInt(all('[data-fr-combos]')[0]),value:+all('[data-fr-ev]')[0],
      labels:[...r.querySelectorAll('.fr-key span')].map(s=>s.firstChild.textContent.trim()),
      freq:all('[data-fr-freq]'),ev:all('[data-fr-action-ev]').map(Number)};
  }));
  assert.deepEqual(new Set(actual.map(r=>r.board)),new Set(docs.filter(d=>d.all.get(id).reachable).map(d=>d.board)));
  for(const row of actual){
    const ref=expected.get(row.board);
    assert.equal(row.count,ref.combos);
    assert.deepEqual(row.labels,ref.actions);
    near(row.value,ref.value);
    assert.equal(row.freq.length,ref.actions.length);
    assert.equal(row.ev.length,ref.actions.length);
    for(const i of ref.actions.keys()){
      percent(row.freq[i],ref.freq[i]);
      near(row.ev[i],ref.ev[i]);
      stats.actions++;
    }
    if(ref.due){
      assert.equal(row.ev[ref.base],0);
      stats.folds++;
      if(ref.mine>0)stats.facingRaises++;
    }
    stats.hands+=ref.combos;
  }
  near(+await p.innerText('[data-fr-mean]'),mean(live.map(n=>n.value)));
  const shares=await p.locator('#flop-summary [data-fr-freq]').allTextContents();
  assert.equal(shares.length,first.actions.length);
  shares.forEach((s,i)=>percent(s,mean(live.map(n=>n.freq[i]))));
  for(const i of options){
    await p.selectOption('#flop-action',String(i));
    const delta=n=>n.ev[i]-n.ev[n.base];
    const diffs=await rows.evaluateAll(rs=>rs.map(r=>[r.dataset.board,+r.querySelector('[data-fr-delta]').textContent]));
    assert.equal(diffs.length,live.length);
    for(const [board,v] of diffs){
      near(v,delta(expected.get(board)));
      stats.deltas++;
    }
    near(+await p.innerText('#flop-summary [data-fr-delta]'),mean(live.map(delta)));
  }
}
(async()=>{
  const srv=spawn(exe,['--bind','127.0.0.1:0','--no-preflop-library'],{windowsHide:true});
  let browser;
  try{
    const base=String((await once(srv.stdout,'data',{signal:AbortSignal.timeout(15000)}))[0]).trim().split(/\s+/)[1];
    const url=base+'/api/study/practice-pack';
    const {entries}=await (await fetch(url)).json();
    const catalog=new Map(entries.map(e=>[e.entry,e]));
    assert.equal(catalog.size,120);
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:960}});
    p.setDefaultTimeout(15000);
    const reads=[],errors=[],seen=new Set();
    p.on('pageerror',e=>errors.push(e.message));
    p.context().on('page',tab=>tab.on('pageerror',e=>errors.push(e.message)));
    p.context().on('response',res=>{
      if(res.url()===url+'/flop')reads.push(res);
      if(/\/api\/(?:jobs|study\/(?:practice-library|book_ranges))/.test(res.url()))errors.push(res.url());
    });
    await p.goto(base+'/practice#flops');
    await p.waitForSelector('[data-pack-single]');
    assert.equal(await p.locator('[data-pack-single]').count(),120);
    await p.click('#pack-compare');
    const groups=await p.locator('#flop-group option').evaluateAll(os=>os.map(o=>({index:o.value,count:parseInt(o.textContent)})));
    assert.equal(groups.reduce((s,g)=>s+g.count,0),110);
    const stats={groups:groups.length,cases:0,paths:0,nodes:0,excluded:0,hands:0,actions:0,deltas:0,folds:0,facingRaises:0};
    for(const {index,count} of groups){
      if(await p.inputValue('#flop-group')!==index)await p.selectOption('#flop-group',index);
      await p.waitForSelector('#flop-actor:enabled');
      assert.equal(await p.innerText('#flop-status'),'');
      if(stats.cases)assert.equal(await p.inputValue('#flop-actor'),'ip');
      const batch=reads.splice(0);
      assert.equal(batch.length,count);
      const docs=[];
      for(const res of batch){
        assert.ok(res.ok());
        const {entry,line}=res.request().postDataJSON();
        const item=catalog.get(entry);
        assert.equal(item.line,line);
        assert.ok(!seen.has(entry));
        seen.add(entry);
        docs.push(oracle(await res.json(),item));
        stats.cases++;
      }
      const ids=await p.locator('#flop-actor option').evaluateAll(os=>os.map(o=>o.value));
      assert.equal(new Set(ids).size,ids.length);
      for(const doc of docs)assert.deepEqual(new Set(ids),new Set(doc.all.keys()));
      for(const id of ids){
        try{await checkPath(p,id,docs,stats);}
        catch(e){e.message='group '+index+', path '+id+': '+e.message;throw e;}
      }
      await p.selectOption('#flop-actor','ip');
      assert.equal(reads.length,0,'changing path must reuse the loaded boards');
    }
    stats.comparedNodes=stats.nodes;
    const route=e=>e.line.replace(e.board.join(''),'*');
    const singles=entries.filter(e=>entries.filter(o=>route(e)===route(o)).length===1);
    stats.singleCases=singles.length;
    assert.equal(singles.length,10);
    for(const item of singles){
      assert.ok(!seen.has(item.entry));
      await single(p,item,reads,stats);
      seen.add(item.entry);
    }
    stats.singleNodes=stats.nodes-stats.comparedNodes;
    assert.deepEqual(errors,[]);
    assert.equal(seen.size,catalog.size);
    assert.equal(stats.nodes,798);
    assert.equal(stats.hands,169238);
    assert.ok(stats.facingRaises>0);
    console.log('PASS paired paths',JSON.stringify(stats));
  }finally{await browser?.close();srv.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
