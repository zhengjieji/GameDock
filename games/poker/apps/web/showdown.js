'use strict';

// This reader receives only a finished public snapshot. Keep the request
// whitelist independent of the table, the replay document and the seat token.
(()=>{
  const stages=[0,3,4,5],title={0:'翻牌前',3:'翻牌',4:'转牌',5:'河牌'};
  const lengths={preflop:0,flop:3,turn:4,river:5};
  const integer=(n,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
  const cardsOk=list=>list.every(c=>typeof c==='string'&&/^[2-9TJQKA][cdhs]$/.test(c))&&new Set(list).size===list.length;
  const sum=a=>a.reduce((s,v)=>s+v,0);
  const near=(a,b)=>Number.isFinite(a)&&Math.abs(a-b)<=Math.max(1e-6,Math.abs(b)*1e-12);
  const cash=n=>n.toLocaleString('en-US',{maximumFractionDigits:2});
  const number=n=>Math.abs(n)<.005?'0':(n>0?'+':'−')+cash(Math.abs(n));
  const delta=n=>`<b class="${Math.abs(n)<.005?'':n>0?'sd-up':'sd-down'}">${number(n)}</b>`;
  const pct=n=>n>0&&n<.0001?'&lt;0.01%':n<1&&n>.9999?'&gt;99.99%':cash(n*100)+'%';
  const canStudy=()=>window.riverAccount?.canStudy===true&&(!state?.hand||state.hand.street==='finished');
  let active=null;
  function reset(){
    const old=active;
    active=null;
    if(!old)return;
    old.controller?.abort();
    old.dialog.close();
    old.dialog.remove();
  }
  window.addEventListener('pokerlab-account-reset',reset);
  window.addEventListener('pagehide',reset);

  function prepare(h){
    if(h.street!=='finished'||h.actor!=null||h.legal!=null||h.board.length!==5||
      h.seats.length<2||h.seats.length>9||!integer(h.button,h.seats.length-1)||
      !integer(h.rake_cap,1e9)||!integer(h.rake_bps,10000)||h.rake_bps>0&&!h.rake_cap||
      !integer(h.pot)||!integer(h.rake)||h.payouts.length!==h.seats.length||!h.payouts.every(n=>integer(n)))return;
    const exposed=[],seats=[];
    for(const [i,s] of h.seats.entries()){
      if(!integer(s.paid)||!s.paid&&s.state!=='folded'||s.bet!==0||!integer(s.stack)||s.stack<h.payouts[i]||
        !['folded','active','all_in'].includes(s.state))return;
      const cards=s.state==='folded'?[]:s.cards.slice();
      if(s.state!=='folded'){
        if(cards.length!==2)return;
        exposed.push(i);
      }else if(h.payouts[i])return;
      seats.push({paid:s.paid,cards});
    }
    if(exposed.length<2||!cardsOk([...h.board,...seats.flatMap(s=>s.cards)]))return;
    const paid=seats.map(s=>s.paid),sorted=[...paid].sort((a,b)=>b-a);
    if(sorted[0]!==sorted[1]||sum(paid)!==h.pot||sum(h.payouts)+h.rake!==h.pot)return;
    const levels=[...new Set(exposed.map(i=>paid[i]))].sort((a,b)=>a-b);
    let total=0,rake=0;
    const pots=levels.map(level=>{
      const next=sum(paid.map(x=>Math.min(x,level)));
      const fee=Math.min(h.rake_cap,Number(BigInt(next)*BigInt(h.rake_bps)/10000n));
      const p={eligible:exposed.filter(i=>paid[i]>=level),gross:next-total,rake:fee-rake};
      total=next;rake=fee;
      return p;
    });
    if(rake!==h.rake||total!==h.pot)return;
    // Even a replay containing the owner's folded cards is safe here.
    // Reconcile the public money movements before trusting the final frame.
    const events=h.events||[],credited=paid.map(()=>0),charged=pots.map(()=>0),fees=pots.map(()=>0);
    let last=null;
    for(const e of events){
      if(['call','check','bet','raise','fold'].includes(e.kind))last=lengths[e.street];
      if(!['payout','rake'].includes(e.kind))continue;
      const k=e.pot_index;
      if(!integer(k,pots.length-1)||!integer(e.amount)||!e.amount)return;
      charged[k]+=e.amount;
      if(e.kind==='rake')fees[k]+=e.amount;
      else{
        if(!pots[k].eligible.includes(e.seat))return;
        credited[e.seat]+=e.amount;
      }
    }
    if(credited.some((n,i)=>n!==h.payouts[i])||pots.some((p,i)=>p.gross!==charged[i]||p.rake!==fees[i]))return;
    const history=chipTransitions(null,h,events);
    const complete=history?.steps.at(-1)?.arrived.folded.every((f,i)=>f===(h.seats[i].state==='folded'));
    if(h.locked_board!=null&&!stages.includes(h.locked_board))return;
    if(complete&&last!=null&&h.locked_board!=null&&last!==h.locked_board)return;
    let locked=h.locked_board??(complete&&stages.includes(last)?last:null);
    if(locked!=null&&locked<5&&exposed.filter(i=>h.seats[i].stack>h.payouts[i]).length>1){
      if(h.locked_board!=null)return;
      locked=null;
    }
    return {exposed,pots,locked,seats};
  }

  function verify(data,h,model,board){
    const {seats,pots}=model;
    const open=52-2*model.exposed.length-board.length;
    let boards=1;
    for(let i=1;i<=5-board.length;i++)boards=boards*(open-i+1)/i;
    const probability=n=>Number.isFinite(n)&&n>=0&&n<=1;
    const amounts=xs=>Array.isArray(xs)&&xs.length===seats.length&&
      xs.every((n,i)=>Number.isFinite(n)&&n>=0&&(seats[i].cards.length||n===0))&&near(sum(xs),h.pot-h.rake);
    if(data.boards!==boards||data.pot!==h.pot||data.rake!==h.rake||
      !amounts(data.seats.map(s=>s.payout))||data.pots.length!==pots.length)return false;
    if(data.pots.some((p,k)=>{
      const old=pots[k];
      return p.gross!==old.gross||p.rake!==old.rake||JSON.stringify(p.eligible)!==JSON.stringify(old.eligible)||
        p.seats.length!==seats.length||!near(sum(p.seats.map(s=>s.payout)),p.gross-p.rake)||
        !near(sum(p.seats.map(s=>s.share)),1)||p.seats.some((s,i)=>
          ![s.win,s.tie,s.share].every(probability)||s.win+s.tie>1+1e-10||s.payout<0||
          !old.eligible.includes(i)&&(s.win||s.tie||s.share||s.payout));
    }))return false;
    if(data.seats.some((s,i)=>!near(s.payout,sum(data.pots.map(p=>p.seats[i].payout)))||
        !near(s.net+seats[i].paid,s.payout)&&!near(s.net,s.payout-seats[i].paid)||
        boards===1&&s.payout!==h.payouts[i]))return false;
    const next=data.next;
    return Array.isArray(next)&&next.length===([3,4].includes(board.length)?open:0)&&
      cardsOk([...board,...seats.flatMap(s=>s.cards),...next.map(r=>r.card)])&&
      next.every(r=>r.boards===(board.length===3?open-1:1)&&amounts(r.payouts));
  }

  function mount(root,h,hero,replayStage){
    if(!root||h.street!=='finished'||h.seats.filter(s=>s.state!=='folded').length<2)return;
    let model;
    try{model=prepare(h);}catch{/* An incomplete import stays available as a local replay. */}
    if(!model||!canStudy()){
      if(replayStage){
        const note=document.createElement('small');
        note.textContent=!model?'亮牌或结算记录不完整，无法核对摊牌权益。':
          window.riverAccount?.canStudy===false?'查看摊牌权益需要研究权限。':'请先完成当前牌桌上的对局。';
        root.append(note);
      }
      return;
    }
    const button=document.createElement('button');
    button.type='button';button.className='sd-open';
    button.textContent='摊牌权益';
    button.setAttribute('aria-haspopup','dialog');
    button.onclick=()=>{if(button.isConnected&&canStudy())openReview(h,model,hero);};
    root.prepend(button);
    if(replayStage){
      const animations=replayStage.getAnimations({subtree:true}).filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime));
      button.hidden=!!animations.length;
      Promise.allSettled(animations.map(a=>a.finished)).then(()=>{button.hidden=false;});
    }
  }

  function openReview(h,model,hero){
    reset();
    const {seats,exposed,locked}=model;
    const person=i=>esc((hero>=0&&h.seats[i].roster_index===hero?'我 · ':'')+h.seats[i].name);
    const first=exposed.find(i=>h.seats[i].roster_index===hero)??exposed[0];
    const dialog=document.createElement('dialog');
    const session=active={dialog};
    const cache=new Map();
    let focus=first,index=-1,len=locked,viewed=false,chosen=null,result=null;
    const context=locked==null?'牌谱未记录全压发生在哪一轮':locked===5?'河牌摊牌':title[locked]+'全压';
    const real=()=>len===locked?context:len==null?'选择公共牌面':title[len]+' · 固定投入';
    dialog.id='sd-review';
    dialog.setAttribute('aria-labelledby','sd-heading');
    dialog.innerHTML=`<div class="row"><h2 id="sd-heading">摊牌权益</h2>
      <button type="button" class="circle" data-sd-close aria-label="关闭摊牌权益">×</button></div>
      <div class="sd-board"></div>
      <div class="sd-streets" role="group" aria-label="选择公共牌面">${stages.map(n=>
        `<button type="button" data-sd-street="${n}">${title[n]}</button>`).join('')}</div>
      <div class="sd-body"></div>`;
    const body=dialog.querySelector('.sd-body');
    const preface=`<p class="sd-note">根据亮牌和最终投入，比较不同公共牌下的预期收益。计算不排除未知的弃牌，也不估算跟注 EV。</p>`;
    function head(){
      const board=h.board.map((c,i)=>card(i<len?c:null)).join('');
      dialog.querySelector('.sd-board').innerHTML=`<div>${board}</div>
        <span><strong>${real()}</strong>${exposed.length} 人亮牌 · 底池 ${cash(h.pot)}</span>`;
      dialog.querySelectorAll('[data-sd-street]').forEach(b=>b.setAttribute('aria-pressed',String(+b.dataset.sdStreet===len)));
    }
    function consent(){
      head();
      body.innerHTML=`<div class="sd-preview">${exposed.map(i=>
        `<div><span>${seats[i].cards.map(card).join('')}</span>${person(i)}</div>`).join('')}</div>
        <p class="sd-explain">${locked==null?'请选择要比较的公共牌。':
        '切换公共牌，比较各轮的预期收益。'}</p>
        <p class="sd-privacy">仅发送亮出的底牌、公共牌、庄家位置、投入和抽水设置。不会发送已弃玩家的底牌、昵称或登录凭据。</p>
        <button type="button" class="primary" data-sd-compute ${len==null?'disabled':''}>${len==null?'请先选择牌面':'计算'+title[len]+'权益'}</button>${preface}`;
    }
    const suit=s=>({s:'♠',h:'♥',d:'♦',c:'♣'})[s];
    const short=c=>(c[0]==='T'?'10':c[0])+suit(c[1]);
    function nextCard(){
      const next=dialog.querySelector('.sd-next');
      if(!next||!result?.next.length)return;
      const choices=new Map(result.next.map(r=>[r.card,r.payouts[focus]]));
      const actual=h.board[len];
      if(!choices.has(chosen))chosen=actual;
      const forecast=choices.get(chosen),mean=result.seats[focus].payout;
      const spots=[...'shdc'].map(s=>[...'AKQJT98765432'].map(r=>{
        const c=r+s;
        if(!choices.has(c))return `<span aria-hidden="true">${short(c)}</span>`;
        const change=choices.get(c)-mean;
        return `<button type="button" data-sd-next="${c}" aria-pressed="${chosen===c}"
          class="${change>.005?'better':change<-.005?'worse':''}${actual===c?' actual':''}"
          title="${short(c)} · 平均到账 ${cash(choices.get(c))} · ${number(change)}">${short(c)}</button>`;
      }).join('')).join('');
      next.innerHTML=`<h3>如果${len===3?'转':'河'}牌发出…</h3>
        <div class="sd-forecast" aria-live="polite">${card(chosen)}
        <div><b>${person(focus)}</b> 全部底池平均到账 <strong>${cash(forecast)}</strong>
        <small>比当前牌面 ${delta(forecast-mean)} · ${actual===chosen?'实际发牌':'实际发 '+short(actual)+' 时 '+cash(choices.get(actual))}</small></div></div>
        <div class="sd-grid" role="group" aria-label="比较下一张牌">${spots}</div>
        <small class="sd-key">点选一张牌进行比较　<span class="sd-up">绿底增加</span> · <span class="sd-down">红底减少</span> · 金线为实际发牌</small>`;
    }
    function render(){
      head();
      const p=result.pots[index];
      const rows=p?p.eligible:exposed;
      if(!rows.includes(focus))focus=rows[0];
      const recap=p?`${potName(index)} ${cash(p.gross)} · 抽水 ${cash(p.rake)} · ${person(focus)} 平均分得 ${cash(p.seats[focus].payout)}`:
        `${person(focus)} 实投 ${cash(seats[focus].paid)} · 平均净收益 ${delta(result.seats[focus].net)} · 实际净收益 ${delta(h.payouts[focus]-seats[focus].paid)}`;
      body.innerHTML=`<div class="sd-line"><span>精确枚举 ${cash(result.boards)} 种牌面</span><span>单位为筹码 · 已扣抽水 ${cash(h.rake)}</span></div>
        <div class="sd-pools" role="group" aria-label="选择底池">${[-1,...result.pots.keys()].map(k=>
          `<button type="button" data-sd-pool="${k}" aria-pressed="${k===index}">${k<0?'全部到账':result.pots.length===1?'底池权益':potName(k)}</button>`).join('')}</div>
        <table class="sd-rows"><thead><tr><th>玩家与底牌</th>${(p?['独赢','平分','权益']:['平均到账','实收','实收差额']).map(v=>`<th>${v}</th>`).join('')}</tr></thead>
        <tbody>${rows.map(i=>{
          const s=p?p.seats[i]:result.seats[i];
          return `<tr class="${focus===i?'selected':''}" data-sd-row="${i}"><th scope="row"><button type="button" data-sd-player="${i}" aria-pressed="${focus===i}">
            <span>${seats[i].cards.map(card).join('')}</span>${person(i)}</button></th>
            ${p?`<td>${pct(s.win)}</td><td>${pct(s.tie)}</td><td class="sd-share" style="--share:${100*s.share}%">${pct(s.share)}</td>`:
            `<td>${cash(s.payout)}</td><td>${cash(h.payouts[i])}</td><td>${delta(h.payouts[i]-s.payout)}</td>`}</tr>`;
        }).join('')}</tbody></table>
        <div class="sd-recap">${recap}</div>
        <small class="sd-tip">${p?'只显示能赢得这个底池的玩家。权益包含平分的份额，到账金额还计入无法平分的筹码。':'实收差额 = 实际分得 − 平均到账。点击玩家切换视角。'}</small>
        ${result.next.length?'<section class="sd-next"></section>':''}
        <small class="sd-tip">${context} · 切换轮次后，仍按最终投入计算。</small>${preface}`;
      nextCard();
    }
    async function compute(){
      if(active!==session||!canStudy()||!stages.includes(len))return;
      viewed=true;
      session.controller?.abort();
      head();
      result=cache.get(len);
      chosen=null;
      if(result){render();return;}
      const controller=session.controller=new AbortController();
      const current=()=>active===session&&session.controller===controller&&dialog.open&&canStudy();
      const board=h.board.slice(0,len);
      const timer=setTimeout(()=>controller.abort(),60000);
      body.innerHTML='<p role="status">正在逐一计算可能的公共牌…</p>';
      try{
        const response=await fetch('/api/study/showdown',{method:'POST',redirect:'error',cache:'no-store',
          headers:{'Content-Type':'application/json'},signal:controller.signal,
          body:JSON.stringify({button:h.button,board,seats,rake_bps:h.rake_bps,rake_cap:h.rake_cap})});
        if(!response.ok)throw Object.assign(new Error(),{status:response.status});
        const data=await response.json();
        if(!current())return;
        if(!verify(data,h,model,board))throw new Error();
        cache.set(len,data);
        result=data;
        render();
      }catch(error){
        if(!current())return;
        const message=[401,403].includes(error.status)?'当前账号没有研究权限。':error.status===429?'计算服务繁忙，请稍后重试。':
          controller.signal.aborted?'计算超时，请稍后重试。':'无法核对摊牌数据，请检查牌谱后重试。';
        body.innerHTML=`<p role="alert">${message}</p><button type="button" data-sd-compute>重新计算</button>`;
      }finally{clearTimeout(timer);}
    }
    dialog.onclick=event=>{
      const b=event.target.closest('button');
      if(!b||b.disabled)return;
      const d=b.dataset;
      if(d.sdClose!=null)return reset();
      if(d.sdCompute!=null)return compute();
      if(d.sdStreet!=null){
        len=+d.sdStreet;
        return viewed?compute():consent();
      }
      if(!result)return;
      if(d.sdNext!=null){chosen=d.sdNext;nextCard();}
      else if(d.sdPool!=null){index=+d.sdPool;render();}
      else if(d.sdPlayer!=null){focus=+d.sdPlayer;render();}
      else return;
      const key=['data-sd-next','data-sd-pool','data-sd-player'].find(k=>b.hasAttribute(k));
      dialog.querySelector('['+key+'="'+b.getAttribute(key)+'"]')?.focus({preventScroll:true});
    };
    dialog.onclose=()=>{if(active===session)reset();};
    consent();
    document.body.append(dialog);
    dialog.showModal();
    if(!document.getElementById('history')?.open)reviewIntermission(dialog);
  }

  window.riverShowdown={mount,reset};
})();
