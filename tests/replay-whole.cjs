// Explicit workstation test. RR_FULL_REPLAY=1 node tests/replay-whole.cjs report.json
// Reserve 24 GiB free RAM and, for CUDA, a GPU suitable for the full tree.
// The output path and screenshots (SHOTS or report directory) must be new.
// RR_SAVE_DEMO=1 also exports the completed local test hand as replay.json.
// RR_RETURN_REVIEW=1 enters from the whole-hand report and verifies all
// returned policies. POKERLAB_WEB_OVERLAY=1 serves local HTML/CSS/JS.
'use strict';
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {createHash}=require('node:crypto');
const {existsSync}=require('node:fs');
const {mkdir,readFile,writeFile}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const elapsed=start=>Math.round(performance.now()-start);
const handKey=c=>[c.slice(0,2),c.slice(2)].sort().join('');
const face=c=>c[0].replace('T','10')+({s:'♠',c:'♣',d:'♦',h:'♥'})[c[1]];
const approx=(value,expected)=>assert.ok(Math.abs(Number(value)-expected)<.000051,`${value} != ${expected}`);
const flop=[0,5,5],turn=[0,10,10];
const returnReview=process.env.RR_RETURN_REVIEW==='1';
const returnSizes=[[390,844],[1366,960]];
const exact=[{path:[0],to:[5]},{prior:[flop],path:[0],to:[10]},{prior:[flop,turn],path:[],to:[20]}];

// Use a real completed local hand. The training theme is a BB that hits a
// flop pair and calls twice. Never select a hand by river, outcome or EV.
async function deal(ctx,base){
  async function api(route,data,ticket){
    const headers=ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{};
    const r=await ctx.request.fetch(base+'/api/'+route,{headers,data,method:data?'POST':'GET'});
    assert.ok(r.ok(),route+' returned HTTP '+r.status());
    return r.json();
  }
  const host=await api('create',{name:'Button',capacity:2,bots:0,sb:1,bb:2,ante:0,buy_in:200,
    min_buy_in:40,max_buy_in:400});
  const bb=await api('join',{room:host.room,name:'Blind',buy_in:200});
  for(const [seat,action] of [[0,'start'],[0,5],[1,'call'],[1,'check'],[0,5],[1,'call'],
      [1,'check'],[0,10],[1,'call'],[1,20],[0,'call']]){
    const ticket=seat?bb:host;
    const {seq,hand}=await api('state',undefined,ticket);
    if(action!=='start')assert.equal(hand.actor,seat);
    const move=typeof action==='number'?{action:'raise_to',to:action}:{action};
    await api('command',{seq,...move},ticket);
  }
  const {me,replay,hand}=await api('state',undefined,bb);
  assert.equal(hand.street,'finished');
  const start=replay.find(h=>h.street==='flop');
  const cards=start.seats[me].cards;
  if(!cards.some(c=>start.board.some(b=>b[0]===c[0])))return null;
  const index=replay.findIndex(h=>h.street==='river'&&h.actor===me);
  const frame=replay[index];
  assert.equal(frame.pot,40);
  assert.equal(frame.seats[me].stack,180);
  assert.equal(replay[index+1].events[0].kind,'bet');
  assert.equal(replay[index+1].events[0].to,20);
  return {doc:{me,replay},index,hero:cards.join(''),board:frame.board};
}

// Keep the original responses available in Chrome's inspector even when
// they exceed the default buffer. No request interception or extra GET.
async function observe(p,base){
  const network=await p.context().newCDPSession(p);
  await network.send('Network.enable',{maxTotalBufferSize:256*1024**2,maxResourceBufferSize:96*1024**2});
  const replies=[];
  network.on('Network.responseReceived',({requestId,response})=>{
    if(response.status===200&&response.url.startsWith(base+'/api/jobs/'))
      replies.push({requestId,url:response.url});
  });
  return async url=>{
    const reply=replies.findLast(r=>r.url===url);
    assert.ok(reply,'missing browser response');
    const {body,base64Encoded}=await network.send('Network.getResponseBody',{requestId:reply.requestId});
    return JSON.parse(base64Encoded?Buffer.from(body,'base64').toString('utf8'):body);
  };
}

