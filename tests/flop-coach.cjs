'use strict';
// Run from the project root with Playwright. Both /lab and /practice use
// the embedded app and actual HTTP responses from one fresh loopback server.
// Optional environment: POKERLAB_BIN, CHROME_BIN, SHOTS.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {parseArgs}=require('node:util');
const {chromium}=require('playwright');
const {values}=parseArgs({options:{'lab-only':{type:'boolean'}}});
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const shots=process.env.SHOTS;
const near=(x,y,eps=1e-8)=>assert.ok(Number.isFinite(x)&&Math.abs(x-y)<eps,x+' vs '+y);
const amount=async el=>Number((await el.innerText()).replaceAll(',',''));
const match=(values,expected)=>{assert.equal(values.length,expected.length);values.forEach((v,i)=>near(v,expected[i]));};
const clickAnswer=(p,i)=>p.click('#feedback [data-answer="'+i+'"]');
const solve=(p,request)=>p.evaluate(async q=>(await calculate(q,'')).doc,request);
const lock=(node,combo,strategy)=>({node:node.source_id,combo,strategy});
const base={board:['Ac','Ah','Kc'],pot:100,stack:100,oop:['AsAd'],ip:['KsKh'],bets:[100],
  iterations:1,export_runout:[]};

async function shot(p,name){
  const bad=await p.locator('html,dialog[open],details.pr-response[open],.pr-river-table,.pr-results').evaluateAll(
    els=>els.filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+1).map(el=>el.id||el.className||el.tagName));
  assert.deepEqual(bad,[],name+' overflow');
  if(shots)await p.screenshot({path:path.join(shots,'flop-coach-'+name+'.png'),animations:'disabled'});
}
async function blind(p,id,hand,mode='action'){
  await p.waitForSelector(mode==='action'?'#feedback [data-answer]':'#feedback [data-frequency]');
  const table=p.locator('.pr-table');
  assert.equal(await table.getAttribute('data-node'),String(id));
  assert.equal(await table.getAttribute('data-hand'),hand);
  assert.equal(await p.locator('#feedback [data-result],#feedback [data-mix-result],#feedback [data-loss],'+
    '#feedback details.pr-response,#feedback [data-br-margin],#feedback .pr-reason,#feedback .pr-open-study').count(),0);
  assert.doesNotMatch(await p.innerText('#feedback'),/最高 EV|最佳回应|按原策略|判分线|后续最佳|策略频率 [0-9]/);
}
async function upload(p,doc){
  await p.click('#file-menu summary');
  await p.click('#import-drill');
  await p.setInputFiles('#drill-file',{name:'flop.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
  await p.waitForSelector('#drill-settings:visible,#drill-file-error:visible');
}
async function start(p,doc,ids=[]){
  await upload(p,doc);
  assert.ok(await p.isHidden('#drill-file-error'),await p.innerText('#drill-file-error'));
  if(ids.length){
    await p.selectOption('#drill-entry','line');
    for(const id of ids)await p.selectOption('#drill-step',String(id));
  }
  await p.click('#drill-start');
  await blind(p,ids.at(-1)||0,'AsAd');
}
async function detail(p,where,original,br,reversal=false){
  const box=p.locator(where+' details.pr-response');
  await box.waitFor();
  if(reversal)assert.ok(await box.evaluate(el=>el.open),'reversed ranking needs a visible explanation');
  if(!await box.evaluate(el=>el.open))await box.locator('summary').click();
  assert.match(await box.innerText(),/对手.*策略/);
  assert.equal(await box.locator('[data-br-action]').count(),br.length);
  for(const [i,value] of original.entries()){
    const row=box.locator('[data-br-action="'+i+'"]');
    near(await amount(row.locator('[data-river-original]')),value,.000051);
    near(await amount(row.locator('[data-br-ev]')),br[i],.000051);
    if(where==='#feedback'){
      const cell=p.locator('#feedback [data-result="'+i+'"] b,#feedback [data-mix-result="'+i+'"] b');
      near(await amount(cell),value,.000051);
    }
  }
  return box;
}
async function count(p,n){
  assert.equal(await p.locator('#feedback .pr-stats b').first().innerText(),String(n));
  if(!n){
    assert.match(await p.innerText('#feedback .pr-summary'),/仅供比较/);
    assert.doesNotMatch(await p.innerText('#feedback .pr-summary'),/正确|需要复练|损失/);
  }
}

async function lab(p){
  // AA has quads and wins on every legal runout. IP always checks back
  // this flop, then the free decisions use a uniform first iteration.
  // The turn check is worth 112.5 and the turn shove 150 under the policy.
  // After checking the turn, calling a shove or playing the river optimally
  // is worth (200+150)/2. Shoving the flop always yields 150.
  const model={...base,locks:[{node:1,combo:'KsKh',strategy:[1,0]}]};
  const doc=await solve(p,model);
  const {nodes,flop_quality:info,gap}=doc.result;
  assert.ok(nodes.every(n=>n.board.length===3));
  assert.equal(Object.keys(info).length,nodes.length);
  const original=[131.25,150],best=[175,150],hand=nodes[0].combos[0];
  match(hand.action_ev,original);near(hand.ev,140.625);
  assert.equal(info[0].rows[0][0],'AsAd');
  match(info[0].rows[0].slice(1),[1,...best]);
  near(info[0].oop_gain,34.375);near(info[0].ip_gain,40.625);near(gap,75);
  // Looking at one public runout must not leak its outcome into the flop.
  const projected=await solve(p,{...model,export_runout:['2c','Ts']});
  assert.ok(projected.result.turn_quality&&projected.result.river_quality);
  assert.deepEqual(projected.result.flop_quality[0],info[0]);
  await start(p,doc);
  await shot(p,'blind');
  await clickAnswer(p,0);
  await count(p,0);
  assert.equal(await p.getAttribute('.pr-result.is-best','data-result'),'1');
  near(await amount(p.locator('#feedback [data-loss]')),18.75);
  const box=await detail(p,'#feedback',original,best,true);
  assert.match(await box.locator('[data-br-reversal]').innerText(),/全下.*过牌.*18\.75.*过牌.*25/);
  assert.match(await box.innerText(),/转牌.*河牌/);
  await shot(p,'reversal');
  await p.setViewportSize({width:320,height:780});
  await box.scrollIntoViewIfNeeded();
  await shot(p,'reversal-320');
  await p.setViewportSize({width:1360,height:960});
  await p.click('#study-spot');
  await p.waitForSelector('#range-hand [data-suit="AsAd"][aria-pressed=true]');
  assert.match(await p.innerText('#range-hand .rv-quality'),/不计分/);
  assert.equal(await p.locator('#range-hand .rv-win,#range-hand .rv-loss').count(),0);
  await detail(p,'#range-hand',original,best,true);
  await shot(p,'range');
  await p.click('#train-selected');
  await p.waitForSelector('#feedback .pr-open-study');
  await clickAnswer(p,1);
  assert.equal(await p.locator('#feedback .pr-stats').count(),0);
  await p.click('#close');

  // In a second independent tree we bet 50 and face a shove to 100.
  // Calling always wins. With 50 sunk, the EV bases differ by exactly
  // 50 on BOTH actions and the loss is always the 250-chip pot.
  const raised={...base,bets:[50],raises:[100],max_raises:1};
  const tree=(await solve(p,raised)).result.nodes;
  const facing=tree[tree[0].actions.find(a=>a.label==='Bet 50').child];
  const reply=tree[facing.actions.find(a=>a.label==='All-in 100').child];
  const fixed=await solve(p,{...raised,iterations:25,locks:[
    lock(tree[0],'AsAd',[0,1]),lock(facing,'KsKh',[0,0,1])
  ]});
  const route=[facing.id,reply.id],n=fixed.result.nodes[reply.id];
  assert.deepEqual(n.actions.map(a=>a.label),['Fold','Call 50']);
  assert.equal(n.pot,250);
  match(n.combos[0].action_ev,[-50,200]);
  match(fixed.result.flop_quality[n.id].rows[0].slice(1),[1,-50,200]);
  await start(p,fixed,route);
  await clickAnswer(p,0);
  await count(p,1);
  assert.match(await p.innerText('#feedback .pr-summary'),/需要复练/);
  await detail(p,'#feedback',[0,250],[0,250]);
  await p.click('#pr-ev-origin');
  await detail(p,'#feedback',[-50,200],[-50,200]);
  near(await amount(p.locator('#feedback [data-loss]')),250);
  await shot(p,'sunk');
  await p.click('#retry');
  await blind(p,n.id,'AsAd');
  await clickAnswer(p,1);
  assert.match(await p.innerText('#feedback .pr-summary'),/正确/);
  await count(p,1);
  await p.click('#close');

  // Remove just the new field from the otherwise scoreable solve. This
  // avoids a false pass that would result from using the unstable example.
  const old=structuredClone(fixed);
  delete old.result.flop_quality;
  await start(p,old,route);
  await clickAnswer(p,0);
  await count(p,0);
  assert.match(await p.innerText('#feedback .pr-reason'),/旧存档.*翻牌/);
  assert.equal(await p.locator('#feedback [data-br-ev]').count(),0);
  await p.click('#close');
  for(const corrupt of [
    q=>{q[n.id].source_id++;},q=>{q[n.id].rows[0][0]='KsKh';},
    q=>{q[n.id].rows[0][2]+=10;},q=>{delete q[n.id];}
  ]){
    const broken=structuredClone(fixed);
    corrupt(broken.result.flop_quality);
    await upload(p,broken);
    assert.match(await p.innerText('#drill-file-error'),/翻牌评估/);
    assert.ok(await p.isHidden('#drill-settings'));
    await p.click('#close');
  }
  console.log('PASS lab flop: 131.25/150 to 175/150 reversal, 320px, two EV bases, blind grading, visible review and snapshot validation');
}

async function practice(p,url,mode){
  const pack=url+'/api/study/practice-pack';
  const entry='19d5c420e1ca89c7d52a5e818631ed50';
  const loaded=p.waitForResponse(r=>r.url()===pack+'/flop'&&r.request().postDataJSON().entry===entry);
  await p.goto(url+'/practice?players=6&scene=cbet&hand=AsKs&ranks=T98#flops');
  const button=p.locator('[data-pack-single="'+entry+'"]');
  await button.waitFor();
  await p.selectOption('#pack-mode',mode);
  await button.click();
  await blind(p,1,'AsKs',mode);
  const res=await loaded;
  assert.ok(res.ok());
  const {result:r}=await res.json(),n=r.nodes[1];
  assert.deepEqual(n.board,['Ts','9h','8d']);
  const ix=n.combos.findIndex(c=>c.combo==='AsKs');
  const c=n.combos[ix],ev=c.action_ev;
  near(c.strategy[1],.001531082016213752);
  near(ev[0]-ev[1],4.5658535589320195);
  const [hand,own,...br]=r.flop_quality[1].rows[ix];
  assert.equal(hand,c.combo);near(own,1);
  assert.ok(br.every((v,i)=>v>=ev[i]-1e-8));
  if(mode==='frequency'){
    await p.fill('[data-frequency="1"]','100');
    await p.click('#mix-submit');
    near(await amount(p.locator('#feedback [data-mine-ev]')),ev[1],.000051);
  }else await clickAnswer(p,1);
  near(await amount(p.locator('#feedback [data-loss]')),ev[0]-ev[1],.000051);
  await shot(p,'default-'+mode);
  const detailBox=await detail(p,'#feedback',ev,br);
  await detailBox.scrollIntoViewIfNeeded();
  await shot(p,'pack-'+mode);
  if(mode==='action'){
    const [study]=await Promise.all([p.waitForEvent('popup'),p.click('#study-spot')]);
    await study.waitForSelector('#range-hand [data-suit="AsKs"][aria-pressed=true]');
    await detail(study,'#range-hand',ev,br);
    await study.click('#range-hand [data-suit=""]');
    assert.equal(await study.locator('#range-hand details.pr-response').count(),0);
    await study.click('#range-hand [data-suit="AsKs"]');
    await detail(study,'#range-hand',ev,br);
    await study.close();
  }
  console.log('PASS built-in T98',mode,c.combo,'EV',ev,'BR',br);
}

(async()=>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('POKERLAB_')));
  const srv=spawn(bin,['--bind','127.0.0.1:0','--no-preflop-library'],{env,windowsHide:true,stdio:['ignore','pipe','inherit']});
  let browser;
  try{
    const [line]=await once(srv.stdout,'data',{signal:AbortSignal.timeout(60000)});
    const url=String(line).trim().split(/\s+/)[1];
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    if(shots)await mkdir(shots,{recursive:true});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const errors=[];
    const page=async width=>{
      const context=await browser.newContext({viewport:{width,height:width<600?844:960},reducedMotion:'reduce'});
      context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
      context.setDefaultTimeout(15000);
      return context.newPage();
    };
    const p=await page(1360);
    await p.goto(url+'/lab');
    await lab(p);
    if(!values['lab-only']){
      await practice(await page(1360),url,'action');
      await practice(await page(390),url,'frequency');
    }
    assert.deepEqual(errors,[]);
  }finally{srv.kill();await browser?.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
