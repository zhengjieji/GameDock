// Real API + Chromium. Set POKERLAB_TEST_WORKSTATION=1 to add an unsampled
// 99 x 149 combo tree and a cross-street view (several hundred MiB).
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const large=process.env.POKERLAB_TEST_WORKSTATION==='1';
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const args=['--bind','127.0.0.1:0'];
if(large)args.push('--workstation');

(async()=>{
  const server=spawn(bin,args,{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const context=await browser.newContext({viewport:{width:1360,height:936},reducedMotion:'reduce'});
    context.setDefaultTimeout(large?130000:30000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:practice|lab|(?:practice|lab|styles|session|range-view)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],studies=[],requests=[],outcomes=[],views=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    const p=await context.newPage();
    p.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')requests.push(r.postDataJSON());
    });
    p.on('response',async r=>{
      if(!r.ok())return;
      if(r.url()===url+'/api/study/book_ranges')studies.push({q:r.request().postDataJSON(),body:await r.json()});
      if(!r.url().startsWith(url+'/api/jobs/'))return;
      if(r.url().endsWith('/view'))views.push((await r.json()).result);
      else if(r.request().method()==='GET'){
        const data=await r.json();
        if(data.status==='done')outcomes.push({result:data.result,elapsed:data.elapsed_ms});
      }
    });
    await p.addInitScript(()=>{Math.random=()=>0;});
    async function shot(name){
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true,animations:'disabled'});
    }
    async function decision(){
      await p.waitForSelector('[data-answer]:visible,#preparing button:not(#stop-solve):visible,#pr-alert:not(:empty):visible,#pr-finish:not(:empty):visible');
      for(const s of ['#preparing','#pr-alert','#pr-finish'])if(await p.isVisible(s))throw Error(await p.innerText(s));
      assert.equal(await p.locator('.pr-back').count(),2);
      assert.equal(await p.locator('.pr-result').count(),0);
      const hand=await p.getAttribute('.pr-table','data-hand');
      const id=+await p.getAttribute('.pr-table','data-node');
      return {hand,id};
    }
    function rowOf({id,hand},result){
      const n=result.nodes[id],row=n.combos.find(c=>c.combo===hand);
      assert.ok(row.reach>0&&row.action_ev.every(Number.isFinite));
      return {row,n};
    }
    async function answer(index,spot){
      const {row,n}=spot;
      await p.click('[data-answer="'+index+'"]');
      const best=Math.max(...row.action_ev);
      assert.equal(await p.locator('[data-result]').count(),n.actions.length);
      assert.ok(Math.abs(+await p.innerText('[data-loss]')-(best-row.action_ev[index]))<.000051);
      for(let i=0;i<n.actions.length;i++){
        const tr=p.locator('[data-result="'+i+'"]');
        assert.ok(Math.abs(+(await tr.locator('b').innerText())-row.action_ev[i])<.000051);
        assert.equal(await tr.evaluate(e=>e.classList.contains('is-best')),row.action_ev[i]===best);
      }
    }
    function compareWeights(actual,expected,all){
      const total=rows=>rows.reduce((sum,r)=>sum+r.weight,0);
      assert.ok(Math.abs(total(actual)-total(expected))<1e-9);
      assert.equal(new Set(actual.map(r=>r.combo)).size,actual.length);
      for(const row of actual){
        assert.ok(row.weight>0);
        const original=expected.find(x=>x.combo===row.combo);
        assert.ok(original&&original.weight<=row.weight+1e-12);
        if(all)assert.equal(original.weight,row.weight);
      }
      if(all)assert.equal(actual.length,expected.length);
    }
    async function checkLab(full){
      const popup=context.waitForEvent('page');
      await p.click('#study-full');
      const lab=await popup;
      await lab.waitForSelector('#reach-note:visible,#problem:visible',{timeout:9000});
      if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
      const model=await lab.evaluate(()=>build());
      assert.deepEqual(model.board,full.board);
      for(const k of ['pot','stack','min_bet'])assert.equal(model[k],full[k]);
      for(const side of ['oop','ip'])compareWeights(model[side],full[side],true);
      assert.equal(new URL(lab.url()).hash,'');
      await lab.close();await p.bringToFront();
    }
    async function checkSampleLab(full,config){
      const popup=context.waitForEvent('page');
      await p.click('#study-spot');
      const lab=await popup;
      await lab.waitForSelector('#sample-source:visible,#problem:visible',{timeout:9000});
      if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
      const source=await lab.innerText('#sample-source');
      assert.match(source,/翻前范围加权抽样.*完整范围可能改变答案/);
      for(const side of ['oop','ip'])assert.ok(source.includes(full[side].length+' → '+config[side].length));
      await lab.click('#test-here');
      await lab.waitForSelector('#drill [data-answer]:visible');
      assert.equal(await lab.innerText('#drill .pr-sample'),source);
      assert.doesNotMatch(await lab.innerText('#drill'),/自选范围/);
      await lab.click('#close');
      await lab.click('#edit');
      const model=await lab.evaluate(()=>build());
      for(const side of ['oop','ip'])compareWeights(model[side],config[side],true);
      const {combo,weight}=config.oop.find(r=>r.weight>1);
      const cls=await lab.evaluate(c=>[...classMap].find(([,hands])=>hands.includes(sortHand(c)))[0],combo);
      await lab.click('[data-class="'+cls+'"]',{modifiers:['Shift']});
      assert.match(await lab.innerText('#relative-weights'),/抽样.*相对权重/);
      const weights=await lab.innerText('#combos');
      assert.ok(weights.includes('×'+Number(weight.toFixed(4))),weights);
      assert.doesNotMatch(weights,/%/);
      await lab.setViewportSize({width:320,height:800});
      assert.ok(await lab.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await lab.click('#results');
      assert.equal(await lab.innerText('#sample-source'),source);
      assert.ok(await lab.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await lab.close();await p.bringToFront();
    }
    const records=()=>p.evaluate(()=>JSON.parse(localStorage.getItem('pokerlab.practice.v2.local')));
    const board=['Js','8h','4c'];
    await p.goto(url+'/practice#preflop');
    await p.waitForSelector('#line-editor:visible');
    assert.equal(requests.length,0,'opening the preflop editor should not solve an unrelated board');
    await p.keyboard.press('Escape');await decision();
    await p.click('#practice-settings');
    await p.selectOption('#entry','first');await decision();
    await p.click('#pick-line');
    assert.equal(await p.isVisible('#full-setting'),large);
    for(const n of [2,3,4,5,6,7,8,9,6]){
      await p.selectOption('#line-players',String(n));
      assert.equal(await p.inputValue('#line-opener'),String(Math.max(0,n-3)));
      assert.equal(await p.inputValue('#line-defender'),String(n-1));
    }
    for(const invalid of ['As Kd','4c 4c Js','4c 5d 6h 7s']){
      await p.fill('#board-input',invalid);
      assert.ok(await p.isDisabled('#board-apply'));
    }
    await p.fill('#board-input',board.join(' '));
    for(const [s,bad,ok] of [['#line-open','3','5'],['#line-stack','5','200']]){
      await p.fill(s,bad);
      assert.ok(await p.isDisabled('#board-apply'));
      await p.fill(s,ok);
    }
    for(const width of [320,390,475,1360]){
      await p.setViewportSize({width,height:936});
      assert.ok(await p.evaluate(()=>['board-dialog','board-cards'].every(id=>{
        const el=document.getElementById(id);return el.scrollWidth<=el.clientWidth+1;
      })),'line editor overflows at '+width);
      if(width===390)await shot('reach-mobile');
    }
    await p.click('#board-apply');
    let selected=await decision();
    const config=requests.at(-1),{q,body}=studies.at(-1),result=outcomes.at(-1).result;
    assert.deepEqual(q.history.map(a=>a.to||a.action),['fold','fold','fold',5,'fold','call']);
    assert.deepEqual([body.oop_seat,body.ip_seat,body.oop.length,body.ip.length],[5,3,1151,1176]);
    assert.deepEqual([config.pot,config.stack,config.min_bet],[11,195,2]);
    assert.deepEqual(config.board,board);
    for(const side of ['oop','ip']){
      assert.equal(config[side].length,12);
      compareWeights(config[side],body[side],false);
    }
    assert.match(await p.innerText('.pr-sample'),/抽样/);
    await p.click('.pr-ranges summary');
    assert.equal(await p.locator('.pr-line-weights>span').count(),24);
    await shot('reach-sample');
    await checkLab(body);
    // Find a real, clearly incorrect decision in the weighted sample.
    let miss=null;
    for(let i=0;i<config.oop.length;i++){
      const spot=rowOf(selected,result);
      const worst=spot.row.action_ev.indexOf(Math.min(...spot.row.action_ev));
      await answer(worst,spot);
      if((await records())?.missed?.length){miss=selected;break;}
      await p.click('#next');selected=await decision();
    }
    assert.ok(miss);
    const progress=await records();
    assert.match(progress.missed[0],/\/b1-/);
    const before=[requests.length,studies.length,views.length];
    await p.click('#mistakes');
    assert.deepEqual(await decision(),miss);
    assert.deepEqual([requests.length,studies.length,views.length],before);
    const same=rowOf(miss,result);
    await answer(same.row.action_ev.indexOf(Math.min(...same.row.action_ev)),same);
    assert.deepEqual(await records(),progress);
    await p.reload();await decision();
    await p.click('#mistakes');
    assert.deepEqual(await decision(),miss);
    assert.deepEqual(requests.at(-1),config);
    const retry=rowOf(miss,outcomes.at(-1).result);
    assert.deepEqual(retry.row,rowOf(miss,result).row);
    assert.equal(await p.locator('.pr-open-study').count(),0);
    await answer(retry.row.action_ev.indexOf(Math.max(...retry.row.action_ev)),retry);
    const {reviewLosses,...cleared}=progress;
    assert.deepEqual(Object.keys(reviewLosses),progress.missed);
    cleared.missed=[];
    assert.deepEqual(await records(),cleared);

    // The lab exposes this exact solution across tabs. Open it only after
    // the independent retry, since a disclosed answer cannot clear a miss.
    await checkSampleLab(body,config);
    const viewed=await p.evaluate(()=>JSON.parse(localStorage.getItem('pokerlab.practice.views.v1.local')));
    assert.ok(viewed.includes(progress.missed[0]));
    assert.deepEqual(await records(),cleared);

    // A projected open with custom blind and stack amounts. These amounts
    // must remain exact even if the book uses another size for frequencies.
    await p.click('#practice-settings');
    await p.click('#pick-line');
    await p.selectOption('#line-players','2');
    await p.click('#blind-settings summary');
    for(const [id,n] of [['sb',2],['bb',5],['ante',1],['stack',300],['open',19]])await p.fill('#line-'+id,String(n));
    await p.click('#board-apply');
    await decision();
    const custom=studies.at(-1).body;
    assert.deepEqual([custom.pot,custom.stack,custom.min_bet],[40,280,5]);
    assert.equal(custom.projections[0].to,19);
    assert.match(await p.innerText('.pr-line-source'),/按库内/);
    assert.equal(await p.locator('.pr-opponent .pr-button').count(),1);
    assert.match(await p.innerText('.pr-hero'),/BB/);
    assert.deepEqual([requests.at(-1).pot,requests.at(-1).stack,requests.at(-1).min_bet],[40,280,5]);
    await p.click('#pick-line');
    await p.fill('#board-input','Ad Qh 3c');
    await p.click('#board-apply');
    const cancelled=p.waitForResponse(r=>r.request().method()==='DELETE'&&r.url().startsWith(url+'/api/jobs/'));
    await p.click('#stop-solve');
    const response=await cancelled;
    assert.equal(response.status(),200);
    await p.waitForSelector('#preparing button:not(#stop-solve)');
    assert.match(await p.innerText('#preparing'),/已取消/);
    // Fetch the job independently. Chromium can leave response.body() pending
    // for a DELETE whose body the page did not consume.
    const status=await fetch(response.url(),{signal:AbortSignal.timeout(4000)});
    assert.equal((await status.json()).status,'cancelled');
    assert.equal(await p.locator('[data-answer]:visible').count(),0);
    console.log('Verified weighted samples, exact geometry, full-range handoff, scoring and persisted retry.');
    if(large){
      await p.reload();await decision();
      await p.click('#practice-settings');
      await p.selectOption('#entry','first');await decision();
      await p.click('#pick-line');
      await p.selectOption('#line-players','9');
      await p.selectOption('#line-opener','4');
      await p.selectOption('#line-defender','6');
      await p.selectOption('#line-kind','three');
      await p.fill('#line-three','7');
      assert.ok(await p.isDisabled('#board-apply'));
      await p.fill('#line-three','13');
      await p.fill('#board-input',board.join(' '));
      await p.check('#line-full');
      await shot('reach-full-picker');
      await p.click('#board-apply');
      const deep=await decision();
      const request=requests.at(-1),{body:full,q:input}=studies.at(-1);
      assert.equal(request.large_tree,true);
      assert.equal(request.iterations,200);
      assert.equal(request.target_gap,request.pot*.002);
      assert.deepEqual(input.history.map(a=>a.to||a.action),['fold','fold','fold','fold',5,'fold',13,'fold','fold','call']);
      assert.deepEqual([full.oop_seat,full.ip_seat,full.oop.length,full.ip.length],[4,6,99,149]);
      assert.deepEqual([request.pot,request.stack,request.min_bet],[29,187,2]);
      assert.deepEqual(request.oop,full.oop);assert.deepEqual(request.ip,full.ip);
      assert.match(await p.innerText('.pr-ranges summary'),/完整翻前范围.*99.*149/);
      assert.equal(await p.isVisible('#study-full'),false);
      await p.click('.pr-ranges summary');
      assert.ok(await p.isVisible('#study-full'));
      assert.match(await p.innerText('.pr-structure'),/三街按半池/);
      await p.click('.pr-ranges summary');
      const measure=outcomes.at(-1);
      const root=rowOf(deep,measure.result);
      assert.ok(root.row.strategy.every((v,i)=>v<.01||Math.max(...root.row.action_ev)-root.row.action_ev[i]<=root.n.pot*.005));
      await answer(0,root);await shot('reach-full-answer');
      assert.equal(await p.locator('.pr-summary.pr-warning').count(),0);
      const score=await records();
      await p.click('#retry');await decision();
      await answer(1,root);
      assert.equal(await p.locator('.pr-summary.pr-warning').count(),0);
      assert.deepEqual((await records()).attempted,score.attempted);
      await p.click('#retry');await decision();
      await answer(0,root);
      assert.deepEqual(await records(),score);
      console.log(JSON.stringify({counts:[full.oop.length,full.ip.length],board,
        elapsed_ms:measure.elapsed,iterations:measure.result.iterations,mean_gap_pct:measure.result.mean_gap_pct,
        combo:deep.hand,action_ev:root.row.action_ev,strategy:root.row.strategy,actions:root.n.actions.map(a=>a.label)}));
      // Either the opponent checks back or we call, preserving the hero hand.
      await p.click('#advance');
      let continuation=await decision();
      if(!views.length){
        const spot=rowOf(continuation,measure.result);
        await answer(spot.n.actions.findIndex(a=>a.label.startsWith('Call ')),spot);
        await p.click('#advance');continuation=await decision();
      }
      assert.equal(continuation.hand,deep.hand);
      assert.equal(views.length,1);
      const turn=rowOf(continuation,views[0]);
      assert.equal(turn.n.board.length,4);
      assert.deepEqual(turn.n.board.slice(0,3),board);
      await p.setViewportSize({width:390,height:844});
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await shot('reach-turn-mobile');
      assert.ok(await p.evaluate(()=>document.querySelector('.pr-options').getBoundingClientRect().bottom<=innerHeight));
      await answer(0,turn);
      console.log('Verified full range, EV and continuation through the actual checkpoint.');
    }
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
