'use strict';
// Use Chrome with the real call-equity endpoint. Score a set, change a
// decision and then replay just the misses without rewriting the first score.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const shots=process.env.SHOTS;
const near=(a,b,tolerance=1e-8)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<tolerance,a+' vs '+b);
const key=q=>JSON.stringify([q.scenario,q.ranges]);
(async()=>{
  if(shots)await mkdir(shots,{recursive:true});
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('POKERLAB_')));
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true,env});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    const endpoint=url+'/api/study/call-equity';
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:940},reducedMotion:'reduce'});
    const context=p.context();
    context.setDefaultTimeout(12000);
    const errors=[],posts=[];
    let answers=0,failed=0;
    context.on('weberror',e=>errors.push(String(e.error())));
    context.on('request',r=>{if(r.url()===endpoint)posts.push(r);});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(u=>/^\/(?:practice\/calls|session\.js|tools|tools\.js|call-(?:practice|equity|tools)\.(?:js|css))$/.test(u.pathname),r=>{
        const file=new URL(r.request().url()).pathname.slice(1);
        const html={'practice/calls':'call-practice.html',tools:'tools.html'};
        return r.fulfill({path:path.join('apps/web',html[file]||file)});
      });
    }
    async function fit(name,page=p){
      const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll(
        '#cd-felt,#cd-feedback,#cd-finish,#cd-fold,#cd-call,#cd-next,#cd-retry,#cd-result,.ce-widget,[data-ce-pot]'
      )].filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1)
        .map(e=>[e.id||'page',e.clientWidth,e.scrollWidth]));
      assert.deepEqual(overflow,[],name+' horizontal overflow');
      if(shots&&name)await page.screenshot({path:path.join(shots,'call-practice-'+name+'.png'),
        animations:'disabled',fullPage:true});
    }
    async function score(count,wrong){
      for(const [id,value] of [['#cd-count',count],['#cd-wrong',wrong]]){
        assert.equal(await p.getAttribute(id,'data-count'),String(value),id);
      }
    }
    async function question(){
      await p.waitForSelector('#cd-felt:visible');
      for(const id of ['#cd-call','#cd-fold']){
        await p.waitForSelector(id+':visible:enabled');
      }
      for(const id of ['#cd-feedback','#cd-ev','#cd-loss','#cd-verdict','#cd-finish']){
        assert.ok(await p.isHidden(id),'premature answer '+id);
      }
      assert.doesNotMatch(await p.innerText('body'),/跟注\s*EV\s*[+−\d-]|弃牌\s*EV\s*0|跟注更好|弃牌更好/);
      assert.ok(await p.isHidden('#cd-result [data-ce-result]'));
      assert.equal(posts.length,answers+failed,'requested a solution before a decision');
      assert.ok(await p.isVisible('#cd-felt .cd-pot .chip-pile'));
      return p.innerText('#cd-felt');
    }
    const cards=selector=>p.locator(selector+' .card.face').evaluateAll(items=>items.map(e=>e.getAttribute('aria-label')));
    async function amount(id,expected){
      assert.ok(await p.isVisible(id),id);
      const raw=await p.getAttribute(id,'data-value');
      assert.ok(raw!==null&&raw.trim()!=='',id);
      near(Number(raw),expected);
      const text=(await p.innerText(id)).replace('−','-').replaceAll(',','');
      near(Number(text),expected,.00501);
    }
    async function decide(action,disconnect=false){
      const felt=await question();
      const hole=await cards('.cd-hero'),board=await cards('.cd-board');
      const call=await p.innerText('#cd-call'),pot=await p.innerText('#cd-felt .cd-pot');
      const ranges=await p.locator('.cd-range b').allInnerTexts();
      let button='#cd-'+action;
      if(disconnect){
        await p.route(endpoint,route=>route.abort('failed'),{times:1});
        await p.click(button);
        failed++;
        button='#cd-result [data-ce-error] button';
        await p.waitForSelector(button+':visible');
        assert.ok(await p.isHidden('#cd-feedback'));
        assert.equal(posts.length,answers+failed);
        await score(0,0);
      }
      const [response]=await Promise.all([p.waitForResponse(endpoint),p.click(button)]);
      const request=response.request(),q=request.postDataJSON(),r=await response.json();
      if(disconnect)assert.deepEqual(q,posts.at(-2).postDataJSON(),'retry changed request');
      assert.equal(request.method(),'POST');
      assert.equal(response.status(),200,JSON.stringify({q,r}));
      assert.equal(request.headers()['x-token'],undefined);
      assert.equal(request.headers()['x-room'],undefined);
      assert.equal(q.model,'uniform');
      assert.equal(q.ranges[q.scenario.viewer],null);
      assert.equal(q.ranges.length,q.scenario.seats.length);
      assert.deepEqual(q.scenario.hole,hole);
      assert.deepEqual(q.scenario.board,board);
      assert.deepEqual(q.ranges.filter(Boolean),ranges.map(label=>label.replace(/\s*×/g,':').trim()));
      assert.equal(call,'跟注 '+q.scenario.call_add);
      assert.equal(pot.trim(),'底池 '+q.scenario.seats.reduce((v,s)=>v+s.paid,0));
      assert.equal(r.method,'exact');
      assert.equal(r.fold_ev,0);
      const ev=r.pots.reduce((sum,pot)=>sum+pot.payout,0)-q.scenario.call_add;
      near(r.call_ev,ev);
      const best=Math.abs(ev)<=1e-12*Math.max(1,r.contestable)?'tie':ev>0?'call':'fold';
      assert.equal(r.verdict,best);
      const loss=Math.max(0,ev)-(action==='call'?ev:0);
      await p.waitForSelector('#cd-feedback:visible');
      assert.equal(await p.getAttribute('#cd-verdict','data-verdict'),best);
      assert.match(await p.innerText('#cd-verdict'),action==='call'?/你选了跟注/:/你选了弃牌/);
      assert.equal(await p.locator('#cd-result [data-ce-pot]').count(),r.pots.length);
      if(r.pots.length>1)assert.match(await p.innerText('#cd-why'),/边池/);
      assert.equal(await p.locator('.cd-hero.cd-'+action).count(),1);
      const reduced=await p.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches);
      assert.equal(await p.locator('.cd-bet .chips').count(),action==='call'&&!reduced?1:0);
      if(reduced)assert.equal(await p.locator('#cd-felt').evaluate(e=>e.getAnimations({subtree:true}).length),0);
      assert.match(await p.innerText('#cd-feedback'),/弃牌\s*(?:EV)?\s*0/);
      await amount('#cd-ev',ev);
      await amount('#cd-loss',loss);
      answers++;
      assert.equal(posts.length,answers+failed,'duplicate submission');
      await fit();
      return {q,r,felt,loss,miss:best!=='tie'&&best!==action};
    }
    async function start(mode,width){
      await p.setViewportSize({width,height:width<500?844:940});
      await p.selectOption('#cd-mode',mode);
      await p.click('#cd-start');
      await question();
      await score(0,0);
      await fit(mode+'-'+width);
    }
    async function round(mode,action){
      const played=[],misses=[],coverage=new Set();
      for(let i=0;i<6;i++){
        const motion=mode==='mixed'&&i===0;
        if(motion){
          await p.emulateMedia({reducedMotion:'no-preference'});
          await p.evaluate(()=>{
            window.chipMotion=[];
            for(const event of ['animationstart','animationend']){
              document.addEventListener(event,e=>{
                if(e.target.matches('.cd-bet')){
                  window.chipMotion.push({event,y:e.target.getBoundingClientRect().top});
                }
              });
            }
          });
        }
        const answer=await decide(action,mode==='multi'&&i===0);
        if(motion){
          await p.waitForFunction(()=>window.chipMotion.length>=2);
          const [from,to]=await p.evaluate(()=>window.chipMotion);
          assert.equal(from.event,'animationstart');
          assert.equal(to.event,'animationend');
          assert.ok(from.y-to.y>60,'calling chips did not move towards the pot');
          await p.emulateMedia({reducedMotion:'reduce'});
        }else if(action==='call'){
          assert.ok(await p.isHidden('.cd-bet'),'reduced motion');
        }
        const {q,r}=answer;
        played.push(answer);
        if(answer.miss)misses.push(answer);
        await score(i+1,misses.length);
        if(mode==='river')assert.equal(q.scenario.board.length,5);
        if(mode==='multi'){
          assert.ok(q.scenario.seats.filter(seat=>!seat.folded).length>=3);
          assert.ok(r.pots.length>=2);
          const excluded=r.pots.some(pot=>!pot.eligible.includes(r.viewer));
          if(!coverage.has(excluded)){
            coverage.add(excluded);
            await p.click('#cd-result > details > summary');
            await p.click('#cd-result .ce-ledger summary');
            for(const [k,pot] of r.pots.entries()){
              const line='#cd-result [data-ce-pot="'+k+'"]';
              assert.ok(await p.isVisible(line));
              const net=pot.gross-pot.rake;
              assert.equal(await p.innerText(line+' b'),(k?'边池 '+k:'主池')+' · '+net);
              if(pot.eligible.includes(r.viewer)){
                const payout=(await p.innerText(line+' div:first-child span')).replace('平均分得 ','');
                near(Number(payout),pot.payout,.00051);
              }else assert.match(await p.innerText(line),/你不能争此池/);
            }
            await fit(excluded?'short-pots-320':'paid-pots-320');
            await p.click('#cd-result > details > summary');
          }
        }
        if(i===0){
          await fit(mode+'-answer');
          await p.click('#cd-retry');
          assert.equal(await question(),answer.felt);
          const retry=await decide(action==='fold'?'call':'fold');
          assert.equal(key(retry.q),key(q),'retry changed the hand or ranges');
          assert.equal(retry.r.call_ev,r.call_ev);
          await score(1,misses.length);
        }
        await p.click('#cd-next');
      }
      if(mode==='multi')assert.equal(coverage.size,2,'missing short or covering stack');
      await p.waitForSelector('#cd-finish:visible');
      await score(6,misses.length);
      assert.equal(await p.locator('#cd-list .cd-line').count(),6);
      assert.equal(await p.locator('#cd-list .bad').count(),misses.length);
      assert.equal(await p.innerText('#cd-score'),'答对 '+(6-misses.length)+' / 6 题');
      const loss=played.reduce((v,a)=>v+a.loss,0);
      near(Number((await p.innerText('#cd-cost')).replaceAll(',','').match(/[0-9.]+/)[0]),loss,.00501);
      for(const [i,a] of played.entries()){
        const line='#cd-list .cd-line:nth-child('+(i+1)+')';
        assert.deepEqual(await cards(line),a.q.scenario.hole);
        assert.match(await p.innerText(line),action==='call'?/你选跟注/:/你选弃牌/);
      }
      await fit(mode+'-score');
      return {played,misses};
    }
    await p.goto(url+'/practice/calls');
    await question();
    await score(0,0);
    await fit('first-1360');
    const mixed=await round('mixed','call');
    assert.ok(mixed.misses.length>0&&mixed.misses.length<6);
    const saved=await p.innerText('#cd-finish');
    await p.click('[data-cd-repeat="2"]');
    const replay=await decide('fold');
    assert.equal(key(replay.q),key(mixed.played[2].q));
    await p.click('#cd-next');
    await p.waitForSelector('#cd-finish:visible');
    assert.equal(await p.innerText('#cd-finish'),saved,'single retry changed the original decisions');
    await p.click('#cd-misses');
    const pending=mixed.misses.slice();
    while(pending.length){
      const redo=await decide('fold');
      const i=pending.findIndex(a=>key(a.q)===key(redo.q));
      assert.notEqual(i,-1,'unexpected exercise in the missed set');
      const [original]=pending.splice(i,1);
      assert.equal(redo.felt,original.felt);
      assert.equal(redo.r.call_ev,original.r.call_ev);
      assert.equal(redo.miss,false);
      await score(6,mixed.misses.length);
      await p.click('#cd-next');
    }
    await p.waitForSelector('#cd-finish:visible');
    await score(6,mixed.misses.length);
    assert.equal(await p.innerText('#cd-finish'),saved,'reviewed misses rewrote first decisions');
    await start('multi',320);
    await round('multi','fold');
    await start('river',390);
    await round('river','call');
    await start('mixed',1360);
    const hand=await decide('fold');
    assert.equal(answers+failed,posts.length);
    // Simulate a blocked popup once. Progress and private tab state must
    // survive this failure as well as the successful handoff below.
    const snapshot=await p.innerText('#cd-session');
    await p.evaluate(()=>{
      sessionStorage.setItem('pokerlab.seat.v1','practice-seat-sentinel');
      sessionStorage.setItem('pokerlab.recent.v1','practice-history-sentinel');
      const open=window.open;
      window.open=()=>{window.open=open;return null;};
    });
    async function preserved(){
      assert.equal(p.url(),url+'/practice/calls');
      assert.equal(await p.innerText('#cd-session'),snapshot);
      assert.deepEqual(await p.evaluate(()=>[
        sessionStorage.getItem('pokerlab.seat.v1'),sessionStorage.getItem('pokerlab.recent.v1'),
        sessionStorage.getItem('pokerlab.call.practice.v1')
      ]),['practice-seat-sentinel','practice-history-sentinel',null]);
      await score(1,Number(hand.miss));
    }
    await p.click('#cd-study');
    assert.ok(await p.isVisible('#cd-alert'));
    assert.equal(context.pages().length,1);
    await preserved();
    // Check the copied tab *before* the range editor or session script runs.
    await context.addInitScript(()=>{
      if(location.pathname==='/tools'){
        window.initialStudy={
          isolated:window.opener===null,seat:sessionStorage.getItem('pokerlab.seat.v1'),
          recent:sessionStorage.getItem('pokerlab.recent.v1'),
          data:JSON.parse(sessionStorage.getItem('pokerlab.call.practice.v1'))
        };
      }
    });
    const [tool]=await Promise.all([context.waitForEvent('page'),p.click('#cd-study')]);
    await tool.waitForURL(url+'/tools#call-equity');
    await tool.waitForSelector('#ct-grid button');
    assert.deepEqual(await tool.evaluate(()=>window.initialStudy),{
      isolated:true,seat:null,recent:null,data:{scenario:hand.q.scenario,ranges:hand.q.ranges,model:'uniform'}
    });
    assert.equal(await tool.evaluate(()=>sessionStorage.getItem('pokerlab.call.practice.v1')),null);
    assert.equal(await tool.inputValue('#ct-hole'),hand.q.scenario.hole.join(''));
    assert.equal(await tool.inputValue('#ct-board'),hand.q.scenario.board.join(' '));
    assert.ok(await p.isHidden('#cd-alert'));
    await preserved();
    assert.equal(posts.length,answers+failed);
    await fit('study',tool);
    const [response]=await Promise.all([tool.waitForResponse(endpoint),tool.click('#ct-calculate')]);
    const adjusted=response.request().postDataJSON(),r=await response.json();
    assert.equal(response.status(),200);
    assert.deepEqual(adjusted.scenario,hand.q.scenario);
    assert.deepEqual(adjusted.ranges,hand.q.ranges.map((v,i)=>
      i===adjusted.scenario.viewer||adjusted.scenario.seats[i].folded?null:v||'*'));
    near(r.call_ev,hand.r.call_ev);
    await tool.waitForSelector('#ct-answer [data-ce-result]:visible');
    assert.equal(posts.length,answers+failed+1);
    await tool.close();
    await preserved();
    await p.click('#cd-next');
    await p.waitForSelector('#cd-call:visible:enabled');
    await score(1,Number(hand.miss));
    assert.deepEqual(errors,[]);
    console.log('PASS call practice ·',answers,'live decisions,',mixed.misses.length,
      'misses replayed, exact EV and loss, side pots, first scores preserved, chip motion, retry, study, 320/390/1360');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
