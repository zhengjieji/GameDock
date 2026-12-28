// Exercise the real solver via the lab, then import the exact answer as a
// blind drill. No mocked responses, hand selection RNG or frequency shortcuts.
'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width:1360,height:920}});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:lab|(?:lab|range-view|practice)\.(?:css|js))$/,r=>{
        const file=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',file.includes('.')?file:file+'.html')});
      });
    }
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.setDefaultTimeout(10000);
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'river-'+name+'.png'),animations:'disabled'});
    };
    await p.goto(url+'/lab');
    const model={board:['Ac','Ah','Kc','Kd','2d'],pot:100,stack:100,bets:[100],
      iterations:1,ip:['KsKh'],oop:['AsAd']};
    const solve=overrides=>p.evaluate(async q=>(await calculate(q,'')).doc,{...model,...overrides});
    const lock=(node,combo,first)=>({node,combo,strategy:[first,1-first]});
    const payload=doc=>({name:'study.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
    async function drill(doc,sequence=[],pocket=null){
      await p.click('#file-menu summary');
      await p.click('#import-drill');
      await p.setInputFiles('#drill-file',payload(doc));
      await p.waitForSelector('#drill-file-error:visible,#drill-settings:visible');
      assert.ok(!(await p.isVisible('#drill-file-error')),await p.innerText('#drill-file-error'));
      if(sequence.length){
        await p.selectOption('#drill-entry','line');
        for(const id of sequence)await p.selectOption('#drill-step',String(id));
      }
      if(pocket){
        await p.selectOption('#drill-hand',pocket.group);
        await p.click('[data-pocket="'+pocket.combo+'"]');
      }
      await p.click('#drill-start');
      await p.waitForSelector('#drill [data-answer]');
      assert.equal(+await p.getAttribute('.pr-table','data-node'),sequence.at(-1)||0);
      assert.equal(await p.locator('#drill .pr-river,#drill [data-result],#drill [data-loss]').count(),0);
      assert.doesNotMatch(await p.innerText('#drill'),/后续最佳 EV|改变后续打法|有行动的 EV 会提高|之前这些选择/);
    }
    async function answer(index,reason){
      assert.equal(await p.isVisible('#drill .pr-compare'),!!reason);
      await p.click('#drill [data-answer="'+index+'"]');
      const summary=await p.innerText('#drill .pr-summary');
      assert.equal(await p.locator('#drill .pr-stats b').first().innerText(),reason?'0':'1');
      if(reason){
        assert.match(summary,/仅供比较/);
        assert.doesNotMatch(summary,/正确|需要复练|损失/);
        assert.match(await p.innerText('#drill .pr-reason'),reason);
        assert.doesNotMatch(await p.innerText('#feedback'),/错题复练 ·/);
      }else assert.match(summary,/正确/);
    }
    async function details(scope,original,best){
      const box=p.locator(scope+' .pr-river');
      assert.equal(await box.getAttribute('open'),null);
      assert.equal(await box.locator('summary').innerText(),'如果改变后续打法');
      await box.locator('summary').click();
      assert.match(await box.innerText(),/对手保持原策略.*不能保证.*均衡/);
      assert.deepEqual((await box.locator('[data-river-original]').allInnerTexts()).map(Number),original);
      assert.deepEqual((await box.locator('[data-river-best]').allInnerTexts()).map(Number),best);
    }
    const low=await solve({
      oop:[{combo:'AsAd',weight:.001},{combo:'3c4c',weight:1}],
      locks:[lock(0,'3c4c',0),lock(1,'KsKh',0),lock(3,'KsKh',1)]
    });
    // Global gap, local gap, previous play and mixed-action consistency all
    // pass. Changing the response after checking still changes EV by a pot.
    const root=low.result.nodes[0],info=low.result.river_quality[0];
    assert.ok(low.result.gap/200<.005&&(info.oop_gain+info.ip_gain)/200<.005);
    const aa=root.combos.find(c=>c.combo==='AsAd');
    assert.deepEqual(aa.action_ev,[100,100]);
    assert.deepEqual(info.rows[root.combos.indexOf(aa)],['AsAd',1,200,100]);
    await drill(low);
    await answer(1,/改变后续打法/);
    await details('#drill',[100,100],[200,100]);
    assert.match(await p.innerText('#drill .pr-river'),/锁定/);
    assert.match(await p.innerText('#drill [data-river-example]'),/你过牌，对手.*100.*跟注.*50%.*多 100 筹码/);
    await shot('comparison');
    await p.setViewportSize({width:320,height:760});
    await p.locator('#drill .pr-river').scrollIntoViewIfNeeded();
    assert.ok(await p.locator('#drill .pr-river').evaluate(el=>el.scrollWidth<=el.clientWidth&&el.closest('dialog').scrollWidth<=el.closest('dialog').clientWidth));
    await shot('comparison-mobile');
    await p.setViewportSize({width:1360,height:920});
    await p.click('#retry');
    await answer(0,/改变后续打法/);
    await p.click('#study-spot');
    await p.waitForSelector('#range-hand .rv-quality');
    assert.match(await p.innerText('#range-hand .rv-quality'),/改变后续打法/);
    await details('#range-hand',[100,100],[200,100]);
    assert.equal(await p.locator('#range-hand .rv-win,#range-hand .rv-loss').count(),0);
    await p.click('#train-selected');
    await p.click('#drill [data-answer="1"]');
    assert.equal(await p.locator('#drill .pr-stats').count(),0);
    await p.click('#close');

    // A ranking reversal must not turn the new best response into an answer.
    const reversal=await solve({locks:[lock(1,'KsKh',0),lock(3,'KsKh',.25)]});
    await drill(reversal);
    await answer(0,/改变后续打法/);
    assert.equal(await p.innerText('#drill [data-loss]'),'75');
    assert.equal(await p.getAttribute('.pr-result.is-best','data-result'),'1');
    await details('#drill',[100,175],[200,175]);
    await p.click('#close');

    // IP never acts again and both options are equal. OOP can improve after
    // this unusual check, despite the low exploitability of the game overall.
    const local=await solve({locks:[lock(0,'AsAd',.001),lock(3,'KsKh',1)]});
    const ip=local.result.nodes[1].combos[0];
    assert.ok(local.result.gap/200<.005);
    assert.ok(ip.action_ev.every(v=>Math.abs(v)<1e-11));
    assert.ok(local.result.river_quality[1].oop_gain>1);
    await drill(local,[1]);
    await answer(0,/双方各自能提高/);
    await details('#drill',[0,0],[0,0]);
    await p.click('#close');

    // A tiny starting weight backed by stable values remains a graded hand.
    const stable=await solve({
      oop:[{combo:'AsAd',weight:5e-7},{combo:'3c4c',weight:1}],
      locks:[lock(0,'3c4c',0),lock(1,'KsKh',1),lock(3,'KsKh',1)]
    });
    assert.ok(stable.result.nodes[0].combos.find(c=>c.combo==='AsAd').reach<1e-6);
    await drill(stable);
    await answer(0,null);
    await details('#drill',[100,100],[100,100]);
    await p.click('#close');

    // Legacy snapshot. This precise holding almost never takes the prior
    // sizing even though the whole range does so nearly 30% of the time.
    const old=require('../docs/examples/BTN-BB-Js8h4c.json');
    const legacy=structuredClone(low);
    delete legacy.result.river_quality;
    await drill(legacy);
    await answer(1,/旧存档.*河牌/);
    await p.click('#close');
    assert.equal(old.result.river_quality,undefined);
    const prev=old.result.nodes[1],bet=prev.actions.findIndex(a=>a.child===4);
    assert.ok(prev.combos.reduce((total,c)=>total+c.strategy[bet]*c.reach,0)>.29);
    assert.ok(prev.combos.find(c=>c.combo==='7s7h').strategy[bet]<1e-4);
    await drill(old,[1,4,5],{group:'77',combo:'7s7h'});
    await answer(1,/之前这些选择/);
    assert.equal(await p.locator('#drill .pr-river').count(),0);
    await p.click('#close');

    // Verify both upload paths reject mismatched source ids and rows, while
    // preserving the last valid range. Rows stay aligned even when locked.
    for(const corrupt of [
      q=>{q[0].source_id++;},q=>{q[0].board[0]='5s';},q=>{q[0].actor='ip';},
      q=>{q[0].rows.reverse();},q=>{q[0].rows[0]=null;},q=>{q[0].rows[0].pop();},
      q=>{q[0].rows[0][1]=.3;},q=>{q[0].rows[0][2]=-1000;},q=>{q[0].ip_gain=-1;},
      q=>{delete q[3];},q=>{q[123]=q[0];}
    ]){
      const invalid=structuredClone(low);
      corrupt(invalid.result.river_quality);
      await p.setInputFiles('#file',payload(invalid));
      await p.waitForSelector('#problem:visible');
      assert.match(await p.innerText('#problem'),/河牌评估/);
      assert.deepEqual(await p.evaluate(()=>solved.result.river_quality),low.result.river_quality);
    }
    const invalid=structuredClone(low);
    invalid.result.river_quality[0].rows.reverse();
    await p.click('#file-menu summary');
    await p.click('#import-drill');
    await p.setInputFiles('#drill-file',payload(invalid));
    await p.waitForSelector('#drill-file-error:visible');
    assert.match(await p.innerText('#drill-file-error'),/河牌评估/);
    assert.ok(!await p.isVisible('#drill-settings'));
    assert.deepEqual(errors,[]);
    console.log('RIVER QUALITY OK · local and continuation risks, suit path, scoring, locks, legacy and invalid snapshots, 320px');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
