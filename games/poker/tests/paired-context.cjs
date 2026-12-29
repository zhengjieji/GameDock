'use strict';
// Follow the selected hand and action path from the drill into the report.
// Derive the oracle from the server tree, independently of the report code.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs/promises'),path=require('node:path');
const exe=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const near=(a,b,epsilon=.000051)=>assert.ok(Math.abs(a-b)<=epsilon,a+' vs '+b);
const mean=xs=>xs.reduce((x,y)=>x+y,0)/xs.length;
const boards=['Ts9h8d','Ts9s8d','Ts9h8h','Ts9s8s'];
const check=['Check'],lead=['Bet 60'],cbet=[...check,...lead],raise='Raise to 286';
function reference(doc,route,exact){
  const nodes=doc.result.nodes,paid={ip:0,oop:0};
  let node=nodes[0];
  for(const label of route){
    const action=node.actions.find(a=>a.label===label);
    assert.ok(action?.child!=null,'missing action '+label);
    paid[node.actor]=action.to;
    node=nodes[action.child];
  }
  assert.equal(node.pot,doc.request.pot+paid.ip+paid.oop);
  const hands=node.combos.filter(c=>c.reach>0&&(exact?c.combo==='AsKs':/^A(.)K\1$/.test(c.combo)));
  assert.ok(exact?hands.length===1:hands.length>1);
  const weight=f=>hands.reduce((s,c)=>s+c.reach*f(c),0)/hands.reduce((s,c)=>s+c.reach,0);
  const ev=node.actions.map((_,j)=>weight(c=>c.action_ev[j])+paid[node.actor]);
  const freq=node.actions.map((_,j)=>weight(c=>c.strategy[j]));
  const fold=node.actions[0].label==='Fold';
  assert.equal(fold,route.length>1||route[0]==='Bet 60');
  if(fold){
    near(ev[0],0,1e-9);
    assert.match(node.actions[1].label,/^Call /);
  }else assert.equal(node.actions[0].label,'Check');
  return {actor:node.id===1?'ip':'node-'+node.id,value:weight(c=>c.ev)+paid[node.actor],
    ev,freq,combos:hands.length,fold,delta:ev[1]-ev[0]};
}
(async()=>{
  const srv=spawn(exe,['--bind','127.0.0.1:0','--no-preflop-library'],{windowsHide:true});
  let browser;
  try{
    const base=String((await once(srv.stdout,'data',{signal:AbortSignal.timeout(15000)}))[0]).trim().split(/\s+/)[1];
    const url=base+'/api/study/practice-pack';
    const {entries}=await (await fetch(url)).json(),docs=new Map();
    for(const board of boards){
      const {entry,line}=entries.find(e=>e.board.join('')===board&&e.line.startsWith('b2-6-1-3-5-10-1000-0-25-83-'));
      const res=await fetch(url+'/flop',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({entry,line,runout:[]})});
      assert.ok(res.ok);
      const doc=await res.json();
      assert.equal(doc.request.board.join(''),board);
      docs.set(board,doc);
    }
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const ctx=await browser.newContext({viewport:{width:1360,height:960}});
    const errors=[],unexpected=[];
    ctx.on('page',tab=>tab.on('pageerror',e=>errors.push(e.message)));
    ctx.on('request',r=>{
      if(/\/api\/(?:jobs|study\/(?:practice-library|book_ranges))/.test(r.url()))unexpected.push(r.url());
    });
    const p=await ctx.newPage();
    p.setDefaultTimeout(15000);
    let checks=0;
    async function compare(scene,route,exact=true,position=''){
      const query=new URLSearchParams({players:6,scene,hand:exact?'AsKs':'AKs',ranks:'T98'});
      if(position)query.set('position',position);
      await p.goto(base+'/practice?'+query+'#flops');
      await p.waitForSelector('[data-pack-single]');
      assert.equal(await p.locator('[data-pack-single]').count(),4);
      await p.click('#pack-compare');
      await p.waitForSelector('#flop-rows article');
      const expected=new Map([...docs].map(([k,doc])=>[k,reference(doc,route,exact)]));
      const first=expected.get(boards[0]);
      // Never repair a missing filter in the test by reselecting it here.
      assert.equal(await p.inputValue('#flop-actor'),first.actor,scene+' '+position);
      assert.equal(await p.inputValue('#flop-hand'),'AKs');
      assert.equal(await p.inputValue('#flop-combo'),exact?'AsKs':'');
      const context=await p.innerText('#flop-line');
      if(scene==='raised')assert.match(context,/底池 527.*已投 60.*需跟 226/);
      else if(scene==='face')assert.match(context,/底池 241.*需跟 60/);
      else assert.match(context,/底池 181/);
      await p.selectOption('#flop-action','1');
      const actual=await p.locator('#flop-rows article').evaluateAll(articles=>articles.map(row=>{
        const get=selector=>row.querySelector(selector).textContent;
        return {board:row.dataset.board,value:+get('[data-fr-ev]'),combos:parseInt(get('[data-fr-combos]')),
          ev:[...row.querySelectorAll('[data-fr-action-ev]')].map(b=>+b.textContent),
          freq:[...row.querySelectorAll('[data-fr-freq]')].map(b=>parseFloat(b.textContent.replace(/[<>]/g,''))/100),
          labels:row.querySelector('.fr-key').textContent,delta:+get('[data-fr-delta]')};
      }));
      assert.equal(actual.length,4);
      assert.deepEqual(new Set(actual.map(r=>r.board)),new Set(boards));
      for(const row of actual){
        const ref=expected.get(row.board);
        assert.equal(row.combos,ref.combos);
        assert.equal(row.ev.length,ref.ev.length);
        assert.equal(row.freq.length,ref.freq.length);
        assert.match(row.labels,ref.fold?/弃牌.*跟注/:/过牌.*下注/);
        if(ref.ev.length>2)assert.match(row.labels,/加注|加到/);
        near(row.value,ref.value);
        near(row.delta,ref.delta);
        ref.ev.forEach((v,i)=>near(row.ev[i],v));
        ref.freq.forEach((v,i)=>near(row.freq[i],v,.000101));
        checks++;
      }
      const summary=await p.innerText('#flop-summary');
      assert.match(summary,first.fold?/跟注.*弃牌/:/下注.*过牌/);
      near(+await p.innerText('[data-fr-mean]'),mean([...expected.values()].map(r=>r.value)));
      near(+await p.innerText('#flop-summary [data-fr-delta]'),mean([...expected.values()].map(r=>r.delta)));
      if(process.env.SHOTS){
        await fs.mkdir(process.env.SHOTS,{recursive:true});
        const name=['paired-context',scene,position||'default',exact?'exact':'class'].join('-');
        await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),animations:'disabled'});
      }
      if(first.fold){
        if(scene==='raised'&&position==='BTN'){
          const warn=p.locator('#flop-rows article[data-board="Ts9h8h"] .fr-warn');
          assert.match(await warn.innerText(),/频率和 EV 有冲突/);
        }
        // Follow the report's actual link. It must restore the action
        // path, physical cards and decision-relative chip basis in the lab.
        const row=p.locator('#flop-rows article[data-board="Ts9h8d"]');
        const [lab]=await Promise.all([ctx.waitForEvent('page'),row.locator('[data-fr-open]').click()]);
        await lab.waitForSelector('#browser:visible,#problem:visible');
        assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
        const opened=await lab.evaluate(()=>({
          board:solved.request.board.join(''),exact:rangeView.selection().exact,
          node:route.at(-1).id,depth:route.length-1
        }));
        assert.deepEqual(opened,{board:boards[0],exact:'AsKs',node:+first.actor.slice(5),depth:route.length});
        assert.equal(await lab.getAttribute('#ev-current','aria-pressed'),'true');
        if(scene==='raised')assert.match(await lab.innerText('#ev-paid'),/已投 60/);
        await lab.close();
        await p.bringToFront();
      }
    }
    await compare('cbet',check);
    await compare('cbet',check,false);
    await compare('face',cbet);
    await compare('raised',[...cbet,raise],true,'BTN');
    await compare('raised',[...lead,raise],true,'HJ');
    assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
    console.log('PASS paired context',checks,'board decisions: exact and suited AK, facing a c-bet and both raises');
  }finally{await browser?.close();srv.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
