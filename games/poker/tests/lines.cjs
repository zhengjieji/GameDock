// Run from the repository root with the same environment as tests/browser.cjs.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,readFile}=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width:1360,height:930}});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:lab|(?:lab|range-view)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    p.setDefaultTimeout(30000);
    const errors=[], submitted=[], views=[], transfers=[];
    p.on('pageerror',e=>errors.push(String(e)));
    p.on('request',r=>{
      if(r.method()==='POST'&&/\/(view|checkpoint-view)(\?|$)/.test(r.url()))views.push(r.url());
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')submitted.push(r.postDataJSON());
      if(r.method()==='POST'&&r.url().startsWith(url+'/api/jobs/'))
        transfers.push([new URL(r.url()).pathname,r.headers()['content-type']]);
    });
    await p.goto(url+'/lab');
    async function solve(){
      await p.click('#run');
      await p.waitForSelector('#browser:visible, #problem:visible');
      if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
    }

    async function settled(){
      await p.waitForSelector('dialog[open]',{state:'hidden'});
      if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
    }
    async function choose(card){
      assert.equal(await p.isDisabled('[data-card="As"]'),true);
      await p.click('[data-card="'+card+'"]');
      await p.click('#board-apply');
      await settled();
    }
    async function current(){
      return p.evaluate(()=>nodes.get(route.at(-1).id));
    }
    async function save(){
      const file=p.waitForEvent('download');
      await p.click('#download-checkpoint');
      return readFile(await (await file).path());
    }
    async function openFile(buffer){
      const received=p.waitForResponse(r=>r.url()===url+'/api/jobs/checkpoint-open');
      await p.setInputFiles('#checkpoint-file',{name:'test.rrcp',mimeType:'application/octet-stream',buffer});
      const response=await received;
      assert.equal(response.status(),202);
      const opened=await response.json();
      await p.waitForSelector('#open-saved:visible, #problem:visible');
      if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
      assert.ok(await p.isVisible('#checkpoint-loaded'));
      await p.click('#open-saved');
      await settled();
      assert.equal(await p.inputValue('#job-id'),opened.id);
      assert.deepEqual(await p.evaluate(()=>solved.request),opened.request);
      assert.equal(await p.evaluate(()=>solved.result.iterations),opened.opened_at);
      return '/api/jobs/'+opened.id;
    }
    await p.click('[data-example="flop"]');
    await p.fill('#iterations','20');
    assert.ok(await p.isChecked('#by-street'));
    await solve();
    const data=await save();
    assert.deepEqual(submitted[0].export_runout,[]);
    assert.ok(submitted[0].save_checkpoint);
    const first=await current();
    assert.ok(await p.evaluate(()=>rangeView.select('AhAc')));
    await p.locator('#actions [data-child]').first().click();
    assert.equal(await p.evaluate(()=>rangeView.selection().exact),null);
    const ipTarget=(await current()).combos.find(c=>c.reach>0&&!c.combo.includes('6s')).combo;
    assert.ok(await p.evaluate(hand=>rangeView.select(hand),ipTarget));
    await p.locator('#actions [data-deal]').first().click();
    await choose('6s');
    assert.deepEqual((await current()).board,['As','Kd','2h','6s']);
    assert.equal(await p.evaluate(()=>rangeView.selection().exact),'AhAc');
    assert.equal(await p.locator('#trail button').count(),3);
    await p.locator('#actions [data-child]').first().click();
    assert.equal(await p.evaluate(()=>rangeView.selection().exact),ipTarget);
    await p.locator('#actions [data-deal]').first().click();
    assert.ok(await p.isDisabled('[data-card="6s"]'));
    await choose('8d');
    assert.deepEqual((await current()).board,['As','Kd','2h','6s','8d']);
    assert.ok(await p.evaluate(()=>rangeView.select('AhAc')));
    await p.click('#choose-line');
    await p.click('[data-card="8d"]');
    await choose('Th');
    const river=await current();
    assert.equal(await p.evaluate(()=>rangeView.selection().exact),'AhAc');
    assert.deepEqual(river.board,['As','Kd','2h','6s','Th']);
    assert.equal(await p.locator('#trail button').count(),5);
    assert.ok(river.source_id>river.id);
    assert.ok(await p.isVisible('#job-info'));
    assert.equal(await p.inputValue('#job-id'),views[0].split('/').at(-2));
    assert.deepEqual(await p.evaluate(()=>nodes.get(0).combos),first.combos);
    assert.equal(views.length,3);
    assert.equal(submitted.length,1);
    assert.deepEqual(await save(),data);
    await p.evaluate(()=>window.scrollTo(0,0));
    if(process.env.SHOTS)await p.screenshot({path:path.join(process.env.SHOTS,'lab-line.png'),animations:'disabled'});
    await p.click('[data-step="0"]');
    await p.locator('#actions [data-child]').last().click();
    assert.equal(await p.innerText('#to-call'),'50');
    await p.locator('#actions [data-child]').first().click();
    assert.equal(await p.innerText('#left-stack'),'50');
    assert.equal(await p.locator('#to-call').count(),0);
    await p.click('[data-step="0"]');
    for(let i=0;i<4;i++)await p.locator('#actions [data-child]').first().click();
    await p.locator('[data-lock]').first().click();
    assert.ok((await p.innerText('#lock-caption')).includes('节点 '+river.source_id+' '));
    await p.click('[data-only="0"]');
    await p.click('#apply-lock');
    await p.fill('#iterations','25');
    await p.click('#results');
    await p.click('#choose-line');
    await p.click('[data-card="6s"]');
    assert.equal(await p.getAttribute('[data-card="Th"]','aria-pressed'),'false');
    await p.click('[data-card="6s"]');
    await choose('Th');
    await p.click('#edit');
    assert.equal(await p.inputValue('#iterations'),'25');
    assert.equal(await p.locator('[data-remove-lock]').count(),1);
    await solve();
    assert.equal(submitted[1].locks[0].node,river.source_id);
    assert.deepEqual(submitted[1].export_runout,['6s','Th']);
    assert.ok(await p.evaluate(source=>nodes.get([...nodes.values()].find(n=>n.source_id===source).id)
      .combos.some(c=>c.locked&&c.strategy[0]===1),river.source_id));
    const locked=await save();
    const lockedRiver=await p.evaluate(source=>[...nodes.values()].find(n=>n.source_id===source),river.source_id);
    await p.reload();
    await p.setViewportSize({width:390,height:844});
    transfers.length=0;
    const quota=['/api/jobs/estimate','application/json'];
    const original=await openFile(data);
    assert.deepEqual(transfers,[['/api/jobs/checkpoint-open','application/octet-stream'],quota]);
    assert.deepEqual((await current()).combos,first.combos);
    await p.click('#choose-line');
    await p.click('[data-card="6s"]');
    await choose('Th');
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),390);
    assert.equal(await p.locator('#trail button').count(),1);
    for(let i=0;i<4;i++)await p.locator('#actions [data-child]').first().click();
    assert.deepEqual(await current(),river);
    assert.equal(submitted.length,2);
    assert.equal(views.length,5);
    assert.deepEqual(await save(),data);
    assert.ok(await p.evaluate(()=>rangeView.select('AhAc')));
    await p.click('#continue-checkpoint');
    await p.fill('#resume-iterations','30');
    await p.click('#resume-run');
    await p.waitForFunction(()=>!busy&&solved.result.iterations===30);
    assert.deepEqual((await current()).board,river.board);
    assert.equal((await current()).source_id,river.source_id);
    assert.equal(await p.evaluate(()=>rangeView.selection().exact),'AhAc');
    const resumed='/api/jobs/'+await p.inputValue('#job-id');
    assert.notEqual(resumed,original);
    assert.deepEqual(transfers,[['/api/jobs/checkpoint-open','application/octet-stream'],quota,
      [original+'/view','application/json'],quota,[original+'/resume','application/json'],[resumed+'/view','application/json']]);
    assert.equal(views.length,6);
    // The stored route already includes the river. Preserve the deep lock
    // when temporarily viewing a different river and navigating back.
    transfers.length=0;
    const second=await openFile(locked);
    assert.deepEqual(await p.evaluate(()=>rangeView.selection().targets),[]);
    assert.deepEqual(await p.evaluate(()=>solved.request.export_runout),['6s','Th']);
    for(let i=0;i<4;i++)await p.locator('#actions [data-child]').first().click();
    assert.deepEqual(await current(),lockedRiver);
    for(const [before,after] of [['Th','8d'],['8d','Th']]){
      await p.click('#choose-line');
      await p.click('[data-card="'+before+'"]');
      await choose(after);
      assert.equal((await current()).board.at(-1),after);
    }
    assert.deepEqual(await current(),lockedRiver);
    assert.deepEqual(await save(),locked);
    assert.deepEqual(transfers,[['/api/jobs/checkpoint-open','application/octet-stream'],quota,
      [second+'/view','application/json'],[second+'/view','application/json']]);
    // Reject a corrupted archive without losing the current river and lock.
    const rejected=p.waitForResponse(r=>r.url()===url+'/api/jobs/checkpoint-open');
    await p.setInputFiles('#checkpoint-file',{name:'damaged.rrcp',mimeType:'application/octet-stream',
      buffer:locked.subarray(0,locked.length-16)});
    assert.equal((await rejected).status(),422);
    await p.waitForSelector('#problem:visible');
    assert.match(await p.innerText('#problem'),/检查点/);
    assert.ok(await p.isHidden('#checkpoint-dialog'));
    assert.ok(await p.isHidden('#progress-wrap'));
    assert.ok(await p.isEnabled('#continue-checkpoint'));
    assert.deepEqual(await current(),lockedRiver);
    assert.deepEqual(await save(),locked);
    assert.deepEqual(errors,[]);
    console.log('LINE OK · 2 imports, one upload each, 8 job views, unchanged EVs, deep lock, mobile, resume');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