// Independently follow check, bet and call on each street in the server
// result. The hero's river action is not part of this decision prefix.
function target(result,board,hero){
  assert.equal(result.iterations,100);
  assert.deepEqual(result.export_runout,board.slice(3));
  const tree=result.nodes;
  assert.equal(tree.length,52);
  let n=tree[0];
  const path=[n.id];
  for(const [depth,bet] of [[3,5],[4,10]]){
    for(const [actor,label,pot] of [['oop','Check',2*bet],['ip','Bet '+bet,2*bet],['oop','Call '+bet,3*bet]]){
      assert.deepEqual(n.board,board.slice(0,depth));
      assert.equal(n.pot,pot);
      assert.equal(n.actor,actor);
      const a=n.actions.find(a=>a.label===label);
      assert.ok(a,label);
      n=tree[a.child??a.runouts.find(r=>r.card===board[depth])?.child];
      assert.ok(n);
      path.push(n.id);
    }
  }
  assert.deepEqual(n.board,board);
  assert.equal(n.actor,'oop');
  assert.equal(n.pot,40);
  const row=n.combos.find(c=>handKey(c.combo)===handKey(hero));
  const labels=n.actions.map(a=>a.label);
  assert.deepEqual(labels,['Check','Bet 20']);
  assert.ok(row&&row.reach>0&&!row.locked&&row.action_ev.every(Number.isFinite));
  const info=result.river_quality[n.id];
  assert.deepEqual([info.source_id,info.actor,info.board],[n.source_id,n.actor,n.board]);
  const [combo,ownPath,...continuation]=info.rows[n.combos.indexOf(row)];
  assert.equal(combo,row.combo);
  let weight=1,rare=false;
  for(const [j,id] of path.slice(0,-1).entries()){
    const parent=tree[id];
    const idx=parent.actions.findIndex(a=>a.child===path[j+1]||a.runouts.some(r=>r.child===path[j+1]));
    assert.ok(idx>=0);
    if(parent.combos.reduce((v,c)=>v+c.reach*c.strategy[idx],0)<1e-6)rare=true;
    if(parent.actor!==n.actor)continue;
    weight*=parent.combos.find(c=>handKey(c.combo)===handKey(hero)).strategy[idx];
  }
  assert.ok(Math.abs(ownPath-weight)<1e-10);
  const local=(info.oop_gain+info.ip_gain)/(2*n.pot);
  // This is a sufficient condition. A forced chop can also prevent scoring.
  // Record the actual verdict separately, including after a retry.
  const top=Math.max(...row.action_ev);
  const conflict=row.strategy.some((p,i)=>p>=.01&&(top-row.action_ev[i])/n.pot>.005);
  const requiresComparison=rare||conflict||result.gap/(2*tree[0].pot)>.005||ownPath<1e-4||
    local>.005||continuation.some((v,i)=>(v-row.action_ev[i])/n.pot>.005);
  return {node:n.id,source_id:n.source_id,path,board,combo:row.combo,reach:row.reach,
    actions:labels,strategy:row.strategy,ev:row.action_ev,ownPath,continuation,local,rare,conflict,requiresComparison};
}

// The observed path visits the hero five times. Retrieve each unsorted
// policy from the job body, and use the replay ledger for the sunk chips.
// Preflop payments precede this solver's root and must not be added back.
function returnTargets(hand,result,spot){
  const {me,replay}=hand.doc;
  const frames=replay.flatMap((h,i)=>h.street!=='preflop'&&h.legal&&
    h.seats[h.actor]?.roster_index===me?[i]:[]);
  const nodes=spot.path.map(id=>result.nodes[id]).filter(n=>n.actor==='oop');
  assert.equal(frames.length,5);
  assert.equal(nodes.length,frames.length);
  const start=replay[frames[0]],baseline=start.seats[start.actor].paid;
  assert.equal(baseline,5);
  const expected=frames.map((i,j)=>{
    const h=replay[i],n=nodes[j],e=replay[i+1].events[0];
    assert.equal(e.seat,h.actor);
    assert.equal(e.street,h.street);
    assert.equal(n.pot,h.pot);
    assert.deepEqual(n.board,h.board);
    const hero=h.seats[h.actor];
    const row=n.combos.find(c=>handKey(c.combo)===handKey(hero.cards.join('')));
    assert.ok(row&&row.reach>0);
    const labels=n.actions.map(a=>a.label);
    const recorded={check:'Check',call:'Call '+e.amount,bet:'Bet '+e.to}[e.kind];
    const original=labels.indexOf(recorded);
    assert.ok(original>=0,recorded);
    const paid=hero.paid-baseline;
    assert.equal(row.action_ev.length,labels.length);
    assert.equal(row.strategy.length,labels.length);
    assert.ok(row.strategy.every(v=>v>=0&&v<=1)&&row.action_ev.every(Number.isFinite));
    return {frame:i,node:n.id,street:h.street,combo:row.combo,paid,labels,original,
      ev:row.action_ev.map(v=>v+paid),strategy:row.strategy,
      loss:Math.max(...row.action_ev)-row.action_ev[original]};
  });
  assert.deepEqual(expected.map(x=>x.paid),[0,0,5,5,15]);
  assert.deepEqual(expected.map(x=>x.labels[x.original]),['Check','Call 5','Check','Call 10','Bet 20']);
  assert.equal(expected.at(-1).frame,hand.index);
  return expected;
}

