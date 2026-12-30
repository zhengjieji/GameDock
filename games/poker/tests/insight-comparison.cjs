'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {chromium}=require('playwright');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const base=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:1010},reducedMotion:'reduce'});
    p.setDefaultTimeout(60000);
    if(process.env.INSIGHT_OVERLAY)await p.route(/review-insight\.(js|css)(?:\?.*)?$/,r=>
      r.fulfill({path:path.join(process.env.INSIGHT_OVERLAY,path.basename(new URL(r.request().url()).pathname))}));
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    const at=s=>p.locator(s),click=s=>at(s).click();
    await p.goto(base+'/?sample=1#multiway');
    await p.fill('#rr-amount','55');
    const pending=p.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('/review'));
    await click('[data-move=raise_to]');
    const {actions,explanation,samples}=await (await pending).json();
    await click('[data-insight]');
    await click('#ri-toggle');
    const a=actions.findIndex(x=>x.to===55),b=actions.findIndex(x=>x.to===49);
    assert.equal(await p.inputValue('#ri-action'),String(a));
    assert.equal(await p.inputValue('#ri-other'),String(b));
    await click('#ri-split [data-group=count]');
    const counts=explanation.responses[a].responder_counts;
    const seen=await at('#ri-split [data-responders]').evaluateAll(rows=>rows.map(r=>+r.dataset.responders));
    assert.deepEqual(seen,counts.flatMap((v,k)=>v.count?[k]:[]));
    assert.ok(seen.some(k=>k>=2),'multiway responses should come from the same sampled deal');
    await click('#ri-split [data-group=action]');
    const keys=['fold','check','call','raise','unreached'];
    const testPair=async(i,j,s)=>{
      const counts=id=>explanation.responses[id].by_class.find(x=>x.seat===s).counts;
      const info=id=>explanation.responses[id].seats.find(x=>x.seat===s);
      for(const [k,tag] of keys.entries()){
        const total=info(i)[tag]+info(j)[tag];
        if(!total)continue;
        const difference=Number(await at('[data-shift="'+tag+'"] b').innerText());
        assert.ok(Math.abs(difference-(info(j)[tag]-info(i)[tag])*100/samples)<.000501);
        if(k===4)continue;
        await click('#ri-tabs [data-filter="'+tag+'"]');
        const changes=await at('#ri-map button').evaluateAll(xs=>xs.map(x=>x.disabled?0:Number(x.dataset.shiftCount)));
        assert.equal(changes.length,169);
        assert.deepEqual(changes,counts(i).map((c,t)=>counts(j)[t][k]-c[k]));
        const focus=changes.findIndex(x=>x);
        if(focus>=0){
          await click('#ri-map [data-at="'+focus+'"]');
          for(const [side,id] of [i,j].entries()){
            const row=counts(id)[focus];
            const label=await at('[data-side="'+side+'"] small').innerText();
            assert.equal(label,row[k]+' / '+row.reduce((a,b)=>a+b,0));
          }
        }
      }
    };
    await testPair(a,b,2);
    await click('#ri-tabs [data-filter="call"]');
    await click('#ri-map [data-hand-class="AJo"]');
    const dir=process.env.SHOTS;
    if(dir)await mkdir(dir,{recursive:true});
    for(const width of [1360,390,320]){
      await p.setViewportSize({width,height:width>400?1010:844});
      await at('#review-insight').evaluate(el=>el.scrollTop=0);
      assert.ok(await at('#review-insight').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      if(dir)await p.screenshot({path:path.join(dir,'reply-delta-'+width+'.png'),animations:'disabled'});
    }
    await p.selectOption('#ri-action',String(b));
    assert.equal(await p.inputValue('#ri-other'),String(a));
    await testPair(b,a,2);
    const alt=explanation.responses.findIndex((r,i)=>i!==a&&i!==b&&r.by_class.some(x=>x.seat===2));
    assert.ok(alt>=0);
    await p.selectOption('#ri-other',String(alt));
    await testPair(b,alt,2);
    await click('#ri-toggle');assert.ok(await at('#ri-shift').isHidden());
    await click('#ri-toggle');
    const inactive=explanation.responses[b].seats.find(x=>x.unreached===samples);
    assert.ok(inactive);
    await p.selectOption('#ri-seat',String(inactive.seat));
    assert.ok(await at('#ri-match').isHidden());
    assert.ok(await at('#ri-shift').isHidden());
    await click('[data-ri-close]');
    assert.deepEqual(errors,[]);
    console.log('PASS live four-player range deltas, 169 classes, paired denominators, reversal, inactive seat, 320/390/1360');
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
