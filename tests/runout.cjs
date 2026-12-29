'use strict';
// POKERLAB_BIN, CHROME_BIN and optional SHOTS. POKERLAB_WEB_OVERLAY=1
// serves the local UI assets only. Commands, streams and cards are real.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {mkdir,writeFile}=require('node:fs/promises');
const path=require('node:path');

const shots=process.env.SHOTS,logs=[],errors=[];
async function open(browser,base,ticket,width,reducedMotion){
  const page=await browser.newPage({viewport:{width,height:width<500?860:980},reducedMotion});
  page.setDefaultTimeout(12000);
  page.on('pageerror',e=>errors.push(e.message));
  if(process.env.POKERLAB_WEB_OVERLAY){
    await page.route(/\/(?:(?:table|styles)\.css|(?:chips|table|app|replay)\.js)$/,route=>
      route.fulfill({path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1))}));
  }
  await page.addInitScript(({room,token})=>{
    sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
    const animate=Element.prototype.animate;
    Element.prototype.animate=function(...args){
      const motion=animate.apply(this,args);
      if(window.held&&this.closest('#stage')){motion.pause();window.held.push(motion);}
      return motion;
    };
  },ticket);
  await page.goto(base);
  await page.waitForSelector('#stage.playing');
  return page;
}
async function freeze(page){
  await page.evaluate(()=>{window.held=[];});
}
async function clock(page){
  await page.waitForFunction(()=>window.held.some(a=>a.effect.target.dataset.kind==='payout'));
  return page.evaluate(()=>{
    const moves=window.held.map(a=>{
      const n=a.effect.target,{delay,endTime}=a.effect.getComputedTiming();
      const flight=a.effect.getKeyframes().some(k=>k.transform);
      const kind=n.matches('.board .card')?'board':n.matches('.hole')?'expose':
        n.matches('.rank')?'rank':flight?n.dataset.kind:null;
      return {kind,start:delay,end:endTime,seat:n.closest('.seat')?.dataset.player,
        amount:n.dataset.amount,index:n.dataset.potIndex};
    });
    return moves.filter(m=>m.kind);
  });
}
async function seek(page,time){
  await page.evaluate(t=>{
    for(const a of window.held){
      if(a.playState==='finished'||a.playState==='idle')continue;
      if(a.effect.getComputedTiming().endTime<=t)a.finish();
      else a.currentTime=t;
    }
  },time);
}
async function checkFlight(page,index,time){
  await seek(page,time);
  const safe=await page.evaluate(i=>{
    const moves=window.held.filter(a=>a.effect.target.dataset.kind==='payout'&&a.effect.getKeyframes().some(k=>k.transform));
    const flight=moves[i].effect.target;
    if(!flight.isConnected||getComputedStyle(flight).visibility==='hidden')return false;
    const chip=flight.getBoundingClientRect();
    return [...document.querySelectorAll('#stage .board .card b')].every(node=>{
      const card=node.getBoundingClientRect();
      return chip.right<=card.left||chip.left>=card.right||chip.bottom<=card.top||chip.top>=card.bottom;
    });
  },index);
  assert.ok(safe,'chip flight '+index+' obscures a board rank at '+time+'ms');
}
async function frame(page){
  return page.locator('#stage').evaluate(stage=>{
    const visible=el=>!!el?.getClientRects().length&&getComputedStyle(el).visibility==='visible'&&
      Number(getComputedStyle(el).opacity)>0;
    const cards=(e,sel)=>[...e.querySelectorAll(sel)].filter(visible).map(c=>c.classList.contains('back')?'??':
      c.querySelector('b').textContent.replace('10','T')+
        ({'♣':'c','♦':'d','♥':'h','♠':'s'})[c.querySelector('span').textContent]);
    const seats=[...stage.querySelectorAll('.seat[data-player]')];
    return {board:cards(stage,'.board .card'),holes:seats.map(s=>cards(s,'.hole .card')),
      stacks:seats.map(s=>Number(s.querySelector('.seat-money').textContent.replaceAll(',',''))),
      // Portrait hides opponents' nameplate ranks and shows them in the
      // inspector instead. Check the reveal clock separately from layout.
      ranked:seats.map(s=>{const r=s.querySelector('.rank');return !!r&&getComputedStyle(r).visibility==='visible';}),
      visibleRanks:seats.map(s=>visible(s.querySelector('.rank'))),
      won:seats.map(s=>s.classList.contains('won')),
      selected:seats.findIndex(s=>s.matches('[aria-pressed="true"]')),
      marks:cards(stage,'.card.best-five'),dimmed:cards(stage,'.card.unused'),
      awarding:document.querySelector('.pot-share.distributing')?.dataset.potIndex,
      step:document.querySelector('#settlement-step')?.textContent,
      canSkip:visible(document.querySelector('#skip-result:enabled')),
      panel:visible(document.querySelector('.results')),inspect:visible(document.querySelector('.showdown-inspect')),
      busy:stage.getAttribute('aria-busy')==='true'};
  });
}
async function shot(page,name){
  if(!shots)return;
  // Retain the settlement prompt and button, leaving out the private room code.
  const clip=await page.locator('#stage').evaluate(el=>{
    const {x,y,width,height}=el.getBoundingClientRect();
    const step=document.querySelector('.settlement-clock')?.getBoundingClientRect();
    return {x:x+scrollX,y:y+scrollY,width,height:step?step.bottom-y:height};
  });
  await page.screenshot({path:path.join(shots,name+'.png'),fullPage:true,clip});
}
function verifyHidden(f,hand){
  assert.deepEqual(f.board,hand.board);
  assert.deepEqual(f.holes,[hand.seats[0].cards,['??','??'],[],['??','??']]);
  assert.ok(!f.ranked.some(Boolean)&&!f.won.some(Boolean)&&!f.panel&&!f.inspect);
  assert.deepEqual(f.marks,[]);
  assert.equal(f.selected,-1);
}
function verifyExposure(f,hand,count){
  assert.deepEqual(f.board,hand.board.slice(0,count));
  assert.deepEqual(f.holes,hand.seats.map(s=>s.cards));
  assert.deepEqual(f.ranked,[false,false,false,false]);
  assert.ok(!f.won.some(Boolean)&&!f.panel&&!f.inspect&&f.busy);
  assert.equal(f.selected,-1);
  assert.deepEqual(f.marks,[]);
  assert.deepEqual(f.stacks,[500,0,1980,0]);
}
// Score the five actual highlighted cards by multiplicity, not by asking
// the renderer which cards it considers best. A wheel is five-high.
function rankOfFive(five){
  assert.equal(new Set(five).size,5);
  const ranks=five.map(c=>'--23456789TJQKA'.indexOf(c[0]));
  const distinct=[...new Set(ranks)].sort((a,b)=>b-a);
  const count=r=>ranks.filter(v=>v===r).length;
  const groups=distinct.slice().sort((a,b)=>count(b)-count(a)||b-a);
  const flush=five.every(c=>c[1]===five[0][1]);
  const straight=distinct.length===5&&distinct[0]-distinct[4]===4?distinct[0]:
    distinct.join()==='14,5,4,3,2'?5:0;
  const kind=straight&&flush?8:count(groups[0])===4?7:count(groups[0])===3&&groups.length===2?6:
    flush?5:straight?4:count(groups[0])===3?3:groups.length===3?2:groups.length===4?1:0;
  return [kind,...(straight?[straight]:groups),0,0,0,0].slice(0,6);
}
function verifyAwards(hand,awards){
  // Three public hands, all 21 choices of five cards each. Work out both
  // pots independently, including odd chips clockwise after the button.
  const score=r=>r.reduce((n,v)=>15*n+v,0);
  const best={};
  for(const seat of [0,1,3]){
    const seven=hand.board.concat(hand.seats[seat].cards);
    let value=0;
    for(let i=0;i<7;i++)for(let j=i+1;j<7;j++)
      value=Math.max(value,score(rankOfFive(seven.filter((_,k)=>k!==i&&k!==j))));
    assert.equal(score(hand.seats[seat].rank),value);
    best[seat]=value;
  }
  assert.equal(hand.button,0);
  const expected=[];
  for(const [pot,total,seats] of [[0,1520,[1,3,0]],[1,2000,[1,0]]]){
    const top=Math.max(...seats.map(i=>best[i]));
    const winners=seats.filter(i=>best[i]===top);
    winners.forEach((seat,i)=>expected.push([pot,seat,Math.floor(total/winners.length)+Number(i<total%winners.length)]));
  }
  assert.deepEqual(awards.map(e=>[e.pot_index,e.seat,e.amount]),expected);
}
function verifyWinner(f,hand,seat){
  assert.equal(f.marks.length,5);
  assert.equal(f.dimmed.length,2);
  assert.deepEqual([...f.marks,...f.dimmed].sort(),hand.board.concat(hand.seats[seat].cards).sort());
  assert.deepEqual(rankOfFive(f.marks),hand.seats[seat].rank);
  assert.deepEqual(f.ranked,[true,true,false,true]);
  assert.deepEqual(f.holes,hand.seats.map(s=>s.cards));
}
async function settled(page,hand,name){
  await page.waitForSelector('.showdown-inspect');
  const f=await frame(page);
  assert.ok(f.panel&&f.inspect&&!f.busy);
  assert.equal(f.step,undefined);
  assert.equal(f.canSkip,false);
  assert.deepEqual(f.board,hand.board);
  assert.deepEqual(f.won,hand.payouts.map(Boolean));
  assert.deepEqual(f.stacks,hand.seats.map(s=>s.stack));
  assert.equal(f.selected,hand.events.find(e=>e.kind==='payout').seat);
  verifyWinner(f,hand,f.selected);
  assert.equal(await page.locator('#stage .flights,#stage .folded .hole .face').count(),0);
  await shot(page,name);
  const inspected=new Set();
  for(let i=0;i<3;i++){
    const row=await frame(page);
    assert.ok(!inspected.has(row.selected)&&row.selected!==2);
    inspected.add(row.selected);
    assert.ok((await page.innerText('.showdown-inspect b')).startsWith(hand.seats[row.selected].name+' · '));
    verifyWinner(row,hand,row.selected);
    await page.click('.showdown-inspect button:last-child');
  }
}

