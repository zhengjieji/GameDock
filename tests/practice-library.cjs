'use strict';
// A real 99 × 149 combination, three-street workstation tree. No test
// checkpoints or artificial EVs. Keep the directory private and disposable.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,mkdtemp,rm,stat,truncate}=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const shots=process.env.SHOTS;
const lib='/api/study/practice-library',errors=[],solves=[],opens=[],writes=[],deletes=[],flops=[],views=[];
const local='pokerlab.practice.v2.local';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

(async()=>{
  const parent=path.resolve(process.env.POKERLAB_TEST_TMP||os.tmpdir());
  if(shots)await mkdir(shots,{recursive:true});
  const dir=await mkdtemp(path.join(parent,'rr-library-'));
  let server,base,browser,p;
  const env={...process.env};
  for(const k of ['POKERLAB_ACCOUNTS','POKERLAB_CACHE','POKERLAB_STATE','POKERLAB_STATE_KEY_FILE'])delete env[k];
  async function stop(){
    if(!server||server.exitCode!=null)return;
    const exit=once(server,'exit');
    server.kill();await exit;
  }
  async function start(executable=bin,root=dir){
    await stop();
    const address=base?new URL(base).host:'127.0.0.1:0';
    server=spawn(executable,['--bind',address,'--workstation','--practice-library',root],{env,windowsHide:true});
    let problem='';
    server.stderr.on('data',b=>problem+=String(b).slice(0,500));
    const line=await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error(problem||'Server failed to start');})]);
    const url=String(line[0]).trim().split(/\s+/)[1];
    if(base)assert.equal(url,base);
    base=url;
    const response=await fetch(base+lib,{headers:{Connection:'close'}});
    assert.equal(response.status,200);
    return (await response.json()).entries;
  }
  async function launch(storageState){
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,downloadsPath:path.join(dir,'downloads')});
    const context=await browser.newContext({storageState,viewport:{width:1360,height:940},reducedMotion:'reduce'});
    context.on('page',page=>page.on('pageerror',e=>errors.push(e.message)));
    p=await context.newPage();
    p.setDefaultTimeout(12000);
    // Reproducible question selection. Never modify the solver's inputs.
    await p.addInitScript(()=>{Math.random=()=>0;});
    if(process.env.POKERLAB_WEB_OVERLAY)await context.route(url=>/^\/(?:practice|lab)(?:\.js|\.css)?$/.test(url.pathname),r=>{
      const f=new URL(r.request().url()).pathname.slice(1);
      return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
    });
    context.on('request',r=>{
      const key=new URL(r.url()).pathname;
      if(r.method()==='DELETE'&&key.startsWith(lib+'/'))deletes.push(key);
      if(r.method()!=='POST')return;
      if(key==='/api/jobs'&&r.postDataJSON().large_tree)solves.push(r.postDataJSON());
      if(key===lib+'/open')opens.push(r.postDataJSON());
      if(key===lib+'/flop')flops.push(r.postDataJSON());
      if(key===lib+'/view')views.push(r.postDataJSON());
      if(/^\/api\/jobs\/[^/]+\/practice$/.test(key))writes.push(r.postDataJSON());
    });
  }
  const list=async()=> (await (await fetch(base+lib)).json()).entries;
  async function submit(path,body){
    const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.ok(r.ok,path+' returned '+r.status);
    return r.json();
  }
  async function saveSDK(line,config){
    const {id}=await submit('/api/jobs',config);
    for(let i=0;i<300;i++){
      const state=await (await fetch(base+'/api/jobs/'+id)).json();
      if(state.status==='done')return submit('/api/jobs/'+id+'/practice',{line});
      if(state.status==='error')throw Error(state.error);
      await sleep(250);
    }
    throw Error('SDK scenario timed out');
  }
  const stats=()=>p.evaluate(key=>JSON.parse(localStorage.getItem(key)),local);
  const click=id=>p.click(id);
  const text=id=>p.innerText(id);
  const waitURL=key=>p.waitForResponse(r=>new URL(r.url()).pathname===key,{timeout:120000});
  const fit=async name=>{
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
      [...document.querySelectorAll('dialog[open]')].every(el=>el.scrollWidth<=el.clientWidth+1)),name);
    if(shots)await p.screenshot({path:path.join(shots,'library-'+name+'.png'),
      fullPage:!await p.isVisible('#library-dialog'),animations:'disabled'});
  };
  async function decision(){
    await p.waitForSelector('[data-answer]:visible,#preparing .pr-failure:visible,#pr-alert:not(:empty):visible,#pr-finish:not(:empty):visible',
      {timeout:180000});
    for(const s of ['#preparing','#pr-alert','#pr-finish'])if(await p.isVisible(s))throw Error(await text(s));
    assert.equal(await p.locator('.pr-back').count(),2);
    assert.equal(await p.locator('[data-result]').count(),0);
    return {hand:await p.getAttribute('.pr-table','data-hand'),id:Number(await p.getAttribute('.pr-table','data-node'))};
  }
  async function outcome(id){
    const result=await (await fetch(base+'/api/jobs/'+id)).json();
    assert.equal(result.status,'done');
    assert.equal(result.checkpoint_ready,true);
    return result.result;
  }
  async function slice(response){
    const res=await response;
    assert.equal(res.status(),200);
    const {request,result,io,id}=await res.json();
    assert.equal(id,undefined);
    const {runout}=res.request().postDataJSON();
    assert.deepEqual(request.export_runout,runout);
    assert.deepEqual(result.export_runout,runout);
    if(runout.length){
      assert.ok(io.spans>0&&io.read_bytes>0&&io.read_bytes<io.archive_bytes);
      console.log('Indexed',runout.join(' '),io.read_bytes,'of',io.archive_bytes,'bytes');
    }
    return {request,result};
  }
  async function analyze(spot,fromLibrary=true){
    const opened=p.context().waitForEvent('page');
    await click('#study-spot');
    const lab=await opened;
    await lab.waitForSelector('#browser:visible,#problem:visible');
    if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
    assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),spot.hand);
    if(fromLibrary)assert.match(await lab.innerText('#result-label'),/按需读取/);
    return lab;
  }
  async function chooseLine(lab,runout){
    await lab.click('#choose-line');
    await lab.click('#board-clear');
    for(const code of runout)await lab.click('#board-deck [data-card="'+code+'"]');
    const reply=lab.waitForResponse(r=>r.url()===base+lib+(runout.length?'/view':'/flop'));
    await lab.click('#board-apply');
    await lab.waitForSelector('#board-picker',{state:'hidden',timeout:120000});
    return reply;
  }
  async function through(result){
    const before=views.length,view=waitURL(lib+'/view');
    await click('#advance');await decision();
    if(views.length===before){
      await answer(result,'Call');await click('#advance');await decision();
    }
    return slice(view);
  }
  async function answer(result,how){
    const pos=await decision(),n=result.nodes[pos.id],c=n.combos.find(c=>c.combo===pos.hand);
    assert.ok(c&&c.action_ev.every(Number.isFinite));
    const top=Math.max(...c.action_ev),fold=n.actions.findIndex(a=>a.label==='Fold');
    const paid=fold>=0?-c.action_ev[fold]:(n.pot-result.nodes[0].pot)/2;
    const i=how==='worst'?c.action_ev.indexOf(Math.min(...c.action_ev)):
      how==='best'?c.action_ev.indexOf(top):n.actions.findIndex(a=>a.label.startsWith(how));
    assert.ok(i>=0);
    await click('[data-answer="'+i+'"]');
    for(const [j,v] of c.action_ev.entries()){
      const row=p.locator('[data-result="'+j+'"]');
      assert.ok(Math.abs(Number(await row.locator('b').innerText())-(v+paid))<.000051);
      assert.equal(await row.evaluate(el=>el.classList.contains('is-best')),v===top);
    }
    assert.ok(Math.abs(Number(await text('[data-loss]'))-(top-c.action_ev[i]))<.000051);
    return {...pos,board:n.board,ev:c.action_ev};
  }
  try{
    assert.deepEqual(await start(),[]);
    await launch();
    await p.goto(base+'/practice#preflop');
    await p.waitForSelector('#line-editor');
    await p.selectOption('#line-players','9');await p.selectOption('#line-opener','4');
    await p.selectOption('#line-defender','6');await p.selectOption('#line-kind','three');
    await p.fill('#line-three','13');await p.fill('#board-input','Js 8h 4c');
    await p.check('#line-full');
    const posted=waitURL('/api/jobs');
    await click('#board-apply');
    const task=await (await posted).json();
    await decision();
    const initial=await outcome(task.id);
    assert.equal(solves.length,1);
    assert.deepEqual([solves[0].oop.length,solves[0].ip.length],[99,149]);
    assert.deepEqual(await list(),[]);
    await fit('solve');
    const save=waitURL('/api/jobs/'+task.id+'/practice');
    await click('#library-save');
    const rec=await (await save).json();
    await p.waitForSelector('#library-recompute');
    assert.match(rec.entry,/^[a-f0-9]{32}$/);
    assert.match(rec.line,/^b2-9-4-6-1-2-200-0-5-13-Js8h4c-/);
    assert.deepEqual(writes,[{line:rec.line}]);
    assert.equal(rec.iterations,initial.iterations);
    assert.equal((await list())[0].entry,rec.entry);
    console.log('Saved complete strategy',rec.iterations,'iterations,',rec.bytes,'bytes');
    const flop=await answer(initial,'Check');
    // Retire the job by restarting the actual server with the same archive.
    assert.equal((await start())[0].entry,rec.entry);
    const {result:turn,request}=await through(initial);
    assert.equal(turn.iterations,rec.iterations);
    assert.equal(views[0].entry,rec.entry);
    assert.deepEqual({...request,export_runout:[]},solves[0]);
    assert.deepEqual(views[0],{entry:rec.entry,line:rec.line,runout:request.export_runout});
    assert.equal(views[0].runout.length,1);
    assert.equal(opens.length,0);
    let mistake=await answer(turn,'worst');
    assert.equal(mistake.hand,flop.hand);
    assert.equal(mistake.board.length,4);
    // Some turn combinations have a marked strategy/EV conflict and are
    // intentionally ungraded. Play new hands until a real mistake is saved.
    const missedTurn=async spot=>(await stats()).missed.some(k=>k.includes('/'+rec.line+'/')&&
      k.endsWith('/'+spot.hand+'/'+spot.board[3]));
    for(let i=0;i<12&&!await missedTurn(mistake);i++){
      await click('#next');
      const root=await answer(initial,'Check');
      mistake=await answer((await through(initial)).result,'worst');
      assert.equal(root.hand,mistake.hand);
    }
    const saved=(await stats()).missed;
    console.log('Turn',mistake.board, mistake.ev,'saved misses',saved.length);
    assert.ok(await missedTurn(mistake));
    assert.equal(solves.length,1);
    const snapshot=await p.context().storageState();
    await browser.close();
    assert.equal((await start())[0].entry,rec.entry);
    await launch(snapshot);
    await p.goto(base+'/practice#library');
    await p.waitForSelector('[data-library-open]');
    assert.equal(await p.locator('[data-answer]').count(),0);
    for(const width of [1360,390,320]){
      await p.setViewportSize({width,height:850});await fit('list-'+width);
    }
    const reads=opens.length;
    const direct=waitURL(lib+'/flop');
    await click('[data-library-open]');await decision();
    assert.match(await text('#library-origin'),/来自本机题库/);
    const {result:restored,request:restoredRequest}=await (await direct).json();
    assert.deepEqual(flops,[{entry:rec.entry,line:rec.line,runout:[]}]);
    assert.deepEqual(restoredRequest,solves[0]);
    assert.equal(opens.length,reads);
    assert.deepEqual(restored.nodes[0].combos,initial.nodes[0].combos);
    await fit('blind-320');
    await p.setViewportSize({width:390,height:850});
    await answer(restored,'best');await fit('answer-390');
    assert.equal(solves.length,1);
    await click('#next');await decision();
    assert.equal(flops.length,1);assert.equal(opens.length,reads);
    const analyzing=await answer(restored,'Check');
    const lab=await analyze(analyzing);
    assert.equal(opens.length,reads);
    assert.ok(await lab.isHidden('#job-info'));
    for(const runout of [['2c'],['2c','3h'],[]]){
      const {result}=await slice(await chooseLine(lab,runout));
      assert.deepEqual(result.nodes[0].combos,restored.nodes[0].combos);
      assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
      assert.equal(opens.length,reads);
    }
    if(shots)await lab.screenshot({path:path.join(shots,'library-range.png'),animations:'disabled'});
    const full=lab.waitForResponse(r=>r.url()===base+lib+'/open',{timeout:120000});
    await lab.click('#continue-checkpoint');
    const ready=await (await full).json();
    assert.deepEqual(ready.request,solves[0]);assert.equal(opens.length,reads+1);
    await lab.waitForSelector('#checkpoint-dialog[open],#problem:visible',{timeout:120000});
    if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
    await lab.click('#close-checkpoint');
    const file=lab.waitForEvent('download',{timeout:60000});
    await lab.click('#download-checkpoint');
    const download=await file;
    assert.equal((await stat(await download.path())).size,rec.bytes);
    await download.delete();
    assert.equal(opens.length,reads+1);
    await lab.close();
    const later=(await through(restored)).result;
    await answer(later,'Check');
    const last=(await through(later)).result;
    assert.equal(last.export_runout.length,2);
    const river=await answer(last,'best');
    assert.equal(river.hand,analyzing.hand);
    assert.equal(river.board.length,5);
    await fit('river-mobile');
    assert.equal(opens.length,reads+1);
    // Wrong answers persist across browser sessions, including the turn.
    await browser.close();
    await launch(snapshot);
    await p.goto(base+'/practice');await decision();
    await p.evaluate(()=>{Math.random=()=>.999999;});
    const retry=waitURL(lib+'/view');
    await click('#mistakes');await decision();
    const retrained=(await slice(retry)).result;
    assert.deepEqual(views.at(-1).runout,[mistake.board[3]]);
    assert.deepEqual(await answer(retrained,'best'),mistake);
    const back=waitURL(lib+'/flop');
    await click('#next');await decision();await slice(back);
    assert.equal(opens.length,reads+1);
    assert.equal(solves.length,1);
    // Picking exactly the same canonical route through the normal controls.
    await p.reload();await decision();
    await p.click('#practice-settings');
    await click('#pick-line');
    await p.selectOption('#line-players','9');await p.selectOption('#line-opener','4');
    await p.selectOption('#line-defender','6');await p.selectOption('#line-kind','three');
    await p.fill('#line-three','13');await p.fill('#board-input','Js 8h 4c');
    await p.check('#line-full');
    const before=opens.length,quickCount=flops.length;
    await click('#board-apply');await decision();
    assert.equal(opens.length,before);assert.equal(flops.length,quickCount+1);
    assert.deepEqual(flops.at(-1),{entry:rec.entry,line:rec.line,runout:[]});
    await click('#library-recompute');await click('#library-confirm button[autofocus]');
    assert.equal(solves.length,1);
    await click('#library-open');await click('[data-library-delete]');
    await click('#library-confirm button[autofocus]');assert.equal(deletes.length,0);
    await click('[data-library-delete]');await click('#library-yes');
    await p.waitForSelector('#library-list:empty',{state:'attached'});
    assert.deepEqual(await list(),[]);
    assert.deepEqual(deletes,[lib+'/'+rec.entry]);
    assert.equal(solves.length,1);
    await click('#library-close');
    assert.match(await text('#library-origin'),/仅能练本街/);
    const localSpot=await answer(restored,'Check');
    const localStudy=await analyze(localSpot,false);
    assert.ok(await localStudy.isHidden('#choose-line'));
    await localStudy.close();
    await click('#advance');assert.match(await text('#pr-alert'),/重新计算/);
    assert.equal(opens.length,before);assert.equal(solves.length,1);
    // A programmatic save can have different training parameters. The
    // browser must pass the saved identity, not its own iteration budget.
    const custom={...solves[0],iterations:3,
      street_menus:[{street:'flop',bets:[33,75],raises:[],max_raises:0,allow_all_in:false}]};
    const other=await saveSDK(rec.line+'~m13.33,75..0.0',custom);
    const half=await saveSDK(rec.line,{...solves[0],iterations:4});
    await click('#library-open');
    await p.waitForSelector('[data-library-open]');
    assert.equal(await p.locator('[data-library-open]').count(),2);
    assert.match(await text('#library-list'),/三街半池/);
    assert.match(await text('#library-list'),/翻牌 33% \/ 75%/);
    assert.match(await text('#library-list'),/检查点/);
    await fit('two-mobile');
    await p.setViewportSize({width:1360,height:940});await fit('two-desktop');
    const sdkRead=waitURL(lib+'/flop');
    await p.locator('#library-list article').filter({hasText:'翻牌 33%'}).locator('[data-library-open]').click();
    await decision();
    const fast=await (await sdkRead).json();
    assert.deepEqual(fast.request,custom);
    assert.equal(flops.at(-1).entry,other.entry);
    const spot=await answer(fast.result,'Check');
    const broken=await analyze(spot);
    // Corrupt only the test's disposable index. Corruption must never
    // trigger a full read, a solve, or a change to the current decision.
    assert.match(other.entry,/^[a-f0-9]{32}$/);
    await truncate(path.join(dir,other.entry+'.seek'),5);
    const failed=await chooseLine(broken,['2c']);
    assert.equal(failed.status(),422);
    assert.ok(await broken.isVisible('#problem'));
    assert.equal(await broken.getAttribute('#range-hand [data-suit][aria-pressed=true]','data-suit'),spot.hand);
    await broken.close();
    const attempted=views.length,stopped=waitURL(lib+'/view');
    await click('#advance');
    await p.waitForSelector('#pr-alert:not(:empty):visible,[data-answer]:visible');
    let held=spot;
    if(attempted===views.length){
      held=await answer(fast.result,'Call');
      await click('#advance');
    }
    assert.equal((await stopped).status(),422);
    await p.waitForSelector('#pr-alert:not(:empty)');
    assert.equal(opens.length,before);
    assert.ok(await p.isVisible('[data-result]'));
    // Another local client removes the record before the player retries.
    const gone=await fetch(base+lib+'/'+other.entry,{method:'DELETE'});
    assert.ok(gone.ok);
    await click('#advance');
    await p.waitForFunction(()=>document.getElementById('pr-alert').textContent.includes('未找到'));
    assert.match(await text('#pr-alert'),/未找到/);
    assert.equal(await p.getAttribute('.pr-table','data-hand'),held.hand);
    assert.ok(await p.isVisible('[data-result]'));
    assert.equal(opens.length,before);
    assert.deepEqual(views.at(-1),views.at(-2));
    assert.equal(solves.length,1);
    assert.equal((await list())[0].entry,half.entry);
    // The browser snapshot has a genuinely missed turn in the old tree.
    // Replacing it with a four-iteration solve is not a correct answer.
    await browser.close();
    await launch(snapshot);
    await p.goto(base+'/practice');await decision();
    await p.evaluate(()=>{Math.random=()=>.999999;});
    const lowPrecision=waitURL(lib+'/view');
    await click('#mistakes');await decision();
    assert.match(await text('.pr-caption'),/求解已更新/);
    const changed=(await slice(lowPrecision)).result;
    assert.equal(changed.iterations,4);
    const beforeReview=await stats();
    const lowSpot=await answer(changed,'best');
    assert.match(await text('.pr-summary'),/原错题已保留/);
    assert.deepEqual(await stats(),beforeReview);
    assert.ok(await missedTurn(mistake));
    assert.equal(opens.length,before);
    const resumed=await analyze(lowSpot);
    assert.equal(opens.length,before);
    await resumed.click('#continue-checkpoint');
    await resumed.waitForSelector('#checkpoint-dialog[open],#problem:visible',{timeout:120000});
    if(await resumed.isVisible('#problem'))throw Error(await resumed.innerText('#problem'));
    assert.equal(opens.length,before+1);
    assert.deepEqual(opens.at(-1).runout,[lowSpot.board[3]]);
    assert.equal(await resumed.getAttribute('#resume-iterations','min'),'5');
    await resumed.fill('#resume-iterations','5');
    const follow=resumed.waitForResponse(r=>r.url().endsWith('/resume'));
    await resumed.click('#resume-run');
    assert.equal((await (await follow).json()).resumed_from,4);
    await resumed.waitForFunction(card=>document.getElementById('result-label').textContent.includes('5 轮')&&
      document.getElementById('choose-line').textContent.includes(card),lowSpot.board[3],{timeout:120000});
    assert.match(await resumed.innerText('#library-usage'),/尚未写入题库/);
    assert.equal(await resumed.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),lowSpot.hand);
    assert.equal((await list())[0].iterations,4);
    await resumed.click('#update-exercise');
    assert.match(await resumed.innerText('#exercise-change'),/4 → 5 轮/);
    await resumed.click('#exercise-cancel');
    assert.equal((await list())[0].iterations,4);
    await resumed.click('#update-exercise');
    await resumed.click('#exercise-save');
    await resumed.waitForFunction(()=>document.getElementById('library-usage').textContent.includes('已更新原题'));
    const replacement=(await list())[0];
    assert.equal(replacement.iterations,5);
    assert.equal(replacement.line,rec.line);
    assert.equal(await resumed.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),lowSpot.hand);
    await resumed.close();
    console.log('Resumed 4 to 5 on the reviewed turn, cancel preserved original, explicit update persisted');
    if(process.env.POKERLAB_LEGACY_BIN){
      const reads=opens.length;
      const root=path.join(dir,'legacy');
      await browser.close();
      await start(process.env.POKERLAB_LEGACY_BIN,root);
      const legacy=await saveSDK(rec.line,{...solves[0],iterations:4});
      await start(bin,root);
      await launch();
      await p.goto(base+'/practice#library');
      await click('[data-library-open]');await decision();
      const first=await answer(changed,'Check');
      const legacyLab=await analyze(first);
      const fallback=legacyLab.waitForResponse(r=>r.url()===base+lib+'/open');
      assert.equal((await chooseLine(legacyLab,['2c'])).status(),410);
      const old=await fallback;
      assert.equal(old.status(),202);assert.equal(old.request().postDataJSON().entry,legacy.entry);
      assert.equal(opens.length,reads+1);
      assert.ok(await legacyLab.isHidden('#problem'));
      await legacyLab.click('#continue-checkpoint');
      await legacyLab.waitForSelector('#checkpoint-dialog[open],#problem:visible');
      assert.ok(await legacyLab.isHidden('#problem'));
      assert.equal(opens.length,reads+1);
      await legacyLab.close();
      console.log('Verified legacy 410 opens the original archive');
    }
    assert.deepEqual(errors,[]);
    console.log('Passed restart, indexed practice and analysis, deferred checkpoint, cross-street EV, saved mistakes, reuse, deletion, SDK menus and damaged index');
  }finally{
    await browser?.close();await stop();
    if(path.dirname(dir)===parent&&path.basename(dir).startsWith('rr-library-'))await rm(dir,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
