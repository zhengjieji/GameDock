'use strict';
const {spawn}=require('node:child_process'),assert=require('node:assert/strict'),{once}=require('node:events');
const {chromium}=require('playwright');
const path=require('node:path');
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
const shots=process.env.SHOTS;
async function run(){
  const pack=process.env.POKERLAB_STREET_PACK;
  const {base,srv}=await launch(process.env.POKERLAB_BIN,pack?['--street-pack',pack]:[],cleanEnv());
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
    const page=await browser.newPage({viewport:{width:1340,height:960}});
    const errors=[];
    page.on('pageerror',e=>{console.error(e);errors.push(e.message);});
    page.setDefaultTimeout(10000);
    const shot=async file=>{if(shots)await page.screenshot({path:path.join(shots,file+'.png')});};
    const click=v=>page.locator(v).click();
    const text=v=>page.locator(v).innerText();
    const number=v=>Number(v.replaceAll(',','').replace('%',''));
    const near=(actual,expected,eps=.00006)=>assert.ok(Math.abs(actual-expected)<eps,actual+' vs '+expected);
    const amount=async i=>number(await text(`.sr-act[data-index="${i}"] b`));
    const closed=()=>page.waitForSelector('#street-report',{state:'hidden'});
    const options=n=>click('#street-options [data-street="'+n+'"]');
    async function load(fn,path,runout){
      const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/sweep')),fn()]);
      assert.equal(response.status(),200);
      const doc=await response.json();
      assert.deepEqual(doc.result.path,path);
      assert.deepEqual(doc.result.export_runout,runout);
      await page.waitForSelector('#sr-grid button:visible,#sr-status.bad:visible');
      assert.ok(await page.isHidden('#sr-status'),await text('#sr-status'));
      return doc.result.nodes;
    }
    const geometry=async width=>{
      await page.setViewportSize({width,height:width<600?844:940});
      const result=await page.locator('#street-report').evaluate(d=>({
        overflow:d.scrollWidth-d.clientWidth,
        outside:[...d.querySelectorAll('button:enabled,select')].filter(b=>b.clientWidth&&
          (b.getBoundingClientRect().right>innerWidth||b.getBoundingClientRect().left<0)).map(b=>b.textContent)
      }));
      assert.deepEqual(result,{overflow:0,outside:[]},String(width));
    };
    await page.goto(base+'/lab#turns');
    if(!pack){
      await page.waitForFunction(()=>document.getElementById('turns-example').textContent.includes('未挂载'));
      const rows=await load(()=>click('#turns-example'),[0,0],[]);
      assert.equal(rows.length,49);
      await load(()=>click('[data-next="0"]'),[0,0,0],[]);
      await click('#sr-open');
      await closed();
      await page.click('#ev-root');
      const turn=await page.evaluate(()=>nodes.get(route.at(-1).id).board.slice(3));
      await load(()=>options(5),[0,0,0,0],turn);
      assert.equal(await page.locator('#sr-grid button:enabled').count(),48);
      await geometry(320);
      await click('#sr-open');
      await closed();
      await load(()=>options(5),[0,0,0,0],turn);
      assert.deepEqual(errors,[]);
      console.log('PASS live job rerouting from flop to turn and river');
      return;
    }
    await page.waitForSelector('#sr-detail:visible,#sr-status.bad:visible');
    assert.ok(await page.isHidden('#sr-status'),await text('#sr-status'));
    assert.equal(await page.inputValue('#sr-holding'),'KsKh');
    assert.match(await text('#sr-route'),/下注 60\s+29\.26%/);
    near(await amount(0),237.69);
    near(await amount(1),385.5931);
    await shot('street-kk-0501');
    await click('#sr-tabs [data-mode=gap]');
    await click('[data-draw="7c"]');
    near(await amount(0),114.255);
    near(await amount(1),74.7264);
    await shot('street-reversal-0501');
    await geometry(390);
    await click('[data-draw="5c"]');
    await shot('street-kk-390-0501');
    await click('#sr-train');
    await page.waitForSelector('[data-answer="0"]');
    assert.match((await text('#question')).replace(/\s+/g,''),/K♠K♥/);
    assert.match(await text('#feedback'),/明牌复习/);
    await click('[data-answer="0"]');
    near(number(await text('[data-loss]')),147.9031);
    await shot('street-answer-390-0501');
    await load(()=>click('#compare-draw'),[0,1,1,0],[]);
    await geometry(1340);
    await page.selectOption('#sr-holding','AsKs');
    assert.match(await text('#sr-route'),/下注 60\s+0\.15%/);
    assert.match(await text('#sr-detail'),/不足 1%/);
    await click('[data-draw="2s"]');
    assert.equal(await page.inputValue('#sr-holding'),'AsKs');
    assert.equal(await page.locator('#sr-grid button:enabled').count(),47);
    for(const card of ['As','Ks','Ts','9h','8d'])assert.ok(await page.isDisabled(`[data-draw="${card}"]`));
    near(await amount(0),131.0845);
    near(await amount(1),165.0777);
    assert.match(await text('#sr-detail'),/2\.6528%/);
    assert.equal(await text('#sr-avg'),'82.6%');
    assert.equal((await page.evaluate(()=>JSON.parse(localStorage.getItem('pokerlab.practice.views.v1.local')))).length,94);
    await shot('street-report-0500');
    await click('#sr-tabs [data-mode=gap]');
    near(number(await text('#sr-avg')),14.627,.0006);
    await click('[data-edge="6d"]');
    assert.match(await text('#sr-detail'),/-3\.973/);
    const diff=await amount(1)-await amount(0);
    near(diff,-3.973,.0006);
    await shot('street-ev-0500');
    await page.selectOption('#sr-action','0');
    assert.equal(await page.inputValue('#sr-base'),'1');
    near(number(await text('#sr-avg')),-14.627,.0006);
    await page.selectOption('#sr-order','high');
    assert.equal(await page.locator('[data-draw]').first().getAttribute('data-draw'),'6d');
    await page.selectOption('#sr-order','suit');
    await page.selectOption('#sr-action','1');
    for(const width of [320,360,680,768,1024,390])await geometry(width);
    await click('[data-draw="2s"]');
    await shot('street-390-0500');
    await click('#sr-train');
    await page.waitForSelector('[data-answer="0"]');
    assert.match(await text('#feedback'),/明牌复习/);
    assert.equal(await page.locator('[data-result]').count(),0);
    assert.match((await text('#question')).replace(/\s+/g,''),/A♠K♠/);
    await click('[data-answer="0"]');
    near(number(await text('[data-loss]')),33.9931);
    near(number(await text('[data-result="1"] b')),165.0777);
    await shot('street-loss-390-0500');
    const line=[0,1,1,0];
    const rows=await load(()=>click('#compare-draw'),line,[]);
    assert.equal(await page.inputValue('#sr-holding'),'AsKs');
    await geometry(1280);
    await page.selectOption('#sr-holding','');
    assert.equal((await page.locator('[data-prior]').allTextContents()).join(''),'');
    assert.equal(await page.locator('#sr-grid button:enabled').count(),49);
    const twos=rows.find(n=>n.board[3]==='2s');
    const mean=(n,key)=>n.combos.reduce((sum,c)=>sum+c.reach*key(c),0);
    near(await amount(1),60+mean(twos,c=>c.action_ev[1]));
    await click('#sr-tabs [data-mode=ev]');
    const avg=rows.reduce((sum,n)=>sum+n.weight*mean(n,c=>c.ev),0);
    near(number(await text('#sr-avg')),avg+60,.0051);
    const response=await load(()=>click('[data-next="1"]'),[...line,1],[]);
    near(await amount(0),0);
    const reply=response.find(n=>n.board[3]==='2s');
    near(await amount(1),60+mean(reply,c=>c.action_ev[1]));
    await load(()=>click('[data-prev="4"]'),line,[]);
    await click('#sr-open');
    await closed();
    await click('#ev-root');
    await load(()=>options(4),line,[]);
    await page.selectOption('#sr-holding','AsKs');
    near(await amount(0),71.0845);
    near(await amount(1),105.0777);
    await click('#sr-close');
    await click('#ev-current');
    await load(()=>options(5),[...line,0],['2s']);
    await page.selectOption('#sr-holding','');
    assert.equal(await page.locator('#sr-grid button:enabled').count(),48);
    await click('[data-draw="Ac"]');
    await click('#sr-train');
    await page.waitForSelector('[data-answer="0"]');
    assert.equal(await page.locator('.pr-open-study').count(),0);
    assert.equal(await page.locator('[data-result]').count(),0);
    await click('[data-answer="0"]');
    assert.ok(await page.isVisible('[data-result="0"]'));
    await click('#close');
    assert.deepEqual(await page.evaluate(()=>nodes.get(route.at(-1).id).board),['Ts','9h','8d','2s','Ac']);
    assert.deepEqual(errors,[]);
    console.log('PASS real pack turn and river, EV bases, posterior weights, drilled cards and unseen hand');
    // Fault injection runs separately from the successful server round trips.
    await page.route('**/sweep',async route=>{
      const response=await route.fetch();
      const data=await response.json();
      data.result.path=[1,1];
      await route.fulfill({response,json:data});
    },{times:1});
    await options(5);
    await page.waitForSelector('#sr-status.bad');
    assert.ok(await page.isHidden('#sr-body'));
    await load(()=>click('#sr-status button'),[...line,0],['2s']);
    await page.route('**/view',async route=>{
      const response=await route.fetch();
      const data=await response.json();
      for(const n of data.result.nodes)if(n.board.length===5)n.combos[0].action_ev[0]=1000000;
      await route.fulfill({response,json:data});
    },{times:1});
    await page.selectOption('#sr-holding','');
    await click('[data-draw="Kd"]');
    await click('#sr-open');
    await page.waitForSelector('#sr-status.bad');
    assert.match(await text('#sr-status'),/不一致/);
    assert.deepEqual(await page.evaluate(()=>nodes.get(route.at(-1).id).board),['Ts','9h','8d','2s','Ac']);
    console.log('PASS incorrect report path and altered view rejected');
    assert.deepEqual(errors,[]);
  }finally{srv.kill();await browser?.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
