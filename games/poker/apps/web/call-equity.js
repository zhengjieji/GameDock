'use strict';

// Fixed-price decisions only. The editable ranges describe the current
// decision, without the opponent's showdown cards or any following street.
(()=>{
  const mounts=new WeakMap();
  const sum=xs=>xs.reduce((x,y)=>x+y,0);
  const fmt=n=>n.toLocaleString('en-US',{maximumFractionDigits:3});
  const near=(x,y)=>Number.isFinite(x)&&Math.abs(x-y)<1e-8+1e-13*Math.max(Math.abs(x),Math.abs(y));
  const positive=n=>Number.isSafeInteger(n)&&n>0;
  const rate=n=>Number.isFinite(n)&&n>=-1e-8&&n<=1+1e-8;
  const signed=x=>x===0?'0':(x<0?'−':'+')+(Math.abs(x)<.0005?Math.abs(x).toPrecision(2):fmt(Math.abs(x)));
  const pct=x=>x==null?'—':x>0&&x<.0001?'<0.01%':x<1&&x>.9999?'>99.99%':(100*x).toLocaleString('en-US',{maximumFractionDigits:2})+'%';
  const escape=x=>String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const labels={conditioned_v2:'按本手行动',uniform:'均匀范围',custom:'自定范围'};
  const verdict={call:'跟注更好',fold:'弃牌更好',tie:'两者相同',uncertain:'难分高低'};

  function prefix(p){
    const {stacks,button,sb,bb,ante,rake_bps,rake_cap,viewer,hole,board,history}=p;
    return {stacks,button,sb,bb,ante,rake_bps,rake_cap,viewer,hole,board,
      history:history.map(({seat,street,action,to})=>({seat,street,action,to}))};
  }
  function ledger(seats,viewer,add,bps,cap){
    const paid=seats.map((s,i)=>s.paid+(viewer===i?add:0));
    const [first,second]=[...paid].sort((a,b)=>b-a);
    const refund=first-second;
    if(refund)paid[paid.indexOf(first)]=second;
    const levels=[...new Set(paid.filter((_,i)=>!seats[i].folded))].sort((a,b)=>a-b);
    let total=0,rake=0,available=0;
    const pots=levels.map(level=>{
      const eligible=paid.flatMap((v,i)=>v>=level&&!seats[i].folded?[i]:[]);
      const gross=sum(paid.map(v=>Math.min(level,v)))-total;
      total+=gross;
      const fee=Math.min(cap,Number(BigInt(total)*BigInt(bps)/10000n))-rake;
      rake+=fee;
      if(eligible.includes(viewer))available+=gross-fee;
      return {gross,rake:fee,eligible};
    });
    return {pots,refund,pot:total,rake,available};
  }
  function closesOnCall(h){
    const hero=h.seats[h.actor],call=h.legal.call_add;
    if(!call)return false;
    // A short caller can still leave another player facing a bet. If
    // the BB was posted short, the call itself may set the final price.
    const price=Math.max(hero.bet+call,...h.seats.map(s=>s.bet));
    const others=h.seats.filter((s,i)=>i!==h.actor&&s.state==='active');
    return others.every(s=>s.bet===price)&&
      (h.street==='river'||others.length+Number(hero.stack>call)<=1);
  }
  // Only a closing call fixes the pot and the price. Limit the denominator
  // to the layers the caller can win, after any refund and cumulative rake.
  function closingPrice(h,amount=fmt){
    if(!closesOnCall(h))return '';
    const seats=h.seats.map(s=>({paid:s.paid,folded:s.state==='folded'}));
    const cost=h.legal.call_add;
    const {available}=ledger(seats,h.actor,cost,h.rake_bps||0,h.rake_cap||0);
    const share=available<cost?'赢下全部也无法回本':'回本需分得 '+pct(cost/available);
    return '跟注后净可争 '+amount(available)+' · '+share;
  }
  function valid(r,q,seats,viewer,add){
    const s=q.scenario||q.position;
    const {pots,available,refund,pot,rake}=ledger(seats,viewer,add,s.rake_bps||0,s.rake_cap||0);
    if(r?.viewer!==viewer||r.model!==q.model||r.call_add!==add||r.seed!==q.seed||r.contestable!==available||
       r.refund!==refund||r.pot!==pot||r.rake!==rake||r.fold_ev!==0||!positive(r.boards)||
       !Array.isArray(r.pots)||r.pots.length!==pots.length||!Array.isArray(r.ranges)||r.ranges.length!==seats.length||
       !Number.isFinite(r.call_ev)||!near(r.call_ev,r.payout-add)||!near(r.payout,sum(r.pots.map(p=>p?.payout)))||
       (available?!near(r.required_share,add/available)||!near(r.received_share,r.payout/available):
                     r.required_share!==null||r.received_share!==null)||
       !Number.isFinite(r.se)||r.se<0)return false;
    const exact=r.method==='exact';
    const margin=exact?0:available*Math.sqrt(Math.log(40)/(2*q.samples));
    if(exact?r.samples!==0||r.se!==0:r.method!=='sampled'||r.samples!==q.samples||r.boards!==r.samples)return false;
    const boundary=exact?1e-12*Math.max(1,available):margin;
    const decision=Math.abs(r.call_ev)<=boundary?(exact?'tie':'uncertain'):r.call_ev>0?'call':'fold';
    return near(r.margin95,margin)&&r.verdict===decision&&r.ranges.every((row,i)=>
      row&&row.folded===seats[i].folded&&Number.isSafeInteger(row.combos)&&row.combos>=0&&row.combos<=1326&&
      (i===viewer?row.source==='viewer':q.ranges[i]?row.source==='custom':row.source==='uniform'||row.source===q.model))&&
      r.pots.every((p,i)=>{
        const expected=pots[i],amount=p.gross-p.rake;
        return p.gross===expected.gross&&p.rake===expected.rake&&
          JSON.stringify(p.eligible)===JSON.stringify(expected.eligible)&&
          [p.win,p.tie,p.share].every(rate)&&p.win<=p.share+1e-8&&p.share<=p.win+p.tie+1e-8&&
          p.win+p.tie<=1+1e-8&&Number.isFinite(p.payout)&&p.payout>=0&&p.payout<=amount+1e-8*Math.max(1,amount)&&
          (expected.eligible.includes(viewer)||p.payout===0);
      });
  }
  function panel(r,names,assumptions,reference){
    const exact=r.method==='exact',v=r.verdict;
    const bar=r.contestable>0?`<div class="ce-track" aria-hidden="true">
      <span style="width:${Math.min(r.received_share,1)*100}%"></span>
      <i style="left:${Math.min(r.required_share,1)*100}%"></i></div>`:'';
    const layer=(p,i)=>{
      const eligible=p.eligible.includes(r.viewer);
      return `<li data-ce-pot="${i}"><div><b>${i?'边池 '+i:'主池'} · ${fmt(p.gross-p.rake)}</b>
        <span>${eligible?'平均分得 '+fmt(p.payout):'你不能争此池'}</span></div>
        <small>可争 · ${p.eligible.map(k=>names[k]).join('、')}${p.rake?' · 已抽 '+fmt(p.rake):''}</small>
        ${eligible?`<div class="ce-odds"><span>独赢 ${escape(pct(p.win))}</span><span>平分 ${escape(pct(p.tie))}</span><span>份额 ${escape(pct(p.share))}</span></div>`:''}</li>`;
    };
    const odds=r.contestable?`<div class="ce-shares"><span>预期分得 <b data-ce-received>${escape(pct(r.received_share))}</b></span>
      <span>回本需要 <b data-ce-required>${escape(pct(r.required_share))}</b></span></div>${bar}
      ${r.required_share>1?'<small>费用扣除后，即使赢下可争的全部筹码也无法回本。</small>':''}`:
      '<small>扣除抽水后可争金额为零，没有可比较的回本比例。</small>';
    const band=exact?'':`<div class="ce-bound">
      <b>抽样误差界 ±${fmt(r.margin95)}</b> · 95%
      <small>仅适用于本次固定范围，未包含对手范围的估计误差。${v==='uncertain'?'区间含零，无法判定跟注或弃牌更好。':''}</small></div>`;
    const sources=[...new Set(r.ranges.filter(x=>!x.folded&&x.source!=='viewer').map(x=>labels[x.source]))].join('、');
    return `<div class="ce-payoff" data-ce-verdict="${v}">
      <div><strong>${verdict[v]}</strong><small>${exact?'精确枚举 '+fmt(r.boards)+' 种结果':'抽样 '+fmt(r.samples)+' 组'}</small></div>
      <div><span>跟注 EV <b data-ce-ev>${signed(r.call_ev)}</b></span><span>弃牌 EV 0</span></div>
      <small>对手范围 · ${sources}</small>
      <small>平均到账 ${fmt(r.payout)} − 跟注 ${fmt(r.call_add)} · 单位为筹码</small>
    </div>
    ${band}
    <div class="ce-money"><span>跟注后净可争 <b data-ce-total>${fmt(r.contestable)}</b></span>
      <span>本次再付 <b>${fmt(r.call_add)}</b></span></div>
    ${odds}
    <small>只比较跟注与弃牌。预期分得已计入抽水和余筹。${reference?'上方'+reference.model+'的跟注 EV 为 '+signed(reference.ev)+'，范围假设和抽样会影响差值。':''}</small>
    <details class="ce-ledger"><summary>查看 ${r.pots.length} 个底池与分配</summary>
      <small>已退回 ${fmt(r.refund)} · 全桌底池 ${fmt(r.pot)} · 抽水 ${fmt(r.rake)}</small>
      <ol>${r.pots.map(layer).join('')}</ol>
      <small>独赢与平分为各自的概率。份额在平分时按获胜人数均摊，余筹按座次另分。</small>
    </details>
    <details class="ce-assumptions"><summary>对手范围和计算依据</summary>
      ${r.ranges.map((row,i)=>i===r.viewer?'':`<div><b>${names[i]}${row.folded?'（弃牌）':''}</b>
        <span>${labels[row.source]} · ${fmt(row.combos)} 组合</span>
        ${assumptions[i]?`<small>${escape(assumptions[i])}</small>`:''}</div>`).join('')}
      <small>组合数已排除与你的手牌或公共牌冲突的组合。发牌时还会排除对手之间的冲突。已弃牌的玩家不能赢得底池。</small>
      ${r.ranges.some(i=>i.source==='conditioned_v2')?'<small>按本手行动推断使用 V2 模型，只采用你行动前的公开信息。与翻前自我对弈的对手假设可能不同。</small>':''}
      ${exact?'<small>精确性只针对所设范围和均匀余牌。</small>':
        `<small>单次固定样本量的 Hoeffding 误差界。标准误 ${fmt(r.se)}，种子 ${r.seed}。反复换范围后挑选结果不保证相同覆盖率。</small>`}
    </details>
    ${!exact&&r.samples<131072?'<button type="button" data-ce-more>增加到 131,072 组</button>':''}`;
  }
  function mount(host,opts){
    mounts.get(host)?.();
    if(opts.signal?.aborted)return;
    const source=opts.scenario||opts.position,viewer=source.viewer;
    const fromReplay=!!opts.position;
    const seats=fromReplay?opts.frame.seats.map(s=>({paid:s.paid,folded:s.state==='folded'})):source.seats;
    const add=fromReplay?opts.frame.legal.call_add:source.call_add;
    const names=seats.map((_,i)=>i===viewer?'你':escape(opts.labels?.[i]||'座位 '+(i+1)));
    const owner=window.riverAccount?.username;
    const base=fromReplay?{position:prefix(source)}:{scenario:source};
    const previous=[];
    const lifetime=new AbortController();
    let pending=null,shown=null;
    function invalidate(){
      pending?.abort();
      pending=null;
    }
    function cleanup(){
      invalidate();
      lifetime.abort();
      host.replaceChildren();
      mounts.delete(host);
    }
    function current(){
      if(lifetime.signal.aborted)return false;
      if(!host.isConnected||window.riverAccount?.canStudy===false||window.riverAccount?.username!==owner){
        cleanup();return false;
      }
      return true;
    }
    mounts.set(host,cleanup);
    opts.signal?.addEventListener('abort',cleanup,{once:true,signal:lifetime.signal});
    for(const name of ['pagehide','pokerlab-account-reset'])
      window.addEventListener(name,cleanup,{signal:lifetime.signal,once:true});
    const editor=fromReplay?`<div class="ce-editor"><label>默认范围
      <select data-ce-model><option value="conditioned_v2">按本手行动推断</option><option value="uniform">均匀随机</option></select></label>
      <details data-ce-custom><summary>按座位自定义范围</summary>
        <small>留空沿用默认范围。可输入 <b>TT+ AJs+ AKo</b>，指定组合及权重可写 <b>AsKs:0.5</b>。每个组合只能出现一次。</small>
        ${seats.map((s,i)=>s.folded||i===viewer?'':`<label>${names[i]}<textarea rows="2" data-ce-range="${i}" maxlength="24000" spellcheck="false" placeholder="沿用上方设置"></textarea></label>`).join('')}
        <small>按本手行动推断时，弃牌也会影响剩余组合的权重。不会读取对手底牌。</small>
      </details>
      <button type="button" data-ce-run>计算跟注 EV</button>
    </div>`:'';
    host.innerHTML=`<section class="ce-widget">
      ${editor}
      <div role="status" data-ce-status hidden></div>
      <div role="alert" data-ce-error hidden></div>
      <div data-ce-result hidden></div>
      <div data-ce-previous hidden></div>
    </section>`;
    const get=sel=>host.querySelector('[data-ce-'+sel+']');
    const status=get('status'),error=get('error'),out=get('result'),history=get('previous'),model=get('model'),run=get('run');
    const fields=[...host.querySelectorAll('[data-ce-range]')];
    if(model)model.value=opts.model||'conditioned_v2';
    fields.forEach(e=>{e.value=opts.ranges?.[e.dataset.ceRange]||'';});
    function past(){
      history.innerHTML=previous.length?'<b>此前试算 · 跟注 EV</b>'+previous.map(p=>
        `<div><span>${escape(p.name)}</span><b>${signed(p.ev)}${p.method}</b></div>`).join(''):'';
      history.hidden=!previous.length;
    }
    function changed(){
      invalidate();
      if(shown){
        previous.unshift(shown);
        previous.length=Math.min(previous.length,3);
        shown=null;
      }
      status.hidden=error.hidden=out.hidden=true;
      out.replaceChildren();
      if(run){run.hidden=false;run.disabled=false;run.textContent='按当前范围重算';}
      past();
    }
    if(model)model.onchange=changed;
    fields.forEach(e=>e.oninput=changed);
    if(run)run.onclick=()=>calculate(32768);
    async function calculate(samples){
      if(!current()||pending)return;
      const ranges=seats.map((s,i)=>s.folded||i===viewer?null:opts.ranges?.[i]||null);
      fields.forEach(e=>{ranges[e.dataset.ceRange]=e.value.trim()||null;});
      const q={...base,model:model?.value||'uniform',ranges,seed:42,samples};
      const controller=new AbortController();
      pending=controller;
      const timeout=setTimeout(()=>controller.abort(),30000);
      const more=get('more');
      if(more)more.disabled=true;
      if(run){run.hidden=true;run.disabled=true;}
      status.textContent=samples===32768?'正在计算跟注与弃牌的差额…':'正在加量，保留上次结果…';
      status.hidden=false;
      error.hidden=true;
      try{
        const response=await fetch('/api/study/call-equity',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify(q),signal:controller.signal});
        const r=await response.json().catch(()=>null);
        if(pending!==controller||!current())return;
        controller.signal.throwIfAborted();
        if(response.status===429||response.status===503)throw Error('分析服务繁忙，请稍后再试。');
        if(!response.ok)throw Error(r?.error||'未能计算，请检查对手范围。');
        if(!valid(r,q,seats,viewer,add))throw Error('返回的筹码或范围不匹配，请重新计算。');
        out.innerHTML=panel(r,names,ranges,opts.reference);
        out.hidden=false;
        if(get('more'))get('more').onclick=()=>calculate(131072);
        const choices=ranges.flatMap((x,i)=>x?[String(opts.labels?.[i]||'座位 '+(i+1))+' '+x]:[]);
        const name=[...(r.ranges.some(i=>i.source===q.model)?[labels[q.model]]:[]),...choices].join(' · ');
        shown={name,ev:r.call_ev,method:r.method==='exact'?'（精确）':' ±'+fmt(r.margin95)};
        if(get('custom'))get('custom').open=false;
        past();
        opts.onResult?.(r,q);
      }catch(e){
        if(pending!==controller||!current())return;
        error.textContent=controller.signal.aborted?'计算超时，请稍后重试。':e instanceof TypeError?'连接失败，请检查网络。':e.message;
        error.hidden=false;
        if(more)more.disabled=false;
        else if(run){run.textContent='重试计算';run.disabled=false;run.hidden=false;}
        else{
          const retry=document.createElement('button');
          retry.type='button';retry.textContent='重试';
          retry.onclick=()=>calculate(samples);
          error.append(retry);
        }
      }finally{
        clearTimeout(timeout);
        if(pending===controller){pending=null;status.hidden=true;}
      }
    }
    if(opts.auto)calculate(32768);
    return cleanup;
  }
  window.callEquity={mount,closesOnCall,closingPrice};
})();
