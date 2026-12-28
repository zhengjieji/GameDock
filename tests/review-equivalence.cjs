// Upload a real completed hand. Two different oversized raises give the
// remaining players the same choices as a shove, despite unequal stacks.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const close=(v,n)=>assert.ok(Math.abs(+v.replaceAll(',','')-n)<.000501,v+' vs '+n);
const percent=x=>x>0&&x<.0001?'<0.01%':x<1&&x>.9999?'>99.99%':Number((x*100).toFixed(2))+'%';
(async()=>{
  const service=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [banner]=await once(service.stdout,'data');
    const url=String(banner).trim().split(/\s+/)[1],api=url+'/api/study/review';
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const ctx=await browser.newContext({viewport:{width:1360,height:1024},reducedMotion:'reduce'});
    ctx.setDefaultTimeout(45000);
    const rpc=async(endpoint,seat,data)=>{
      const headers=seat?{'X-Room':seat.room,'X-Token':seat.token}:{};
      const r=await ctx.request.fetch(url+'/api/'+endpoint,{headers,method:data?'POST':'GET',data});
      assert.ok(r.ok(),await r.text());
      return r.json();
    };
    const host=await rpc('create',null,{name:'Button',capacity:3,bots:0,sb:1,bb:2,ante:1,
      buy_in:200,min_buy_in:20,max_buy_in:200});
    const seats=[host,await rpc('join',null,{name:'Small',room:host.room,buy_in:30}),
      await rpc('join',null,{name:'Big',room:host.room,buy_in:40})];
    for(const [i,action,to] of [[0,'start'],[0,'raise_to',49],[1,'call'],[2,'call']]){
      const {seq}=await rpc('state',seats[i]);
      await rpc('command',seats[i],{seq,action,to});
    }
    const {hand,me,replay}=await rpc('state',host);
    assert.equal(hand.street,'finished');
    const p=await ctx.newPage(),errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/review\.js(?:\?.*)?$/,r=>r.fulfill({path:path.join('apps/web','review.js')}));
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),animations:'disabled'});
    };
    await p.goto(url+'/#replay');
    await p.setInputFiles('#history-file',{name:'hand.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({me,replay}))});
    const answer=async()=>{
      await p.fill('#rr-amount','61');
      assert.equal(await p.locator('[data-rr-merged],[data-eval]').count(),0);
      const response=p.waitForResponse(api);
      await p.click('#review [data-move="raise_to"]');
      const r=await response;
      assert.ok(r.ok(),await r.text());
      assert.deepEqual(r.request().postDataJSON().include_to,[49,61]);
      await p.waitForSelector('.rr-answer,#review [role=alert]');
      return r.json();
    };
    const result=await answer(),m=result.adaptive;
    assert.equal(await p.getAttribute('.rr-answer','data-model'),'adaptive',await p.innerText('#review'));
    const jam=m.actions.findIndex(a=>a.action==='all_in'),reps=m.representative_indices;
    const distinct=new Set(reps);
    assert.ok(jam>=0&&distinct.size<=m.actions.length-2);
    const group=p.locator('.rr-row.selected[data-eval="all_in"]');
    const checkGroup=async box=>{
      assert.match(await box.innerText(),/合并频率/);
      assert.match(await box.locator('[data-rr-equivalent="49"]').innerText(),/原行动/);
      assert.match(await box.locator('[data-rr-equivalent="61"]').innerText(),/你选的/);
    };
    for(const to of [49,61]){
      const i=m.actions.findIndex(a=>a.to===to);
      assert.equal(reps[i],jam);
      assert.equal(m.actions[i].frequency,0);
      assert.equal(m.actions[i].ev,m.actions[jam].ev);
      assert.equal(await p.locator('[data-eval][data-total="'+to+'"]').count(),0);
      assert.equal(await p.locator('[data-base][data-total="'+to+'"]').count(),1);
    }
    assert.match(await p.innerText('[data-rr-merged]'),/39 筹码.*等效.*合并/);
    assert.match(await p.innerText('.rr-answer p'),/61.*49 等效/);
    assert.doesNotMatch(await p.innerText('.rr-answer p'),/低 0 筹码/);
    assert.equal(await p.locator('[data-eval]').count(),distinct.size);
    await checkGroup(group);
    assert.equal(await group.locator('[data-frequency]').innerText(),percent(m.actions[jam].frequency));
    close(await group.locator('strong').innerText(),m.actions[jam].ev);
    close(await p.innerText('#rr-loss'),Math.max(...m.actions.map(a=>a.ev))-m.actions[jam].ev);
    await p.locator('.rr-answer').evaluate(el=>el.scrollIntoView({block:'start'}));
    await shot('review-equivalence-desktop');
    await p.setViewportSize({width:390,height:844});
    await p.locator('.rr-answer').evaluate(el=>el.scrollIntoView({block:'start'}));
    await shot('review-equivalence-mobile');
    await p.click('[data-rr-range]');
    const modal=p.locator('#rr-range'),detail=modal.locator('.rr-range-detail');
    const merged=detail.locator('[data-rr-index="'+jam+'"]');
    await checkGroup(merged);
    assert.equal(await merged.locator('b').innerText(),percent(m.actions[jam].frequency));
    assert.equal(await modal.locator('[data-rr-index]').count(),distinct.size);
    assert.equal(await modal.locator('[data-rr-filter]').count(),distinct.size+1);
    await modal.locator('[data-rr-filter="'+jam+'"]').click();
    const cells=await modal.locator('[data-rr-class]').evaluateAll(nodes=>nodes.map(n=>[n.textContent,n.title]));
    assert.equal(cells.length,169);
    for(const [key,title] of cells){
      const row=m.table.find(t=>t.class===key);
      if(row.visits)assert.ok(title.includes('全压至 199（合并） '+percent(row.frequencies[jam])),title);
    }
    await shot('review-equivalence-range');
    const request=p.waitForResponse(api);
    await modal.locator('[data-rr-eval]').click();
    const matrix=(await (await request).json()).range_eval;
    assert.deepEqual(matrix.representative_indices,reps);
    await modal.locator('[data-rr-estimate]').waitFor();
    const sample=matrix.table.find(t=>t.ev[jam]===Math.max(...t.ev))||matrix.table[0];
    await modal.locator('[data-rr-class="'+sample.class+'"]').click();
    assert.equal(await modal.locator('[data-rr-index]').count(),distinct.size);
    assert.equal(await merged.locator('b').innerText(),percent(sample.frequencies[jam]));
    close(await merged.locator('strong').innerText(),sample.ev[jam]);
    const [first,second]=[...distinct].sort((i,j)=>sample.ev[j]-sample.ev[i]);
    const comparison=await detail.innerText();
    assert.ok(comparison.includes('相差 '+Number((sample.ev[first]-sample.ev[second]).toFixed(3))),comparison);
    for(const width of [320,390,1360]){
      await p.setViewportSize({width,height:width<600?844:1024});
      assert.ok(await p.evaluate(()=>['review','rr-range'].every(id=>{
        const e=document.getElementById(id);return e.scrollWidth<=e.clientWidth+1;
      })),String(width));
    }
    await modal.locator('[data-rr-close]').click();
    await p.click('[data-stability]');
    await p.waitForSelector('[data-more]:enabled',{timeout:125000});
    assert.equal(await p.locator('[data-stable-action]').count(),distinct.size,await p.innerText('#rr-stability'));
    await checkGroup(p.locator('[data-stable-action="all_in"].selected'));
    assert.doesNotMatch(await p.innerText('#rr-stability'),/与原行动的差距尚不明确/);
    // Separate controlled ranking checks. Put a covered raise ahead of
    // its equivalent shove on alternate runs, remapping both paired axes.
    // The unique winning group and its uncertainty must not change.
    let turn=0,damage=false;
    await p.route(api,async route=>{
      const copy=structuredClone(result),q=route.request().postDataJSON();
      const a=copy.adaptive;
      a.seed=copy.seed=q.seed;
      a.training_seed=q.training_seed??q.seed;
      copy.jam_check.ev=10;
      for(const rows of [copy.actions,a.actions]){
        for(const [i,item] of rows.entries())item.ev=reps[i]===jam?10:0;
        if(turn%2===0)rows.reverse();
        for(const item of rows){
          item.se=0;
          item.difference_se=rows.map(()=>0);
          item.difference_loo=rows.map(other=>[item.ev-other.ev,item.ev-other.ev]);
        }
      }
      if(turn++%2===0){
        a.representative_indices=reps.map(i=>reps.length-1-i).reverse();
        for(const row of a.table)row.frequencies.reverse();
      }
      if(damage)a.representative_indices[a.actions.findIndex(x=>x.action==='fold')]=a.actions.findIndex(x=>x.action==='all_in');
      await route.fulfill({status:200,json:copy});
    });
    await p.click('[data-replay=retry]');
    await answer();
    await checkGroup(group);
    assert.match(await p.innerText('.rr-title'),/全压取决于回应/);
    assert.match(await p.innerText('.rr-answer p'),/与最高 EV 相差 0 筹码/);
    await p.click('[data-stability]');
    await p.waitForSelector('[data-more]:enabled');
    assert.equal(turn,4);
    const aligned=await p.innerText('#rr-stability');
    assert.match(aligned,/仅复核自我对弈。全压至 199\s*在四次估值中都明显领先/);
    assert.doesNotMatch(aligned,/最高 EV 行动有变化|难分高低|优势反转/);
    assert.equal(await p.locator('[data-stable-action]').count(),distinct.size);
    damage=true;
    await p.click('[data-replay=retry]');
    await answer();
    assert.equal(await p.getAttribute('.rr-answer','data-model'),'fallback');
    assert.equal(await p.locator('[data-frequency],[data-rr-range],[data-stability]').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS replay equivalence',JSON.stringify({amounts:[49,61,199],cover:39,reps,distinct:distinct.size}));
  }finally{
    try{await browser?.close();}finally{service.kill();}
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
