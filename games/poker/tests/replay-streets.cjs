// End-to-end: a completed HU hand, two public history transfers and two real
// CPU solves. The book is checked at full size. The small manual range is a
// separate study, without knowledge of the other player's showdown cards.
'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
const assert=require('node:assert/strict');

const first=[0,97,97],second=[111,111];
const rows=[
  {path:[0],to:[97]},
  {prior:[first],path:[],to:[111]},
  {prior:[first,second],path:[0],to:[331]},
  {prior:[first,second],path:[0,331],to:[743]}
];
const pocket=combo=>[combo.slice(0,2),combo.slice(2)].sort().join('');
const face=c=>c[0].replace('T','10')+({s:'♠',c:'♣',d:'♦',h:'♥'})[c[1]];
const close=(a,b)=>assert.ok(Math.abs(Number(a)-b)<.000051,`${a} differs from ${b}`);
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');

async function shot(page,name){
  if(!process.env.SHOTS)return;
  await mkdir(process.env.SHOTS,{recursive:true});
  await page.screenshot({path:path.join(process.env.SHOTS,name+'.png'),animations:'disabled'});
}

async function finishedHand(context,url){
  async function api(route,data,ticket){
    const headers=ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{};
    const r=await context.request.fetch(url+'/api/'+route,{headers,data,method:data?'POST':'GET'});
    assert.ok(r.ok(),route+' returned '+r.status());
    return r.json();
  }
  const host=await api('create',{name:'PrivateBTN',capacity:2,bots:0,sb:20,bb:50,ante:2,
    min_buy_in:1000,max_buy_in:10000,buy_in:5000});
  const blind=await api('join',{name:'PrivateBB',buy_in:4500,room:host.room});
  for(const [seat,move] of [[0,'start'],[0,127],[1,'call'],[1,'check'],[0,97],[1,'call'],
      [1,111],[0,'call'],[1,'check'],[0,331],[1,743],[0,'call']]){
    const ticket=seat?blind:host;
    const {seq,hand}=await api('state',undefined,ticket);
    if(move!=='start')assert.equal(hand.actor,seat);
    const action=typeof move==='number'?{action:'raise_to',to:move}:{action:move};
    await api('command',{seq,...action},ticket);
  }
  const {me,replay,hand}=await api('state',undefined,blind);
  assert.equal(hand.street,'finished');
  assert.equal(me,1);
  return {me,replay};
}

// Walk the solver response independently from the client-side replay code.
function decision(result,board,hero){
  const tree=result.nodes,river=board.length===5;
  let n=tree[0];
  function step(label,card){
    const a=n.actions.find(a=>a.label===label);
    assert.ok(a,'missing '+label);
    n=tree[card?a.runouts.find(r=>r.card===card)?.child:a.child];
    assert.ok(n,'missing child of '+label);
  }
  step('Check');
  const other=tree[n.actions.find(a=>a.label==='Check').runouts.find(r=>r.card===board[3]).child];
  assert.ok(!other.actions.some(a=>a.label==='Bet 111'),'turn wager leaked onto another line');
  step('Bet 97');
  step('Call 97',board[3]);
  assert.equal(n.pot,452);
  if(river){
    step('Bet 111');
    step('Call 111',board[4]);
    assert.equal(n.pot,674);
    step('Check');
    step('Bet 331');
    assert.equal(n.pot,1005);
  }
  assert.equal(n.actor,'oop');
  assert.deepEqual(n.board,board);
  const index=n.actions.findIndex(a=>a.label===(river?'Raise to 743':'Bet 111'));
  assert.ok(index>=0);
  const row=n.combos.find(c=>pocket(c.combo)===pocket(hero));
  assert.ok(row?.reach>0&&row.action_ev.every(Number.isFinite));
  return {n,row,index};
}

