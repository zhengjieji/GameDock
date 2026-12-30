// node tests/turn-coach.cjs [--pack path/to/PokerLab-v0.49.0-T98.zip]
// Use the real lab, a fresh loopback server and an untouched solver response
// for every exercise. SHOTS, CHROME_BIN and POKERLAB_BIN are optional.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {parseArgs}=require('node:util');
const {chromium}=require('playwright');

const {values}=parseArgs({options:{pack:{type:'string'}}});
const pack=values.pack||process.env.POKERLAB_STREET_PACK;
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const shots=process.env.SHOTS;
const near=(x,y,eps=1e-8)=>assert.ok(Number.isFinite(x)&&Math.abs(x-y)<eps,x+' vs '+y);
const read=async loc=>Number((await loc.innerText()).replaceAll(',',''));
const pocket=(node,combo)=>node.combos.find(c=>c.combo===combo);
function response(n,info,combo){
  const pos=n.combos.findIndex(c=>c.combo===combo);
  assert.ok(pos>=0&&info?.rows?.[pos],combo+' missing on '+n.board.join(' '));
  const [hand,own,...br]=info.rows[pos];
  assert.equal(hand,combo);
  assert.equal(br.length,n.actions.length);
  assert.ok(br.every(Number.isFinite));
  return {own,br};
}

