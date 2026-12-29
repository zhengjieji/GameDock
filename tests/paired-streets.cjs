'use strict';
// Run against the shipping workstation with LIVEPORT, or launch it with
// POKERLAB_BIN and POKERLAB_LIBRARY. Use POKERLAB_STREET_PACK instead
// of POKERLAB_LIBRARY for an ordinary server. Set CHROME_BIN if needed. --only
// six_Ts9h8d (or another case) is explicitly a partial check.
// No web overlay, request interception, seeded cards or forced AI actions.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,writeFile,unlink}=require('node:fs/promises');
const {createHash,randomBytes}=require('node:crypto');
const {tmpdir}=require('node:os');
const path=require('node:path');

const pack='/api/study/practice-pack',library='/api/study/practice-library';
const boards=['Ts9h8d','Ts9s8d','Ts9h8h','Ts9s8s'];
const source=n=>n.source_id??n.id;
const same=(actual,expected,eps=.000051)=>assert.ok(Number.isFinite(actual)&&
  Math.abs(actual-expected)<=eps,actual+' vs '+expected);
const label=a=>a.label.replace(/^Fold$/,'弃牌').replace(/^Check$/,'过牌')
  .replace(/^Bet /,'下注 ').replace(/^Raise to /,'加注到 ').replace(/^Call /,'跟注 ').replace(/^All-in /,'全下至 ');
const stats={cases:0,hands:0,flop:0,turn:0,river:0,actions:0,paid:0,views:0,earlyAllIn:0,
  archiveBytes:0,readBytes:0,showdowns:0,oop:0,ip:0,mix:0,lab:0,
  reviewed:0,replayed:0,replayFolds:0,weightedReplays:0,firstMisses:0,comparisonOnly:0};
const logs=[],access=[],reads=[];
async function json(url){
  const response=await fetch(url);
  assert.ok(response.ok,url+' HTTP '+response.status);
  return response.json();
}
function archiveFor(catalog,row){
  return catalog.find(item=>item.entry===row.entry&&item.line===row.line);
}

// Recalculate the winning seven-card hand directly from the published cards.
// The table evaluator enumerates all five-card subsets. Here we work with
// rank counts and suited rank sets instead.
function strength(cards){
  const ranks=cards.map(c=>'--23456789TJQKA'.indexOf(c[0])).sort((a,b)=>b-a);
  const distinct=[...new Set(ranks)];
  const ofSize=n=>distinct.filter(r=>ranks.filter(x=>x===r).length>=n);
  const pairs=ofSize(2),trips=ofSize(3),quads=ofSize(4);
  const straight=rs=>{
    const u=new Set(rs);
    if(u.has(14))u.add(1);
    return rs.find(v=>[1,2,3,4].every(d=>u.has(v-d)))||0;
  };
  const suited=[...'cdhs'].map(s=>cards.filter(c=>c[1]===s)).find(cs=>cs.length>=5);
  const score=(type,rs)=>[...rs.slice(0,5),0,0,0,0,0].slice(0,5).reduce((n,v)=>15*n+v,type);
  const flush=suited?.map(c=>'--23456789TJQKA'.indexOf(c[0])).sort((a,b)=>b-a);
  if(flush&&straight(flush))return score(8,[straight(flush)]);
  if(quads.length)return score(7,[quads[0],distinct.find(r=>r!==quads[0])]);
  if(trips.length&&pairs.length>=2)return score(6,[trips[0],pairs.find(r=>r!==trips[0])]);
  if(flush)return score(5,flush);
  if(straight(distinct))return score(4,[straight(distinct)]);
  if(trips.length)return score(3,[trips[0],...distinct.filter(r=>r!==trips[0]).slice(0,2)]);
  if(pairs.length>1)return score(2,[pairs[0],pairs[1],distinct.find(r=>r!==pairs[0]&&r!==pairs[1])]);
  if(pairs.length)return score(1,[pairs[0],...distinct.filter(r=>r!==pairs[0]).slice(0,3)]);
  return score(0,distinct);
}

async function onTable(p){
  return p.locator('.pr-table').evaluate(table=>{
    const cards=selector=>[...table.querySelectorAll(selector+' .pr-card:not(.pr-slot)')].map(el=>
      el.classList.contains('pr-back')?'??':el.querySelector('b').textContent.replace('10','T')+
      ({'♠':'s','♥':'h','♣':'c','♦':'d'})[el.querySelector('span').textContent]);
    const money=side=>+table.querySelector('[data-seat="'+side+'"] .pr-player > div:not(.pr-pocket) > b').textContent;
    return {id:+table.dataset.node,pot:+table.querySelector('.pr-pot b').textContent,
      actor:table.querySelector('.pr-hero').dataset.seat,oop:money('oop'),ip:money('ip'),
      hero:cards('.pr-hero'),villain:cards('.pr-opponent'),board:cards('.pr-board')};
  });
}

// Obtain the actual path to a decision from the exported parent edges.
// Infer each player's accumulated contributions from changes in pot size,
// independently of the trainer and independently of action.to / label.
function trace(doc,id){
  const {nodes}=doc.result,parents=new Map(),steps=[];
  for(const p of nodes)for(const [i,a] of p.actions.entries()){
    const children=a.child==null?a.runouts.map(r=>r.child):[a.child];
    for(const child of children){
      assert.ok(child>p.id&&!parents.has(child));
      parents.set(child,{p,i,child:nodes[child]});
    }
  }
  while(id!==0){
    const step=parents.get(id);
    assert.ok(step,'missing parent for '+id);
    steps.unshift(step);
    id=step.p.id;
  }
  const paid={oop:0,ip:0},route=[];
  for(const {p,i,child} of steps){
    const extra=child.pot-p.pot,a=p.actions[i];
    assert.ok(extra>=0&&Number.isSafeInteger(extra));
    paid[p.actor]+=extra;
    assert.equal(child.pot,doc.request.pot+paid.ip+paid.oop);
    if(child.board.length>p.board.length){
      assert.equal(paid.oop,paid.ip);
      assert.equal(child.actor,'oop');
      assert.ok(a.runouts.some(r=>r.card===child.board.at(-1)&&r.child===child.id));
    }
    route.push([source(p),p.actor,a.label]);
  }
  return {route,paid};
}