async function scenario(browser,base,api,count,skip=false){
  const name=['','','','flop','turn','river'][count]+(skip?'-'+skip:'');
  const host=await api('create',{name:'Nora',capacity:4,bots:0,sb:10,bb:20,buy_in:2000,min_buy_in:500,max_buy_in:3000});
  const players=[host];
  for(const [name,buy_in] of [['Kai',1500],['Sam',2000],['Lee',500]])
    players.push(await api('join',{room:host.room,name,buy_in}));
  let state=await api('state',null,host);
  const act=async (i,action)=>{
    if(action!=='start')assert.equal(state.hand.actor,i);
    state=await api('command',{seq:state.seq,action},players[i]);
  };
  await act(0,'start');
  await act(3,'all_in');
  await act(0,'call');
  await act(1,'call');
  await act(2,'fold');
  const p=await open(browser,base,host,count===4?390:1360,'no-preference');
  const reduced=await open(browser,base,players[2],390,'reduce');
  const record={name,live:[],frames:[]};
  const wait=page=>page.waitForFunction(seq=>state?.seq===seq&&!tableMotion,state.seq);
  const live=async()=>{
    await Promise.all([wait(p),wait(reduced)]);
    const {hand}=await api('state',null,host);
    assert.equal(hand.locked_board,undefined);
    assert.equal(hand.seats[3].state,'all_in');
    assert.equal(hand.seats[2].state,'folded');
    assert.deepEqual(hand.seats.map(s=>s.cards.length),[2,0,0,0]);
    assert.ok(!hand.seats.some(s=>s.rank));
    const f=await frame(p);
    verifyHidden(f,hand);
    assert.deepEqual(f.stacks,hand.seats.map(s=>s.stack));
    const small=await frame(reduced);
    assert.ok(!small.busy);
    assert.deepEqual(small.holes,[['??','??'],['??','??'],[],['??','??']]);
    record.live.push(f);
  };
  await live();
  assert.equal(state.hand.street,'flop');
  assert.equal(state.hand.pot,1520);
  await shot(p,name+'-short-stack');
  while(state.hand.board.length<count){
    await act(1,'check');
    await act(0,'check');
    await live();
  }
  await act(1,'all_in');
  await live();
  assert.equal(state.hand.actor,0);
  await shot(p,name+'-call-pending');
  if(skip==='speed')await p.selectOption('[data-ui=motion]','2');
  await freeze(p);
  await act(0,'call');
  const {hand}=state;
  assert.equal(hand.street,'finished');
  assert.equal(hand.locked_board,count);
  assert.equal(hand.pot,3520);
  assert.deepEqual(hand.seats.map(s=>s.cards.length),[2,2,0,2]);
  const moves=await clock(p),kind=k=>moves.filter(m=>m.kind===k);
  const collect=Math.max(...kind('collect').map(m=>m.end)),board=kind('board');
  const flips=kind('expose'),start=Math.min(...flips.map(m=>m.start)),end=Math.max(...flips.map(m=>m.end));
  const ranks=kind('rank'),payouts=kind('payout'),awards=hand.events.filter(e=>e.kind==='payout');
  assert.ok(collect>0&&start>=collect);
  assert.deepEqual(flips.map(m=>m.seat).sort(),['1','1','3','3']);
  assert.equal(board.length,5-count);
  assert.equal(ranks.length,3);
  if(board.length)assert.ok(board[0].start-end>=350,'no time to see the exposed hands before the board');
  if(board.length===2)assert.ok(board[1].start-board[0].end>=350,'no pause between turn and river');
  const rankAt=Math.min(...ranks.map(m=>m.end));
  if(board.length)assert.ok(rankAt>board.at(-1).end);
  assert.ok(payouts[0].start>rankAt);
  assert.deepEqual(payouts.map(m=>[+m.index,+m.amount]),awards.map(e=>[e.pot_index,e.amount]));
  verifyAwards(hand,awards);
  assert.equal(await p.locator('#stage .flight[data-kind=payout] b').count(),0,'live award text belongs below the board');
  record.moves=moves;
  record.awards=awards;
  async function sample(time,phase){
    await seek(p,time);
    const snapshot=await frame(p);
    assert.ok(snapshot.busy&&snapshot.canSkip&&!snapshot.panel&&!snapshot.inspect);
    assert.deepEqual(snapshot.holes[2],[]);
    assert.equal(await p.locator('#stage [data-player="2"] .hole .face').count(),0);
    assert.ok(await p.isHidden('#room-panel'));
    record.frames.push({phase,time,...snapshot});
    return snapshot;
  }
  const covered=await sample(collect-1,'before-collection');
  verifyHidden(covered,{board:hand.board.slice(0,count),seats:hand.seats});
  assert.equal(covered.step,'收池');
  await shot(p,name+'-collect');
  const shown=await sample(board.length?end+10:rankAt-1,'exposed');
  verifyExposure(shown,hand,count);
  if(board.length)assert.match(shown.step,/公开底牌/);
  else assert.equal(shown.step,'摊牌');
  await shot(p,name+'-cards-up');
  if(skip==='reduce'){
    await p.emulateMedia({reducedMotion:'reduce'});
  }else if(skip==='click'){
    await p.click('#skip-result');
  }else if(skip==='speed'){
    assert.deepEqual(await p.evaluate(()=>[...new Set(window.held.map(a=>a.playbackRate))]),[2]);
    assert.ok(await p.isEnabled('[data-ui=motion]'));
    await p.evaluate(()=>window.held.forEach(a=>{if(a.playState==='paused')a.play();}));
    await p.selectOption('[data-ui=motion]','1');
    await p.waitForFunction(()=>{
      const active=window.held.filter(a=>a.playState==='running');
      return active.length&&active.every(a=>a.playbackRate===1);
    });
    await p.selectOption('[data-ui=motion]','0');
  }else{
    for(const [i,m] of board.entries()){
      const at=count+i+1;
      const phase=at===4?'turn':'river';
      const dealt=await sample(m.end+1,phase);
      verifyExposure(dealt,hand,at);
      assert.equal(dealt.step,at===4?'转牌':'河牌');
      await shot(p,name+'-'+phase);
    }
    const before=await sample(rankAt+1,'ranks');
    assert.deepEqual(before.ranked,[true,true,false,true]);
    assert.ok(!before.won.some(Boolean)&&!before.marks.length);
    let stacks=[500,0,1980,0];
    for(const [i,m] of payouts.entries()){
      const e=awards[i];
      const high=await sample(m.start-40,'highlight-'+i);
      verifyWinner(high,hand,e.seat);
      const [pot,winner,rank,amount]=high.step.split(' · ');
      assert.equal(pot,e.pot_index?'边池 '+e.pot_index:'主池');
      assert.equal(winner,hand.seats[e.seat].name);
      assert.equal(rank,await p.locator('#stage [data-player="'+e.seat+'"] .rank').textContent());
      assert.equal(amount,'+'+e.amount.toLocaleString('en-US'));
      assert.deepEqual(high.stacks,stacks);
      for(const t of [20,70,110])await checkFlight(p,i,m.start+t);
      const mid=await sample(m.start+130,'payout-'+i);
      verifyWinner(mid,hand,e.seat);
      assert.equal(mid.step,high.step);
      assert.equal(+mid.awarding,e.pot_index);
      assert.deepEqual(mid.stacks,stacks);
      await shot(p,name+'-payout-'+i);
      for(let t=m.start+150;t<m.end;t+=35)await checkFlight(p,i,t);
      stacks=stacks.slice();
      stacks[e.seat]+=e.amount;
    }
    assert.deepEqual(stacks,hand.seats.map(s=>s.stack));
    await seek(p,Infinity);
  }
  await settled(p,hand,name+'-finished');
  await settled(reduced,hand,name+'-mobile-reduced');
  if(skip==='click'||skip==='speed')await freeze(p);
  else await p.evaluate(()=>{window.held=null;});
  await act(0,'start');
  assert.equal(state.hand_no,2);
  if(skip==='click'){
    // Skip applies to one settlement only; the following deal must animate.
    await p.waitForFunction(()=>window.held.some(a=>a.effect.target.dataset.kind==='deal'));
    assert.equal(await p.locator('#skip-result,#settlement-step,#stage .best-five').count(),0);
    await seek(p,Infinity);
  }
  await Promise.all([wait(p),wait(reduced)]);
  if(skip==='speed'){
    assert.equal(await p.inputValue('[data-ui=motion]'),'0');
    assert.equal(await p.evaluate(()=>window.held.length),0,'no hidden wait or motion on the next deal');
  }
  for(const page of [p,reduced]){
    const next=await frame(page);
    assert.ok(!next.busy&&!next.panel&&!next.inspect&&!next.won.some(Boolean)&&!next.ranked.some(Boolean));
    assert.equal(next.selected,-1);
    assert.deepEqual(next.board,[]);
    assert.deepEqual(next.marks,[]);
    assert.equal(await page.locator('#stage .seat:not(.mine) .face').count(),0);
    assert.equal(await page.locator('#stage .seat:not(.mine) .back').count(),2*(state.hand.seats.length-1));
    assert.equal(await page.locator('#stage .mine .face').count(),2);
  }
  await shot(p,name+'-new-hand');
  logs.push(record);
  await Promise.all([p.close(),reduced.close()]);
  console.log('Verified',name,hand.locked_board,awards.map(e=>e.pot_index+'>'+e.seat+'+'+e.amount).join(', '));
}

