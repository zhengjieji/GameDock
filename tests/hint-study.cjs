'use strict';
// Private test rooms and real solver jobs. Never send an opponent's hole
// cards to the solver. Each seat supplies its own independent range example.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomBytes,createHash}=require('node:crypto');
const {mkdir,writeFile,unlink}=require('node:fs/promises');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const studyKey='pokerlab.tableStudies.v1';
const errors=[];
const mode='[name=source][value=study]';
const search='[name=source][value=sample]';
const submit='#suggest-form button[type=submit]';

async function exercise(browser,auth){
  const env={...process.env};
  for(const key of ['POKERLAB_CACHE','POKERLAB_STATE','POKERLAB_STATE_KEY_FILE','POKERLAB_ACCOUNTS'])delete env[key];
  const users=['hero','guest'].map(username=>({username,key:randomBytes(32).toString('hex')}));
  if(auth){
    env.POKERLAB_ACCOUNTS=path.join(require('node:os').tmpdir(),'rr-hint-'+randomBytes(12).toString('hex')+'.json');
    await writeFile(env.POKERLAB_ACCOUNTS,JSON.stringify(users.map(({username,key})=>({
      username,role:'member',key_hash:createHash('sha256').update(key).digest('hex')
    }))),{flag:'wx',mode:0o600});
  }
  const server=spawn(bin,['--bind','127.0.0.1:0'],{env,windowsHide:true});
  const pages=[];
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    async function api(endpoint,body,user){
      const response=await fetch(url+'/api/'+endpoint,{method:body?'POST':'GET',headers:{
        'Content-Type':'application/json',...(user?.seat?{'X-Room':user.seat.room,'X-Token':user.seat.token}:{}),
        ...(user?.session?{'X-Session':user.session}:{})
      },body:body?JSON.stringify(body):undefined});
      assert.ok(response.ok,endpoint+' '+response.status);
      return response.json();
    }
    if(auth)for(const user of users)user.session=(await api('auth/session',user)).session;
    const [owner,guest]=users;
    owner.seat=await api('create',{capacity:2,bots:0,name:'First',sb:5,bb:10,
      min_buy_in:200,buy_in:500,max_buy_in:1000},owner);
    guest.seat=await api('join',{room:owner.seat.room,name:'Second',buy_in:500},guest);
    const state=user=>api('state',null,user);
    let game=await state(owner);
    const command=async(user,action)=>{game=await api('command',{action,seq:game.seq},user);};
    const actor=()=>users[game.hand.seats[game.hand.actor].roster_index];
    await command(owner,'start');
    while(game.hand.street!=='river'){
      const user=actor();
      await command(user,(await state(user)).hand.legal.check?'check':'call');
    }
    const oop=actor(),ip=users.find(u=>u!==oop);
    const board=game.hand.board,pot=game.hand.pot;
    assert.equal(pot,20);
    async function prepare(user){
      const p=await browser.newPage({viewport:{width:1260,height:850},reducedMotion:'reduce'});
      p.setDefaultTimeout(10000);
      p.on('pageerror',error=>errors.push(error.message));
      pages.push(p);
      if(process.env.POKERLAB_WEB_OVERLAY){
        await p.route(/\/(?:(?:styles|table)\.css|(?:session|app|table|lab|hint)\.js)$/,r=>
          r.fulfill({path:path.resolve(__dirname,'../apps/web',new URL(r.request().url()).pathname.slice(1))}));
      }
      await p.goto(url);
      await p.evaluate(({room,token,username,session,studyKey})=>{
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
        if(session){
          sessionStorage.setItem('pokerlab.auth.v1',JSON.stringify({username,session}));
          // Simulate a former anonymous session on a newly protected server.
          sessionStorage.setItem(studyKey,JSON.stringify(['a'.repeat(32)]));
        }
      },{room:user.seat.room,token:user.seat.token,username:user.username,session:user.session,studyKey});
      await p.goto(url+'/lab');
      await p.evaluate(()=>window.riverAccount.ready);
      assert.equal(await p.evaluate(k=>sessionStorage.getItem(k),studyKey),null);
      return p;
    }
    const solve=(p,q)=>p.evaluate(async request=>{
      const {doc,id}=await calculate(request,'');
      return {job:id,nodes:doc.result.nodes};
    },q);
    const example=async user=>{
      const seat=(await state(user)).hand.seats.find(s=>s.roster_index===users.indexOf(user));
      const hero=seat.cards.join('');
      const deck=[...'23456789TJQKA'].flatMap(r=>[...'cdhs'].map(s=>r+s));
      const other=deck.filter(c=>!board.includes(c)&&!seat.cards.includes(c)).slice(0,2).join('');
      return {board,pot,stack:seat.stack,min_bet:10,bets:[50],raises:[50],max_raises:1,
        oop:[user===oop?hero:other],ip:[user===ip?hero:other],iterations:40,algorithm:'dcfr'};
    };
    const out=await prepare(oop);
    const model=await example(oop);
    const {nodes}=await solve(out,model);
    const bet=nodes[0].actions.findIndex(a=>a.label==='Bet 10');
    assert.ok(bet>0);
    const facing=nodes[nodes[0].actions[bet].child];
    const raise=facing.actions.findIndex(a=>a.label.startsWith('Raise to'));
    assert.ok(raise>0);
    const reply=nodes[facing.actions[raise].child],total=facing.actions[raise].to;
    const lock=(node,index,q)=>({node:node.id,combo:q[node.actor][0],strategy:node.actions.map((_,j)=>Number(index===j))});
    const allLocks=q=>[lock(nodes[0],bet,q),lock(facing,raise,q),lock(reply,1,q)];
    const b=await solve(out,{...model,locks:allLocks(model)});
    // Make the alternative independent of the deal. After a check IP bets,
    // then OOP either folds or raises and wins the bet. IP always folds to
    // a direct bet. EV(check)=30*raiseShare, EV(bet)=20 for any hole cards.
    const checked=nodes[nodes[0].actions[0].child];
    const faced=nodes[checked.actions[bet].child],reraised=nodes[faced.actions[raise].child];
    const choice=(iterations,raiseShare)=>solve(out,{...model,iterations,locks:[
      lock(nodes[0],0,model),lock(checked,bet,model),
      {...lock(faced,0,model),strategy:[1-raiseShare,0,raiseShare]},
      lock(reraised,0,model),lock(facing,0,model)
    ]});
    const x=await choice(35,0),near=await choice(36,.665),tie=await choice(37,2/3);
    const wrong=await solve(out,{...model,pot:pot+1});
    const ids=await out.evaluate(k=>JSON.parse(sessionStorage.getItem(k)),studyKey);
    if(auth)assert.equal(ids,null);
    else{
      assert.equal(ids.length,6);
      assert.ok(ids.every(id=>/^[a-f0-9]{32}$/.test(id)));
      // A child lab tab must neither inherit the seat nor the list of jobs.
      const popup=out.waitForEvent('popup');
      await out.evaluate(()=>window.riverAccount.openLab('review-'+'f'.repeat(32)));
      const child=await popup;
      await child.waitForURL(url+'/lab*',{waitUntil:'domcontentloaded'});
      assert.ok(await child.evaluate(k=>!sessionStorage.getItem(k)&&!sessionStorage.getItem('pokerlab.seat.v1')&&!window.opener,studyKey));
      await child.close();
    }
    const pos=await prepare(ip);
    const ipModel=await example(ip);
    const r=await solve(pos,{...ipModel,locks:allLocks(ipModel)});
    async function open(p,user){
      await p.click('[data-ui=hint]:enabled');
      assert.ok(await p.isChecked(search));
      assert.ok(!await p.isVisible('#hint-studies'));
      await p.selectOption('#hint-range','conditioned_v2');
      const ready=p.waitForResponse(url+'/api/decisions/studies');
      await p.check(mode);
      const response=await ready;
      assert.equal(response.status(),200);
      const list=await response.json(),body=response.request().postDataJSON();
      assert.equal(body.seq,(await state(user)).seq);
      assert.equal(list.seq,body.seq);
      if(auth)assert.equal(body.jobs,undefined);
      else assert.deepEqual(body.jobs,await p.evaluate(k=>JSON.parse(sessionStorage.getItem(k)),studyKey));
      for(const s of list.studies){
        assert.deepEqual(s.board,board);
        assert.doesNotMatch(JSON.stringify(s),/"(?:cards|combo|action_ev|ev|own_path|locked|local_mean_gap_pct|continuation_shift|token|session|username)"/);
      }
      await p.waitForSelector('#hint-study:visible');
      assert.equal(await p.inputValue('#hint-study'),'');
      assert.ok(await p.isDisabled(submit));
      return list.studies;
    }
    async function read(p,user,jobs,study,manual=false){
      const idx=jobs.findIndex(s=>s.job===study.job);
      assert.ok(idx>=0);
      await p.selectOption('#hint-study',manual?'manual':String(idx));
      assert.equal(await p.locator('#apply-hint').count(),0);
      if(manual)await p.fill('#hint-job',study.job);
      const answer=p.waitForResponse(url+'/api/decisions');
      await p.click(submit);
      const response=await answer;
      const body=response.request().postDataJSON();
      assert.equal(body.job,study.job);
      assert.equal(body.range_model,undefined);
      assert.equal(response.status(),200);
      const data=await response.json();
      assert.equal(data.study.node,jobs[idx].node);
      assert.equal(data.study.job,body.job);
      assert.equal(data.study.locked,true);
      assert.equal(data.seq,(await state(user)).seq,'reading a strategy cannot place a bet');
      await p.waitForSelector('#apply-hint');
      assert.match(await p.innerText('#hint-result'),/已锁定.*仅供比较/);
      assert.match(await p.innerText('#hint-draw'),/按锁定频率抽到/);
      assert.match(await p.innerText('#hint-best'),/模型 EV/);
      assert.equal(await p.locator('.hint-line span:first-child').count(),data.actions.length);
      const row=study.nodes[data.study.node].combos[0];
      const values=()=>p.locator('.hint-line span:last-child').allTextContents();
      const verify=async adjustment=>{
        const shown=await values();
        data.actions.forEach((a,i)=>{
          assert.ok(Math.abs(a.root_ev-row.action_ev[i])<1e-6);
          assert.ok(Math.abs(a.ev-row.action_ev[i]-data.study.invested)<1e-6);
          assert.ok(Math.abs(Number(shown[i].replaceAll(',',''))-row.action_ev[i]-adjustment)<.01);
        });
      };
      await verify(data.study.invested);
      if(data.study.invested){
        await p.click('#hint-origin');await verify(0);
        await p.click('#hint-origin');await verify(data.study.invested);
      }
      return data;
    }
    async function apply(p,data){
      const reply=p.waitForResponse(url+'/api/decisions/apply');
      await p.click('#apply-hint');
      const response=await reply;
      assert.deepEqual(response.request().postDataJSON(),{seq:data.seq,decision_id:data.decision_id});
      game=await response.json();
      assert.equal(game.seq,data.seq+1);
      await p.waitForSelector('#dialog',{state:'hidden'});
      await p.waitForFunction(()=>!document.querySelector('#hint-job,#hint-study,#apply-hint,#hint-studies .card'));
    }
    async function screenshot(p,name,width){
      await p.setViewportSize({width,height:width<500?720:920});
      await p.locator('#apply-hint').scrollIntoViewIfNeeded();
      const fit=await p.locator('#dialog').evaluate(d=>[d,...d.querySelectorAll('.hint-line,#apply-hint,#hint-studies,#suggest-form')].every(el=>el.scrollWidth<=el.clientWidth+1));
      assert.ok(fit,'narrow layout '+width);
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,'study-'+name+'.png'),animations:'disabled'});
      }
    }

    await out.goto(url);
    const first=await open(out,oop);
    assert.equal(first.length,5);
    assert.ok(first.every(s=>s.actor==='oop'&&s.job!==wrong.job&&s.job!==r.job));
    if(auth){
      await out.selectOption('#hint-study','manual');
      await out.fill('#hint-job',r.job);
      const denied=out.waitForResponse(url+'/api/decisions');
      await out.click(submit);
      assert.equal((await denied).status(),404);
      await out.waitForFunction(()=>document.getElementById('hint-result').textContent.includes('无法使用'));
      assert.equal(await out.locator('.hint-line,#apply-hint').count(),0);
      assert.equal((await state(oop)).seq,game.seq);
    }
    const check=await read(out,oop,first,x);
    assert.equal(check.action,'check');
    assert.equal(await out.innerText('#hint-best'),'模型 EV 最高 · 下注 10');
    assert.match(await out.innerText('#hint-draw'),/过牌.*比最高项低 20 筹码/);
    assert.equal(await out.locator('#hint-near').count(),0);
    if(!auth)await screenshot(out,'locked',1260);
    const nearly=await read(out,oop,first,near);
    assert.ok(Math.abs(nearly.actions[0].ev-19.95)<1e-8);
    assert.match(await out.innerText('#hint-near'),/过牌.*0\.5%/);
    assert.doesNotMatch(await out.innerText('#hint-draw'),/比最高项低/);
    if(!auth)await screenshot(out,'close',1260);
    await read(out,oop,first,tie);
    assert.equal(await out.innerText('#hint-best'),'模型 EV 并列最高 · 过牌 / 下注 10');
    assert.equal(await out.locator('#hint-near').count(),0);
    assert.doesNotMatch(await out.innerText('#hint-draw'),/比最高项低/);
    await out.check(search);
    assert.equal(await out.locator('#apply-hint').count(),0);
    assert.equal(await out.inputValue('#hint-range'),'conditioned_v2');
    // Deliver an actual reply late, after the user has switched away. No
    // task number or move may reappear in the simulation tab.
    let resume,arrived;
    const release=new Promise(resolve=>resume=resolve);
    const pending=new Promise(resolve=>arrived=resolve);
    await out.route(url+'/api/decisions/studies',async route=>{
      const response=await route.fetch();
      arrived();
      await release;
      await route.fulfill({response});
    },{times:1});
    const delivered=out.waitForResponse(url+'/api/decisions/studies');
    await out.check(mode);
    await pending;
    await out.check(search);
    resume();
    await (await delivered).finished();
    assert.equal(await out.locator('#hint-study option,#hint-result .hint-line').count(),0);
    await out.check(mode);
    await out.waitForSelector('#hint-study:visible');
    assert.equal(await out.inputValue('#hint-study'),'');
    const wager=await read(out,oop,first,b);
    assert.equal(wager.action,'raise_to');
    assert.equal(wager.to,10);
    if(!auth)await screenshot(out,'oop',1260);
    await apply(out,wager);
    assert.equal(game.hand.pot,30);
    const stale=await fetch(url+'/api/decisions/studies',{method:'POST',headers:{
      'Content-Type':'application/json','X-Room':oop.seat.room,'X-Token':oop.seat.token,
      ...(auth?{'X-Session':oop.session}:{})
    },body:JSON.stringify({seq:wager.seq,...(auth?{}:{jobs:[b.job]})})});
    assert.equal(stale.status,409);
    assert.ok(!(await stale.text()).includes(b.job));
    await pos.goto(url);
    const second=await open(pos,ip);
    assert.equal(second.length,1);
    assert.equal(second[0].actor,'ip');
    const raised=await read(pos,ip,second,r,true);
    assert.equal(raised.action,'raise_to');
    assert.equal(raised.to,total);
    assert.match(await pos.innerText('#hint-result'),/跟注 10/);
    assert.ok((await pos.innerText('#apply-hint')).includes('加注到 '+total));
    if(!auth){
      // Return to the list so a pasted private task number isn't in a screenshot.
      await read(pos,ip,second,r);
      await screenshot(pos,'ip-mobile',320);
    }
    await apply(pos,raised);
    assert.equal(game.hand.pot,30+total);
    const last=await open(out,oop);
    assert.ok(last.some(s=>s.job===b.job)&&last.every(s=>s.job!==x.job));
    const call=await read(out,oop,last,b);
    assert.equal(call.study.invested,10);
    assert.equal(call.action,'call');
    assert.equal(call.to,0);
    assert.ok((await out.innerText('#apply-hint')).includes('跟注 '+(total-10)));
    if(!auth)await screenshot(out,'call-mobile',375);
    await apply(out,call);
    assert.equal(game.hand.street,'finished');
    assert.equal(await out.locator('#apply-hint,.hint-line,#hint-study').count(),0);
    if(auth){
      await out.click('#accountBar button');
      await out.waitForSelector('#accountLogin');
      assert.ok(await out.evaluate(k=>!sessionStorage.getItem(k)&&!sessionStorage.getItem('pokerlab.seat.v1'),studyKey));
    }
    assert.deepEqual(errors,[]);
    console.log('HINT STUDY OK · '+(auth?'authenticated ownership':'anonymous tab')+' · OOP bet 10, IP raise '+total+', OOP call '+(total-10));
  }finally{
    for(const p of pages)await p.close();
    server.kill();
    if(auth)await unlink(env.POKERLAB_ACCOUNTS);
  }
}

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
    args:['--disable-background-networking']});
  try{
    await exercise(browser,false);
    await exercise(browser,true);
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