async function project(response,row,archive,previous,hand,flow){
  assert.equal(response.status(),200);
  const {runout}=response.request().postDataJSON();
  assert.deepEqual(response.request().postDataJSON(),{entry:row.entry,line:row.line,runout});
  assert.equal(runout.length,previous.result.export_runout.length+1);
  assert.deepEqual(runout.slice(0,-1),previous.result.export_runout);
  assert.equal(new Set([...row.board,...hand.match(/../g),...runout]).size,5+runout.length);
  const doc=await response.json(),{request,result,io}=doc;
  assert.equal(request.save_checkpoint,!row.street_bytes);
  assert.deepEqual(request.export_runout,runout);
  assert.deepEqual(result.export_runout,runout);
  assert.equal(io.archive_bytes,row.street_bytes||archive.bytes);
  assert.ok(io.read_bytes>0&&io.read_bytes<io.archive_bytes,'expected a partial indexed read');
  assert.ok(Number.isSafeInteger(io.spans)&&io.spans>0);
  for(const field of ['node_count','iterations','oop_ev','ip_ev','gap','mean_gap_pct'])
    assert.equal(result[field],previous.result[field],field);
  for(const field of ['board','oop','ip','pot','min_bet','stack','algorithm','street_menus'])
    assert.deepEqual(request[field],previous.request[field],field);
  const refs=new Map(result.nodes.map(n=>[source(n),n]));
  assert.equal(refs.size,result.nodes.length);
  for(const before of previous.result.nodes){
    const now=refs.get(source(before));
    assert.ok(now,'missing earlier decision');
    assert.equal(now.actor,before.actor);
    assert.equal(now.pot,before.pot);
    assert.deepEqual(now.board,before.board);
    assert.deepEqual(now.combos,before.combos);
    assert.deepEqual(now.actions.map(a=>[a.label,a.to]),before.actions.map(a=>[a.label,a.to]));
  }
  reads.push({flow,entry:row.entry,runout,hand,archiveBytes:io.archive_bytes,readBytes:io.read_bytes,spans:io.spans});
  stats.views++;
  stats.readBytes+=io.read_bytes;
  stats.archiveBytes+=io.archive_bytes;
  return doc;
}

async function choose(p,n,hand,paid,mix,replay=false,weights=null,disclosed=false){
  const c=n.combos.find(h=>h.combo===hand);
  assert.ok(c&&c.reach>0);
  const index=n.actions.findIndex(a=>a.label==='Check'||(replay?a.label==='Fold':a.label.startsWith('Call ')));
  assert.ok(index>=0);
  assert.equal(await p.locator('[data-result],[data-mix-result],[data-loss],[data-br-action]').count(),0);
  assert.equal(await p.locator('.pr-open-study').count(),disclosed?1:0);
  if(disclosed)assert.match(await p.innerText('.pr-open-study'),/明牌复习.*不计入首答/);
  const names=await p.locator(mix?'.pr-mix-field label':'[data-answer]').evaluateAll(elements=>elements.map(el=>el.firstChild.textContent));
  assert.deepEqual(names,n.actions.map(label));
  const result=mix?'[data-mix-result]':'[data-result]';
  if(mix){
    if(weights){
      assert.deepEqual(n.actions.map(a=>a.label),['Fold','Call 190']);
      await p.fill('[data-frequency="0"]',String(weights[0]*100));
      assert.ok(await p.isDisabled('#mix-submit'));
      await p.click('[data-remaining="1"]');
    }else await p.click('[data-remaining="'+index+'"]');
    await p.click('#mix-submit');
    if(!replay)stats.mix++;
  }else await p.click('[data-answer="'+index+'"]');
  const last=p.locator('.pr-last');
  if(await last.count()){
    assert.ok(!await p.locator(result).first().isVisible());
    await last.locator(':scope > summary').click();
  }
  await p.waitForSelector(result);
  const top=Math.max(...c.action_ev);
  const observed=await p.locator(result).evaluateAll((elements,mix)=>elements.map(el=>({
    name:el.children[0].firstChild.textContent,selected:mix?el.children[1].textContent==='100%':el.classList.contains('is-choice'),
    mine:mix?el.children[1].textContent:null,
    freq:el.children[mix?2:1].textContent.trim(),ev:+el.querySelector('b').textContent,loss:+el.children[3].textContent})),mix);
  assert.equal(observed.length,n.actions.length);
  for(const [i,v] of observed.entries()){
    assert.equal(v.name,label(n.actions[i]));
    if(weights)assert.equal(v.mine,weights[i]*100+'%');
    else assert.equal(v.selected,index===i);
    if(v.freq==='<0.01%')assert.ok(c.strategy[i]>0&&c.strategy[i]<.0001);
    else if(v.freq==='>99.99%')assert.ok(c.strategy[i]>.9999&&c.strategy[i]<1);
    else same(parseFloat(v.freq)/100,c.strategy[i]);
    same(v.ev,c.action_ev[i]+paid);
    if(n.actions[i].label==='Fold')same(v.ev,0);
    if(!mix)same(v.loss,top-c.action_ev[i]);
  }
  const mine=weights?weights.reduce((s,v,i)=>s+v*c.action_ev[i],0):c.action_ev[index];
  const loss=top-mine;
  same(+await p.innerText('[data-loss]'),loss);
  if(mix){
    same(+await p.innerText('[data-mine-ev]'),mine+paid);
    same(+await p.innerText('[data-policy-ev]'),c.strategy.reduce((s,v,i)=>s+v*c.action_ev[i],0)+paid);
    same(+await p.innerText('[data-top-ev]'),top+paid);
  }
  if(paid){
    assert.equal(await p.getAttribute('#pr-ev-origin','aria-pressed'),'true');
    await p.click('#pr-ev-origin');
    const values=await p.locator(result+' b').allInnerTexts();
    values.forEach((v,i)=>same(+v,c.action_ev[i]));
    same(+await p.innerText('[data-loss]'),loss);
    await p.click('#pr-ev-origin');
    if(!replay)stats.paid++;
  }
  if(await last.count())await last.locator(':scope > summary').click();
  assert.equal(+await p.getAttribute('#set-meter','value'),1);
  if(!replay){
    stats.actions+=observed.length;
    stats[n.actor]++;
    stats[['flop','turn','river'][n.board.length-3]]++;
  }
  const measurement={board:n.board,actor:n.actor,node:source(n),pot:n.pot,paid,combo:hand,
    basis:'current',mix,index:weights?null:index,weights,loss,mine:mine+paid,values:observed.map((v,i)=>({
      label:n.actions[i].label,frequency:c.strategy[i],rootEV:c.action_ev[i],
      displayedShare:v.freq,displayedEV:v.ev,selected:v.selected}))};
  return {index,observed,loss,measurement};
}

