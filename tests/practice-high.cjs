// Explicitly opt in with RR_HIGH_MEMORY=1. Uses complete ranges, not fixtures.
// Allow 48 GiB of free host memory and a dedicated GPU with 24+ GiB VRAM.
'use strict';
const {chromium}=require('playwright');
const {createHash}=require('node:crypto');
const {readFile,writeFile,mkdir}=require('node:fs/promises');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
(async()=>{
  assert.equal(process.env.RR_HIGH_MEMORY,'1','Refusing the full solve without RR_HIGH_MEMORY=1');
  const child=spawn(bin,['--high-memory','--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(child.stdout,'data');
    const base=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:1024},reducedMotion:'reduce'});
    p.setDefaultTimeout(15000);
    const health=await (await p.request.get(base+'/api/health')).json();
    assert.ok(health.workstation&&health.high_memory);
    // Reproducible hand selection. The solver, betting tree and cards come
    // from the release executable's HTTP service, with no route overrides.
    await p.addInitScript(()=>{Math.random=()=>0});
    const errors=[],submitted=[],views=[],solves=[],viewRequests=[];
    // The 154-node response is larger than Chrome's default inspector
    // retention. Observe the original network bytes from a separate session.
    // Do not intercept, replace or repeat any request made by the player.
    const network=await p.context().newCDPSession(p);
    await network.send('Network.enable',{maxTotalBufferSize:384*1024**2,maxResourceBufferSize:192*1024**2});
    network.on('Network.responseReceived',({requestId,response})=>{
      if(response.status===200&&response.url.startsWith(base+'/api/jobs/')&&response.url.endsWith('/view'))
        viewRequests.push(requestId);
    });
    const readViews=async()=>{
      while(views.length<viewRequests.length){
        const requestId=viewRequests[views.length];
        const {body,base64Encoded}=await network.send('Network.getResponseBody',{requestId});
        views.push(JSON.parse(base64Encoded?Buffer.from(body,'base64').toString('utf8'):body).result);
      }
    };
    p.on('pageerror',e=>errors.push(String(e)));
    p.context().on('request',r=>{if(r.url()===base+'/api/jobs'&&r.method()==='POST')submitted.push(r.postDataJSON())});
    let solvedId;
    p.on('response',async r=>{
      if(!r.ok()||!r.url().startsWith(base+'/api/jobs/'))return;
      if(/\/jobs\/[a-f0-9]+$/.test(r.url())&&r.request().method()==='GET'){
        const state=await r.json();
        if(state.status==='done'){
          solvedId=r.url().split('/').at(-1);
          solves.push(state);
        }
      }
    });
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true,animations:'disabled'});
    };
    const wait=async()=>{
      await p.waitForSelector('[data-answer]:visible,#preparing .pr-failure:visible,#pr-alert:not(:empty):visible,#pr-finish:not(:empty):visible',
                              {timeout:940000});
      for(const s of ['#preparing','#pr-alert','#pr-finish'])if(await p.isVisible(s))throw Error(await p.innerText(s));
    };
    const answer=async(result,index)=>{
      const combo=await p.getAttribute('.pr-table','data-hand');
      const node=result.nodes[+await p.getAttribute('.pr-table','data-node')];
      const row=node.combos.find(r=>r.combo===combo);
      assert.ok(row?.reach>0&&row.action_ev.every(Number.isFinite));
      const fold=node.actions.findIndex(a=>a.label==='Fold');
      const paid=fold>=0?-row.action_ev[fold]:(node.pot-result.nodes[0].pot)/2;
      assert.equal(await p.locator('[data-answer]').count(),node.actions.length);
      assert.equal(await p.locator('[data-result]').count(),0);
      await p.click('[data-answer="'+index+'"]');
      for(const [i,v] of row.action_ev.entries()){
        const el=p.locator('[data-result="'+i+'"]');
        assert.ok(Math.abs(+await el.locator('b').innerText()-(v+paid))<.000051);
        assert.equal(await el.evaluate(e=>e.classList.contains('is-best')),v===Math.max(...row.action_ev));
      }
      assert.ok(Math.abs(+await p.innerText('[data-loss]')-(Math.max(...row.action_ev)-row.action_ev[index]))<.000051);
      return {combo,board:node.board,actions:node.actions.map(a=>a.label),ev:row.action_ev,strategy:row.strategy};
    };
    await p.goto(base+'/practice#preflop');
    await p.waitForSelector('#line-editor:visible');
    await p.selectOption('#line-players','6');
    await p.selectOption('#line-opener','3');
    await p.selectOption('#line-defender','5');
    await p.selectOption('#line-kind','flat');
    await p.selectOption('#line-menu','dual');
    await p.fill('#board-input','Js 8h 4c');
    await p.check('#line-full');
    const ranges=p.waitForResponse(r=>r.url().endsWith('/study/book_ranges'));
    const plan=p.waitForResponse(r=>r.url().endsWith('/jobs/estimate'));
    await p.click('#board-apply');
    const book=await (await ranges).json();
    const measured=await (await plan).json();
    assert.ok(measured.fits);
    assert.equal(measured.strategy_cells,595230311);
    console.log('Confirmed 595,230,311 cells. Waiting for real training and checkpoint.');
    await wait();
    assert.equal(submitted.length,1);
    const config=submitted[0];
    assert.deepEqual(config.oop,book.oop);
    assert.deepEqual(config.ip,book.ip);
    assert.deepEqual([config.oop.length,config.ip.length,config.pot,config.stack],[1151,1176,11,195]);
    assert.deepEqual(config.street_menus,[{street:'flop',bets:[33,75],raises:[70],max_raises:1,allow_all_in:false}]);
    const {result:r,elapsed_ms,checkpoint_bytes,indexed_view,view_index_bytes}=solves.at(-1);
    assert.equal(indexed_view,true);
    assert.ok(view_index_bytes>0);
    assert.ok(checkpoint_bytes>2**32);
    assert.equal(r.node_count,255790);
    assert.equal(r.strategy_cells,measured.strategy_cells);
    assert.equal(r.iterations,100);
    assert.equal(r.backend,'cuda');
    assert.ok(r.mean_gap_pct<.5);
    await shot('high-question');
    const flop=await answer(r,2);
    assert.equal(await p.innerText('.pr-hero .pr-out'),'8');
    assert.equal(await p.innerText('.pr-pot b'),'19');
    assert.equal(await p.innerText('.pr-hero .pr-player>div:last-of-type>b'),'187');
    await shot('high-answer');
    assert.deepEqual(flop.actions,['Check','Bet 4','Bet 8']);
    console.log('Confirmed',flop.combo,'and',checkpoint_bytes,'bytes. Reading turn from original job.');
    await p.click('#retry');
    await wait();
    assert.equal(await p.innerText('.pr-pot b'),'11');
    assert.equal(await p.innerText('.pr-hero .pr-player>div:last-of-type>b'),'195');
    assert.deepEqual(await answer(r,0),flop);
    // A zero draw also for the opponent would force AhAd, then a check
    // played less than 0.003% of the time. Confirm both that case and
    // the common check line we follow with the natural weighted sampler.
    const after=r.nodes[r.nodes[0].actions[0].child];
    const possible=config.ip.filter(h=>!h.combo.match(/As|Kh/));
    const mass=possible.reduce((sum,h)=>sum+h.weight,0);
    let draw=mass*.001;
    const opponent=possible.find(h=>(draw-=h.weight)<0).combo;
    assert.equal(opponent,'AhKs');
    assert.ok(after.combos.find(c=>c.combo===opponent).strategy[0]>.95);
    assert.equal(possible[0].combo,'AhAd');
    const rareCheck=after.combos.find(c=>c.combo==='AhAd').strategy[0];
    assert.ok(rareCheck>0&&rareCheck<.00003);
    await p.evaluate(()=>{Math.random=()=>.001});
    const startTurn=performance.now();
    await p.click('#advance');
    await wait();
    const turnMs=Math.round(performance.now()-startTurn);
    await readViews();
    if(!views.length){
      const reply=r.nodes[+await p.getAttribute('.pr-table','data-node')];
      const call=reply.actions.findIndex(a=>a.label.startsWith('Call '));
      assert.ok(call>=0);
      await answer(r,call);
      await p.click('#advance');
      await wait();
      await readViews();
    }
    assert.equal(views.length,1);
    assert.equal(submitted.length,1);
    const view=views[0];
    assert.deepEqual(view.nodes[0].combos,r.nodes[0].combos);
    await p.setViewportSize({width:390,height:844});
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const turn=await answer(view,0);
    const turnNode=view.nodes[+await p.getAttribute('.pr-table','data-node')];
    const responseAtTurn=view.nodes[turnNode.actions[0].child];
    const rareReach=responseAtTurn.combos.find(c=>c.combo==='AhAd').reach;
    assert.ok(rareReach<1e-8);
    assert.ok(responseAtTurn.combos.find(c=>c.combo===opponent).reach>1e-8);
    assert.equal(turn.combo,flop.combo);
    assert.equal(turn.board.length,4);
    await shot('high-turn');
    console.log('Reading river from the same job.');
    const startRiver=performance.now();
    await p.click('#advance');
    await wait();
    const riverMs=Math.round(performance.now()-startRiver);
    await readViews();
    if(views.length===1){
      const reply=view.nodes[+await p.getAttribute('.pr-table','data-node')];
      const call=reply.actions.findIndex(a=>a.label.startsWith('Call '));
      assert.ok(call>=0);
      await answer(view,call);
      await p.click('#advance');
      await wait();
      await readViews();
    }
    assert.equal(submitted.length,1);
    assert.equal(views.length,2);
    const finalView=views[1];
    assert.equal(finalView.nodes.length,154);
    assert.deepEqual(finalView.nodes[0].combos,r.nodes[0].combos);
    await p.setViewportSize({width:1360,height:1024});
    const river=await answer(finalView,0);
    assert.equal(river.combo,flop.combo);
    assert.deepEqual(river.board.slice(0,4),turn.board);
    assert.equal(river.board.length,5);
    await shot('high-river');
    const nextTab=p.waitForEvent('popup');
    await p.click('#study-spot');
    const lab=await nextTab;
    lab.on('pageerror',e=>errors.push(String(e)));
    await lab.waitForSelector('#browser:visible,#problem:visible',{timeout:60000});
    assert.ok(await lab.isHidden('#problem'),await lab.textContent('#problem'));
    assert.equal(await lab.inputValue('#job-id'),solvedId);
    for(const id of ['choose-line','download-checkpoint','continue-checkpoint'])
      assert.ok(await lab.isVisible('#'+id),id);
    assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),river.combo);
    assert.equal(submitted.length,1);
    if(process.env.SHOTS)await lab.screenshot({path:path.join(process.env.SHOTS,'high-range.png'),animations:'disabled'});
    assert.deepEqual(errors,[]);
    const record={binary:createHash('sha256').update(await readFile(bin)).digest('hex'),browser:browser.version(),
                  elapsed_ms,checkpoint_bytes,indexed_view,view_index_bytes,
                  next_question_ms:{turn:turnMs,river:riverMs},
                  iterations:r.iterations,mean_gap_pct:r.mean_gap_pct,
                  node_count:r.node_count,strategy_cells:r.strategy_cells,workspace_bytes:r.gpu.workspace_bytes,
                  jobs:submitted.length,views:views.length,original_checkpoint_in_lab:true,flop,turn,river,
                  opponent,rare_branch:{combo:'AhAd',check:rareCheck,turn_reach:rareReach}};
    console.log(JSON.stringify(record));
    if(process.argv[2])await writeFile(process.argv[2],JSON.stringify(record,null,2)+'\n',{flag:'wx'});
  }finally{await browser?.close();child.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
