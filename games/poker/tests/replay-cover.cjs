// Real engine snapshots including the pending wager and uncalled return.
// Verify both players' private transfers, actual solve nodes and blind EVs.
'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0','--workstation'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data'),url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const context=await browser.newContext({viewport:{width:1300,height:880},reducedMotion:'reduce'});
    context.setDefaultTimeout(20000);
    if(process.env.POKERLAB_WEB_OVERLAY)await context.route(/\/(lab|practice|replay)\.js$/,r=>
      r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
    const errors=[],jobs=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
    context.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')jobs.push(r.postDataJSON());
    });
    async function api(route,data,ticket){
      const headers=ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{};
      const r=await context.request.fetch(url+'/api/'+route,{headers,data,method:data?'POST':'GET'});
      assert.ok(r.ok(),route+' '+r.status()+' '+(r.ok()?'':await r.text()));
      return r.json();
    }
    async function hand(stacks,moves,fee={}){
      const host=await api('create',{name:'Button',capacity:stacks.length,bots:0,sb:10,bb:20,
        min_buy_in:60,max_buy_in:120,buy_in:stacks[0],...fee});
      const people=[host];
      for(const buy_in of stacks.slice(1))people.push(await api('join',{room:host.room,name:'Blind'+people.length,buy_in}));
      const state=i=>api('state',undefined,people[i]);
      for(const [i,a] of [[0,'start'],...moves]){
        const {seq,hand}=await state(i);
        if(a!=='start')assert.equal(hand.actor,i);
        await api('command',{seq,...(typeof a==='number'?{action:'raise_to',to:a}:{action:a})},people[i]);
      }
      const views=await Promise.all(people.map((_,i)=>state(i)));
      for(const view of views)assert.equal(view.hand.street,'finished');
      return views;
    }
    const origin=await context.newPage();
    await origin.goto(url+'/#replay');
    async function seek({me,replay},index){
      await origin.setInputFiles('#history-file',{name:'hand.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({me,replay}))});
      await origin.waitForFunction(()=>document.getElementById('seek')?.value==='0');
      await origin.locator('#seek').evaluate((e,i)=>{e.value=i;e.dispatchEvent(new Event('input'));},index);
    }
    async function enter(view,index){
      await seek(view,index);
      assert.ok(await origin.isVisible('[data-replay=study]'),await origin.innerText('#study-unavailable'));
      assert.ok(await origin.isVisible('[data-replay=drill]'),await origin.innerText('#study-note'));
      const popup=context.waitForEvent('page');
      await origin.click('[data-replay=study]');
      const p=await popup;
      await p.waitForSelector('#review-origin:visible,#problem:visible');
      assert.ok(await p.isHidden('#problem'),await p.innerText('#problem'));
      return p;
    }
    const pocket=c=>[c.slice(0,2),c.slice(2)].sort().join('');
    async function exercise(view,index,{path:prefix,raw,cap,expected,caller,blind,flop}){
      const frame=view.replay[index],hero=frame.seats[view.me].cards.join('');
      const p=await enter(view,index);
      const model=await p.evaluate(()=>fromReplay);
      if(frame.rake_bps){
        assert.equal(model.rake_bps,frame.rake_bps);
        assert.equal(model.rake_cap,frame.rake_cap);
        assert.equal(await p.inputValue('#rake-rate'),String(frame.rake_bps/100));
        assert.equal(await p.inputValue('#rake-cap'),String(frame.rake_cap));
        assert.equal(await p.locator('#backend option[value=cuda]').evaluate(option=>option.disabled),true);
      }
      assert.equal(model.stack,cap);
      assert.equal(model.pot,40);
      assert.deepEqual(model.path,prefix);
      assert.equal(model.cover.pot,frame.pot);
      assert.equal(model.cover.to,raw);
      assert.equal(model.original.to,cap);
      assert.ok(await p.isVisible('#review-blind'));
      const pot=frame.pot-(caller?raw-cap:0);
      const note=new RegExp('原(?:下注 |加注到 )'+raw+'，有效 '+cap+'.*退回 '+(raw-cap));
      const help=await p.innerText('#review-line');
      if(caller){
        assert.match(help,note);
        assert.ok(help.includes('底池按 '+pot+' 计'));
      }else assert.doesNotMatch(help,note);
      assert.ok(await p.evaluate(()=>['amount','to','pot','stack','all_in'].every(k=>{
        const s=structuredClone(fromReplay);
        s.cover[k]=k==='all_in'?!s.cover[k]:k==='stack'?s.cover.amount-1:s.cover[k]-1;
        try{replayMenu(s);return false;}catch{return true;}
      })));
      // Enter tiny manual opponent ranges without looking at the showdown.
      const blocked=[...frame.board,...frame.seats[view.me].cards];
      const deck=[...'23456789TJQKA'].flatMap(r=>[...'shdc'].map(s=>r+s)).filter(c=>!blocked.includes(c));
      await p.click('#range-entry summary');
      await p.fill('#raw-range',deck.slice(0,2).join('')+' '+deck.slice(2,4).join(''));
      await p.click('#apply');
      if(flop)await p.click('#review-flop');
      await p.fill('#iterations','3');
      if(!await p.isVisible('#backend'))await p.click('#solver-options summary');
      await p.selectOption('#backend','cpu');
      if(blind)await p.setViewportSize({width:320,height:820});
      const posted=p.waitForResponse(r=>r.url()===url+'/api/jobs'&&r.request().method()==='POST');
      await p.click(blind?'#review-blind':'#run');
      const {id}=await (await posted).json();
      await p.waitForSelector('#drill[open] [data-answer],#review-answer:visible,#problem:visible,#review-error:visible');
      for(const s of ['#problem','#review-error'])assert.ok(await p.isHidden(s),await p.innerText(s));
      const q=jobs.at(-1),job=await api('jobs/'+id);
      assert.equal(job.status,'done');
      assert.equal(q.stack,cap);
      assert.equal(q.pot,40);
      if(frame.rake_bps){
        assert.equal(q.rake_bps,frame.rake_bps);
        assert.equal(q.rake_cap,frame.rake_cap);
        const {oop_ev,ip_ev,expected_rake}=job.result;
        assert.ok(expected_rake>0&&expected_rake<=frame.rake_cap);
        assert.ok(Math.abs(oop_ev+ip_ev+expected_rake-40)<1e-6);
      }else assert.ok(!Object.hasOwn(q,'rake_bps'));
      assert.ok(!Object.hasOwn(q,'cover')&&!Object.hasOwn(q,'original'));
      const line=caller?prefix:[...prefix,cap];
      assert.deepEqual(q.exact_actions,line.map((to,i)=>({
        ...(flop?{prior:[[0,0],[0,0]]}:{}),path:line.slice(0,i),to:[to]
      })));
      const tree=job.result.nodes;
      let n=tree[0];
      if(flop)for(const card of frame.board.slice(3)){
        n=tree[n.actions.find(a=>a.label==='Check').child];
        n=tree[n.actions.find(a=>a.label==='Check').runouts.find(r=>r.card===card).child];
      }
      for(const to of prefix)n=tree[n.actions.find(a=>a.to===to).child];
      assert.equal(n.actor,view.me?'oop':'ip');
      assert.equal(n.pot,pot);
      const i=n.actions.findIndex(a=>a.label===expected);
      assert.ok(i>=0,JSON.stringify(n.actions));
      const row=n.combos.find(c=>pocket(c.combo)===pocket(hero));
      if(caller)assert.deepEqual(n.actions.map(a=>a.label).sort(),[expected,'Fold']);
      if(blind){
        assert.ok(await p.isHidden('#review-answer'));
        assert.equal(await p.locator('#pr-original,[data-result],[data-loss]').count(),0);
        assert.doesNotMatch(await p.innerText('#drill'),/原下注|原加注|退回/);
        await p.click('[data-answer="'+i+'"]');
        await p.waitForSelector('#pr-original');
        if(frame.rake_bps&&caller){
          const feedback=await p.innerText('#drill');
          assert.match(feedback,/扣除 4 筹码抽水后/);
          assert.match(feedback,/跟注保本需要 17\.24%/);
        }
        assert.match(await p.innerText('#pr-original'),note);
        assert.match(await p.innerText('#pr-original'),/本次选择相同/);
        assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),320);
        if(process.env.SHOTS){
          await mkdir(process.env.SHOTS,{recursive:true});
          await p.locator('#pr-original').scrollIntoViewIfNeeded();
          await p.screenshot({path:path.join(process.env.SHOTS,'cover-'+(caller?'call':'wager')+'-'+raw+'.png')});
        }
        await p.click('#study-spot');
        await p.waitForSelector('#review-answer:visible');
      }
      const answer=await p.innerText('#review-answer');
      assert.match(answer,note);
      const values=await p.locator('#review-values span').allTextContents();
      assert.match(values[i],/本人/);
      assert.ok(Math.abs(Number(values[i].split('EV ')[1].split(' ')[0])-row.action_ev[i]-frame.seats[view.me].bet)<.000051);
      console.log('OK',expected,'posted',raw,'pot',frame.pot,'=>',pot,'blind',!!blind);
      await p.close();
    }
    const start=[[0,'call'],[1,'check']];
    const river=[...start,[1,'check'],[0,'check'],[1,'check'],[0,'check']];
    const first=await hand([60,120],[...start,[1,'all_in'],[0,'call']]);
    const at=first[0].replay.findIndex(h=>h.street==='flop');
    assert.equal(first[0].replay[at+2].events.find(e=>e.kind==='return').amount,60);
    await exercise(first[0],at+1,{path:[40],raw:100,cap:40,expected:'Call 40',caller:true});
    await exercise(first[1],at,{path:[],raw:100,cap:40,expected:'All-in 40',blind:true});
    const second=await hand([120,60],[...river,[1,20],[0,'all_in'],[1,'call']],{rake_bps:525,rake_cap:4});
    const b=second[1].replay.findIndex(h=>h.street==='river');
    assert.equal(second[1].replay[b+2].legal.call_add,20);
    await exercise(second[1],b+2,{path:[20,40],raw:100,cap:40,expected:'Call 20',caller:true,blind:true});
    await exercise(second[0],b+1,{path:[20],raw:100,cap:40,expected:'All-in 40',flop:true});
    // A non-all-in reraise after both players invested chips.
    const third=await hand([80,120],[...river,[1,20],[0,40],[1,90],[0,'call']]);
    assert.equal(third[0].replay[b+4].events.find(e=>e.kind==='return').amount,30);
    await exercise(third[0],b+3,{path:[20,40,60],raw:90,cap:60,expected:'Call 20',caller:true});
    await exercise(third[1],b+2,{path:[20,40],raw:90,cap:60,expected:'All-in 60',blind:true});
    // Tamper independently with each component of the raw replay.
    for(const change of [
      h=>h.pot--,h=>h.seats[1].stack++,h=>h.seats[1].bet--,h=>h.seats[1].paid--,
      h=>h.events[0].amount--,h=>h.events[0].all_in=false,h=>h.rake_bps=505,h=>h.rake_cap=50
    ]){
      const bad=structuredClone(first[0]);
      change(bad.replay[at+1]);
      await seek(bad,at+1);
      assert.ok(await origin.isHidden('[data-replay=study]'));
      assert.ok(await origin.isHidden('[data-replay=drill]'));
    }
    const multi=await hand([120,120,60],[[0,'call'],[1,'call'],[2,'check'],[1,'all_in'],[2,'call'],[0,'call']]);
    await seek(multi[2],multi[2].replay.findIndex(h=>h.street==='flop'&&h.actor===2));
    assert.ok(await origin.isHidden('[data-replay=study]'));
    assert.ok(await origin.isHidden('[data-replay=drill]'));
    assert.equal(jobs.length,6);
    assert.deepEqual(errors,[]);
    console.log('PASS heads-up replay · authentic refunds, short calls, covered raises, blind EV and multiplayer guard');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
