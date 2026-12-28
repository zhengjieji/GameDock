'use strict';

// The exploration deals choose which amounts to compare. Only the separate
// evaluation deals are displayed. Manual prices get these same deals too.
(()=>{
  const dialog=el('review-sizes');
  let active=null;
  const num=x=>Number(x.toFixed(3)).toLocaleString('zh-CN',{maximumFractionDigits:3});
  const signed=x=>(x>=.0005?'+':'')+num(x);
  const pair=(a,b)=>a.action===b.action&&a.to===b.to;
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const assert=ok=>{if(!ok)throw Error('返回的牌局或候选金额不完整，请重新计算。');};
  const significant=(a,i,n)=>n>=128&&a.difference_loo[i][0]>0;
  function finish(){
    active?.abort();
    active=null;
  }
  function open({h,params,seed,position,original,pick,name,legal,cap,live,responseReview}){
    finish();
    const controller=new AbortController();
    active=controller;
    const price=a=>a.action==='all_in'?cap:a.action==='raise_to'?a.to:0;
    const amountText=live?'加注到':'下注';
    const lo=h.legal.min_raise_to;
    let pinned=null,plan=null,displayed=null,loading=false;
    const card=c=>'<span class="ri-code ri-'+c[1]+'">'+(c[0]==='T'?'10':c[0])+'♠♥♦♣'['shdc'.indexOf(c[1])]+'</span>';
    dialog.innerHTML=`<div class="rs-bar"><h2 id="rs-title">${h.street==='preflop'?'基础模拟 · ':''}比较${live?'加注':'下注'}金额</h2>
        <div class="rs-cards"><span>我 ${params.hole.map(card).join('')}</span><span>${params.board.map(card).join('')||'翻前'}</span>
        <span>决策前底池 <b>${fmt(h.pot)}</b></span></div>
        <button type="button" class="circle" aria-label="返回本题" autofocus data-rs-close>×</button></div>
      <div id="rs-progress" role="status"></div><div id="rs-results"></div>`;
    const status=el('rs-progress'),out=el('rs-results');
    dialog.querySelector('[data-rs-close]').onclick=()=>dialog.close();
    dialog.showModal();
    dialog.scrollTop=0;
    function verify(data,includes,discover){
      const rows=data.actions;
      assert(data.seed===seed&&data.method==='paired_rollout'&&data.range_model==='conditioned_v2');
      assert(same(position,data.position)&&data.explanation&&data.explanation.responses.length===rows.length);
      assert(rows.length>=2&&rows.every(a=>legal(a)&&Number.isFinite(a.ev)&&
        a.difference_se?.length===rows.length&&a.difference_se.every(x=>Number.isFinite(x)&&x>=0)&&
        a.difference_loo?.length===rows.length&&a.difference_loo.every(b=>b.length===2&&b.every(Number.isFinite))));
      assert(includes.every(v=>rows.some(a=>price(a)===v))&&rows.some(a=>pair(a,pick))&&rows.some(a=>pair(a,original)));
      const s=discover?data.sizing:plan;
      const valid=v=>Number.isSafeInteger(v)&&v>=lo&&v<=cap;
      assert(s.min_to===lo&&s.max_to===cap&&valid(s.effective_to)&&s.effective_to>lo&&s.rounds.length>0&&s.rounds.length<=3&&
        s.rounds.every(b=>b.samples>=32&&b.amounts.every(valid))&&
        s.fixed_to.includes(s.reference_to)&&[s.candidate_to,s.reference_to].every(v=>
          valid(v)&&rows.some(a=>price(a)===v)&&s.rounds.at(-1).amounts.includes(v)));
    }
    function draw(data,manual,responses){
      const reopen=!!out.querySelector('.rc-check[open]');
      const rows=data.actions;
      const find=a=>rows.findIndex(v=>pair(v,a));
      const mine=find(pick),prior=find(original);
      const byPrice=v=>rows.findIndex(a=>price(a)===v);
      const candidate=byPrice(plan.candidate_to),reference=byPrice(plan.reference_to);
      const indexes=rows.map((_,i)=>i);
      const ranked=indexes.slice().sort((a,b)=>rows[b].ev-rows[a].ev);
      const best=ranked[0];
      const wager=ranked.find(i=>price(rows[i]));
      const quiet=ranked.find(i=>!price(rows[i]));
      const sizes=indexes.filter(i=>price(rows[i])).sort((a,b)=>price(rows[a])-price(rows[b]));
      const clear=responses?responses.wins:(i,j)=>significant(rows[i],j,data.samples)&&rows[i].ev-rows[j].ev>3*rows[i].difference_se[j];
      const topClear=indexes.every(i=>i===best||clear(best,i));
      const title=responses&&indexes.some(i=>responses.split(best,i))?'跟注方式会改变行动排序':price(rows[best])?
        (topClear?name(rows[best])+' 在已复算行动中领先':
          indexes.filter(i=>!price(rows[i])).every(i=>clear(best,i))?
          (live?'加注':'下注')+'有优势，具体金额还难区分':'是否'+(live?'加注':'下注')+'还难判断'):
        (sizes.every(i=>clear(best,i))?name(rows[best])+' 优于已复算的全部金额':name(rows[best])+' 的基准估值最高，差距尚不明确');
      const count=new Set(plan.rounds.flatMap(b=>b.amounts)).size;
      const gross=v=>Math.abs(v)>=.0005?num(Math.abs(v)):'不到 0.001';
      const delta=rows[wager].ev-rows[quiet].ev;
      const summary=(responses?'按基准规则，':'')+name(rows[wager])+' 的模拟 EV 为 '+num(rows[wager].ev)+'，'+
        (delta===0?'与'+name(rows[quiet])+'相同。':'比'+name(rows[quiet])+(delta>0?'多':'少')+gross(delta)+' 筹码。');
      const text=reference===candidate?'初筛没有找到明显优于常用金额的选择。':
        '初筛选中'+name(rows[candidate])+'。与常用金额中的'+name(rows[reference])+'相比，独立复算的 EV 差为 '+
        signed(rows[candidate].ev-rows[reference].ev)+' 筹码'+
        (clear(candidate,reference)?'。':clear(reference,candidate)?'，复算时反而落后。':'，差距仍不明确。');
      const extent=Math.max(.001,...rows.map(a=>Math.abs(a.ev-rows[mine].ev)));
      const row=i=>{
        const a=rows[i],diff=a.ev-rows[mine].ev;
        const tag=[i===mine?'你选的':'',i===prior?'原行动':'',manual===price(a)?'手填':'',
          i===candidate&&candidate!==reference?'初筛':''].filter(Boolean).join(' · ');
        const w=Math.min(50,Math.abs(diff)/extent*50);
        return `<button type="button" class="rs-row" data-rs-index="${i}" data-rs-to="${price(a)||a.action}"
          aria-pressed="false"><span>${name(a)}${tag?'<small>'+tag+'</small>':''}</span>
          <b>${num(a.ev)}</b><span class="rs-plot"><i class="${diff>=0?'rs-profit':'rs-cost'}"
          style="left:${diff>=0?50:50-w}%;width:${w}%"></i></span>
          <span class="${diff>0?'rs-ahead':diff<0?'rs-behind':''}">${i===mine?'基准':signed(diff)}</span></button>`;
      };
      out.innerHTML=`<div class="rs-message" role="status"><strong>${title}</strong>
        <span>${summary}</span></div>
        <div class="rs-grid">
        <section><div class="rs-row rs-label"><span>行动</span><span>${responses?'基准 EV':'模拟 EV'}</span><span></span><span>比你选的</span></div>
        <div id="rs-rows">${[...indexes.filter(i=>!price(rows[i])),...sizes].map(row).join('')}</div></section>
        <section class="rs-side">
          <div id="rs-choice" aria-live="polite"></div>
          ${responses?'<div data-rc-panel></div>':''}
          <form id="rs-form"><label for="rs-input">试一个金额 · ${fmt(lo)} 到 ${fmt(cap)}</label>
            <div><input type="number" id="rs-input" inputmode="numeric" step="1" required min="${lo}" max="${cap}"
              value="${manual??price(rows[wager])}"><button type="submit">对比</button></div>
            <small>按本街总额计算。只复盘，不会改变牌局。</small>
            <div id="rs-feedback" role="status"></div>
          </form>
          <details><summary>初筛 ${count} 种金额 · 复算 ${fmt(data.samples)} 组</summary>
            <p>${text}</p>
            <p>初筛在盲注、底池和对手可跟金额附近搜索。每轮同时比较常用金额，末轮考虑配对误差后选出候选。只展示用另一批发牌复算的结果，手填金额不参加初筛。</p>
            <p>模拟沿用本手公开行动估计的范围。只比较列出的行动，未证明找到全局最优金额。反复试多个金额可能高估表现最好的那个。</p></details>
        </section></div>`;
      const buttons=[...out.querySelectorAll('[data-rs-index]')];
      function select(i){
        const a=rows[i],gain=a.ev-rows[mine].ev;
        const error=a.difference_se[mine];
        const message=i===mine?'你在这次练习中选择了这个行动。':
          responses?responses.assessment(mine,i):
          (clear(i,mine)?'比你的选择多 '+gross(gain)+' 筹码。':clear(mine,i)?'比你的选择少 '+gross(gain)+' 筹码。':'与所选行动的差距尚不明确。');
        for(const b of buttons)b.setAttribute('aria-pressed',Number(b.dataset.rsIndex)===i);
        const excess=price(a)-plan.effective_to;
        el('rs-choice').innerHTML=`<div><strong>${name(a)}</strong><b>${responses?'基准 ':''}EV ${num(a.ev)}</b></div>
          <p>${message}</p><small>${i===mine?'从当前决策起算':('与所选行动的差值标准误 '+num(error))}</small>
          ${excess>0?'<p class="rs-refund">对手最多能匹配 '+fmt(plan.effective_to)+'，至少 '+fmt(excess)+' 筹码会退回。</p>':''}
          <button type="button" id="rs-insight">看对手范围与回应 →</button>`;
        if(responses)responses.mount(out.querySelector('[data-rc-panel]'),mine,i===mine?responses.verdict(mine).j:i,false);
        el('rs-insight').onclick=()=>window.reviewInsight.open({h,result:data,mine,prior,name,initial:i});
        if(price(a))el('rs-input').value=price(a);
      }
      for(const b of buttons)b.onclick=()=>{
        select(Number(b.dataset.rsIndex));
        el('rs-feedback').textContent='';
        if(matchMedia('(max-width:780px)').matches)
          out.querySelector('.rs-side').scrollIntoView({block:'nearest'});
      };
      el('rs-form').onsubmit=e=>{
        e.preventDefault();
        if(loading)return;
        const amount=el('rs-input').valueAsNumber;
        if(!Number.isSafeInteger(amount)||amount<lo||amount>cap)return;
        const found=byPrice(amount);
        if(found>=0){select(found);el('rs-feedback').textContent='已选中'+name(rows[found]);return;}
        run(amount);
      };
      select(manual?byPrice(manual):wager);
      if(responses&&reopen)out.querySelector('.rc-check').open=true;
    }
    async function run(manual=null){
      if(loading)return;
      loading=true;
      const discover=manual===null;
      const include_to=discover?params.include_to:[...pinned,manual];
      const local=discover?status:el('rs-feedback');
      const request=new AbortController();
      const cancel=()=>request.abort();
      const timer=setTimeout(cancel,8500);
      controller.signal.addEventListener('abort',cancel,{once:true});
      if(discover)status.hidden=false;
      local.textContent=discover?'正在搜索合法金额，并用另一批发牌复算…':'正在用同一批牌核算…';
      if(!discover)for(const b of out.querySelectorAll('button,input'))b.disabled=true;
      try{
        const res=await fetch('/api/study/review',{method:'POST',headers:{'Content-Type':'application/json'},
          signal:request.signal,body:JSON.stringify({...params,seed,include_to,explain:true,optimize_sizes:discover,
            max_samples:discover?2000:displayed.samples,budget_ms:2000})});
        if(!res.ok)throw Error('暂时无法复算，请重试。');
        const data=await res.json();
        if(active!==controller||!dialog.open)return;
        if(!data.review_ready||data.samples<128||discover&&data.sizing?.status!=='validated')
          throw Error('本次未获得足够的独立样本，保留原答题结果。');
        verify(data,include_to,discover);
        const responses=params.response_check?responseReview(data):null;
        if(discover){
          plan=data.sizing;
          pinned=data.actions.filter(a=>a.action==='raise_to'&&!plan.fixed_to.includes(a.to)).map(a=>a.to);
        }else{
          assert(data.samples===displayed.samples);
          responses?.align(displayed);
          for(const a of displayed.actions){
            const b=data.actions.find(row=>pair(a,row));
            if(b)assert(b.ev===a.ev&&b.se===a.se);
          }
        }
        status.hidden=true;
        displayed=data;
        draw(data,manual,responses);
        if(manual)el('rs-feedback').textContent='已核算 '+amountText+' '+fmt(manual)+'。';
      }catch(err){
        if(active!==controller||!dialog.open)return;
        local.textContent=err.name==='AbortError'?'计算超时，请重试。':err.name==='TypeError'?'连接中断，请重试。':err.message;
        if(discover){
          const button=document.createElement('button');
          button.textContent='重试';button.onclick=()=>run();status.append(button);
        }
      }finally{
        clearTimeout(timer);
        controller.signal.removeEventListener('abort',cancel);
        loading=false;
        if(active===controller)for(const b of out.querySelectorAll('button,input'))b.disabled=false;
      }
    }
    run();
  }
  dialog.onclose=()=>{if(!dialog.open){finish();dialog.replaceChildren();}};
  window.reviewSizes={open,close(){finish();if(dialog.open)dialog.close();}};
})();
