// Use the live river solver to create a small multi-action snapshot. Optionally
// replay an exported full-range snapshot too, without submitting a large tree.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {mkdir,readFile}=require('node:fs/promises');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const context=await browser.newContext({viewport:{width:1360,height:960},reducedMotion:'reduce'});
    context.setDefaultTimeout(9000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:practice|lab|(?:practice|lab|styles|session|range-view)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],posts=[];
    context.on('page',page=>page.on('pageerror',e=>errors.push(String(e))));
    const p=await context.newPage();
    p.on('request',r=>{if(r.method()==='POST')posts.push(r.url());});
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'target-'+name+'.png'),animations:'disabled'});
    };
    const fit=async width=>{
      await p.setViewportSize({width,height:width<500?844:960});
      assert.ok(await p.evaluate(()=>document.querySelector('#drill').scrollWidth<=document.querySelector('#drill').clientWidth+1));
    };
    const upload=async doc=>p.setInputFiles('#drill-file',{
      name:'exercise.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))
    });
    const load=async doc=>{
      await upload(doc);
      await p.waitForSelector('#drill-settings:visible,#drill-file-error:visible');
      assert.ok(await p.isHidden('#drill-file-error'),await p.textContent('#drill-file-error'));
      assert.ok(await p.isHidden('#feedback'));
      assert.equal(await p.locator('[data-result]').count(),0);
    };
    const selected=async(doc,actor,expected)=>{
      await p.waitForSelector('#drill [data-answer]:visible');
      const hand=await p.getAttribute('#drill .pr-table','data-hand');
      const node=doc.result.nodes[+await p.getAttribute('#drill .pr-table','data-node')];
      if(expected)assert.equal(hand,expected);
      assert.equal(node.actor,actor);
      assert.equal(await p.locator('#drill [data-result]').count(),0);
      assert.equal(await p.locator('#drill .pr-results,#drill .pr-responses,#drill .pr-posterior').count(),0);
      const row=node.combos.find(c=>c.combo===hand);
      assert.ok(row&&!row.locked&&row.reach>1e-8);
      assert.equal(await p.locator('[data-answer]').count(),node.actions.length);
      // The snapshot is net of prior commitments. The default exercise
      // shows values at this decision (including for random IP reraises).
      const fold=node.actions.findIndex(a=>a.label==='Fold');
      const paid=fold<0?(node.pot-doc.result.nodes[0].pot)/2:-row.action_ev[fold];
      assert.ok(Number.isSafeInteger(Math.round(paid))&&paid>=0&&Math.abs(paid-Math.round(paid))<1e-7);
      return {row,node,paid:Math.round(paid)};
    };
    const answer=async({row,node,paid},index)=>{
      await p.click('[data-answer="'+index+'"]');
      const best=Math.max(...row.action_ev);
      const verify=async offset=>{
        for(const [i,ev] of row.action_ev.entries()){
          const line=p.locator('[data-result="'+i+'"]');
          const shown=Number(await line.locator('b').innerText());
          assert.ok(Math.abs(shown-(ev+offset))<.000051,
            'node '+node.id+' '+node.actions[i].label+' shows '+shown+' expected '+ev+' + '+offset);
          assert.equal(await line.evaluate(l=>l.classList.contains('is-best')),ev===best);
        }
        assert.ok(Math.abs(+await p.innerText('[data-loss]')-(best-row.action_ev[index]))<.000051);
      };
      await verify(paid);
      if(paid){
        assert.equal(await p.getAttribute('#pr-ev-origin','aria-pressed'),'true');
        await p.click('#pr-ev-origin');await verify(0);
        await p.click('#pr-ev-origin');await verify(paid);
      }
    };
    const request={board:['Js','8h','4c','5s','Qd'],pot:29,stack:187,min_bet:2,
      oop:['AsKs','KdAd','AcKc','AhKh','AsAd','QsQh'],ip:['9hTc','Qs9s'],
      bets:[33,75],raises:[70],max_raises:1,iterations:1500,algorithm:'dcfr',
      locks:[{node:0,combo:'AhKh',strategy:[1,0,0]}]};
    async function solve(request){
      const started=await context.request.post(url+'/api/jobs',{data:request});
      assert.equal(started.status(),202);
      const {id}=await started.json();
      let job;
      for(let i=0;i<160;i++){
        job=await (await context.request.get(url+'/api/jobs/'+id)).json();
        if(['done','error','cancelled'].includes(job.status))break;
        await new Promise(r=>setTimeout(r,50));
      }
      assert.equal(job?.status,'done',job?.error);
      return {format:'pokerlab-snapshot-v1',request,result:job.result};
    }
    const expanded=await solve(request);
    const doc=await solve({...request,raises:[],max_raises:0});
    const storage=()=>p.evaluate(()=>({...localStorage}));
    await p.goto(url+'/lab#drill');
    const before=await storage();
    await p.waitForSelector('#drill-import:visible');
    const bundled=await (await context.request.get(url+'/examples/hj-btn.json')).json();
    assert.equal(bundled.result.iterations,200);
    assert.equal(bundled.result.node_count,255790);
    assert.equal(bundled.result.nodes[0].pot,29);
    assert.deepEqual([bundled.request.oop.length,bundled.request.ip.length],[99,149]);
    assert.deepEqual(bundled.request.board,['Js','8h','4c']);
    await p.click('#sample-drill');
    const first=await selected(bundled,'oop','AsKs');
    assert.equal(first.node.id,0);
    await shot('example');
    await answer(first,2);
    await p.click('#next');
    await p.waitForSelector('#drill-settings:visible');
    assert.equal(await p.inputValue('#drill-hand'),'AKs');
    await p.click('[data-pocket="AdKd"]');
    await p.click('#drill-start');
    await answer(await selected(bundled,'oop','AdKd'),1);
    await p.click('#close');
    await p.goto(url+'/lab#drill');
    await p.waitForSelector('#drill-import:visible');
    const six=JSON.parse(await readFile('docs/examples/BTN-BB-Js8h4c.json','utf8'));
    await fit(390);
    await load(six);
    await p.selectOption('#drill-hand','AKo');
    await p.click('[data-pocket="AsKh"]');
    await p.click('#drill-start');
    await answer(await selected(six,'oop','AsKh'),2);
    await p.click('#study-spot');
    await p.waitForSelector('#browser:visible');
    assert.equal(await p.getAttribute('#range-hand [aria-pressed=true]','data-suit'),'AsKh');
    await fit(1360);
    await p.goto(url+'/lab');
    await p.goto(url+'/lab#example');
    await selected(bundled,'oop','AsKs');
    await p.click('#close');
    await p.goto(url+'/lab#drill');
    await p.waitForSelector('#drill-import:visible');
    await upload(request);
    await p.waitForSelector('#drill-file-error:visible');
    assert.match(await p.innerText('#drill-file-error'),/快照/);
    const none=structuredClone(doc);
    for(const n of none.result.nodes)for(const c of n.combos)c.locked=true;
    await upload(none);
    // Changing all locks without updating the source gains invalidates
    // the diagnostics. Without them the legacy file still has no hands.
    await p.waitForFunction(()=>document.querySelector('#drill-file-error').textContent.includes('河牌评估'));
    delete none.result.river_quality;
    await upload(none);
    await p.waitForFunction(()=>document.querySelector('#drill-file-error').textContent.includes('没有可练习'));
    // A nearly unused bet still has a material continuation error after
    // 1,500 iterations. Independently check whether even the best later
    // play after each alternative can catch the original check.
    await load(expanded);
    await p.selectOption('#drill-hand','AKs');
    await p.click('[data-pocket="AsKs"]');
    await p.click('#drill-start');
    const unstable=await selected(expanded,'oop','AsKs');
    const after=expanded.result.river_quality[0].rows.find(r=>r?.[0]==='AsKs');
    assert.ok(after[4]-unstable.row.action_ev[2]>.005*unstable.node.pot);
    await answer(unstable,2);
    const lead=unstable.row.action_ev[0]-Math.max(...after.slice(3));
    assert.ok(lead>.005*unstable.node.pot);
    const comparison=p.locator('#feedback details.pr-response');
    assert.equal(await comparison.evaluate(e=>e.open),false);
    await comparison.locator('summary').click();
    const margin=comparison.locator('[data-br-margin]');
    assert.ok(await margin.isVisible());
    assert.ok(Math.abs(+await margin.innerText()-lead)<.000051);
    assert.match(await p.innerText('.pr-summary'),/需要复练/);
    assert.equal(await p.locator('.pr-stats b').first().innerText(),'1');
    await p.click('#close');
    await p.goto(url+'/lab');
    await p.goto(url+'/lab#drill');
    await p.waitForSelector('#drill-import:visible');
    await load(doc);
    assert.equal(await p.inputValue('#drill-entry'),'current');
    await p.selectOption('#drill-hand','AKs');
    assert.ok(await p.isDisabled('[data-pocket="AhKh"]'));
    await p.click('[data-pocket="AsKs"]');
    await p.click('#drill-start');
    const exact=await selected(doc,'oop','AsKs');
    assert.equal(exact.node.id,0);
    assert.equal(await p.locator('.pr-open-study').count(),0);
    await answer(exact,2);
    const initial=await p.locator('.pr-stats b').first().innerText();
    assert.equal(initial,'1');
    await p.click('#retry');
    await answer(await selected(doc,'oop','AsKs'),0);
    assert.equal(await p.locator('.pr-stats b').first().innerText(),initial);
    await p.click('#drill-plan');
    await p.selectOption('#drill-entry','ip');
    assert.ok(await p.isDisabled('#drill-start'));
    assert.match(await p.innerText('#drill-pool'),/没有匹配/);
    await p.selectOption('#drill-hand','T9o');
    await p.click('#drill-start');
    await answer(await selected(doc,'ip','9hTc'),0);
    await p.click('#drill-plan');
    await p.selectOption('#drill-entry','facing');
    await p.click('#drill-start');
    const facing=await selected(doc,'ip','9hTc');
    assert.ok(facing.node.actions.some(a=>a.label==='Fold'));
    await p.click('#drill-plan');
    await p.selectOption('#drill-entry','current');
    await p.selectOption('#drill-hand','AKs');
    await p.click('[data-pocket="AdKd"]');
    await p.click('#drill-start');
    await answer(await selected(doc,'oop','KdAd'),0);
    await p.click('#study-spot');
    await p.waitForSelector('#browser:visible');
    assert.equal(await p.getAttribute('#range-hand [aria-pressed=true]','data-suit'),'KdAd');
    await p.click('#range-hand [data-suit="AhKh"]');
    assert.ok(await p.isDisabled('#train-selected'));
    await p.click('#range-hand [data-suit="AsKs"]');
    await p.click('#train-selected');
    assert.deepEqual(errors,[]);
    assert.ok(await p.isVisible('#drill'),await p.innerText('#range-hand'));
    assert.ok(await p.isVisible('#question'),await p.innerText('#drill'));
    // A pinned row exposed exact values in the browser. Choosing its
    // worst action may show a loss but must not seed a blind score or miss.
    const open=await selected(doc,'oop','AsKs');
    assert.match(await p.innerText('.pr-open-study'),/明牌复习.*不计入首答/);
    const worst=q=>q.row.action_ev.indexOf(Math.min(...q.row.action_ev));
    await answer(open,worst(open));
    assert.ok(Number(await p.innerText('[data-loss]'))>open.node.pot*.005);
    assert.equal(await p.locator('#drill .pr-stats').count(),0);
    assert.doesNotMatch(await p.innerText('#feedback'),/错题复练|需要复练/);
    await p.click('#retry');
    await answer(await selected(doc,'oop','AsKs'),0);
    assert.ok(await p.isVisible('.pr-open-study'));
    assert.equal(await p.locator('#drill .pr-stats').count(),0);
    // Different suits at the same node were never shown as an exact row.
    await p.click('#next');
    assert.match(await p.innerText('#drill-start'),/明牌复习/);
    await p.click('[data-pocket="AcKc"]');
    assert.ok(!(await p.innerText('#drill-start')).includes('明牌复习'));
    await p.click('#drill-start');
    const fresh=await selected(doc,'oop','AcKc');
    assert.equal(await p.locator('.pr-open-study').count(),0);
    await answer(fresh,worst(fresh));
    assert.equal(await p.locator('.pr-stats b').first().innerText(),'1');
    assert.match(await p.innerText('#feedback'),/错题复练 · 1/);
    await p.click('#next');
    await p.click('[data-pocket="AsKs"]');
    await p.click('#drill-start');
    await answer(await selected(doc,'oop','AsKs'),worst(open));
    assert.ok(await p.isVisible('.pr-open-study'));
    assert.equal(await p.locator('#drill .pr-stats').count(),0);
    await p.click('#next');
    await p.click('[data-pocket=""]');
    await p.click('#drill-start');
    await answer(await selected(doc,'oop','AcKc'),worst(fresh));
    assert.equal(await p.locator('.pr-stats b').first().innerText(),'1');
    assert.match(await p.innerText('#feedback'),/错题复练 · 1/);
    await p.click('#close');
    await p.click('#range-hand [data-suit=""]');
    await p.click('#train-selected');
    const variants=new Set();
    for(let i=0;i<3;i++){
      const q=await selected(doc,'oop');
      assert.ok(['AsKs','AcKc','KdAd'].includes(q.row.combo));
      variants.add(q.row.combo);
      await answer(q,0);
      if(i<2)await p.click('#next');
    }
    assert.ok(variants.size>=2);
    await p.click('#close');
    // A preview of the only live QQ holding gives away its exact frequencies
    // and EVs, even though no suit is pinned. The unseen AA remains blind.
    await p.locator('#range-grid').evaluate(g=>g.scrollIntoView({block:'start'}));
    await p.hover('#range-grid [data-hand="QQ"]');
    assert.match(await p.innerText('#range-hand'),/预览/);
    await p.waitForFunction(()=>rangeView.wasRevealed(solved.result.nodes[0].combos.find(c=>c.combo==='QsQh')));
    await p.mouse.move(0,0);
    await p.click('#test-here');
    await p.click('#drill-plan');
    await p.selectOption('#drill-hand','AA');
    assert.match(await p.innerText('#drill-start'),/开始练习/);
    await p.selectOption('#drill-hand','QQ');
    assert.match(await p.innerText('#drill-start'),/明牌复习/);
    await p.click('#drill-start');
    const hovered=await selected(doc,'oop','QsQh');
    assert.ok(await p.isVisible('.pr-open-study'));
    await answer(hovered,worst(hovered));
    assert.equal(await p.locator('#drill .pr-stats').count(),0);
    await p.click('#close');
    // Comparing a one-combo class reveals the exact row. The weighted mix
    // of several AKs suits must not disclose an uninspected suit.
    await p.click('#compare-add');
    assert.equal(await p.inputValue('#compare-combo'),'AKs');
    await p.selectOption('#compare-combo','AA');
    await p.click('#test-here');
    await p.click('#drill-plan');
    await p.selectOption('#drill-hand','AA');
    assert.match(await p.innerText('#drill-start'),/明牌复习/);
    await p.selectOption('#drill-hand','AKs');
    await p.click('[data-pocket="AcKc"]');
    assert.match(await p.innerText('#drill-start'),/开始练习/);
    await p.click('#close');
    await p.click('#clear-compare');
    // A real initial-node-only export still solves the same raises as the
    // full tree. Its missing links must never be presented as "no raises".
    const compact=await solve({...request,root_only:true});
    assert.equal(compact.result.nodes.length,1);
    assert.ok(compact.result.nodes[0].actions.every(a=>a.child==null));
    const responseToBet=expanded.result.nodes[expanded.result.nodes[0].actions[1].child];
    assert.ok(responseToBet.actions.some(a=>a.label.startsWith('Raise to ')));
    assert.deepEqual(compact.result.nodes[0].combos,expanded.result.nodes[0].combos);
    assert.deepEqual(compact.result.river_quality[0],expanded.result.river_quality[0]);
    await p.click('#file-menu summary');
    await p.click('#import-drill');
    await load(compact);
    await p.selectOption('#drill-hand','AKs');
    await p.click('[data-pocket="AsKs"]');
    await p.click('#drill-start');
    const compactHand=await selected(compact,'oop','AsKs');
    const compactScope=await p.innerText('#drill .pr-scope');
    assert.match(compactScope,/仅导出起点，后续行动已计入 EV/);
    assert.doesNotMatch(compactScope,/不可加注/);
    assert.equal(await p.locator('.pr-open-study').count(),0);
    await answer(compactHand,1);
    await p.click('#close');
    const external=process.env.RR_TARGET_SNAPSHOT;
    const source=external?JSON.parse(await readFile(external,'utf8')):expanded;
    await p.click('#file-menu summary');
    await p.click('#import-drill');
    await load(source);
    await p.selectOption('#drill-hand','AKs');
    await p.click('[data-pocket="AsKs"]');
    for(const width of [320,390,1360])await fit(width);
    await shot('picker');
    await p.click('#drill-start');
    const example=await selected(source,'oop','AsKs');
    await shot('question');
    await fit(390);
    await shot('phone');
    await fit(1360);
    await answer(example,2);
    await shot('answer');
    // Choose a precise action path, retaining the same holding while
    // passing through an IP decision that may not contain it.
    await p.click('#drill-plan');
    await p.selectOption('#drill-entry','line');
    const check=source.result.nodes[0].actions.find(a=>a.label==='Check');
    const bet=source.result.nodes[check.child].actions.find(a=>a.label==='Bet 22');
    await p.selectOption('#drill-step',String(check.child));
    await p.selectOption('#drill-step',String(bet.child));
    assert.match(await p.innerText('#drill-actor'),/OOP.*22/);
    await fit(320);await fit(390);
    await shot('route');
    await p.click('#drill-start');
    const response=await selected(source,'oop','AsKs');
    assert.equal(response.node.id,bet.child);
    assert.equal(response.node.pot,51);
    await answer(response,1);
    await p.click('#drill-plan');
    await p.click('[data-branch="0"]');
    await p.click('#drill-resume');
    assert.equal(+await p.getAttribute('#drill .pr-table','data-node'),bet.child);
    await p.click('#drill-plan');
    assert.match(await p.innerText('#drill-actor'),/OOP.*22/);
    await p.click('[data-branch="0"]');
    await p.click('#drill-start');
    assert.equal((await selected(source,'oop','AsKs')).node.id,0);
    await p.click('#close');
    assert.equal(await p.getAttribute('#range-hand [aria-pressed=true]','data-suit'),'');
    // The next public card can invalidate an otherwise reachable target.
    const turn=await solve({...request,board:request.board.slice(0,4),bets:[50],max_raises:0,
      iterations:50,locks:[],raises:[]});
    await p.click('#file-menu summary');
    await p.click('#import-drill');
    await load(turn);
    await p.selectOption('#drill-hand','AKs');
    await p.click('[data-pocket="AsKs"]');
    await p.selectOption('#drill-entry','line');
    const pass=turn.result.nodes[0].actions[0].child;
    await p.selectOption('#drill-step',String(pass));
    const runouts=turn.result.nodes[pass].actions[0].runouts;
    const blocked=runouts.find(step=>step.card==='As');
    await p.selectOption('#drill-step',String(blocked.child));
    assert.ok(await p.isDisabled('#drill-start'));
    assert.ok(await p.isDisabled('[data-pocket="AsKs"]'));
    await p.click('[data-branch="'+pass+'"]');
    const live=runouts.find(step=>turn.result.nodes[step.child].combos.some(c=>c.combo==='AsKs'&&c.reach>1e-8));
    await p.selectOption('#drill-step',String(live.child));
    await p.click('#drill-start');
    const river=await selected(turn,'oop','AsKs');
    assert.equal(river.node.id,live.child);
    await answer(river,0);
    await p.click('#study-spot');
    assert.equal(await p.locator('#trail [data-step]').count(),3);
    assert.equal(await p.getAttribute('#range-hand [aria-pressed=true]','data-suit'),'AsKs');
    assert.deepEqual(before,await storage());
    assert.deepEqual(posts,[]);
    assert.deepEqual(errors,[]);
    const practice=await context.newPage();
    await practice.goto(url+'/practice#preflop');
    await practice.waitForSelector('#line-editor:visible');
    await practice.press('#line-players','Escape');
    await practice.click('#practice-settings');
    await practice.waitForSelector('#practice-file:visible');
    for(const width of [320,390,1360]){
      await practice.setViewportSize({width,height:844});
      assert.ok(await practice.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    }
    const launched=context.waitForEvent('page');
    await practice.click('#practice-file');
    const tab=await launched;
    await tab.waitForSelector('#drill-import:visible');
    assert.ok(await tab.isHidden('#browser'));
    assert.deepEqual(errors,[]);
    console.log('TARGET OK · live solver, locked and unavailable hands, exact suit, class, position, facing bets, retry, review, no uploads',example.row.action_ev);
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