(async()=>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('POKERLAB_')));
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',
    ['--bind','127.0.0.1:0','--no-preflop-library'],{windowsHide:true,env});
  let browser;
  try{
    const [line]=await once(server.stdout,'data',{signal:AbortSignal.timeout(30000)});
    const base=String(line).trim().split(/\s+/)[1];
    assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
    async function api(endpoint,body,ticket){
      const response=await fetch(base+'/api/'+endpoint,{method:body?'POST':'GET',
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})},
        body:body?JSON.stringify(body):undefined});
      const data=await response.json();
      assert.equal(response.status,200,endpoint+' '+data.error);
      return data;
    }
    if(shots)await mkdir(shots,{recursive:true});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    for(const n of [3,4,5])await scenario(browser,base,api,n);
    await scenario(browser,base,api,3,'reduce');
    await scenario(browser,base,api,4,'click');
    await scenario(browser,base,api,3,'speed');
    assert.deepEqual(errors,[]);
    if(shots)await writeFile(path.join(shots,'runout.json'),JSON.stringify(
      {overlay:!!process.env.POKERLAB_WEB_OVERLAY,logs},null,2)+'\n');
    console.log('PASS runout · live short stack, concealed fold, flop/turn/river lock, both pots, motion preference and next hand');
  }finally{
    try{await browser?.close();}finally{server.kill();}
  }
})().catch(e=>{console.error(e,errors);process.exitCode=1;});
