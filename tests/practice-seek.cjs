'use strict';
// With the indexed exercises installed on loopback, follow the widest
// one from a blind choice through study. Do not force a hand or answer.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {chromium}=require('playwright');
const base='http://127.0.0.1:'+Number(process.env.LIVEPORT||8787);
const lib='/api/study/practice-library';
const out=process.env.SHOTS;
const frame=page=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
const elapsed=start=>+(performance.now()-start).toFixed(1);

(async()=>{
  const {entries}=await (await fetch(base+lib)).json();
  const i=entries.findIndex(x=>x.oop===1148&&x.ip===1176);
  assert.ok(i>=0);
  if(out)await fs.mkdir(out,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
  const results=[];
  try{
    for(const width of [1360,390]){
      const ctx=await browser.newContext({viewport:{width,height:width===390?850:940},reducedMotion:'reduce'});
      const events=[],errors=[];
      ctx.on('weberror',e=>errors.push(e.error().message));
      ctx.on('request',r=>{
        const url=new URL(r.url()).pathname;
        if(r.method()==='POST'&&(url.startsWith(lib)||url.startsWith('/api/jobs')))events.push(url);
      });
      const p=await ctx.newPage();
      await p.goto(base+'/practice#library');
      const button=p.locator('[data-library-open]').nth(i);
      await button.scrollIntoViewIfNeeded();
      const flop=p.waitForResponse(r=>r.url()===base+lib+'/flop');
      await button.click();
      await p.waitForSelector('[data-answer]');
      const {result}=await (await flop).json();
      const hand=await p.getAttribute('.pr-table','data-hand');
      const node=result.nodes[Number(await p.getAttribute('.pr-table','data-node'))];
      const actual=node.combos.find(c=>c.combo===hand);
      const shot=async(page,name)=>{
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        if(out)await page.screenshot({path:path.join(out,'seek-'+name+'-'+width+'.png'),animations:'disabled'});
      };
      await p.locator('[data-answer]').first().click();
      await p.waitForSelector('[data-result]');
      const ev=(await p.locator('[data-result] b').allInnerTexts()).map(Number);
      assert.equal(ev.length,node.actions.length);
      const fold=node.actions.findIndex(a=>a.label==='Fold');
      const paid=fold<0?(node.pot-entries[i].pot)/2:-actual.action_ev[fold];
      ev.forEach((x,j)=>assert.ok(Math.abs(x-paid-actual.action_ev[j])<.000051));
      await shot(p,'answer');
      const opened=ctx.waitForEvent('page');
      const start=performance.now();
      await p.click('#study-spot');
      const lab=await opened;
      await lab.waitForSelector('#browser:visible,#problem:visible');
      assert.equal(await lab.isVisible('#problem'),false);
      await frame(lab);
      const study_ms=elapsed(start);
      const check=async()=>{
        assert.match(await lab.innerText('#result-label'),/按需读取/);
        assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),hand);
        const cells=await lab.locator('#range-hand .rv-grid > span:nth-child(4n+3)').allInnerTexts();
        assert.equal(cells.length,ev.length);
        cells.forEach((v,j)=>assert.ok(Math.abs(Number(v)-ev[j])<.00051,v+' vs '+ev[j]));
      };
      await check();
      await shot(lab,'range');
      const cards=['Ac','Kd','Qh','Ts'].filter(c=>!hand.includes(c)).slice(0,2);
      const views=[];
      for(const runout of [cards.slice(0,1),cards]){
        await lab.click('#choose-line');
        await lab.click('#board-clear');
        for(const c of runout)await lab.click('#board-deck [data-card="'+c+'"]');
        const reply=lab.waitForResponse(r=>r.url()===base+lib+'/view');
        const begin=performance.now();
        await lab.click('#board-apply');
        await lab.waitForSelector('#board-picker',{state:'hidden'});
        await frame(lab);
        const select_ms=elapsed(begin);
        const res=await reply;
        assert.equal(res.status(),200);
        const doc=await res.json();
        assert.deepEqual(doc.result.export_runout,runout);
        assert.ok(doc.result.nodes.some(n=>n.board.length===runout.length+3));
        assert.ok(doc.io.read_bytes>0&&doc.io.read_bytes<doc.io.archive_bytes/10);
        assert.equal(await lab.innerText('#choose-line'),'换牌 · '+runout.join(' '));
        // Changing future cards must not retroactively condition flop EV.
        await check();
        views.push({runout,select_ms,io:doc.io,decisions:doc.result.nodes.length});
      }
      await shot(lab,'line');
      assert.equal(events.filter(e=>e===lib+'/view').length,2);
      assert.ok(events.every(e=>e===lib+'/view'||e===lib+'/flop'),events.join(','));
      assert.deepEqual(errors,[]);
      results.push({width,hand,node:node.id,ev,study_ms,views,events});
      console.log(width,hand,ev,study_ms,views.map(v=>v.select_ms));
      await ctx.close();
    }
    if(out)await fs.writeFile(path.join(out,'practice-seek-ui.json'),JSON.stringify(results,null,2)+'\n');
    console.log('PASS wide range, same hand and action EV, two future boards per screen, no job or full read');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
