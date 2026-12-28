// Exercise the served editor, including submitted weights and history boundaries.
'use strict';
const {strict: assert}=require('node:assert');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {chromium}=require('playwright');
const path=require('node:path');
(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0','--workstation'],{windowsHide:true});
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
    await page.waitForSelector('#large_tree');
    for(const width of [1440,1360,1280,1101,1024,900,861,860,768,390,320]){
      const height=width>=1024?768:844;
      await page.setViewportSize({width,height});
      const frame=await page.evaluate(()=>({
        page:document.documentElement.scrollWidth,
        bottom:document.getElementById('run').getBoundingClientRect().bottom,
        cells:document.querySelectorAll('#matrix button').length,
        aligned:['.config','.ranges'].map(selector=>document.querySelector(selector).getBoundingClientRect().bottom)
      }));
      console.log(width,frame);
      await shot(width);
      assert.equal(frame.cells,169);
      if(width>860)assert.ok(Math.abs(frame.aligned[0]-frame.aligned[1])<1,'editor columns at '+width);
      assert.ok(frame.page<=width,'horizontal overflow at '+width);
      assert.ok(frame.bottom<=height,'solve action below fold at '+width);
    }
    await page.locator('#combos').scrollIntoViewIfNeeded();
    assert.ok(await page.locator('#run').evaluate(b=>{
      const r=b.getBoundingClientRect();
      return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===b;
    }),'run action unreachable while editing on mobile');
    await page.setViewportSize({width:1360,height:850});
    await page.evaluate(()=>window.scrollTo(0,0));
    await click('#street-menus summary');
    await page.fill('#min_bet','0');
    await click('#street-menus summary');
    await click('#run');
    assert.ok(await page.isVisible('#min_bet'),'invalid field must be disclosed');
    await page.fill('#min_bet','1');
    await click('#street-menus summary');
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
    const apply=async spec=>{
      await page.fill('#raw-range',spec);
      await click('#apply');
    };
    await apply('QQ+ 77-99 A5s-A2s:50% AJo+:25% AsAd:0.125');
    const weighted=await page.evaluate(()=>build().oop);
    // Kc, 8s, 5d, 2c and Jh are on the board.
    assert.equal(weighted.length,15+15+14+30);
    assert.equal(weighted.filter(h=>h.weight===.5).length,14);
    assert.equal(weighted.filter(h=>h.weight===.25).length,30);
    assert.deepEqual(weighted.find(h=>h.combo==='AsAd'),{combo:'AsAd',weight:.125});
    for(const spec of ['A5s-A2o','QQ-AT','AKs:105%','AsAs','KK+ 88-77+']){
      await apply(spec);
      assert.ok(await page.isVisible('#range-error'));
      assert.equal(await range(),spec);
    }
    await apply('AK');
    assert.equal(await page.evaluate(()=>build().oop.length),12);
    await click('#undo-range');
    assert.deepEqual(await page.evaluate(()=>build().oop),weighted);
    await click('#undo-range');
    assert.equal(await range(),preset);
    await apply('*');
    assert.equal(await page.evaluate(()=>build().oop.length),1081);
    await click('#undo-range');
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
    await page.click('#range-grid [data-hand="AA"]');
    await page.click('#range-hand [data-suit="AsAd"]');
    await page.mouse.move(0,0);
    const aligned=async()=>{
      const boxes=await page.evaluate(()=>['range-panel','branches','range-hand'].map(id=>{
        const {top,bottom}=document.getElementById(id).getBoundingClientRect();
        return {top,bottom};
      }));
      const [matrix,actions,hand]=boxes;
      assert.ok(Math.abs(matrix.top-actions.top)<1,JSON.stringify(boxes));
      assert.ok(Math.abs(matrix.bottom-hand.bottom)<1,JSON.stringify(boxes));
      assert.ok(actions.bottom<hand.top);
    };
    for(const width of [1680,1440,1360,1280,1100,1024,960,820]){
      await page.setViewportSize({width,height:920});
      await aligned();
    }
    await page.setViewportSize({width:1360,height:920});
    await page.evaluate(()=>window.scrollTo(0,0));
    await shot('solved');
    await page.locator('#range-hand details summary').first().click();
    await aligned();
    await page.click('#range-grid [data-hand="76s"]');
    await aligned();
    assert.deepEqual(errors,[]);
    console.log('PASS matrix, board, keyboard, undo/redo, weighted solve');
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
