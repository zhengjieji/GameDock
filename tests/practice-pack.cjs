'use strict';
// Run against a loopback server with the public exercises installed.
// Use native clicks and the actual on-screen decision, never a supplied hand.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {chromium}=require('playwright');
const root='http://127.0.0.1:'+Number(process.env.LIVEPORT||8787);
const lib='/api/study/practice-library';
const shots=process.env.SHOTS;

(async()=>{
  const catalog=await (await fetch(root+lib)).json();
  assert.equal(catalog.enabled,true);
  assert.equal(catalog.entries.length,40);
  assert.equal(new Set(catalog.entries.map(r=>r.line)).size,40);
  assert.deepEqual([...new Set(catalog.entries.map(r=>Number(r.line.split('-')[1])))].sort(),[2,3,4,5,6,7,8,9]);
  assert.ok(catalog.entries.every(r=>r.mean_gap_pct>=0&&r.mean_gap_pct<=.1));
  if(shots)await fs.mkdir(shots,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
  const events=[],results=[],errors=[];
  try{
    for(const width of [1360,390]){
      const context=await browser.newContext({viewport:{width,height:width===390?850:960},reducedMotion:'reduce'});
      const p=await context.newPage();
      p.setDefaultTimeout(12000);
      p.on('pageerror',e=>errors.push(e.message));
      p.on('request',r=>{
        if(r.method()!=='POST')return;
        const u=new URL(r.url()).pathname;
        if(u.startsWith('/api/jobs')||u.startsWith(lib+'/'))events.push(u);
      });
      const shot=async name=>{
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
          [...document.querySelectorAll('dialog[open]')].every(x=>x.scrollWidth<=x.clientWidth+1)),name);
        if(shots)await p.screenshot({path:path.join(shots,name+'-'+width+'.png'),animations:'disabled',fullPage:true});
      };
      for(let i=0;i<catalog.entries.length;++i){
        const row=catalog.entries[i];
        await p.goto(root+'/practice#library');
        await p.waitForSelector('[data-library-open]');
        assert.equal(await p.locator('[data-library-open]').count(),catalog.entries.length);
        if(i===0)await shot('library-pack');
        const button=p.locator('[data-library-open]').nth(i);
        await button.scrollIntoViewIfNeeded();
        const response=p.waitForResponse(r=>r.url()===root+lib+'/flop'&&r.ok());
        const begin=performance.now();
        await button.click();
        await p.waitForSelector('[data-answer]:visible');
        await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
        const decision_ms=+(performance.now()-begin).toFixed(1);
        const loaded=await response;
        assert.equal(loaded.request().postDataJSON().line,row.line);
        const {request,result}=await loaded.json();
        assert.equal(result.iterations,row.iterations);
        assert.equal(request.ip.length,row.ip);
        assert.equal(request.oop.length,row.oop);
        assert.equal(await p.locator('[data-result]').count(),0);
        const table=p.locator('.pr-table');
        const hand=await table.getAttribute('data-hand');
        const node=result.nodes[Number(await table.getAttribute('data-node'))];
        assert.deepEqual(node.board,row.board);
        const c=node.combos.find(v=>v.combo===hand);
        assert.ok(c&&c.action_ev.every(Number.isFinite));
        const top=Math.max(...c.action_ev);
        const action=c.action_ev.indexOf(Math.min(...c.action_ev));
        const fold=node.actions.findIndex(x=>x.label==='Fold');
        const already=fold>=0?-c.action_ev[fold]:(node.pot-row.pot)/2;
        const tag=row.line.includes('Js8h4c')&&row.line.endsWith('~m13.33,75.70.1.0')?'dual':row.oop>1100?'wide':'';
        if(tag)await shot('library-'+tag+'-blind');
        await p.click('[data-answer="'+action+'"]');
        await p.waitForSelector('[data-result]');
        for(const [j,ev] of c.action_ev.entries()){
          const el=p.locator('[data-result="'+j+'"]');
          assert.ok(Math.abs(Number(await el.locator('b').innerText())-ev-already)<.000051);
          assert.equal(await el.evaluate(x=>x.classList.contains('is-best')),ev===top);
          const pct=await el.locator('i').evaluate(x=>parseFloat(x.style.getPropertyValue('--fill')));
          assert.ok(Math.abs(pct-c.strategy[j]*100)<1e-6);
        }
        const loss=Number(await p.innerText('[data-loss]'));
        assert.ok(Math.abs(loss-(top-c.action_ev[action]))<.000051);
        if(tag)await shot('library-'+tag+'-answer');
        results.push({width,line:row.line,hand,node:node.id,decision_ms,actions:node.actions.map(a=>a.label),
          ev:c.action_ev.map(v=>v+already),strategy:c.strategy,chosen:action,loss});
        await p.goto('about:blank');
      }
      await context.close();
    }
    assert.deepEqual(errors,[]);
    assert.deepEqual(events,Array(catalog.entries.length*2).fill(lib+'/flop'));
    if(shots)await fs.writeFile(path.join(shots,'practice-pack.json'),JSON.stringify(results,null,2)+'\n');
    console.log('PASS 40 saved exercises × desktop and mobile, 80 blind decisions and per-action EV checks, no solve or full tree reads');
    for(const w of [1360,390])console.log(w,results.filter(r=>r.width===w).map(r=>r.decision_ms).join(' '));
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
