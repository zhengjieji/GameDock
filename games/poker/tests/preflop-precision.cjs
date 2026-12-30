'use strict';
// Exercise real policies and independent evaluations. Transport can fail or
// defer a response but never supplies a synthetic EV, rank or action.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const lib=process.env.POKERLAB_LIBRARY;
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',
    ['--bind','127.0.0.1:0',...(lib?['--preflop-library',lib]:[])],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:970},reducedMotion:'reduce'});
    p.setDefaultTimeout(30000);
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/(?:practice\/preflop|preflop\.(?:js|css))(?:\?.*)?$/,r=>{
        const f=path.basename(new URL(r.request().url()).pathname);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    const errors=[],requests=[],effects=[],api=url+'/api/study/preflop_drill';
    p.on('pageerror',e=>errors.push(e.message));
    await p.route(api,route=>{
      const q=route.request().postDataJSON();
      if(!q.precision_samples)return route.continue();
      requests.push(q);
      return (effects.shift()||(()=>route.continue()))(route);
    });
    const held=()=>new Promise(done=>effects.push(async route=>{
      const response=await route.fetch();
      assert.ok(response.ok());
      done(()=>route.fulfill({response}));
    }));
    const busy=route=>route.fulfill({status:429,json:{error:'队列繁忙'}});
    const at=s=>p.locator(s),wait=s=>at(s).first().waitFor(),click=s=>at(s).click(),read=s=>at(s).innerText();
    const reply=pred=>p.waitForResponse(r=>r.url()===api&&pred(r.request().postDataJSON()));
    const record=async()=>[await read('#pf-stats'),await read('#pf-misses'),await p.evaluate(()=>
      Object.entries(localStorage).filter(([k])=>k.startsWith('pokerlab.preflop.')))];
    const shots=process.env.SHOTS;
    if(shots)await mkdir(shots,{recursive:true});
    const shot=async (name,width=1360)=>{
      await p.setViewportSize({width,height:width<=390?844:970});
      if(width<=390)await at('#pf-prompt').evaluate(e=>e.scrollIntoView({block:'start'}));
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
        [...document.querySelectorAll('#pf-prompt,#pf-precision,.pf-result')].every(e=>e.scrollWidth<=e.clientWidth+1)),'overflow '+width);
      if(shots)await p.screenshot({path:path.join(shots,'precision-'+name+'.png'),animations:'disabled'});
    };
    const start=async(hero,seed)=>{
      await p.fill('#pf-cards',hero);
      await p.evaluate(value=>{
        const native=crypto.getRandomValues.bind(crypto);
        crypto.getRandomValues=arr=>{
          if(!(arr instanceof Uint32Array&&arr.length===1))return native(arr);
          delete crypto.getRandomValues;arr[0]=value;return arr;
        };
      },seed);
      await click('#pf-form button[type=submit]');await at('#pf-editor').waitFor({state:'hidden'});
      await wait('#pf-deal');
      assert.equal(await at('#pf-precise,#pf-precision').count(),0);
    };
    const answer=async selector=>{
      const pending=reply(q=>q.answer);
      await click(selector);
      const res=await pending;
      assert.ok(res.ok());
      const response=await res.json();
      await wait('#pf-precise');
      await at('#pf-stop').waitFor({state:'hidden'});
      assert.ok(response.adaptive);
      return {q:res.request().postDataJSON(),response};
    };
    const closeChart=async()=>{
      await click('#pf-chart [data-close]');
      await at('#pf-chart').waitFor({state:'hidden'});
    };
    // One concrete hand retains the displayed first-fit estimate. The
    // independently sampled class matrix and other suits must not inherit it.
    const range=async({q,response},m,{matrix=false,robust=false}={})=>{
      const before=await read('#pf-precision'),count=robust?m.validation_samples:m.samples;
      const profile=robust?m.profiles[0]:null,ev=profile?.ev||m.actions.map(a=>a.ev);
      const ids=response.choices.map((_,i)=>i).filter(i=>m.representative_indices[i]===i);
      const price=i=>response.choices[i].action==='fold'?-1:response.choices[i].action==='all_in'?Infinity:response.choices[i].to;
      ids.sort((a,b)=>price(a)-price(b));
      const selected=async()=>{
        assert.equal(await at('[data-source=adaptive]').getAttribute('aria-pressed'),'true');
        assert.ok(await at('#pf-chart,#pf-info,#pf-info .pf-result').evaluateAll(nodes=>nodes.every(e=>e.scrollWidth<=e.clientWidth+1)),'range overflow');
        const note=await read('#pf-range-precision');
        assert.ok(note.includes(count.toLocaleString('en-US')+' 组'));
        assert.ok(note.includes(robust?'首次训练验证':'单手精算'));
        assert.match(await read('#pf-info .pf-result'),/EV · BB/);
        const rows=await at('[data-mix]').evaluateAll(all=>all.map(e=>[+e.dataset.mix,e.children[1].innerText,e.children[2].innerText]));
        assert.deepEqual(rows.map(r=>r[0]),ids);
        for(const [i,f,v] of rows){
          const bb=ev[i]/q.bb,frequency=profile?profile.frequencies[i]:m.actions[i].frequency;
          assert.equal(Number(v.replaceAll(',','')),Number(bb.toFixed(Math.abs(bb)<.0005?6:3)));
          assert.ok(Math.abs(Number(f.replace(/[<>%]/g,''))-100*frequency)<.01001);
        }
      };
      await click('#pf-range');await selected();
      if(matrix){
        await click('[data-combo=KhQh]');
        assert.equal(await at('#pf-range-precision').count(),0);
        await wait('#pf-inspect');
        await click('[data-combo=KsQs]');await selected();
        const pending=reply(q=>q.range_samples===256);
        await click('#pf-mode');
        const full=(await (await pending).json()).range_eval;
        await wait('[data-range-move]');
        const row=full.table.find(a=>a.class==='KQs');
        assert.equal(await at('#pf-range-precision').count(),0);
        assert.match(await read('#pf-info'),/整类抽样.*256 组/);
        assert.equal(await at('[data-range-move]').count(),ids.length);
        for(const i of ids){
          const value=await read('[data-range-move="'+i+'"] b');
          assert.equal(Number(value.replaceAll(',','')),Number((row.ev[i]/q.bb).toFixed(3)));
        }
        await click('#pf-mode');await selected();
      }
      await closeChart();
      assert.equal(await read('#pf-precision'),before);
    };
    const check=async ({q,response:r},count)=>{
      const state=await record(),pending=reply(x=>x.precision_samples===count);
      await click(count===32768?'#pf-precise':'#pf-precise-more');
      const res=await pending,data=await res.json();
      assert.equal(res.status(),200,JSON.stringify(data).slice(0,200));
      const {answer,stress,budget_ms,max_samples,table,...expected}=q;
      const base=r.adaptive,m=data.precision;
      assert.deepEqual(res.request().postDataJSON(),{...expected,training_seed:base.training_seed,inspect:true,precision_samples:count});
      assert.ok(data.inspected&&!data.answer);
      assert.deepEqual(data.choices,r.choices);
      assert.deepEqual(data.position,r.position);
      assert.equal(m.samples,count);
      assert.equal(m.seed,base.seed);assert.equal(m.training_seed,base.training_seed);
      assert.deepEqual(m.table,base.table);
      assert.deepEqual(m.representative_indices,base.representative_indices);
      await wait('#pf-precision:visible,#pf-precision-error:visible');
      assert.ok(await at('#pf-precision').isVisible(),await read('#pf-precision-error'));
      if(count===131072)await at('#pf-precise-more').waitFor({state:'detached'});
      assert.ok(await at('#pf-original').isHidden()&&await at('#pf-original-more').isHidden());
      assert.equal(await at('[data-result]:visible,.ev-paths:visible,#pf-verdict:visible').count(),0);
      assert.deepEqual(await record(),state);
      const rows=m.actions,rep=k=>m.representative_indices?.[k]??k;
      const own=rep(rows.findIndex(a=>a.action===answer.action&&a.to===answer.to));
      const ids=rows.map((_,i)=>i).filter(k=>rep(k)===k);
      const val=x=>+(x/q.bb).toFixed(Math.abs(x/q.bb)<.0005?6:3),parse=s=>Number(s.replaceAll(',','').replace(' BB',''));
      const diff=rows[own].ev-m.mix_ev;
      const close=Math.abs(diff)<=3*m.vs_mix_se[own]||m.halves.some(h=>diff*(h.ev[own]-h.mix_ev)<=0);
      assert.equal(parse(await read('[data-precision-gap]')),val(diff));
      assert.deepEqual((await at('.pf-mixture b').allInnerTexts()).map(parse),[val(diff),val(m.mix_ev),val(m.vs_mix_se[own])]);
      assert.equal((await read('.pf-mixture')).includes('难分高低'),close);
      const visible=await at('[data-precise-row]').evaluateAll(nodes=>nodes.map(x=>Number(x.dataset.preciseRow)));
      const price=a=>a.action==='fold'?-1:a.action==='all_in'?Infinity:a.to;
      assert.deepEqual(visible,ids.slice().sort((i,j)=>price(rows[i])-price(rows[j])));
      const labels=new Map();
      for(const i of ids){
        const line=at('[data-precise-row="'+i+'"]'),a=rows[i];
        const [label,f,ev,gap]=await line.locator(':scope > *').allInnerTexts();
        labels.set(i,label.split('\n')[0]);
        assert.equal(label.includes('你选的'),i===own);
        assert.equal(label.includes('最常用'),a.frequency===Math.max(...rows.map(v=>v.frequency)));
        if(i!==own)assert.equal(label.includes('最高'),a.ev===Math.max(...rows.map(v=>v.ev)));
        assert.ok(Math.abs(Number(f.replace(/[<>%]/g,''))-100*a.frequency)<.01001);
        assert.equal(parse(ev),val(a.ev));
        if(i===own)assert.equal(gap,'—');else assert.equal(parse(gap),val(a.ev-rows[own].ev));
      }
      const winners=m.halves.map(h=>ids.filter(i=>h.ev[i]===Math.max(...h.ev)));
      const halves=await read('.pf-halves'),changed=winners[0].join()!==winners[1].join();
      if(changed)winners.forEach(group=>group.forEach(k=>assert.ok(halves.includes(labels.get(k)))));
      assert.equal(halves.includes('不同'),changed);
      const peak=Math.max(...rows.map(v=>v.ev));
      for(const k of ids)if(rows[k].ev===peak)assert.ok((await read('#pf-precision h2')).includes(labels.get(k)));
      if(peak===rows[own].ev)assert.ok((await read('.pf-precision-pick')).includes('最高项'));
      else{
        assert.equal(parse(await read('[data-precision-lead]')),val(peak-rows[own].ev));
        assert.ok((await read('.pf-precision-pick')).includes(labels.get(own)));
      }
      await click('#pf-precision details:has([data-precise-part]) > summary');
      for(const i of ids){
        const cells=await at('[data-precise-part="'+i+'"] span').allInnerTexts();
        assert.deepEqual(cells.slice(1).map(parse),[...m.halves.map(h=>val(h.ev[i])),val(rows[i].difference_se[own])]);
      }
      await click('#pf-precision details:has([data-precise-part]) > summary');
      console.log('precision',q.hero,count,JSON.stringify({own,diff,se:m.vs_mix_se[own],close,winners}));
      return data;
    };

    await p.goto(url+'/practice/preflop?mode=cash');
    await wait('#pf-deal');
    if(lib){
      await click('#pf-library');await click('[data-spot=hu-10-first] [data-play]');await wait('#pf-to');
      await click('#pf-config');
    }else{
      await click('#pf-config');
      await p.selectOption('#pf-n','2');await p.selectOption('#pf-spot','open');
      await p.fill('#pf-buy','20');
    }
    await start('KsQs',191);
    const base=await answer('[data-action=call]');
    assert.equal(base.q.seed,191);
    if(lib)assert.equal(base.response.adaptive.training_seed,42);
    assert.equal(requests.length,0);
    await shot('start');
    const score=await record(),old=await read('#pf-estimates');
    const first=await check(base,32768);
    await range(base,first.precision,{matrix:true});
    await shot('result');
    await shot('small',320);await shot('mobile',390);
    effects.push(busy);
    await click('#pf-precise-more');await wait('#pf-precision [role=alert]');
    assert.match(await read('#pf-precision'),/队列繁忙.*保留/);
    assert.ok((await read('#pf-precision')).includes('32,768'));
    const large=await check(base,131072);
    assert.notDeepEqual(first.precision.actions.map(a=>a.ev),large.precision.actions.map(a=>a.ev));
    await shot('large',390);
    await click('#pf-precision-back');assert.equal(await read('#pf-estimates'),old);
    await click('#pf-precise');await wait('#pf-precision');
    assert.equal(requests.length,3,'opening a checked estimate cannot rerun it');
    await click('#pf-precision-back');
    assert.deepEqual(await record(),score);
    if(await at('#pf-verify').count())await click('#pf-verify');
    await wait('#pf-compare');
    const verified=await record();
    await click('#pf-precise');await wait('#pf-precision');
    assert.ok((await read('#pf-precision')).includes('131,072'));
    await range(base,large.precision);
    await click('#pf-precision-back');
    assert.equal(await at('[data-estimate=mean]').getAttribute('aria-pressed'),'true');
    await click('[data-estimate=redraw]');
    const redraw=await read('#pf-estimates');
    await click('#pf-precise');await wait('#pf-precision');
    await range(base,large.precision);
    await click('#pf-precision-back');
    assert.equal(await read('#pf-estimates'),redraw);
    await click('#pf-range');
    assert.equal(await at('[data-source=redraw]').getAttribute('aria-pressed'),'true');
    assert.equal(await at('#pf-range-precision').count(),0);
    await closeChart();
    assert.deepEqual(await record(),verified);
    await click('#pf-retry');await wait('#pf-to');
    assert.equal(await at('#pf-precision').count(),0);
    await check(await answer('[data-action=raise_to][data-to="7"]'),32768);
    if(lib)assert.match(await read('.pf-mixture'),/难分高低/);
    await shot('narrow-gap',390);
    await click('#pf-retry');await wait('#pf-to');
    const concession=await answer('[data-action=fold]');
    const short=await check(concession,32768);
    assert.ok((await read('.pf-halves')).includes('练'));
    await shot('fold',390);
    const robust=reply(q=>q.robust);
    await click('#pf-robust');
    const models=await (await robust).json();
    await wait('#pf-robust-title');
    await range(concession,models.robust,{robust:true});
    await click('#pf-robust-return');
    await range(concession,short.precision);
    await click('#pf-retry');await wait('#pf-to');
    await p.fill('#pf-to','13');
    const raised=await answer('#pf-bet');
    assert.equal(raised.q.include_to,13);
    effects.push(busy);
    await click('#pf-precise');await wait('#pf-precision-error');
    assert.ok(await at('#pf-estimates').isVisible());
    const changed=await check(raised,32768);
    assert.notDeepEqual(changed.precision.table,base.response.adaptive.table);
    await shot('split',390);
    const stale=held();
    await click('#pf-precise-more');
    const release=await stale;
    await click('#pf-next');await wait('#pf-deal');await release();
    assert.equal(await at('#pf-precision,#pf-precise').count(),0);
    await click('#pf-config');
    if(await at('#pf-fixed').isVisible())await click('#pf-manual');
    await p.selectOption('#pf-n','3');await p.selectOption('#pf-spot','face');await p.selectOption('#pf-hero','1');
    for(const [key,v] of [['sb',5],['bb',10],['ante',0],['open',30]])await p.fill('#pf-'+key,String(v));
    await p.check('#pf-custom');
    for(const [i,n] of [50,1000,50].entries())await at('#pf-stacks input').nth(i).fill(String(n));
    await start('AsKd',42);
    await p.fill('#pf-to','57');
    const covered=await answer('#pf-bet');
    const narrow=await check(covered,32768);
    await range(covered,narrow.precision);
    assert.equal(await at('[data-precise-row]').count(),3);
    assert.match(await read('.pf-equivalent'),/57.*全压.*等效.*退回.*合并/);
    await shot('covered',390);
    const before=await record(),delayed=held();
    await click('#pf-precise-more');
    const send=await delayed;
    await p.evaluate(()=>Object.defineProperty(window.riverAccount,'username',{value:'another-user'}));
    await send();await wait('#pf-precision-error');
    assert.match(await read('#pf-precision-error'),/当前账号已切换/);
    assert.ok(await at('#pf-precision').isHidden());
    assert.deepEqual(await record(),before);
    assert.deepEqual(errors,[]);
    console.log('PASS precision, first-fit ranges and class matrix, mixed EV, independent halves, unchanged scores, retry, expired requests and account switch');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