// The post-hand review has its own renderer. Verify it independently against
// every answered decision, including values from earlier exported streets.
async function verifyReview(p,actions){
  const review=p.locator('#pr-hand-review');
  assert.ok(await review.isVisible());
  assert.equal(await review.locator('details').count(),actions.length);
  for(const [i,a] of actions.entries()){
    const step=review.locator('details[data-hand-step="'+i+'"]');
    await step.locator('summary').click();
    assert.equal(await step.locator('summary > b').textContent(),['翻牌','转牌','河牌'][a.board.length-3]);
    const summary=step.locator('summary');
    assert.equal(await summary.locator(':scope > span').first().textContent(),a.mix?'配频抽到 '+label(a.values[a.index]):'底池 '+a.pot);
    assert.ok((await summary.innerText()).includes(a.mix?'混合':label(a.values[a.index])));
    same(+await summary.locator('[data-your-ev]').textContent(),a.mix?a.mine:a.values[a.index].rootEV+a.paid);
    same(+await summary.locator('[data-peak-ev]').textContent(),Math.max(...a.values.map(v=>v.rootEV))+a.paid);
    const rendered=await step.locator('summary strong').textContent();
    if(rendered!=='仅比较'){
      if(a.loss<1e-11)assert.equal(rendered,'最高 EV');
      else same(+rendered.replace(/^损失 /,''),a.loss);
    }
    const cards=a.board.map(c=>c[0]+({c:'♣',d:'♦',s:'♠',h:'♥'})[c[1]]).join(' ');
    assert.equal(await step.locator('p').first().textContent(),cards+' · 决策前底池 '+a.pot+' · 已投 '+a.paid);
    const rows=await step.locator('.pr-hand-values > div').evaluateAll(lines=>lines.map(r=>
      [...r.children].map(c=>c.textContent)));
    assert.deepEqual(rows.shift(),['行动','你的','策略','此刻 EV']);
    const best=Math.max(...a.values.map(v=>v.rootEV));
    assert.equal(rows.length,a.values.length);
    for(const [j,v] of a.values.entries()){
      const [name,mine,share,ev]=rows[j];
      assert.equal(name,label(v)+(best===v.rootEV?' · 最高':''));
      assert.equal(mine,a.weights?a.weights[j]*100+'%':v.selected?'100%':'0%');
      assert.equal(share,v.displayedShare);
      same(+ev,v.rootEV+a.paid);
    }
    if(a.mix)same(+((await step.locator('p').last().textContent()).match(/混合 EV ([^，]+)/)?.[1]),a.mine);
    assert.ok(await step.locator('[data-redo-step="'+i+'"]').isVisible());
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await step.locator('summary').click();
  }
}

function showdown(table,doc,hand,hero){
  const {board,hero:mine,villain,pot}=table;
  assert.equal(board.length,5);
  assert.equal(villain.length,2);
  assert.deepEqual(mine,hand.match(/../g));
  assert.deepEqual(board.slice(0,3),doc.request.board);
  assert.deepEqual(board.slice(3,3+doc.result.export_runout.length),doc.result.export_runout);
  const all=[...board,...mine,...villain];
  assert.ok(all.every(c=>/^[2-9TJQKA][cdhs]$/.test(c)));
  assert.equal(new Set(all).size,9);
  const me=strength([...board,...mine]),other=strength([...board,...villain]);
  const award=me===other?(hero==='oop'?Math.ceil(pot/2):Math.floor(pot/2)):me>other?pot:0;
  const left=doc.request.stack-(pot-doc.request.pot)/2;
  assert.ok(Number.isSafeInteger(left)&&left>=0);
  assert.equal(table[hero],left+award);
  assert.equal(table.oop+table.ip,doc.request.pot+2*doc.request.stack);
  return {board,villain,award,remainingEachBeforePayout:left,finalStacks:{ip:table.ip,oop:table.oop}};
}

