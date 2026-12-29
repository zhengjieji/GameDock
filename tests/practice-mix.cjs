// Exercise real HTTP jobs. Only the browser's choice of training spot is
// deterministic. No policy, EV or solver response is supplied by this test.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const base=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:920},reducedMotion:'reduce'});
    p.setDefaultTimeout(18000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:practice|(?:practice|chips|styles|session)\.(?:css|js))(?:\?.*)?$/,route=>{
        const filename=new URL(route.request().url()).pathname.slice(1);
        return route.fulfill({path:path.join('apps/web',filename.includes('.')?filename:filename+'.html')});
      });
    }
    const errors=[],jobs=[],pending=[],views=[];
    p.on('pageerror',e=>{errors.push(e.message);console.error(e);});
    p.on('response',r=>{
      if(!r.url().startsWith(base+'/api/jobs/'))return;
      if(r.url().endsWith('/view')){
        pending.push(r.json().then(data=>{views.push(data);jobs.push(data);}).catch(e=>errors.push(e.message)));
        return;
      }
      if(r.request().method()!=='GET')return;
      pending.push(r.json().then(data=>{if(data.status==='done')jobs.push(data);}).catch(e=>errors.push(e.message)));
    });
    await p.addInitScript(()=>{Math.random=()=>0;});
    const click=s=>p.locator(s).click(),read=s=>p.locator(s).innerText();
    const wait=async selector=>{
      await p.locator(selector+',#preparing .pr-failure').first().waitFor();
      if(await p.locator('#preparing .pr-failure').count())throw Error(await read('#preparing'));
      assert.deepEqual(errors,[]);
    };
    const storage=k=>p.evaluate(key=>localStorage.getItem(key),k);
    const mixKey='pokerlab.practice.frequency.v1.local',actionKey='pokerlab.practice.v2.local';
    const close=(v,w,t=.000051)=>assert.ok(Math.abs(v-w)<t,v+' != '+w);
    const percent=s=>Number(s.replace(/[<>%]/g,''))/100;
    const shot=async(name,width=1360)=>{
      await p.setViewportSize({width,height:width<600?844:920});
      assert.deepEqual(await p.evaluate(()=>[document.documentElement,...document.querySelectorAll('#question,#feedback,.pr-mix-field,.pr-result,.pr-mix-values')].filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.id||el.className)),[]);
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'practice-mix-'+name+'.png'),fullPage:true,animations:'disabled'});
    };
    const identity=()=>p.locator('.pr-table').evaluate(e=>[Number(e.dataset.node),e.dataset.hand,e.querySelector('.pr-board').textContent]);
    const input=i=>p.locator('[data-frequency="'+i+'"]');
    async function question(street){
      await wait('#mix-submit');
      await Promise.all(pending);
      assert.equal(await p.getAttribute('[data-exercise=frequency]','aria-pressed'),'true');
      assert.equal(await p.locator('[data-mix-result],[data-result],[data-loss],[data-answer],#study-spot,#advance,.pr-reason,[data-retry-compare]').count(),0);
      assert.equal(await p.locator('.pr-back').count(),2);
      assert.equal(await p.locator('.pr-board .pr-card:not(.pr-slot)').count(),street);
      assert.equal(await p.isDisabled('#mix-submit'),true);
      assert.doesNotMatch(await read('#feedback'),/求解策略 EV|最高 EV|频率偏差|策略会混用/);
      const [id,combo,board]=await identity();
      const job=jobs.findLast(({result})=>result.nodes[id]?.board.map(c=>(c[0]==='T'?'10':c[0])+({s:'♠',d:'♦',c:'♣',h:'♥'})[c[1]]).join('')===board&&result.nodes[id].combos.some(x=>x.combo===combo));
      assert.ok(job,'no matching solved job '+board);
      const node=job.result.nodes[id],hand=node.combos.find(x=>x.combo===combo);
      assert.ok(hand.reach>1e-8&&!hand.locked);
      assert.equal(await p.locator('[data-frequency]').count(),node.actions.length);
      assert.ok(await p.locator('[data-frequency]').evaluateAll(items=>items.every(e=>e.value==='')));
      return {node,hand,job};
    }
    async function check(q,weights,paid=0,current=true){
      const {node,hand}=q;
      const sum=weights.reduce((a,b)=>a+b,0);
      close(sum,1,1e-10);
      const dot=ps=>ps.reduce((s,w,i)=>s+w*hand.action_ev[i],0);
      const mine=dot(weights),solver=dot(hand.strategy),top=Math.max(...hand.action_ev),loss=top-mine;
      close(solver,hand.ev);
      const deviation=hand.strategy.reduce((s,v,i)=>s+Math.abs(v-weights[i]),0)/2;
      assert.ok(await p.isEnabled('#mix-submit'));
      await click('#mix-submit');
      assert.equal(await p.locator('[data-frequency]').count(),0);
      assert.equal(await p.locator('[data-mix-result]').count(),node.actions.length);
      assert.doesNotMatch(await read('#feedback'),/正确|错误|需要复练/);
      const verifyRows=async now=>{
        const offset=now?paid:0;
        const label=await read('#pr-base');
        assert.ok(label.includes(now?'此刻 EV':'起点 EV'),label);
        assert.ok(label.includes('决策前底池 '+node.pot));
        if(paid){
          assert.ok(label.includes((now?'不计已投 ':'扣除已投 ')+paid));
          assert.equal(await p.getAttribute('#pr-ev-origin','aria-pressed'),String(now));
        }
        close(+await read('[data-mine-ev]'),mine+offset);
        close(+await read('[data-policy-ev]'),solver+offset);
        close(+await read('[data-top-ev]'),top+offset);
        close(+await read('[data-loss]'),loss);
        close(percent(await read('[data-ratio]')),loss/node.pot,.00011);
        close(parseFloat(await read('[data-deviation]')),100*deviation,.0051);
        for(const [i,v] of hand.action_ev.entries()){
          const [,share,target,value]=await p.locator('[data-mix-result="'+i+'"] > *').allInnerTexts();
          close(percent(share),weights[i],.00011);
          close(percent(target),hand.strategy[i],.00011);
          close(+value,v+offset);
          if(now&&node.actions[i].label==='Fold')assert.equal(value,'0');
        }
      };
      await verifyRows(current);
      assert.equal(await p.locator('#pr-ev-origin').count(),paid?1:0);
      if(paid){
        await click('#pr-ev-origin');
        await verifyRows(!current);
        await click('#pr-ev-origin');
        await verifyRows(current);
      }
      return {mine,solver,loss,deviation};
    }
    await p.goto(base+'/practice');
    await wait('[data-answer]');
    assert.equal(await p.getAttribute('[data-exercise=action]','aria-pressed'),'true');
    const first=await identity();
    await click('[data-exercise=frequency]');
    await question(5);
    assert.deepEqual(await identity(),first);
    await click('[data-exercise=action]');
    assert.deepEqual(await identity(),first);
    await click('[data-answer="0"]');
    await wait('[data-result]');
    const ordinary=await storage(actionKey);
    assert.ok(ordinary);
    await click('[data-exercise=frequency]');
    await question(5);
    assert.notDeepEqual(await identity(),first);
    await p.click('#practice-settings');
    await p.selectOption('#entry','first');
    await question(5);
    await p.selectOption('#difficulty','advanced');
    const deep=await question(5);
    assert.ok(deep.node.actions.length>=3);
    assert.equal(deep.node.id,0);
    const blind=await identity();
    for(const invalid of ['101','-1','0.001']){
      await input(0).fill(invalid);
      assert.equal(await input(0).getAttribute('aria-invalid'),'true');
      assert.ok(await p.isDisabled('#mix-submit'));
    }
    await click('#mix-clear');
    await p.locator('[data-fraction="1"]').press('ArrowRight');
    assert.equal(await input(1).inputValue(),'0.01');
    await input(1).fill('90');
    await input(0).fill('10.01');
    assert.match(await read('#mix-total'),/超出 0.01%/);
    assert.ok(await p.isDisabled('#mix-submit'));
    assert.ok(await p.isDisabled('[data-remaining="2"]'));
    await click('#mix-even');
    assert.ok(await p.isEnabled('#mix-submit'));
    await click('#mix-clear');
    assert.ok(await p.isDisabled('#mix-submit'));
    await input(0).fill('25.25');
    await input(1).fill('33.15');
    assert.match(await read('#mix-total'),/还差 41.6%/);
    await click('[data-remaining="2"]');
    assert.equal(await input(2).inputValue(),'41.6');
    assert.equal(await p.inputValue('[data-fraction="0"]'),'25.25');
    await shot('question');await shot('phone-question',390);await shot('narrow',320);
    const result=await check(deep,deep.node.actions.map((_,i)=>[.2525,.3315,.416][i]||0));
    assert.equal(await p.locator('[data-retry-compare]').count(),0);
    assert.deepEqual(await identity(),blind,'no action should be taken without choosing to sample');
    assert.equal(await storage(actionKey),ordinary);
    const scored=JSON.parse(await storage(mixKey));
    assert.deepEqual(scored.missed,[]);
    assert.equal(scored.attempted.length,1);
    close(scored.deviation,result.deviation,1e-10);close(scored.total,result.loss,1e-10);
    close(scored.ratios,result.loss/deep.node.pot,1e-10);
    await shot('phone-review',390);
    assert.ok(await p.evaluate(()=>{
      const recap=document.querySelector('.pr-recap').getBoundingClientRect();
      const result=document.querySelector('.pr-results').getBoundingClientRect();
      return recap.height>0&&recap.top>=0&&result.bottom<=innerHeight;
    }),'the phone view should show both the cards and comparison');
    await shot('review');
    await click('#review-session');
    await p.selectOption('#decisions [aria-label="复盘顺序"]','recent');
    const latest=p.locator('#decisions .dv-row').first();
    close(+(await latest.locator('[data-your-ev]').innerText()),result.mine,.000051);
    assert.match(await latest.locator('summary').innerText(),/混合/);
    await latest.locator('[data-repeat]').click();
    const weights=p.locator('#decisions input');
    assert.equal(await weights.count(),deep.node.actions.length);
    await weights.first().fill('75.5');
    await click('#decisions form button');
    assert.equal(await p.locator('#decisions [data-repeat-ev]').count(),0);
    await weights.nth(1).fill('24.5');
    await click('#decisions form button');
    const values=deep.hand.action_ev;
    close(+(await read('#decisions [data-repeat-ev]')),.755*values[0]+.245*values[1],.000051);
    await p.keyboard.press('Escape');
    const report=await read('#session-stats');
    await click('#retry');
    const retry=await question(5);
    assert.deepEqual(await identity(),blind);
    await click('[data-remaining="0"]');
    const second=await check(retry,retry.node.actions.map((_,i)=>+(i===0)));
    const change=async s=>parseFloat((await read(s)).replace('−','-'));
    close(await change('[data-retry-ev]'),second.mine-result.mine);
    close(await change('[data-retry-deviation]'),100*(second.deviation-result.deviation),.0051);
    await shot('retry',320);await shot('retry-wide');
    assert.deepEqual(JSON.parse(await storage(mixKey)),scored);
    assert.equal(await read('#session-stats'),report);
    await p.reload();
    await question(5);
    assert.equal(await read('#session-stats'),report);
    assert.equal(await storage(actionKey),ordinary);
    await p.click('#practice-settings');
    await p.selectOption('#entry','respond');
    const facing=await question(5);
    const fold=facing.node.actions.findIndex(a=>a.label==='Fold');
    assert.ok(fold>=0);
    await click('[data-remaining="'+fold+'"]');
    await check(facing,facing.node.actions.map((_,i)=>+(i===fold)));
    assert.equal(await p.locator('[data-retry-compare]').count(),0);
    const beforeDraw=await storage(mixKey);
    await click('#advance');
    assert.match(await read('#pr-finish'),/抽到 弃牌/);
    assert.equal(await p.locator('#advance').count(),0);
    assert.equal(await storage(mixKey),beforeDraw);
    await p.selectOption('#entry','first');
    await question(5);
    await click('#pick-board');await click('[data-source=fixed]');
    await p.fill('#board-input','As Ks Qs Js Ts');
    await click('#board-apply');
    const chop=await question(5);
    await click('#mix-even');
    const portion=await p.locator('[data-frequency]').evaluateAll(items=>items.map(e=>+e.value/100));
    await check(chop,portion);
    assert.match(await read('.pr-reason'),/平分底池/);
    assert.match(await read('.pr-summary'),/不计分|未计分/);
    assert.equal(await storage(mixKey),beforeDraw);
    await shot('chop');
    for(const street of [4,3]){
      await p.goto(base+'/practice?mode=frequency&street='+street);
      const q=await question(street);
      await click('#mix-even');
      const shares=await p.locator('[data-frequency]').evaluateAll(items=>items.map(e=>+e.value/100));
      await check(q,shares);
    }
    // A sampled action is committed once. The next decision has the same
    // cards, fresh hidden inputs and a genuine projection of the original job.
    await p.click('#practice-settings');
    await p.selectOption('#entry','respond');
    const wager=await question(3);
    const call=wager.node.actions.findIndex(a=>a.label.startsWith('Call '));
    assert.ok(call>=0);
    await input(call).fill('70');
    await click('[data-remaining="'+wager.node.actions.findIndex(a=>a.label==='Fold')+'"]');
    await check(wager,wager.node.actions.map((_,i)=>i===call?0.7:0.3));
    const recorded=await storage(mixKey);
    await p.evaluate(()=>{
      let first=true;
      Math.random=()=>{const draw=first?0.5:0;first=false;return draw;};
    });
    await click('#advance');
    const next=await question(4);
    assert.equal(await storage(mixKey),recorded);
    assert.equal(views.length,1);
    assert.equal(next.hand.combo,wager.hand.combo);
    assert.deepEqual(next.node.board.slice(0,3),wager.node.board);
    assert.equal(next.node.actor,wager.node.actor);
    assert.equal(next.job.result.iterations,wager.job.result.iterations);
    assert.deepEqual(next.job.result.nodes[0].combos,wager.job.result.nodes[0].combos);
    await click('#mix-even');
    assert.equal(wager.node.actions[call].to,70);
    const turnShares=await p.locator('[data-frequency]').evaluateAll(items=>items.map(e=>+e.value/100));
    await check(next,turnShares,70);
    assert.equal(await p.locator('#pr-ev-origin').count(),1);
    await shot('turn');
    await shot('turn-phone',320);
    const afterTurn=await storage(mixKey);
    await click('#pr-ev-origin');await click('#retry');
    const repeated=await question(4);
    assert.deepEqual(repeated.hand,next.hand);
    await click('#mix-even');
    await check(repeated,turnShares,70,false);
    assert.equal(await read('[data-retry-ev]'),'不变');
    assert.equal(await read('[data-retry-deviation]'),'不变');
    assert.equal(await storage(mixKey),afterTurn);
    await p.setViewportSize({width:1360,height:920});
    assert.equal(await storage(actionKey),ordinary);
    await click('#restart');await click('#restart-dialog [value=clear]');
    await question(3);
    assert.equal(await storage(mixKey),null);
    assert.equal(await storage(actionKey),null);
    assert.match(await read('#session-stats'),/频率首答\s*0/);
    assert.deepEqual(errors,[]);
    console.log('PASS postflop frequency drill',JSON.stringify({jobs:jobs.length-views.length,views:views.length,
      actions:deep.node.actions.length,reference:deep.hand.strategy,...result}));
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
