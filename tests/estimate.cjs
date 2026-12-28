// Drive the actual Lab importer and check the full weighted tree, without
// allocating its 3.2 GB strategy or silently cutting the action menu.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined,
    args:['--disable-background-networking']});
  const server=spawn(bin,['--bind','127.0.0.1:0','--workstation'],{windowsHide:true});
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    const p=await browser.newPage({viewport:{width:1360,height:950}});
    p.setDefaultTimeout(9000);
    const errors=[],submitted=[];
    p.on('pageerror',e=>errors.push(String(e)));
    p.on('request',r=>{if(r.method()==='POST'&&r.url()===url+'/api/jobs')submitted.push(r.url());});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:lab|lab\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const reach=await p.request.post(url+'/api/study/book_ranges',{data:{
      players:6,sb:1,bb:2,buy_in:200,board:['Js','8h','4c'],
      history:[0,0,0,5,0,1].map(n=>n>1?{action:'raise_to',to:n}:{action:n?'call':'fold'})
    }});
    assert.equal(reach.status(),200);
    const {board,pot,stack,min_bet,oop,ip}=await reach.json();
    assert.deepEqual([oop.length,ip.length],[1151,1176]);
    const cfg={board,pot,stack,min_bet,oop,ip,bets:[50],raises:[],max_raises:0,allow_all_in:false,
      threads:8,iterations:200,algorithm:'dcfr',backend:'auto',export_runout:[],large_tree:true};
    const upload=async data=>{
      await p.setInputFiles('#file',{name:'config.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
      await p.waitForFunction(n=>document.querySelector('#iterations').valueAsNumber===n||!document.querySelector('#problem').hidden,data.iterations);
      assert.ok(await p.isHidden('#problem'),await p.textContent('#problem'));
    };
    const check=async()=>{
      const result=p.waitForResponse(r=>r.url()===url+'/api/jobs/estimate');
      await p.click('#estimate');
      const res=await result;
      await p.waitForSelector('#size-result:visible');
      assert.equal(res.status(),200);
      const plan=await res.json();
      assert.equal(await p.getAttribute('#size-result','data-fit'),String(plan.fits));
      return plan;
    };
    await p.goto(url+'/lab');
    await p.evaluate(()=>profileReady);
    await upload(cfg);
    const first=await check();
    assert.deepEqual(first.reasons,['work']);
    assert.equal(first.strategy_cells,198409328);
    assert.equal(first.max_iterations,118);
    assert.match(await p.innerText('#size-hint'),/118/);
    await p.click('#size-result summary');
    assert.match(await p.innerText('#size-stats'),/3\.22 GB/);
    for(const width of [320,390,1360]){
      await p.setViewportSize({width,height:930});
      await p.locator('#size-result').scrollIntoViewIfNeeded();
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      const r=await p.locator('#size-adjust').boundingBox();
      assert.ok(r.x>=0&&r.x+r.width<=width+1);
      if(process.env.SHOTS&&width===1360)await p.screenshot({path:path.join(process.env.SHOTS,'estimate.png')});
    }
    await p.click('#size-adjust');
    assert.equal(await p.inputValue('#iterations'),'118');
    assert.ok(await p.isHidden('#size-result'));
    assert.ok((await check()).fits);
    await p.fill('#iterations','117');
    assert.ok(await p.isHidden('#size-result'));
    await upload({...cfg,iterations:30,street_menus:[{street:'flop',bets:[33,75],raises:[70],max_raises:1,allow_all_in:false}]});
    const mixed=await check();
    assert.deepEqual(mixed.reasons,['tree_bytes']);
    assert.ok(await p.isHidden('#size-adjust'));
    assert.equal(mixed.strategy_cells,595230311);
    await upload({...cfg,iterations:20,exact_actions:[{path:[11],to:[29]}]});
    await p.click('#estimate');
    await p.waitForSelector('#problem:visible');
    assert.match(await p.innerText('#problem'),/指定路线.*11/);
    assert.ok(await p.isHidden('#size-result'));
    assert.deepEqual(errors,[]);
    assert.deepEqual(submitted,[]);
    console.log('SIZE OK · full 6max, 118 iteration adjustment, changed inputs, memory limit and unreachable path, zero jobs');
  }finally{
    server.kill();
    await browser.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
