// Default six-seat BTN vs BB exercise. Override only web assets during
// development. Book ranges, jobs and the selected-hand analysis are live.
const {chromium}=require('playwright');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const path=require('node:path');
const assert=require('node:assert/strict');
const {mkdir}=require('node:fs/promises');
(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':''),['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,args:['--disable-background-networking']});
    const context=await browser.newContext({viewport:{width:1360,height:920},reducedMotion:'reduce'});
    context.setDefaultTimeout(25000);
    const p=await context.newPage();
    if(process.env.POKERLAB_WEB_OVERLAY){
      const root=process.env.POKERLAB_WEB_OVERLAY==='1'?'apps/web':process.env.POKERLAB_WEB_OVERLAY;
      await context.route(/\/practice(?:\.(?:js|css))?$/,route=>{
        const name=new URL(route.request().url()).pathname.slice(1);
        return route.fulfill({path:path.join(root,name.includes('.')?name:'practice.html')});
      });
    }
    const errors=[];
    context.on('page',page=>page.on('pageerror',e=>errors.push(String(e))));
    p.on('pageerror',e=>errors.push(String(e)));
    const shot=async (name,page=p)=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await page.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true,animations:'disabled'});
    };
    await p.addInitScript(()=>{Math.random=()=>0;});
    const pending=[],jobs=[],requests=[];
    let latest={};
    context.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')requests.push(r.postDataJSON());
    });
    p.on('response',r=>{
      if(r.request().method()!=='GET'||!r.url().startsWith(url+'/api/jobs/'))return;
      pending.push(r.json().then(data=>{
        const {status,current,total,error,elapsed_ms}=data;
        latest={status,current,total,error,elapsed_ms};
        if(status==='done')jobs.push(data);
      }).catch(e=>errors.push(String(e))));
    });
    async function decision(){
      try{
        await p.waitForSelector('[data-answer]:visible,#preparing button:not(#stop-solve):visible',{timeout:120000});
        if(await p.isVisible('#preparing'))throw Error(await p.innerText('#preparing'));
        await Promise.all(pending);
        assert.deepEqual(errors,[]);
        assert.equal(await p.locator('[data-result],[data-loss],.pr-reason, #study-spot').count(),0);
        const node=jobs.at(-1).result.nodes[+await p.getAttribute('.pr-table','data-node')];
        const hand=await p.getAttribute('.pr-table','data-hand');
        const row=node.combos.find(c=>c.combo===hand);
        assert.ok(row?.reach>0&&row.action_ev.every(Number.isFinite));
        assert.equal(await p.locator('[data-answer]').count(),node.actions.length);
        return {node,row};
      }catch(e){
        console.error({latest,errors,ui:await p.innerText('#preparing')});
        await shot('deep-line-failed');
        throw e;
      }
    }
    const near=(a,b,eps=.000051)=>assert.ok(Math.abs(a-b)<eps, [a,b].join(' vs '));
    const frequency=s=>Number(s.replace(/[<>%]/g,''))/100;
    await p.goto(url+'/practice');
    const first=await decision();
    assert.equal(first.node.board.length,5);
    const board=first.node.board.slice(0,3);
    assert.deepEqual(board,['2c','5d','8s']);
    await p.click('[data-answer="0"]');
    await p.click('#pr-use-line');
    assert.equal(await p.inputValue('#board-input'),board.join(' '));
    assert.equal(await p.inputValue('#line-stack'),'200');
    assert.equal(await p.inputValue('#line-menu'),'half');
    await shot('deep-line-editor');
    const book=p.waitForResponse(r=>r.url()===url+'/api/study/book_ranges');
    const start=Date.now();
    await p.click('#board-apply');
    const response=await book;
    assert.ok(response.ok());
    const q=response.request().postDataJSON(),ranges=await response.json();
    assert.deepEqual([q.players,q.sb,q.bb,q.buy_in,q.ante],[6,1,2,200,0]);
    assert.deepEqual(q.history.map(a=>a.action),['fold','fold','fold','raise_to','fold','call']);
    assert.equal(q.history[3].to,5);
    assert.deepEqual(q.board,board);
    assert.deepEqual(ranges.board,board);
    const {node,row}=await decision();
    const readyMs=Date.now()-start;
    const config=requests.at(-1),job=jobs.at(-1);
    assert.equal(requests.length,2);
    assert.equal(jobs.length,2);
    assert.deepEqual([config.pot,config.stack,config.min_bet],[11,195,2]);
    assert.deepEqual(config.board,board);
    assert.deepEqual(node.board,board);
    assert.deepEqual(config.bets,[50]);
    assert.equal(config.max_raises,0);
    assert.ok(job.checkpoint_ready&&job.checkpoint_iteration===job.result.iterations);
    assert.equal(job.result.iterations,config.iterations);
    const sum=rows=>rows.reduce((s,r)=>s+r.weight,0);
    for(const side of ['oop','ip']){
      const chosen=config[side],source=ranges[side];
      assert.ok(chosen.length>1&&chosen.length<source.length);
      assert.equal(new Set(chosen.map(r=>r.combo)).size,chosen.length);
      assert.ok(chosen.every(r=>r.weight>0&&source.some(o=>o.combo===r.combo)));
      near(sum(chosen),sum(source),1e-9);
    }
    assert.match(await p.innerText('.pr-scope'),/翻前范围抽样/);
    assert.match(await p.innerText('.pr-line-context'),/BTN 加到 5.*BB 跟注/);
    assert.ok(await p.isVisible('#study-full'));
    await shot('deep-line-question');
    const best=Math.max(...row.action_ev);
    const answer=row.action_ev.indexOf(Math.min(...row.action_ev));
    await p.click('[data-answer="'+answer+'"]');
    near(+await p.innerText('[data-loss]'),best-row.action_ev[answer]);
    const fold=node.actions.findIndex(a=>a.label==='Fold');
    const paid=fold<0?0:-row.action_ev[fold];
    for(const [i,v] of row.action_ev.entries()){
      const tr=p.locator('[data-result="'+i+'"]');
      near(+await tr.locator('b').innerText(),v+paid);
      near(frequency(await tr.locator(':scope > span').nth(1).innerText()),row.strategy[i],.00011);
      assert.equal(await tr.evaluate(e=>e.classList.contains('is-best')),v===best);
    }
    await shot('deep-line-answer');
    const popup=context.waitForEvent('page');
    await p.click('#study-spot');
    const lab=await popup;
    await lab.waitForSelector('#range-hand [aria-pressed="true"][data-suit],#problem:visible');
    if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
    assert.equal(await lab.getAttribute('#range-hand [aria-pressed="true"]','data-suit'),row.combo);
    assert.doesNotMatch(await lab.innerText('#result-label'),/未保留检查点|已失效/);
    const exact=await lab.evaluate(()=>{
      const n=nodes.get(route.at(-1).id);
      return {id:n.id,board:n.board,pot:n.pot};
    });
    assert.deepEqual(exact,{id:node.id,board,pot:node.pot});
    const shown=await lab.innerText('.rv-ev strong');
    assert.match(shown,/组合 EV/);
    near(+shown.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/i)[0],row.ev+paid);
    for(const [i,v] of row.action_ev.entries()){
      near(+await lab.innerText('.rv-grid > :nth-child('+(7+i*4)+')'),v+paid);
      near(frequency(await lab.innerText('.rv-grid > :nth-child('+(6+i*4)+')')),row.strategy[i],.00051);
    }
    assert.equal(requests.length,2,'lab must reuse the same solve');
    await shot('deep-line-lab',lab);
    console.log(JSON.stringify({board,hero:row.combo,pot:node.pot,stack:config.stack,
      original:[ranges.oop.length,ranges.ip.length],sample:[config.oop.length,config.ip.length],
      iterations:job.result.iterations,solverMs:job.elapsed_ms,readyMs,
      nodeId:node.id,actions:node.actions.map(a=>a.label),ev:row.action_ev,strategy:row.strategy,
      checkpoint:job.checkpoint_ready,lab:shown}));
    assert.deepEqual(errors,[]);
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
