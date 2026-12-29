'use strict';
// Read-only against a running workstation. The seven original public entries
// and the expanded catalog can both be used without changing the test.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {flopScore}=require('./flop-scoring.cjs');
const base='http://127.0.0.1:'+Number(process.env.LIVEPORT||8787);
const library='/api/study/practice-library';
const shots=process.env.SHOTS;
const close=(a,b,e=.000051)=>assert.ok(Math.abs(a-b)<e,a+' vs '+b);
const suits=row=>['','同花','双色','彩虹'][new Set(row.board.map(c=>c[1])).size];
const pair=row=>['','三条','有对子','无对子'][new Set(row.board.map(c=>c[0])).size];
const mean=a=>a.reduce((v,n)=>v+n,0)/a.length;

(async()=>{
  const catalog=await (await fetch(base+library)).json();
  assert.ok(catalog.enabled&&catalog.entries.length>=7,'Use a workstation with the public practice library installed');
  const rows=catalog.entries;
  if(shots)await fs.mkdir(shots,{recursive:true});
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
  const errors=[],results=[];
  try{
    for(const width of [1360,390,320]){
      const mix=width===320;
      const context=await browser.newContext({viewport:{width,height:width>700?960:840},reducedMotion:'reduce'});
      context.on('page',page=>page.on('pageerror',e=>errors.push(e.message)));
      const p=await context.newPage();
      p.setDefaultTimeout(12000);
      if(process.env.POKERLAB_WEB_OVERLAY)await context.route(u=>/^\/(?:practice|lab)(?:\.js|\.css)?$/.test(u.pathname),r=>{
        const file=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',file.includes('.')?file:file+'.html')});
      });
      const traffic=[];
      let cutRead=false;
      await context.route('**/api/**',r=>{
        const req=r.request(),url=new URL(req.url()).pathname;
        if(req.method()==='GET')return r.continue();
        traffic.push(url);
        if(cutRead&&url===library+'/flop')return r.abort('connectionreset');
        if(req.method()==='POST'&&['/api/study/book_ranges',library+'/flop',library+'/view'].includes(url))return r.continue();
        errors.push('Unexpected API write or full load '+req.method()+' '+url);
        return r.abort();
      });
      const shot=async name=>{
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
          [...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth+1)),name+' overflow '+width);
        if(shots)await p.screenshot({path:path.join(shots,'practice-set-'+name+'-'+width+'.png'),animations:'disabled',fullPage:!await p.isVisible('dialog[open]')});
      };
      const decisions=[];
      await p.goto(base+'/practice#library');
      await p.waitForSelector('[data-library-open]');
      assert.equal(await p.locator('[data-library-open]').count(),rows.length);
      await shot('shelf');
      await p.click('#library-filter summary');
      const filter=async(k,value,n)=>{
        await p.selectOption('#filter-'+k,value);
        assert.equal(await p.locator('[data-library-open]').count(),n,k+' '+value);
        assert.equal(await p.isDisabled('#set-start'),!n);
      };
      for(const [k,f] of [['suits',suits],['pair',pair],['players',row=>row.line.split('-')[1]+' 人桌'],
        ['stakes',row=>{const a=row.line.split('-');return a[4]+' / '+a[5]+(+a[7]?' · 前注 '+a[7]:'');}],
        ['buyin',row=>{const a=row.line.split('-');return a[6]+' 筹码 · '+Number((a[6]/a[5]).toFixed(2))+' BB';}]]){
        for(const value of new Set(rows.map(f)))await filter(k,value,rows.filter(row=>f(row)===value).length);
        await filter(k,'',rows.length);
      }
      await filter('suits','同花',rows.filter(r=>suits(r)==='同花').length);
      await filter('pair','有对子',0);
      await p.click('#filter-reset');
      for(const [k,selector] of [['line','.pr-archive-cards strong'],['menu','.pr-archive-menu']]){
        const opts=await p.locator(selector).allTextContents();
        const value=opts.at(-1);
        await filter(k,value,opts.filter(v=>v===value).length);
        assert.ok((await p.locator(selector).allTextContents()).every(s=>s===value));
        await filter(k,'',rows.length);
      }
      await shot('filters');
      await p.click('#library-filter summary');
      await p.uncheck('#set-check');
      assert.ok(await p.isDisabled('#set-start'));
      const rainbow=rows.filter(r=>suits(r)==='彩虹');
      const included=[rainbow[0],rainbow.at(-1)];
      if(mix){
        await p.click('#library-filter summary');
        await filter('suits','彩虹',rainbow.length);
        await p.click('#library-filter summary');
        await p.uncheck('#set-check');
        await p.locator('[data-set-include]').first().check();
        await p.locator('[data-set-include]').last().check();
        await p.selectOption('#set-mode','frequency');
      }else{
        await p.check('#set-check');
        if(width===390)await p.selectOption('#set-size','5');
      }
      const n=mix?2:width===390?5:rows.length;
      assert.match(await p.innerText('#set-start'),new RegExp(' '+n+' 题'));
      assert.deepEqual(traffic,[]);
      const seen=new Set();
      const blind=mix?'[data-frequency]':'[data-answer]';
      for(let i=0;i<n;i++){
        const load=p.waitForResponse(r=>r.url()===base+library+'/flop');
        await p.click(i?'#next':'#set-start');
        const response=await load;
        assert.ok(response.ok(),String(response.status()));
        const id=response.request().postDataJSON().entry;
        const saved=rows.find(row=>row.entry===id);
        assert.ok(saved&&!seen.has(id),'Each library entry must appear exactly once');
        seen.add(id);
        if(mix)assert.ok(included.includes(saved));
        const doc=await response.json(),{result}=doc;
        await p.waitForSelector(blind+':visible');
        assert.equal(await p.locator('[data-result],[data-loss],[data-mix-result],[data-deviation],.is-best').count(),0);
        assert.equal(await p.locator('.pr-back').count(),2);
        assert.ok((await p.innerText('#set-counter')).endsWith((i+1)+' / '+n));
        const hand=await p.getAttribute('.pr-table','data-hand');
        const node=result.nodes[Number(await p.getAttribute('.pr-table','data-node'))];
        const c=node.combos.find(row=>row.combo===hand);
        assert.equal(await p.locator('.pr-ranges[open],.pr-sample').count(),0);
        assert.match(await p.innerText('.pr-ranges summary'),/完整翻前范围与下注设置/);
        if(node.actions.some(a=>a.label==='Fold')){
          const price=Number((await p.innerText('.pr-price')).match(/跟注需 (\d+)/)[1]);
          assert.ok((await p.innerText('.pr-scope')).includes('跟注后底池 '+(node.pot+price)));
        }
        if(!i){
          await p.click('.pr-ranges summary');
          assert.ok(await p.isVisible('#study-full')&&await p.isVisible('.pr-structure'));
          await p.click('.pr-ranges summary');
        }
        assert.deepEqual(node.board,saved.board);
        const top=Math.max(...c.action_ev);
        const chosen=c.action_ev.indexOf(i%2?top:Math.min(...c.action_ev));
        const loss=top-c.action_ev[chosen],ratio=loss/node.pot;
        const deviation=1-c.strategy[chosen];
        const {scored,br,reasons}=flopScore(doc,node,c),uncertain=!scored;
        decisions.push({entry:id,hand,node:node.id,chosen,ev:c.action_ev,pot:node.pot,ratio,deviation,uncertain,br,reasons});
        if(!i)await shot('blind');
        if(mix){
          await p.fill('[data-frequency="'+chosen+'"]','100');
          await p.click('#mix-submit');
        }else await p.click('[data-answer="'+chosen+'"]');
        close(Number(await p.innerText('[data-loss]')),loss);
        assert.equal((await p.innerText('.pr-summary')).includes('仅供比较'),uncertain);
        assert.equal(await p.locator('#feedback [data-br-ev]').count(),br?.length||0);
        assert.equal(await p.getAttribute('#set-meter','value'),String(i+1));
        if(!i&&!mix){
          const popup=context.waitForEvent('page');
          await p.click('#study-spot');
          const lab=await popup;
          await lab.waitForSelector('#browser:visible');
          assert.match(await lab.innerText('#result-label'),/题库/);
          await lab.close();await p.bringToFront();
          await p.click('#retry');
          const passive=node.actions.findIndex(a=>/^(Check|Call )/.test(a.label));
          await p.click('[data-answer="'+passive+'"]');
          assert.equal(await p.getAttribute('#set-meter','value'),'1');
          await p.click('#advance');
          await p.waitForSelector('[data-answer]:visible,#pr-finish:not(:empty):visible,#pr-alert:not(:empty):visible');
          assert.ok(!await p.isVisible('#pr-alert:not(:empty)'));
          if(await p.isVisible('[data-answer]')){
            assert.match(await p.innerText('.pr-caption'),/继续决策/);
            assert.equal(await p.getAttribute('.pr-table','data-hand'),hand);
            await p.click('[data-answer="0"]');
            assert.equal(await p.getAttribute('#set-meter','value'),'1');
          }
          await p.click('#set-report');
          assert.match(await p.innerText('#set-tally'),/^已答 1 /);
          await p.click('#set-again');
        }
      }
      assert.equal(seen.size,n);
      await p.click('#next');
      await p.waitForSelector('#set-dialog:visible');
      assert.equal(await p.innerText('#set-title'),'本组结束');
      const scored=decisions.filter(d=>!d.uncertain);
      assert.ok((await p.innerText('#set-tally')).includes('计分 '+scored.length+' 题'));
      if(scored.length){
        const loss=(await p.innerText('[data-set-loss]')).replace(/[<>]/g,'');
        close(parseFloat(loss),100*mean(scored.map(d=>d.ratio)),.01001);
        if(mix)close(parseFloat(await p.innerText('[data-set-score]')),100*mean(scored.map(d=>d.deviation)),.00501);
        else assert.equal(await p.innerText('[data-set-score]'),scored.filter(d=>d.ratio<=.005).length+' / '+scored.length);
      }else assert.equal(await p.innerText('[data-set-score]'),'—');
      await shot('report');
      if(width===1360&&await p.locator('#set-hands [data-queue]').count()){
        const missed=decisions.find(d=>!d.uncertain&&d.ratio>.005);
        const queued=p.locator('#set-hands [data-queue]').first();
        if(!await queued.isVisible())await queued.locator('..').locator('summary').click();
        await queued.click();
        await p.waitForSelector('[data-answer]:visible');
        assert.equal(await p.getAttribute('.pr-table','data-hand'),missed.hand);
        assert.equal(Number(await p.getAttribute('.pr-table','data-node')),missed.node);
        assert.match(await p.innerText('.pr-caption'),/错题复练/);
      }else{
        await p.click('#set-again');
        await p.waitForSelector(blind+':visible');
        assert.equal(await p.getAttribute('#set-meter','value'),'0');
        await p.click('#set-report');await p.click('#set-leave');
        await p.waitForSelector('[data-library-open]');
        assert.ok(await p.isHidden('#set-progress'));
      }
      // A disconnected archive must never trigger a solve or count as a hit.
      // Drop an actual read on a fresh page; do not synthesize any response.
      if(width===390){
        await p.reload();
        await p.waitForSelector('[data-library-open]');
        await p.uncheck('#set-check');
        await p.locator('[data-set-include]').first().check();
        cutRead=true;
        await p.click('#set-start');
        await p.waitForSelector('.pr-failure');
        assert.match(await p.innerText('#preparing'),/未重新计算/);
        await p.getByRole('button',{name:'跳过本题'}).click();
        await p.waitForSelector('#set-dialog:visible');
        assert.equal(await p.innerText('[data-set-score]'),'—');
        assert.equal(await p.innerText('[data-set-loss]'),'—');
        assert.match(await p.innerText('#set-tally'),/已答 0 \/ 1 题 · 计分 0 题 · 跳过 1 题/);
        cutRead=false;
        await p.click('#set-again');await p.waitForSelector('[data-answer]:visible');
        assert.equal(await p.getAttribute('#set-meter','value'),'0');
      }
      results.push({width,decisions,traffic});
      console.log('PASS',width,n,'distinct saved flops,',scored.length,'graded first answers',mix?'frequency':'action');
      await context.close();
    }
    assert.deepEqual(errors,[]);
    if(shots)await fs.writeFile(path.join(shots,'practice-set.json'),JSON.stringify(results,null,2)+'\n');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