function rawValue(text,value){
  assert.ok(text?.trim()&&Math.abs(Number(text)-value)<=1e-10,text+' vs '+value);
}
function displayedValue(text,value,percent=false){
  if(percent)value*=100;
  const str=text.trim().replaceAll(',','').replace('−','-');
  if(percent)assert.ok(str.endsWith('%'),str);
  const v=percent?str.slice(0,-1):str;
  if(v==='<0.01')assert.ok(value>0&&value<.01,str+' vs '+value);
  else if(v==='-<0.01')assert.ok(!percent&&value<0&&value>-.005,str+' vs '+value);
  else if(v==='>99.99')assert.ok(percent&&value>99.99&&value<100,str+' vs '+value);
  else{
    assert.ok(v&&Math.abs(Number(v)-value)<=.005001,str+' vs '+value);
    if(value!==0)assert.notEqual(Number(v),0);
    if(percent&&value<100)assert.notEqual(Number(v),100);
  }
}

async function checkReturned(origin,expected,file){
  const selector='#hand-report details[data-hand-solved]';
  assert.ok(await origin.isVisible('#hand-report'));
  await origin.waitForFunction(({selector,count})=>document.querySelectorAll(selector).length===count,
    {selector,count:expected.length});
  const ids=await origin.locator(selector).evaluateAll(items=>items.map(d=>Number(d.closest('[data-frame]').dataset.frame)));
  assert.deepEqual(ids,expected.map(e=>e.frame));
  for(const target of expected){
    const detail=origin.locator('#hand-report [data-frame="'+target.frame+'"] details[data-hand-solved]');
    assert.ok(await detail.isVisible());
    const summary=detail.locator('summary');
    assert.match(await summary.innerText(),/求解/);
    rawValue(await detail.getAttribute('data-loss'),target.loss);
    if(!await detail.evaluate(d=>d.open))await summary.click();
    const rows=detail.locator('tr[data-hand-policy]');
    assert.equal(await rows.count(),target.labels.length);
    for(const [i,value] of target.ev.entries()){
      const row=rows.nth(i);
      assert.ok(await row.isVisible());
      assert.equal(await row.getAttribute('data-original'),String(i===target.original));
      rawValue(await row.getAttribute('data-ev'),value);
      rawValue(await row.getAttribute('data-frequency'),target.strategy[i]);
      const ev=row.locator('[data-solved-ev]'),rate=row.locator('[data-solved-frequency]');
      assert.ok(await ev.isVisible()&&await rate.isVisible());
      // Folding adds no more chips. The root-EV calculation above may
      // retain a floating point remainder after the sunk chips cancel.
      if(target.labels[i]==='Fold')assert.ok(Math.abs(value)<1e-10);
      displayedValue(await ev.innerText(),target.labels[i]==='Fold'?0:value);
      displayedValue(await rate.innerText(),target.strategy[i],true);
    }
  }
  const old=origin.viewportSize();
  await origin.bringToFront();
  for(const [width,height] of returnSizes){
    await origin.setViewportSize({width,height});
    await origin.locator(selector).last().evaluate(d=>d.closest('[data-frame]').scrollIntoView({block:'center'}));
    const overflow=await origin.locator('#history,#hand-report,'+selector).evaluateAll(nodes=>
      nodes.some(n=>n.scrollWidth>n.clientWidth+1));
    assert.ok(!overflow,'solver report horizontal overflow at '+width);
    await writeFile(file('report-'+width),await origin.screenshot({animations:'disabled'}),{flag:'wx'});
  }
  await origin.setViewportSize(old);
}