async function cost(p,index,ev,br){
  near(await read(p.locator('#feedback [data-result="'+index+'"] b')),ev,.000051);
  near(await read(p.locator('#feedback [data-br-action="'+index+'"] [data-br-ev]')),br,.000051);
}
async function shot(p,name){
  const dialog=p.locator('dialog[open]');
  assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),name+' overflow');
  if(shots)await p.screenshot({path:path.join(shots,'turn-coach-'+name+'.png'),animations:'disabled'});
}
async function blind(p){
  await p.waitForSelector('#feedback [data-answer="0"]');
  assert.equal(await p.locator('#drill [data-result],#drill [data-loss],#drill [data-br-action],#drill .pr-reason,#drill .is-best').count(),0);
  assert.doesNotMatch(await p.innerText('#drill'),/后续最佳 EV|改变后续打法|最高 EV|至少一项使用频率达到|双方各自能提高/);
}
async function upload(p,doc){
  await p.click('#file-menu summary');
  await p.click('#import-drill');
  await p.setInputFiles('#drill-file',{name:'turn.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
  await p.waitForSelector('#drill-file-error:visible,#drill-settings:visible');
}
async function drill(p,doc,steps=[],combo){
  await upload(p,doc);
  assert.ok(await p.isHidden('#drill-file-error'),await p.innerText('#drill-file-error'));
  if(steps.length){
    await p.selectOption('#drill-entry','line');
    for(const id of steps)await p.selectOption('#drill-step',String(id));
  }
  if(combo){
    const group=combo[0]+combo[2]+(combo[0]===combo[2]?'':combo[1]===combo[3]?'s':'o');
    await p.selectOption('#drill-hand',group);
    await p.click('[data-pocket="'+combo+'"]');
  }
  await p.click('#drill-start');
  await blind(p);
  assert.equal(+await p.getAttribute('.pr-table','data-node'),steps.at(-1)||0);
  assert.equal(await p.getAttribute('.pr-table','data-hand'),combo||'AsAd');
  assert.ok(!await p.isVisible('.pr-open-study'),'an unseen hand should be a blind question');
}
async function answer(p,index,warning,{first=true,flipped=false}={}){
  await p.click('#feedback [data-answer="'+index+'"]');
  const summary=p.locator('#feedback .pr-summary');
  assert.equal(await p.isVisible('#feedback .pr-summary.pr-warning'),warning,await summary.innerText());
  if(warning){
    assert.match(await summary.innerText(),/仅供比较/);
    assert.doesNotMatch(await summary.innerText(),/正确|需要复练|损失/);
    assert.doesNotMatch(await p.innerText('#feedback'),/已加入.*复练/);
  }
  assert.ok((await p.innerText('#feedback .pr-reason')).trim());
  const stats=p.locator('#feedback .pr-stats b');
  if(first)assert.equal(await stats.first().innerText(),warning?'0':'1');
  else assert.equal(await stats.count(),0);
  const detail=p.locator('#feedback details.pr-response');
  assert.equal(await detail.evaluate(el=>el.open),flipped);
  assert.equal(await detail.locator('[data-br-reversal]').count(),flipped?1:0);
  if(!flipped)await detail.locator('summary').click();
  assert.match(await detail.innerText(),/对手.*策略/);
}

async function quads(p){
  const solve=q=>p.evaluate(async r=>(await calculate(r,'')).doc,q);
  const request={board:['Ac','Ah','Kc','Kd'],pot:100,stack:100,bets:[100],iterations:1,ip:['KsKh'],oop:['AsAd']};
  const {nodes}=(await solve(request)).result;
  const check=nodes[nodes[0].actions[0].child];
  const rivers=check.actions[0].runouts;
  assert.equal(new Set(rivers.map(r=>r.card)).size,44);
  function lock(node,first){return {node,combo:'KsKh',strategy:[first,1-first]};}
  // AA always wins at showdown. Against a river shove its original
  // fold/call mix gets 100, while always calling gets 200. Jamming the
  // turn wins the pot plus 100 multiplied by the locked call frequency.
  const hand=(call,shove)=>solve({...request,locks:[
    lock(check.id,1),lock(nodes[0].actions[1].child,1-call),
    ...rivers.flatMap(({child})=>[lock(nodes[child].actions[0].child,shove?0:1),lock(nodes[child].actions[1].child,1)])
  ]});
  const reversal=await hand(.75,true);
  const {result:r}=reversal;
  const {br}=response(r.nodes[0],r.turn_quality[0],'AsAd');
  const c=r.nodes[0].combos[0];
  near(c.action_ev[0],100);near(c.action_ev[1],175);near(c.ev,137.5);
  near(br[0],200);near(br[1],175);near(r.turn_quality[0].oop_gain,62.5);
  await drill(p,reversal);
  await shot(p,'blind');
  await answer(p,0,true,{flipped:true});
  assert.match(await p.innerText('#feedback .pr-reason'),/后续/);
  assert.match(await p.innerText('#feedback [data-br-reversal]'),/全压.*过牌.*75.*最佳回应.*过牌.*25/);
  assert.equal(await p.getAttribute('.pr-result.is-best','data-result'),'1');
  near(await read(p.locator('#feedback [data-loss]')),75);
  await cost(p,0,100,200);await cost(p,1,175,175);
  await shot(p,'reversal');
  await p.setViewportSize({width:320,height:780});
  await p.locator('#feedback details.pr-response').scrollIntoViewIfNeeded();
  await shot(p,'reversal-320');
  await p.setViewportSize({width:1360,height:960});
  await p.click('#retry');await blind(p);
  await answer(p,1,true,{flipped:true});
  await p.click('#close');

  // IP now always checks back and folds to a river bet. No continuation
  // improves. Only the EV shortfall of a significant mixed action changes.
  for(const call of [.004999,.005,.005001]){
    const doc=await hand(call,false);
    const {nodes,turn_quality,gap}=doc.result;
    const handRow=nodes[0].combos[0];
    assert.deepEqual(handRow.strategy,[.5,.5]);
    near(handRow.action_ev[1]-handRow.action_ev[0],100*call);
    response(nodes[0],turn_quality[0],'AsAd').br.forEach((v,i)=>near(v,handRow.action_ev[i]));
    assert.ok(gap/200<.005);
    await drill(p,doc);
    await answer(p,0,call>.005);
    if(call>.005)assert.match(await p.innerText('#feedback .pr-reason'),/1%.*0\.5%/);
    else assert.match(await p.innerText('#feedback .pr-summary'),/合理.*混合策略/);
    await p.click('#close');
  }

  // A small adjustment can move a choice across the scoring boundary.
  // This real river solve isolates it: gap and mixing checks both pass.
  const close=await solve({...request,board:[...request.board,'2d'],iterations:10,
    locks:[lock(1,.996),lock(3,.9925)]});
  const river=close.result,root=river.nodes[0],row=root.combos[0];
  const optimized=response(root,river.river_quality[0],'AsAd').br;
  near(row.action_ev[0],100);near(row.action_ev[1],100.75);
  near(optimized[0],100.4);near(optimized[1],100.75);
  assert.ok(river.gap/200<.005&&row.strategy[0]<.01);
  await drill(p,close);
  await answer(p,0,true);
  assert.match(await p.innerText('#feedback .pr-reason'),/0\.35 到 0\.75.*0\.5.*判分线/);
  await cost(p,0,100,100.4);await cost(p,1,100.75,100.75);
  await shot(p,'threshold');
  await p.click('#close');
  // Negative controls only. A pre-diagnostic snapshot may be viewed but
  // not graded. A mismatched diagnostic must fail before offering a hand.
  const old=structuredClone(reversal);
  delete old.result.turn_quality;
  await drill(p,old);
  await p.click('#feedback [data-answer="0"]');
  assert.match(await p.innerText('#feedback .pr-reason'),/旧存档/);
  assert.equal(await p.locator('#feedback [data-br-ev]').count(),0);
  assert.equal(await p.locator('#feedback .pr-stats b').first().innerText(),'0');
  await p.click('#close');
  const invalid=structuredClone(reversal);
  invalid.result.turn_quality[0].rows[0][0]='KsKh';
  await upload(p,invalid);
  assert.match(await p.innerText('#drill-file-error'),/转牌评估/);
  assert.ok(await p.isHidden('#drill-settings'));
  await p.click('#close');
  console.log('PASS turn drill: 44 rivers, EV reversal 100/175 to 200/175, blind retry, 320px, 0.5% boundary, legacy and corrupt snapshot');
}

async function sweep(p,start,line){
  const [res]=await Promise.all([p.waitForResponse(r=>r.url().endsWith('/sweep')),start()]);
  assert.ok(res.ok(),String(res.status()));
  const {result}=await res.json();
  assert.deepEqual(result.path,line);
  assert.equal(result.nodes.length,49);
  await p.waitForSelector('#sr-detail:visible,#sr-status.bad:visible');
  assert.ok(await p.isHidden('#sr-status'),await p.innerText('#sr-status'));
  return result.nodes;
}
async function demo(p,url){
  if(pack)return sweep(p,()=>p.goto(url+'/lab#turns'),[0,1,1,0]);
  await p.goto(url+'/lab#turns');
  await p.waitForFunction(()=>document.querySelector('#turns-example').textContent.includes('未挂载'));
  const nodes=await sweep(p,()=>p.click('#turns-example'),[0,0]);
  assert.ok(nodes.some(n=>n.response?.rows.length));
  await p.click('#sr-tabs [data-mode=br]');
  assert.equal(await p.getAttribute('#sr-tabs [data-mode=br]','aria-pressed'),'true');
  assert.ok(await p.isVisible('#sr-response'));
  await shot(p,'solve');
  console.log('PASS lab live flop solve and turn sweep. T98 archive checks require --pack or POKERLAB_STREET_PACK.');
}

// The report compares improvement after the selected action. Weight each
// draw by its conditional probability given this precise suit combination.
async function heatmap(p,nodes,combo,action){
  const cells=await p.locator('#sr-grid [data-draw]:enabled').evaluateAll(buttons=>
    buttons.map(b=>[b.dataset.draw,b.querySelector('span').textContent]));
  assert.equal(new Set(cells.map(([draw])=>draw)).size,47);
  let total=0,weight=0;
  for(const [draw,label] of cells){
    const n=nodes.find(x=>x.board[3]===draw);
    const c=pocket(n,combo),{br}=response(n,n.response,combo);
    const improvement=br[action]-c.action_ev[action];
    assert.ok(c.reach>0&&improvement>=-1e-8);
    near(Number(label),improvement,.05001);
    const w=n.weight*c.reach;
    total+=improvement*w;
    weight+=w;
  }
  near(await read(p.locator('#sr-avg')),total/weight,.000501);
}

async function archived(p,fresh,nodes){
  const line=[0,1,1,0];
  const baseline=require('../docs/benchmarks/turn-stability-0501.json').runs[0].hands;
  const spots=[
    ['KsKh','5c',0,false],['KsKh','7c',1,true],['KsKh','Js',0,false],['KsKh','Jd',1,true],
    ['AsKs','Qc',0,true],['AsKs','Jd',1,true]
  ];
  for(const [hand,draw,index,warning] of spots){
    const expected=baseline[hand].spot[draw];
    const node=nodes.find(n=>n.board[3]===draw);
    assert.equal(node.source_id,expected.source_id);
    const {br,own}=response(node,node.response,hand);
    near(own,baseline[hand].flop_bet_share);
    const c=pocket(node,hand);
    const ev=[expected.check,expected.bet];
    const flipped=(br[1]-br[0])*expected.delta<0&&br.some((v,i)=>v-c.action_ev[i]>.005*node.pot);
    ev.forEach((x,i)=>near(c.action_ev[i]+60,x));
    await p.selectOption('#sr-holding',hand);
    await p.click('#sr-tabs [data-mode=br]');
    await p.click('[data-draw="'+draw+'"]');
    assert.ok(await p.isVisible('#sr-response'));
    for(const i of [0,1]){
      await p.selectOption('#sr-action',String(i));
      near(await read(p.locator('.sr-act[data-index="'+i+'"] b')),ev[i],.000051);
      near(await read(p.locator('#sr-response .sr-focus[data-br-action="'+i+'"] [data-br-ev]')),br[i]+60,.000051);
      await heatmap(p,nodes,hand,i);
    }
    if(hand==='AsKs'){
      assert.ok(Math.abs(expected.delta)<.005*node.pot&&Math.min(...c.strategy)>.01);
      assert.match(await p.innerText('#sr-detail'),/不足 1%/);
      if(draw==='Qc')assert.ok(Math.max(...br)-Math.min(...c.action_ev)<.005*node.pot,'only prior frequency should fail');
      else assert.ok(flipped,'Jd changes the best action');
    }else if(draw==='5c'||draw==='7c'){
      near(br[index]-c.action_ev[index],draw==='5c'?96.9661:22.6019,.000051);
      if(draw==='5c'){
        near(ev[1]-(br[0]+60),50.937,.000051);
        near(await read(p.locator('#sr-detail [data-br-margin]')),50.937,.000051);
        assert.doesNotMatch(await p.innerText('#sr-detail'),/暂不据此判错/);
      }else{
        assert.ok((node.response.oop_gain+node.response.ip_gain)/(2*node.pot)>.005);
        assert.match(await p.innerText('#sr-detail'),/0\.5%/);
      }
    }else{
      assert.ok(br.every((v,i)=>v-c.action_ev[i]<.005*node.pot));
      // For KK on Jd even the two optimized EVs are close, but improving
      // just the check would move the other choice beyond the cutoff.
      if(draw==='Jd'){
        assert.ok(Math.abs(br[0]-br[1])<1.505&&br[0]-c.action_ev[1]>1.505);
        assert.match(await p.innerText('#sr-detail'),/判分线/);
      }
    }
    await shot(p,'report-'+hand+'-'+draw);
    const [view]=await Promise.all([p.waitForResponse(r=>r.url().endsWith('/view')),p.click('#sr-train')]);
    assert.ok(view.ok());
    const doc=await view.json(),steps=[];
    let current=doc.result.nodes[0];
    for(const i of line){
      const a=current.actions[i],id=a.child??a.runouts[0].child;
      steps.push(id);current=doc.result.nodes[id];
    }
    assert.equal(current.source_id,node.source_id);
    assert.deepEqual(response(current,doc.result.turn_quality[current.id],hand),{br,own});
    await blind(p);
    assert.ok(await p.isVisible('.pr-open-study'));
    await answer(p,index,warning,{first:false,flipped});
    for(const i of [0,1])await cost(p,i,ev[i],br[i]+60);
    await p.click('#pr-ev-origin');
    for(const i of [0,1])await cost(p,i,ev[i]-60,br[i]);
    near(await read(p.locator('[data-loss]')),Math.abs(expected.delta),.000051);
    await shot(p,'feedback-'+hand+'-'+draw);
    // A second, independent browser context has never seen the report.
    // An unreliable decision must still be excluded there. KK on Js is
    // mixed with both EVs close and no meaningful continuation gain.
    await drill(fresh,doc,steps,hand);
    if(draw==='5c')await shot(fresh,'blind-KsKh-5c');
    await answer(fresh,index,warning,{flipped});
    if(hand==='AsKs')assert.match(await fresh.innerText('#feedback .pr-reason'),/前一街.*0\.15%.*1%/);
    else if(draw==='5c'){
      assert.match(await fresh.innerText('#feedback .pr-summary'),/需要复练/);
      assert.match(await fresh.innerText('#feedback [data-br-margin]'),/50\.937/);
    }else if(draw==='Jd')assert.match(await fresh.innerText('#feedback .pr-reason'),/1\.1855 到 1\.6299.*1\.505.*判分线/);
    else if(warning)assert.match(await fresh.innerText('#feedback .pr-reason'),/0\.5%/);
    else assert.match(await fresh.innerText('#feedback .pr-summary'),/合理.*混合策略/);
    await shot(fresh,'graded-'+hand+'-'+draw);
    await fresh.click('#close');
    if(draw==='5c'){
      // Same node as KK. This time the check shortfall shrinks from
      // 2.3155 to 0.9677, crossing 0.5% of the 301-chip pot.
      await drill(fresh,doc,steps,'AhKc');
      await answer(fresh,0,true);
      near(await read(fresh.locator('#feedback [data-loss]')),2.3155,.000051);
      assert.match(await fresh.innerText('#feedback .pr-reason'),/判分线/);
      await fresh.click('#close');
    }
    if(draw!=='Jd'||hand!=='AsKs')await sweep(p,()=>p.click('#compare-draw'),line);
  }
  console.log('PASS T98: KK 5c/7c/Js/Jd, AKs Qc/Jd, AKo 5c, both EV bases, 47-card BR heatmaps, open review, blind pass and miss');
}

(async()=>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith('POKERLAB_')));
  const srv=spawn(bin,['--bind','127.0.0.1:0','--no-preflop-library',...(pack?['--street-pack',pack]:[])],
    {windowsHide:true,stdio:['ignore','pipe','inherit'],env});
  let browser;
  try{
    const [line]=await once(srv.stdout,'data',{signal:AbortSignal.timeout(60000)});
    const url=String(line).trim().split(/\s+/)[1];
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    if(shots)await mkdir(shots,{recursive:true});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const errors=[];
    const page=async()=>{
      const p=await browser.newPage({viewport:{width:1360,height:960},reducedMotion:'reduce'});
      p.setDefaultTimeout(16000);
      p.on('pageerror',e=>errors.push(e.message));
      return p;
    };
    const fresh=await page();
    await fresh.goto(url+'/lab');
    await quads(fresh);
    const p=await page();
    const nodes=await demo(p,url);
    if(pack)await archived(p,fresh,nodes);
    assert.deepEqual(errors,[]);
  }finally{srv.kill();await browser?.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
