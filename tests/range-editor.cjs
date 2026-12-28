// Exercise the served editor, including submitted weights and history boundaries.
'use strict';
const {strict: assert}=require('node:assert');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {chromium}=require('playwright');
const path=require('node:path');
(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const page=await browser.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(8500);
    await page.goto(url+'/lab');
    const click=s=>page.click(s);
    const range=()=>page.inputValue('#raw-range');
    const shot=async name=>{
      if(process.env.SHOTS)await page.screenshot({path:path.join(process.env.SHOTS,'editor-'+name+'.png'),fullPage:true});
    };
    for(const width of [1360,1280,1024,860,768,390,320]){
      const height=width>=1024?800:844;
      await page.setViewportSize({width,height});
      const frame=await page.evaluate(()=>({
        page:document.documentElement.scrollWidth,
        bottom:document.getElementById('run').getBoundingClientRect().bottom,
        cells:document.querySelectorAll('#matrix button').length
      }));
      console.log(width,frame);
      await shot(width);
      assert.equal(frame.cells,169);
      assert.ok(frame.page<=width,'horizontal overflow at '+width);
      if(width>=1024)assert.ok(frame.bottom<=height,'solve action below fold at '+width);
    }
    await page.setViewportSize({width:1360,height:850});
    const initial=await range();
    await click('#erase');
    const start=await page.locator('[data-class="AKs"]').boundingBox();
    const end=await page.locator('[data-class="ATs"]').boundingBox();
    await page.mouse.move(start.x+10,start.y+12);
    await page.mouse.down();
    await page.mouse.move(end.x+10,end.y+12,{steps:35});
    await page.mouse.up();
    assert.doesNotMatch(await range(),/A[KQJT]s/);
    await click('#undo-range');
    assert.equal(await range(),initial,'one stroke takes one undo');
    await page.mouse.move(start.x+12,start.y+13);
    await page.mouse.down();
    await page.mouse.move(end.x+12,end.y+13);
    await page.mouse.up();
    assert.doesNotMatch(await range(),/A[KQJT]s/,'fast stroke skipped a hand');
    await click('#undo-range');
    assert.equal(await range(),initial);
    await click('#inspect-range');
    await click('[data-class="AKs"]');
    assert.equal(await range(),initial);
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.innerText('#class-title'),'AQs');
    assert.equal(await page.locator(':focus').getAttribute('data-class'),'AQs');
    await click('#erase');
    await click('[data-class="AKs"]');
    const erased=await range();
    assert.notEqual(erased,initial);
    await page.keyboard.press('Control+z');
    assert.equal(await range(),initial);
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await range(),erased);
    await click('[data-player=ip]');
    const other=await range();
    await click('#clear');
    assert.equal(await range(),'');
    await click('#undo-range');
    assert.equal(await range(),other);
    await click('#undo-range');
    assert.equal(await range(),initial);
    await click('#paint-range');
    await click('[data-class="22"]');
    assert.ok(await page.isDisabled('#redo-range'));
    await click('#undo-range');
    await click('#board-mode');
    await page.fill('#board','ah AH 3s');
    await page.keyboard.press('Enter');
    assert.ok(await page.isVisible('#board-error'));
    await page.keyboard.press('Escape');
    assert.ok(await page.isHidden('#board-error'));
    await click('#board-mode');
    await page.fill('#board','as Kd 10c');
    await page.keyboard.press('Enter');
    assert.equal(await page.inputValue('#board'),'As Kd Tc');
    await click('[data-example=river]');
    assert.ok(await page.isDisabled('#undo-range'));
    const preset=await range();
    await click('#range-entry summary');
    await page.fill('#raw-range','AsAd:0.25 7h6h');
    await click('#apply');
    const edited=await range();
    await click('#undo-range');
    assert.equal(await range(),preset);
    await click('#redo-range');
    assert.equal(await range(),edited);
    const request=page.waitForRequest(r=>r.method()==='POST' && r.url().endsWith('/api/jobs'));
    await click('#run');
    const input=(await request).postDataJSON();
    assert.equal(input.oop.length,2);
    assert.equal(input.oop[0].weight,.25);
    await page.waitForSelector('#range-grid .live');
    await shot('solved');
    assert.deepEqual(errors,[]);
    console.log('PASS matrix, board, keyboard, undo/redo, weighted solve');
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