// Drill the same stored solution on the original replay table. An answer
// may deliberately differ from the action recorded in the history.
async function checkPolicyDrills(origin,hand,expected,file){
  const review=origin.locator('#review');
  const answers=[];
  const labels={Check:'过牌',Fold:'弃牌',Bet:'下注',Call:'跟注','Raise to':'加注到','All-in':'有效全压至'};
  const local=label=>label.replace(/^(Check|Fold|Bet|Call|Raise to|All-in)/,k=>labels[k]);
  const retry=t=>'#hand-report [data-frame="'+t.frame+'"] [data-hand-retry]';
  const shot=async name=>{
    await review.evaluate(el=>el.scrollIntoView({block:'nearest'}));
    await writeFile(file('report-'+name),await origin.screenshot({animations:'disabled'}),{flag:'wx'});
  };
  async function question(t){
    await review.locator('[data-policy-answer="0"]').waitFor();
    assert.ok(await origin.isHidden('#hand-report'));
    assert.ok(await origin.isVisible('#hand-report-open'));
    assert.equal(await origin.inputValue('#seek'),String(t.frame));
    const h=hand.doc.replay[t.frame];
    const cards=await origin.locator('#history .stage .card.face').allTextContents();
    assert.deepEqual(cards.sort(),[...h.board,...h.seats[h.actor].cards].map(face).sort());
    assert.equal(await review.locator('[data-policy-result],[data-policy-row],[data-ev],[data-frequency],[data-loss]').count(),0);
    assert.doesNotMatch(await review.innerText(),/\d\s*%|EV\s*[+−-]?\d/);
    const options=await review.locator('[data-policy-answer]').evaluateAll(items=>items.map(b=>
      [b.dataset.policyAnswer,b.innerText.trim(),b.disabled,b.getClientRects().length>0]));
    assert.deepEqual(options,t.labels.map((label,i)=>[String(i),local(label),false,true]));
  }
  async function choose(t,chosen,last){
    await review.locator('[data-policy-answer="'+chosen+'"]').click();
    const result=review.locator('[data-policy-result]');
    await result.waitFor();
    const ev=t.ev.map((v,i)=>t.labels[i]==='Fold'?0:v);
    const top=Math.max(...ev),loss=top-ev[chosen];
    assert.equal(await result.getAttribute('data-index'),String(chosen));
    rawValue(await result.getAttribute('data-ev'),ev[chosen]);
    rawValue(await result.getAttribute('data-loss'),loss);
    const pick=await result.locator('.rr-pick').innerText();
    assert.ok(pick.includes(local(t.labels[chosen])),pick);
    displayedValue(pick.match(/EV (\S+) 筹码/)?.[1]||'',ev[chosen]);
    const rows=await review.locator('[data-policy-row]').evaluateAll(items=>items.map(r=>({
      ev:r.dataset.ev,frequency:r.dataset.frequency,visible:r.getClientRects().length>0,
      cells:[...r.children].map(cell=>cell.innerText.trim())
    })));
    assert.equal(rows.length,t.labels.length);
    for(const [i,r] of rows.entries()){
      assert.ok(r.visible);
      rawValue(r.ev,ev[i]);
      rawValue(r.frequency,t.strategy[i]);
      assert.equal(r.cells.length,4);
      const [name,frequency,value,gap]=r.cells;
      assert.ok(name.startsWith(local(t.labels[i])),name);
      assert.equal(name.includes('原选择'),i===t.original,name);
      assert.equal(name.includes('你选的'),i===chosen,name);
      assert.equal(name.includes('最高'),ev[i]===top,name);
      displayedValue(frequency,t.strategy[i],true);
      displayedValue(value,ev[i]);
      displayedValue(gap,top-ev[i]);
    }
    assert.ok(await review.locator('[data-policy-again]').isVisible());
    assert.equal(await review.locator('[data-policy-next]').count(),last?0:1);
    answers.push({frame:t.frame,chosen,ev:ev[chosen],loss});
  }
  async function back(){
    await origin.click('#hand-report-open');
    await origin.waitForSelector('#hand-report');
    assert.equal(await origin.locator('#hand-report [data-hand-solved]').count(),expected.length);
  }
  // Each direct entry must land on its own blind question, including rows
  // that will also be reached below through the "next" control.
  for(const t of expected.slice(1)){
    await origin.click(retry(t));
    await question(t);
    await back();
  }
  await origin.click(retry(expected[0]));
  for(const [i,t] of expected.entries()){
    await question(t);
    const last=i===expected.length-1;
    if(last)await shot('question');
    await choose(t,(t.original+1)%t.labels.length,last);
    if(last)await shot('feedback');
    if(i===0){
      await review.locator('[data-policy-again]').click();
      await question(t);
      await choose(t,t.original,last);
    }
    if(!last)await review.locator('[data-policy-next]').click();
  }
  await back();
  return answers;
}