async function exercise(p,{n,row,index},blind){
  await p.waitForSelector('#drill[open] [data-answer]');
  assert.ok(await p.isHidden('#drill-settings'));
  if(blind){
    assert.ok(await p.isHidden('#browser'));
    assert.ok(await p.isHidden('#review-answer'));
    assert.equal(await p.locator('#review-values span').count(),0);
  }
  assert.equal(await p.locator('#drill [data-result],#drill [data-loss],#pr-original').count(),0);
  assert.equal(+await p.getAttribute('.pr-table','data-node'),n.id);
  assert.equal(await p.getAttribute('.pr-table','data-hand'),row.combo);
  assert.equal((await p.innerText('.pr-board')).replaceAll(/\s/g,''),n.board.map(face).join(''));
  assert.equal(await p.locator('.pr-back').count(),2);
  assert.equal(await p.locator('[data-answer]').count(),n.actions.length);
  if(blind)await shot(p,n.board.length===5?'replay-river-mobile':'replay-turn');
  const top=Math.max(...row.action_ev);
  const chosen=blind?(index+1)%n.actions.length:index;
  await p.click('[data-answer="'+chosen+'"]');
  await p.waitForSelector('#pr-original');
  if(blind)await shot(p,n.board.length===5?'replay-river-mobile-answer':'replay-turn-answer');
  assert.ok((await p.innerText('#pr-original b')).includes(String(n.actions[index].to)));
  const comparison=await p.innerText('#pr-original'),delta=row.action_ev[chosen]-row.action_ev[index];
  if(chosen===index)assert.match(comparison,/本次选择相同/);
  else if(!delta)assert.match(comparison,/EV 相同/);
  else{
    const change=comparison.match(/比原行动(高|低) (\S+) 筹码/);
    assert.ok(change,comparison);
    assert.equal(change[1],delta>0?'高':'低');
    close(change[2],Math.abs(delta));
  }
  assert.match(await p.innerText('[data-result="'+index+'"]'),/牌谱原行动/);
  assert.equal(+await p.getAttribute('.pr-result.is-choice','data-result'),chosen);
  close(await p.innerText('[data-loss]'),top-row.action_ev[chosen]);
  // EV from this decision excludes chips already invested since the flop.
  const paid=n.board.length===5?97+111:97;
  assert.match(await p.innerText('#pr-base'),/此刻 EV/);
  assert.ok((await p.innerText('#pr-base')).includes(String(paid)));
  for(const [i,ev] of row.action_ev.entries()){
    const item=p.locator('[data-result="'+i+'"]');
    const fields=await item.locator(':scope > *').allInnerTexts();
    assert.ok(Math.abs(Number(fields[1].replace(/[<>%]/g,''))-100*row.strategy[i])<.011);
    close(fields[2],n.actions[i].label==='Fold'?0:ev+paid);
    close(fields[3],top-ev);
    assert.equal((await item.getAttribute('class')).includes('is-best'),ev===top);
  }
  await p.click('#pr-ev-origin');
  assert.match(await p.innerText('#pr-base'),/起点 EV/);
  for(const [i,ev] of row.action_ev.entries()){
    close(await p.innerText('[data-result="'+i+'"] b'),ev);
  }
  close(await p.innerText('[data-loss]'),top-row.action_ev[chosen]);
  await p.click('#pr-ev-origin');
  if(blind&&await p.isVisible('#refine-spot')){
    await p.click('#refine-spot');
    await p.waitForSelector('#checkpoint-dialog[open]');
    assert.equal(await p.getAttribute('#resume-iterations','min'),'4');
    await p.click('#close-checkpoint');
  }else await p.click('#study-spot');
  await p.waitForSelector('#review-answer:visible');
  const text=await p.innerText('#review-answer');
  const match=text.match(/原行动 · .*?([0-9]+)，EV (\S+) 筹码。.*相差 (\S+) 筹码/);
  assert.ok(match,text);
  assert.equal(+match[1],n.actions[index].to);
  close(match[2],row.action_ev[index]+paid);
  close(match[3],top-row.action_ev[index]);
  assert.equal(await p.getAttribute('#ev-current','aria-pressed'),'true');
  assert.ok((await p.innerText('#review-ev-base')).includes(String(paid)));
  const readActions=async offset=>{
    const shown=await p.locator('#review-values span').allTextContents();
    for(const [j,v] of row.action_ev.entries()){
      close(shown[j].split('EV ')[1].split(' ')[0],v+offset);
      close(await p.innerText('.rv-grid > :nth-child('+(7+4*j)+')'),v+offset);
    }
    const desc=await p.innerText('#review-answer');
    close(desc.match(/相差 (\S+) 筹码/)[1],top-row.action_ev[index]);
  };
  await readActions(paid);
  await p.click('#ev-root');
  await readActions(0);
  await p.click('#ev-current');
  await readActions(paid);
  if(blind){
    // The header stays on the recorded decision while the matrix can move
    // elsewhere. Each must keep its own acting seat and sunk-chip amount.
    await p.click('#trail [data-step="0"]');
    assert.equal(await p.innerText('#ev-paid'),'');
    for(const offset of [0,paid]){
      await p.click(offset?'#ev-current':'#ev-root');
      assert.equal(await p.evaluate(()=>route.at(-1).id),0);
      const shown=await p.locator('#review-values span').allTextContents();
      row.action_ev.forEach((v,j)=>close(shown[j].split('EV ')[1].split(' ')[0],v+offset));
    }
    await p.click('#review-jump');
    await readActions(paid);
    await p.evaluate(()=>window.scrollTo(0,0));
    await shot(p,n.board.length===5?'river-ev-origin':'turn-ev-origin');
  }
  assert.equal(await p.evaluate(()=>route.at(-1).id),n.id);
  assert.equal(pocket(await p.evaluate(()=>rangeView.selection().exact)),pocket(row.combo));
}

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0','--workstation'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data'),url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const context=await browser.newContext({viewport:{width:1360,height:930},reducedMotion:'reduce'});
    context.setDefaultTimeout(25000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:lab|(?:lab|replay|practice|range-view|styles)\.(?:css|js))$/,r=>{
        const file=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',file.includes('.')?file:file+'.html')});
      });
    }
    const errors=[],jobs=[],books=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    context.on('request',r=>{
      if(r.method()!=='POST')return;
      if(r.url()===url+'/api/jobs')jobs.push(r.postDataJSON());
      if(r.url()===url+'/api/study/book_ranges')books.push(r.postDataJSON());
    });
    const record=await finishedHand(context,url);
    const origin=await context.newPage();
    await origin.goto(url+'/#replay');
    async function open(doc,street){
      const {me,replay}=doc;
      const i=replay.findIndex((h,j)=>h.street===street&&h.actor===me&&
        replay[j+1]?.events[0]?.kind===(street==='turn'?'bet':'raise'));
      assert.ok(i>0);
      await origin.setInputFiles('#history-file',{name:'hand.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify(doc))});
      await origin.waitForFunction(()=>document.getElementById('seek')?.value==='0');
      await origin.locator('#seek').evaluate((el,i)=>{el.value=i;el.dispatchEvent(new Event('input'));},i);
      const tab=context.waitForEvent('page');
      await origin.click('[data-replay=study]');
      const p=await tab;
      await p.waitForSelector('#review-origin:visible,#problem:visible');
      assert.ok(await p.isHidden('#problem'),await p.innerText('#problem'));
      assert.equal(p.url(),url+'/lab');
      return {p,frame:replay[i]};
    }
    const bad=structuredClone(record);
    bad.replay.find(h=>h.street==='turn').events[0].amount++;
    const fallback=(await open(bad,'river')).p;
    assert.ok(await fallback.isHidden('#review-flop'));
    assert.ok(await fallback.isHidden('#review-book'));
    assert.equal(await fallback.inputValue('#pot'),'674');
    assert.ok(await fallback.evaluate(()=>!fromReplay.prior&&!fromReplay.book));
    await fallback.close();
    for(const [j,street] of ['turn','river'].entries()){
      const {p,frame}=await open(record,street),river=street==='river';
      const board=frame.board,hero=frame.seats[record.me].cards.join('');
      const book={players:2,sb:20,bb:50,ante:2,stacks:[5000,4500],board:board.slice(0,3),
        history:[{action:'raise_to',to:127},{action:'call'}]};
      const prior=river?[first,second]:[first];
      const packet=await p.evaluate(()=>{
        const {board,hero,side,pot,stack,min_bet,path,original,book,prior}=fromReplay;
        return {board,hero,side,pot,stack,min_bet,path,original,book,prior};
      });
      assert.deepEqual(packet,{board,hero,side:'oop',pot:river?674:452,stack:river?4163:4274,
        min_bet:50,path:river?[0,331]:[],original:river?{kind:'raise',to:743}:{kind:'bet',to:111},
        book:{request:book,actors:[0,1],oop_seat:1,ip_seat:0},prior});
      assert.equal(await p.inputValue('#raw-range'),'');
      const known=board.concat(frame.seats[record.me].cards);
      const deck=[...'23456789TJQKA'].flatMap(r=>[...'shdc'].map(s=>r+s)).filter(c=>!known.includes(c));
      const range=deck.slice(0,2).join('')+' '+deck.slice(2,4).join('');
      async function editRange(){
        if(!await p.isVisible('#raw-range'))await p.click('#range-entry summary');
        await p.fill('#raw-range',range);
        await p.click('#apply');
      }
      await editRange();
      const draft=await p.evaluate(()=>build());
      assert.deepEqual(draft.board,board);
      assert.equal(draft.ip.length,2);
      assert.equal(books.length,j);
      const received=p.waitForResponse(r=>r.url()===url+'/api/study/book_ranges');
      await p.click('#review-book');
      const full=await (await received).json();
      await p.waitForSelector('#review-manual:visible,#review-error:visible');
      assert.ok(await p.isHidden('#review-error'),await p.innerText('#review-error'));
      assert.deepEqual(books[j],book);
      const loaded=await p.evaluate(()=>build());
      function checkRoot(q){
        assert.deepEqual(q.board,book.board);
        assert.deepEqual(q.export_runout,board.slice(3));
        assert.equal(q.pot,258);
        assert.equal(q.stack,4371);
        assert.equal(q.min_bet,50);
        assert.deepEqual(q.exact_actions,rows.slice(0,river?4:2));
      }
      checkRoot(loaded);
      assert.deepEqual(loaded.oop,full.oop);
      assert.deepEqual(loaded.ip,full.ip);
      assert.ok(full.oop.length>50&&full.ip.length>50);
      assert.equal(jobs.length,j);
      await p.click('#review-manual');
      assert.deepEqual(await p.evaluate(()=>build()),draft);
      await p.click('#review-flop');
      await p.waitForSelector('#review-manual:visible,#review-error:visible');
      assert.ok(await p.isHidden('#review-error'),await p.innerText('#review-error'));
      checkRoot(await p.evaluate(()=>build()));
      await p.click('#exact-actions summary');
      await p.fill('#exact-to-0','96');
      await p.fill('#iterations','6');
      await p.click('#review-manual');
      assert.deepEqual(await p.evaluate(()=>build()),draft);
      await p.click('#review-flop');
      await p.fill('#bets','');
      await p.fill('#iterations','3');
      if(!await p.isVisible('#backend'))await p.click('#solver-options summary');
      await p.selectOption('#backend','cpu');
      const q=await p.evaluate(()=>build());
      checkRoot(q);
      assert.deepEqual(q.oop,draft.oop);
      assert.deepEqual(q.ip,draft.ip);
      if(river)await p.setViewportSize({width:390,height:844});
      const queued=p.waitForResponse(r=>r.url()===url+'/api/jobs'&&r.request().method()==='POST');
      await p.click('#review-blind');
      const {id}=await (await queued).json();
      await p.waitForSelector('#drill[open] [data-answer],#problem:visible,#review-error:visible');
      for(const selector of ['#problem','#review-error'])assert.ok(await p.isHidden(selector),await p.innerText(selector));
      assert.deepEqual(jobs[j],{...q,save_checkpoint:true});
      const state=await (await context.request.get(url+'/api/jobs/'+id)).json();
      assert.equal(state.status,'done');
      assert.equal(state.result.backend,'cpu');
      const target=decision(state.result,board,hero);
      await exercise(p,target,true);
      await shot(p,river?'replay-river-results':'replay-turn-results');
      await p.click('#review-practice');
      await exercise(p,target,false);
      const routeBefore=await p.evaluate(()=>route.map(s=>s.id));
      await p.click('#continue-checkpoint');
      await p.fill('#resume-iterations','5');
      await p.click('#resume-run');
      await p.waitForFunction(()=>!busy&&solved.result.iterations===5);
      assert.deepEqual(await p.evaluate(()=>route.map(s=>s.id)),routeBefore);
      assert.equal(pocket(await p.evaluate(()=>rangeView.selection().exact)),pocket(hero));
      const revised=decision(await p.evaluate(()=>solved.result),board,hero);
      assert.equal(revised.n.id,target.n.id);
      assert.match(await p.innerText('#review-answer'),/原行动/);
      const refreshed=await p.locator('#review-values span').allTextContents();
      for(const [i,v] of revised.row.action_ev.entries())close(refreshed[i].split('EV ')[1].split(' ')[0],v+97+(river?111:0));
      assert.equal(jobs.length,j+1);
      assert.equal(books.length,j+1);
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      console.log(street,'· book',full.oop.length,full.ip.length,'· manual node',target.n.id,
        '· action EVs',target.row.action_ev);
      await p.close();
    }
    assert.deepEqual(errors,[]);
    console.log('STREETS OK · authentic replay, tamper fallback, exact actions, blind practice and feedback');
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