const slot=page=>page.evaluate(()=>['v2','frequency.v1'].map(id=>localStorage.getItem('pokerlab.practice.'+id+'.local')));
async function inspect(p,base,item,doc,n,hand,answer){
  const {row,archive}=item,readonly=!!row.street_bytes;
  const url=base+(readonly?pack:library);
  const [lab]=await Promise.all([p.context().waitForEvent('page'),p.click('#study-spot')]);
  try{
    await lab.waitForSelector('#browser:visible,#problem:visible');
    assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
    assert.ok(await lab.isVisible('#choose-line'));
    const check=async()=>{
      assert.equal(await lab.isVisible('#continue-checkpoint'),!readonly);
      assert.equal(await lab.isVisible('#download-checkpoint'),!readonly);
      if(readonly){
        assert.match(await lab.innerText('#result-label'),/多街练习包.*只读/);
        assert.match(await lab.innerText('#library-usage'),/只读多街策略/);
      }
      assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),hand);
      const cells=await lab.locator('#range-hand .rv-grid > span:nth-child(4n+3)').allInnerTexts();
      assert.equal(cells.length,answer.observed.length);
      cells.forEach((v,i)=>same(+v,answer.observed[i].ev,.00056));
      const node=await lab.evaluate(()=>nodes.get(route.at(-1).id));
      assert.equal(source(node),source(n));
      assert.deepEqual(node.board,row.board);
    };
    await check();
    // Changing the visible future path cannot change the already answered
    // flop decision. Go back to the flop using the read-only archive too.
    for(const runout of [['Ac'],['Ac','Kd'],...(readonly?[[]]:[])]){
      await lab.click('#choose-line');
      await lab.click('#board-clear');
      for(const c of runout)await lab.click('#board-deck [data-card="'+c+'"]');
      const [reply]=await Promise.all([lab.waitForResponse(url+(runout.length?'/view':'/flop')),lab.click('#board-apply')]);
      await lab.waitForSelector('#board-picker',{state:'hidden'});
      if(runout.length){
        doc=await project(reply,row,archive,doc,hand,'range');
        assert.deepEqual(doc.result.export_runout,runout);
        assert.equal(await lab.innerText('#choose-line'),'换牌 · '+runout.join(' '));
      }else{
        assert.deepEqual(reply.request().postDataJSON(),{entry:row.entry,line:row.line,runout:[]});
        assert.deepEqual((await reply.json()).result.export_runout,[]);
      }
      await check();
      stats.lab++;
    }
  }finally{await lab.close();await p.bringToFront();}
}
async function handTest(browser,base,item,spec,attempt){
  const {row,archive,name}=item,{hero,hand,scene,path:initial,mix=false}=spec;
  const width=spec.mobile?390:1360;
  const question=mix?'#mix-submit':'[data-answer]';
  const endpoint=row.street_bytes?pack:library;
  const ctx=await browser.newContext({viewport:{width,height:width===390?860:970},reducedMotion:'reduce'});
  ctx.setDefaultTimeout(25000);
  const p=await ctx.newPage(),errors=[],flops=[],views=[];
  const record={name,entry:row.entry,scene,hand,hero,attempt,mix,actions:[],runout:[]};
  const shot=async tag=>{
    if(!process.env.SHOTS||!spec.capture)return;
    await p.screenshot({path:path.join(process.env.SHOTS,['paired',name,mix?'frequency':scene,tag,width].join('-')+'.png'),
      animations:'disabled'});
  };
  ctx.on('weberror',e=>errors.push(e.error().message));
  ctx.on('request',req=>{
    const u=new URL(req.url());
    if(!u.pathname.startsWith('/api/'))return;
    // A workstation lists its local shelf even with a street pack mounted.
    // Opening or projecting from that shelf remains forbidden for a pack hand.
    const expected=req.method()==='GET'?['/api/auth/session','/api/health',pack,...(item.workstation?[library]:[])]:
      req.method()==='POST'?[pack+'/flop',endpoint+'/view']:[];
    if(u.origin!==base||!expected.includes(u.pathname))errors.push('unexpected '+req.method()+' '+req.url());
  });
  p.on('response',res=>{
    if(res.url()===base+pack+'/flop')flops.push(res);
    if(res.url()===base+endpoint+'/view')views.push(res);
  });
  try{
    const params=new URLSearchParams({players:item.players,position:hero==='oop'?'HJ':'BTN',scene,
      hand,ranks:'T98',through:'1',mode:mix?'frequency':'action'});
    await p.goto(base+'/practice?'+params+'#flops');
    const selector='[data-pack-single="'+row.entry+'"]';
    await p.waitForSelector(selector);
    assert.ok(await p.isChecked('#pack-through'));
    assert.ok(await p.isVisible('[data-pack-through="'+row.entry+'"]'));
    assert.equal(await p.inputValue('#pack-combo'),hand);
    await p.click(selector);
    await p.waitForSelector(question);
    assert.equal(views.length,0,'blind question must not request future streets');
    const selected=flops.filter(r=>r.request().postDataJSON().entry===row.entry).at(-1);
    assert.ok(selected?.ok());
    assert.deepEqual(selected.request().postDataJSON(),{entry:row.entry,line:row.line,runout:[]});
    let doc=await selected.json(),history=null,firstScore=null,firstAnswer=null;
    assert.deepEqual(doc.request.board,row.board);
    assert.equal(doc.result.iterations,archive.iterations);
    assert.equal(doc.request.save_checkpoint,false);
    assert.deepEqual(doc.result.export_runout,[]);
    const decisions=[],snapshots=[];
    for(let step=0;step<8;step++){
      assert.ok(await p.isVisible(question),await p.innerText('#feedback'));
      const table=await onTable(p);
      const n=doc.result.nodes[table.id],{route,paid}=trace(doc,table.id);
      snapshots.push({table,n});
      assert.equal(await p.locator('#pr-hand-review').count(),0);
      assert.equal(table.actor,hero);
      assert.equal(n.actor,hero);
      assert.deepEqual(table.hero,hand.match(/../g));
      assert.deepEqual(table.villain,['??','??']);
      assert.deepEqual(table.board,n.board);
      assert.deepEqual(table.board,[...row.board,...doc.result.export_runout]);
      assert.equal(table.pot,n.pot);
      assert.equal(table.pot,row.pot+paid.ip+paid.oop);
      const historyBox=p.locator('.pr-history');
      assert.equal(await historyBox.count(),1);
      assert.equal(await historyBox.evaluate(x=>x.open),false);
      const summary=await historyBox.locator('summary').innerText();
      assert.ok(summary.includes('本手路线')&&!summary.includes('底池')&&!summary.includes('OOP'));
      assert.ok(summary.includes(['翻牌','转牌','河牌'][table.board.length-3]));
      if(step===0){
        await historyBox.locator('summary').click();
        const detail=await historyBox.locator('div').innerText();
        assert.ok(detail.includes('底池 '+row.pot)&&detail.includes('过牌'));
        await historyBox.locator('summary').click();
        assert.equal(await historyBox.locator('div').isVisible(),false);
      }
      for(const side of ['oop','ip'])assert.equal(table[side],row.stack-paid[side]);
      if(history){
        assert.deepEqual(route.slice(0,history.length),history);
        assert.ok(route.slice(history.length).every(([,actor])=>actor!==hero),'skipped hero action');
        assert.match(await p.innerText('.pr-scope'),/同手续练/);
      }else{
        assert.deepEqual(route.map(e=>e[2]),initial);
        assert.match(await p.innerText('.pr-scope'),/含后续牌街/);
      }
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      const street=['flop','turn','river'][table.board.length-3];
      const compareOnly=await p.isVisible('.pr-compare');
      decisions.push(street);
      await shot(street+'-question');
      const answer=await choose(p,n,hand,paid[hero],mix);
      const label=n.actions[answer.index].label;
      history=[...route,[source(n),hero,label]];
      record.actions.push({street,label,...answer.measurement});
      if(!step){
        firstAnswer=answer;
        firstScore=await slot(p);
        assert.ok(firstScore[+mix]);
        const score=JSON.parse(firstScore[+mix]);
        // These flops are on non-rare lines. Some QhJh solutions use
        // materially different action values at significant frequencies.
        // Those remain visible for comparison but must never count as hits.
        const vals=answer.measurement.values,top=Math.max(...vals.map(v=>v.rootEV));
        const {scored,br}=require('./flop-scoring.cjs').flopScore(doc,n,n.combos.find(c=>c.combo===hand));
        assert.equal(br.length,vals.length);
        const conflict=!scored;
        if(vals.some(v=>v.frequency>=.01&&top-v.rootEV>.005*n.pot))assert.ok(conflict);
        assert.equal(compareOnly,conflict);
        const ratio=answer.loss/n.pot,missed=!conflict&&ratio>.005;
        if(conflict)stats.comparisonOnly++;
        assert.equal(score.attempted.length,Number(!conflict));
        if(!conflict)assert.equal(score.attempted[0].split('/').at(-1),hand);
        assert.equal(score.hits,Number(!conflict&&!missed&&!mix));
        assert.deepEqual(score.missed,missed?score.attempted:[]);
        if(missed){
          assert.equal(score.packRefs[score.missed[0]],row.entry);
          stats.firstMisses++;
        }
        same(score.total,conflict?0:answer.loss,1e-8);
        same(score.ratios,conflict?0:ratio,1e-8);
        if(mix)same(score.deviation,1-answer.measurement.values[answer.index].frequency,1e-8);
        record.first={compareOnly,missed,ratio,loss:answer.loss,deviation:score.deviation};
        if(spec.inspect)await inspect(p,base,item,doc,n,hand,answer);
      }else assert.deepEqual(await slot(p),firstScore,'continuation changed first answer or review queue');
      await shot(street+'-answer');
      assert.ok(await p.isVisible('#advance'),await p.innerText('#feedback'));
      const count=views.length;
      await p.click('#advance');
      await p.waitForSelector('#feedback:not([inert]) :is('+question+',#pr-alert:not(:empty),#pr-finish:not(:empty)):visible');
      assert.deepEqual(errors,[]);
      assert.equal(await p.locator('#pr-alert:not(:empty)').count(),0,await p.innerText('#feedback'));
      assert.ok(views.length-count<=1,'a single action can open at most one public street in these trees');
      if(views.length!==count)doc=await project(views.at(-1),row,archive,doc,hand,'practice');
      if(await p.isVisible(question))continue;
      assert.match(await p.innerText('#pr-finish'),/摊牌/);
      const finalTable=await onTable(p);
      record.showdown=showdown(finalTable,doc,hand,hero);
      stats.showdowns++;
      record.runout=finalTable.board.slice(3);
      record.pot=finalTable.pot;
      record.views=views.length;
      const river=decisions.includes('river');
      if(river){
        assert.deepEqual([...new Set(decisions)],['flop','turn','river']);
        assert.equal(views.length,2);
      }else{
        // A real AI can push on the short-stack turn. Calling forces a
        // showdown without a river decision. Check that settlement too.
        assert.equal(item.players,9);
        assert.equal(finalTable.pot,row.pot+2*row.stack);
        assert.equal(views.length,decisions.includes('turn')?1:0);
        stats.earlyAllIn++;
      }
      record.reviewViewport=await p.locator('#pr-hand-review .pr-hand-title,#pr-hand-review summary').evaluateAll(rows=>
        rows.map(row=>{const {top,bottom}=row.getBoundingClientRect();return {top,bottom}}));
      assert.equal(record.reviewViewport.length,record.actions.length+1);
      assert.ok(record.reviewViewport.every(({top,bottom})=>top>=0&&bottom>top&&bottom<=p.viewportSize().height),
        'the review and every decision should be visible immediately at settlement');
      await shot('settled');
      await verifyReview(p,record.actions);
      stats.reviewed+=record.actions.length;
      // Retry a paid decision facing a bet, or the first turn decision from
      // a checked-back flop. Never fetch or expose later streets on replay.
      const redo=scene==='cbet'&&snapshots.length>1?1:0;
      const original=snapshots[redo],action=record.actions[redo];
      const redoStep=p.locator('#pr-hand-review [data-hand-step="'+redo+'"]');
      await redoStep.locator('summary').click();
      await p.locator('#pr-hand-review').evaluate(el=>el.scrollIntoView({block:'center'}));
      await shot('review');
      await redoStep.locator('[data-redo-step]').click();
      await p.waitForSelector(question);
      assert.equal(await p.locator('#pr-hand-review,#pr-finish').count(),0);
      assert.match(await p.innerText('.pr-caption'),/本手重练 · 不计分/);
      assert.deepEqual(await onTable(p),original.table);
      await shot('retry');
      // A genuine split distribution on a terminal call/fold node tests
      // both the weighted EV and the sampled action, without seeding either.
      const weights=spec.weighted?[.25,.75]:null;
      // Inspecting the exact first decision in the range tab marks that
      // hand as seen across tabs. Other nodes must stay undisclosed.
      const retry=await choose(p,original.n,hand,action.paid,mix,true,weights,!!spec.inspect&&redo===0);
      record.replay={step:redo,...retry.measurement};
      if(mix){
        await p.click('#advance');
        await p.waitForSelector('#feedback:not([inert]) #pr-hand-review');
      }
      if(weights){
        const folded=(await p.innerText('#pr-finish')).includes('你已弃牌');
        record.replay.index=folded?0:1;
        if(!folded)record.replay.showdown=showdown(await onTable(p),doc,hand,hero);
        stats.weightedReplays++;
      }
      if(original.n.actions[record.replay.index].label==='Fold'){
        assert.match(await p.innerText('#pr-finish'),/你已弃牌/);
        const folded=await onTable(p),other=hero==='ip'?'oop':'ip';
        assert.deepEqual(folded.board,original.table.board);
        assert.deepEqual(folded.villain,['??','??']);
        assert.equal(folded[hero],row.stack-action.paid);
        assert.equal(folded.pot,row.pot+2*action.paid);
        assert.equal(folded[other],row.stack+row.pot+action.paid);
        stats.replayFolds++;
      }
      if(mix||original.n.actions[record.replay.index].label==='Fold'){
        await verifyReview(p,[...record.actions.slice(0,redo),record.replay]);
        await p.click('[data-hand-step="'+redo+'"] summary');
        await p.locator('#pr-hand-review').evaluate(el=>el.scrollIntoView({block:'center'}));
        await shot(weights?'retry-weighted':'retry-fold');
      }
      assert.equal(views.length,record.views);
      assert.deepEqual(await slot(p),firstScore,'replay changed first answer or review queue');
      stats.replayed++;
      await p.click('#next');
      await p.waitForSelector('[data-set-answer]');
      assert.equal(await p.locator('[data-set-answer]').count(),1);
      const recap=await p.locator('[data-set-answer] .pr-first-row:not(.heading)').evaluateAll(rows=>rows.map(r=>({
        selected:r.classList.contains('played'),ev:+r.querySelector('b').textContent})));
      assert.deepEqual(recap,firstAnswer.observed.map(({selected,ev})=>({selected,ev})));
      const continuations=p.locator('[data-set-continuation]');
      assert.equal(await continuations.count(),record.actions.length-1,'explicit replays must not overwrite the completed line');
      for(const [i,action] of record.actions.slice(1).entries()){
        const step=continuations.nth(i);
        same(+await step.locator('[data-your-ev]').innerText(),action.mine);
        same(+await step.locator('[data-peak-ev]').innerText(),Math.max(...action.values.map(x=>x.rootEV))+action.paid);
      }
      if(record.actions.length>1){
        const step=continuations.first();
        await step.locator('summary').click();
        await step.locator('[data-set-repeat]').click();
        assert.ok(await p.isVisible('#decisions'));
        assert.equal(await p.locator('#decisions [data-dv-line]').count(),0);
        if(mix){
          await p.locator('#decisions input').first().fill('100');
          await p.click('#decisions form button');
        }else await p.click('#decisions [data-move="0"]');
        same(+await p.innerText('#decisions [data-repeat-ev]'),record.actions[1].values[0].rootEV+record.actions[1].paid);
        await p.keyboard.press('Escape');
        assert.ok(await p.isVisible('#set-dialog'));
      }
      assert.equal(await p.locator('#set-hands [data-queue]').count(),+record.first.missed);
      if(record.first.compareOnly)assert.equal(await p.innerText('[data-set-score]'),'—');
      else if(!mix)assert.equal(await p.innerText('[data-set-score]'),(record.first.missed?0:1)+' / 1');
      else same(parseFloat(await p.innerText('[data-set-score]'))/100,record.first.deviation);
      assert.deepEqual(await slot(p),firstScore);
      assert.deepEqual(errors,[]);
      stats.hands++;
      logs.push(record);
      return river;
    }
    assert.fail('unexpected extra decision after 8 actions');
  }catch(error){
    throw new Error(name+' '+scene+' '+hand+' '+record.actions.map(a=>a.node+':'+a.label).join('/')+' '+errors.join(','),{cause:error});
  }finally{await ctx.close();}
}

