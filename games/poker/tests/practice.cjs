// Run from the repository root with the environment used by tests/browser.cjs.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {mkdir,stat}=require('node:fs/promises');
const path=require('node:path');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,args:['--disable-background-networking']});
    const context=await browser.newContext({viewport:{width:1360,height:920}});
    context.setDefaultTimeout(14000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      // For local asset iteration only. All API calls still use the binary.
      await context.route(/\/(?:practice|lab|(?:practice|lab|styles|session|range-view)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],jobs=[],views=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    const p=await context.newPage();
    // Reading the API response is independent of the page rendering it.
    // Finish those reads before comparing results or closing the browser.
    const pending=new Set();
    async function observe(r){
      if(!r.url().startsWith(url+'/api/jobs/'))return;
      if(r.url().endsWith('/view')&&r.ok()){
        const {result}=await r.json();views.push(result);jobs.push(result);return;
      }
      if(r.request().method()!=='GET')return;
      const data=await r.json();
      if(data.status==='done')jobs.push(data.result);
    }
    p.on('response',r=>{
      const task=observe(r).catch(err=>errors.push(String(err)));
      pending.add(task);
      task.then(()=>pending.delete(task));
    });
    await p.addInitScript(()=>{Math.random=()=>0;});
    const shot=async(name,page=p)=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await page.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true,animations:'disabled'});
    };
    async function width(page,w){
      await page.setViewportSize({width:w,height:890});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),w);
      assert.ok(await page.evaluate(()=>['question','feedback'].every(id=>{
        const e=document.getElementById(id);
        return e.scrollWidth<=e.clientWidth+1;
      })));
      assert.ok(await page.evaluate(()=>{
        const rect=name=>document.querySelector('.pr-'+name).getBoundingClientRect();
        return rect('opponent').bottom<rect('middle').top&&rect('hero').top>rect('middle').bottom;
      }),'seat chips must not overlap the board at '+w);
    }
    async function decision(street){
      await p.waitForSelector('[data-answer]:visible, #preparing button:visible, #pr-alert:not(:empty):visible, #pr-finish:not(:empty):visible');
      if(await p.isVisible('#pr-alert:not(:empty)'))throw Error(await p.innerText('#pr-alert'));
      if(await p.isVisible('#pr-finish:not(:empty)'))throw Error(await p.innerText('#pr-finish'));
      if(await p.isVisible('#preparing button'))throw Error(await p.innerText('#preparing'));
      assert.equal(await p.locator('.pr-board .pr-card:not(.pr-slot)').count(),street);
      assert.equal(await p.locator('.pr-hero .pr-pocket .pr-card').count(),2);
      assert.equal(await p.locator('.pr-back').count(),2);
      assert.equal(await p.locator('[data-result],[data-loss],#study-spot').count(),0);
      const id=+await p.getAttribute('.pr-table','data-node');
      const combo=await p.getAttribute('.pr-table','data-hand');
      const board=(await p.innerText('.pr-board')).replaceAll(/\s/g,'');
      await Promise.all(pending);
      assert.deepEqual(errors,[]);
      const expected=jobs.findLast(r=>r.nodes[id]?.board.map(c=>c[0].replace('T','10')+({s:'♠',c:'♣',d:'♦',h:'♥'})[c[1]]).join('')===board);
      assert.ok(expected,'practice must come from a solved job');
      const node=expected.nodes[id];
      const row=node.combos.find(c=>c.combo===combo);
      assert.ok(row.reach>0&&!row.locked&&row.action_ev.every(Number.isFinite));
      assert.equal(await p.locator('[data-answer]').count(),node.actions.length);
      return {node,row,result:expected};
    }
    async function answer({row,node,result},best,page=p,keepRoot=false){
      // At an unopened street both players have contributed equally. Facing
      // a wager, the solver's fold EV gives the actor's exact sunk cost.
      const fold=node.actions.findIndex(a=>a.label==='Fold');
      const paid=fold>=0?-row.action_ev[fold]:result?(node.pot-result.nodes[0].pot)/2:0;
      const top=Math.max(...row.action_ev),worst=Math.min(...row.action_ev);
      const choice=typeof best==='number'?best:row.action_ev.indexOf(best?top:worst);
      await page.click(`[data-answer="${choice}"]`);
      assert.equal(await page.locator('[data-result]').count(),node.actions.length);
      assert.equal(+await page.getAttribute('.pr-result.is-choice','data-result'),choice);
      const winners=await page.locator('.pr-result.is-best>span:first-child').evaluateAll(
        rows=>rows.map(el=>el.firstChild.textContent));
      assert.deepEqual(await page.locator('.pr-result.is-best').evaluateAll(rows=>rows.map(el=>+el.dataset.result)),
        row.action_ev.flatMap((v,i)=>v===top?[i]:[]));
      assert.equal(await page.innerText('[data-best-action]'),winners.join(' / '));
      const common=row.strategy.indexOf(Math.max(...row.strategy));
      assert.equal(+await page.getAttribute('[data-result]:has([data-policy-main])','data-result'),common);
      assert.equal(+await page.getAttribute('[data-result]:has([data-choice-share])','data-result'),choice);
      const loss=top-row.action_ev[choice];
      assert.ok(Math.abs(Number(await page.innerText('[data-loss]'))-loss)<.000051);
      if(keepRoot){
        // An explicit basis choice survives an opponent action without
        // changing the amount already paid or how the next play is graded.
        assert.equal(await page.getAttribute('#pr-ev-origin','aria-pressed'),'false');
        for(const [i,ev] of row.action_ev.entries()){
          assert.ok(Math.abs(+await page.innerText('[data-result="'+i+'"] b')-ev)<.000051);
        }
        await page.click('#pr-ev-origin');
        assert.equal(await page.getAttribute('#pr-ev-origin','aria-pressed'),'true');
        assert.ok(Math.abs(Number(await page.innerText('[data-loss]'))-loss)<.000051);
      }
      const percent=(await page.innerText('[data-ratio]')).replace(/[<>%]/g,'');
      assert.ok(Math.abs(Number(percent)-loss*100/node.pot)<.011);
      for(const [i,ev] of row.action_ev.entries()){
        const result=page.locator(`[data-result="${i}"]`);
        const values=await result.locator(':scope > *').allInnerTexts();
        assert.equal((await result.getAttribute('class')).includes('is-best'),ev===top);
        assert.equal(values[0].includes('最高'),ev===top);
        assert.equal(values[0].includes('你选的'),i===choice);
        assert.ok(Math.abs(+values[1].replace(/[<>%]/g,'')-row.strategy[i]*100)<.011);
        assert.ok(Math.abs(+values[2]-(ev+paid))<.000051);
        assert.ok(Math.abs(+values[3]-(top-ev))<.000051);
      }
      assert.ok((await page.innerText('.pr-reason')).length>8);
    }
    await p.goto(url+'/practice');
    let first=await decision(5);
    async function checkPanels(){
      const layout=await p.evaluate(()=>{
        const [table,feedback]=['question','feedback'].map(id=>document.getElementById(id).getBoundingClientRect());
        const cards=[...document.querySelectorAll('#question .pr-pocket .pr-card')];
        return {
          aligned:Math.abs(table.bottom-feedback.bottom)<1&&Math.abs(table.top-feedback.top)<1,
          contained:cards.length===4&&cards.every(c=>{
            const owner=c.closest('.pr-player').getBoundingClientRect(),face=c.getBoundingClientRect();
            return owner.top<=face.top&&owner.bottom>=face.bottom;
          })
        };
      });
      assert.deepEqual(layout,{aligned:true,contained:true});
    }
    await checkPanels();
    await shot('before');
    await width(p,360);await shot('phone-before');await width(p,1360);
    await answer(first,false);
    await checkPanels();
    await shot('after');
    await width(p,360);await shot('phone-after');await width(p,1360);
    for(let i=0;i<6&&!await p.isEnabled('#mistakes');i++){
      await p.click('#next');
      first=await decision(5);
      await answer(first,false);
    }
    assert.ok(await p.isEnabled('#mistakes'),'clearly inferior EV should queue a repeat');
    const stats=await p.innerText('#session-stats');
    const slot='pokerlab.practice.v2.local';
    const read=async page=>page.evaluate(k=>JSON.parse(localStorage.getItem(k)),slot);
    const progress=await read(p);
    assert.deepEqual(Object.keys(progress).sort(),['attempted','hits','missed','ratios','reviewLosses','total']);
    assert.equal(progress.missed.length,1);
    assert.deepEqual(Object.keys(progress.reviewLosses),progress.missed);
    assert.ok(progress.reviewLosses[progress.missed[0]]>.005);
    assert.ok(progress.missed[0].endsWith('/'+first.node.id+'/'+first.row.combo));
    const avg=await p.innerText('#session-stats [data-average-loss]');
    assert.match(stats,/平均 EV 损失（占底池）/);
    assert.ok(Math.abs(parseFloat(avg.replace(/[<>]/g,''))-100*progress.ratios/progress.attempted.length)<=.011);
    await p.click('#retry');
    const retry=await decision(5);
    assert.equal(retry.row.combo,first.row.combo);
    await answer(retry,true);
    assert.match(await p.innerText('[data-retry-note]'),/原错题已保留/);
    assert.deepEqual(await read(p),progress,'seeing the solution must not clear a missed hand');
    await p.click('#retry');
    await answer(await decision(5),false);
    assert.deepEqual(await read(p),progress,'exploring an alternative is ungraded');
    assert.ok(progress.attempted.every(id=>/^[345]\/(basic|advanced)\/[0-4]\/\d+\/(?:[2-9TJQKA][shdc]){2}$/.test(id)));
    await p.reload();
    const start=await decision(5);
    assert.equal(await p.innerText('#session-stats'),stats);
    const prior=jobs.length;
    await p.click('#mistakes');
    const restored=await decision(5);
    const sameBoard=start.node.board.join('')===first.node.board.join('');
    assert.equal(jobs.length,prior+(sameBoard?0:1),'reuse only the matching basic river game');
    assert.deepEqual(restored.node.board,first.node.board);
    assert.equal(restored.node.id,first.node.id);
    assert.equal(restored.row.combo,first.row.combo);
    assert.deepEqual(restored.row.action_ev,first.row.action_ev);
    await answer(first,true);
    assert.equal(await p.innerText('#session-stats'),stats,'retries must not inflate first-attempt stats');
    assert.ok(await p.isDisabled('#mistakes'));
    const reopened=await context.newPage();
    await reopened.goto(url+'/practice');
    await reopened.waitForSelector('[data-answer]');
    assert.equal(await reopened.innerText('#session-stats'),stats);
    assert.ok(await reopened.isDisabled('#mistakes'));
    await reopened.close();
    const beforeLab=await read(p);
    const open=context.waitForEvent('page');
    await p.click('#study-spot');
    const lab=await open;
    await lab.waitForSelector('#browser:visible,#problem:visible');
    if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
    assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),first.row.combo);
    assert.match(await lab.innerText('#result-label'),/未保留检查点/);
    assert.ok(await lab.isHidden('#continue-checkpoint'));
    await lab.evaluate(()=>{Math.random=()=>0;});
    await lab.click('#test-here');
    const which=await lab.getAttribute('.pr-table','data-hand');
    await answer({node:first.node,row:first.node.combos.find(c=>c.combo===which)},true,lab);
    await shot('lab-drill',lab);
    await lab.click('#retry');assert.equal(await lab.locator('[data-result]').count(),0);
    await lab.click('#close');
    const excluded=await lab.evaluate(()=>{
      const c={combo:'AsKs',ev:12,reach:1,action_ev:[7,17],strategy:[.5,.5]};
      return [{locked:true},{reach:0},{action_ev:[null,null]},{ev:null},{action_ev:[7]}].map(v=>riverPractice.eligible({...c,...v}));
    });
    assert.deepEqual(excluded,[false,false,false,false,false]);
    // Analytic river benchmark. The bluff mixes with a check. A one-iteration
    // result is informative but cannot grade a user, and locked rows are skipped.
    const model={board:['Ac','Ah','Kc','Kd','2d'],oop:['AsAd','3c4c'],ip:['KsKh'],
      pot:100,stack:100,bets:[100],iterations:2000,algorithm:'dcfr'};
    const solveLab=request=>lab.evaluate(async config=>{
      const {doc}=await calculate(config,'');
      showResult(doc);
      Math.random=()=>.99;
      return doc.result.nodes[0];
    },request);
    const mixed=await solveLab(model);
    await lab.click('#test-here');
    assert.equal(await lab.getAttribute('.pr-table','data-hand'),'3c4c');
    await answer({node:mixed,row:mixed.combos.find(c=>c.combo==='3c4c')},false,lab);
    assert.match(await lab.innerText('.pr-summary'),/混合策略/);
    await lab.click('#close');
    // Four aces win the existing pot either way when IP always checks
    // back or folds. Both rows are best, only one is the player's choice.
    const tied=await solveLab({...model,oop:['AsAd'],locks:mixed.actions.map(a=>({
      node:a.child,combo:'KsKh',strategy:[1,0]
    }))});
    assert.deepEqual(tied.combos[0].action_ev,[model.pot,model.pot]);
    await lab.click('#test-here');
    await answer({node:tied,row:tied.combos[0]},0,lab);
    assert.equal(await lab.locator('[data-result].is-best').count(),2);
    await lab.click('#close');
    // With 200 rounds the global gap is already small, but the two material
    // actions of this particular bluff are still separated by >0.5% pot.
    // Neither the highest-EV action nor the runner-up can affect the score.
    const unresolved=await solveLab({...model,iterations:200});
    const bluff=unresolved.combos.find(c=>c.combo==='3c4c');
    assert.ok(bluff.strategy.every(v=>v>=.01));
    assert.ok(Math.abs(bluff.action_ev[0]-bluff.action_ev[1])>.005*unresolved.pot);
    await lab.click('#test-here');
    for(const best of [true,false]){
      assert.ok(await lab.isVisible('.pr-compare'));
      await answer({node:unresolved,row:bluff},best,lab);
      assert.match(await lab.innerText('.pr-summary'),/仅供比较/);
      assert.match(await lab.innerText('.pr-reason'),/所有选项均不计成绩/);
      assert.equal(await lab.locator('.pr-stats b').first().innerText(),'0');
      if(best)await lab.click('#retry');
    }
    if(process.env.SHOTS)await lab.screenshot({path:path.join(process.env.SHOTS,'practice-unresolved.png'),animations:'disabled'});
    await lab.click('#close');
    await solveLab({...model,iterations:1});
    await lab.click('#test-here');
    await lab.click('[data-answer="0"]');
    assert.match(await lab.innerText('.pr-reason'),/不计成绩/);
    assert.equal(await lab.locator('.pr-stats b').first().innerText(),'0');
    await lab.click('#close');
    await solveLab({...model,iterations:55,locks:model.oop.map(combo=>({node:0,combo,strategy:[.6,.4]}))});
    assert.ok(await lab.isDisabled('#test-here'));
    await lab.close();
    assert.deepEqual(await read(p),beforeLab,'lab sessions may not be persisted');
    await p.bringToFront();
    await p.evaluate(()=>{Math.random=()=>.86;});
    await p.click('#practice-settings');
    for(const [street,mode] of [[5,'advanced'],[4,'advanced'],[4,'basic'],[3,'basic'],[3,'advanced']]){
      if(mode!==await p.inputValue('#difficulty'))await p.selectOption('#difficulty',mode);
      else await p.click(`[data-street="${street}"]`);
      const spot=await decision(street);
      if(street===5)await shot('advanced');
      await answer(spot,true);
      for(const w of [320,375,420,520,740,768,900,940,1024,1360])await width(p,w);
      if(street===5){
        assert.notEqual(spot.node.id,0);
        const child=context.waitForEvent('page');
        await p.click('#study-spot');
        const verified=await child;
        await verified.waitForSelector('#range-hand [data-suit]');
        assert.equal(await verified.evaluate(()=>route.at(-1).id),spot.node.id);
        assert.equal(await verified.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),spot.row.combo);
        await verified.close();
        await p.bringToFront();
      }
      if(street===5)await shot('advanced-reveal');
    }
    await p.click('#restart');await p.click('#restart-dialog [value=clear]');
    await decision(3);
    assert.equal(await p.innerText('#session-stats b:first-child >> nth=0'),'0');
    assert.equal(await read(p),null);
    // Actual flop check/check, turn check/check, river showdown from a single
    // saved policy. New public cards never appear before their street starts.
    await p.reload();const cash=await decision(5);
    await answer(cash,1);await p.click('#advance');
    await p.waitForSelector('#pr-finish:not(:empty), #pr-alert:not(:empty)');
    assert.match(await p.innerText('#pr-finish'),/对手弃牌.+50 已退回/);
    assert.equal(await p.locator('.pr-back').count(),2);
    assert.equal(await p.innerText('.pr-pot b'),'100');
    assert.equal(await p.innerText('.pr-hero .pr-player>div:last-of-type>b'),'260');
    await p.click('#practice-settings');
    await p.selectOption('#entry','first');await decision(5);
    await p.click('[data-street="3"]');
    const opening=await decision(3);
    assert.equal(opening.node.id,0);
    assert.deepEqual(opening.result.export_runout,[]);
    assert.ok(opening.result.nodes.length>1&&opening.result.nodes.every(n=>n.board.length===3));
    assert.ok(opening.result.nodes.some(n=>n.actions.some(a=>a.needs_card)));
    assert.ok(opening.result.nodes.some(n=>n.actions.some(a=>a.label==='Call 70')));
    async function continueWith(spot,index,length,switchToRoot=false){
      const oldViews=views.length;
      await answer(spot,index);
      if(switchToRoot)await p.click('#pr-ev-origin');
      await p.click('#advance');
      const next=await decision(length);
      assert.equal(next.node.actor,spot.node.actor);
      assert.equal(next.row.combo,spot.row.combo);
      assert.deepEqual(next.node.board.slice(0,spot.node.board.length),spot.node.board);
      assert.equal(next.result.iterations,spot.result.iterations);
      assert.equal(next.result.gap,spot.result.gap);
      assert.deepEqual(next.result.nodes[0].combos,spot.result.nodes[0].combos);
      assert.equal(views.length,oldViews+length-spot.node.board.length);
      assert.ok(next.result.nodes.every(n=>n.board.length<=length));
      assert.equal(new Set([...next.node.board,...next.row.combo.match(/../g)]).size,length+2);
      return next;
    }
    const turn=await continueWith(opening,0,4);
    assert.equal(turn.node.pot,100);
    const river=await continueWith(turn,0,5);
    assert.equal(river.node.pot,100);
    await shot('same-hand-river');
    await answer(river,0);await p.click('#advance');
    await p.waitForSelector('#pr-finish:not(:empty), #pr-alert:not(:empty)');
    assert.match(await p.innerText('#pr-finish'),/摊牌/);
    assert.equal(await p.locator('.pr-back').count(),0);
    assert.match(await p.innerText('.pr-pot'),/已分配/);
    const balance=()=>p.locator('.pr-seat .pr-player>div:last-of-type>b').evaluateAll(els=>els.map(e=>Number(e.textContent)));
    assert.deepEqual(await balance(),[140,240]);
    assert.match((await p.innerText('.pr-opponent .pr-pocket')).replaceAll(/\s/g,''),/^J♠10♠$/);
    await shot('showdown');
    // Enter a facing-bet decision directly, call, verify chip accounting,
    // then reopen the exact projected node in the full range viewer.
    await p.selectOption('#entry','respond');await decision(3);
    await p.setViewportSize({width:320,height:640});
    await p.click('[data-answer="0"]');
    assert.ok(await p.evaluate(()=>{
      const recap=document.querySelector('.pr-recap').getBoundingClientRect();
      const results=document.querySelector('.pr-results').getBoundingClientRect();
      return recap.height>0&&recap.top>=0&&results.bottom<=innerHeight&&document.documentElement.scrollWidth<=innerWidth;
    }),'phone players should see their hole cards and EV table together after answering');
    await p.setViewportSize({width:1360,height:920});
    assert.equal(await p.locator('#advance').count(),0);
    // First board and facing node, last available combo (K♠J♠).
    await p.evaluate(()=>{const picks=[0,0,.999];Math.random=()=>picks.shift()??0;});
    await p.click('#next');
    const facing=await decision(3);
    assert.equal(facing.row.combo,'KsJs');
    assert.equal(facing.node.actions[1].label,'Call 70');
    assert.equal(facing.node.pot,170);
    assert.match(await p.innerText('.pr-price'),/70/);
    await width(p,360);await shot('facing-mobile');await width(p,1360);await shot('facing');
    const paid=await continueWith(facing,1,4);
    assert.equal(paid.node.pot,240);
    assert.equal(await p.locator('.pr-out').count(),0);
    for(const seat of ['hero','opponent'])assert.equal(await p.innerText('.pr-'+seat+' .pr-player>div:last-of-type>b'),'70');
    assert.notEqual(paid.node.source_id,paid.node.id);
    await answer(paid,false);await shot('turn-after-call');
    // The opponent's conditional weights use earlier betting frequencies
    // after removing hero and board blockers. Aggregate node reach is wrong.
    const blocked=new Set([...paid.node.board,...paid.row.combo.match(/../g)]);
    const betting=paid.result.nodes[1];
    assert.equal(betting.actions[1].label,'Bet 70');
    const hands=betting.combos.filter(c=>c.strategy[1]>0&&!c.combo.match(/../g).some(card=>blocked.has(card)));
    const total=hands.reduce((sum,c)=>sum+c.strategy[1],0);
    await p.click('.pr-posterior summary');
    assert.equal(await p.locator('[data-holding]').count(),hands.length);
    for(const c of hands){
      const shown=await p.innerText('[data-holding="'+c.combo+'"]>span');
      assert.ok(Math.abs(+shown.replace(/[<>%]/g,'')-100*c.strategy[1]/total)<.011);
    }
    await shot('conditional-range');
    const popup=context.waitForEvent('page');
    await p.click('#study-spot');
    const projected=await popup;
    await projected.waitForSelector('#range-hand [data-suit],#problem:visible');
    if(await projected.isVisible('#problem'))throw Error(await projected.innerText('#problem'));
    assert.equal(await projected.evaluate(()=>route.at(-1).id),paid.node.id);
    assert.equal(await projected.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),paid.row.combo);
    // A projected practice hand must retain its original job. A refreshed
    // range configuration would discard the solve and the current action path.
    const original=await projected.inputValue('#job-id');
    assert.match(original,/^[a-f0-9]{32}$/);
    const post=[];
    projected.on('request',r=>{if(r.method()==='POST')post.push(new URL(r.url()).pathname);});
    const download=projected.waitForEvent('download');
    await projected.click('#download-checkpoint');
    const stored=await stat(await (await download).path());
    assert.equal(stored.size,await projected.evaluate(()=>downloadable.size));
    assert.ok(stored.size>16);
    await projected.click('#choose-line');
    const extra=['Qc','8d','Ah'].find(card=>!paid.node.board.includes(card));
    await projected.click('[data-card="'+extra+'"]');
    await projected.click('#board-apply');
    await projected.waitForSelector('#board-picker[open]',{state:'hidden'});
    if(await projected.isVisible('#problem'))throw Error(await projected.innerText('#problem'));
    const current=()=>projected.evaluate(()=>({
      board:nodes.get(route.at(-1).id).board,
      source:nodes.get(route.at(-1).id).source_id,
      runout:solved.request.export_runout,
      hand:rangeView.selection().exact
    }));
    const targetView={board:paid.node.board,source:paid.node.source_id,runout:[paid.node.board.at(-1),extra],hand:paid.row.combo};
    assert.deepEqual(await current(),targetView);
    const quota=projected.waitForResponse(r=>r.url().endsWith('/api/jobs/estimate'));
    await projected.click('#continue-checkpoint');
    const quoted=await quota;
    assert.deepEqual(quoted.request().postDataJSON(),await projected.evaluate(()=>downloadable.request));
    await projected.waitForSelector('#checkpoint-dialog[open]');
    assert.equal(+await projected.getAttribute('#resume-iterations','max'),Math.min(20000,paid.result.iterations+(await quoted.json()).max_iterations));
    const nextIteration=paid.result.iterations+1;
    await projected.fill('#resume-iterations',String(nextIteration));
    await projected.click('#resume-run');
    await projected.waitForFunction(n=>!busy&&(solved.result.iterations===n||!document.getElementById('problem').hidden),nextIteration);
    if(await projected.isVisible('#problem'))throw Error(await projected.innerText('#problem'));
    const resumed=await projected.inputValue('#job-id');
    assert.notEqual(original,resumed);
    assert.deepEqual(post,['/api/jobs/'+original+'/view','/api/jobs/estimate','/api/jobs/'+original+'/resume','/api/jobs/'+resumed+'/view']);
    assert.deepEqual(await current(),targetView);
    console.log('Practice projection retains the original checkpoint, selected holding and route after download, runout and resume.');
    await projected.evaluate(()=>editLock(0));
    assert.match(await projected.innerText('#lock-caption'),new RegExp('节点 '+paid.node.source_id+' '));
    await projected.close();await p.bringToFront();
    const history=await read(p);
    const target=history.missed.findIndex(k=>k.endsWith('/'+paid.node.source_id+'/'+paid.row.combo+'/'+paid.node.board.at(-1)));
    assert.ok(target>=0,'incorrect post-call decision should be replayable');
    await p.reload();await decision(5);
    await p.evaluate(n=>{Math.random=()=>n;},(target+.1)/history.missed.length);
    await p.click('#mistakes');
    const again=await decision(4);
    assert.deepEqual(again.node,paid.node);
    assert.deepEqual(again.row,paid.row);
    // A check can bring the action back on the same street. The turn bet
    // and all-in call share the original turn profile and draw no new view.
    await p.evaluate(()=>{const picks=[0,.999999999];Math.random=()=>picks.shift()??0;});
    const checkBet=await continueWith(again,0,4,true);
    assert.equal(checkBet.node.actions[1].label,'Call 70');
    assert.equal(checkBet.node.pot,310);
    await answer(checkBet,1,p,true);
    assert.match(await p.innerText('#advance'),/摊牌/);
    const beforeViews=views.length;
    await p.click('#advance');
    await p.waitForSelector('#pr-finish:not(:empty), #pr-alert:not(:empty)');
    assert.match(await p.innerText('#pr-finish'),/摊牌/);
    assert.equal(await p.locator('.pr-board .pr-card:not(.pr-slot)').count(),5);
    assert.equal(await p.innerText('.pr-pot b'),'380');
    assert.equal((await balance()).reduce((x,y)=>x+y,0),380);
    assert.equal(views.length,beforeViews);
    await p.evaluate(()=>{Math.random=()=>0;});
    // Preserve the old report separately. Old wrong answers can still be
    // reviewed, without crediting an already seen hand as a fresh success.
    const legacy='pokerlab.practice.v1.local';
    await p.evaluate(([k,v,data])=>{
      localStorage.removeItem(k);
      localStorage.setItem(v,JSON.stringify(data));
    },[slot,legacy,progress]);
    await p.reload();await decision(5);
    assert.ok(await p.isVisible('#previous-stats'));
    await p.click('#previous-stats summary');
    assert.equal(await p.locator('#previous-stats .pr-stats b').first().innerText(),String(progress.attempted.length));
    assert.equal(await p.locator('#session-stats b').first().innerText(),'0');
    await p.click('#mistakes');
    const previous=await decision(5);
    assert.equal(previous.row.combo,first.row.combo);
    await answer(previous,true);
    assert.deepEqual((await read(p)).attempted,[]);
    assert.deepEqual((await read(p)).missed,[]);
    assert.deepEqual(await p.evaluate(k=>JSON.parse(localStorage.getItem(k)),legacy),progress);
    await p.reload();await decision(5);
    assert.ok(await p.isDisabled('#mistakes'));
    await p.click('#restart');await p.click('#restart-dialog [value=clear]');
    // The native dialog dispatches close on the next task. Wait for its
    // handler to clear the previous session before inspecting a new deal.
    await p.waitForFunction(k=>document.querySelector('#previous-stats').hidden&&localStorage.getItem(k)===null,legacy);
    await decision(5);
    assert.ok(!await p.isVisible('#previous-stats'));
    assert.equal(await p.evaluate(k=>localStorage.getItem(k),legacy),null);
    // Never silently substitute a different hand if an old preset no longer matches.
    await p.evaluate(k=>{
      const id='5/basic/0/99999/AsAd';
      localStorage.setItem(k,JSON.stringify({attempted:[id],missed:[id],hits:0,total:4,ratios:.04}));
    },slot);
    await p.reload();await decision(5);
    await p.click('#mistakes');
    await p.waitForSelector('#preparing button');
    assert.match(await p.innerText('#preparing'),/不可用/);
    assert.ok(!await p.isVisible('[data-answer]'));
    assert.deepEqual((await read(p)).missed,[]);
    await Promise.all(pending);
    assert.deepEqual(errors,[]);
    console.log('Practice passed with live solver, '+(jobs.length-views.length)+' jobs and '+views.length+
      ' checkpoint views. Verified EV, conditional frequencies, all streets, payouts, retries, source locks, range study and widths.');
  }finally{
    await browser?.close();server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
