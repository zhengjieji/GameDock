// End-to-end chip accounting. Only the draw of a real strategy and the shuffled
// cards are deterministic. All bets, hand ranges, replies and EVs come from the
// running solver. Use the same browser environment as tests/practice.cjs.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const parts=hand=>hand.match(/../g);
const face=card=>(card[0]==='T'?'10':card[0])+({s:'♠',h:'♥',c:'♣',d:'♦'})[card[1]];
const close=(shown,expected)=>assert.ok(Math.abs(Number(shown)-expected)<.000051,shown+' ≠ '+expected);

// Draw from the middle of the requested interval of a categorical distribution.
function ticket(weights,i){
  assert.ok(weights[i]>0);
  const sum=(a,b)=>a+b;
  return (weights.slice(0,i).reduce(sum,0)+weights[i]/2)/weights.reduce(sum,0);
}

// Hero acts first here. Condition the opponent's starting range on hero's
// blockers, then choose a real compatible combo with the requested response.
function reply(spot,bet,kind,exclude=[]){
  const {node,row,result,request}=spot;
  assert.equal(node.id,0);
  const facing=result.nodes[node.actions[bet].child];
  const index=facing.actions.findIndex(a=>kind.test(a.label));
  assert.ok(index>=0);
  const blocked=parts(row.combo);
  const hands=request.ip.map(c=>typeof c==='string'?{combo:c,weight:1}:c)
    .filter(h=>!parts(h.combo).some(c=>blocked.includes(c)));
  for(const [i,hand] of hands.entries()){
    if(parts(hand.combo).some(c=>exclude.includes(c)))continue;
    const opp=facing.combos.find(c=>c.combo===hand.combo);
    if(!opp||opp.reach<=1e-8||opp.strategy[index]<=1e-8)continue;
    const response=result.nodes[facing.actions[index].child];
    if(response&&!response.combos.some(c=>c.combo===row.combo&&c.reach>1e-8))continue;
    return {villain:hand.combo,response,picks:[ticket(hands.map(h=>h.weight),i),ticket(opp.strategy,index)]};
  }
  throw Error('No reachable opponent holding for '+kind);
}

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const context=await browser.newContext({viewport:{width:1360,height:920},reducedMotion:'no-preference'});
    context.setDefaultTimeout(35000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:practice|(?:practice|decision-review|styles|session|chips)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const p=await context.newPage();
    const errors=[],requests=[],reports=[],reads=[],projections=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')requests.push(r.postDataJSON());
      if(r.method()==='POST'&&r.url().endsWith('/view'))projections.push({url:r.url(),body:r.postDataJSON()});
    });
    p.on('response',r=>{
      if(!r.ok()||!r.url().startsWith(url+'/api/jobs/'))return;
      const view=r.url().endsWith('/view');
      if(!view&&r.request().method()!=='GET')return;
      const request=requests.at(-1);
      reads.push(r.json().then(data=>{
        if(view||data.status==='done')reports.push({request:data.request||request,result:data.result,view});
      }).catch(e=>errors.push(e.message)));
    });
    const random=(...picks)=>p.evaluate(seq=>{Math.random=()=>seq.shift()??0;},picks);
    await p.addInitScript(()=>{Math.random=()=>0;});
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'practice-commit-'+name+'.png'),fullPage:true,animations:'disabled'});
    };
    async function fit(...widths){
      for(const width of widths){
        await p.setViewportSize({width,height:width<600?844:920});
        const problems=await p.evaluate(()=>{
          const errors=[];
          for(const s of ['html','#question','#feedback']){
            const el=document.querySelector(s);
            if(el.scrollWidth>el.clientWidth+1)errors.push('overflow '+s);
          }
          const rect=s=>document.querySelector(s).getBoundingClientRect();
          const middle=rect('.pr-middle'),table=rect('.pr-table');
          const opponent=rect('.pr-opponent'),hero=rect('.pr-hero');
          if(middle.top-opponent.bottom<8||hero.top-middle.bottom<8)errors.push('insufficient clearance around board');
          if(opponent.top<table.top||hero.bottom>table.bottom)errors.push('seat outside table');
          if(Math.abs((middle.top+middle.bottom-table.top-table.bottom)/2)>1)errors.push('board off center');
          for(const stack of document.querySelectorAll('.pr-stack')){
            const box=stack.getBoundingClientRect();
            const pocket=stack.closest('.pr-seat').querySelector('.pr-pocket').getBoundingClientRect();
            if(box.width&&box.height&&box.top<pocket.bottom&&box.bottom>pocket.top&&
               box.right>pocket.left&&box.left<pocket.right)errors.push('stack covers hole cards');
          }
          return errors;
        });
        assert.deepEqual(problems,[],'layout at '+width+': '+problems.join(', '));
      }
    }
    async function decision(){
      await p.waitForSelector('[data-answer]:visible,#preparing .pr-failure:visible,#pr-alert:not(:empty):visible,#pr-finish:not(:empty):visible');
      for(const s of ['.pr-failure','#pr-alert','#pr-finish'])if(await p.isVisible(s))throw Error(await p.innerText(s));
      await Promise.all(reads);
      const id=+await p.getAttribute('.pr-table','data-node');
      const combo=await p.getAttribute('.pr-table','data-hand');
      const board=(await p.innerText('.pr-board')).replace(/\s/g,'');
      const report=reports.findLast(r=>r.result.nodes[id]?.board.map(face).join('')===board);
      assert.ok(report,'missing live solver decision');
      const node=report.result.nodes[id],row=node.combos.find(c=>c.combo===combo);
      assert.ok(row?.reach>0&&row.action_ev.every(Number.isFinite));
      assert.equal(await p.locator('[data-result],[data-loss],#pr-ev-origin').count(),0);
      assert.equal(await p.locator('.pr-back').count(),2);
      assert.equal(+await p.innerText('.pr-pot b'),node.pot);
      return {...report,node,row};
    }
    async function state(hero,opp,pot,settled=false){
      await p.waitForFunction(()=>!document.querySelector('#question').inert);
      if(settled)await p.waitForFunction(()=>document.querySelector('.pr-pot').textContent.includes('已分配'));
      assert.equal(+await p.innerText('.pr-pot b'),pot);
      for(const [who,amount] of [['hero',hero],['opponent',opp]]){
        const seat=p.locator('.pr-'+who);
        assert.equal(+await seat.locator('.pr-player>div:last-of-type>b').innerText(),amount,who+' stack');
        if(amount>0)assert.ok(await seat.locator('.pr-stack :is(.chip-stack,.chip-pile)').first().isVisible(),who+' chip stacks');
      }
      if(settled)assert.equal(await p.locator('.pr-out').count(),0);
    }
    async function answer(spot,i,invested=0,current=true){
      const {row}=spot;
      await p.click('[data-answer="'+i+'"]');
      if(await p.locator('.pr-last').count()){
        assert.equal(await p.isVisible('.pr-results'),false);
        await p.click('.pr-last > summary');
      }
      await p.waitForSelector('[data-result].is-choice');
      assert.equal(+await p.getAttribute('[data-result].is-choice','data-result'),i);
      assert.ok((await p.innerText('#pr-base')).includes('决策前底池 '+spot.node.pot));
      const loss=Math.max(...row.action_ev)-row.action_ev[i];
      async function check(now){
        const offset=now?invested:0;
        const heading=await p.innerText('#pr-base');
        assert.ok(heading.includes(now?'此刻 EV':'起点 EV'),heading);
        if(invested){
          assert.equal(await p.getAttribute('#pr-ev-origin','aria-pressed'),String(now));
          assert.equal(await p.innerText('#pr-ev-origin'),now?'切到起点 EV':'切到此刻 EV');
          assert.ok(heading.includes((now?'不计已投 ':'扣除已投 ')+invested));
        }
        const values=await p.locator('[data-result] b').allInnerTexts();
        assert.equal(values.length,row.action_ev.length);
        values.forEach((v,index)=>close(v,row.action_ev[index]+offset));
        if(now&&spot.node.actions[0].label==='Fold')assert.equal(values[0],'0');
        close(await p.innerText('[data-loss]'),loss);
        const pct=Number((await p.innerText('[data-ratio]')).replace(/[<>%]/g,''));
        assert.ok(Math.abs(pct-100*loss/spot.node.pot)<.011);
      }
      await check(current);
      if(invested){
        await p.click('#pr-ev-origin');await check(!current);
        await p.click('#pr-ev-origin');await check(current);
      }else assert.equal(await p.locator('#pr-ev-origin').count(),0);
    }
    const advance=async()=>{
      await p.click('#advance');
      await p.waitForSelector('#pr-finish:not(:empty):visible,#pr-alert:not(:empty):visible,[data-answer]:visible');
      if(await p.isVisible('#pr-alert'))throw Error(await p.innerText('#pr-alert'));
    };

    // The decision itself moves the wager. Retry restores the original hand.
    await p.goto(url+'/practice');
    const first=await decision();
    // A static icon or a CSS class with no real motion cannot satisfy this.
    await p.evaluate(()=>{
      localStorage.setItem('pokerlab.table.speed','2');
      window.chipFlights=0;
      window.flightDuration=[];
      const observer=new MutationObserver(records=>{
        for(const mutation of records)for(const element of mutation.addedNodes){
          if(!element.matches?.('.pr-flight')||!element.querySelector('.chip-pile'))continue;
          for(const animation of element.getAnimations()){
            const keys=animation.effect.getKeyframes();
            const moves=['left','top','transform'].some(k=>keys[0][k]!==keys.at(-1)[k]);
            if(keys.length>1&&moves&&animation.effect.getTiming().duration>0)
              {window.chipFlights++;window.flightDuration.push(animation.effect.getTiming().duration);}
          }
        }
      });
      observer.observe(document.getElementById('question'),{subtree:true,childList:true});
    });
    const bet=first.node.actions.findIndex(a=>a.label==='Bet 50');
    assert.ok(bet>0);
    await state(160,160,100);
    await answer(first,bet);
    await state(110,160,150);
    assert.ok(await p.evaluate(()=>window.chipFlights>0),'missing wager animation');
    assert.equal(+await p.innerText('.pr-hero .pr-out'),50);
    assert.match(await p.innerText('.pr-price'),/50/);
    await fit(320,360,375,390);
    await shot('mobile');
    await fit(412,480,740,741,768,900,1024,1360);
    await shot('bet');
    assert.equal(await p.evaluate(()=>window.flightDuration[0]),160);
    await p.evaluate(()=>localStorage.setItem('pokerlab.table.speed','1'));
    const stats=await p.innerText('#session-stats');
    await p.click('#retry');
    assert.deepEqual((await decision()).row,first.row);
    await state(160,160,100);
    assert.equal(await p.locator('.pr-out').count(),0);
    await answer(first,bet);
    assert.equal(await p.innerText('#session-stats'),stats);
    assert.equal(await p.evaluate(()=>window.flightDuration.at(-1)),320);
    assert.equal(await p.innerText('#review-session'),'复盘 1','immediate retry must not add a decision');
    const pushed=await p.evaluate(()=>window.chipFlights);
    await advance();
    assert.match(await p.innerText('#pr-finish'),/对手弃牌/);
    await state(260,160,100,true);
    assert.ok(await p.evaluate(()=>window.chipFlights)>=pushed+2,'need both refund and award');
    const normalFlights=await p.evaluate(()=>window.chipFlights);
    assert.equal(await p.locator('.pr-back').count(),2);

    // Force the real opponent's raise via its strategy interval. Our first
    // bet is sunk at the next decision, the unmatched raise must be refunded.
    await p.emulateMedia({reducedMotion:'reduce'});
    await p.click('#practice-settings');
    await p.selectOption('#difficulty','advanced');
    const open=await decision();
    const small=open.node.actions.findIndex(a=>a.label==='Bet 33');
    assert.ok(small>0);
    const raise=reply(open,small,/^(Raise|All-in)/);
    await random(...raise.picks);
    await answer(open,small);
    await advance();
    const facingRaise=await decision();
    assert.equal(facingRaise.row.combo,open.row.combo);
    assert.equal(facingRaise.node.id,raise.response.id);
    const stack=open.request.stack,committed=open.node.actions[small].to;
    const raised=facingRaise.node.pot-open.node.pot-committed;
    await state(stack-committed,stack-raised,facingRaise.node.pot);
    assert.equal(+await p.innerText('.pr-hero .pr-out'),committed);
    assert.equal(+await p.innerText('.pr-opponent .pr-out'),raised);
    await fit(320,390,1360);
    await answer(facingRaise,0,committed);
    await state(stack-committed,stack+100+committed,100+2*committed,true);
    assert.match(await p.innerText('#pr-finish'),/弃牌/);
    assert.equal(await p.locator('.pr-hero.pr-folded').count(),1);
    assert.equal(await p.locator('#advance').count(),0);
    assert.equal(await p.locator('.pr-back').count(),2);
    await shot('fold');
    const history=p.locator('#decisions');
    const recent=history.locator('.dv-row').first();
    const summaries=p.locator('#pr-hand-review summary');
    assert.equal(await summaries.count(),2);
    close(await summaries.first().locator('[data-your-ev]').innerText(),open.row.action_ev[small]);
    close(await summaries.last().locator('[data-your-ev]').innerText(),0);
    close(await summaries.last().locator('[data-peak-ev]').innerText(),Math.max(...facingRaise.row.action_ev)+committed);
    await p.click('#review-session');
    assert.equal(await history.locator('details').count(),3);
    await history.locator('[data-dv-progress]').click();
    assert.match(await history.innerText(),/可过牌/);
    assert.equal(await history.locator('[data-dv-mean]').count(),1,'exclude continuations from first-answer training');
    for(const width of [320,390,1360]){
      await p.setViewportSize({width,height:width<500?820:900});
      await shot('progress-'+width);
      assert.equal(await history.evaluate(d=>d.scrollWidth<=d.clientWidth+1),true);
    }
    await history.locator('[data-dv-set]').click();
    assert.match(await history.locator('h2').innerText(),/1 \/ 2/);
    assert.equal(await history.locator('[data-dv-line]').count(),0,'blind retry must hide original values');
    await history.locator('[data-move="0"]').click();
    assert.ok(await history.locator('[data-repeat-ev]').isVisible());
    await history.locator('[data-dv-next]').click();
    assert.match(await history.locator('h2').innerText(),/2 \/ 2/);
    assert.equal(await history.locator('[data-dv-line]').count(),0);
    await history.locator('[data-move="0"]').click();
    await history.locator('[data-dv-next]').click();
    await history.locator('[data-back]').click();
    const costs=await history.locator('summary strong').allInnerTexts();
    const deltas=costs.map(v=>v.startsWith('损失')?parseFloat(v.split(' · ')[1]):0);
    assert.deepEqual(deltas,deltas.slice().sort((a,b)=>b-a));
    await history.locator('[aria-label="复盘顺序"]').selectOption('recent');
    const checkRows=async()=>{
      const rows=recent.locator('[data-dv-line]');
      close(await recent.locator('[data-policy-value]').innerText(),facingRaise.row.ev+committed);
      assert.equal(await rows.count(),facingRaise.node.actions.length);
      for(const [i,value] of facingRaise.row.action_ev.entries()){
        const cells=await rows.nth(i).locator(':scope > *').allTextContents();
        close(cells[3],value+committed);
        close(cells[4],Math.max(...facingRaise.row.action_ev)-value);
        assert.ok(Math.abs(parseFloat(cells[2].replace(/[<>]/g,''))-100*facingRaise.row.strategy[i])<.011);
      }
    };
    await checkRows();
    const expand=history.locator('[data-dv-expand]');
    await expand.click();
    assert.equal(await history.locator('.dv-row[open]').count(),3);
    await expand.click();
    assert.equal(await history.locator('.dv-row[open]').count(),0);
    await history.locator('[aria-label="复盘顺序"]').selectOption('first');
    close(await history.locator('summary [data-your-ev]').last().innerText(),0);
    await history.locator('[aria-label="复盘顺序"]').selectOption('recent');
    await checkRows();
    for(const width of [320,390,768,1360]){
      await p.setViewportSize({width,height:width<500?820:900});
      if(width!==768)await shot('review-'+width);
      assert.deepEqual(await history.evaluate(d=>[d,...d.querySelectorAll('summary,.dv-table,.dv-pair,.dv-tools')]
        .filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.className||e.tagName,e.scrollWidth,e.clientWidth])),[]);
    }
    const previous=await p.innerText('#session-stats');
    await recent.locator('[data-repeat]').click();
    assert.equal(await history.locator('[data-dv-line],[data-peak-ev]').count(),0);
    assert.deepEqual(await history.locator('.dv-hole .dv-face').allTextContents(),parts(facingRaise.row.combo).map(face));
    assert.deepEqual(await history.locator('.dv-board .dv-face').allTextContents(),facingRaise.node.board.map(face));
    assert.equal(await history.locator('.dv-price b').textContent(),'底池 '+facingRaise.node.pot);
    assert.equal(await history.locator('.dv-price span').last().textContent(),'跟注 '+(raised-committed));
    assert.equal(await history.locator('.dv-seat>span').textContent(),'剩余 '+(stack-committed));
    await history.locator('[data-move="1"]').click();
    close(await history.locator('[data-repeat-ev]').innerText(),facingRaise.row.action_ev[1]+committed);
    await history.locator('[data-back]').click();
    await checkRows();
    await p.keyboard.press('Escape');
    assert.equal(await p.innerText('#session-stats'),previous);
    // A retry keeps the chosen basis, not the settled chips or the answer.
    const foldedStats=await p.innerText('#session-stats');
    await p.click('#pr-ev-origin');
    await p.click('#retry');
    assert.deepEqual((await decision()).row,facingRaise.row);
    await state(stack-committed,stack-raised,facingRaise.node.pot);
    await answer(facingRaise,0,committed,false);
    assert.equal(await p.innerText('#session-stats'),foldedStats);

    // A flop call must be charged once, even as the original job is projected
    // to a new board. Re-read the EVs from that projection, not the prior node.
    await p.selectOption('#difficulty','basic');await decision();
    await p.selectOption('#entry','first');await decision();
    await p.click('[data-street="3"]');await decision();
    await p.selectOption('#entry','respond');await decision();
    await p.click('[data-answer="0"]');
    await random(0,0,.999);
    await p.click('#next');
    const facingBet=await decision();
    assert.equal(facingBet.node.actions[1].label,'Call 70');
    await answer(facingBet,1);
    await state(70,70,240);
    const before=requests.length;
    // Disconnect Chromium itself before dealing. The retries must use the
    // already visible turn, even if the next random draw would be different.
    await context.setOffline(true);
    try{
      await p.click('#advance');
      await p.waitForSelector('#pr-alert:not(:empty):visible');
      assert.match(await p.innerText('#advance'),/重试.*转牌/);
      assert.equal(await p.locator('.pr-board .pr-card:not(.pr-slot)').count(),4);
      await state(70,70,240);
    }finally{
      await context.setOffline(false);
    }
    const shown=await p.innerText('.pr-board');
    const again=projections.at(-1);
    assert.equal(again.body.runout.length,1);
    await random(.999);
    await advance();
    const turn=await decision();
    assert.equal(await p.innerText('.pr-board'),shown);
    assert.deepEqual(projections.at(-1),again);
    assert.equal(projections.length,2);
    await random();
    assert.ok(turn.view&&turn.node.board.length===4);
    assert.equal(requests.length,before);
    assert.equal(turn.row.combo,facingBet.row.combo);
    assert.deepEqual(turn.node.board.slice(0,3),facingBet.node.board);
    assert.equal(turn.result.iterations,facingBet.result.iterations);
    assert.equal(turn.result.gap,facingBet.result.gap);
    await state(70,70,240);
    assert.equal(await p.locator('.pr-out').count(),0);
    await answer(turn,0,70);
    await fit(320,390,1360);
    await shot('turn');
    const opened=context.waitForEvent('page');
    await p.click('#study-spot');
    const lab=await opened;
    await lab.waitForSelector('#range-hand .rv-grid,#problem:visible');
    if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
    assert.equal(await lab.getAttribute('#ev-current','aria-pressed'),'true');
    assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed=true]','data-suit'),turn.row.combo);
    const compare=async()=>{
      const shown=await lab.locator('#range-hand .rv-grid > span:nth-child(4n+3)').allInnerTexts();
      assert.equal(shown.length,turn.row.action_ev.length);
      const trained=await p.locator('[data-result] b').allInnerTexts();
      shown.forEach((v,i)=>close(v,+trained[i]));
    };
    await compare();
    await lab.click('#ev-root');await p.click('#pr-ev-origin');
    await compare();
    await lab.close();
    await p.bringToFront();

    // 9-handed HJ vs BTN. The folded blinds make a 29-chip starting pot.
    // Complete a royal flush on the board after a real all-in and call.
    await p.selectOption('#entry','first');await decision();
    await p.click('#pick-line');
    await p.selectOption('#line-players','9');
    await p.selectOption('#line-opener','4');
    await p.selectOption('#line-defender','6');
    await p.selectOption('#line-kind','three');
    await p.fill('#line-three','13');
    await p.fill('#line-stack','40');
    await p.fill('#board-input','As Ks Qs');
    await p.selectOption('#line-menu','custom');
    await p.fill('#plan-flop-bets','100');
    await p.click('#board-apply');
    let jam=await decision();
    const runout=['Js','Ts'];
    for(let i=1;parts(jam.row.combo).some(c=>runout.includes(c))&&i<10;i++){
      await answer(jam,0);await random(i/10);await p.click('#next');jam=await decision();
    }
    assert.equal(jam.node.pot,29);
    const shove=jam.node.actions.findIndex(a=>a.to===27);
    assert.ok(shove>0);
    const call=reply(jam,shove,/^Call /,runout);
    const excluded=[...jam.node.board,...parts(jam.row.combo),...parts(call.villain)];
    const deck=[...'23456789TJQKA'].flatMap(r=>[...'cdhs'].map(s=>r+s)).filter(c=>!excluded.includes(c));
    for(const card of runout){
      const i=deck.indexOf(card);
      assert.ok(i>=0,'draw must be unblocked');
      call.picks.push((i+.5)/deck.length);
      deck.splice(i,1);
    }
    await random(...call.picks);
    await answer(jam,shove);
    await state(0,27,56);
    await advance();
    assert.match(await p.innerText('#pr-finish'),/平分/);
    assert.equal((await p.innerText('.pr-board')).replace(/\s/g,''),'A♠K♠Q♠J♠10♠');
    assert.equal(await p.locator('.pr-back').count(),0);
    await state(42,41,83,true);
    assert.equal(await p.evaluate(()=>window.chipFlights),normalFlights,'reduced motion must suppress chip flights');
    await fit(320,390,1360);
    await shot('split');
    // Replay saved first answers with known EV changes and an EV-neutral
    // frequency error. A retry and an ungradable spot must affect neither.
    await p.evaluate(()=>{
      const slot=Object.keys(sessionStorage).find(key=>key.startsWith('pokerlab.review.v1.'));
      const spot=(i,loss)=>({
        id:'trend-'+i,source:'河牌 · 求解策略',actor:'OOP',hand:['As','Ad'],
        board:['2c','5d','8s','Jh','Kc'],pot:100,group:'free',sample:true,
        line:[{label:'过牌',frequency:.5,played:1,ev:10-loss},
          {label:'下注 50',frequency:.5,played:0,ev:10}]
      });
      const rows=[5,5,5,20,20,20].map((v,i)=>spot(i,v));
      rows.push({...spot(6,0),mix:true},{...spot(7,99),uncertain:true},{...spot(8,99),sample:false});
      sessionStorage.setItem(slot,JSON.stringify(rows));
    });
    await p.reload();
    await p.click('#review-session');
    await history.locator('[data-dv-progress]').click();
    assert.deepEqual(await history.locator('[data-dv-mean]').evaluateAll(rows=>rows.map(r=>+r.dataset.dvMean)),[.125,.5]);
    assert.match(await history.innerText(),/−15 点/);
    assert.deepEqual(await history.locator('[data-dv-set]').allTextContents(),['5 题','1 题']);
    await p.setViewportSize({width:320,height:844});
    assert.ok(await history.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    await shot('trend');
    assert.deepEqual(errors,[]);
    console.log('Practice commitment, retry, folds, raise, turn EV and odd-chip split passed');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
