// Hold the public game and sampling seeds fixed. All evaluations, uncertainty
// matrices, and stability checks come from the actual /study/review endpoint.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [banner]=await once(server.stdout,'data');
    const base=String(banner).trim().split(/\s+/)[1];
    const endpoint=base+'/api/study/review';
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const p=await browser.newPage({viewport:{width:1360,height:1050},reducedMotion:'reduce'});
    p.setDefaultTimeout(20000);
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/review\.(?:js|css)(?:\?.*)?$/,r=>
        r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
    const errors=[],responses=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('response',r=>{if(r.url()===endpoint)responses.push(r);});
    const shots=process.env.SHOTS;
    if(shots)await mkdir(shots,{recursive:true});
    async function capture(key,focus='.rr-answer'){
      for(const width of [1360,390,320]){
        await p.setViewportSize({width,height:width>500?1050:844});
        const overflow=await p.evaluate(()=>['history','review'].filter(id=>{
          const e=document.getElementById(id);
          return e.scrollWidth>e.clientWidth+1;
        }));
        assert.deepEqual(overflow,[],key+' at '+width+' px');
        if(!shots||width===320)continue;
        await p.locator(focus).evaluate((e,where)=>e.scrollIntoView({block:where}),width>500?'center':'start');
        await p.screenshot({path:path.join(shots,'evidence-'+key+'-'+width+'.png'),animations:'disabled'});
      }
      await p.setViewportSize({width:1360,height:1050});
    }
    async function api(route,ticket,data){
      const headers=ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{};
      const r=await p.request.fetch(base+'/api/'+route,{headers,method:data?'POST':'GET',data});
      assert.ok(r.ok(),route+' '+r.status());
      return r.json();
    }
    // Produce finished, non-showdown hands for H03 and a BB free check.
    // Substitute only the one visible pocket for each controlled study.
    async function hand(free){
      const stacks=free?[100,100,3]:[100,9,100];
      const root=await api('create',null,{name:'Nora',capacity:3,bots:0,sb:1,bb:2,ante:0,
        min_buy_in:2,max_buy_in:400,buy_in:stacks[0]});
      const sb=await api('join',null,{room:root.room,name:'Kai',buy_in:stacks[1]});
      const bb=await api('join',null,{room:root.room,name:'Lin',buy_in:stacks[2]});
      const actions=free?[[root,'fold'],[sb,'call'],[bb,'all_in'],[sb,'fold']]:
        [[root,'raise_to',6],[sb,'fold'],[bb,'fold']];
      for(const [ticket,action,to] of [[root,'start'],...actions]){
        const {seq}=await api('state',ticket);
        await api('command',ticket,{seq,action,to});
      }
      const {me,replay}=await api('state',free?bb:sb);
      assert.equal(me,free?2:1);
      assert.equal(replay.at(-1).street,'finished');
      assert.ok(replay.every(h=>!h.board.length&&h.seats.every((s,i)=>s.cards.length===(i===me?2:0))));
      const index=replay.findIndex(h=>h.actor===me);
      assert.equal(index,me);
      const history=actions.slice(0,index).map(([,action,to=0],seat)=>({street:'preflop',seat,action,to}));
      return {me,replay,index,stacks,history,free};
    }
    const small=await hand(false);
    const loc=s=>p.locator(s);
    async function answer(hole,action,{me,replay,index,stacks,history,free}=small){
      await p.goto(base+'/#replay');
      const frames=structuredClone(replay);
      for(const frame of frames)frame.seats[me].cards=hole;
      await p.setInputFiles('#history-file',{name:'study.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({me,replay:frames}))});
      await p.waitForFunction(()=>document.querySelector('#seek')?.value==='0');
      await loc('#seek').evaluate((el,i)=>{el.value=i;el.dispatchEvent(new Event('input'));},index);
      await p.waitForSelector('#review [data-move]');
      assert.equal(await loc('#review [data-eval]').count(),0);
      // Pin only the player-side simulation seeds, never an API result.
      await p.evaluate(()=>{
        const original=crypto.getRandomValues.bind(crypto);
        const seeds=[42,45,46,44]; // initial, two refits, fresh deals
        crypto.getRandomValues=a=>a instanceof Uint32Array&&a.length===1&&seeds.length?a.fill(seeds.shift()):original(a);
      });
      responses.length=0;
      await p.click('#review [data-move="'+action+'"]');
      await p.waitForSelector('.rr-answer[data-model=adaptive]');
      assert.equal(responses.length,1);
      const r=responses[0];
      assert.ok(r.ok());
      const q=r.request().postDataJSON();
      assert.deepEqual(q.stacks,stacks);
      assert.deepEqual(q.history,history);
      assert.deepEqual(q.hole,hole);
      assert.ok(q.seed===42&&q.adaptive&&q.stress&&q.explain&&q.max_samples===2000);
      assert.doesNotMatch(r.request().postData(),/Nora|Kai|Lin|ticket|payout/);
      const result=await r.json();
      for(const m of [result,result.adaptive]){
        assert.equal(m.samples,2000);
        assert.deepEqual(m.actions.map(x=>x.action),free?['check','all_in']:['fold','call','all_in']);
      }
      for(const a of result.adaptive.actions){
        const row=loc('[data-eval="'+a.action+'"]');
        assert.ok(Math.abs(Number(await row.locator('strong').innerText())-a.ev)<.000501);
      }
      assert.equal(await loc('.rr-row.leading').count(),0);
      return result;
    }
    function margin(m,a,b){
      const x=m.actions[a],delta=x.ev-m.actions[b].ev;
      const clear=delta>3*x.difference_se[b]&&x.difference_loo[b][0]>0;
      return {delta,se:x.difference_se[b],clear};
    }
    const title=()=>p.innerText('.rr-title strong');
    const close=await answer(['9h','Ts'],'call');
    const noise=margin(close.adaptive,1,2);
    assert.ok(margin(close,2,1).clear&&noise.delta>0&&!noise.clear);
    assert.ok(close.jam_check.ev<0&&close.jam_check.ev>=-3*close.jam_check.se);
    assert.equal(await title(),'暂时难分高低');
    assert.match(await p.innerText('.rr-feedback'),/全压.*跟注.*不够明显.*暂不判分/);
    await capture('uncertain');

    const split=await answer(['5d','6s'],'all_in');
    assert.ok(margin(split,2,0).clear&&margin(split.adaptive,0,2).clear);
    assert.equal(await title(),'两种估算的结论相反');
    assert.match(await p.innerText('.rr-feedback'),/全压.*明显优于弃牌.*相反.*暂不判分/);
    await capture('opposed');

    // With 33 the winner changes on both a refit and a redraw. Neither
    // change clears the paired noise threshold for call vs shove.
    const flip=await answer(['3h','3s'],'call');
    const runs=[flip.adaptive];
    await p.click('[data-stability]');
    await p.waitForSelector('[data-stable-action]');
    assert.equal(responses.length,4);
    for(const r of responses.slice(1)){
      assert.ok(r.ok());
      const q=r.request().postDataJSON();
      assert.ok(!q.stress&&!q.explain&&q.adaptive);
      const model=(await r.json()).adaptive;
      assert.deepEqual([model.seed,model.training_seed],[q.seed,q.training_seed]);
      runs.push(model);
    }
    assert.deepEqual(runs.map(m=>[m.seed,m.training_seed]),[[42,42],[44,42],[42,45],[42,46]]);
    assert.deepEqual(runs[1].table,runs[0].table);
    assert.ok(margin(runs[0],2,1).delta>0&&margin(runs[1],1,2).delta>0&&margin(runs[3],1,2).delta>0);
    assert.ok(runs.every(m=>!margin(m,1,2).clear&&!margin(m,2,1).clear));
    const status=await p.innerText('#rr-stability [role=status]');
    assert.match(status,/仅复核自我对弈.*最高 EV 行动有变化.*未能证实.*暂不判分/);
    assert.doesNotMatch(status,/各有明显领先/);
    assert.match(await p.innerText('.rr-title small'),/首次估值/);
    assert.equal(await loc('.rr-row.leading').count(),0);
    await capture('recheck','#rr-stability');

    // Free check and jam are valued on the same deals. A marginal jam SE
    // cannot serve as the paired SE unless the baseline is a certain fold.
    const free=await answer(['9h','Ts'],'check',await hand(true));
    const jam=free.jam_check,diff=jam.ev-jam.check_ev;
    assert.ok(margin(free,1,0).clear&&!margin(free.adaptive,0,1).clear&&diff<0);
    await p.click('.rr-jam summary');
    if(jam.difference_se==null){
      assert.equal(await title(),'暂时难分高低');
      assert.equal(await loc('[data-jam-se]').count(),0);
      assert.match(await p.innerText('[data-jam-check]'),/缺少配对误差/);
    }else{
      const se=jam.difference_se;
      assert.ok(se>0&&se!==jam.se&&jam.difference_loo[0]<=diff&&jam.difference_loo[1]>=diff);
      // This real decision lies on opposite sides of the 3 SE threshold
      // with the correct paired SE and the old marginal jam SE.
      assert.ok(diff> -3*jam.se&&diff< -3*se&&jam.difference_loo[1]<0);
      assert.equal(await title(),'两种估算的结论相反');
      assert.ok(Math.abs(Number(await p.innerText('[data-jam-se]'))-se)<.000501);
      assert.match(await p.innerText('.rr-feedback'),/全压明显好于过牌.*相反/);
    }
    await capture('free-check');
    assert.deepEqual(errors,[]);
    console.log('REVIEW EVIDENCE OK',JSON.stringify({noise,opposed:margin(split.adaptive,0,2),
      jamVsCall:runs.map(m=>margin(m,2,1).delta),free:{diff,se:jam.se,paired:jam.difference_se}}));
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
