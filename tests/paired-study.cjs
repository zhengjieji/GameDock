'use strict';
// Verify the product flow from a filtered report back to the identical exercise.
// No synthetic jobs, client-side answer injection or API interception.
const {chromium}=require('playwright');
const {flopScore}=require('./flop-scoring.cjs');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs/promises'),path=require('node:path');
const close=(v,expected)=>assert.ok(Math.abs(+v-expected)<=.000051,v+' vs '+expected);
const board=r=>r.board.join('');
const mean=ns=>ns.reduce((s,n)=>s+n,0)/ns.length;
const exe=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
(async()=>{
  const srv=spawn(exe,['--bind','127.0.0.1:0','--no-preflop-library'],{windowsHide:true});
  let browser;
  try{
    const base=String((await once(srv.stdout,'data',{signal:AbortSignal.timeout(15000)}))[0]).trim().split(/\s+/)[1];
    const url=base+'/api/study/practice-pack';
    const {entries}=await (await fetch(url)).json();
    assert.equal(entries.length,120);
    const cases=entries.filter(e=>e.line.startsWith('b2-6-1-3-5-10-1000-0-25-83-'));
    assert.equal(cases.length,43);
    const start=cases.find(r=>board(r)==='AsKh7d');
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const ctx=await browser.newContext({viewport:{width:1360,height:960}});
    let p=await ctx.newPage();
    const errors=[],unexpected=[],reads=[];
    const track=q=>q.on('pageerror',e=>errors.push(e.message));
    ctx.on('page',track);track(p);
    const observe=r=>{
      if(/\/api\/(?:jobs|study\/(?:practice-library|book_ranges))/.test(r.url()))unexpected.push(r.url());
      if(r.url()===url+'/flop')reads.push(r);
    };
    ctx.on('request',observe);
    p.setDefaultTimeout(25000);
    const sel=(id,v)=>p.selectOption('#flop-'+id,v);
    const count=()=>p.locator('#flop-rows article').count();
    const show=async(name,w)=>{
      await p.setViewportSize({width:w,height:w<680?860:960});
      const overflow=await p.locator('#flop-dialog,.fr-focus,#flop-rows article,.fr-detail').evaluateAll(es=>
        es.filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>e.outerHTML.slice(0,120)));
      assert.deepEqual(overflow,[]);
      if(process.env.SHOTS){
        await fs.mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,'paired-'+name+'-'+w+'.png'),animations:'disabled'});
      }
    };
    await p.goto(base+'/practice#flops');
    await p.waitForSelector('[data-pack-related="'+start.entry+'"]');
    await p.fill('#pack-ranks','7ka');
    assert.equal(await p.locator('[data-pack-single]').count(),8);
    await p.click('[data-pack-related="'+start.entry+'"]');
    assert.equal(await p.locator('[data-pack-single]').count(),43);
    const begin=performance.now();
    await p.click('#pack-compare');
    await p.waitForSelector('#flop-rows article');
    const elapsed=Math.round(performance.now()-begin);
    assert.equal(await count(),43);
    assert.equal(reads.length,43);
    const docs=new Map(),reports=new Map();
    for(const req of reads){
      const res=await req.response();
      assert.ok(res.ok());
      const doc=await res.json();
      docs.set(board(doc.request),doc.result.nodes);
      reports.set(board(doc.request),doc);
    }
    assert.equal(docs.size,43);
    const report={version:(await (await fetch(base+'/api/health')).json()).version,elapsed,rows:[],checks:0};
    async function verify(ip,combo,sort=false){
      const expected=new Map();
      for(const [key,nodes] of docs){
        const root=nodes[0],n=ip?nodes[root.actions.find(a=>a.label==='Check').child]:root;
        const hands=n.combos.filter(c=>c.reach>0&&(combo?c.combo===combo:/^A(.)K\1$/.test(c.combo)));
        if(!hands.length)continue;
        const weight=f=>hands.reduce((s,h)=>s+h.reach*f(h),0)/hands.reduce((s,h)=>s+h.reach,0);
        const value=weight(h=>h.ev),check=weight(h=>h.action_ev[0]),bet=weight(h=>h.action_ev[1]);
        assert.equal(n.actions[0].label,'Check');
        expected.set(key,{value,count:hands.length,check,bet,diff:bet-check,betfreq:weight(h=>h.strategy[1])});
      }
      const actual=await p.locator('#flop-rows article').evaluateAll(es=>es.map(e=>{
        const get=s=>e.querySelector(s).textContent;
        return {key:e.dataset.board,value:+get('[data-fr-ev]'),count:parseInt(get('[data-fr-combos]')),
          diff:+get('[data-fr-delta]'),check:+get('[data-fr-action-ev="0"]'),bet:+get('[data-fr-action-ev="1"]'),
          betfreq:parseFloat(get('[data-fr-freq="1"]').replace(/[<>]/g,''))/100};
      }));
      assert.equal(actual.length,expected.size);
      assert.equal(new Set(actual.map(d=>d.key)).size,expected.size);
      for(const [i,seen] of actual.entries()){
        const ref=expected.get(seen.key);
        for(const k of ['value','check','bet','diff'])close(seen[k],ref[k]);
        assert.equal(seen.count,ref.count);
        assert.ok(Math.abs(seen.betfreq-ref.betfreq)<.000101);
        if(sort&&i)assert.ok(seen.diff<=actual[i-1].diff);
        report.checks++;
      }
      if(actual.length){
        close(await p.innerText('[data-fr-mean]'),mean([...expected.values()].map(h=>h.value)));
        close(await p.innerText('#flop-summary [data-fr-delta]'),mean([...expected.values()].map(h=>h.diff)));
      }
      return expected;
    }
    await sel('actor','ip');
    await sel('hand','AKs');
    await sel('action','1');
    await verify(true,null);
    await sel('combo','AsKs');
    const blocked=cases.filter(r=>r.board.includes('As')||r.board.includes('Ks')).length;
    const valid=await verify(true,'AsKs');
    assert.equal(valid.size,43-blocked);
    assert.match(await p.innerText('#flop-method'),new RegExp('公共牌阻断 '+blocked+' 张'));
    await sel('combo','AcKc');
    await sel('sort','delta');
    const results=await verify(true,'AcKc',true);
    report.rows=[...results].map(([board,r])=>({board,...r}));
    assert.ok(results.has('AsKh7d'));
    await show('ip',1360);
    await show('ip',390);
    await show('ip',320);
    await p.locator('#flop-rows details summary').first().click();
    await show('actions',320);
    await sel('actor','oop');
    await verify(false,'AcKc',true);
    await sel('actor','ip');
    assert.equal(reads.length,43,'hand, seat and sorting must not refetch');
    const button=p.locator('article[data-board="AsKh7d"] [data-fr-open]');
    const [lab]=await Promise.all([ctx.waitForEvent('page'),button.click()]);
    await lab.waitForSelector('#browser:visible,#problem:visible');
    assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
    const opened=await lab.evaluate(()=>({id:route.at(-1).id,exact:rangeView.selection().exact,board:solved.request.board.join('')}));
    assert.deepEqual(opened,{id:1,exact:'AcKc',board:'AsKh7d'});
    assert.equal(reads.length,44);
    await lab.close();
    await p.bringToFront();
    await p.click('#flop-close');
    const modes=['action','frequency'];
    async function openQuestion(tab,mode){
      await tab.waitForSelector('[data-pack-single]');
      await tab.fill('#pack-ranks','AK7');
      await tab.click('[data-pack-scene="cbet"]');
      await tab.selectOption('#pack-hand','exact');
      await tab.selectOption('#pack-pocket','AKs');
      await tab.selectOption('#pack-combo','AcKc');
      await tab.selectOption('#pack-mode',mode);
      await tab.click('[data-pack-single="'+start.entry+'"]');
      await tab.waitForSelector(mode==='action'?'[data-answer="0"]':'#mix-even');
      assert.equal(await tab.locator('.pr-table').getAttribute('data-hand'),'AcKc');
      assert.equal(await tab.locator('.pr-table').getAttribute('data-node'),'1');
    }
    async function verifyOpenStudy(tab,mode){
      // Checking gives up 7.33 chips here. A blind answer would create a
      // review entry in addition to being counted in the first-attempt score.
      const ip=docs.get('AsKh7d')[1],ak=ip.combos.find(h=>h.combo==='AcKc');
      assert.ok(flopScore(reports.get('AsKh7d'),ip,ak).scored,'this must be a genuine open-study exclusion');
      assert.ok((ak.action_ev[1]-ak.action_ev[0])/2>ip.pot*.005);
      if(mode==='action')await tab.click('[data-answer="0"]');
      else{await tab.click('#mix-even');await tab.click('#mix-submit');}
      await tab.waitForSelector(mode==='action'?'[data-result]':'[data-mix-result]');
      assert.ok(await tab.isVisible('.pr-open-study'),mode+' disclosure must apply at submit time');
      await tab.click('#next');
      assert.match(await tab.innerText('#set-tally'),/已答 1 \/ 1 题 · 计分 0 题/);
      assert.match(await tab.innerText('#set-hands'),/明牌复习/);
      const state=await tab.evaluate(m=>JSON.parse(localStorage.getItem('pokerlab.practice.'+
        (m==='frequency'?'frequency.v1':'v2')+'.local')),mode);
      assert.deepEqual(state.attempted,[]);assert.deepEqual(state.missed,[]);
    }
    // A new visit to the trainer after seeing the report.
    for(const mode of modes){
      await p.reload();
      await openQuestion(p,mode);
      await p.waitForSelector('.pr-open-study');
      await verifyOpenStudy(p,mode);
    }
    // The inverse order: both questions are already on screen when another
    // tab reveals the exact answer. Never refresh the two exercise tabs.
    const shared=await browser.newContext();
    shared.on('request',observe);shared.on('page',track);
    const tabs=new Map();
    for(const mode of modes){
      const tab=await shared.newPage();
      await tab.goto(base+'/practice#flops');
      await openQuestion(tab,mode);
      assert.equal(await tab.locator('.pr-open-study,[data-result],[data-mix-result]').count(),0);
      tabs.set(mode,tab);
    }
    const reveal=await shared.newPage();
    await reveal.goto(base+'/practice#flops');
    await reveal.click('[data-pack-related="'+start.entry+'"]');
    await reveal.click('#pack-compare');
    await reveal.waitForSelector('#flop-rows article');
    await reveal.selectOption('#flop-actor','ip');
    await reveal.selectOption('#flop-hand','AKs');
    await reveal.selectOption('#flop-combo','AcKc');
    const answer=reveal.locator('article[data-board="AsKh7d"]');
    assert.match(await answer.innerText(),/A♣ K♣/);
    close(parseFloat(await answer.locator('[data-fr-freq="1"]').innerText())/100,results.get('AsKh7d').betfreq);
    for(const [mode,tab] of tabs){
      await tab.bringToFront();
      await verifyOpenStudy(tab,mode);
    }
    await shared.close();
    // A second player who has not opened the report sees the same four
    // hands as blind exercises, with genuine first-attempt scores.
    const fresh=await browser.newContext({viewport:{width:390,height:860}});
    fresh.on('request',observe);
    p=await fresh.newPage();track(p);
    await p.goto(base+'/practice#flops');
    await p.click('#pack-example');
    await p.waitForSelector('[data-pack-single]');
    assert.equal(await p.locator('[data-pack-single]').count(),4);
    assert.equal(await p.inputValue('#pack-combo'),'AsKs');
    await show('chooser',390);
    await p.goto(base+'/practice?players=6&scene=cbet&hand=AsKs&ranks=T98#flops');
    await p.waitForSelector('[data-pack-single]');
    assert.equal(await p.locator('[data-pack-single]').count(),4);
    assert.equal(await p.inputValue('#pack-combo'),'AsKs');
    await p.click('#pack-start');
    const seen=new Set();
    for(let i=0;i<4;i++){
      await p.waitForSelector('[data-answer="1"]');
      assert.equal(await p.locator('.pr-open-study,[data-result]').count(),0);
      const [req]=reads.slice(-1);
      const name=board(cases.find(r=>r.entry===req.postDataJSON().entry));
      const ip=docs.get(name)[1],sample=ip.combos.find(c=>c.combo==='AsKs');
      const {scored,br}=flopScore(reports.get(name),ip,sample);
      assert.ok(scored,'T98 control must remain scoreable: '+name);
      assert.equal(await p.locator('.pr-table').getAttribute('data-hand'),'AsKs');
      assert.equal(await p.locator('.pr-table').getAttribute('data-node'),'1');
      if(name==='Ts9h8d')await show('question',390);
      await p.click('[data-answer="1"]');
      await p.waitForSelector('[data-result]');
      for(const j of [0,1]){
        close(await p.innerText('[data-result="'+j+'"] b'),sample.action_ev[j]);
        close(await p.textContent('#feedback [data-br-action="'+j+'"] [data-br-ev]'),br[j]);
      }
      assert.doesNotMatch(await p.innerText('#feedback .pr-summary'),/仅供比较|未计分/);
      seen.add(name);
      if(name==='Ts9h8d')await show('rainbow',390);
      await p.click('#next');
    }
    assert.equal(seen.size,4);
    assert.equal(await p.locator('[data-flop-change]').count(),4);
    for(const name of seen){
      const ref=docs.get(name)[1].combos.find(h=>h.combo==='AsKs');
      const cell=p.locator('[data-flop-change="'+name+'"]');
      close(await cell.locator('b').last().innerText(),ref.action_ev[1]-ref.action_ev[0]);
      close(parseFloat(await cell.locator(':scope > span').nth(1).innerText())/100,ref.strategy[1]);
    }
    assert.match(await p.innerText('#set-tally'),/已答 4 \/ 4 题 · 计分 4 题/);
    assert.equal(await p.locator('[data-set-answer]').count(),4);
    await show('recap',390);
    await show('recap',320);
    assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
    if(process.env.SHOTS)await fs.writeFile(path.join(process.env.SHOTS,'paired.json'),JSON.stringify(report,null,2)+'\n');
    console.log('PASS paired study',report.checks,'board/hand EV and frequency checks,',elapsed,
      'ms for initial 43 boards, restored exact IP combo and excluded both modes after reload and cross-tab disclosure');
  }finally{await browser?.close();srv.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
