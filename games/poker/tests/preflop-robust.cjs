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
    p.setDefaultTimeout(90000);
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/(?:practice\/preflop|preflop\.(?:js|css))(?:\?.*)?$/,r=>{
        const f=path.basename(new URL(r.request().url()).pathname);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    const errors=[],requests=[],effects=[],api=url+'/api/study/preflop_drill';
    p.on('pageerror',e=>errors.push(e.message));
    await p.route(api,route=>{
      const q=route.request().postDataJSON();
      if(!q.robust)return route.continue();
      requests.push(q);
      return (effects.shift()||(()=>route.continue()))(route);
    });
    const held=()=>new Promise(done=>effects.push(async route=>{
      const response=await route.fetch({timeout:90000});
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
      if(width<=390)await at('#pf-precision').evaluate(e=>e.scrollIntoView({block:'start'}));
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
        [...document.querySelectorAll('#pf-prompt,#pf-precision,.pf-result')].every(e=>e.scrollWidth<=e.clientWidth+1)),'overflow '+width);
      if(shots)await p.screenshot({path:path.join(shots,'robust-'+name+'.png'),animations:'disabled'});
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
      assert.equal(await at('#pf-precise,#pf-precision,#pf-robust').count(),0);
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
    const precision=async (count=32768)=>{
      const pending=reply(q=>q.precision_samples===count);
      await click(count===32768?'#pf-precise':'#pf-precise-more');
      const res=await pending;
      assert.ok(res.ok());
      const m=(await res.json()).precision;
      await wait('#pf-robust');
      if(count===131072)await at('#pf-precise-more').waitFor({state:'detached'});
      assert.equal(await at('#pf-robust-title').count(),0);
      assert.equal(m.samples,count);
      const labels=new Map();
      for(const row of await at('[data-precise-row]').all()){
        labels.set(+await row.getAttribute('data-precise-row'),(await row.locator('span').first().innerText()).split('\n')[0]);
      }
      return {q:res.request().postDataJSON(),m,labels};
    };
    const near=(x,y)=>assert.ok(Math.abs(x-y)<1e-7*Math.max(1,Math.abs(y)),x+' ≠ '+y);
    const dot=(p,e)=>e.reduce((s,x,i)=>s+x*p[i],0);
    const evaluate=async ({q,response},prior)=>{
      const state=await record(),pending=reply(q=>q.robust);
      await click('#pf-robust');
      const res=await pending,data=await res.json();
      assert.equal(res.status(),200,JSON.stringify(data).slice(0,200));
      const {precision_samples,...expected}=prior.q;
      assert.deepEqual(res.request().postDataJSON(),{...expected,robust:true});
      const {answer,stress,budget_ms,max_samples,table,...base}=q;
      assert.deepEqual(expected,{...base,training_seed:response.adaptive.training_seed,inspect:true});
      assert.ok(data.inspected&&!data.answer&&!data.precision);
      for(const k of ['hero','position','choices','actors'])assert.deepEqual(data[k],response[k]);
      const m=data.robust,fs=m.profiles,labels=prior.labels,ids=[...labels.keys()];
      assert.equal(m.method,'preflop_minimax_regret');
      assert.deepEqual([m.seed,m.training_seed,m.selection_samples,m.validation_samples],[q.seed,expected.training_seed,32768,131072]);
      assert.deepEqual(m.representative_indices,response.adaptive.representative_indices);
      assert.deepEqual(fs[0].frequencies,response.adaptive.actions.map(a=>a.frequency));
      assert.deepEqual(fs[0].selection_ev,prior.m.actions.map(a=>a.ev));
      assert.deepEqual(fs[0].selection_se,prior.m.actions.map(a=>a.se));
      for(const f of fs){
        assert.equal(f.response_counts.length,f.ev.length);
        f.response_counts.forEach((v,i)=>{
          assert.ok(Number.isSafeInteger(v.untrained)&&Number.isSafeInteger(v.decisions)&&v.untrained>=0&&v.untrained<=v.decisions);
          assert.deepEqual(v,f.response_counts[m.representative_indices[i]]);
        });
      }
      for(const key of ['training_seed','seed']){
        assert.equal(new Set(fs.map(f=>f[key])).size,3);
        assert.equal(fs[0][key],expected[key]);
      }
      await wait('#pf-robust-title,#pf-precision [role=alert]');
      assert.ok(await at('#pf-robust-title').isVisible(),await read('#pf-precision'));
      assert.ok(await at('#pf-original').isHidden()&&await at('#pf-original-more').isHidden());
      assert.equal(await at('[data-precise-row],.pf-mixture,[data-result]:visible').count(),0);
      assert.equal(await at('[data-profile]').count(),3);
      assert.ok(await at('#pf-robust-details:not([open])').isVisible());
      const own=m.representative_indices[data.choices.findIndex(a=>a.action===answer.action&&a.to===answer.to)];
      const val=x=>Math.abs(x/q.bb)<1e-9?0:+(x/q.bb).toFixed(Math.abs(x/q.bb)<.0005?6:3);
      const parse=x=>Number(x.replaceAll(',','').replace(' BB',''));
      const winners=fs.map(f=>ids.filter(i=>f.ev[i]===Math.max(...f.ev)));
      const changed=new Set(winners.map(x=>x.join())).size>1,k=winners[0][0];
      const clear=!changed&&fs.every(f=>ids.every(i=>k===i||f.ev[k]-f.ev[i]>3*f.difference_se[k][i]));
      const heading=await read('#pf-robust-title');
      assert.equal(/EV 最高的行动也?不同/.test(heading),changed);
      assert.equal(heading.includes('明显领先'),clear);
      const beats=(f,i,j)=>f.ev[i]-f.ev[j]>3*f.difference_se[i][j]&&Math.max(...f.ev)===f.ev[i];
      const flipped=ids.some(i=>ids.some(j=>fs.some(f=>beats(f,i,j))&&fs.some(f=>beats(f,j,i))));
      assert.equal(heading.includes('差距不够明显'),changed&&!flipped);
      if(!changed&&winners[0].length===1)assert.ok(heading.includes(labels.get(k)));
      const gaps=fs.map(f=>Math.max(...f.ev)-f.ev[own]);
      const changes=fs.map(f=>f.strategy_ev-f.ev[own]);
      let behind=0,better=0,worse=0;
      for(const [j,f] of fs.entries()){
        const top=winners[j].includes(own)?own:winners[j][0],err=f.difference_se[top][own];
        if(gaps[j]>3*err)behind++;
        if(changes[j]>3*f.vs_strategy_se[own])better++;
        if(changes[j]<-3*f.vs_strategy_se[own])worse++;
        const cells=await at('[data-profile="'+j+'"] > *').allInnerTexts();
        assert.equal(cells[1],winners[j].map(i=>labels.get(i)).join('、'));
        assert.deepEqual(cells.slice(2).map(parse),[val(gaps[j]),val(err)]);
        near(dot(m.strategy,f.ev),f.strategy_ev);
        const variance=dot(m.strategy,f.difference_se[own].map(x=>x*x))-
          .5*dot(m.strategy,f.difference_se.map(row=>dot(m.strategy,row.map(x=>x*x))));
        near(variance,f.vs_strategy_se[own]**2);
      }
      const pick=await read('.pf-precision-pick');
      assert.ok(pick.includes(labels.get(own))&&pick.includes(behind?behind+' 次明显落后':'没有一次明显落后'),pick);
      const weights=ids.filter(i=>m.strategy[i]>0);
      assert.deepEqual(await at('[data-weight]').evaluateAll(xs=>xs.map(e=>+e.dataset.weight)),weights);
      for(const i of weights){
        const key='[data-weight="'+i+'"]';
        assert.ok((await read(key)).includes(labels.get(i)));
        assert.ok(Math.abs(+((await read(key+' b')).replace(/[<>%]/g,''))-100*m.strategy[i])<.01001);
      }
      for(const v of [m.model_weights,m.strategy,...fs.map(f=>f.frequencies)]){
        assert.ok(v.every(x=>x>=0&&x<=1));near(v.reduce((a,b)=>a+b,0),1);
      }
      for(const [i,r] of m.representative_indices.entries())if(i!==r){
        assert.equal(m.strategy[i],0);
        for(const f of fs)assert.equal(f.ev[i],f.ev[r]);
      }
      // Check the primal and dual guarantees on selection deals only. The
      // displayed gap uses different deals and may exceed the first bound.
      near(m.max_regret,Math.max(...fs.map(f=>Math.max(...f.selection_ev)-dot(m.strategy,f.selection_ev))));
      near(m.lower_bound,Math.min(...ids.map(i=>dot(m.model_weights,fs.map(f=>Math.max(...f.selection_ev)-f.selection_ev[i])))));
      near(m.lower_bound,m.max_regret);
      near(m.validated_max_regret,Math.max(...fs.map(f=>Math.max(...f.ev)-f.strategy_ev)));
      assert.deepEqual((await at('.pf-losses b').allInnerTexts()).map(parse),[val(Math.max(...gaps)),val(m.validated_max_regret)]);
      assert.equal((await read('.pf-losses')).includes('未缩小'),m.strategy[own]!==1&&m.validated_max_regret>=Math.max(...gaps));
      const note=await read('.pf-robust-result');
      if(weights.length===1&&weights[0]===own)assert.match(note,/相同/);
      else if(better||worse){
        assert.equal(note.includes('明显更高'),better>0);
        assert.equal(note.includes('明显更低'),worse>0);
        if(better)assert.ok(note.includes(better+' 次明显更高'),note);
        if(worse)assert.ok(note.includes(worse+' 次明显更低'),note);
      }
      else assert.match(note,/没.*明显/);
      assert.match(await read('#pf-precision'),/不保证均衡/);
      await click('#pf-robust-details summary');
      for(const [i,f] of fs.entries()){
        const cols=await at('[data-policy-gap="'+i+'"] > *').allInnerTexts();
        assert.deepEqual(cols.slice(1).map(parse),[val(f.strategy_ev),val(changes[i]),val(f.vs_strategy_se[own])]);
      }
      assert.match(await read('#pf-robust-details'),/32,768.*131,072/s);
      await click('#pf-robust-details summary');
      assert.deepEqual(await record(),state);
      console.log(q.hero,q.include_to,'ms',Math.round(m.elapsed_ms),heading,{behind,better,worse,weights});
      return {m,clear,changed,weights};
    };

    await p.goto(url+'/practice/preflop?mode=cash');await wait('#pf-deal');
    const use=async id=>{
      await click('#pf-library');await click('[data-spot="'+id+'"] [data-play]');await wait('#pf-to');
      await click('#pf-config');await wait('#pf-fixed');
    };
    if(lib){
      await use('three-sb-vs-btn-85');
      await start('AsKd',2720403788);
      const original=await answer('[data-action=raise_to][data-to="85"]');
      assert.equal(original.q.include_to,85);
      assert.equal(original.response.adaptive.training_seed,42);
      const old=await read('#pf-estimates'),scores=await record();
      const prior=await precision();
      assert.equal(requests.length,0);
      effects.push(busy);
      await click('#pf-robust');await wait('#pf-precision [role=alert]');
      assert.match(await read('#pf-precision'),/队列繁忙.*保留/);
      assert.ok(await at('[data-precise-row]').first().isVisible());
      const {m,clear}=await evaluate(original,prior);
      assert.ok(clear,'expected a repeatable leader for this fixture');
      assert.deepEqual(requests[0],requests[1]);
      await shot('desktop');await shot('mobile',390);await shot('small',320);
      await click('#pf-robust-return');
      const large=await precision(131072);
      assert.deepEqual(m.profiles[0].ev,large.m.actions.map(a=>a.ev));
      assert.deepEqual(m.profiles[0].se,large.m.actions.map(a=>a.se));
      assert.deepEqual(m.profiles[0].difference_se,large.m.actions.map(a=>a.difference_se));
      await click('#pf-robust');await wait('#pf-robust-title');
      assert.equal(requests.length,2,'cached comparison');
      await click('#pf-precision-back');assert.equal(await read('#pf-estimates'),old);
      assert.deepEqual(await record(),scores);
      await p.setViewportSize({width:1360,height:970});
    }
    if(lib)await use('hu-10-first');
    else{
      await click('#pf-config');
      await p.selectOption('#pf-n','2');await p.selectOption('#pf-spot','open');
      await p.fill('#pf-buy','20');
    }
    await start('KsQs',191);
    const base=await answer('[data-action=call]'),prior=await precision(),scores=await record();
    const heldPolicy=held();
    await click('#pf-robust');
    const send=await heldPolicy;
    assert.ok(await at('#pf-precise-more').isDisabled());
    await click('#pf-robust');await send();
    assert.equal(await at('#pf-robust-title').count(),0);
    assert.deepEqual(await record(),scores);
    const first=await evaluate(base,prior);
    if(lib)assert.ok(first.changed,'expected differing validation leaders');
    await shot('split',390);
    await click('#pf-retry');await wait('#pf-to');await p.fill('#pf-to','13');
    const retry=await answer('#pf-bet');
    assert.equal(retry.q.include_to,13);
    const mixed=await evaluate(retry,await precision());
    if(lib)assert.ok(mixed.weights.length>1);
    await shot('mixed',390);
    await click('#pf-robust-details summary');await shot('detail',320);
    await click('#pf-next');await wait('#pf-deal');
    assert.equal(await at('#pf-precision,#pf-robust-title').count(),0);
    await click('#pf-config');
    if(await at('#pf-fixed').isVisible())await click('#pf-manual');
    await p.selectOption('#pf-n','3');await p.selectOption('#pf-spot','face');await p.selectOption('#pf-hero','1');
    // The custom price is appended after all-in in the response. Its
    // weight belongs between the two trained prices in the displayed mix.
    for(const [key,v] of [['sb',1],['bb',2],['ante',0],['open',4],['buy',200]])await p.fill('#pf-'+key,String(v));
    await start('KhQc',42);await p.fill('#pf-to','12');
    const extra=await answer('#pf-bet'),triple=await evaluate(extra,await precision());
    assert.deepEqual(triple.weights.map(i=>extra.response.choices[i].to),[11,12,15]);
    await shot('triple',390);await shot('triple-small',320);
    await click('#pf-config');
    for(const [key,v] of [['sb',5],['bb',10],['ante',0],['open',30]])await p.fill('#pf-'+key,String(v));
    await p.check('#pf-custom');
    for(const [i,n] of [50,1000,50].entries())await at('#pf-stacks input').nth(i).fill(String(n));
    await start('AsKd',42);
    await p.fill('#pf-to','57');
    const covered=await answer('#pf-bet');
    await evaluate(covered,await precision());
    assert.match(await read('.pf-equivalent'),/57.*全压.*等效/);
    await shot('covered',320);
    // Hold only real replies across a hand and an account change.
    for(const change of ['hand','user']){
      await click('#pf-retry');await wait('#pf-to');
      await answer('[data-action=call]');await precision();
      const before=await record(),late=held();
      await click('#pf-robust');
      const release=await late;
      if(change==='hand'){
        await click('#pf-retry');await wait('#pf-to');await release();
        assert.equal(await at('#pf-precision,#pf-robust-title').count(),0);
        await answer('[data-action=fold]');
      }else{
        await p.evaluate(()=>Object.defineProperty(window.riverAccount,'username',{value:'another-user'}));
        await release();await wait('#pf-precision-error');
        assert.match(await read('#pf-precision-error'),/当前账号已切换/);
        assert.ok(await at('#pf-precision').isHidden());
        assert.deepEqual(await record(),before);
      }
    }
    assert.deepEqual(errors,[]);
    console.log('PASS three training policies, paired evidence, minimax, independent holdout, mobile, retry, cancellation and ownership');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
