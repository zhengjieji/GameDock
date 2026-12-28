// Run with the same Playwright environment as tests/browser.cjs.
'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir,writeFile}=require('node:fs/promises');
const {flopScore}=require('./flop-scoring.cjs');

(async()=>{
  const binary=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(binary,['--bind','127.0.0.1:0','--no-preflop-library'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width:1360,height:900}});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.context().route(/\/(?:lab|practice|(?:lab|range-view|range-equity|practice|flop-trainer|flop-report|flop-origins)\.(?:css|js))$/,r=>{
        const file=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',file.includes('.')?file:file+'.html')});
      });
    }
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.setDefaultTimeout(12000);
    const on=selector=>p.locator(selector);
    const click=selector=>on(selector).click();
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'trainer-'+name+'.png'),animations:'disabled'});
    };
    const post='/api/study/practice-pack/flop';
    const catalog=await (await p.request.get(url+'/api/study/practice-pack')).json();
    const rows=catalog.entries;
    assert.equal(rows.length,120);
    const legacy=new Set(rows.slice(0,40).map(r=>r.entry));
    const ids=items=>items.map(r=>r.entry).sort();
    const boards=items=>items.map(r=>[...r.board].sort().join('')).sort();
    const six=rows.slice(40).filter(r=>r.line.startsWith('b2-6-1-3-5-10-1000-0-25-83-'));
    const short=rows.slice(40).filter(r=>r.line.startsWith('b2-9-4-6-10-20-400-2-40-116-'));
    assert.equal(new Set(ids(rows)).size,120);
    assert.equal(new Set(boards(six)).size,40);
    assert.deepEqual(boards(short),boards(six),'both added routes must cover the same 40 distinct flops');
    const oldBoards=new Set(boards(rows.slice(0,40)));
    assert.ok(boards(six).every(b=>!oldBoards.has(b)));
    const projections=new Map(),unexpected=[],inFlight=[];
    p.on('response',r=>{
      if(!r.ok()||!r.url().endsWith(post))return;
      const entry=r.request().postDataJSON().entry;
      inFlight.push(r.json().then(doc=>projections.set(entry,doc)));
    });
    p.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(/^\/api\/(jobs|study\/(practice-library|book_ranges))/.test(path))unexpected.push(path);
    });
    async function fit(width){
      await p.setViewportSize({width,height:width<680?860:960});
      const overflow=await p.evaluate(()=>[...document.querySelectorAll('html,dialog[open],.pr-summary,.pr-results,.pr-first-row,#pack-list,#session-board')]
        .filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>e.id||e.className||e.tagName));
      assert.deepEqual(overflow,[]);
    }
    const specific=s=>click('[data-pack-scene="'+s+'"]');
    const single=row=>'[data-pack-single="'+row.entry+'"]';
    const list='#pack-list [data-pack-single]';
    const shown=()=>on(list).first().waitFor();
    async function checkList(expected){
      const actual=await on(list).evaluateAll(buttons=>buttons.map(b=>b.dataset.packSingle).sort());
      assert.deepEqual(actual,ids(expected));
    }
    const facingRaise=s=>s.combos>0&&(/^Raise to /.test(s.path.at(-1))||
      /^All-in /.test(s.path.at(-1))&&s.path.some(a=>a.startsWith('Bet ')));
    const raised=rows.filter(row=>row.spots.some(facingRaise));
    const cbet=rows.filter(row=>row.line.startsWith('b2-9-4-6-'));
    assert.equal(raised.filter(r=>legacy.has(r.entry)).length,14);
    assert.equal(raised.length,94);
    assert.equal(cbet.length,45);
    // Reconstruct the exact eligible list from the documents read by the
    // UI. Neither the public board texture nor a nonempty range is enough.
    async function matching(candidates,where,hand,oldCount){
      await Promise.all(inFlight);
      const expected=candidates.filter(row=>{
        const doc=projections.get(row.entry);
        assert.deepEqual(doc?.request.board,row.board,'missing preflight for '+row.line);
        return row.spots.filter(where).some(s=>{
          const n=doc.result.nodes[s.id];
          assert.equal(n.actor,s.actor);
          return n.combos.some(c=>!c.locked&&c.reach>1e-8&&hand(c.combo,row.board));
        });
      });
      assert.equal(expected.filter(r=>legacy.has(r.entry)).length,oldCount);
      await checkList(expected);
      return expected;
    }
    const blind=async()=>{
      await p.waitForSelector('[data-answer]:visible,#mix-submit:visible,.pr-failure:visible');
      if(await p.isVisible('.pr-failure'))throw Error(await on('.pr-failure').innerText());
      assert.equal(await on('.pr-results,#feedback [data-loss],.pr-first-answer:visible').count(),0);
      assert.doesNotMatch(await on('#feedback').innerText(),/最高|策略频率 [0-9]|推荐|损失/);
      await Promise.all(inFlight);
      return on('.pr-table').evaluate(t=>({id:+t.dataset.node,combo:t.dataset.hand}));
    };
    const leave=async()=>{await click('#set-leave');await shown()};
    const closeTo=(actual,expected)=>assert.ok(Math.abs(actual-expected)<.000051,actual+' vs '+expected);
    async function checkFeedback(q,doc,chosen,mix=false){
      const node=doc.result.nodes[q.id];
      const combo=node.combos.find(c=>c.combo===q.combo);
      assert.ok(combo?.reach>1e-8);
      let paid=0,cur=node;
      // Independent calculation using the final total of this player's
      // last bet on the flop, regardless of what the opponent just raised.
      while(cur.id){
        const parent=doc.result.nodes.find(n=>n.actions.some(a=>a.child===cur.id));
        if(parent.actor===node.actor){
          paid=parent.actions.find(a=>a.child===cur.id).to;
          break;
        }
        cur=parent;
      }
      const values=combo.action_ev.map(v=>v+paid);
      const rendered=await on('.pr-results [data-result] b,.pr-results [data-mix-result] b').allTextContents();
      assert.equal(rendered.length,values.length);
      values.forEach((v,i)=>closeTo(+rendered[i],v));
      if(!mix)closeTo(+await on('[data-loss]').innerText(),Math.max(...values)-values[chosen]);
      const {scored,br}=flopScore(doc,node,combo);
      assert.ok(br,'bundled exercise must carry a flop evaluation');
      assert.equal((await on('.pr-summary').innerText()).includes('仅供比较'),!scored);
      const continuation=await on('#feedback [data-br-ev]').allTextContents();
      assert.equal(continuation.length,values.length);
      br.forEach((v,i)=>closeTo(+continuation[i],v+paid));
      return {node,combo,values,scored};
    }
    for(const status of [401,403]){
      await p.route('**/api/study/practice-pack',r=>r.fulfill({status,body:'{}'}),{times:1});
      if(status===401)await p.goto(url+'/practice#flops');
      else await p.reload();
      await on('#pack-retry').waitFor();
      assert.match(await on('#pack-status').innerText(),status===401?/重新登录/:/没有研究权限/);
      assert.ok(await on('#pack-start').isDisabled());
      assert.equal(await on(list).count(),0);
      assert.deepEqual(unexpected,[]);
    }
    await click('#pack-retry');
    await shown();
    await checkList(rows);
    await fit(1360);await shot('chooser-1360');
    await specific('face');await fit(390);await shot('chooser-390');await fit(320);
    await specific('raised');await checkList(raised);
    await specific('cbet');
    await click('#pack-filters summary');
    await p.selectOption('#pack-players','9');
    await p.selectOption('#pack-position','BTN');
    await p.selectOption('#pack-hand','exact');
    await shown();assert.equal(await on('#pack-pocket').inputValue(),'AKs');
    const suitedAK=await matching(cbet,s=>s.actor==='ip'&&s.path.join(' ')==='Check',h=>/^A(.)K\1$/.test(h),5);
    assert.equal(suitedAK.length,45);
    await fit(390);await shot('target-390');
    const target=rows.find(r=>r.line.startsWith('b2-9-4-6')&&r.line.includes('Js8h4c')&&r.line.includes('~m'));
    assert.ok(target);
    const targetDoc=projections.get(target.entry),ip=targetDoc.result.nodes[1];
    const trusted=ip.combos.filter(c=>/^A(.)K\1$/.test(c.combo)&&flopScore(targetDoc,ip,c).scored).map(c=>c.combo);
    assert.deepEqual(trusted.sort(),['AcKc','AhKh','AsKs']);
    await click(single(target));
    const q=await blind(),doc=projections.get(target.entry);
    assert.ok(trusted.includes(q.combo),'prefer a scoreable suit for this AKs drill');
    assert.equal(q.id,1);
    assert.equal(doc.result.nodes[q.id].actor,'ip');
    assert.match(await on('.pr-hero').innerText(),/BTN/);
    await shot('blind-390');
    await click('#set-report');
    assert.equal(await on('[data-set-answer]').count(),0);
    await click('#set-close');
    const expected=doc.result.nodes[q.id].combos.find(r=>r.combo===q.combo).action_ev;
    const chosen=expected.indexOf(Math.min(...expected));
    await click('[data-answer="'+chosen+'"]');
    const answer=await checkFeedback(q,doc,chosen);
    assert.ok(answer.scored&&Math.max(...expected)-expected[chosen]>.005*ip.pot);
    await fit(390);await shot('feedback-390');
    await fit(1360);await shot('feedback-1360');
    const [study]=await Promise.all([p.waitForEvent('popup'),click('#study-spot')]);
    study.on('pageerror',e=>errors.push(e.message));
    await study.waitForSelector('#browser:visible,#problem:visible');
    if(await study.isVisible('#problem'))throw Error(await study.innerText('#problem'));
    assert.equal(await study.evaluate(()=>rangeView.selection().exact),q.combo);
    assert.equal(await study.isVisible('#choose-line'),false);
    await study.click('#view-equity');
    await study.waitForSelector('#eq-body');
    await study.close();
    await click('#retry');
    await click('[data-answer="'+expected.indexOf(Math.max(...expected))+'"]');
    await click('#next');await fit(320);
    await on('.pr-first-answer summary').first().evaluate(e=>{if(!e.parentNode.open)e.click()});
    assert.equal(await on('.pr-first-answer').count(),1);
    const cardsInOrder=await on('.pr-first-answer summary>span:first-child>span span').evaluateAll(
      cards=>cards.sort((a,b)=>a.getBoundingClientRect().left-b.getBoundingClientRect().left).map(c=>c.innerText));
    assert.deepEqual(cardsInOrder,['J♠','8♥','4♣']);
    assert.equal(await on('.pr-first-row.played').first().locator('span').first().innerText(),['过牌','下注 10','下注 22'][chosen]);
    (await on('.pr-first-row b').allTextContents()).forEach((v,i)=>closeTo(+v,answer.values[i]));
    await shot('first-320');
    const log=await p.evaluate(()=>JSON.parse(localStorage.getItem('pokerlab.practice.v2.local')));
    assert.ok(log.missed.length===1);
    assert.equal(log.packRefs[log.missed[0]],target.entry);
    // Reload the page before selecting the miss to force a source lookup.
    await p.reload();await shown();
    await click('#pack-close');
    // Closing the initial dialog opens the normal preset. Wait for it
    // separately and inspect the request boundary of the replay below.
    await blind();
    const afterPreset=unexpected.length;
    assert.ok(afterPreset>0);
    await click('#mistakes');
    const again=await blind();
    assert.deepEqual(again,q);
    assert.match(await on('.pr-caption').innerText(),/错题复练/);
    assert.equal(unexpected.length,afterPreset);
    await click('[data-answer="0"]');await click('#next');
    await shown();await fit(1360);
    await specific('raised');await p.selectOption('#pack-hand','flush');
    await shown();
    const draws=await matching(raised,facingRaise,(h,board)=>[...'shdc'].some(suit=>
      [...board,...h.match(/../g)].filter(c=>c[1]===suit).length===4),7);
    const blocked=six.find(r=>r.board.join('')==='AsKs7d');
    assert.ok(blocked&&!draws.includes(blocked),'A♠K♠ blocks every suited spade holding in these two ranges');
    assert.ok(six.some(r=>draws.includes(r))&&short.some(r=>draws.includes(r)));
    await p.selectOption('#pack-mode','frequency');
    // A short stack can raise all-in after a bet. An open shove is not
    // a raise. Select each route explicitly regardless of catalog order.
    for(const group of [six,short]){
      const fr=group.find(r=>draws.includes(r));
      await click(single(fr));
      const fq=await blind(),fDoc=projections.get(fr.entry);
      const path=fr.spots.find(s=>s.id===fq.id).path;
      assert.match(path.at(-2),/^Bet /);
      assert.match(path.at(-1),group===six?/^Raise to /:/^All-in 282$/);
      const cards=fDoc.request.board.concat(fq.combo.match(/../g));
      assert.ok([...'shdc'].some(s=>cards.filter(c=>c[1]===s).length===4));
      await click('#mix-even');await click('#mix-submit');
      await checkFeedback(fq,fDoc,null,true);
      if(group===six)await shot('mix-1360');
      await click('#next');await fit(390);await shot('mix-report-390');
      assert.equal(await on('.pr-first-answer').count(),1);
      await leave();
      await shown();
    }
    // Same street, different availability. A check-back ends the bundled
    // hand. It must not submit a replacement solve to manufacture a turn.
    assert.equal(await on('#pack-hand').inputValue(),'flush');
    assert.equal(await on('[data-pack-scene="raised"]').getAttribute('aria-pressed'),'true');
    await checkList(draws);
    await click('#pack-reset');
    await specific('cbet');
    await click('#pack-filters summary');
    await p.selectOption('#pack-players','9');
    await p.selectOption('#pack-position','BTN');
    await p.selectOption('#pack-hand','exact');
    await shown();
    await click(single(target));
    const submissions=new Set();
    let repeat=false;
    for(let i=0;i<5;i++){
      if(i)await click('#set-again');
      const mix=await blind();
      assert.ok(trusted.includes(mix.combo),'do not replace a reliable repeat with an unreliable new suit');
      await click('[data-remaining="0"]');await click('#mix-submit');
      await checkFeedback(mix,targetDoc,null,true);
      assert.match(await on('#pr-finish').innerText(),/翻牌结束/);
      assert.equal(await on('#advance').count(),0);
      if(submissions.has(mix.combo)){
        assert.match(await on('.pr-summary').innerText(),/本组首答 · 不重复计入个人首答记录/);
        repeat=true;
      }
      submissions.add(mix.combo);
      await click('#next');
      assert.match(await on('#set-tally').innerText(),/计分 1 题/);
    }
    assert.ok(repeat);
    await leave();
    assert.equal(await on('#pack-position').inputValue(),'BTN');
    assert.equal(await on('#pack-players').inputValue(),'9');
    assert.equal(await on('#pack-pocket').inputValue(),'AKs');
    await checkList(suitedAK);
    await p.selectOption('#pack-mode','action');
    await click(single(target));await blind();await click('[data-answer="0"]');
    assert.match(await on('#pr-finish').innerText(),/翻牌结束/);
    assert.equal(await on('#advance').count(),0);
    await click('#next');await leave();
    await click('#pack-reset');
    await specific('oop');
    await p.selectOption('#pack-count','0');
    const observed=[],done=new Set();
    for(let i=0;i<rows.length;i++){
      const pending=p.waitForResponse(r=>r.ok()&&r.url().endsWith(post));
      if(!i)await click('#pack-start');else await click('#next');
      const res=await pending;
      const id=res.request().postDataJSON().entry;
      assert.ok(!done.has(id));done.add(id);
      const hand=await blind(),d=projections.get(id),node=d.result.nodes[hand.id];
      assert.equal(node.actor,'oop');
      await click('[data-answer="0"]');
      const {values,combo}=await checkFeedback(hand,d,0);
      observed.push({entry:id,node:node.id,actor:node.actor,board:node.board,combo:hand.combo,ev:values,strategy:combo.strategy});
    }
    await click('#next');await fit(390);
    assert.deepEqual([...done].sort(),ids(rows));
    assert.equal(await on('.pr-first-answer').count(),rows.length);
    if(process.env.SHOTS)await writeFile(path.join(process.env.SHOTS,'trainer.json'),
      JSON.stringify({target:{...q,chosen,ev:answer.values,strategy:answer.combo.strategy},observed},null,2)+'\n');
    await leave();
    // Unreachable filters or failed reads never swap in a different game.
    await specific('ip');await click('#pack-filters summary');
    await p.selectOption('#pack-players','2');await p.selectOption('#pack-position','BB');
    assert.equal(await on(list).count(),0);
    assert.ok(await on('#pack-start').isDisabled());
    await click('#pack-reset');await shown();
    await p.route('**'+post,r=>r.fulfill({status:429,body:'{}'}),{times:1});
    await click(single(target));await on('.pr-failure').waitFor();
    assert.equal(await on('[data-answer]').count(),0);
    assert.equal(await on('#set-meter').getAttribute('value'),'0');
    await p.getByRole('button',{name:'重试读取'}).click();await blind();
    assert.equal(unexpected.length,afterPreset);
    assert.deepEqual(errors,[]);
    console.log('TRAINER OK ·',suitedAK.length,'AKs c-bet spots, saved mistake,',draws.length,
      'flush-draw flops facing a raise,',done.size,'weighted OOP decisions, no workstation, no book, no extra solves, 320/390/1360');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