async function answer(p,spot,chosen,shot,afterAnswer){
  await p.waitForSelector('#drill[open] [data-answer]');
  assert.ok(await p.isHidden('#drill-settings'));
  assert.equal(await p.locator('#pr-original,#drill [data-result],#drill [data-loss],#drill .pr-river').count(),0);
  assert.equal(+await p.getAttribute('.pr-table','data-node'),spot.node);
  assert.equal(await p.getAttribute('.pr-table','data-hand'),spot.combo);
  assert.equal((await p.innerText('.pr-board')).replaceAll(/\s/g,''),spot.board.map(face).join(''));
  assert.equal(await p.locator('.pr-back').count(),2);
  assert.equal(await p.innerText('.pr-pot b'),'40');
  assert.equal(await p.locator('[data-answer]').count(),2);
  if(shot){
    assert.ok(await p.isHidden('#browser'));
    assert.ok(await p.isHidden('#review-answer'));
    assert.equal(await p.locator('#review-values span').count(),0);
    await shot('question');
  }
  await p.click('[data-answer="'+chosen+'"]');
  await p.waitForSelector('#pr-original');
  if(afterAnswer)await afterAnswer();
  assert.match(await p.innerText('#pr-original b'),/下注 20/);
  assert.match(await p.innerText('[data-result="1"]'),/牌谱原行动/);
  const comparison=await p.innerText('#pr-original');
  const delta=spot.ev[chosen]-spot.ev[1];
  if(chosen===1)assert.match(comparison,/本次选择相同/);
  else if(!delta)assert.match(comparison,/EV 相同/);
  else{
    const m=comparison.match(/比原行动(高|低) (\S+) 筹码/);
    assert.ok(m,comparison);
    assert.equal(m[1],delta>0?'高':'低');
    approx(m[2],Math.abs(delta));
  }
  assert.equal(+await p.getAttribute('.pr-result.is-choice','data-result'),chosen);
  const best=Math.max(...spot.ev);
  approx(await p.innerText('[data-loss]'),best-spot.ev[chosen]);
  for(const [i,ev] of spot.ev.entries()){
    const item=p.locator('[data-result="'+i+'"]');
    const fields=await item.locator(':scope > *').allInnerTexts();
    assert.ok(Math.abs(Number(fields[1].replace(/[<>%]/g,''))-spot.strategy[i]*100)<.011);
    approx(fields[2],ev+5+10); // Flop and turn calls are sunk on the river.
    approx(fields[3],best-ev);
    assert.equal((await item.getAttribute('class')).includes('is-best'),ev===best);
  }
  if(shot)await shot('feedback');
  const compareOnly=/仅供比较/.test(await p.innerText('#drill .pr-summary'));
  if(spot.requiresComparison)assert.ok(compareOnly,'uncertain drill was scored');
  await p.click('#drill .pr-river summary');
  for(const [i,ev] of spot.continuation.entries()){
    approx(await p.innerText('#drill [data-river-original="'+i+'"]'),spot.ev[i]+15);
    approx(await p.innerText('#drill [data-river-best="'+i+'"]'),ev+15);
  }
  await p.click('#study-spot');
  await p.waitForSelector('#review-answer:visible');
  return {chosen,loss:best-spot.ev[chosen],change_from_original:delta,compareOnly};
}

