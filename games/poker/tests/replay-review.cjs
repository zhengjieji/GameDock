// A real four-player hand. Generate an unmodified redacted replay, then
// compare player-visible feedback with HTTP results for all four streets.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,readFile,writeFile}=require('node:fs/promises');
const {createHash}=require('node:crypto');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const close=(text,value)=>assert.ok(Math.abs(Number(text.replaceAll(',',''))-value)<0.000501,text+' differs from '+value);
function frequency(text,f){
  const expected=100*f;
  if(text.startsWith('<'))assert.ok(expected>0&&expected<.01);
  else if(text.startsWith('>'))assert.ok(expected>99.99&&expected<100);
  else assert.ok(Math.abs(parseFloat(text)-expected)<.00501,text+' differs from '+expected+'%');
}
const sha=blob=>createHash('sha256').update(blob).digest('hex');
(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [banner]=await once(server.stdout,'data');
    const base=String(banner).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const context=await browser.newContext({viewport:{width:1360,height:1080},reducedMotion:'no-preference'});
    context.setDefaultTimeout(45000);
    const pathReview=base+'/api/study/review';
    const shots=process.env.SHOTS;
    if(shots)await mkdir(shots,{recursive:true});
    const stacks=[200,30,180,150];
    async function api(route,ticket,data){
      const headers=ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{};
      const response=await context.request.fetch(base+'/api/'+route,{headers,data,method:data?'POST':'GET'});
      assert.ok(response.ok(),route+' HTTP '+response.status());
      return response.json();
    }
    const root=await api('create',null,{name:'Mika',capacity:4,bots:0,sb:1,bb:2,ante:1,
      min_buy_in:10,max_buy_in:400,rake_bps:500,rake_cap:6,buy_in:stacks[0]});
    const people=[root];
    for(let i=1;i<4;i++)people.push(await api('join',null,{room:root.room,name:['Mika','Leo','Nina','Kai'][i],buy_in:stacks[i]}));
    for(const [i,cmd] of [[0,'start'],[3,7],[0,'call'],[1,'call'],[2,'call'],
        [1,'all_in'],[2,'call'],[3,49],[0,'fold'],[2,'call'],[2,'check'],[3,23],[2,'call'],[2,40],[3,'call']]){
      const {seq,hand}=await api('state',people[i]);
      if(cmd!=='start')assert.equal(hand.actor,i);
      await api('command',people[i],{seq,...(typeof cmd==='number'?{action:'raise_to',to:cmd}:{action:cmd})});
    }
    const {me,replay,hand}=await api('state',people[3]);
    assert.equal(hand.street,'finished');
    assert.ok(hand.rake>0&&hand.events.some(e=>e.kind==='payout'&&e.pot_index>0));
    const report={version:(await api('health')).version,binary_sha256:sha(await readFile(bin)),decisions:[]};
    const p=await context.newPage(),errors=[],requests=[];
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/(?:(?:table|review)\.css|(?:chips|review)\.js)(?:\?.*)?$/,route=>
        route.fulfill({path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1))}));
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(r.method()==='POST')requests.push(r)});
    const shot=async name=>{
      if(shots)await p.screenshot({path:path.join(shots,'rr-'+name+'.png'),animations:'disabled'});
    };
    await p.goto(base+'/#replay');
    async function upload(doc){
      await p.setInputFiles('#history-file',{name:'hand.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
      await p.waitForFunction(()=>document.querySelector('#seek')?.value==='0');
    }
    const position=street=>replay.findIndex(h=>h.actor===me&&h.street===street);
    const seek=async i=>p.locator('#seek').evaluate((el,value)=>{el.value=value;el.dispatchEvent(new Event('input'))},i);
    await upload({me,replay});
    const widths=async list=>{
      for(const width of list){
        await p.setViewportSize({width,height:width<600?844:1080});
        const dims=await p.evaluate(()=>['history','review'].map(key=>{
          const el=document.getElementById(key);return [el.scrollWidth,el.clientWidth];
        }));
        assert.ok(dims.every(([w,avail])=>w<=avail+1),width+' wide '+JSON.stringify(dims));
      }
    };
    async function choose(move,total,expected,again=false){
      const before=requests.length;
      if(total!==null&&!again){
        await p.fill('#rr-amount',String(total));
        assert.equal(await p.inputValue('#rr-slider'),String(total));
      }
      const reply=p.waitForResponse(r=>r.url()===pathReview);
      await p.click(again?'[data-more]':'#review [data-move="'+move+'"]');
      const resp=await reply;
      const req=resp.request(),q=req.postDataJSON(),headers=req.headers();
      assert.equal(requests.length,before+1);
      assert.equal(requests.at(-1).url(),pathReview);
      assert.ok(!headers['x-token']&&!headers['x-room']);
      assert.deepEqual(q.include_to,expected);
      assert.deepEqual(q.stacks,stacks);
      assert.deepEqual([q.viewer,q.rake_bps,q.rake_cap,q.ante,q.sb,q.bb],[3,500,6,1,1,2]);
      assert.deepEqual(Object.keys(q).sort(),['stacks','button','viewer','board','hole','history','sb','bb','ante','rake_bps','rake_cap',
        'include_to','seed','budget_ms','max_samples','explain',...(q.board.length?['response_check']:['stress','adaptive'])].sort());
      assert.equal(q.explain,true);
      for(const step of q.history)assert.deepEqual(Object.keys(step).sort(),['action','seat','street','to']);
      assert.doesNotMatch(req.postData(),/Mika|Leo|Nina|Kai|token|roster|payout/);
      assert.ok(resp.ok(),await resp.text());
      const result=await resp.json();
      assert.ok(result.review_ready);
      if(again)await p.waitForSelector('#review [data-more]',{state:'detached'});
      await p.waitForSelector('.rr-answer,#review [role=alert]');
      assert.equal(await p.locator('#review [role=alert]').count(),0,await p.innerText('#review'));
      const trained=!q.board.length;
      assert.equal(await p.getAttribute('.rr-answer','data-model'),trained?'adaptive':'rollout');
      assert.equal(await p.locator('[data-stability]').count(),trained?1:0);
      assert.equal(await p.locator('#review .ev-paths').count(),trained?1:0);
      assert.equal(await p.locator('[data-stable-action]').count(),0);
      if(trained){
        assert.equal(q.adaptive,true);
        assert.equal(result.adaptive.method,'preflop_mccfr');
        assert.equal(result.adaptive.seed,q.seed);
        assert.equal(result.adaptive.training_seed,q.seed);
        assert.equal(result.adaptive.samples,q.max_samples);
        assert.deepEqual(result.adaptive.actions.map(a=>[a.action,a.to]),result.actions.map(a=>[a.action,a.to]));
      }else {
        assert.equal(q.response_check,true);
        assert.ok(result.response_check&&!result.adaptive&&!result.adaptive_error);
      }
      const {actions}=trained?result.adaptive:result;
      const first=actions.reduce((i,a,j)=>a.ev>actions[i].ev?j:i,0);
      const mine=actions.find(a=>a.action===move&&a.to===(total||0));
      close(await p.innerText('#rr-loss'),actions[first].ev-mine.ev);
      close(await p.innerText('[data-pick-ev]'),mine.ev);
      const delta=actions[first].ev-mine.ev;
      if(delta>0){
        const bb=await p.innerText('[data-loss-bb]');
        if(delta/q.bb<.001)assert.equal(bb,'<0.001');else close(bb,delta/q.bb);
        const relative=await p.innerText('[data-loss-pot]');
        const pct=delta/result.position.pot*100;
        if(pct<.01)assert.equal(relative,'<0.01%');
        else if(pct>99.99&&pct<100)assert.equal(relative,'>99.99%');
        else assert.ok(Math.abs(parseFloat(relative)-pct)<.00501,relative+' vs '+pct);
      }else assert.equal(await p.locator('[data-loss-bb],[data-loss-pot]').count(),0);
      const seHeader=p.locator('.rr-values .rr-head > :last-child');
      const showError=p.locator('[data-rr-error-bars]');
      assert.equal(await seHeader.isVisible(),false);
      const beforeToggle=requests.length;
      await showError.click();
      assert.equal(await seHeader.isVisible(),true);
      assert.equal(await showError.getAttribute('aria-pressed'),'true');
      assert.equal(await p.locator('[data-eval]').count(),actions.length);
      for(const [i,a] of actions.entries()){
        const row=p.locator('[data-eval="'+a.action+'"][data-total="'+a.to+'"]');
        const cells=await row.locator(':scope > *').allInnerTexts();
        if(trained)frequency(cells.splice(1,1)[0].trim(),a.frequency);
        const [label,v,d,se]=cells;
        close(v,a.ev);close(d,actions[first].ev-a.ev);
        if(i!==first)close(se,a.difference_se[first]);else assert.equal(se,'—');
        assert.equal(label.includes('你选的'),a===mine);
        assert.equal(label.includes('最高'),i===first);
      }
      await showError.click();
      assert.equal(await seHeader.isVisible(),false);
      assert.equal(requests.length,beforeToggle);
      const frame=replay[position(result.position.street)];
      assert.deepEqual(q.board,frame.board);
      assert.deepEqual(q.hole,frame.seats[me].cards);
      assert.equal(result.position.pot,frame.pot);
      assert.equal(result.position.actor,me);
      const item={q,result};
      report.decisions.push(item);
      // The EV response can arrive while the wager is still in flight.
      // Verify the settled table independently of network timing.
      await p.locator('#history .flights').waitFor({state:'detached'});
      return item;
    }

    assert.equal(requests.length,0);
    assert.equal(await p.locator('#review [data-eval]').count(),0);
    const pre=await choose('raise_to',13,[7,13]);
    assert.deepEqual(pre.q.history,[]);
    assert.equal(pre.result.range_basis,'uniform');
    assert.equal(pre.q.stress,true);
    assert.equal(pre.result.jam_check.training,'sampled');
    await shot('preflop-checked');
    const paths=p.locator('#review .ev-paths'),choice=paths.locator('select');
    assert.equal(await paths.evaluate(d=>d.open),false);
    await paths.locator(':scope > summary').click();
    const traced=pre.result.adaptive;
    const selectedIndex=traced.actions.findIndex(a=>a.to===13);
    const played=traced.actions[selectedIndex];
    assert.equal(+await choice.inputValue(),selectedIndex);
    assert.match(await paths.locator('.ev-head').innerText(),/贡献 · 筹码/);
    assert.equal(await paths.locator('.ev-tabs button').count(),played.switch_to?2:0);
    for(const [i,a] of traced.actions.entries()){
      await choice.selectOption(String(i));
      const total=(await paths.locator('.ev-total b').innerText()).replaceAll(',','');
      assert.match(total,/^-?\d+\.\d{3}$/);
      close(total,a.ev);
      const shown=await p.innerText('[data-eval="'+a.action+'"][data-total="'+a.to+'"] strong');
      assert.equal(Number(total),Number(shown.replaceAll(',','')));
      assert.equal((await paths.locator('.ev-bb').innerText()).replaceAll(',',''),'折合 '+(Number((a.ev/pre.q.bb).toFixed(3))||0).toFixed(3)+' BB');
      const missing=a.breakdown.untrained;
      assert.equal(await paths.locator('[data-ev-untrained]').count(),missing?1:0);
      if(missing){
        frequency(await paths.locator('[data-ev-untrained]').innerText(),missing/a.breakdown.decisions);
        assert.match(await paths.innerText(),/的后续决策未在训练中出现，按起手牌表估算。/);
      }
      let sum=0;
      for(const b of a.breakdown.outcomes){
        const [,share,v]=await paths.locator('[data-ev-branch="'+b.kind+'"] > *').allInnerTexts();
        frequency(share,b.count/traced.samples);
        const chips=Number(v.replaceAll(',',''));
        assert.ok(Math.abs(chips-b.contribution)<.001001);
        sum+=chips;
      }
      assert.ok(Math.abs(sum-Number(total))<1e-7);
    }
    await choice.selectOption(String(selectedIndex));
    await widths([320,390]);
    await paths.evaluate(d=>d.scrollIntoView({block:'center'}));
    await shot('ev-mobile');
    if(played.switch_to){
      const before=requests.length,verdict=await p.innerText('.rr-feedback');
      await paths.locator('.ev-tabs [data-view=compare]').click();
      assert.equal(await paths.getAttribute('data-view'),'compare');
      assert.equal(await paths.locator('.ev-tabs [data-view=compare]').getAttribute('aria-pressed'),'true');
      assert.equal(await choice.locator('option').count(),traced.actions.length-1);
      assert.equal(await choice.locator('option[value="'+selectedIndex+'"]').count(),0);
      for(const [j,alternate] of traced.actions.entries()){
        if(j===selectedIndex)continue;
        await choice.selectOption(String(j));
        assert.equal(await paths.locator('[data-origin]').innerText(),'加注到 13');
        const label=await choice.locator('option:checked').innerText();
        assert.equal(await paths.locator('.ev-change b').innerText(),label);
        close((await paths.locator('.ev-change strong').innerText()).replace(' BB',''),(alternate.ev-played.ev)/pre.q.bb);
        const flows=played.switch_to[j];
        assert.equal(await paths.locator('[data-route]').count(),flows.length);
        if(flows.length>4)await paths.locator('.ev-more > summary').click();
        let sum=0;
        for(const [from,to,n,old,next] of flows){
          const route=paths.locator('[data-route="'+from+'-'+to+'"]');
          frequency(await route.locator('summary em').innerText(),n/traced.samples);
          close(await route.locator('summary strong').innerText(),(next-old)/traced.samples);
          sum+=(next-old)/traced.samples;
        }
        assert.ok(Math.abs(sum-(alternate.ev-played.ev))<1e-7);
      }
      await choice.selectOption(String(traced.actions.findIndex(a=>a.to===7)));
      const firstRoute=paths.locator('[data-route]').first();
      await firstRoute.locator('summary').click();
      assert.match(await firstRoute.locator('small').innerText(),/原选平均.*改选平均.*贡献/);
      await widths([320,390]);
      await paths.evaluate(d=>d.scrollIntoView({block:'start'}));
      await shot('ev-compare-mobile');
      await widths([1360]);
      await paths.evaluate(d=>d.scrollIntoView({block:'start'}));
      await shot('ev-compare');
      await paths.locator('.ev-tabs [data-view=single]').click();
      assert.equal(+await choice.inputValue(),selectedIndex);
      close(await paths.locator('.ev-total b').innerText(),played.ev);
      assert.equal(requests.length,before);
      assert.equal(await p.innerText('.rr-feedback'),verdict);
    }
    await paths.locator(':scope > summary').click();
    await widths([1080,941,320,390]);
    await p.locator('.rr-answer').evaluate(el=>el.scrollIntoView({block:'start'}));
    await shot('preflop-mobile');
    await widths([1360]);
    await p.click('.rr-jam summary');
    close(await p.innerText('[data-jam-check] b'),pre.result.jam_check.ev);
    const shove=pre.result.actions.find(a=>a.action==='all_in');
    const leader=rows=>rows.reduce((best,row)=>row.ev>best.ev?row:best);
    const top=leader(pre.result.adaptive.actions),baseTop=leader(pre.result.actions);
    const models=[pre.result,pre.result.adaptive],menu=models[0].actions;
    const ix=a=>menu.findIndex(b=>b.action===a.action&&b.to===a.to);
    const sign=(m,i,j)=>{
      const a=m.actions[i],gap=a.ev-m.actions[j].ev,[min,max]=a.difference_loo[j];
      if(m.samples<128||Math.abs(gap)<=3*a.difference_se[j])return 0;
      return min>0?1:max<0?-1:0;
    };
    const check=pre.result.jam_check;
    const jamSe=check.difference_se??check.se;
    assert.equal(check.fold_ev,0);
    close(await p.innerText('[data-jam-se]'),jamSe);
    const separates=check.difference_loo?check.difference_loo[0]>0||check.difference_loo[1]<0:true;
    const opposed=(i,j)=>sign(models[0],i,j)*sign(models[1],i,j)<0;
    const split=opposed(ix(top),ix(baseTop))||opposed(ix({action:'raise_to',to:13}),ix({action:'raise_to',to:7}))||
      separates&&Math.abs(check.ev)>3*jamSe&&models.some(m=>sign(m,ix(shove),ix({action:'fold',to:0}))*check.ev<0);
    assert.equal((await p.innerText('.rr-title strong'))==='两种估算的结论相反',split);
    if(split||models.some(m=>m.actions[ix(shove)].ev*check.ev<0)||ix(top)!==ix(baseTop)){
      assert.equal(await p.locator('.rr-row.leading').count(),0);
    }
    const selected=pre.result.adaptive.actions.find(a=>a.to===13);
    await p.click('.rr-answer > details:has(#rr-prior-se) > summary');
    close(await p.innerText('#rr-prior-se'),selected.difference_se[pre.result.actions.findIndex(a=>a.to===7)]);
    await p.click('.rr-answer > details:has(#rr-prior-se) > summary');
    await p.click('.rr-base summary');
    for(const row of pre.result.actions)
      close(await p.innerText('[data-base="'+row.action+'"][data-total="'+row.to+'"] b'),row.ev);
    await p.click('[data-insight]');
    assert.match(await p.innerText('#ri-title'),/基础模拟/);
    close(await p.innerText('#ri-ev strong'),pre.result.actions.find(a=>a.to===13).ev);
    await p.click('[data-ri-close]');
    async function compareBase(selector){
      const reply=p.waitForResponse(r=>r.url()===pathReview);
      await p.click(selector);
      const resp=await reply,q=resp.request().postDataJSON();
      assert.ok(!q.adaptive&&!q.stress&&q.explain);
      assert.equal(q.seed,pre.q.seed);
      assert.match(await p.innerText('#rs-title'),/基础模拟/);
      return resp.json();
    }
    const sizes=await compareBase('[data-other-sizes]');
    await p.waitForSelector('#rs-input:enabled');
    const price=Array.from({length:50},(_,i)=>i+22).find(to=>!sizes.actions.some(a=>a.to===to));
    await p.fill('#rs-input',String(price));
    const manual=await compareBase('#rs-form button');
    const handPrice=manual.actions.find(a=>a.to===price);
    close(await p.innerText('[data-rs-to="'+price+'"] b'),handPrice.ev);
    await p.click('[data-rs-close]');
    close(await p.innerText('#rr-loss'),top.ev-selected.ev);
    assert.equal(await p.locator('[data-eval][data-total="'+price+'"]').count(),0);
    assert.match(await p.innerText('[data-eval=raise_to][data-total="7"]'),/原行动/);
    assert.equal(await p.innerText('#history .pot b'),'20');
    assert.equal(await p.innerText('#history [data-player="3"] .seat-money'),'136');

    // No speculative background work. Cancellation prevents the next draw
    // and a mismatched replay must not produce a partial table.
    const runCheck='[data-stability]',stats='#rr-stability',message=stats+' [role=status]';
    assert.ok(await p.isHidden(stats));
    async function interrupt(leave){
      const before=requests.length;
      let respond;
      const pending=new Promise(resolve=>{respond=resolve;});
      await p.route(pathReview,respond);
      try{
        await p.click(runCheck);
        const route=await pending;
        if(!leave)assert.ok(await p.isDisabled('[data-more]'));
        assert.match(await p.innerText(runCheck),/取消复核/);
        await p.click(leave?'[data-replay=retry]':runCheck);
        await route.abort();
        if(leave)await p.waitForSelector('.rr-question');
        else {
          await p.waitForSelector('[data-more]:enabled');
          assert.match(await p.innerText(message),/已取消复核/);
        }
        assert.equal(requests.length,before+1);
        assert.equal(await p.locator('[data-stable-action]').count(),0);
      }finally{await p.unroute(pathReview,respond);}
    }
    await interrupt(false);
    for(const damage of [
      copy=>copy.position.seats[me].stack++,
      copy=>copy.adaptive.training_seed++,
      copy=>{for(const rows of [copy.actions,copy.adaptive.actions])rows.find(a=>a.to===13).to=14;}
    ]){
      const before=requests.length;
      const handler=async route=>{
        // Mutate only the value under test in this redraw's own response.
        // Reusing the first response also changes the public deal seed.
        const original=await route.fetch();
        assert.ok(original.ok());
        const copy=await original.json();
        damage(copy);
        await route.fulfill({status:200,json:copy});
      };
      await p.route(pathReview,handler);
      try{
        await p.click(runCheck);
        await p.waitForSelector('[data-more]:enabled');
        assert.equal(requests.length,before+1);
        assert.match(await p.innerText(message),/不一致|没有找到与这手牌匹配的训练结果|金额改变/);
        assert.equal(await p.locator('[data-stable-action]').count(),0);
      }finally{await p.unroute(pathReview,handler);}
    }
    const beforeCheck=requests.length,answers=[];
    const record=r=>{if(r.url()===pathReview)answers.push(r);};
    p.on('response',record);
    await p.click(runCheck);
    await p.waitForSelector('[data-more]:enabled',{timeout:125000});
    p.off('response',record);
    assert.equal(answers.length,3,await p.innerText(message));
    const checked=[pre.result.adaptive],seeds=new Set([pre.q.seed]);
    for(const [i,resp] of answers.entries()){
      const req=resp.request(),q=req.postDataJSON(),result=await resp.json();
      assert.ok(resp.ok()&&result.review_ready);
      const {stress,...main}=pre.q;
      const fresh=i===0?q.seed:q.training_seed;
      assert.ok(Number.isSafeInteger(fresh)&&fresh>=0&&!seeds.has(fresh));
      seeds.add(fresh);
      assert.deepEqual(q,{...main,explain:false,seed:i===0?fresh:main.seed,training_seed:i===0?main.seed:fresh});
      assert.ok(!req.headers()['x-room']&&!req.headers()['x-token']);
      assert.deepEqual(result.position,pre.result.position);
      assert.equal(result.adaptive.seed,q.seed);
      assert.equal(result.adaptive.training_seed,q.training_seed);
      checked.push(result.adaptive);
    }
    checked.push(checked.splice(1,1)[0]);
    const stableRows=p.locator('[data-stable-action]');
    assert.equal(await stableRows.count(),checked[0].actions.length,await p.innerText(message));
    for(const a of checked[0].actions){
      const row=p.locator('[data-stable-action="'+a.action+'"][data-total="'+a.to+'"]');
      const data=checked.map(model=>model.actions.find(b=>a.action===b.action&&a.to===b.to));
      const rates=data.slice(0,3).map(r=>r.frequency);
      const [low,high]=await row.locator('td span').allTextContents();
      frequency(low,Math.min(...rates));frequency(high,Math.max(...rates));
      const [,mean,orig,redraw]=await row.locator('td').allInnerTexts();
      close(mean,(data[0].ev+data[1].ev+data[2].ev)/3);
      close(orig,a.ev);close(redraw,data[3].ev);
      assert.equal(data[3].frequency,a.frequency);
    }
    if(checked.some(({actions})=>{
      const b=leader(actions);
      return b.action!==top.action||b.to!==top.to||actions.some((a,i)=>a!==b&&
        (b.ev-a.ev<=3*b.difference_se[i]||b.difference_loo[i][0]<=0));
    })){
      assert.match(await p.innerText(message),/暂不判分/);
      assert.equal(await p.locator('.rr-row.leading').count(),0);
    }
    close(await p.innerText('#rr-loss'),top.ev-selected.ev);
    await widths([320,390,1360]);
    await p.locator(stats).evaluate(el=>el.scrollIntoView({block:'center'}));
    await shot('preflop-stability');
    await p.click(runCheck);
    assert.ok(await p.isHidden(stats));
    await p.click(runCheck);
    assert.ok(await p.isVisible(stats));
    assert.equal(requests.length,beforeCheck+3);
    // Repeat the same frame with a damaged supplementary result. The
    // visible model and the probabilities must never refer to different rows.
    async function inject(change,more=false){
      if(!more){
        await p.click('[data-replay=retry]');
        await p.fill('#rr-amount','13');
      }
      const handler=async route=>{
        const q=route.request().postDataJSON();
        assert.equal(q.seed,pre.q.seed);
        assert.deepEqual(q.include_to,[7,13]);
        const copy=structuredClone(pre.result);
        change(copy);
        await route.fulfill({status:200,json:copy});
      };
      await p.route(pathReview,handler);
      try{
        const done=p.waitForResponse(r=>r.url()===pathReview);
        await p.click(more?'[data-more]':'#review [data-move=raise_to]');
        await done;
        if(more)await p.waitForFunction(()=>document.querySelector('[data-more]')?.textContent.includes('保留'));
        else await p.waitForSelector('.rr-answer');
      }finally{await p.unroute(pathReview,handler);}
    }
    const unavailable=x=>{delete x.adaptive;x.adaptive_error='指定起手牌没有足够训练样本';};
    await inject(unavailable,true);
    assert.equal(await p.getAttribute('.rr-answer','data-model'),'adaptive');
    close(await p.innerText('#rr-loss'),top.ev-selected.ev);
    for(const change of [unavailable,x=>x.adaptive.actions.reverse(),
                         x=>{x.adaptive.actions[0].frequency=2;},x=>{x.adaptive.seed++;},x=>{x.adaptive.training_seed++;}]){
      await inject(change);
      assert.equal(await p.getAttribute('.rr-answer','data-model'),'fallback');
      assert.match(await p.innerText('.rr-feedback'),/仅展示基础模拟，暂不判分/);
      assert.equal(await p.locator('[data-frequency],.rr-row.leading,[data-stability],.ev-paths').count(),0);
      close(await p.innerText('#rr-loss'),baseTop.ev-pre.result.actions.find(a=>a.to===13).ev);
    }
    // Legacy servers did not send a paired contrast. Against the known
    // zero fold, a jam's own standard error still applies.
    for(const legacy of [true,false])for(const se of [.5,.1]){
      await inject(x=>{
        fixture(x);
        Object.assign(x.jam_check,{ev:-1,se,difference_se:se,difference_loo:[-1.01,-.99]});
        if(legacy){
          delete x.jam_check.difference_se;
          delete x.jam_check.difference_loo;
        }
      });
      assert.equal(await p.innerText('.rr-title strong'),se===.5?'暂时难分高低':'两种估算的结论相反');
      assert.equal(await p.locator('.rr-row.leading').count(),0);
    }
    await inject(x=>{fixture(x);delete x.jam_check.difference_loo;});
    assert.match(await p.innerText('.rr-title'),/全压复核未完成/);
    assert.equal(await p.locator('.rr-row.leading').count(),0);
    // Controlled contrast: a clear initial winner, then one reversal.
    // Reverse both matrix axes and the frequencies to simulate reordering.
    function fixture(x,change=false){
      Object.assign(x.jam_check,{ev:1,se:.05,difference_se:.05,difference_loo:[.99,1.01]});
      for(const rows of [x.actions,x.adaptive.actions]){
        for(const a of rows)a.ev=a.action==='fold'?0:a.to===13?4:a.to===7?(change?6:2):1;
        for(const a of rows){
          a.se=0;
          a.difference_se=rows.map(()=>0);
          a.difference_loo=rows.map(b=>[a.ev-b.ev,a.ev-b.ev]);
        }
      }
    }
    // A swapped first place is inconclusive at exactly 3 SE or if
    // leaving out one deal erases the edge. Both models must separate it.
    for(const weak of ['se','loo',null]){
      await inject(x=>{
        fixture(x);
        const altered=structuredClone(x);
        fixture(altered,true);
        x.actions=altered.actions;
        const a=x.actions.findIndex(r=>r.to===13),b=x.actions.findIndex(r=>r.to===7);
        if(weak==='se')x.actions[a].difference_se[b]=x.actions[b].difference_se[a]=2/3;
        if(weak==='loo'){
          x.actions[a].difference_loo[b]=[-2,0];
          x.actions[b].difference_loo[a]=[0,2];
        }
      });
      assert.equal(await p.innerText('.rr-title strong'),weak?'暂时难分高低':'两种估算的结论相反');
      assert.equal(await p.locator('.rr-row.leading').count(),0);
    }
    await inject(fixture);
    assert.equal(await p.locator('.rr-row.leading[data-total="13"]').count(),1);
    for(const corrupt of [true,false]){
      let round=0;
      const handler=async route=>{
        const x=structuredClone(pre.result),q=route.request().postDataJSON();
        x.seed=x.adaptive.seed=q.seed;
        x.adaptive.training_seed=q.training_seed;
        fixture(x,++round===2);
        for(const rows of [x.actions,x.adaptive.actions])for(const a of rows.reverse()){
          a.difference_se.reverse();a.difference_loo.reverse();
        }
        for(const t of x.adaptive.table)t.frequencies.reverse();
        if(corrupt&&q.seed!==pre.q.seed){
          const [a,b]=x.adaptive.table.filter(t=>t.visits>1);
          a.visits++;b.visits--;
        }
        await route.fulfill({status:200,json:x});
      };
      await p.route(pathReview,handler);
      try{
        await p.click(runCheck);
        await p.waitForSelector('[data-more]:enabled');
        // The redraw now runs first. A mismatched fixed strategy must
        // stop immediately without wasting either independent refit.
        assert.equal(round,corrupt?1:3);
        if(corrupt){
          assert.match(await p.innerText(message),/训练策略也发生了变化/);
          assert.equal(await stableRows.count(),0);
        }
        else {
          assert.match(await p.innerText(message),/最高 EV 行动有变化/);
          assert.match(await p.innerText(message),/各有明显领先/);
          assert.match(await p.innerText('.rr-title'),/暂不判分/);
          assert.equal(await p.locator('.rr-row.leading').count(),0);
          close(await p.locator('[data-stable-action][data-total="7"] td').nth(1).innerText(),10/3);
        }
      }finally{await p.unroute(pathReview,handler);}
    }
    await inject(x=>{
      for(const row of x.adaptive.actions)
        row.difference_se=row.difference_se.map((_,i)=>row===x.adaptive.actions[i]?0:10000);
    });
    assert.match(await p.innerText('.rr-feedback'),/暂不判分/);
    assert.equal(await p.locator('.rr-row.leading').count(),0);
    const preMore=await choose('raise_to',13,[7,13],true);
    assert.equal(preMore.q.seed,pre.q.seed);
    assert.equal(preMore.result.adaptive.samples,10000);
    assert.equal(preMore.result.adaptive.train_samples,pre.result.adaptive.train_samples);
    assert.deepEqual(preMore.result.adaptive.table,pre.result.adaptive.table);
    await interrupt(true);
    assert.equal(await p.innerText('#history .pot b'),'7');
    assert.equal(await p.innerText('#history [data-player="3"] .seat-money'),'149');
    await seek(position('flop'));
    assert.equal(await p.isVisible('[data-replay=study]'),false);
    assert.ok(await p.isHidden('#study-unavailable'));
    await widths([320,390,1360]);
    await p.fill('#rr-amount','43');
    assert.ok(await p.isDisabled('[data-move=raise_to]'));
    await p.fill('#rr-amount','55');
    assert.doesNotMatch(await p.innerText('#review'),/49|最高/);
    await shot('flop-question');
    const flop=await choose('raise_to',55,[49,55]);
    assert.equal(await p.locator('[data-jam-check]').count(),0);
    assert.equal(flop.result.range_basis,'public_actions');
    assert.equal(flop.q.history.length,6);
    assert.equal(await p.innerText('#history .pot b'),'131');
    assert.equal(await p.innerText('#history [data-player="3"] .seat-money'),'87');
    assert.equal(await p.getAttribute('#history [data-bet="3"]','data-value'),'55');
    assert.match(await p.innerText('[data-eval=raise_to][data-total="49"]'),/原行动/);
    await shot('flop-answer');
    const more=await choose('raise_to',55,[49,55],true);
    assert.equal(flop.q.seed,more.q.seed);
    assert.ok(more.q.max_samples>flop.q.max_samples);
    if(more.result.samples<=flop.result.samples)assert.fail('too few paired samples to verify budget increase');
    await widths([320,390]);
    await shot('flop-phone');
    await p.click('[data-replay=retry]');
    assert.equal(await p.innerText('#history .pot b'),'76');
    assert.equal(await p.getAttribute('#history [data-bet="3"]','data-value'),'0');
    await seek(position('turn'));
    await choose('check',null,[23]);
    assert.match(await p.innerText('[data-eval=raise_to][data-total="23"]'),/原行动/);
    await seek(position('river'));
    await widths([320,390]);
    assert.equal(await p.locator('#rr-amount').count(),0);
    const river=await choose('all_in',null,[]);
    assert.equal(river.q.board.length,5);
    assert.equal(await p.innerText('#history [data-player="3"] .seat-money'),'0');
    assert.match(await p.innerText('[data-eval=call]'),/原行动/);
    await widths([320,390]);
    await shot('river-phone');
    // Offline error, then retry without losing the exact chip total.
    await seek(position('flop'));
    await context.setOffline(true);
    await p.fill('#rr-amount','53');
    await p.click('[data-move=raise_to]');
    await p.waitForSelector('#rr-repeat');
    assert.equal(await p.locator('[data-eval]').count(),0);
    await context.setOffline(false);
    const recovered=p.waitForResponse(r=>r.url()===pathReview);
    await p.click('#rr-repeat');
    const nextQ=(await recovered).request().postDataJSON();
    assert.deepEqual(nextQ.include_to,[49,53]);
    assert.equal(nextQ.seed,flop.q.seed);
    await p.waitForSelector('.rr-answer');
    // Changing frames cannot place a delayed answer on a different decision.
    await seek(position('preflop'));
    await p.click('[data-move=fold]');
    await seek(position('turn'));
    await p.waitForLoadState('networkidle');
    assert.equal(await p.locator('[data-eval]').count(),0);
    assert.equal(await p.innerText('#history .pot b'),'152');
    const bad=structuredClone(replay);
    bad[1].events[0].amount++;
    await upload({me,replay:bad});
    await seek(position('flop'));
    assert.ok(await p.isHidden('[data-replay=choose]'));
    assert.ok(await p.isVisible('#study-unavailable'));
    // The bundled example and the same decision reached from a file.
    await p.setViewportSize({width:1360,height:816});
    // Keep screenshots reproducible while still evaluating a real server request.
    if(process.env.RR_REVIEW_PROOF)await p.addInitScript(()=>{
      const random=crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues=a=>a instanceof Uint32Array&&a.length===1?a.fill(1718231948):random(a);
    });
    await p.goto(base+'/?demo=1#multiway');
    await p.waitForSelector('#rr-amount');
    assert.equal(await p.inputValue('#seek'),'7');
    const width=async()=> (await p.locator('#history .stage').boundingBox()).width;
    const atStart=await width();
    await p.click('#rewind');
    assert.equal(await width(),atStart);
    await p.click('#forward');
    assert.equal(await width(),atStart);
    await p.fill('#rr-amount','55');
    assert.equal(await p.locator('[data-insight],#ri-map').count(),0);
    await shot('demo-question');
    const demo=await chooseExample();
    async function chooseExample(){
      const done=p.waitForResponse(r=>r.url()===pathReview);
      await p.click('[data-move=raise_to]');
      const resp=await done;
      const result=await resp.json(),q=resp.request().postDataJSON();
      assert.deepEqual(q.board,['6s','Tc','9d']);
      assert.deepEqual(q.hole,['Jd','As']);
      assert.deepEqual(q.include_to,[49,55]);
      await p.waitForSelector('.rr-answer');
      const best=Math.max(...result.actions.map(a=>a.ev));
      close(await p.innerText('#rr-loss'),best-result.actions.find(a=>a.to===55).ev);
      await p.locator('#history .flights').waitFor({state:'detached'});
      assert.equal(await p.innerText('#history .pot b'),'131');
      assert.equal(await p.innerText('#history [data-player="3"] .seat-money'),'87');
      return {q,result};
    }
    report.example=demo;
    assert.equal(await width(),atStart);
    await shot('demo-answer');
    const sends=requests.length;
    const {actions,explanation,samples}=demo.result;
    const folded=actions.findIndex(a=>a.action==='fold');
    for(const profile of demo.result.response_check.profiles){
      const a=profile.actions[folded];
      assert.equal(a.ev,0);
      assert.ok(a.replies.none<samples,'other seats can act after our fold');
    }
    assert.match(await p.innerText('.rr-context'),/决策前底池 76 · 需跟 22/);
    const mine=actions.findIndex(a=>a.to===55),original=actions.findIndex(a=>a.to===49);
    await p.click('.rr-answer > details:has(#rr-prior-se) > summary');
    close(await p.innerText('#rr-prior-se'),actions[mine].difference_se[original]);
    await p.click('.rr-answer > details:has(#rr-prior-se) > summary');
    assert.equal(explanation.range_method,'conditional');
    assert.deepEqual(explanation.ranges.map(r=>r.seat),[0,1,2]);
    await p.click('[data-insight]');
    await p.waitForSelector('#ri-map');
    assert.equal(await p.inputValue('#ri-action'),String(mine));
    assert.equal(await p.inputValue('#ri-seat'),'2');
    assert.equal(await p.locator('#ri-map .ri-cell').count(),169);
    const asPercent=t=>Number(t.replace('%',''));
    const comparePercent=(text,f)=>assert.ok(Math.abs(asPercent(text)-f*100)<0.00501,text+' != '+f*100+'%');
    const normalize=s=>[s.slice(0,2),s.slice(2)].sort().join('');
    await p.click('[data-hand-class="AJo"]');
    assert.equal(await p.locator('[data-combo]').count(),12);
    assert.equal(await p.locator('[data-combo].ri-blocked').count(),5);
    for(const seat of [2,1,0,2]){
      await p.selectOption('#ri-seat',String(seat));
      const model=new Map(explanation.ranges[seat].combos.map(([s,prob])=>[normalize(s),prob]));
      assert.equal(model.size,1081);
      let m=0;
      const rows=await p.locator('[data-combo]').evaluateAll(rows=>rows.map(r=>[r.dataset.combo,r.querySelector('small').innerText]));
      for(const [code,value] of rows){
        const prob=model.get(normalize(code));
        if(prob===undefined)assert.equal(value,'阻断');
        else {comparePercent(value,prob);m+=prob;}
      }
      comparePercent(await p.innerText('#ri-mass'),m);
      const seatRow=explanation.responses[mine].seats.find(s=>s.seat===seat);
      if(seat===1){
        assert.match(await p.innerText('#ri-responses'),/已全压/);
        assert.ok(await p.isHidden('#ri-class'));
        assert.ok(await p.isHidden('#ri-tabs'));
      }
      else for(const key of ['raise','call','check','fold','unreached'])if(seatRow[key])
        comparePercent(await p.innerText('[data-reaction="'+key+'"] b'),seatRow[key]/samples);
    }
    const mass=await p.innerText('#ri-mass');
    for(const index of [mine,original,actions.findIndex(a=>a.action==='fold'),mine]){
      await p.selectOption('#ri-action',String(index));
      assert.equal(await p.innerText('#ri-mass'),mass);
      close(await p.innerText('#ri-ev strong'),actions[index].ev);
      const live=explanation.responses[index].branches.filter(b=>b.count);
      const table=explanation.responses[index].by_class.find(row=>row.seat===2);
      if(table){
        const codes=['fold','check','call','raise','unreached'];
        const ajo=table.counts[3*13];
        for(const [j,count] of ajo.entries()){
          const entry=p.locator('#ri-class [data-n="'+codes[j]+'"] b');
          if(count)close(await entry.innerText(),count);
          else assert.equal(await entry.count(),0);
        }
      }else assert.ok(await p.isHidden('#ri-class'));
      assert.equal(await p.locator('[data-branch]').count(),live.length);
      for(const b of live){
        const [,pct,ev,contribution]=await p.locator('[data-branch="'+b.response+'"] > *').allInnerTexts();
        comparePercent(pct,b.count/samples);
        close(ev,b.mean_ev);close(contribution,b.mean_ev*b.count/samples);
      }
    }
    await shot('insight');
    await p.click('#ri-tabs [data-filter=call]');
    const tip=await p.getAttribute('[data-hand-class="AJo"]','title');
    const table=explanation.responses[mine].by_class.find(row=>row.seat===2);
    assert.equal(tip,'AJo · 跟注 '+table.counts[39][2]+' 次');
    async function checkCall(i,index){
      const response=explanation.responses[index];
      const counts=response.by_class.find(row=>row.seat===2).counts[i];
      const calls=response.seats.find(row=>row.seat===2).call;
      const decisions=counts.slice(0,4).reduce((a,b)=>a+b,0);
      const perHand=await p.innerText('[data-stat=within-hand]');
      if(decisions)comparePercent(perHand,counts[2]/decisions);
      else assert.equal(perHand,'—');
      comparePercent(await p.innerText('[data-stat=within-reply]'),counts[2]/calls);
    }
    await checkCall(39,mine);
    await p.locator('[data-hand-class="AJo"]').focus();
    await p.keyboard.press('ArrowRight');
    assert.equal(await p.getAttribute('.ri-cell[aria-pressed=true]','data-hand-class'),'KJo');
    await checkCall(40,mine);
    await p.keyboard.press('ArrowLeft');
    assert.equal(await p.innerText('#ri-mass'),mass);
    await shot('calls');
    // Reading a filtered chart requires two different denominators. Check every
    // available class, including zero observations, on both sides of the hero.
    let pairs=0,unobserved=0;
    for(const seat of [0,2]){
      await p.selectOption('#ri-seat',String(seat));
      const response=explanation.responses[mine];
      const handCounts=response.by_class.find(row=>row.seat===seat).counts;
      const totals=response.seats.find(row=>row.seat===seat);
      for(const [j,key] of ['fold','check','call','raise'].entries()){
        if(!totals[key])continue;
        await p.click('#ri-tabs [data-filter="'+key+'"]');
        const displayed=await p.locator('#ri-map button').evaluateAll(cells=>cells.map(b=>{
          if(b.disabled)return null;
          b.click();
          const stat=k=>document.querySelector('[data-stat="'+k+'"]').textContent;
          return [stat('within-hand'),stat('within-reply')];
        }));
        assert.equal(displayed.length,169);
        for(const [i,value] of displayed.entries()){
          const row=handCounts[i];
          const arrived=row[0]+row[1]+row[2]+row[3];
          if(!value){assert.equal(arrived+row[4],0);continue;}
          if(arrived)comparePercent(value[0],row[j]/arrived);
          else {assert.equal(value[0],'—');unobserved++;}
          comparePercent(value[1],row[j]/totals[key]);
          pairs++;
        }
      }
    }
    assert.ok(pairs>0);
    console.log('Checked conditional percentages for '+pairs+' class and action pairs, including '+unobserved+' without decisions.');
    await p.click('[data-hand-class="AJo"]');
    await p.click('#ri-tabs [data-filter=range]');
    for(const width of [1080,941,390,320]){
      await p.setViewportSize({width,height:844});
      const dims=await p.locator('#review-insight').evaluate(e=>[e.scrollWidth,e.clientWidth]);
      assert.ok(dims[0]<=dims[1]+1,width+' insight '+dims);
      if(width<=390){
        if(width===390)await shot('insight-mobile');
        await p.click('[data-filter=call]');
        await checkCall(39,mine);
        if(width===390)await shot('calls-mobile');
        await p.locator('#review-insight').evaluate(e=>{e.scrollTop=e.scrollHeight;});
        for(const selector of ['#ri-action','#ri-seat','[data-ri-close]']){
          const rect=await p.locator(selector).boundingBox();
          assert.ok(rect.y>=0&&rect.y+rect.height<210,selector+' sticky at '+width);
        }
        await p.selectOption('#ri-action',String(original));
        await checkCall(39,original);
        if(width===390)await shot('reply-mobile');
        await p.selectOption('#ri-action',String(mine));
        await p.locator('#review-insight').evaluate(e=>{e.scrollTop=0;});
        await p.click('[data-filter=range]');
      }
    }
    await p.keyboard.press('Escape');
    assert.ok(await p.isHidden('#review-insight'));
    assert.ok(await p.isVisible('#rr-loss'));
    assert.equal(requests.length,sends);
    await p.setViewportSize({width:1360,height:816});
    const oldLoss=await p.innerText('#rr-loss');
    await context.setOffline(true);
    await p.click('[data-more]');
    await p.waitForFunction(()=>document.querySelector('[data-more]')?.textContent.includes('重试'));
    assert.equal(await p.innerText('#rr-loss'),oldLoss);
    await context.setOffline(false);
    const extra=structuredClone(replay);
    extra[0].seats[0].cards=['Ah','Ks'];
    extra[0].seats[0].rank=[1,14];
    await upload({me,replay:extra});
    assert.equal(await p.locator('#history [data-player="0"] .rank,#history [data-player="0"] .face').count(),0);
    assert.deepEqual(errors,[]);
    if(process.env.RR_REVIEW_PROOF){
      const out=process.env.RR_REVIEW_PROOF;
      await mkdir(out,{recursive:true});
      await writeFile(path.join(out,'review.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
      await writeFile(path.join(out,'multiway.json'),JSON.stringify({me,replay},null,2)+'\n',{flag:'wx'});
    }
    console.log('MULTIWAY OK · 4 seats, ante, rake, side pot, exact 49 vs 55, EV and uncertainty, retry, disconnect and privacy');
  }finally{await browser?.close();server.kill();}
})().catch(err=>{console.error(err);process.exitCode=1;});