async function launch(exe,args,env){
  const srv=spawn(exe,['--bind','127.0.0.1:0','--no-preflop-library',...args],
    {windowsHide:true,env,stdio:['ignore','pipe','inherit']});
  try{
    const [line]=await once(srv.stdout,'data',{signal:AbortSignal.timeout(60000)});
    const base=String(line).trim().split(/\s+/)[1];
    assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
    return {srv,base};
  }catch(error){srv.kill();throw error;}
}
const cleanEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('POKERLAB_')));

// A separate local server with throw-away credentials exercises real account
// boundaries. Do not read, change or log any user's account or session.
async function accounts(browser,item){
  const env=cleanEnv(),{row}=item;
  const users=['analyst','member','player'].map(role=>({role,username:'qa-'+role,key:randomBytes(32).toString('hex')}));
  const credentials=users.map(({role,username,key})=>({role,username,key_hash:createHash('sha256').update(key).digest('hex')}));
  env.POKERLAB_ACCOUNTS=path.join(tmpdir(),'rr-paired-'+randomBytes(16).toString('hex')+'.json');
  const ctx=await browser.newContext({viewport:{width:1360,height:960},reducedMotion:'reduce'});
  ctx.setDefaultTimeout(20000);
  const errors=[];
  ctx.on('weberror',e=>errors.push(e.error().message));
  let server;
  await writeFile(env.POKERLAB_ACCOUNTS,JSON.stringify(credentials),{flag:'wx',mode:0o600});
  try{
    const {srv,base}=await launch(process.env.POKERLAB_BIN,['--street-pack',path.resolve(process.env.POKERLAB_STREET_PACK)],env);
    server=srv;
    const p=await ctx.newPage(),url=base+'/practice?players=6&scene=face&position=HJ&hand=JsJc&ranks=T98&through=1#flops';
    const body={entry:row.entry,line:row.line,runout:['Ac']};
    const view=token=>ctx.request.post(base+pack+'/view',{data:body,headers:token?{'X-Session':token}:{}});
    assert.equal((await view()).status(),401);
    await p.goto(url);
    const login=async user=>{
      await p.fill('#accountName',user.username);
      await p.fill('#accountKey',user.key);
      await p.click('#accountLogin button');
      await p.waitForSelector('#accountBar');
      const token=await p.evaluate(()=>JSON.parse(sessionStorage.getItem('pokerlab.auth.v1')).session);
      assert.ok(token&&!(await p.evaluate(t=>JSON.stringify(localStorage).includes(t),token)));
      return token;
    };
    const logout=async token=>{
      await p.click('#accountBar button');
      await p.waitForSelector('#accountLogin');
      assert.equal((await view(token)).status(),401,'revoked session accepted');
    };
    for(const user of users.slice(0,2)){
      const token=await login(user);
      await p.waitForSelector('[data-pack-through="'+row.entry+'"]');
      assert.equal(await p.locator('#session-stats b').first().textContent(),'0');
      const [flop]=await Promise.all([p.waitForResponse(r=>r.url()===base+pack+'/flop'&&
        r.request().postDataJSON().entry===row.entry),p.click('[data-pack-single="'+row.entry+'"]')]);
      await p.click('[data-answer="1"]');
      const [turn]=await Promise.all([p.waitForResponse(base+pack+'/view'),p.click('#advance')]);
      assert.ok(turn.request().headers()['x-session']===token);
      const doc=await project(turn,row,item.archive,await flop.json(),'JsJc',user.role);
      await p.waitForSelector('[data-answer]');
      const table=await onTable(p);
      assert.deepEqual(table.board,[...row.board,...doc.result.export_runout]);
      assert.equal(table.actor,'oop');
      assert.equal(table.oop,row.stack-60);
      assert.equal(await p.locator('#session-stats b').first().textContent(),'1');
      const n=doc.result.nodes[table.id];
      const {measurement}=await choose(p,n,'JsJc',60,false);
      const [lab]=await Promise.all([ctx.waitForEvent('page'),p.click('#study-spot')]);
      await lab.waitForSelector('#browser:visible,#problem:visible');
      assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
      assert.match(await lab.innerText('#result-label'),/多街练习包.*只读/);
      assert.equal(await lab.isVisible('#download-checkpoint'),false);
      await logout(token);
      // A study page inherited a session. A parent logout must revoke it too.
      await lab.bringToFront();
      await lab.click('#choose-line');
      await lab.click('#board-clear');
      await lab.click('#board-deck [data-card="Ac"]');
      await lab.click('#board-deck [data-card="Kd"]');
      const [denied]=await Promise.all([lab.waitForResponse(base+pack+'/view'),lab.click('#board-apply')]);
      assert.equal(denied.status(),401);
      await lab.waitForSelector('#accountLogin');
      access.push({role:user.role,view:turn.status(),turn:measurement,revokedTab:denied.status()});
      await lab.close();
      await p.bringToFront();
    }
    const token=await login(users[2]);
    const denied=await view(token);
    assert.equal(denied.status(),403);
    await p.goto(url);
    await p.waitForSelector('#no-study:visible');
    assert.equal(await p.locator('[data-answer],[data-pack-single],[data-result]').count(),0);
    access.push({role:'player',view:denied.status()});
    await logout(token);
    assert.deepEqual(errors,[]);
    stats.accountRoles=3;
    console.log('Verified read-only analyst/member sessions, first-answer isolation, inherited tab logout, player denial');
  }finally{
    try{await ctx.close();}
    finally{server?.kill();await unlink(env.POKERLAB_ACCOUNTS);}
  }
}

