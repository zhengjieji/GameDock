'use strict';
// Real room turns and real decision replies. A unit toggle must reuse the
// same recommendation, including its amount, without committing any chips.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const assert=require('node:assert/strict');
const path=require('node:path');

(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const errors=[];
    async function api(endpoint,body,ticket){
      const r=await fetch(url+'/api/'+endpoint,{
        method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})}
      });
      const data=await r.json();
      assert.equal(r.status,200,endpoint+' '+(data.error||r.status));
      return data;
    }
    async function deal(stacks,rules){
      const owner=await api('create',{name:'Alex',capacity:stacks.length,bots:0,sb:10,bb:20,
        min_buy_in:500,buy_in:stacks[0],max_buy_in:4500,...rules});
      const seats=[owner];
      for(const buy_in of stacks.slice(1)){
        seats.push(await api('join',{room:owner.room,name:'Seat'+seats.length,buy_in}));
      }
      let state=await api('state',null,owner);
      async function act(action,to){
        const ticket=action==='start'?owner:seats[state.hand.actor];
        state=await api('command',{seq:state.seq,action,to},ticket);
      }
      await act('start');
      return {owner,act,seats};
    }
    async function pageFor(ticket){
      const p=await browser.newPage({viewport:{width:1360,height:850},reducedMotion:'reduce'});
      p.setDefaultTimeout(8000);
      p.on('pageerror',e=>errors.push(e.message));
      if(process.env.POKERLAB_WEB_OVERLAY){
        await p.route(/\/(?:(?:styles|table)\.css|(?:hint|app|table|transport)\.js)$/,r=>
          r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
      }
      await p.addInitScript(({room,token})=>{
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
      },ticket);
      await p.goto(url);
      await p.waitForSelector('[data-ui=hint]:enabled');
      return p;
    }
    async function advise(p){
      await p.click('[data-ui=hint]');
      await p.selectOption('#hint-ms','1000');
      const reply=p.waitForResponse(url+'/api/decisions');
      await p.click('#suggest-form button');
      const response=await reply;
      assert.equal(response.status(),200);
      const advice=await response.json();
      await p.waitForSelector('#apply-hint');
      const labels=await p.locator('.hint-line span:first-child').allTextContents();
      assert.equal(labels.length,advice.actions.length);
      assert.match(await p.innerText('#hint-result'),/选择概率/);
      assert.equal(await p.innerText('#apply-hint'),'采用建议 · '+labels[advice.selected]);
      assert.equal(await p.locator('.hint-line.accent span:first-child').textContent(),labels[advice.selected]);
      return {labels,advice,price:await p.innerText('#hint-price')};
    }
    async function mobile(p,name){
      await p.setViewportSize({width:320,height:690});
      await p.locator('#apply-hint').scrollIntoViewIfNeeded();
      const overflow=await p.locator('#dialog').evaluate(d=>d.scrollWidth>d.clientWidth+1||
        [...d.querySelectorAll('.hint-line,#apply-hint')].some(e=>e.scrollWidth>e.clientWidth+1));
      assert.equal(overflow,false,'hint overflows the small screen');
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,name+'.png')});
      }
    }
    async function inBB(p,last){
      await p.keyboard.press('Escape');
      await p.click('[data-ui=bb]');
      const current=await advise(p);
      assert.deepEqual(current.advice,last.advice);
      assert.match(await p.innerText('#hint-result'),/EV（BB）/);
      const values=await p.locator('.hint-line span:last-child').allTextContents();
      assert.equal(values.length,current.labels.length);
      for(const [i,{ev}] of current.advice.actions.entries()){
        if(ev==null){assert.equal(values[i],'—');continue;}
        const text=values[i].replaceAll(',','').replace('−','-');
        if(text.includes('<')){
          assert.ok(Math.abs(ev/20)<.01);
          assert.equal(text,(ev<0?'-':'')+'<0.01');
        }else assert.ok(Math.abs(Number(text)-ev/20)<=.005001,'EV must use BB too');
      }
      return current;
    }
    async function apply(p,advice,ticket){
      const {seq,hand}=await api('state',null,ticket);
      assert.equal(seq,advice.seq);
      const actor=hand.seats[hand.actor];
      const jam=advice.action==='all_in'||advice.action==='call'&&hand.legal.call_add===actor.stack||
        advice.action==='raise_to'&&advice.to===actor.bet+actor.stack;
      const done=p.waitForResponse(url+'/api/decisions/apply');
      await p.click('#apply-hint');
      if(jam){
        assert.ok(await p.isVisible('#all-in-preview'));
        await p.click('#cancel-all-in');
        assert.ok(await p.isEnabled('#apply-hint'));
        assert.equal((await api('state',null,ticket)).seq,seq);
        await p.click('#apply-hint');
        await p.click('#confirm-all-in');
      }
      const applied=await done;
      assert.equal(applied.status(),200);
      assert.deepEqual(applied.request().postDataJSON(),{seq:advice.seq,decision_id:advice.decision_id});
      assert.equal((await applied.json()).seq,advice.seq+1);
      await p.waitForSelector('#dialog',{state:'hidden'});
      await p.close();
    }

    // 1,300 of the SB's bet cannot be won. The folded BB left 23 in.
    {
      const {owner,act}=await deal([500,1800,1000],{ante:3,rake_bps:500,rake_cap:10});
      await act('call');
      await act('all_in');
      await act('fold');
      const p=await pageFor(owner);
      assert.equal(await p.innerText('.call-pool b'),'1,023');
      const chips=await advise(p);
      assert.deepEqual(chips.labels.slice().sort(),['弃牌','全压跟注 477'].sort());
      assert.match(chips.price,/总底池 1,846 筹码.*全压跟注 477.*跟注后可争底池 1,023.*抽水前/s);
      assert.match(chips.price,/跟注后净可争 1,013 · 回本需分得 47\.09%/);
      assert.match(await p.innerText('#hint-result'),/EV（筹码）/);
      const bb=await inBB(p,chips);
      assert.ok(bb.labels.includes('全压跟注 23.85 BB'));
      assert.match(bb.price,/总底池 92.3 BB.*全压跟注 23.85 BB.*跟注后可争底池 51.15 BB.*抽水前/s);
      assert.match(bb.price,/跟注后净可争 50\.65 BB · 回本需分得 47\.09%/);
      await mobile(p,'hint-capped');
      await apply(p,bb.advice,owner);
    }
    // After already putting in 90, matching 240 costs 150. A fresh wager
    // to 2,000 only costs 1,910 irrespective of the decision engine's pick.
    {
      const {owner,act}=await deal(Array(9).fill(2000));
      await act('raise_to',90);
      for(let i=4;i<9;i++)await act('call');
      await act('call');
      await act('raise_to',240);
      for(let i=2;i<9;i++)await act('call');
      const p=await pageFor(owner);
      assert.equal(await p.innerText('[data-cmd=call] b'),'150');
      const chips=await advise(p);
      assert.match(chips.price,/总底池 2,010 筹码.*跟注 150/s);
      assert.doesNotMatch(chips.price,/可争底池/);
      assert.ok(chips.labels.includes('跟注 150'));
      assert.ok(chips.labels.includes('全压至 2,000，再投入 1,910'));
      const raises=chips.advice.actions.flatMap((a,i)=>a.action==='raise_to'?[i]:[]);
      assert.ok(raises.length);
      for(const i of raises){
        const total=chips.advice.actions[i].to;
        assert.equal(chips.labels[i],'加注到 '+total.toLocaleString('en-US')+'，再投入 '+(total-90).toLocaleString('en-US'));
      }
      const bb=await inBB(p,chips);
      assert.ok(bb.labels.includes('跟注 7.5 BB'));
      assert.ok(bb.labels.includes('全压至 100 BB，再投入 95.5 BB'));
      await mobile(p,'hint-reraise');
      await apply(p,bb.advice,owner);
    }
    // The final two chips can contest a 1,000-chip pot. Exercise the
    // suggestion's own endpoint, cancelling once before using the same ID.
    {
      const {owner,act}=await deal([500,1800]);
      await act('raise_to',498);
      await act('all_in');
      const p=await pageFor(owner);
      const {advice}=await advise(p);
      assert.equal(advice.action,'call');
      assert.equal((await api('state',null,owner)).hand.legal.call_add,2);
      await apply(p,advice,owner);
    }
    // A checked option in the big blind still raises an existing wager.
    {
      const {seats,act}=await deal([2000,2000]);
      await act('call');
      const p=await pageFor(seats[1]);
      assert.equal(await p.innerText('[data-cmd=check]'),'过牌');
      const chips=await advise(p);
      assert.ok(chips.labels.includes('过牌'));
      assert.ok(chips.labels.some(s=>s.startsWith('加注到 ')));
      assert.ok(chips.labels.every(s=>!s.includes('下注')&&!s.includes('跟注')));
      await apply(p,chips.advice,seats[1]);
    }
    assert.deepEqual(errors,[]);
    console.log('HINT PRICE OK · short caller, dead chips, rake, 9-seat raise, blind option, chips/BB and real apply');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
