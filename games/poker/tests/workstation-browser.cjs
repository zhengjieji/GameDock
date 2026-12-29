// Explicitly opt in on a 64-bit host with 24 GiB free RAM and 10 GiB free disk.
// Chromium writes to its own temporary directory. Never put a 2+ GiB file into
// a JS Buffer or send it over the Playwright protocol.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {stat}=require('node:fs/promises');
const {createHash}=require('node:crypto');
const {createReadStream}=require('node:fs');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
(async()=>{
  assert.equal(process.env.RR_BROWSER_LARGE,'1','Set RR_BROWSER_LARGE=1 to enable multi-GiB transfers');
  const server=spawn(bin,['--bind','127.0.0.1:0','--workstation'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const ctx=await browser.newContext({acceptDownloads:true});
    ctx.setDefaultTimeout(150000);
    const errors=[];
    ctx.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    const p=await ctx.newPage();
    p.on('requestfailed',req=>{
      if(req.url().endsWith('/checkpoint'))console.log('Download status',req.failure());
    });
    await p.goto(url+'/lab');
    const history=['fold','fold','fold',5,'fold','call'].map(a=>a===5?{action:'raise_to',to:a}:{action:a});
    const response=await ctx.request.post(url+'/api/study/book_ranges',{
      data:{players:6,buy_in:200,bb:2,sb:1,board:['Js','8h','4c'],history}});
    assert.ok(response.ok());
    const {oop,ip,pot,stack,min_bet,board}=await response.json();
    assert.deepEqual([oop.length,ip.length,pot,stack,min_bet],[1151,1176,11,195,2]);
    const q={board,pot,stack,min_bet,oop,ip,bets:[50],raises:[],max_raises:0,
      allow_all_in:false,threads:8,iterations:100,algorithm:'dcfr',backend:'auto',
      export_runout:[],save_checkpoint:true,large_tree:true};
    async function ready(page,selector) {
      await page.waitForSelector(selector+':visible, #problem:visible');
      if(await page.isVisible('#problem'))throw Error(await page.innerText('#problem'));
    }
    await p.setInputFiles('#file',{name:'large.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(q))});
    await p.waitForFunction(()=>document.getElementById('large_tree').checked||!document.getElementById('problem').hidden);
    await ready(p,'#run');
    await p.click('#run');
    await ready(p,'#download-checkpoint');
    const expected=await p.evaluate(()=>({value:solved.result.oop_ev,combos:nodes.get(0).combos,bytes:downloadable.size}));
    assert.equal(expected.combos.length,1151);
    console.log('Server file bytes',expected.bytes);
    assert.ok(expected.bytes>2**31);
    const [download]=await Promise.all([p.waitForEvent('download',{timeout:45000}),p.click('#download-checkpoint')]);
    console.log('Browser started download',download.suggestedFilename());
    const filename=await download.path();
    assert.equal(await download.failure(),null);
    assert.equal((await stat(filename)).size,expected.bytes);
    console.log('On disk. Importing into a fresh tab.');
    const other=await ctx.newPage();
    let uploads=0,otherUploads=0,reads=0;
    other.on('request',r=>{
      if(r.method()!=='POST')return;
      const path=new URL(r.url()).pathname;
      if(path==='/api/jobs/checkpoint-open')uploads++;
      if(['/api/jobs/checkpoint-info','/api/jobs/checkpoint-view','/api/jobs/resume'].includes(path))otherUploads++;
      if(path.endsWith('/view'))reads++;
    });
    await other.goto(url+'/lab');
    await other.setInputFiles('#checkpoint-file',filename);
    await ready(other,'#open-saved');
    await other.click('#open-saved');
    await ready(other,'#choose-line');
    const id=await other.inputValue('#job-id');
    const state=await ctx.request.get(url+'/api/jobs/'+id+'?summary=true');
    assert.ok(state.ok());
    const {indexed_view,opened_at,view_index_bytes}=await state.json();
    assert.ok(indexed_view&&view_index_bytes>0);
    assert.equal(opened_at,q.iterations);
    console.log('Verified opened checkpoint');
    console.log('Verified first street. Requesting the river.');
    await other.click('#choose-line');
    for(const code of ['5c','Jd'])await other.click('[data-card="'+code+'"]');
    await other.click('#board-apply');
    await other.waitForSelector('dialog[open]',{state:'hidden'});
    await ready(other,'#choose-line');
    const actual=await other.evaluate(()=>({value:solved.result.oop_ev,combos:nodes.get(0).combos,count:nodes.size,
      cards:solved.request.export_runout}));
    assert.equal(actual.count,52);
    assert.deepEqual(actual.cards,['5c','Jd']);
    assert.equal(actual.value,expected.value);
    assert.deepEqual(actual.combos,expected.combos);
    assert.deepEqual([uploads,otherUploads,reads],[1,0,1]);
    assert.deepEqual(errors,[]);
    const hash=createHash('sha256');
    for await(const chunk of createReadStream(bin))hash.update(chunk);
    console.log(JSON.stringify({sha256:hash.digest('hex'),browser:browser.version(),bytes:expected.bytes,
      iterations:q.iterations,root:actual.combos.length,view:actual.count,runout:actual.cards,
      indexed_view,view_index_bytes,uploads,otherUploads,reads},null,2));
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
