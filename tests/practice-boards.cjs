// Run from the repository root with the same environment as tests/practice.cjs.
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
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,args:['--disable-background-networking']});
    const context=await browser.newContext({viewport:{width:1360,height:920},reducedMotion:'reduce'});
    context.setDefaultTimeout(18000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:practice|lab|(?:practice|lab|styles|session|range-view)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],requests=[],results=[],views=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    const p=await context.newPage();
    p.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')requests.push(r.postDataJSON());
    });
    p.on('response',async r=>{
      if(!r.url().startsWith(url+'/api/jobs/'))return;
      if(r.url().endsWith('/view'))views.push({url:r.url(),status:r.status(),runout:r.request().postDataJSON().runout});
      if(!r.ok())return;
      const data=await r.json();
      if(data.status==='done'||r.url().endsWith('/view'))results.push(data.result);
    });
    await p.addInitScript(()=>{Math.random=()=>0;});
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true,animations:'disabled'});
    };
    async function decision(){
      await p.waitForSelector('[data-answer]:visible,#preparing button:visible,#pr-alert:not(:empty):visible');
      if(await p.isVisible('#preparing button'))throw Error(await p.innerText('#preparing'));
      if(await p.isVisible('#pr-alert:not(:empty)'))throw Error(await p.innerText('#pr-alert'));
      const hand=await p.getAttribute('.pr-table','data-hand');
      const id=+await p.getAttribute('.pr-table','data-node');
      const display=(await p.innerText('.pr-board')).replaceAll(/\s/g,'');
      const text=c=>c[0].replace('T','10')+({s:'♠',d:'♦',h:'♥',c:'♣'})[c[1]];
      // A fixed board or a return to the curated set can reuse an earlier job.
      const node=results.findLast(r=>r.nodes[id]?.board.map(text).join('')===display&&
        r.nodes[id].combos.some(c=>c.combo===hand))?.nodes[id];
      assert.ok(node,'displayed hand needs a matching solved board and node');
      const row=node.combos.find(c=>c.combo===hand);
      assert.ok(row?.reach>0&&row.action_ev.every(Number.isFinite));
      assert.equal(await p.locator('[data-answer]').count(),node.actions.length);
      assert.equal(await p.locator('.pr-back').count(),2);
      return {node,row};
    }
    function validate(q,board){
      assert.deepEqual(q.board,board);
      const size=board.length===3?6:12;
      assert.equal(new Set(board).size,board.length);
      for(const side of ['oop','ip']){
        const rows=q[side],opponents=q[side==='oop'?'ip':'oop'];
        assert.equal(rows.length,size);
        assert.equal(new Set(rows.map(h=>h.match(/../g).sort().join(''))).size,size);
        for(const h of rows){
          const [a,b]=h.match(/../g);
          assert.equal(new Set([...board,a,b]).size,board.length+2);
          assert.ok(opponents.some(k=>!k.includes(a)&&!k.includes(b)));
        }
      }
    }
    async function answer(spot,i,reviewSteps=0){
      await p.click('[data-answer="'+i+'"]');
      const loss=Math.max(...spot.row.action_ev)-spot.row.action_ev[i];
      if(reviewSteps){
        const steps=p.locator('#pr-hand-review [data-hand-step]');
        const summary=steps.last().locator('summary');
        await summary.waitFor({state:'visible'});
        assert.equal(await steps.count(),reviewSteps);
        assert.equal(await p.isVisible('.pr-results'),false);
        assert.match(await summary.innerText(),/弃牌[\s\S]*跟注 70/);
        const shown=Number((await summary.locator('strong').innerText()).match(/^损失 ([\d.]+)$/)?.[1]);
        assert.ok(Math.abs(shown-loss)<.000051);
        assert.equal(await summary.locator('[data-your-ev]').innerText(),'0');
        assert.ok(Math.abs(+await summary.locator('[data-peak-ev]').innerText()-loss)<.000051);
        await p.click('.pr-last > summary');
      }
      await p.waitForSelector('[data-result].is-choice');
      assert.equal(+await p.getAttribute('[data-result].is-choice','data-result'),i);
      assert.ok(Math.abs(+await p.innerText('[data-loss]')-loss)<.000051);
      const displayed=await p.locator('[data-result]').evaluateAll(rows=>rows.map(row=>({
        index:+row.dataset.result,frequency:+row.children[1].innerText.replace(/[<>%]/g,''),ev:+row.children[2].innerText
      })));
      assert.deepEqual(displayed.map(r=>r.index),spot.node.actions.map((_,k)=>k));
      for(const {index,frequency,ev} of displayed){
        assert.ok(Math.abs(frequency-spot.row.strategy[index]*100)<.011);
        assert.ok(Math.abs(ev-spot.row.action_ev[index])<.000051);
      }
    }
    const slot='pokerlab.practice.v2.local';
    const records=()=>p.evaluate(k=>JSON.parse(localStorage.getItem(k)),slot);
    await p.goto(url+'/practice');await decision();
    await p.click('#practice-settings');
    await p.selectOption('#entry','first');await decision();
    await p.click('#pick-board');
    for(const invalid of ['As Kd As','Ah 2x Kh','5c 8d Js Jh Td 3h']){
      await p.fill('#board-input',invalid);
      assert.ok(await p.isDisabled('#board-apply'));
      assert.ok(await p.innerText('#board-error'));
    }
    await p.click('#board-clear');
    for(const card of ['As','Kd','2h','2c','2c'])await p.click('[data-card="'+card+'"]');
    assert.equal(await p.inputValue('#board-input'),'As Kd 2h');
    await shot('pick-board');
    for(const width of [320,360,420,475,740,1024,1360]){
      await p.setViewportSize({width,height:890});
      assert.ok(await p.evaluate(()=>['board-dialog','board-cards'].every(id=>{
        const e=document.getElementById(id);return e.scrollWidth<=e.clientWidth+1;
      })),'board selection overflows at '+width);
      if(width===360)await shot('pick-mobile');
    }
    await p.click('#board-apply');
    const opening=await decision();
    const config=requests.at(-1);
    validate(config,['As','Kd','2h']);
    assert.equal(opening.node.actor,'oop');
    assert.equal(opening.node.id,0);
    await shot('custom-flop');
    await answer(opening,1);
    const history=await records();
    assert.ok(history.missed[0].includes('/g1bAsKd2h/'));
    const opened=requests.length;
    await p.click('#mistakes');
    assert.deepEqual(await decision(),opening);
    assert.equal(requests.length,opened);
    assert.equal(views.length,0);
    await answer(opening,1);
    assert.deepEqual(await records(),history);
    await p.reload();await decision();
    await p.click('#mistakes');const restored=await decision();
    assert.deepEqual(requests.at(-1),config);
    assert.deepEqual(restored,opening);
    await answer(restored,0);
    assert.deepEqual((await records()).missed,[]);
    assert.equal((await records()).attempted.length,1);
    // Sample KhKc and a check, then deal Jd (index 35 in the 45-card deck).
    // QsTc now makes Broadway. Folding to the turn bet is a clear mistake,
    // whereas on 2c the two actions fall inside the grading tolerance.
    assert.equal(restored.row.combo,'QsTc');
    await p.evaluate(()=>{
      const picks=[0,0,35.5/45];
      Math.random=()=>picks.shift()??0;
    });
    await p.click('#advance');
    const turn=await decision();
    assert.equal(turn.row.combo,opening.row.combo);
    assert.deepEqual(turn.node.board,[...config.board,'Jd']);
    await answer(turn,0);
    const popup=context.waitForEvent('page');
    await p.click('#study-spot');
    const lab=await popup;
    await lab.waitForSelector('#range-hand [data-suit],#problem:visible');
    if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
    assert.equal(await lab.getAttribute('#range-hand [aria-pressed="true"][data-suit]','data-suit'),turn.row.combo);
    await lab.close();
    await p.bringToFront();
    await p.evaluate(()=>{Math.random=()=>.999999999;});
    await p.click('#advance');
    const turnBet=await decision();
    await p.evaluate(()=>{Math.random=()=>0;});
    const worst=turnBet.row.action_ev.indexOf(Math.min(...turnBet.row.action_ev));
    assert.equal(turnBet.node.actions[worst].label,'Fold');
    assert.ok(Math.max(...turnBet.row.action_ev)-turnBet.row.action_ev[worst] > .005*turnBet.node.pot);
    await answer(turnBet,worst,3);
    const turnHistory=await records();
    assert.ok(turnHistory.missed[0]?.endsWith('/'+turnBet.node.source_id+'/'+turnBet.row.combo+'/'+turnBet.node.board.at(-1)),
      JSON.stringify([turnBet.row,turnHistory,turnBet.node.board,await p.innerText('.pr-reason')]));
    const baseCount=requests.length,turnView=views.at(-1);
    assert.equal(turnBet.node.board.length,4);
    assert.notEqual(turnBet.node.id,turnBet.node.source_id);
    const replay=async()=>{
      await p.click('#mistakes');
      assert.deepEqual(await decision(),turnBet);
      assert.equal(await p.locator('[data-loss]').count(),0);
      assert.match(await p.innerText('.pr-history'),/转牌/);
      assert.ok(await p.isVisible('[data-answer="1"]'));
    };
    await replay();
    assert.equal(requests.length,baseCount);
    assert.equal(views.length,2);
    assert.deepEqual(views.at(-1),turnView);
    await answer(turnBet,worst);
    assert.deepEqual(await records(),turnHistory);
    // Evict the retrieved checkpoint in the real 12-job registry. Use
    // lightweight river jobs via a second client, never a mocked 404.
    const archive=turnView.url.slice(0,-'/view'.length);
    const tiny={board:['2c','5d','8s','Jh','Kc'],oop:['AsAd','7h6h'],ip:['QcQd'],
      pot:100,stack:200,bets:[50],iterations:4,threads:1};
    for(let i=0;i<12;i++){
      const r=await context.request.post(url+'/api/jobs',{data:tiny});
      assert.ok(r.ok(),await r.text());
      const {id}=await r.json();
      for(let poll=0;poll<100;poll++){
        const data=await (await context.request.get(url+'/api/jobs/'+id)).json();
        if(data.status==='done')break;
        assert.ok(poll<99&&['queued','running'].includes(data.status),JSON.stringify(data));
        await p.waitForTimeout(20);
      }
    }
    assert.equal((await context.request.get(archive)).status(),404);
    await replay();
    assert.deepEqual(views.at(-1),{...turnView,status:404});
    assert.equal(requests.length,baseCount+1,'one rebuild of the original multi-street job');
    assert.deepEqual(requests.at(-1),{...config,export_runout:turnView.runout});
    await answer(turnBet,worst);
    assert.deepEqual(await records(),turnHistory);
    await replay();
    assert.equal(requests.length,baseCount+1,'the replacement was retained');
    assert.equal(views.length,3);
    const best=turnBet.row.action_ev.indexOf(Math.max(...turnBet.row.action_ev));
    await answer(turnBet,best);
    const {reviewLosses,...cleared}=turnHistory;
    assert.deepEqual(Object.keys(reviewLosses),turnHistory.missed);
    cleared.missed=[];
    assert.deepEqual(await records(),cleared);
    assert.match(turnBet.node.actions[best].label,/^Call /);
    await p.click('#advance');
    const river=await decision();
    assert.equal(river.row.combo,turnBet.row.combo);
    assert.deepEqual(river.node.board.slice(0,4),turnBet.node.board);
    assert.equal(river.node.board.length,5);
    assert.equal(views.at(-1).status,200);
    assert.notEqual(views.at(-1).url,turnView.url);
    assert.equal(requests.length,baseCount+1);
    // The retained replacement was initially exported at the turn. A
    // fresh drill must request the root and cannot inherit the future card.
    const rebuilt=views.at(-1).url;
    await p.click('#practice-settings');
    await p.selectOption('#entry','first');
    const fresh=await decision();
    assert.deepEqual(fresh.node.board,config.board);
    assert.equal(fresh.node.id,0);
    assert.deepEqual(views.at(-1),{url:rebuilt,status:200,runout:[]});
    assert.equal(requests.length,baseCount+1);
    assert.deepEqual(await records(),cleared);
    await p.click('[data-street="4"]');
    await p.click('#board-fill');
    await p.selectOption('#profile','w');
    await p.click('#board-apply');await decision();
    const wide=requests.at(-1);
    validate(wide,['As','Kd','2h','2c']);
    assert.ok(wide.oop.filter(h=>h[1]===h[3]).length>=10);
    await p.selectOption('#entry','last');
    assert.equal((await decision()).node.actor,'ip');
    await p.selectOption('#entry','respond');
    const facing=await decision();
    assert.ok(facing.node.actions.some(a=>a.label==='Fold'));
    assert.ok(facing.node.actions.some(a=>a.label.startsWith('Call ')));
    await shot('custom-facing');
    await p.click('#pick-board');
    await p.fill('#board-input','AcAhAdAsKc');
    await p.selectOption('#profile','t');
    await p.click('#board-apply');
    await decision();
    validate(requests.at(-1),['Ac','Ah','Ad','As','Kc']);
    await p.selectOption('#entry','first');await decision();
    await p.click('#pick-board');
    await p.fill('#board-input','as ks QS Js 10s');
    await p.click('#board-apply');
    const locked=await decision();
    validate(requests.at(-1),['As','Ks','Qs','Js','Ts']);
    const scores=await records();
    await answer(locked,0);
    assert.match(await p.innerText('.pr-reason'),/平分底池/);
    assert.deepEqual(await records(),scores);
    await p.click('#pick-board');
    await p.click('[data-source="random"]');
    await p.selectOption('#profile','b');
    await p.click('#board-apply');
    const random=await decision();
    const first=requests.at(-1);
    validate(first,first.board);
    await answer(random,0);await p.click('#next');await decision();
    const second=requests.at(-1);
    validate(second,second.board);
    assert.notDeepEqual(second.board,first.board);
    await p.click('#pick-board');
    await p.click('[data-source="preset"]');
    await p.click('#board-apply');await decision();
    assert.equal(await p.textContent('#pick-board'),'选择牌面');
    assert.deepEqual(errors,[]);
    console.log('Board training passed with '+requests.length+' trainer jobs. Cached root, projected retry, real eviction, one rebuild, restored river and fresh blind root verified.');
  }finally{
    await browser?.close();server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
