'use strict';
// Use the shipped public positions and the real trainer. Only static web
// assets may be overlaid. The second server explicitly disables the library.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const binary=process.env.POKERLAB_BIN||'target/release/pokerlab';
  const dir=process.env.POKERLAB_LIBRARY;
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
  const shots=process.env.SHOTS;
  if(shots)await mkdir(shots,{recursive:true});
  async function scenario(enabled){
    const args=enabled?(dir?['--preflop-library',dir]:[]):['--no-preflop-library'];
    const proc=spawn(binary,['--bind','127.0.0.1:0',...args],{windowsHide:true});
    proc.stderr.pipe(process.stderr);
    const page=await browser.newPage({viewport:{width:1360,height:960},reducedMotion:'reduce'});
    page.setDefaultTimeout(30000);
    try{
      const banner=await Promise.race([once(proc.stdout,'data'),once(proc,'exit').then(()=>null)]);
      assert.ok(banner,'server could not open library');
      const base=String(banner[0]).trim().split(/\s+/)[1];
      if(process.env.POKERLAB_WEB_OVERLAY)
        await page.route(/\/(?:practice\/preflop|preflop\.(?:js|css))(\?.*)?$/,r=>{
          const file=path.basename(new URL(r.request().url()).pathname);
          return r.fulfill({path:path.join('apps/web',file==='preflop'?'preflop.html':file)});
        });
      const sent=[],drill=[],errors=[];
      page.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
      page.on('request',r=>{
        if(r.url().includes('/api/study/'))sent.push({name:path.basename(r.url()),body:r.postDataJSON()});
      });
      page.on('response',r=>{
        if(r.url().endsWith('/preflop_drill'))drill.push({q:r.request().postDataJSON(),data:r.json()});
      });
      const at=s=>page.locator(s),click=s=>at(s).click(),wait=s=>at(s).first().waitFor(),text=s=>at(s).innerText();
      const resize=width=>page.setViewportSize({width,height:width>600?960:844});
      const shot=async (name,selector)=>{
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        if(selector)assert.ok(await at(selector).evaluate(x=>x.scrollWidth<=x.clientWidth+1),'overflow: '+selector);
        if(shots)await page.screenshot({path:path.join(shots,'library-'+name+'.png'),animations:'disabled'});
      };
      const open=async (from='#pf-library')=>{
        const reply=page.waitForResponse(r=>r.url().endsWith('/preflop_library'));
        await click(from);
        const response=await reply;
        assert.ok(response.ok());
        assert.equal(response.request().method(),'POST');
        assert.deepEqual(response.request().postDataJSON(),{});
        return response.json();
      };
      const spot=(id,mode='play')=>'[data-spot="'+id+'"] [data-'+mode+']';
      const prep=async()=>{
        await wait('#pf-deal');
        const {q,data}=drill.at(-1);
        const r=await data;
        assert.equal(q.training_seed,undefined);
        assert.ok(!q.answer&&!q.inspect&&!q.adaptive&&!r.book&&!r.adaptive&&!r.evaluation&&!r.answer);
        assert.equal(await at('#pf-prompt [data-policy],#pf-prompt [data-result]').count(),0);
        assert.equal(await at('#pf-view .seat:not(.mine) .face').count(),0);
        return {q,r};
      };
      const model=async (key='adaptive',hit=true,index=-1)=>{
        const {q,data}=drill.at(index),r=await data,m=r[key];
        assert.ok(m,r.adaptive_error||JSON.stringify(r).slice(0,180));
        assert.equal(m.policy_source==='library',hit);
        assert.equal(m.seed,q.seed);
        assert.equal(m.training_seed,q.training_seed??q.seed);
        if(hit)assert.equal(m.training_seed,42);
        assert.equal(m.table.length,169);
        return {q,m};
      };
      const blind=async()=>{
        assert.equal(await at('#pf-view .seat.mine .face').count(),2);
        assert.equal(await at('#pf-prompt .pf-result, #pf-prompt [data-policy]').count(),0);
      };
      await page.goto(base+'/practice/preflop?mode=cash');
      const initial=await prep();
      assert.equal(sent.length,1);
      const menu=await open();
      if(!enabled){
        assert.equal(menu.count,0);
        await wait('#pf-found:has-text("现场训练")');
        await click('#pf-catalog [data-close]');
        assert.equal(sent.length,2);
        await click('#pf-study');
        await wait('#pf-grid [data-class]');
        const live=await model('adaptive',false);
        assert.equal(live.q.training_seed,undefined);
        assert.equal(live.q.seed,initial.q.seed);
        assert.equal(await at('#pf-chart [data-policy=library]').count(),0);
        assert.deepEqual(errors,[]);
        return;
      }
      assert.ok(menu.count>=4,'set POKERLAB_LIBRARY to the built preflop library');
      assert.equal(menu.count,menu.entries.length);
      for(const x of menu.entries){
        assert.equal(x.actors.length,x.request.history.length);
        assert.ok(Object.keys(x.request).every(k=>['players','sb','bb','ante','buy_in','stacks','history','include_to'].includes(k)));
      }
      await wait(spot('cash-6-btn-hj-100'));
      assert.equal(sent.length,2,'opening the list cannot trigger a deal or evaluation');
      assert.equal(await at('[data-spot]').count(),Math.min(30,menu.count));
      if(menu.count>30){
        await click('#pf-load-more');
        const visible=await at('[data-spot]').evaluateAll(items=>items.map(x=>x.dataset.spot));
        assert.deepEqual(visible,menu.entries.slice(0,60).map(x=>x.id));
        await page.locator('#pf-entries').evaluate(e=>e.scrollTop=0);
      }
      assert.match(await text('[data-spot=cash-6-btn-hj-100]'),/1 \/ 2.*100 BB.*HJ 加注到 5/s);
      await shot('catalog','#pf-catalog');
      await resize(320);await shot('small','#pf-entries');
      await resize(390);await shot('mobile','#pf-catalog');
      await page.selectOption('#pf-seats','3');
      await page.fill('#pf-search','BTN 85');
      const deep='three-sb-vs-btn-85';
      await wait(spot(deep));
      // Larger tiers contain several legitimate matches for BTN and 85.
      const found=await at('[data-spot]').evaluateAll(items=>items.map(x=>x.dataset.spot));
      const byId=new Map(menu.entries.map(e=>[e.id,e]));
      assert.ok(found.every(id=>byId.get(id).request.players===3));
      assert.equal(new Set(found).size,found.length);
      if(menu.count===2560)assert.ok(found.length>1);
      await page.fill('#pf-search',deep);
      assert.equal(await at('[data-spot]:not([data-spot="'+deep+'"])').count(),0);
      assert.match(await text('[data-spot="'+deep+'"]'),/前注 1.*237.7 BB.*24.*85/s);
      await click('[data-spot="'+deep+'"] summary');
      assert.match(await text('[data-spot="'+deep+'"] details'),/2,491.*2,377.*2,237/);
      await shot('deep','#pf-catalog');
      await page.fill('#pf-search','QQQQQ');assert.equal(await at('[data-spot]').count(),0);
      await page.fill('#pf-search','');await page.selectOption('#pf-seats','');
      await click(spot(deep));
      const first=await prep();
      assert.deepEqual(first.q.stacks,[2491,2377,2237]);
      assert.equal(first.q.include_to,85);
      assert.equal(first.r.position.actor,1);
      assert.equal(first.r.position.pot,menu.entries.find(e=>e.id===deep).pot);
      assert.equal(first.q.hero,undefined);
      const buttons=await at('[data-pf-act]').evaluateAll(items=>items.map(b=>[+b.dataset.pfAct,b.dataset.action,+b.dataset.to]));
      assert.deepEqual(buttons.map(([,a,to])=>a==='raise_to'?to:a),['fold','call',64,85,91,'all_in']);
      for(const [i,action,to] of buttons)assert.deepEqual(first.r.choices[i],{action,to});
      assert.ok(Number.isSafeInteger(first.q.deal_seed));
      await blind();
      for(const width of [320,390]){
        await resize(width);
        assert.ok(await at('.pf-bar nav.tabs a').evaluateAll(links=>links.every(a=>{
          const r=document.createRange();r.selectNodeContents(a);
          return r.getClientRects().length===1;
        })));
        await shot('question-'+width,'#pf-prompt');
      }
      await click('#pf-deal');
      const second=await prep();
      assert.notEqual(second.q.deal_seed,first.q.deal_seed);
      assert.notEqual(second.q.seed,first.q.seed);
      assert.equal(second.q.include_to,85);
      await click('#pf-config');await wait('#pf-fixed');
      await page.fill('#pf-cards','AsKd');
      await click('#pf-form button[type=submit]');
      await at('#pf-editor').waitFor({state:'hidden'});
      const fixed=await prep();
      assert.equal(fixed.q.hero,'AsKd');
      assert.deepEqual(fixed.q.history,first.q.history);
      assert.equal(fixed.q.include_to,85);
      await click('#pf-study');await wait('#pf-chart [data-policy=library]');
      const loaded=await model();
      assert.equal(loaded.q.seed,fixed.q.seed);
      assert.ok(loaded.q.inspect&&!loaded.q.answer);
      await click('[data-class=AA]');await click('#pf-inspect');
      await wait('#pf-info [data-mix] span:nth-child(3)');
      const combo=await model();
      assert.notEqual(combo.q.hero,loaded.q.hero);
      assert.equal(combo.q.seed,loaded.q.seed);
      assert.deepEqual(combo.m.table,loaded.m.table);
      assert.equal(combo.q.include_to,85);
      for(const selector of ['[data-filter]','[data-mix]']){
        const order=await at(selector).evaluateAll(items=>items.map(x=>Number(x.dataset.filter??x.dataset.mix)));
        assert.deepEqual(order,buttons.map(b=>b[0]));
      }
      await click('[data-source=book]');
      assert.equal(await at('#pf-chart [data-policy]').count(),0);
      await click('[data-source=adaptive]');
      await shot('range-mobile','#pf-chart');
      // Keep the preset 85 when adding 103. Follow the changed strategy all
      // the way through precision, whole-range EV, and a different retry.
      await click('#pf-chart [data-close]');
      await page.fill('#pf-to','103');
      await click('#pf-bet');await wait('#pf-range');
      const two=await model('adaptive',false);
      assert.deepEqual([two.q.include_to,two.q.second_to,two.q.answer.to],[85,103,103]);
      const menuTwo=two.m.actions.filter(a=>a.action==='raise_to').map(a=>a.to).sort((a,b)=>a-b);
      assert.deepEqual(menuTwo,[64,85,91,103]);
      await click('#pf-precise');await wait('#pf-precision-back');
      const precise=await model('precision',false);
      assert.deepEqual(precise.m.table,two.m.table);
      assert.deepEqual([precise.q.include_to,precise.q.second_to],[85,103]);
      await shot('two-prices','#pf-precision');
      await click('#pf-precision-back');await click('#pf-retry');
      await click('[data-action=raise_to][data-to="85"]');await wait('#pf-range');
      const retryTwo=await model('adaptive',false);
      assert.deepEqual(retryTwo.m.table,two.m.table);
      assert.equal(retryTwo.q.answer.to,85);
      await click('#pf-range');await wait('#pf-chart [data-policy=live]');
      assert.equal(await at('#pf-legend [data-filter]').count(),7);
      await click('#pf-mode');await wait('#pf-redraw');
      const bothRange=await model('range_eval',false);
      assert.deepEqual(bothRange.m.table.map(x=>x.frequencies),two.m.table.map(x=>x.frequencies));
      await resize(1360);
      await open('#pf-chart-library');
      await click(spot('hu-10-first','analyze'));
      await wait('#pf-chart [data-policy=library]');
      await page.waitForFunction(()=>document.querySelector('#pf-chart-bar')?.textContent.includes('首位行动'));
      const direct=await model();
      assert.ok(direct.q.inspect&&!direct.q.answer);
      assert.equal(direct.q.players,2);
      assert.equal(direct.q.buy_in,20);
      assert.match(await text('#pf-stats'),/首答 0/);
      await click('#pf-mode');await wait('#pf-redraw');
      const reference=await model('range_eval');
      assert.equal(reference.q.seed,direct.q.seed);
      assert.deepEqual(reference.m.table.map(r=>r.frequencies),direct.m.table.map(r=>r.frequencies));
      await click('#pf-redraw');await wait('#pf-refit');
      const redraw=await model('range_eval');
      assert.notEqual(redraw.q.seed,direct.q.seed);
      await click('#pf-refit');await wait('[data-stage=refit]');
      const refit=await model('range_eval',false);
      assert.notEqual(refit.q.training_seed,42);
      assert.equal(refit.q.seed,redraw.q.seed);
      await wait('#pf-chart [data-policy=live]');
      await click('[data-stage=reference]');await wait('#pf-chart [data-policy=library]');
      await click('[data-class="84o"]');
      assert.match(await text('#pf-chart-bar'),/2 人.*1 \/ 2.*10 BB/);
      const row=reference.m.table.find(x=>x.class==='84o');
      const primary=row.frequencies.indexOf(Math.max(...row.frequencies));
      const best=row.ev.indexOf(Math.max(...row.ev));
      assert.equal(primary,0);
      assert.equal(+await at('.pf-strategy').getAttribute('data-primary'),primary);
      assert.equal(+await at('.pf-strategy').getAttribute('data-peak'),best);
      assert.match(await text('.pf-strategy'),/最常用.*弃牌.*最高估值.*BB/s);
      await shot('range','#pf-chart');
      const right=await at('#pf-right').inputValue(),n=drill.length;
      await click('#pf-primary');
      assert.equal(await at('#pf-left').inputValue(),String(primary));
      assert.equal(await at('#pf-right').inputValue(),right);
      assert.equal(await at('#pf-primary').count(),0);
      assert.match(await text('#pf-gap'),/弃牌/);
      assert.equal(drill.length,n);
      await click('#pf-chart [data-close]');
      await open();
      await click(spot('hu-10-defend'));
      const defend=await prep();
      assert.equal(defend.q.history[0].action,'all_in');
      assert.equal(defend.r.position.actor,1);
      await click('#pf-config');await page.fill('#pf-cards','AsAh');
      await click('#pf-form button[type=submit]');await at('#pf-editor').waitFor({state:'hidden'});
      const aa=await prep();
      const index=drill.length;
      await click('[data-action=call]');await wait('#pf-range');
      const answer=await model();
      assert.equal(answer.q.seed,aa.q.seed);
      assert.equal(answer.q.answer.action,'call');
      await wait('#pf-prompt [data-policy=library]');
      await click('#pf-verify');await wait('#pf-compare');
      const checked=await Promise.all(drill.slice(index).map(async r=>(await r.data).adaptive));
      assert.equal(checked.length,4);
      assert.equal(checked[1].training_seed,42);
      assert.equal(checked[1].policy_source,'library');
      assert.notEqual(checked[1].seed,answer.q.seed);
      assert.deepEqual(checked[1].table,checked[0].table);
      assert.equal(new Set(checked.slice(1).map(m=>m.training_seed)).size,3);
      assert.ok(checked.slice(2).every(m=>m.seed===answer.q.seed&&m.policy_source!=='library'));
      await shot('verified','#pf-prompt');
      await click('#pf-retry');await blind();
      await click('[data-action=call]');await wait('#pf-range');
      const again=await model();
      assert.deepEqual(again.q,answer.q);
      assert.deepEqual(again.m.actions,answer.m.actions);
      assert.match(await text('#pf-stats'),/首答 1/);
      await open();await click(spot('hu-10-first'));
      const plain=await prep();
      assert.ok(!plain.r.choices.some(a=>a.to===13));
      await page.fill('#pf-to','13');
      await click('#pf-study');await wait('#pf-chart [data-policy=live]');
      const extra=await model('adaptive',false);
      assert.equal(extra.q.training_seed,42);
      assert.equal(extra.q.include_to,13);
      assert.ok(extra.m.actions.some(a=>a.to===13));
      await click('#pf-chart [data-close]');
      await click('[data-action=raise_to][data-to="13"]');await wait('#pf-range');
      const actual=await model('adaptive',false);
      assert.deepEqual(actual.q.answer,{action:'raise_to',to:13});
      assert.deepEqual(actual.m.table,extra.m.table);
      assert.equal(actual.q.seed,plain.q.seed);
      await wait('#pf-prompt [data-policy=live]');
      assert.match(await text('#pf-stats'),/首答 1/);
      // A different wager entered directly on a new, blind question must
      // also use the changed action set, even if it triggers auto-review.
      await open();await click(spot('hu-10-first'));
      const fresh=await prep();
      assert.notEqual(fresh.q.seed,plain.q.seed);
      assert.equal(fresh.q.include_to,undefined);
      const newIndex=drill.length;
      await page.fill('#pf-to','13');
      await click('#pf-bet');await wait('#pf-range');
      const freshAnswer=await model('adaptive',false,newIndex);
      assert.equal(freshAnswer.q.training_seed,42);
      assert.equal(freshAnswer.q.seed,fresh.q.seed);
      assert.equal(freshAnswer.q.include_to,13);
      assert.deepEqual(freshAnswer.q.answer,{action:'raise_to',to:13});
      assert.deepEqual(freshAnswer.m.table,extra.m.table);
      await at('#pf-stop').waitFor({state:'hidden'});
      await wait('#pf-prompt [data-policy=live]');
      assert.match(await text('#pf-stats'),/首答 2/);
      await shot('custom','#pf-prompt');
      await click('#pf-config');await click('#pf-manual');await wait('#pf-settings');
      await click('#pf-form button[type=submit]');await at('#pf-editor').waitFor({state:'hidden'});
      const manual=await prep();
      assert.equal(manual.q.players,initial.q.players);
      assert.equal(manual.q.include_to,undefined);
      assert.deepEqual(errors,[]);
      console.log('LIBRARY OK ·',menu.count,'public positions, independent deals, 169 classes, replay, refits and custom sizing');
    }catch(e){
      const visible=await page.locator('dialog[open],#pf-prompt').allInnerTexts().catch(()=>[]);
      console.error(visible.map(v=>v.slice(0,300)));throw e;
    }finally{await page.close();proc.kill();}
  }
  try{await scenario(true);await scenario(false);console.log('EMPTY LIBRARY OK · ordinary training preserved');}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
