// The two-action heatmap is derived from the real per-class holdout.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
const {chromium}=require('playwright');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:975},reducedMotion:'no-preference'});
    p.setDefaultTimeout(24000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:practice\/preflop|(?:preflop|table|chips|styles|session)\.(?:css|js))(\?.*)?$/,route=>{
        const f=new URL(route.request().url()).pathname.split('/').pop();
        return route.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],requests=[],fits=[];
    p.on('pageerror',e=>{errors.push(e.message);console.error(e);});
    p.on('request',r=>{if(r.url().includes('/api/study'))requests.push(r.postDataJSON());});
    p.on('response',r=>{
      if(!r.url().endsWith('/preflop_drill'))return;
      const q=r.request().postDataJSON();
      if(q.training_seed!=null&&!q.range_samples&&q.seed===42)fits.push(r.json().then(d=>d.adaptive));
    });
    const wait=s=>p.locator(s).first().waitFor();
    const click=s=>p.locator(s).click();
    const shot=async name=>{
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'preflop-'+name+'.png'),animations:'disabled'});
    };
    const read=s=>p.locator(s).innerText();
    // The server may append a user amount after all-in. Match every
    // displayed label and value by its original action index.
    const ordered=actions=>{
      const amount=a=>a.action==='fold'?-1:a.action==='all_in'?Infinity:a.to;
      return actions.map((_,i)=>i).sort((a,b)=>amount(actions[a])-amount(actions[b]));
    };
    const checkOrder=async(selector,attr,actions)=>{
      const labels=await p.locator(selector).evaluateAll((items,key)=>items.map(e=>[
        Number(e.getAttribute(key)),(e.querySelector('span')??e).textContent
      ]),attr);
      assert.deepEqual(labels.map(v=>v[0]),ordered(actions),selector+' action order');
      for(const [i,text] of labels){
        const a=actions[i];
        if(a.action==='raise_to')assert.equal(text,'加注到 '+a.to);
      }
    };
    const tuning=async(selector,models,id)=>{
      const box=p.locator(selector),rows=models.map(m=>m.table.find(r=>r.class===id));
      const button=box.locator('details:has(.pf-tuning)');
      if(!models[0].adjustment_per_class){
        assert.equal(await button.count(),0);
        return;
      }
      assert.ok(models.every(m=>m.adjustment_per_class===256&&m.train_samples===65536));
      assert.equal(await button.evaluate(e=>e.open),false);
      await button.locator('summary').click();
      assert.match(await button.innerText(),/65,536.*256.*EV/s);
      assert.match(await button.innerText(),/不保证均衡/);
      await checkOrder(selector+' [data-tuning]','data-tuning',answerData.choices);
      const data=await button.locator('[data-tuning]').evaluateAll(items=>items.map(r=>[
        +r.dataset.tuning,Array.from(r.children).slice(1).map(e=>Number(e.innerText.replace(/[<>%]/g,'')))
      ]));
      assert.equal(data.length,rows[0].frequencies.length);
      for(const [i,values] of data){
        for(const [column,key] of ['before_adjustment','frequencies'].entries()){
          const expected=rows.reduce((s,r)=>s+r[key][i],0)/rows.length;
          assert.ok(Math.abs(values[column]-100*expected)<.01001,key+' '+i);
        }
      }
      await button.locator('summary').click();
    };
    const fill=(s,v)=>p.fill('#pf-'+s,String(v));
    const set=(s,v)=>p.selectOption('#pf-'+s,String(v));
    const submit=async()=>{
      await click('#pf-form button[type=submit]');
      await p.waitForFunction(()=>!document.querySelector('#pf-editor').open||/^(?!正在).+/.test(document.querySelector('#pf-err').textContent));
      assert.equal(await p.locator('#pf-editor').isVisible(),false,await read('#pf-err'));
      await wait('#pf-deal');
    };
    const answer=async(s,kind)=>{
      const reply=p.waitForResponse(r=>r.url().endsWith('/api/study/'+kind));
      await click(s);
      const response=await reply,r=await response.json();
      assert.equal(response.status(),200,JSON.stringify(r).slice(0,200));
      await wait('#pf-range');
      await p.locator('#pf-view .flights').waitFor({state:'detached'});
      return r;
    };

    await p.goto(url+'/practice/preflop?mode=cash');
    await wait('#pf-to');
    await click('#pf-config');
    await set('n',9);await set('spot','flat');await set('hero',6);await set('rival',4);
    await fill('sb',3);await fill('bb',7);await fill('ante',2);await fill('buy',250);
    await click('#pf-custom');
    await p.locator('#pf-stacks input').nth(6).fill('210');
    await fill('cards','AsQh');await fill('open',18);
    await p.evaluate(()=>{
      const next=crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues=a=>{
        if(!(a instanceof Uint32Array)||a.length!==1)return next(a);
        delete crypto.getRandomValues;a[0]=42;return a;
      };
    });
    await submit();
    await fill('to',61);
    const answerData=await answer('#pf-bet','preflop_drill');
    assert.equal(answerData.adaptive.seed,42);
    if(await p.locator('#pf-verify').count())await click('#pf-verify');
    await wait('#pf-compare');
    const models=[answerData.adaptive,...await Promise.all(fits)];
    assert.equal(models.length,3);
    await tuning('#pf-tuning-note',models,'AQo');
    await click('[data-estimate=first]');
    await tuning('#pf-tuning-note',[answerData.adaptive],'AQo');
    await click('[data-estimate=mean]');
    const score=await read('#pf-stats');
    assert.ok(!requests.some(q=>q.range_samples));
    await click('#pf-range');
    await tuning('#pf-info',models,'AQo');
    const inRange=n=>p.waitForResponse(r=>r.url().endsWith('/preflop_drill')&&r.request().postDataJSON().range_samples===n);
    const first=inRange(256);
    await click('#pf-mode');
    const quick=await (await first).json();
    assert.ok(quick.range_eval);
    await wait('#pf-left');
    assert.equal(await p.locator('#pf-left').evaluate(e=>e.offsetTop===document.getElementById('pf-right').offsetTop),true);
    const a=quick.choices.findIndex(x=>x.to===61),b=quick.choices.findIndex(x=>x.action==='call');
    assert.equal(await p.inputValue('#pf-left'),String(a));
    assert.equal(await p.inputValue('#pf-right'),String(b));
    assert.notEqual(ordered(quick.choices).indexOf(a),a,'the custom raise must move before all-in');
    for(const id of ['#pf-left','#pf-right'])await checkOrder(id+' option','value',quick.choices);
    const table=async (r,i,j)=>{
      const data=await p.locator('#pf-grid button').evaluateAll(buttons=>buttons.map(e=>[e.dataset.class,e.className,e.title]));
      assert.equal(data.length,169);
      for(const [id,tone,hint] of data){
        const row=r.table.find(x=>x.class===id);
        const gap=(row.ev[i]-row.ev[j])/7;
        const color=Math.abs(gap)<=2*row.difference_se[i][j]/7+1e-10?'near':gap>0?'ahead':'behind';
        assert.equal(tone.split(' ')[0],color,id);
        assert.ok(hint.includes(Number(gap.toFixed(3))+' BB'),id+' '+hint);
      }
    };
    await table(quick.range_eval,a,b);
    await click('#pf-swap');await table(quick.range_eval,b,a);
    await click('#pf-swap');
    const refit=inRange(1024);
    await click('#pf-more');
    await click('[data-class=KQs]');
    const improved=await (await refit).json();
    assert.equal(improved.range_eval.samples_per_class,1024);
    await p.waitForFunction(()=>document.querySelector('.pf-coverage')?.textContent.includes('1,024'));
    assert.equal(await p.getAttribute('#pf-grid [aria-pressed=true]','data-class'),'KQs');
    await table(improved.range_eval,a,b);
    const summary=improved.range_eval.table.find(x=>x.class==='KQs');
    await checkOrder('[data-range-move]','data-range-move',improved.choices);
    const list=await p.locator('[data-range-move] b').allTextContents();
    assert.deepEqual(list.map(Number),ordered(improved.choices).map(i=>Number((summary.ev[i]/7).toFixed(3))));
    await tuning('#pf-info',[improved.range_eval],'KQs');
    await p.locator('#pf-chart').evaluate(e=>e.scrollTop=0);
    await shot('matrix');
    // Changing the deals isolates sampling variation under a fixed fit.
    // A fresh fit is then studied on *that same second set* of deals.
    const matrices={reference:improved.range_eval};
    const checkPhase=async(stage,i,j,chosen)=>{
      assert.equal(await p.getAttribute('[data-stage="'+stage+'"]','aria-pressed'),'true');
      assert.equal(await p.getAttribute('#pf-grid [aria-pressed=true]','data-class'),chosen);
      const current=matrices[stage],row=current.table.find(r=>r.class===chosen);
      await checkOrder('[data-range-move]','data-range-move',improved.choices);
      const values=await p.locator('[data-range-move]').evaluateAll(items=>items.map(e=>[
        +e.dataset.rangeMove,e.children[1].innerText,e.children[2].innerText
      ]));
      for(const [k,pct,ev] of values){
        assert.ok(Math.abs(Number(pct.replace(/[<>%]/g,''))-100*row.frequencies[k])<.01001);
        assert.equal(+ev,+((row.ev[k]/7).toFixed(3)));
      }
      const edge=r=>Math.abs(r.ev[i]-r.ev[j])<=2*r.difference_se[i][j]+7e-10?0:Math.sign(r.ev[i]-r.ev[j]);
      for(const [key,m] of Object.entries(matrices)){
        const r=m.table.find(x=>x.class===chosen),selector='[data-compare="'+key+'"]';
        const [,gap,se,lead]=await p.locator(selector+' > *').allTextContents();
        assert.equal(+gap,+((r.ev[i]-r.ev[j])/7).toFixed(3));
        assert.equal(+se,+(r.difference_se[i][j]/7).toFixed(3));
        assert.equal(lead,['右高','难分','左高'][edge(r)+1]);
        assert.equal(await p.getAttribute(selector,'aria-current'),String(key===stage));
      }
      let stable=0,opposite=0;
      for(let k=0;k<169;k++){
        const edges=Object.values(matrices).map(m=>edge(m.table[k]));
        if(edges.every(s=>s===1)||edges.every(s=>s===-1))stable++;
        if(edges.includes(1)&&edges.includes(-1))opposite++;
      }
      assert.deepEqual((await read('#pf-cross-count')).match(/\d+/g).map(Number),[169,stable,opposite,169-stable-opposite]);
      assert.match(await read('.pf-rounds'),/不改成绩/);
      assert.equal(await read('#pf-stats'),score);
      await table(current,i,j);
    };
    const study=async(stage,button)=>{
      const pending=inRange(1024);
      await click(button);
      const response=await pending;
      const payload=response.request().postDataJSON(),data=await response.json();
      assert.equal(response.status(),200,JSON.stringify(data).slice(0,180));
      assert.ok(payload.inspect&&payload.adaptive&&!payload.answer&&!data.answer&&data.inspected);
      assert.equal(payload.include_to,61);
      assert.deepEqual(data.choices,improved.choices);
      assert.deepEqual(data.position,improved.position);
      const m=data.range_eval;
      assert.equal(m.seed,payload.seed);
      assert.equal(m.training_seed,payload.training_seed);
      assert.equal(m.samples_per_class,1024);
      assert.equal(m.train_samples,matrices.reference.train_samples);
      assert.notEqual(m.seed,matrices.reference.seed);
      if(stage==='redraw'){
        assert.equal(m.training_seed,matrices.reference.training_seed);
        assert.deepEqual(m.table.map(x=>x.frequencies),matrices.reference.table.map(x=>x.frequencies));
        assert.deepEqual(m.table.map(x=>x.before_adjustment),matrices.reference.table.map(x=>x.before_adjustment));
        assert.notDeepEqual(m.table.map(x=>x.ev),matrices.reference.table.map(x=>x.ev));
      }else{
        assert.equal(m.seed,matrices.redraw.seed);
        assert.notEqual(m.training_seed,matrices.reference.training_seed);
        assert.notEqual(m.seed,m.training_seed);
        assert.deepEqual(m.table.map(x=>x.reach),matrices.redraw.table.map(x=>x.reach));
        assert.notDeepEqual(m.table.map(x=>x.frequencies),matrices.reference.table.map(x=>x.frequencies));
      }
      matrices[stage]=m;
      await wait('[data-stage="'+stage+'"],#pf-contrast [role=status]:not(:empty)');
      await p.waitForFunction(k=>document.querySelector('[data-stage="'+k+'"]')||document.querySelector('#pf-mode').innerText!=='取消计算',stage);
      assert.equal(await p.locator('[data-stage="'+stage+'"]').count(),1,await read('#pf-contrast'));
      await checkPhase(stage,a,b,'KQs');
    };
    await p.setViewportSize({width:390,height:880});
    await shot('matrix-phone');
    await p.setViewportSize({width:1360,height:975});
    await study('redraw','#pf-redraw');
    await shot('matrix-redraw');
    await study('refit','#pf-refit');
    await shot('matrix-refit');
    await tuning('#pf-info',[matrices.refit],'KQs');
    if(matrices.refit.adjustment_per_class){
      await click('#pf-info details summary');
      await p.locator('#pf-info .pf-tuning').evaluate(e=>e.scrollIntoView({block:'center'}));
      await shot('matrix-adjustment');
      await click('#pf-info details summary');
      await p.locator('#pf-chart').evaluate(e=>e.scrollTop=0);
    }
    await click('#pf-swap');await checkPhase('refit',b,a,'KQs');
    await click('[data-class=AQo]');await checkPhase('refit',b,a,'AQo');
    await click('[data-stage=reference]');await checkPhase('reference',b,a,'AQo');
    await click('[data-stage=redraw]');await checkPhase('redraw',b,a,'AQo');
    await click('#pf-swap');
    await click('[data-class=KQs]');
    const call=await p.inputValue('#pf-right');
    await p.selectOption('#pf-left',call);
    assert.equal(await p.inputValue('#pf-right'),String(a));
    await p.selectOption('#pf-right','0');
    await checkPhase('redraw',b,0,'KQs');
    for(const width of [320,390,768,850,980,1100]){
      await p.setViewportSize({width,height:880});
      assert.ok(await p.locator('#pf-chart').evaluate(c=>c.scrollWidth<=c.clientWidth+1),'overflow '+width);
      if(width===390){
        await click('[data-stage=refit]');
        await click('[data-class=AQo]');await checkPhase('refit',b,0,'AQo');
        await shot('matrix-refit-phone');
        await click('[data-class=KQs]');
      }
    }
    await click('#pf-mode');
    assert.match(await read('#pf-legend'),/%/);
    await tuning('#pf-info',[answerData.adaptive],'KQs');
    assert.ok(await p.locator('#pf-inspect').isVisible());
    await checkOrder('[data-mix]','data-mix',improved.choices);
    const firstMix=await p.locator('[data-mix]').evaluateAll(items=>items.map(e=>[+e.dataset.mix,e.querySelector('b').textContent]));
    firstMix.forEach(([k,text])=>assert.ok(Math.abs(Number(text.replace(/[<>%]/g,''))-100*summary.frequencies[k])<.01001));
    await click('#pf-mode');
    await click('[data-source=book]');
    assert.equal(await p.locator('#pf-gap').count(),0);
    await click('[data-source=adaptive]');
    await click('#pf-mode');
    assert.equal(requests.filter(q=>q.range_samples).length,4);
    await click('[data-combo=KhQh]');
    assert.equal(await read('#pf-stats'),score);
    await click('#pf-focus');
    await wait('#pf-to');
    assert.equal(requests.at(-1).hero,'KhQh');
    assert.equal(requests.at(-1).include_to,61);
    assert.equal(requests.at(-1).inspect,undefined);
    await p.goto(url+'/practice/preflop');
    await wait('[data-action=fold]');
    await answer('[data-action=fold]','hu_jam');
    await click('#pf-range');
    const count=requests.length;
    await click('#pf-mode');
    await click('[data-side=call]');
    await click('[data-class=AA]');
    assert.equal(await p.locator('[data-range-move]').count(),2);
    assert.equal(await p.locator('#pf-redraw,#pf-refit,[data-stage],.pf-tuning').count(),0);
    assert.ok(await p.locator('#pf-gap').isVisible());
    assert.equal(requests.length,count);
    await p.goto(url+'/practice/preflop?mode=range');
    await wait('#pf-grid [data-class=AA]');
    assert.ok(requests.at(-1).inspect&&!requests.at(-1).answer);
    await click('#pf-chart [data-close]');
    assert.match(await read('.pf-role'),/不计分/);
    const firstScore=await read('#pf-stats');
    await fill('to',21);await click('#pf-study');
    await wait('#pf-grid [data-class=AA]');
    assert.equal(requests.at(-1).include_to,21);
    await click('#pf-chart [data-close]');
    await answer('[data-action=call]','preflop_drill');
    assert.equal(await read('#pf-stats'),firstScore);
    // Replacing the custom price after a preview invalidates that entire
    // root strategy, even when the exact two cards have not changed.
    await click('#pf-retry');await fill('to',23);
    const changed=await answer('#pf-bet','preflop_drill');
    assert.match(await read('.pf-role'),/范围复练 · 未计分/);
    await click('#pf-retry');
    const before=requests.length;
    await click('#pf-study');await wait('#pf-grid [data-class=AA]');
    assert.equal(requests.length,before+1);
    assert.ok(requests.at(-1).inspect);
    assert.equal(requests.at(-1).include_to,23);
    await click('#pf-chart [data-close]');
    const actual=await p.locator('[data-pf-act]').evaluateAll(buttons=>buttons.map(
      b=>({action:b.dataset.action,to:+b.dataset.to})));
    await checkOrder('[data-pf-act]','data-pf-act',changed.choices);
    assert.deepEqual(actual,ordered(changed.choices).map(i=>changed.choices[i]));
    assert.ok(actual.some(a=>a.to===23)&&!actual.some(a=>a.to===21));
    assert.equal(await read('#pf-stats'),firstScore);
    assert.deepEqual(errors,[]);
    const checks=Object.entries(matrices).map(([stage,m])=>{
      const k=m.table.find(row=>row.class==='KQs');
      return {stage,seed:m.seed,training_seed:m.training_seed,groups:m.samples_per_class,
        gap_bb:(k.ev[a]-k.ev[b])/7,se_bb:k.difference_se[a][b]/7};
    });
    console.log('PASS preflop matrix',JSON.stringify({choices:improved.choices,summary,checks}));
  } finally {await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
