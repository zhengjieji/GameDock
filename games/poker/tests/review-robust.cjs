// Real completed hand, local server and Chromium. Intercept only transport
// delays and a 429. Every estimate displayed here comes from the engine.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');
const {replay,me}=require('../docs/examples/multiway.json');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [banner]=await once(server.stdout,'data');
    const base=String(banner).trim().split(/\s+/)[1],endpoint=base+'/api/study/review';
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const p=await browser.newPage({viewport:{width:1360,height:1000},reducedMotion:'reduce'});
    p.setDefaultTimeout(120000);
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/review\.(?:js|css)(?:\?.*)?$/,route=>
        route.fulfill({path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1))}));
    const shots=process.env.SHOTS;
    if(shots)await mkdir(shots,{recursive:true});
    const btn='[data-rr-robust]',box='#rr-robust',status=box+' [role=status]';
    const profiles=box+' [data-rr-profile]',selected='.rr-row.selected';
    const branch='[data-rr-branches]',deep='#rr-branches',saved=box+' .rr-refit-body';
    const at=q=>p.locator(q),wait=q=>at(q).first().waitFor(),text=q=>p.innerText(q),click=q=>p.click(q);
    const seek=i=>at('#seek').evaluate((s,x)=>{s.value=x;s.dispatchEvent(new Event('input'));},i);
    const errors=[],sent=[],effects=[];
    p.on('pageerror',err=>errors.push(err.message));
    await p.route(endpoint,route=>{
      const req=route.request(),q=req.postDataJSON();
      assert.equal(req.method(),'POST');
      assert.ok(!req.headers()['x-token']&&!req.headers()['x-room']);
      assert.doesNotMatch(req.postData(),/Mika|Leo|Nina|Kai|roster|token|payout/);
      sent.push(q);
      if(q.robust&&effects.length)return effects.shift()(route);
      return route.continue();
    });
    const hold=()=>new Promise(resolve=>effects.push(route=>resolve(route)));
    const response=robust=>p.waitForResponse(r=>r.url()===endpoint&&!!r.request().postDataJSON().robust===robust);
    async function request(button,robust){
      const pending=response(robust);
      await click(button);
      const resp=await pending;
      assert.ok(resp.ok(),await resp.text());
      return {q:resp.request().postDataJSON(),result:await resp.json()};
    }
    async function choose(to){
      await wait('#rr-amount');
      assert.equal(await at(btn+','+profiles).count(),0);
      await p.fill('#rr-amount',String(to));
      const {q,result}=await request('[data-move=raise_to]',false);
      await wait('.rr-answer[data-model=adaptive]');
      assert.equal(await at(btn).count(),1,await text('#review'));
      assert.equal(await at(profiles).count(),0);
      const first=replay[0];
      assert.deepEqual(q.include_to,to===7?[7]:[7,to]);
      assert.deepEqual(q.hole,first.seats[me].cards);
      assert.deepEqual(q.stacks,first.seats.map(s=>s.stack+s.paid));
      assert.deepEqual([q.viewer,q.button,q.sb,q.bb,q.ante,q.rake_bps,q.rake_cap],[me,0,1,2,1,500,6]);
      assert.deepEqual(q.history,[]);
      assert.deepEqual(q.board,[]);
      assert.ok(q.stress&&q.explain&&q.adaptive&&!q.robust);
      assert.equal(result.adaptive.samples,2000);
      assert.equal(await at(selected).getAttribute('data-total'),String(to));
      assert.match(await text(selected),/你选的/);
      return {q,result,to,values:await text('#rr-values')};
    }
    function sameQuestion(base,q){
      const expected={...base.q,robust:true,explain:false,adaptive:true,stress:false,
        max_samples:256,budget_ms:2000};
      if('training_seed' in q)expected.training_seed=base.result.adaptive.training_seed;
      assert.deepEqual(q,expected);
    }
    function checkNumber(label,expected,signed=false){
      const raw=label.trim().replaceAll('−','-').replace(/\s*BB$/,'');
      assert.match(raw,/^[+-]?\d+\.\d{3}$/);
      assert.notEqual(raw,'-0.000');
      if(signed&&expected>=.0005)assert.ok(raw.startsWith('+'),raw+' missing explicit sign');
      assert.ok(Math.abs(Number(raw)-expected)<=.000501,label+' differs from '+expected+' BB');
    }
    async function checkResult(answer){
      assert.ok(await at(branch).isHidden());
      const {q,result}=await request(btn,true);
      answer.baseline=result.robust;
      sameQuestion(answer,q);
      await wait(profiles);
      const r=result.robust,rows=result.adaptive.actions;
      assert.equal(r.method,'preflop_minimax_regret');
      assert.deepEqual([r.selection_samples,r.validation_samples],[32768,131072]);
      assert.equal(r.training_seed,answer.result.adaptive.training_seed);
      assert.equal(r.seed,answer.q.seed);
      assert.equal(result.samples,256);
      assert.ok(!result.explanation&&!result.jam_check);
      assert.deepEqual(result.position,answer.result.position);
      assert.deepEqual(result.adaptive.table,answer.result.adaptive.table);
      assert.deepEqual(rows.map(x=>[x.action,x.to]),answer.result.adaptive.actions.map(x=>[x.action,x.to]));
      const index=to=>rows.findIndex(a=>a.action==='raise_to'&&a.to===to);
      const chosen=index(answer.to),original=index(7);
      assert.ok(chosen>=0&&original>=0);
      assert.equal(await at(profiles).count(),3);
      assert.equal(r.profiles.length,3);
      const labels={fold:'弃牌',call:'跟注 2',all_in:'全压至 149'};
      const move=a=>a.action==='raise_to'?'加注到 '+a.to:labels[a.action];
      for(const [i,model] of r.profiles.entries()){
        const row=at(box+' [data-rr-profile="'+i+'"]');
        const keep=r.representative_indices.filter((j,k)=>j===k);
        const top=keep.reduce((a,j)=>model.ev[j]>model.ev[a]?j:a);
        const a=chosen===original?top:chosen,b=chosen===original?chosen:original;
        assert.equal(await row.locator('span').first().innerText(),['首次','重训一','重训二'][i]);
        assert.equal(await row.locator('span').nth(1).innerText(),
          keep.filter(j=>model.ev[j]===model.ev[top]).map(j=>move(rows[j])).join('、'));
        checkNumber(await row.locator('b').innerText(),(model.ev[a]-model.ev[b])/q.bb,true);
        checkNumber(await row.locator('span').last().innerText(),model.difference_se[a][b]/q.bb);
      }
      const weights=at(box+' [data-rr-weight]');
      assert.ok(await weights.count());
      const represented=new Set();
      for(const w of await weights.all()){
        const j=Number(await w.getAttribute('data-rr-weight'));
        assert.ok(!represented.has(j)&&r.representative_indices[j]===j);
        represented.add(j);
        assert.ok((await w.innerText()).startsWith(move(rows[j])+' '));
        const pct=(await w.innerText()).match(/(\d+(?:\.\d+)?)\s*%/);
        assert.ok(pct,await w.innerText());
        assert.ok(Math.abs(Number(pct[1])-100*r.strategy[j])<=.01001);
      }
      assert.ok(r.strategy.every((v,j)=>(v>0)===represented.has(j)));
      assert.equal(await text('#rr-values'),answer.values);
      assert.equal(await at(selected).getAttribute('data-total'),String(answer.to));
      return await text(box);
    }
    async function checkBranch(answer){
      const {q,result}=await request(branch,true);
      assert.equal(q.branch_check,true);
      const plain={...q};
      delete plain.branch_check;
      sameQuestion(answer,plain);
      const m=result.branch_check;
      assert.equal(m.method,'preflop_branch_minimax');
      assert.equal(m.profiles.length,6);
      assert.deepEqual(result.robust.profiles,answer.baseline.profiles);
      await wait(btn+':enabled');
      assert.ok(await at(deep).isVisible(),await text(box));
      assert.ok(await at(saved).isHidden());
      const rows=result.adaptive.actions;
      const index=to=>m.representative_indices[rows.findIndex(a=>a.action==='raise_to'&&a.to===to)];
      const own=index(answer.to),old=index(7),jam=rows.findIndex(a=>a.action==='all_in');
      const counts=[[0,0,0],[0,0,0]];
      await click(deep+' summary');
      for(const [k,f] of m.profiles.entries()){
        const base=answer.baseline.profiles[k%3];
        assert.equal(f.seed,base.seed);assert.equal(f.training_seed,base.training_seed);
        if(k<3){
          assert.deepEqual(f.ev,base.ev);
          assert.deepEqual(f.difference_se,base.difference_se);
          assert.deepEqual(f.response_counts,base.response_counts);
        }
        const j=own===old?f.ev.indexOf(Math.max(...f.ev)):own;
        const diff=f.ev[j]-f.ev[old],se=f.difference_se[j][old];
        counts[Number(k>=3)][diff>3*se?0:diff< -3*se?2:1]++;
        const cells=await at('[data-branch-row="'+k+'"] td').allTextContents();
        checkNumber(cells[1],diff/q.bb,true);
        checkNumber(cells[2],se/q.bb);
        const c=f.response_counts[jam];
        assert.equal((await text('[data-branch-coverage="'+k+'"]')).replaceAll(',',''),c.untrained+' / '+c.decisions);
      }
      for(const [k,group] of counts.entries()){
        const cells=await at('[data-branch-count="'+k+'"] td').allTextContents();
        assert.deepEqual(cells.map(Number),group.slice(0,own===old?2:3));
      }
      const worst=policy=>Math.max(...m.profiles.map(f=>Math.max(...f.ev)-f.ev.reduce((n,v,i)=>n+v*policy[i],0)))/q.bb;
      checkNumber(await text('[data-branch-before]'),worst(answer.baseline.strategy));
      checkNumber(await text('[data-branch-after]'),worst(m.strategy));
      assert.deepEqual((await at('[data-branch-weight]').evaluateAll(els=>els.map(e=>Number(e.dataset.branchWeight)))).sort(),
        m.strategy.flatMap((w,i)=>w>0?[i]:[]).sort());
      assert.equal(await text('#rr-values'),answer.values);
      const reduces=worst(m.strategy)<worst(answer.baseline.strategy);
      if(Math.abs(worst(m.strategy)-worst(answer.baseline.strategy))>.001)
        assert.match(await text('.rr-model-result'),reduces?/缩小/:/扩大/);
      console.log('BRANCH',q.seed,counts,await text('[data-branch-verdict]'),worst(answer.baseline.strategy),worst(m.strategy));
      if(own!==old){
        for(const width of [1360,390,320]){
          await p.setViewportSize({width,height:width>500?1000:844});
          await at(box).evaluate(x=>x.scrollIntoView({block:'start'}));
          await p.evaluate(()=>window.scrollBy(0,-75));
          for(const selector of ['#history','#review',box,deep,deep+' table']){
            const dims=await at(selector).evaluateAll(ns=>ns.map(n=>[n.scrollWidth,n.clientWidth]));
            assert.ok(dims.length&&dims.every(([w,n])=>w<=n+1),width+' '+selector+' '+JSON.stringify(dims));
          }
          if(shots)await p.screenshot({path:path.join(shots,'review-branches-'+width+'.png'),animations:'disabled'});
        }
      }
      await click(deep+' summary');
    }
    async function snapshot(){
      for(const width of [1360,320,390]){
        await p.setViewportSize({width,height:width>500?1000:844});
        await at(box).evaluate(x=>x.scrollIntoView({block:'center'}));
        for(const selector of ['#history','#review',box,profiles]){
          const dimensions=await at(selector).evaluateAll(nodes=>nodes.map(n=>[n.scrollWidth,n.clientWidth]));
          assert.ok(dimensions.length&&dimensions.every(([w,limit])=>w<=limit+1),
            width+' '+selector+' overflow '+JSON.stringify(dimensions));
        }
        if(shots&&width!==320)
          await p.screenshot({path:path.join(shots,'review-robust-'+width+'.png'),animations:'disabled'});
      }
    }

    await p.goto(base+'/#replay');
    await p.setInputFiles('#history-file','docs/examples/multiway.json');
    // Both wager menus use the same deal seed. The raked continuation
    // changes the two validation gaps independently. Both API calls must
    // train and evaluate all six policies.
    await wait('#rr-amount');
    await p.evaluate(()=>{
      const random=crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues=values=>{
        if(!(values instanceof Uint32Array&&values.length===1))return random(values);
        delete crypto.getRandomValues;
        values[0]=3922481536;
        return values;
      };
    });
    const answer=await choose(13);
    assert.equal(answer.q.seed,3922481536);
    assert.equal(sent.length,1);
    const stop=hold();
    await click(btn);
    const blocked=await stop;
    sameQuestion(answer,sent.at(-1));
    assert.match(await text(btn),/停止/);
    assert.ok(await p.isDisabled('[data-more]')&&await p.isDisabled('[data-stability]'));
    await click(btn);
    // The page must recover on its own, before we release the held route.
    await wait('[data-more]:enabled');
    assert.match(await text(status),/已停止.*保留/);
    await blocked.abort();
    assert.equal(await at(profiles).count(),0);
    assert.equal(await text('#rr-values'),answer.values);
    effects.push(route=>route.fulfill({status:429,json:{error:'busy'}}));
    await click(btn);
    await p.waitForFunction(s=>document.querySelector(s)?.textContent.includes('繁忙'),status);
    assert.deepEqual(sent[2],sent[1]);
    assert.equal(await text('#rr-values'),answer.values);
    const shown=await checkResult(answer);
    assert.deepEqual(sent[3],sent[1]);
    assert.match(shown,/原行动 加注到 7 → 重练 加注到 13/);
    assert.match(shown,/重练−原行动/);
    await snapshot();
    await click(btn);
    await at(box).waitFor({state:'hidden'});
    await click(btn);
    await wait(profiles);
    assert.equal(await text(box),shown);
    assert.equal(sent.length,4,'reopening a completed comparison must not retrain');
    const savedText=await text(saved);
    assert.ok(await at(branch).isVisible());
    const paused=hold();
    await click(branch);
    const expanding=await paused;
    assert.deepEqual(sent.at(-1),{...sent[3],branch_check:true});
    assert.match(await text(branch),/停止/);
    assert.ok(await p.isDisabled(btn)&&await p.isDisabled('[data-stability]'));
    await click(branch);await wait(btn+':enabled');
    assert.match(await text(status),/停止.*保留/);
    await expanding.abort();
    assert.equal(await text(saved),savedText);
    effects.push(route=>route.fulfill({status:429,json:{error:'busy'}}));
    await click(branch);
    await p.waitForFunction(s=>document.querySelector(s)?.textContent.includes('繁忙'),status);
    assert.equal(await text(saved),savedText);
    assert.ok(await at(deep).isHidden());
    await checkBranch(answer);
    assert.match(await text('[data-branch-verdict]'),/5 份策略支持原行动/);
    assert.match(await text('.rr-model-result'),/缩小/);
    const requests=sent.length;
    await click(branch);await wait(profiles);
    assert.equal(await text(saved),savedText);
    await click(branch);await wait(deep);
    await click(btn);await at(box).waitFor({state:'hidden'});
    await click(btn);await wait(deep);
    assert.equal(sent.length,requests);

    await click('[data-replay=retry]');
    const same=await choose(7);
    assert.equal(same.q.seed,answer.q.seed);
    const repeated=await checkResult(same);
    assert.match(repeated,/加注到 7 · 与原行动一致/);
    assert.match(repeated,/高出所选/);
    assert.notDeepEqual(same.q.include_to,answer.q.include_to);
    await checkBranch(same);
    assert.match(await text(deep),/与原行动一致/);
    assert.match(await text('.rr-model-result'),/缩小[\s\S]*2\.023 BB → 新方案 0\.570 BB/);

    // A real late response to the previous decision must not populate a
    // different frame, even if the original request was already accepted.
    await click('[data-replay=retry]');
    for(const check of [false,true]){
      if(check)await seek(0);
      const oldAnswer=await choose(13);
      if(check)await checkResult(oldAnswer);
      const held=hold();
      await click(check?branch:btn);
      const previous=await held;
      if(check)assert.deepEqual(sent.at(-1),{...sent.at(-2),branch_check:true});
      else sameQuestion(oldAnswer,sent.at(-1));
      const old=await previous.fetch({timeout:120000});
      assert.ok(old.ok()&&(await old.json())[check?'branch_check':'robust']);
      await seek(7);
      await wait('.rr-question');
      await previous.fulfill({response:old});
      assert.equal(await at(btn+','+box+','+deep).count(),0);
    }
    await p.fill('#rr-amount','55');
    const flop=await request('[data-move=raise_to]',false);
    assert.equal(flop.q.board.length,3);
    assert.deepEqual(flop.q.include_to,[49,55]);
    await wait('.rr-answer[data-model=rollout]');
    assert.equal(await at(btn+','+box+','+profiles).count(),0);
    assert.match(await text(selected),/加注到 55/);
    // A legal all-in alone is insufficient for a multiway branch check.
    await p.setInputFiles('#history-file','docs/examples/BB-replay.json');
    await wait('#seek[max="'+(require('../docs/examples/BB-replay.json').replay.length-1)+'"]');
    await seek(1);
    await wait('.rr-question [data-move=call]');
    const heads=await request('[data-move=call]',false);
    assert.equal(heads.q.stacks.length,2);
    assert.ok(heads.result.actions.some(a=>a.action==='all_in'));
    await wait(btn);
    await request(btn,true);
    await wait(profiles);
    assert.ok(await at(branch).isHidden());
    assert.deepEqual(errors,[]);
    assert.equal(effects.length,0);
    console.log('REVIEW ROBUST OK · 13 vs 7, same action, six-policy handoff, stop/retry, stale frames, heads-up exclusion, 320/390/1360');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
