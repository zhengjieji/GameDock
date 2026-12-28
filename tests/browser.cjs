const { chromium }=require('playwright');
const { spawn }=require('node:child_process');
const { once }=require('node:events');
const assert=require('node:assert/strict');

(async()=>{
const server=spawn(process.env.POKERLAB_BIN||('target/release/pokerlab'+(process.platform==='win32'?'.exe':'')),['--bind','127.0.0.1:0'],{windowsHide:true});
let browser;
try {
 const [line] = await once(server.stdout,'data');
 const url=String(line).trim().split(/\s+/)[1];
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,args:['--disable-background-networking']});
 const errs=[], frames=[];
 async function setup(width,height){
  let p=await browser.newPage({viewport:{width,height}});p.setDefaultTimeout(5000);
  p.on('websocket',ws=>ws.on('framereceived',e=>{ if(typeof e.payload==='string')frames.push(JSON.parse(e.payload)); }));
  p.on('pageerror',ex=>errs.push(String(ex)));
  await p.goto(url);
  return p;
 }
 async function shot(p,file){
   await p.waitForTimeout(220);
   await p.screenshot({path:(process.env.SHOTS||'target')+'/'+file+'.png',fullPage:true});
   const size=await p.evaluate(()=>[innerWidth,document.documentElement.scrollWidth]);
   console.log(file,size); assert.equal(size[0],size[1]);
 }
 const p=await setup(1360,850);
 await p.fill('#sb','1');await p.fill('#bb','2');
 assert.equal(await p.inputValue('#buyin'),'200');
 assert.equal(await p.inputValue('#min-buy'),'100');
 assert.equal(await p.inputValue('#max-buy'),'500');
 await p.fill('#sb','10');await p.fill('#bb','20');
 await shot(p,'lobby');
 await p.goto(url+'/tools');await p.click('[data-key=gpu]');
 await p.click('a[href="/#river"]');await p.click('#compute');
 await p.waitForSelector('.freq');console.log(await p.locator('#analysis').innerText());
 await shot(p,'study');await p.click('#close-study');
 await p.click('#enter');
 await p.click('[data-cmd=start]');
 await p.waitForSelector('.action-dock, [data-ui=export]',{timeout:20000});
 await shot(p,'arena');
 const bounds=await p.locator('#below').boundingBox();
 console.log('below',bounds);
 assert.ok(bounds.y+bounds.height<=850);
 await p.setViewportSize({width:390,height:844});
 await shot(p,'mobile');
 const g=await setup(1360,850);
 await g.click('[data-mode=host]');await g.fill('#nickname','Alice');
 await g.click('#enter');
 const code=(await g.locator('.copy-button').innerText()).trim();
 const v=await setup(390,844);
 await v.click('[data-mode=join]'); await v.fill('#nickname','Bob');
 await v.fill('#code',code); await v.click('#enter');
 await v.waitForSelector('.roster-item');
 await g.click('[data-cmd=start]');
 await g.click('[data-ui=hint]');
 await g.selectOption('#hint-ms','250');
 await g.click('#suggest-form button[type=submit]');
 await g.waitForSelector('#apply-hint');
 assert.ok(await g.locator('.hint-line').count()>=3);
 await shot(g,'hint');
 await g.click('#dismiss');
 await g.click('[data-cmd=call]');
 await v.waitForSelector('[data-cmd=check]');
 await v.reload(); await v.click('[data-cmd=check]');
 for(let i=0;i<3;i++){await v.click('[data-cmd=check]');await g.click('[data-cmd=check]');}
 await v.waitForSelector('[data-ui=export]');
 await shot(v,'result');
 // Transfer only the guest's final decision frame. Select a synthetic range
 // from unseen cards, including no actual opponent cards as inputs.
 await v.click('[data-ui=replay]');
 for(let j=0;j<25;j++) {
   if((await v.innerText('#counter')).startsWith('河牌') && await v.isVisible('[data-replay=study]'))break;
   await v.click('#forward');
 }
 const popup=v.context().waitForEvent('page',{timeout:8000});
 await v.click('[data-replay=study]');
 const study=await popup;
 study.setDefaultTimeout(8000);
 await study.waitForSelector('#review-origin');
 assert.ok(await study.isHidden('#from-preflop'));
 assert.ok(await study.isHidden('#raw-range'));
 await study.click('#range-entry summary');
 assert.equal(await study.inputValue('#raw-range'),'');
 assert.equal(study.url(),url+'/lab');
 const info=await study.innerText('#review-info');
 assert.match(info,/OOP/);
 const known=new Set(((await study.inputValue('#board'))+' '+info).match(/[2-9TJQKA][cdhs]/g));
 assert.equal(known.size,7);
 const available=[...'23456789TJQKA'].flatMap(r=>[...'cdhs'].map(s=>r+s)).filter(c=>!known.has(c));
 await study.fill('#raw-range',available.slice(0,2).join(''));
 await study.click('#apply');
 await study.click('#run');
 await study.waitForSelector('#review-ev');
 assert.ok(await study.isVisible('#review-answer'));
 assert.match(await study.innerText('#review-answer'),/原行动.*EV.*相差/);
 await shot(study,'review-ev');
 await study.close();
 await v.click('#close-history');
 assert.ok(frames.some(m=>m.hand?.actor!=null));
 for(const m of frames){
   assert.ok(!m.token);
   if(m.hand && m.hand.street!=='finished'){
     assert.deepEqual(m.replay,[]);
     for(const s of m.hand.seats)if(s.roster_index!==m.me)assert.deepEqual(s.cards,[]);
   }
 }
 await g.click('[data-ui=replay]');await g.waitForSelector('#review [data-replay=choose]');
 await g.locator('[data-replay=choose]').first().click();await g.click('[data-replay=retry]');
 await g.click('#forward');await shot(g,'replay');await g.click('#close-history');
 const download=g.waitForEvent('download');await g.click('[data-ui=export]');
 const file=await (await download).path();
 const solo=await setup(1360,850);
 await solo.click('#load-history');await solo.setInputFiles('#history-file',file);
 await solo.waitForSelector('#rewind');await solo.click('#close-history');
 await solo.selectOption('#game-mode','tournament');await solo.click('#limits summary');await solo.fill('#ante','1');
 await solo.click('#enter');await solo.click('[data-cmd=start]');await solo.waitForSelector('[data-ui=log]');
 assert.equal(await solo.locator('.events').count(),0);
 await shot(solo,'tournament');
 await solo.click('[data-ui=log]');await solo.waitForSelector('.events li');
 await solo.click('#dismiss');
 const lab=await setup(1360,850);await lab.goto(url+'/lab');
 assert.equal(await lab.locator('[data-class]').count(),169);
 await lab.click('[data-class=AKs]');await lab.click('[data-class=AKs]');
 await shot(lab,'builder');
 for (let key of ['river','turn','flop']){
   await lab.click('[data-example='+key+']');
   await lab.click('#run');
   await lab.waitForSelector('#browser:not([hidden]),#problem:not([hidden])',{timeout:30000});
   if(await lab.isVisible('#problem'))throw Error(await lab.locator('#problem').innerText());
   console.log(key,(await lab.locator('#metrics').innerText()).replaceAll('\\n',' '));
   if(key==='river'){
     await shot(lab,'solution');
     await lab.click('#test-here');await lab.locator('[data-answer]').first().click();
     assert.ok((await lab.locator('#feedback').innerText()).includes('EV'));
     await lab.click('#retry');await lab.click('#close');
     await lab.locator('[data-child]').first().click();await lab.click('[data-step="0"]');
     await lab.setViewportSize({width:390,height:844}); await shot(lab,'solution-small');
     await lab.setViewportSize({width:1360,height:850});
   }
   await lab.click('#edit');
 }
 await lab.setViewportSize({width:390,height:844});await shot(lab,'builder-small');
 await lab.setViewportSize({width:1360,height:850});
 await lab.goto(url+'/tools');
 for (let kind of ['equity','icm','book','preflop','match','gpu']){
   await lab.click('[data-key='+kind+']');
   await lab.waitForSelector('#export, #report .tool-error',{timeout:17000});
   assert.ok(await lab.isVisible('#export'),await lab.innerText('#report'));
   if(kind==='equity'){
     await lab.click('#report .tool-footer button:first-child');
     await lab.waitForSelector('#report tbody tr.active');
     assert.equal(await lab.locator('#report tbody tr').count(),8);
     assert.equal(await lab.innerText('#report tbody tr.active td:last-child'),await lab.innerText('.tool-stat'));
     assert.ok(await lab.isHidden('#eq-hole'));
     assert.ok(await lab.isHidden('#eq-board'));
     await lab.click('#equity [data-pick=board]');
     assert.ok(await lab.isDisabled('#ct-picker [data-ct-card=As]'));
     await lab.click('#ct-clear');
     for(const card of ['Ah','8h','2c'])await lab.click('[data-ct-card="'+card+'"]');
     await lab.click('#ct-apply');
     assert.equal(await lab.inputValue('#eq-board'),'Ah 8h 2c');
     assert.equal(await lab.locator('#report tbody').count(),0);
     await lab.setViewportSize({width:390,height:844});
     await lab.getByRole('button',{name:'键入',exact:true}).click();
     assert.ok(await lab.isHidden('#equity [data-pick=board]'));
     assert.ok(await lab.locator('#eq-hole').evaluate(el=>el===document.activeElement));
     assert.equal(await lab.inputValue('#eq-board'),'Ah 8h 2c');
     await lab.fill('#eq-hole','AdKd');
     await lab.press('#eq-hole','Escape');
     assert.ok(await lab.isHidden('#eq-hole'));
     await lab.click('#equity [data-pick=board]');
     assert.ok(await lab.isDisabled('#ct-picker [data-ct-card=Ad]'));
     await lab.keyboard.press('Escape');
     const sent=lab.waitForRequest(r=>r.url().endsWith('/api/study/equity'));
     await lab.click('#go');
     assert.equal((await sent).postDataJSON().hero,'AdKd');
     await lab.waitForSelector('#export');
     await lab.setViewportSize({width:1360,height:850});
   }else if(kind==='icm'){
     await lab.selectOption('#report select','4');
     assert.equal(await lab.locator('#report table').count(),2);
     const winning=await lab.innerText('#report table:first-of-type tbody tr:last-child td:nth-child(3)');
     assert.equal(await lab.innerText('#report table:last-of-type tbody tr:first-child td:nth-child(2)'),winning);
   }else if(kind==='book'||kind==='preflop'){
     await lab.click('#'+kind+' [data-entry]');
     assert.ok(await lab.isVisible('#'+kind+' input[name=hero]'));
     await lab.click('#'+kind+' [data-entry]');
     assert.ok(await lab.isVisible('#'+kind+' [data-pick=hero]'));
     assert.equal(await lab.locator('#bookGrid button').count(),169);
     await lab.locator('#bookGrid button').first().click();
     await lab.keyboard.press('ArrowRight');
     assert.equal(await lab.innerText('#bookActions b'),'AKs');
   }else if(kind==='gpu'){
     await lab.locator('.tool-slider input').press('End');
     assert.match(await lab.innerText('.tool-slider span'),/200%/);
   }
   console.log(kind,(await lab.locator('#report').innerText()).slice(0,400));
 }
 const result=await lab.evaluate(async()=>{ const {rows,...r}=await riverSweep(2000,true);return r; });
 console.log('batch',result);
 assert.ok(result.maxDelta<0.01 && result.maxError<0.03);
 await shot(lab,'batch');
 await lab.setViewportSize({width:390,height:844});await shot(lab,'tools-small');
 console.log('stream frames',frames.length);
 console.log('JS errors',errs);
 assert.deepEqual(errs,[]);
}finally{if(browser)await browser.close();server.kill()}
})().catch(e=>{console.error(e);process.exitCode=1});