async function checkAnalysis(p,spot,original){
  const active=await p.evaluate(()=>{
    const n=nodes.get(route.at(-1).id);
    return {path:route.map(s=>s.id),board:n.board,source:n.source_id,hand:rangeView.selection().exact};
  });
  assert.deepEqual(active.path,spot.path);
  assert.deepEqual(active.board,spot.board);
  assert.equal(active.source,spot.source_id);
  assert.equal(handKey(active.hand),handKey(spot.combo));
  assert.equal(await p.isVisible('#review-practice'),original);
  assert.equal(await p.isVisible('#review-jump'),original);
  const text=await p.innerText('#review-answer');
  const values=await p.locator('#review-values span').allTextContents();
  if(!original){
    assert.doesNotMatch(text,/原行动 ·/);
    assert.equal(values.length,0);
    return;
  }
  const m=text.match(/原行动 · 下注 20，EV (\S+) 筹码。.*相差 (\S+) 筹码/);
  assert.ok(m,text);
  if(spot.requiresComparison)assert.match(text,/仅供比较/);
  const paid=5+10;
  assert.equal(await p.getAttribute('#ev-current','aria-pressed'),'true');
  approx(m[1],spot.ev[1]+paid);
  approx(m[2],Math.max(...spot.ev)-spot.ev[1]);
  assert.equal(values.length,2);
  values.forEach((label,i)=>approx(label.match(/EV (\S+)/)[1],spot.ev[i]+paid));
  await p.click('#ev-root');
  const raw=await p.locator('#review-values span').allTextContents();
  raw.forEach((label,i)=>approx(label.match(/EV (\S+)/)[1],spot.ev[i]));
  await p.click('#ev-current');
  assert.deepEqual(await p.locator('#review-values span').allTextContents(),values);
}

