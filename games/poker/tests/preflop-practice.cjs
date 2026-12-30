// Browser exercise against the actual solver. No fixture answers or generated EVs.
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
    const p=await browser.newPage({viewport:{width:1360,height:900},reducedMotion:'no-preference'});
    p.setDefaultTimeout(24000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:practice\/preflop|(?:preflop|decision-review|table|chips|styles|session)\.(?:css|js))(\?.*)?$/,route=>{
        const f=new URL(route.request().url()).pathname.split('/').pop();
        return route.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],requests=[];
    p.on('pageerror',e=>{errors.push(e.message);console.error(e);});
    p.on('request',r=>{if(r.url().includes('/api/study'))requests.push(r.postDataJSON());});
    const wait=s=>p.locator(s).first().waitFor();
    const click=s=>p.locator(s).click();
    const shot=async name=>{
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'preflop-'+name+'.png'),animations:'disabled',fullPage:true});
    };
    const read=s=>p.locator(s).innerText();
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
    // Independently derive the ranking from every real paired estimate.
    const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
    const percent=v=>v>0&&v<.0001?'<0.01%':v<1&&v>.9999?'>99.99%':Number((v*100).toFixed(2))+'%';
    const number=s=>Number(s.replaceAll(',',''));
    // Use chip totals to derive the expected visual order independently.
    // The API retains a custom amount at the end of its own action array.
    const ordered=rows=>{
      const amount=a=>a.action==='fold'?-1:a.action==='all_in'?Infinity:a.to;
      return rows.map((_,i)=>i).sort((a,b)=>amount(rows[a])-amount(rows[b]));
    };
    const checkOrder=async(attr,rows)=>{
      const ids=await p.locator('['+attr+']').evaluateAll((items,key)=>items.map(e=>+e.getAttribute(key)),attr);
      assert.deepEqual(ids,ordered(rows),attr+' should be ordered by amount with all-in last');
    };
    const rowAt=i=>p.locator('[data-result][data-index="'+i+'"]');
    const labelAt=i=>rowAt(i).locator('span:first-child').evaluate(e=>e.firstChild.textContent);
    const average=runs=>runs[0].actions.map((a,j)=>{
      const group=runs.slice(0,3).map(r=>r.actions[j]);
      return {...a,ev:mean(group.map(x=>x.ev)),frequency:mean(group.map(x=>x.frequency))};
    });
    const checkScore=async(rows,pick,bb)=>{
      const selected=rows.find(a=>a.action===pick.action&&a.to===pick.to);
      const loss=(Math.max(...rows.map(a=>a.ev))-selected.ev)/bb;
      const role=await read('.pf-role');
      const graded=!role.includes('未计分');
      assert.equal(await read('#pf-stats span:nth-child(1) b'),'1');
      assert.equal(await read('#pf-stats span:nth-child(2) b'),graded?Number(loss.toFixed(3))+' BB':'—');
      assert.equal(await read('#pf-stats span:nth-child(3) b'),graded?'0':'1');
      assert.equal(await read('#pf-stats span:nth-child(4) b'),role.includes('难以区分')?'1':'0');
    };
    const checkTable=async rows=>{
      const data=await p.locator('[data-result]').evaluateAll(items=>items.map(row=>({
        index:+row.dataset.index,action:row.dataset.result,to:+row.dataset.to,chosen:row.classList.contains('pf-mine'),
        cells:Array.from(row.children,el=>el.innerText)
      })));
      const high=Math.max(...rows.map(x=>x.ev));
      assert.deepEqual(data.map(row=>row.index),ordered(rows));
      for(const {index:i,action,to,chosen,cells} of data){
        const r=rows[i];
        assert.deepEqual([action,to],[r.action,r.to]);
        if(action==='raise_to')assert.ok(cells[0].startsWith('加注到 '+to.toLocaleString('en-US')));
        assert.equal(cells[1],percent(r.frequency));
        assert.equal(number(cells[2]),+r.ev.toFixed(3));
        assert.equal(number(cells[3]),+(high-r.ev).toFixed(3));
        if(chosen&&+await p.getAttribute('.pf-leader','data-leading')===i){
          assert.equal(await p.locator('.pf-pick').count(),0);
          assert.ok(cells[0].includes('你选的'));
          assert.equal(number(await read('.pf-leader b')),number(cells[2]));
        }else if(chosen){
          const [name,ev,gap]=await p.locator('.pf-pick b').allInnerTexts();
          assert.ok(cells[0].includes(name)&&cells[0].includes('你选的'));
          assert.deepEqual([ev,gap],cells.slice(2));
        }
      }
    };
    const verifyHeading=async(runs,position)=>{
      const winners=runs.map(({actions})=>actions.reduce((i,r,j)=>r.ev>actions[i].ev?j:i,0));
      const changed=winners.some(k=>k!==winners[0]);
      const conflict=(await read('.pf-role')).includes('未计分');
      const heading=await read('#pf-prompt h2');
      assert.equal(await p.locator('[data-result].pf-mine').count(),1);
      assert.doesNotMatch(await read('#pf-prompt'),/四次比较都支持|接近最高项|首次最高估值 · /);
      const rows=average(runs);
      assert.equal(await p.getAttribute('[data-estimate=mean]','aria-pressed'),'true');
      await checkTable(rows);
      const hero=position.seats[position.actor],fold=rows.findIndex(a=>a.action==='fold');
      let unique=!changed;
      for(const [j,row] of rows.entries()){
        const cost=({raise_to:row.to-hero.bet,check:0,call:position.legal.call_add})[row.action];
        const candidates=rows.map((_,k)=>k).filter(k=>k!==j&&runs.every(({actions})=>{
          const candidate=actions[k],target=actions[j];
          if(candidate.ev-target.ev<=3*candidate.difference_se[j]||candidate.difference_loo[j][0]<=0)return false;
          if(cost<hero.stack&&target.ev < -cost-1e-8){
            const low=fold<0?candidate.ev-candidate.se:candidate.difference_loo[fold][0];
            return candidate.ev+cost>3*candidate.se&&low > -cost;
          }
          return true;
        })).sort((a,b)=>rows[b].ev-rows[a].ev);
        const best=candidates[0],item=rowAt(j);
        if(j!==winners[0]&&!candidates.includes(winners[0]))unique=false;
        assert.equal(await item.getAttribute('data-beaten-by'),best==null?null:String(best));
        if((await item.getAttribute('class')).includes('pf-mine')){
          if(best==null)assert.doesNotMatch(await read('.pf-role'),/建议复练/);
          else{
            const winner=await labelAt(best);
            assert.ok((await read('.pf-why')).includes(winner+' 四次都明显优于'));
          }
        }
      }
      assert.equal(await p.locator('[data-result].pf-best').count(),unique&&!conflict?1:0);
      const best=rows.reduce((k,a,i)=>a.ev>rows[k].ev?i:k,0);
      const own=Number(await p.getAttribute('[data-result].pf-mine','data-index'));
      assert.equal(await p.getAttribute('.pf-leader','data-leading'),String(best));
      const top=await labelAt(best);
      if(!conflict&&unique)assert.ok(heading.endsWith(top));
      else{
        assert.ok((await read('.pf-leader')).includes(top));
        if(conflict)assert.match(heading,/还不能确定哪项更好/);
      }
      assert.equal(number(await read('.pf-leader b')),+rows[best].ev.toFixed(3));
      if(changed)assert.match(await read('.pf-caution'),/复核时最高项有变化/);
      else if(conflict)assert.match(await read('.pf-caution'),/本题估值需谨慎/);
      else if(!unique)assert.match(await read('.pf-caution'),/多项行动难分高低/);
      else assert.match(heading,/四次均明显领先/);
      const ref=Number(await p.getAttribute('.pf-pairs','data-reference'));
      assert.notEqual(own,ref);
      await click('.pf-pairs summary');
      for(const [j,run] of runs.entries()){
        const cells=await p.locator('[data-pair="'+j+'"]>*').allInnerTexts();
        const diff=run.actions[ref].ev-run.actions[own].ev;
        assert.equal(number(cells[1]),+diff.toFixed(3));
        assert.equal(number(cells[2]),+run.actions[ref].difference_se[own].toFixed(3));
      }
      await click('.pf-pairs summary');
    };
    await p.goto(url+'/practice/preflop');
    await wait('#pf-deal');
    assert.equal(requests.length,1);
    assert.equal(requests[0].answer,undefined);
    assert.equal(await p.locator('[data-result]').count(),0);
    await click('#pf-config');
    await fill('cards','asAS');
    await click('#pf-form button[type=submit]');
    assert.match(await read('#pf-err'),/不同/);
    await click('#pf-random');
    await click('[data-card=As]');await click('[data-card=Ah]');
    await submit();
    assert.equal(await p.locator('.mine .face').count(),2);
    assert.equal(await p.locator('.seat .stack .chip-pile').count()>0,true);
    await shot('question');
    const exact=await answer('[data-action=fold]','hu_jam');
    assert.equal(exact.class,'AA');
    const aa=exact.shove.find(r=>r.class==='AA');
    assert.equal(+(await read('[data-result=all_in] b')), +aa.ev.toFixed(3));
    assert.match(await read('#pf-prompt'),/建议复练/);
    assert.match(await read('#pf-misses'),/1/);
    await shot('feedback');
    await click('#review-session');
    assert.equal(+await read('#decisions [data-your-ev]'),0);
    assert.ok(Math.abs(+await read('#decisions [data-peak-ev]')-aa.ev)<.000051);
    await shot('review');
    await click('#decisions [data-dv-progress]');
    assert.match(await read('#decisions .dv-progress'),/全压或弃牌/);
    await click('#decisions [data-dv-set]');
    assert.equal(await p.locator('#decisions [data-dv-line]').count(),0);
    await click('#decisions [data-move="1"]');
    assert.ok(Math.abs(+await read('#decisions [data-repeat-ev]')-aa.ev)<.000051);
    await click('#decisions [data-dv-next]');
    await click('#decisions [data-back]');
    await click('#decisions [data-repeat]');
    assert.equal(await p.locator('#decisions .dv-board').count(),0);
    assert.deepEqual((await p.locator('#decisions .dv-hole .dv-face').allTextContents()).sort(),['A♠','A♥'].sort());
    await click('#decisions [data-move="1"]');
    assert.ok(Math.abs(+await read('#decisions [data-repeat-ev]')-aa.ev)<.000051);
    await p.keyboard.press('Escape');
    await click('#pf-range');
    assert.equal(await p.locator('#pf-grid button').count(),169);
    assert.equal(await p.locator('#pf-combos button').count(),6);
    await click('[data-side=call]');await click('[data-class=AKo]');
    assert.equal(await p.locator('#pf-combos button').count(),12);
    await click('[data-combo=AsKh]');
    await shot('range');
    await click('#pf-focus');await wait('[data-action=call]');
    assert.equal(requests.at(-1).hero,'AsKh');
    assert.equal(requests.at(-1).history[0].action,'all_in');
    assert.match(await read('.pf-role'),/范围复练 · 不计分/);
    const beforeStudy=await read('#pf-stats');
    const second=await answer('[data-action=call]','hu_jam');
    assert.equal(await read('#pf-stats'),beforeStudy);
    assert.equal(+(await read('[data-result=call] b')),+second.call.find(r=>r.class==='AKo').ev.toFixed(3));
    await p.reload();await wait('#pf-deal');await click('#pf-misses');
    await p.waitForFunction(()=>document.querySelector('.pf-role')?.textContent.includes('错题复练'));
    await answer('[data-action=all_in]','hu_jam');
    assert.match(await read('#pf-misses'),/0/);
    assert.match(await read('#pf-stats'),/首答\s*1/);
    await click('#pf-next');await wait('#pf-deal');
    const beforeFormat=requests.length;
    await click('[data-format="1"]');
    await fill('share',101);assert.ok(await p.isDisabled('#pf-send'));
    await click('[data-split="25"]');assert.equal(await p.inputValue('#pf-slider'),'25');
    assert.match(await read('#pf-rest'),/75%/);
    assert.equal(requests.length,beforeFormat);
    assert.equal(await p.locator('[data-mixed]').count(),0);
    await shot('frequency-question');
    const mix=await answer('#pf-send','hu_jam');
    const expected=mix.shove.find(x=>x.class===mix.class);
    const numeric=async s=>Number((await read(s)).replace(/,/g,''));
    assert.equal(await numeric('#pf-mix-ev'),+(expected.ev*.25).toFixed(5));
    assert.equal(await numeric('#pf-mix-loss'),+((Math.max(0,expected.ev)-expected.ev*.25)/2).toFixed(5));
    assert.equal(await numeric('[data-mixed=play] b'),+expected.ev.toFixed(5));
    assert.match(await read('#pf-stats'),/频率首答\s*1/);
    await shot('frequency-result');
    await click('#pf-retry');await click('[data-split="75"]');
    await answer('#pf-send','hu_jam');
    assert.match(await read('#pf-stats'),/频率首答\s*1/);
    await click('#pf-near');await wait('#pf-send');
    const close=mix.shove.filter(x=>x.class!==mix.class).sort((a,b)=>Math.abs(a.ev)-Math.abs(b.ev)).slice(0,12);
    assert.ok(close.some(x=>(requests.at(-1).hero[0]+requests.at(-1).hero[2])===x.class.slice(0,2)));
    await p.setViewportSize({width:320,height:760});
    await fill('share','33.33');
    await answer('#pf-send','hu_jam');
    await shot('frequency-phone');
    await p.setViewportSize({width:1360,height:900});
    await click('#pf-retry');await click('[data-format="0"]');
    assert.match(await read('#pf-stats'),/首答\s*1/);
    await click('#pf-config');await set('spot','defend');
    await click('#pf-custom');
    await p.locator('#pf-stacks input').first().fill('200');
    await p.locator('#pf-stacks input').last().fill('20');
    await fill('cards','AsAh');await submit();
    await answer('[data-action=call]','hu_jam');
    assert.match(await read('#pf-line'),/退回 SB 180/);
    assert.equal(await p.locator('.ev-paths').count(),0);
    assert.match(await read('.pot'),/40$/);
    assert.equal(await read('[data-player="0"] .seat-money'),'180');
    await click('[data-game=cash]');await wait('#pf-to');
    assert.ok(Number.isSafeInteger(requests.at(-1).deal_seed));
    assert.ok(!('hero' in requests.at(-1)));
    assert.match(await read('.pf-role'),/按前序行动发牌/);
    await click('#pf-config');
    await set('n',9);await set('spot','flat');await set('hero',6);await set('rival',4);
    await fill('sb',3);await fill('bb',7);await fill('ante',2);await fill('buy',250);
    await click('#pf-custom');
    await p.locator('#pf-stacks input').nth(6).fill('210');
    await fill('cards','AsQh');
    await fill('open',8);
    await click('#pf-form button[type=submit]');
    await p.waitForFunction(()=>/^(?!正在).+/.test(document.querySelector('#pf-err').textContent));
    assert.ok(await p.locator('#pf-editor').isVisible());
    await fill('open',18);await shot('config');await submit();
    assert.equal(await p.locator('.seat').count(),9);
    assert.equal(await p.locator('.seat.folded').count(),4);
    assert.match(await read('.pot'),/64/);
    assert.match(await read('.mine .seat-money'),/208/);
    assert.equal(await p.locator('.wager[data-value="18"]').count(),2);
    await shot('nine');
    await fill('to',25);
    assert.ok(await p.isDisabled('#pf-bet'));
    await fill('to',61);
    await click('#pf-unit');
    assert.match(await read('[data-action=call]'),/2.57 BB/);
    assert.equal(await p.inputValue('#pf-to'),'61');
    assert.match(await read('#pf-equiv'),/8.71 BB/);
    await click('#pf-unit');
    await p.evaluate(()=>{
      window.chipsFlying=false;
      new MutationObserver(()=>{ if(document.querySelector('.flights>*'))window.chipsFlying=true; }).observe(document.querySelector('.stage'),{childList:true,subtree:true});
    });
    const fits=[];
    p.on('response',r=>{
      if(r.url().endsWith('/api/study/preflop_drill')&&r.request().postDataJSON().training_seed!=null)
        fits.push(r);
    });
    const cash=await answer('#pf-bet','preflop_drill');
    assert.equal(cash.answer.to,61);
    assert.ok(cash.jam_check);
    assert.ok(await p.evaluate(()=>window.chipsFlying));
    assert.equal(await p.locator('[data-result]').count(),cash.evaluation.actions.length);
    assert.ok(cash.adaptive&&requests.at(-1).adaptive);
    assert.equal(requests.findLast(r=>r.answer).include_to,61);
    assert.match(await read('.pf-pick'),/你选了.*61.*EV.*距最高/s);
    assert.equal(await p.locator('[data-base]').count(),cash.evaluation.actions.length);
    const rollouts=cash.evaluation.actions;
    const baseRows=await p.locator('[data-base]').evaluateAll(rows=>rows.map(e=>[e.dataset.base,e.children[0].textContent,e.children[2].textContent]));
    for(const [j,i] of ordered(rollouts).entries()){
      const {action,to,ev}=rollouts[i];
      assert.equal(baseRows[j][0],action);
      if(action==='raise_to')assert.equal(baseRows[j][1],'加注到 '+to);
      assert.equal(number(baseRows[j][2]),+ev.toFixed(3));
    }
    await checkTable(cash.adaptive.actions);
    await checkScore(cash.adaptive.actions,cash.answer,7);
    assert.match(await read('.mine .seat-money'),/147/);
    assert.equal(await p.locator('.wager[data-value="61"]').count(),1);
    await p.waitForTimeout(400);
    const noCover=()=>p.evaluate(()=>{
      const bet=document.querySelector('.mine + .wager b').getBoundingClientRect();
      return Array.from(document.querySelectorAll('.mine .face')).every(e=>e.getBoundingClientRect().left>bet.right);
    });
    assert.ok(await noCover(),'wager hidden behind hole cards');
    await shot('cash');
    await p.setViewportSize({width:390,height:844});
    assert.ok(await noCover(),'wager hidden on phone');
    await p.setViewportSize({width:1360,height:900});
    if(await p.locator('#pf-verify').count())await click('#pf-verify');
    await wait('#pf-compare,#pf-review [role=alert]');
    assert.equal(await p.locator('#pf-compare').count(),1,await read('#pf-review'));
    assert.equal(fits.length,3);
    const runs=[cash.adaptive,...await Promise.all(fits.map(async response=>(await response.json()).adaptive))];
    assert.equal(runs[1].training_seed,runs[0].training_seed);
    runs.push(runs.splice(1,1)[0]);
    await verifyHeading(runs,cash.position);
    await checkScore(average(runs),cash.answer,7);
    const score=await read('#pf-stats');
    const afterVerify=requests.length;
    const paths=p.locator('#pf-prompt .ev-paths');
    assert.equal(await paths.evaluate(d=>d.open),false);
    await paths.locator(':scope > summary').click();
    const selectEV=paths.locator('select'),evActions=cash.adaptive.actions;
    // The EV widget is the one control whose option values are display
    // indices. Route flows and errors must still refer to the wire indices.
    const wire=ordered(evActions);
    const display=i=>wire.indexOf(i);
    const selectedIndex=async()=>wire[+await selectEV.inputValue()];
    const selectAction=i=>selectEV.selectOption(String(display(i)));
    const index=evActions.findIndex(a=>a.to===61);
    assert.equal(await selectedIndex(),index);
    assert.notEqual(display(index),index,'fixture must exercise reordered actions');
    const titles=await Promise.all(wire.map(labelAt));
    assert.deepEqual(await selectEV.locator('option').allTextContents(),titles.map((v,k)=>v+(wire[k]===index?' · 你选的':'')));
    assert.match(await paths.locator('.ev-head').innerText(),/贡献 · 筹码/);
    assert.equal(await paths.locator('.ev-tabs button').count(),2);
    assert.equal(await selectEV.locator('option').count(),evActions.length);
    await p.setViewportSize({width:390,height:844});
    await shot('ev-mobile');
    const totalEV=async()=>Number((await paths.locator('.ev-total b').innerText()).replaceAll(',',''));
    assert.equal(await totalEV(),+average(runs)[index].ev.toFixed(3));
    for(const branch of evActions[index].breakdown.outcomes){
      const parts=runs.slice(0,3).map(a=>a.actions[index].breakdown.outcomes.find(b=>b.kind===branch.kind));
      const [,share,amount]=await paths.locator('[data-ev-branch="'+branch.kind+'"] > *').allInnerTexts();
      assert.equal(share,percent(parts.reduce((n,x)=>n+x.count,0)/(3*cash.adaptive.samples)));
      assert.ok(Math.abs(Number(amount.replaceAll(',',''))-mean(parts.map(x=>x.contribution)))<.001001);
    }
    await click('[data-estimate=first]');
    await checkTable(cash.adaptive.actions);
    assert.equal(await read('#pf-stats'),score);
    for(const [index,a] of evActions.entries()){
      await selectAction(index);
      const total=(await paths.locator('.ev-total b').innerText()).replaceAll(',','');
      assert.match(total,/^-?\d+\.\d{3}$/);
      const value=Number(total);
      const row='[data-result="'+a.action+'"][data-to="'+a.to+'"] b';
      assert.equal(value,+(await read(row)).replaceAll(',',''));
      assert.equal(value,Number(a.ev.toFixed(3)));
      assert.equal((await paths.locator('.ev-bb').innerText()).replaceAll(',',''),'折合 '+(Number((a.ev/7).toFixed(3))||0).toFixed(3)+' BB');
      const missing=a.breakdown.untrained;
      assert.equal(await paths.locator('[data-ev-untrained]').count(),missing?1:0);
      if(missing)assert.ok((await paths.innerText()).includes(percent(missing/a.breakdown.decisions)+' 的后续决策未在训练中出现，按起手牌表估算。'));
      let sum=0;
      for(const o of a.breakdown.outcomes){
        const [,share,amount]=await paths.locator('[data-ev-branch="'+o.kind+'"] > *').allInnerTexts();
        assert.equal(share,percent(o.count/cash.adaptive.samples));
        const chips=Number(amount.replaceAll(',',''));
        assert.ok(Math.abs(chips-o.contribution)<.001001);
        sum+=chips;
      }
      assert.ok(Math.abs(sum-value)<1e-7);
    }
    assert.equal(await selectedIndex(),evActions.length-1);
    await click('[data-estimate=redraw]');
    await checkTable(runs[3].actions);
    await click('#pf-range');
    assert.equal(await p.getAttribute('[data-source=redraw]','aria-pressed'),'true');
    for(const [j,a] of runs[3].actions.entries())assert.equal(number(await read('[data-mix="'+j+'"] span:last-child')),+a.ev.toFixed(3));
    await p.keyboard.press('Escape');
    assert.equal(await read('#pf-stats'),score);
    assert.match(await read('.pf-caption'),/沿用首次训练/);
    assert.equal(await selectedIndex(),evActions.length-1);
    assert.equal(await totalEV(),+runs[3].actions.at(-1).ev.toFixed(3));
    await click('[data-estimate=mean]');
    assert.equal(await totalEV(),+average(runs).at(-1).ev.toFixed(3));
    // A comparison must describe *paired* paths, not two marginal
    // percentages. Rebuild each chip sum from the three raw runs.
    await paths.locator('[data-view=compare]').click();
    const verifySwitch=async(group,alt)=>{
      const expected=new Map(),n=group.reduce((s,r)=>s+r.samples,0);
      for(const model of group){
        const flows=model.actions[index].switch_to[alt];
        for(const [from,to,count,old,next] of flows){
          const key=from+'-'+to,entry=expected.get(key)||[0,0];
          expected.set(key,[entry[0]+count,entry[1]+next-old]);
        }
      }
      if(expected.size>4){
        assert.equal(await paths.locator('[data-route]:visible').count(),3);
        await paths.locator('.ev-more > summary').click();
      }
      const rows=await paths.locator('[data-route]').evaluateAll(ls=>ls.map(x=>[
        x.dataset.route,x.querySelector('em').innerText,x.querySelector('strong').innerText]));
      assert.equal(rows.length,expected.size);
      for(const [key,share,net] of rows){
        const [count,gain]=expected.get(key);
        assert.equal(share,percent(count/n));
        assert.ok(Math.abs(number(net)-gain/n)<.000501);
        expected.delete(key);
      }
      assert.equal(expected.size,0);
      if(rows.length>4)await paths.locator('.ev-more > summary').click();
      const total=mean(group.map(r=>r.actions[alt].ev-r.actions[index].ev));
      assert.ok(Math.abs(number((await read('.ev-change strong')).replace(' BB',''))-total/7)<.000501);
      assert.ok((await paths.locator('[data-origin]').innerText()).includes('61'));
    };
    const choices=(await selectEV.locator('option').evaluateAll(xs=>xs.map(x=>+x.value)));
    assert.deepEqual(choices.map(i=>wire[i]),wire.filter(i=>i!==index));
    assert.deepEqual(await selectEV.locator('option').allTextContents(),choices.map(i=>titles[i]));
    for(const alt of choices.map(i=>wire[i])){
      await selectAction(alt);
      await verifySwitch(runs.slice(0,3),alt);
    }
    const alt=choices.map(i=>wire[i]).find(i=>evActions[i].action==='raise_to');
    await selectAction(alt);
    await paths.locator('[data-route] summary').first().click();
    await shot('routes-phone');
    for(const [view,group] of [['redraw',[runs[3]]],['first',[runs[0]]],['mean',runs.slice(0,3)]]){
      await click('[data-estimate='+view+']');
      assert.equal(await selectedIndex(),alt);
      await verifySwitch(group,alt);
    }
    await p.setViewportSize({width:320,height:780});
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
    await p.setViewportSize({width:1360,height:900});
    await shot('routes');
    assert.equal(await read('#pf-stats'),score);
    assert.equal(requests.length,afterVerify);
    await paths.locator('[data-view=single]').click();
    assert.equal(await selectedIndex(),evActions.length-1);
    assert.equal(await totalEV(),+average(runs).at(-1).ev.toFixed(3));
    assert.equal(requests.length,afterVerify);
    await paths.locator(':scope > summary').click();
    await p.setViewportSize({width:1360,height:900});
    assert.equal(new Set(runs.slice(0,3).map(a=>a.training_seed)).size,3);
    assert.equal(new Set(runs.slice(0,3).map(a=>a.seed)).size,1);
    assert.equal(runs[0].training_seed,runs[3].training_seed);
    assert.notEqual(runs[0].seed,runs[3].seed);
    assert.deepEqual(runs[0].table,runs[3].table);
    assert.match(await read('#pf-stats'),/首答\s*1/);
    await click('#pf-review summary');
    await checkOrder('data-verified',evActions);
    for(let i=0;i<cash.choices.length;i++){
      const row='[data-verified="'+i+'"]';
      assert.equal(+(await read(row+' b')).replace(/,/g,''),+mean(runs.slice(0,3).map(a=>a.actions[i].ev)).toFixed(3));
      assert.equal(+(await read(row+' span:last-child')).replace(/,/g,''),+runs[3].actions[i].ev.toFixed(3));
      const f=runs.slice(0,3).map(a=>a.actions[i].frequency);
      const lo=percent(Math.min(...f)),hi=percent(Math.max(...f));
      assert.equal(await read(row+' span:nth-child(2)'),lo===hi?lo:lo+' – '+hi);
    }
    await click('#pf-review summary');
    await shot('cross-check');
    await click('#pf-compare');
    assert.equal(await p.locator('#pf-grid button').count(),169);
    assert.equal(await p.getAttribute('[data-source=average]','aria-pressed'),'true');
    for(const [j,a] of average(runs).entries())assert.equal(number(await read('[data-mix="'+j+'"] span:last-child')),+a.ev.toFixed(3));
    await click('[data-class=KQs]');
    const learned=runs.slice(0,3).map(a=>a.table.find(row=>row.class==='KQs'));
    for(let i=0;i<cash.choices.length;i++)
      assert.equal(await read('[data-mix="'+i+'"] b'),percent(mean(learned.map(a=>a.frequencies[i]))));
    await shot('average');
    await p.setViewportSize({width:390,height:844});
    await shot('average-mobile');
    await p.keyboard.press('Escape');
    await shot('verified-mobile');
    await p.setViewportSize({width:1360,height:900});
    await click('#pf-range');
    assert.equal(await p.getAttribute('[data-source=average]','aria-pressed'),'true');
    await click('[data-source=adaptive]');
    assert.equal(await p.getAttribute('[data-source=adaptive]','aria-pressed'),'true');
    assert.equal(await p.locator('[data-filter]').count(),cash.choices.length);
    await checkOrder('data-filter',evActions);
    await checkOrder('data-mix',evActions);
    for(const [i,r] of cash.adaptive.actions.entries()){
      assert.equal(+(await read('[data-mix="'+i+'"] span:last-child')).replace(/,/g,''),+r.ev.toFixed(3));
    }
    await click('[data-source=book]');
    assert.equal(await p.locator('[data-filter]').count(),cash.book.actions.length);
    await click('[data-source=adaptive]');
    await click('[data-class=KQs]');
    assert.equal(await p.locator('#pf-combos button').count(),4);
    await click('[data-filter="0"]');await click('[data-filter="0"]');
    const wanted=cash.adaptive.table.find(x=>x.class==='KQs');
    for(const [i,r] of wanted.frequencies.entries())assert.equal(await read('[data-mix="'+i+'"] b'),percent(r));
    await click('[data-combo=KsQs]');
    const inspection=p.waitForResponse(r=>r.url().endsWith('/api/study/preflop_drill'));
    await click('#pf-inspect');
    const inspected=await (await inspection).json();
    assert.ok(inspected.inspected&&!inspected.answer);
    assert.equal(requests.at(-1).hero,'KsQs');
    assert.equal(requests.at(-1).answer,undefined);
    assert.equal(requests.at(-1).include_to,61);
    assert.deepEqual(inspected.adaptive.table,cash.adaptive.table);
    await p.locator('#pf-inspect').waitFor({state:'detached'});
    for(const [i,r] of inspected.adaptive.actions.entries()){
      assert.equal(+(await read('[data-mix="'+i+'"] span:last-child')).replace(/,/g,''),+r.ev.toFixed(3));
    }
    await shot('book');
    await p.setViewportSize({width:390,height:844});
    await shot('mobile-grid');
    await click('[data-combo=KsQs]');await click('#pf-focus');await wait('#pf-to');
    assert.equal(requests.at(-1).hero,'KsQs');
    assert.equal(requests.at(-1).include_to,61);
    assert.equal(await p.locator('[data-action=raise_to][data-to="61"]').count(),1);
    await checkOrder('data-pf-act',cash.choices);
    await shot('mobile');
    const stats=await read('#pf-stats');
    const again=await answer('[data-action=fold]','preflop_drill');
    assert.deepEqual(again.adaptive.actions,inspected.adaptive.actions);
    assert.match(await read('.pf-role'),/范围复练 · 未计分/);
    assert.equal(await read('#pf-stats'),stats);
    await click('#pf-verify');
    await click('#pf-stop');
    await wait('#pf-verify');
    await click('#pf-retry');
    assert.equal(await p.locator('[data-action=raise_to][data-to="61"]').count(),1);
    await click('#pf-config');await set('n',3);await set('spot','face');await set('hero',1);assert.equal(await p.inputValue('#pf-rival'),'0');
    await click('#pf-custom');await fill('sb',2);await fill('bb',11);await fill('ante',0);
    await fill('open',34);await fill('buy',220);await fill('cards','5d2c');
    await submit();await answer('[data-action=fold]','preflop_drill');
    await shot('mobile-feedback');
    await click('#pf-unit');assert.match(await read('.mine .seat-money'),/BB/);
    await click('#pf-config');await set('n',2);await set('spot','limp');await submit();
    await answer('[data-action=check]','preflop_drill');
    await click('#pf-config');await set('spot','three');await fill('open',27);await fill('three',74);
    await click('#pf-random');
    assert.ok((await p.locator('#pf-custom').boundingBox()).width<=22);
    await p.locator('#pf-method').evaluate(e=>e.scrollIntoView({block:'center'}));
    await shot('conditional-settings');
    const drawn=p.waitForResponse(r=>r.url().endsWith('/preflop_drill')&&r.request().postDataJSON().deal_seed!=null);
    await submit();
    const question=await (await drawn).json(),request=requests.at(-1);
    assert.deepEqual(request.history,[{action:'raise_to',to:27},{action:'raise_to',to:74}]);
    assert.ok(!('hero' in request));
    assert.equal(await p.locator('.mine').getAttribute('data-player'),'0');
    assert.match(await read('.pf-role'),/按前序行动发牌/);
    assert.deepEqual(Object.keys(question).sort(),['actors','choices','hero','position']);
    await shot('conditional');
    const replayed=await answer('[data-action=fold]','preflop_drill');
    assert.equal(replayed.hero,question.hero);
    assert.deepEqual(replayed.position,question.position);
    await wait('#pf-retry');await click('#pf-retry');await wait('#pf-config');
    await click('#pf-config');await set('method','uniform');
    assert.equal(await p.inputValue('#pf-cards'),'');
    await submit();
    assert.ok(!('deal_seed' in requests.at(-1)));
    assert.equal(requests.at(-1).hero.length,4);
    assert.match(await read('.pf-role'),/等概率发牌/);
    await click('#pf-config');await set('spot','shove');await submit();
    assert.equal(await p.locator('#pf-to').count(),0);
    await click('#pf-unit');
    await click('#pf-clear');await click('#pf-forget');
    await click('#pf-config');await fill('cards','AsAh');await submit();
    await answer('[data-action=fold]','preflop_drill');
    await wait('#pf-compare,#pf-review [role=alert]');
    assert.match(await read('#pf-prompt'),/四次都明显优于弃牌/);
    assert.match(await read('#pf-prompt h2'),/四次均明显领先 · 跟注/);
    assert.equal(await p.locator('[data-result="call"].pf-best').count(),1);
    assert.match(await read('#pf-stats'),/首答\s*1/);
    assert.match(await read('#pf-stats'),/未计分\s*0/);
    assert.match(await read('#pf-misses'),/1/);
    await shot('confirmed-mistake');
    const mistake=await read('#pf-stats');
    await click('#pf-misses');await wait('[data-action=call]');
    await answer('[data-action=call]','preflop_drill');
    assert.equal(await read('#pf-stats'),mistake);
    assert.match(await read('#pf-stats'),/首答\s*1/);
    assert.match(await read('#pf-misses'),/0/);
    await click('#pf-config');await set('n',3);
    await set('hero',1);await click('#pf-custom');
    await p.locator('#pf-stacks input').nth(1).fill('21');
    await submit();await answer('[data-action=call]','preflop_drill');
    assert.doesNotMatch(await read('#pf-line'),/退回/);
    assert.match(await read('.pot'),/252$/);
    if(await p.locator('#pf-verify').count())await click('#pf-verify');
    await click('#pf-clear');await click('#pf-forget');
    await wait('#pf-compare');
    assert.match(await read('#pf-stats'),/首答\s*0/);
    assert.match(await read('#pf-stats'),/未计分\s*0/);
    assert.equal(await read('#pf-stats span:nth-child(2) b'),'—');
    assert.match(await read('#pf-misses'),/0/);
    // D10: freeze the random seed, never the response. Original EVs and
    // frequencies stay visible even when no action is an unambiguous winner.
    await p.setViewportSize({width:1360,height:900});
    await click('#pf-config');
    await set('n',9);await set('spot','open');await set('hero',0);
    await p.uncheck('#pf-custom');
    await fill('sb',5);await fill('bb',10);await fill('ante',1);
    await fill('buy',2250);await fill('cards','JsJc');
    await p.evaluate(()=>{
      const next=crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues=a=>{
        if(!(a instanceof Uint32Array&&a.length===1))return next(a);
        delete crypto.getRandomValues;a[0]=42;return a;
      };
    });
    await submit();await fill('to',26);
    const start=fits.length;
    const deep=await answer('#pf-bet','preflop_drill');
    assert.equal(deep.adaptive.seed,42);
    if(await p.locator('#pf-verify').count())await click('#pf-verify');
    await wait('#pf-compare,#pf-review [role=alert]');
    assert.equal(fits.length-start,3);
    const deepRuns=[deep.adaptive,...await Promise.all(fits.slice(start).map(async r=>(await r.json()).adaptive))];
    assert.equal(deepRuns[1].training_seed,deepRuns[0].training_seed);
    deepRuns.push(deepRuns.splice(1,1)[0]);
    await verifyHeading(deepRuns,deep.position);
    await checkScore(average(deepRuns),deep.answer,10);
    await click('[data-estimate=first]');
    await checkTable(deep.adaptive.actions);
    await click('[data-estimate=mean]');
    await click('.ev-paths summary');
    await shot('D10');
    // Check arithmetic boundaries in isolation without patching the
    // response or the rendered grade. A short all-in call has no later play.
    assert.deepEqual(await p.evaluate(()=>{
      const seat={bet:10,stack:80},pos={actor:0,seats:[seat],legal:{call_add:20}};
      const raise={action:'raise_to',to:36,ev:-42.9};
      const limit=(choice,ev,se,fold=0)=>continuationConflict(pos,choice,{ev,se,difference_loo:[[ev-se,ev+se]]},fold);
      const tests=[limit(raise,1,9),limit(raise,1,8),limit({...raise,ev:-26},1,9),
        limit({action:'call',ev:-21},1,8),limit({action:'all_in',ev:-81},1,40)];
      pos.legal.call_add=80;tests.push(limit({action:'call',ev:-81},1,40));
      pos.legal.call_add=0;tests.push(limit({action:'check',ev:-2},.3,.2,-1),limit({action:'check',ev:-2},1,.2,-1));
      return tests;
    }),[26,null,null,20,null,null,0,null]);
    // Isolate the pairwise arithmetic. Rotating leaders can still leave
    // one stable alternative. Never combine two separate winners into one.
    assert.deepEqual(await p.evaluate(()=>{
      const pos={actor:0,seats:[{bet:0,stack:100}],legal:{call_add:5}};
      const group=ev=>ev.map((v,i)=>({action:['fold','call','all_in'][i],ev:v,se:i?1:0,
        difference_se:ev.map((_,j)=>j===i?0:1),difference_loo:ev.map(x=>[v-x-.1,v-x+.1])}));
      const pairs=(a,b)=>stableAlternatives(pos,[a,b,a,b]);
      const first=group([0,10,12]),second=group([0,13,10]);
      const stable=pairs(first,second);
      second[2].difference_loo[0][0]=0;
      const fragile=pairs(first,second);
      const none=pairs(group([0,4,3]),group([0,3,4]));
      const free=group([0,-7,1]).slice(1);
      free[0].action='check';
      free[1].difference_loo=free[1].difference_loo.slice(1);
      free[1].difference_se=[1,0];
      return [stable,fragile,none,pairs(free,free)];
    }),[[2,null,null],[1,null,null],[null,null,null],[null,null]]);
    // v2 pooled close and clear results into one sum. Preserve the old
    // average and backlog without mixing it into new, decisive-only scores.
    const item={c:{n:3,actor:1,rival:0,sb:5,bb:10,ante:1,buy:2377,stacks:[2491,2377,2237],
      spot:'face',open:24,three:75,include:85},s:42,hero:'KdTh'};
    const legacy={cash:{count:7,conflicts:1,close:3,loss:2.25,misses:[item]},
      jam:{count:2,conflicts:0,close:1,loss:.25,misses:[]}};
    const suffix=await p.evaluate(()=>JSON.stringify(window.riverAccount.username));
    const v2='pokerlab.preflop.v2.'+suffix,v3='pokerlab.preflop.v3.'+suffix;
    const stored=()=>p.evaluate(key=>JSON.parse(localStorage.getItem(key)),v3);
    await p.evaluate(({legacy,v2,v3})=>{
      localStorage.setItem(v2,JSON.stringify(legacy));
      localStorage.removeItem(v3);
    },{legacy,v2,v3});
    await p.reload();await wait('#pf-deal');
    assert.deepEqual((await stored()).jam,legacy.jam);
    assert.match(await read('#pf-stats'),/首答\s*7/);
    assert.match(await read('#pf-stats'),/未计分\s*4/);
    assert.match(await read('#pf-stats'),/其中难以区分\s*3/);
    assert.equal(await read('#pf-stats span:nth-child(2) b'),'—');
    await click('#pf-legacy summary');
    assert.match(await read('#pf-legacy'),/0\.375 BB/);
    await click('#pf-misses');await wait('[data-action=raise_to][data-to="85"]');
    const uncertain=await answer('[data-action=fold]','preflop_drill');
    const closeToLeader=(model,pick)=>{
      const best=model.actions.reduce((a,b)=>a.ev>b.ev?a:b);
      const i=model.actions.findIndex(a=>a.action===pick.action&&a.to===pick.to);
      const gap=best.ev-model.actions[i].ev;
      assert.ok(gap>=0&&gap<=3*best.difference_se[i]);
      return gap;
    };
    closeToLeader(uncertain.adaptive,uncertain.answer);
    assert.match(await read('.pf-role'),/难以区分 · 未计分/);
    assert.match(await read('.pf-why'),/保留原错题/);
    assert.deepEqual((await stored()).cash.misses,[item]);
    await click('#pf-verify');await wait('#pf-compare');
    assert.deepEqual((await stored()).cash.misses,[item]);
    assert.equal((await stored()).cash.count,7);
    // A first response with a measured gap still inside its sampling
    // uncertainty must not add to the numerator OR denominator.
    await click('#pf-config');
    await p.evaluate(()=>{
      const next=crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues=a=>{
        if(!(a instanceof Uint32Array&&a.length===1))return next(a);
        delete crypto.getRandomValues;a[0]=19;return a;
      };
    });
    await submit();await fill('to',85);
    const nearReply=await answer('#pf-bet','preflop_drill');
    assert.ok(closeToLeader(nearReply.adaptive,nearReply.answer)>0);
    assert.match(await read('.pf-role'),/难以区分 · 未计分/);
    assert.match(await read('#pf-stats'),/首答\s*8/);
    assert.match(await read('#pf-stats'),/未计分\s*5/);
    assert.equal(await read('#pf-stats span:nth-child(2) b'),'—');
    assert.equal((await stored()).cash.loss,0);
    assert.equal((await stored()).cash.close,4);
    await click('#pf-verify');await wait('#pf-compare');
    assert.match(await read('.pf-role'),/未计分/);
    assert.equal((await stored()).cash.loss,0);
    assert.equal((await stored()).cash.count,8);
    assert.deepEqual((await stored()).cash.misses,[item]);
    const revised=await stored();
    await p.reload();await wait('#pf-deal');
    assert.deepEqual(await stored(),revised);
    assert.equal(await read('#pf-stats span:nth-child(2) b'),'—');
    await click('#pf-clear');await click('#pf-forget');
    assert.equal(await p.evaluate(key=>localStorage.getItem(key),v2),null);
    assert.equal(await p.locator('#pf-legacy').count(),0);
    await click('a[href="/practice?street=4"]');
    assert.match(p.url(),/street=4/);
    assert.deepEqual(errors,[]);
    console.log('PASS preflop practice');
  } finally {await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
