// The chip amounts on a replayed decision are distinct inputs even when
// the other stacks cap all possible responses at the same amount.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {chromium}=require('playwright');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const number=s=>Number(s.replaceAll(',',''));
const pct=v=>v>0&&v<.0001?'<0.01%':v<1&&v>.9999?'>99.99%':Number((v*100).toFixed(2))+'%';
(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:900},reducedMotion:'reduce'});
    p.setDefaultTimeout(24000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:practice\/preflop|(?:preflop|table|chips|styles|session)\.(?:css|js))(\?.*)?$/,route=>{
        const f=new URL(route.request().url()).pathname.split('/').pop();
        return route.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],checks=[];
    const drill=r=>r.url().endsWith('/api/study/preflop_drill');
    p.on('pageerror',e=>errors.push(e.message));
    p.on('response',r=>{
      if(!drill(r))return;
      const q=r.request().postDataJSON();
      if(q.inspect&&q.training_seed!=null&&!q.range_samples)checks.push(r);
    });
    const click=s=>p.locator(s).click();
    const wait=s=>p.locator(s).first().waitFor();
    const read=s=>p.locator(s).innerText();
    const fill=(id,n)=>p.fill('#pf-'+id,String(n));
    const select=(id,v)=>p.selectOption('#pf-'+id,String(v));
    const response=async(button,condition)=>{
      const [r]=await Promise.all([p.waitForResponse(r=>drill(r)&&condition(r.request().postDataJSON())),click(button)]);
      assert.equal(r.status(),200);
      return r.json();
    };
    const indices=(attr)=>p.locator('['+attr+']').evaluateAll((xs,a)=>xs.map(x=>+x.getAttribute(a)),attr);
    await p.goto(url+'/practice/preflop?mode=cash');
    await wait('#pf-to');await click('#pf-config');
    await select('n',3);await select('spot','face');await select('hero',1);
    await fill('sb',5);await fill('bb',10);await fill('ante',0);await fill('open',30);
    await fill('cards','AsKd');await p.check('#pf-custom');
    for(const [i,stack] of [50,1000,50].entries())await p.locator('#pf-stacks input').nth(i).fill(String(stack));
    // Pin the public scenario's seed. Leave the real solver and response untouched.
    await p.evaluate(()=>{
      const next=crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues=a=>{
        if(!(a instanceof Uint32Array&&a.length===1))return next(a);
        delete crypto.getRandomValues;a[0]=42;return a;
      };
    });
    await click('#pf-form button[type=submit]');
    await p.waitForFunction(()=>!document.querySelector('#pf-editor').open||/^(?!正在).+/.test(document.querySelector('#pf-err').textContent));
    assert.equal(await p.locator('#pf-editor').isVisible(),false,await read('#pf-err'));
    await wait('#pf-to');
    await fill('to',57);
    assert.ok(await p.locator('#pf-bet').isEnabled());
    const first=await response('#pf-bet',q=>q.answer?.to===57);
    await wait('[data-result]');
    assert.deepEqual(first.answer,{action:'raise_to',to:57});
    assert.equal(first.position.actor,1);
    assert.deepEqual(first.position.seats.map(s=>s.stack+s.paid),[50,1000,50]);
    const model=first.adaptive,menu=first.choices;
    assert.equal(model.seed,42);
    const jam=menu.findIndex(a=>a.action==='all_in'),call=menu.findIndex(a=>a.action==='call');
    const picked=menu.findIndex(a=>a.to===57);
    assert.ok(jam>=0&&call>=0&&picked>=0);
    const covered=menu.map((a,i)=>a.action==='raise_to'&&a.to>=50?jam:i);
    const ids=covered.filter((v,k)=>v===k);
    assert.ok(ids.length===3&&menu.length>ids.length);
    const verifyAliases=m=>{
      assert.deepEqual(m.representative_indices,covered);
      assert.equal(m.table.length,169);
      for(const r of m.table){
        assert.ok(Math.abs(ids.reduce((s,i)=>s+r.frequencies[i],0)-1)<1e-7);
        covered.forEach((v,i)=>{
          if(v===i)return;
          assert.equal(r.frequencies[i],0);
          if(r.ev){
            assert.equal(r.ev[i],r.ev[v]);
            assert.equal(r.difference_se[i][v],0);
          }
        });
      }
      if(m.actions)covered.forEach((v,i)=>{
        const a=m.actions[i];
        assert.deepEqual({action:a.action,to:a.to},menu[i]);
        if(v===i)return;
        assert.equal(a.frequency,0);
        assert.equal(a.ev,m.actions[v].ev);
        assert.equal(a.difference_se[v],0);
        assert.deepEqual(a.difference_loo[v],[0,0]);
      });
    };
    verifyAliases(model);
    const leading=model.actions[jam];
    for(const i of ids.filter(i=>i!==jam)){
      assert.ok(leading.ev-model.actions[i].ev>3*leading.difference_se[i]&&leading.difference_loo[i][0]>0,
        'this scenario needs a distinct leader among effective options');
    }
    assert.match(await read('#pf-prompt .pf-role'),/模拟 EV 最高/);
    assert.doesNotMatch(await read('#pf-prompt .pf-role'),/难以区分|建议复练/);
    assert.equal(await p.locator('[data-result=all_in].pf-best.pf-mine').count(),1);
    assert.match(await read('#pf-line'),/你的选择 · 加注到 57/);
    const checkResult=async a=>{
      assert.equal(await p.locator('[data-result]').count(),ids.length);
      assert.equal(await p.locator('[data-result=raise_to]').count(),0);
      const mine='[data-result=all_in].pf-mine';
      assert.match(await read(mine),/与你的选择等效/);
      assert.match(await read('#pf-estimates [data-covered]'),/57.*全压.*等效.*退回.*频率合并/);
      const pick=await p.locator('.pf-pick b').allInnerTexts();
      assert.match(pick[0],/加注到 57/);
      assert.equal(number(pick[1]),+a.ev.toFixed(3));
      const values=await p.locator(mine+' > *').allInnerTexts();
      assert.equal(values[1],pct(a.frequency));
      assert.equal(number(values[2]),number(pick[1]));
      assert.equal(number(values[3]),number(pick[2]));
      assert.equal(await p.locator('.ev-paths option').count(),ids.length);
      assert.equal(+await p.locator('.ev-paths select').inputValue(),ids.indexOf(jam));
      if(model.adjustment_per_class)assert.deepEqual(await indices('data-tuning'),ids);
    };
    await checkResult(leading);
    await click('#pf-verify');await wait('#pf-compare,#pf-review [role=alert]');
    assert.equal(await p.locator('#pf-compare').count(),1,await read('#pf-review'));
    const fits=[model];
    for(const res of checks){
      const r=await res.json();
      assert.deepEqual(r.choices,menu);verifyAliases(r.adaptive);fits.push(r.adaptive);
    }
    assert.equal(fits.length,4);
    assert.equal(fits[1].training_seed,model.training_seed);
    fits.push(fits.splice(1,1)[0]);
    assert.equal(new Set(fits.slice(0,3).map(m=>m.training_seed)).size,3);
    assert.equal(new Set(fits.slice(0,3).map(m=>m.seed)).size,1);
    assert.equal(fits[3].training_seed,model.training_seed);
    assert.notEqual(fits[3].seed,model.seed);
    assert.deepEqual(await indices('data-verified'),ids);
    assert.equal(await p.locator('[data-verified="'+jam+'"].pf-mine').count(),1);
    const mean=field=>fits.slice(0,3).reduce((s,m)=>s+m.actions[jam][field],0)/3;
    await checkResult({frequency:mean('frequency'),ev:mean('ev')});
    await click('[data-estimate=redraw]');await checkResult(fits[3].actions[jam]);
    await click('[data-estimate=first]');await checkResult(leading);
    await click('[data-estimate=mean]');
    if(process.env.SHOTS){
      await require('node:fs/promises').mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({fullPage:true,path:path.join(process.env.SHOTS,'preflop-covered.png'),animations:'disabled'});
    }
    const stats=await read('#pf-stats');
    await p.setViewportSize({width:390,height:844});
    await click('#pf-range');await wait('#pf-grid [data-class=AKo]');
    const grid=async()=>{
      assert.deepEqual(await indices('data-filter'),ids);
      assert.deepEqual(await indices('data-mix'),ids);
      assert.match(await read('#pf-info [data-covered]'),/57.*全压.*等效/);
      assert.doesNotMatch(await p.getAttribute('[data-class=AKo]','title'),/加注到 57/);
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    };
    await grid();await click('[data-source=adaptive]');await grid();
    assert.equal(await read('[data-mix="'+jam+'"] b'),pct(leading.frequency));
    const matrix=await response('#pf-mode',q=>q.range_samples===256);
    verifyAliases(matrix.range_eval);
    await wait('#pf-left');
    for(const select of ['#pf-left','#pf-right']){
      assert.deepEqual(await p.locator(select+' option').evaluateAll(xs=>xs.map(x=>+x.value)),ids);
    }
    assert.equal(+await p.inputValue('#pf-left'),jam);
    assert.equal(+await p.inputValue('#pf-right'),call);
    assert.deepEqual(await indices('data-range-move'),ids);
    const ako=matrix.range_eval.table.find(r=>r.class==='AKo');
    assert.equal(number(await read('[data-range-move="'+jam+'"] b')),+((ako.ev[jam]/10).toFixed(3)));
    await click('#pf-swap');
    assert.equal(+await p.inputValue('#pf-right'),jam);
    await click('#pf-chart [data-close]');
    assert.equal(await read('#pf-stats'),stats);
    await click('#pf-retry');await wait('[data-pf-act][data-to="57"]');
    const retry=await response('[data-pf-act][data-action=all_in]',q=>q.answer?.action==='all_in');
    assert.deepEqual(retry.choices,menu);
    assert.deepEqual(retry.adaptive.actions,model.actions);
    await wait('[data-result=all_in].pf-mine');
    assert.equal(await p.locator('.pf-pick').count(),0);
    assert.match(await read('#pf-verdict'),/全压/);
    assert.match(await read('[data-result=all_in].pf-mine'),/你选的/);
    assert.equal(number(await read('.pf-leader b')),+leading.ev.toFixed(3));
    assert.equal(await read('#pf-stats'),stats);
    assert.deepEqual(errors,[]);
    console.log('PASS preflop covered',JSON.stringify({prices:menu.length,decisions:ids.length,
      chosen:menu[picked],effective:menu[jam],ev:leading.ev,frequency:leading.frequency}));
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