(async()=>{
  let srv,browser;
  try{
    let base;
    if(process.env.LIVEPORT){
      const port=Number(process.env.LIVEPORT);
      assert.ok(Number.isInteger(port)&&port>0&&port<=65535);
      base='http://127.0.0.1:'+port;
    }else{
      const {POKERLAB_BIN:exe,POKERLAB_LIBRARY:directory,POKERLAB_STREET_PACK:zip}=process.env;
      assert.ok(exe&&!!directory!==!!zip,'Use LIVEPORT, or POKERLAB_BIN with one of POKERLAB_LIBRARY and POKERLAB_STREET_PACK');
      const args=zip?['--street-pack',path.resolve(zip)]:['--workstation','--practice-library',path.resolve(directory)];
      ({srv,base}=await launch(exe,args,cleanEnv()));
    }
    if(process.env.SHOTS)await mkdir(process.env.SHOTS,{recursive:true});
    const health=await json(base+'/api/health');
    const lessons=await json(base+pack);
    const readonly=lessons.entries.some(r=>r.street_bytes>0);
    if(process.env.POKERLAB_STREET_PACK)assert.ok(readonly&&!health.workstation);
    if(!readonly)assert.ok(health.workstation);
    const catalog=readonly?lessons:await json(base+library);
    assert.ok(catalog.enabled&&lessons.enabled);
    const partial=process.argv[2]==='--only',requested=process.argv.slice(3);
    assert.ok(process.argv.length===2||partial&&requested.length);
    const cases=[];
    for(const players of [6,9])for(const board of boards){
      const name=(players===6?'six':'short')+'_'+board;
      if(partial&&!requested.includes(name))continue;
      const prefix=players===6?'b2-6-1-3-5-10-1000-0-25-83-':'b2-9-4-6-10-20-400-2-40-116-';
      const row=lessons.entries.find(r=>r.board.join('')===board&&r.line.startsWith(prefix));
      assert.ok(row,'missing built-in '+name);
      const archive=archiveFor(catalog.entries,row);
      assert.ok(archive,'missing matching full archive for '+name);
      assert.ok((readonly?row.street_bytes:archive.bytes)>row.bytes);
      for(const k of ['iterations','mean_gap_pct','board','oop','ip','pot','stack'])assert.deepEqual(archive[k],row[k]);
      cases.push({name,row,archive,players,workstation:health.workstation===true});
    }
    assert.equal(cases.length,partial?requested.length:8);
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const first=cases.find(item=>item.name==='six_Ts9h8d');
    if(first&&!process.env.LIVEPORT&&process.env.POKERLAB_STREET_PACK)await accounts(browser,first);
    for(const item of cases){
      const {name,players}=item,short=players===9;
      // Use a real check-back line with positive range weight on every board.
      // Play naturally dealt runouts. Only replay when all chips are already in.
      let river=false;
      for(let attempt=1;attempt<=12&&!river;attempt++){
        river=await handTest(browser,base,item,{scene:'cbet',hand:short?'QhJh':'AsKs',hero:'ip',
          path:['Check'],mobile:short,capture:name.endsWith('Ts9h8d')},attempt);
      }
      assert.ok(river,name+' needs at least one actual river decision');
      if(name==='six_Ts9h8d'){
        assert.ok(await handTest(browser,base,item,{scene:'face',hand:'JsJc',hero:'oop',
          path:['Check','Bet 60'],mobile:true,capture:true},1));
        assert.ok(await handTest(browser,base,item,{scene:'face',hand:'JsJc',hero:'oop',
          path:['Check','Bet 60'],mix:true,mobile:true,capture:true},1));
      }
      if(name==='six_Ts9s8d'){
        assert.ok(await handTest(browser,base,item,{scene:'raised',hand:'AsKs',hero:'ip',
          path:['Check','Bet 60','Raise to 286'],capture:true,inspect:true},1));
      }
      if(name==='short_Ts9s8d'){
        for(const mix of [false,true])assert.equal(await handTest(browser,base,item,{scene:'raised',hand:'AsKs',hero:'ip',
          path:['Check','Bet 92','All-in 282'],mobile:true,capture:true,mix,weighted:mix},1),false);
      }
      stats.cases++;
      console.log('Verified',name);
    }
    if(!partial){
      assert.ok(stats.oop>=6&&stats.ip>=24&&stats.paid>=6&&stats.river>=11&&stats.mix>=3);
      assert.equal(stats.lab,readonly?3:2);
      assert.equal(stats.showdowns,stats.hands);
      assert.equal(stats.replayed,stats.hands);
      assert.ok(stats.replayFolds>=4);
      assert.equal(stats.weightedReplays,1);
      assert.ok(stats.firstMisses>0);
      assert.ok(stats.comparisonOnly>0);
    }
    assert.equal(stats.reviewed,logs.reduce((n,h)=>n+h.actions.length,0));
    const decisions=[...logs.flatMap(r=>r.actions),...access.filter(r=>r.turn).map(r=>r.turn)];
    assert.equal(decisions.length,stats.flop+stats.turn+stats.river);
    assert.equal(decisions.reduce((n,d)=>n+d.values.length,0),stats.actions);
    assert.equal(stats.views,reads.length);
    assert.equal(reads.filter(r=>r.flow==='practice').length,logs.reduce((n,h)=>n+h.views,0));
    if(process.env.SHOTS){
      let executable;
      if(!process.env.LIVEPORT){
        const hash=createHash('sha256');
        for await(const chunk of require('node:fs').createReadStream(process.env.POKERLAB_BIN))hash.update(chunk);
        executable=hash.digest('hex');
      }
      await writeFile(path.join(process.env.SHOTS,'paired-streets.json'),
        JSON.stringify({version:health.version,executable,partial,readonly,stats,logs,access,reads},null,2)+'\n');
    }
    console.log('PASS paired streets'+(partial?' (partial)':''),JSON.stringify(stats));
  }finally{try{await browser?.close();}finally{srv?.kill();}}
})().catch(e=>{console.error(e);process.exitCode=1;});