(async()=>{
  assert.equal(process.env.RR_FULL_REPLAY,'1','Set RR_FULL_REPLAY=1 for the workstation test');
  const output=process.argv[2];
  assert.ok(output&&!existsSync(output),'Choose a new output JSON file');
  const shots=process.env.SHOTS||path.dirname(output);
  const file=name=>path.join(shots,'replay-whole-'+name+'.png');
  await mkdir(shots,{recursive:true});
  const names=['ready','question','feedback','range','alternate','returned'];
  if(returnReview)names.push('report-question','report-feedback',...returnSizes.map(([width])=>'report-'+width));
  for(const name of names)assert.ok(!existsSync(file(name)),file(name));
  const server=spawn(bin,['--workstation','--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data'),base=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const ctx=await browser.newContext({viewport:{width:1440,height:1024},reducedMotion:'reduce'});
    ctx.setDefaultTimeout(30000);
    const overlay=process.env.POKERLAB_WEB_OVERLAY==='1';
    if(overlay){
      // Match only static resources. Leave the solver responses on the real
      // network path monitored by Network.getResponseBody.
      for(const pattern of ['/','/lab','/*.js','/*.css']){
        await ctx.route(base+pattern,r=>{
          const file=new URL(r.request().url()).pathname.slice(1);
          return r.fulfill({path:path.join('apps/web',!file?'index.html':file==='lab'?'lab.html':file)});
        });
      }
    }
    const health=await (await ctx.request.get(base+'/api/health')).json();
    assert.ok(health.workstation&&!health.high_memory);
    const errors=[],jobs=[],books=[],plans=[],views=[],reviews=[];
    ctx.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    ctx.on('request',r=>{
      if(r.method()!=='POST')return;
      if(r.url()===base+'/api/jobs')jobs.push(r.postDataJSON());
      if(r.url()===base+'/api/study/review')reviews.push(r.url());
      if(r.url().endsWith('/view'))views.push(r.postDataJSON());
    });
    ctx.on('response',r=>{
      if(r.url()===base+'/api/study/book_ranges')books.push({request:r.request().postDataJSON(),reply:r.json()});
      if(r.url()===base+'/api/jobs/estimate')plans.push({request:r.request().postDataJSON(),reply:r.json()});
    });
    const origin=await ctx.newPage();
    await origin.goto(base+'/#replay');
    let hand,p,opened,deals=0,unsupported=0;
    while(!p&&deals<24){
      deals++;
      hand=await deal(ctx,base);
      if(!hand)continue;
      await origin.setInputFiles('#history-file',{name:'hand.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify(hand.doc))});
      await origin.waitForFunction(()=>document.getElementById('seek')?.value==='0');
      let entry='[data-replay=drill]';
      if(returnReview){
        await origin.click('#hand-report-open');
        assert.equal(await origin.locator('#hand-report [data-hand-solved]').count(),0);
        entry='#hand-report [data-frame="'+hand.index+'"] [data-hand-drill]';
      }else{
        await origin.locator('#seek').evaluate((el,i)=>{el.value=i;el.dispatchEvent(new Event('input'));},hand.index);
      }
      const popup=ctx.waitForEvent('page');
      opened=performance.now();
      await origin.click(entry);
      p=await popup;
      await p.waitForSelector('#quick-edit:enabled,#problem:visible');
      assert.ok(await p.isHidden('#problem'),await p.innerText('#problem'));
      if(returnReview)assert.ok(await origin.isVisible('#hand-report'));
      if(await p.isDisabled('#quick-start')){
        const why=await p.innerText('#quick-state');
        assert.match(why,/权重为零/);
        unsupported++;
        await p.close();
        p=null;
      }
    }
    assert.ok(p,'No eligible flop pair in 24 completed deals');
    const prepare_ms=elapsed(opened);
    const {hero,board}=hand;
    assert.equal(p.url(),base+'/lab');
    assert.equal(jobs.length,0);
    assert.equal(books.length,unsupported+1);
    assert.equal(plans.length,1);
    const book=await books.at(-1).reply,plan=await plans[0].reply;
    assert.ok(plan.complete&&plan.fits);
    assert.deepEqual(books.at(-1).request,{players:2,sb:1,bb:2,ante:0,buy_in:200,board:board.slice(0,3),
      history:[{action:'raise_to',to:5},{action:'call'}]});
    const q=plans[0].request;
    for(const side of ['oop','ip']){
      assert.ok(book[side].length>1000);
      assert.deepEqual(q[side],book[side]);
    }
    assert.ok(q.oop.some(c=>handKey(c.combo)===handKey(hero)&&c.weight>0));
    assert.deepEqual(q.exact_actions,exact);
    assert.deepEqual(q.board,board.slice(0,3));
    assert.deepEqual(q.export_runout,board.slice(3));
    assert.equal(q.backend,'auto');
    assert.equal(q.pot,10);
    assert.equal(q.stack,195);
    assert.ok(q.large_tree&&q.iterations===100);
    assert.match(await p.innerText('#quick-cost'),/100 轮/);
    assert.match(await p.innerText('#quick-pot'),/底池 40 .*有效筹码 180/);
    assert.doesNotMatch(await p.textContent('#quick-prepare'),/下注 20|EV [+-]?\d|最高 EV|原行动 ·/);
    assert.ok(await p.isHidden('#builder'));
    const shot=async name=>{
      await writeFile(file(name),await p.screenshot({animations:'disabled'}),{flag:'wx'});
    };
    const observeReply=await observe(p,base);
    await shot('ready');
    console.log('READY ·',q.oop.length,q.ip.length,'combos,',plan.strategy_cells,'cells');
    const queued=p.waitForResponse(r=>r.url()===base+'/api/jobs'&&r.request().method()==='POST');
    const started=performance.now();
    await p.click('#quick-start');
    const queue=await queued;
    assert.equal(queue.status(),202);
    const job=base+'/api/jobs/'+(await queue.json()).id;
    assert.deepEqual(jobs,[{...q,save_checkpoint:true}]);
    await p.waitForSelector('#drill[open] [data-answer],#problem:visible',{timeout:620000});
    const click_to_drill_ms=elapsed(started);
    assert.ok(await p.isHidden('#problem'),await p.innerText('#problem'));
    const state=await observeReply(job);
    assert.ok(state.status==='done'&&state.checkpoint_ready&&state.indexed_view);
    const result=state.result;
    assert.equal(result.node_count,plan.node_count);
    const spot=target(result,board,hero);
    assert.ok(spot.reach>1e-8);
    const returned=returnReview?returnTargets(hand,result,spot):null;
    let drills;
    if(returned){
      assert.ok(await origin.isVisible('#hand-report'));
      assert.equal(await origin.locator('#hand-report [data-hand-solved],#hand-report [data-hand-policy]').count(),0);
      assert.equal(reviews.length,0);
    }
    const first=await answer(p,spot,0,shot,returned?async()=>{
      // Check immediately after answering, before opening the range explorer.
      await checkReturned(origin,returned,file);
      drills=await checkPolicyDrills(origin,hand,returned,file);
      assert.equal(jobs.length,1);
      assert.equal(views.length,0);
      assert.equal(reviews.length,0);
      await p.bringToFront();
    }:null);
    await checkAnalysis(p,spot,true);
    await p.evaluate(()=>window.scrollTo(0,0));
    await shot('range');
    console.log('DRILL ·',result.backend,click_to_drill_ms,'ms, action EVs',spot.ev);
    const other=[...'23456789TJQKA'].flatMap(r=>[...'shdc'].map(s=>r+s))
      .find(c=>!board.includes(c)&&!hero.includes(c));
    const changed=[];
    let previous=board[4];
    for(const next of [other,board[4]]){
      await p.click('#choose-line');
      await p.click('[data-card="'+previous+'"]');
      await p.click('[data-card="'+next+'"]');
      const begin=performance.now();
      await p.click('#board-apply');
      await p.waitForSelector('#board-picker[open]',{state:'hidden',timeout:180000});
      const display_ms=elapsed(begin);
      assert.ok(await p.isHidden('#problem'),await p.innerText('#problem'));
      const projected=await observeReply(job+'/view');
      const actual=target(projected.result,[...board.slice(0,4),next],hero);
      const restored=next===board[4];
      if(restored)assert.deepEqual(actual,spot);
      else assert.notEqual(actual.source_id,spot.source_id);
      await checkAnalysis(p,actual,restored);
      await shot(restored?'returned':'alternate');
      changed.push({display_ms,...actual});
      previous=next;
    }
    await p.click('[data-step="0"]');
    await p.click('#review-jump');
    await checkAnalysis(p,spot,true);
    await p.click('#review-practice');
    const retry=await answer(p,spot,1);
    assert.equal(first.compareOnly,retry.compareOnly,'grading must not depend on the chosen action');
    await checkAnalysis(p,spot,true);
    await p.click('#continue-checkpoint');
    await p.waitForSelector('#checkpoint-dialog[open]');
    const limit=Math.min(20000,100+plan.max_iterations);
    assert.equal(+await p.getAttribute('#resume-iterations','max'),limit);
    assert.equal(+await p.inputValue('#resume-iterations'),Math.min(200,limit));
    await p.click('#close-checkpoint');
    assert.equal(jobs.length,1);
    if(returned){
      assert.equal(reviews.length,0,'returning strategies must not run another estimate');
      assert.equal(await origin.locator('#hand-report [data-hand-solved]').count(),returned.length);
    }
    assert.deepEqual(views,[{runout:[board[3],other]},{runout:board.slice(3)}]);
    assert.deepEqual(errors,[]);
    const report={version:health.version,binary_sha256:sha(await readFile(bin)),deals,unsupported,
      selection:'First eligible BB pairing a hole card on the flop. No outcome or EV selection.',
      book:books.at(-1).request,manual_edits:0,oop:q.oop.length,ip:q.ip.length,exact_actions:exact,
      node_count:result.node_count,exported_nodes:result.nodes.length,strategy_cells:plan.strategy_cells,
      backend:result.backend,algorithm:result.algorithm,iterations:result.iterations,pot:q.pot,stack:q.stack,
      gap:result.gap,mean_gap_pct:result.mean_gap_pct,oop_ev:result.oop_ev,ip_ev:result.ip_ev,
      checkpoint_bytes:state.checkpoint_bytes,view_index_bytes:state.view_index_bytes,prepare_ms,
      click_to_drill_ms,solve_and_save_ms:state.elapsed_ms,spot,first,changed,retry,
      solves:jobs.length,view_requests:views.length};
    if(overlay)report.web_overlay=true;
    if(returned)report.returned_review={before_answer:0,rows:returned,drills,review_requests:reviews.length,
      widths:returnSizes.map(([width])=>width)};
    if(process.env.RR_SAVE_DEMO==='1'){
      const replay=JSON.stringify(hand.doc,null,2)+'\n';
      assert.doesNotMatch(replay,/"(?:token|session|room|password|key|secret)"\s*:/i);
      assert.deepEqual(Object.keys(hand.doc).sort(),['me','replay']);
      report.replay_sha256=sha(replay);
      report.replay_frame=hand.index;
      await writeFile(path.join(path.dirname(output),'replay.json'),replay,{flag:'wx'});
    }
    await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    console.log('WHOLE REPLAY OK · one complete solve, two views, original hand restored, retry verified');
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
