'use strict';

// A report belongs to one open, completed replay. Only evaluate a decision
// after the player asks. Neither the rest of the deal nor a room credential
// is part of the review request.
(()=>{
  const dialog=el('history'),body=el('history-body'),panel=el('hand-report'),button=el('hand-report-open');
  let active=null;
  const allowed=state=>state&&state===active&&dialog.open&&
    window.riverAccount?.canStudy!==false&&state.owner===window.riverAccount?.username;
  const live=state=>allowed(state)&&!panel.hidden;
  const cards=list=>list.map(card).join('');
  const amount=v=>Math.abs(v)>0&&Math.abs(v)<0.005?(v<0?'−':'')+'&lt;0.01':
    v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  function cancel(state){
    const job=state?.job;
    if(!job)return;
    state.job=null;
    job.abort();
    progress(state);
  }
  function reset(){
    cancel(active);
    active?.list.forEach(row=>row.channel?.close());
    active=null;
    panel.hidden=button.hidden=true;
    body.hidden=false;
    panel.replaceChildren();
  }
  function attach({frames,hero,stop,go,drillSource,drill}){
    reset();
    if(window.riverAccount?.canStudy===false||!window.riverReview?.evaluateOriginal||
      !Number.isInteger(hero)||hero<0||hero>=9||frames.length>1024||frames.at(-1)?.street!=='finished')return;
    const mine=frames[0].seats.find(s=>s.roster_index===hero);
    if(mine?.cards.length!==2||mine.kind!=='human')return;
    const list=[];
    frames.forEach((h,i)=>{
      if(h.street==='finished'||!h.legal||!Number.isInteger(h.actor)||h.seats[h.actor]?.roster_index!==hero)return;
      list.push({i,h,n:list.length+1});
    });
    if(!list.length)return;
    active={frames,hero,stop,go,drillSource,drill,list,mine,serial:0,owner:window.riverAccount?.username};
    button.hidden=false;
  }
  function fragment(row){
    const {i,h,n,data,drill}=row;
    const call=data&&h.legal.call_add;
    return `<li data-frame="${i}">
      <div class="hr-spot"><span class="hr-count">${n}</span>
        <div class="hr-context"><strong>${street[h.street]}</strong>
          <small>底池 ${fmt(h.pot)}${data?(call?' · 需跟 '+fmt(call):' · 可过牌'):''}</small></div>
        <div class="hr-board"></div>
        <div class="hr-buttons">
          <button data-hand-jump>回放</button>
          ${data?'<button data-hand-retry>重练</button>':''}
          ${drill?'<button data-hand-drill title="根据公开行动估算双方范围，在求解页作答">求解重练 ↗</button>':''}
        </div>
      </div>
      <div class="hr-return" role="status"></div><div class="hr-solve"></div>
      <div class="hr-result">${data?'':'无法核验原行动与筹码，仅可回放。'}</div>
    </li>`;
  }
  const freq=p=>p>0&&p<.00005?'&lt;0.01%':p<1&&p>.99995?'&gt;99.99%':amount(100*p)+'%';
  // Cross-check the solve against the actual replay before accepting any
  // of it. Only chips put in by this player since the flop move root EV
  // to decision EV. A cover is capped at the other player's stack.
  function matching(row,spot,side,rootPaid){
    const {h,drill:s}=row;
    if(!s||s.side!==side||!spot||typeof spot.uncertain!=='boolean')return false;
    const {board,pot,index,paid,actions}=spot;
    const bet=s.path.at(-2)||0,price=s.path.at(-1)||0;
    if(!Array.isArray(board)||board.join('')!==h.board.join('')||pot!==s.pot+bet+price||
      paid!==h.seats[h.actor].paid-rootPaid||!Number.isSafeInteger(paid)||paid<0||
      !Number.isInteger(index)||!Array.isArray(actions)||actions.length<2||!actions[index])return false;
    const orig=s.original,cap=s.stack;
    const labels=new Set();
    let sum=0;
    for(const a of actions){
      if(!a||typeof a.verdict!=='string'||!Number.isFinite(a.ev)||!Number.isFinite(a.frequency)||a.frequency<0||a.frequency>1+1e-8||
        !Number.isSafeInteger(a.to)||a.to<0||a.to>cap||labels.has(a.label))return false;
      const {label,to}=a;
      const kind=label==='Fold'&&price>bet&&!to?'fold':
        label==='Check'&&price===bet&&!to?'check':
        price>bet&&to===price&&label==='Call '+(price-bet)?'call':
        to>price&&label===(to===cap?'All-in ':price?'Raise to ':'Bet ')+to?(price?'raise':'bet'):null;
      if(!kind||!policyMove(row,a)||a===actions[index]&&(orig.kind!==kind||(orig.to??0)!==to))return false;
      labels.add(label);sum+=a.frequency;
    }
    return Math.abs(sum-1)<1e-7;
  }
  const actionName=a=>a.label.replace(/^Raise to/,'加注到').replace(/^Fold/,'弃牌').replace(/^Check/,'过牌')
    .replace(/^All-in/,'有效全压至').replace(/^Bet/,'下注').replace(/^Call/,'跟注');
  const decisionEV=(a,paid)=>a.label==='Fold'?0:a.ev+paid;
  // The solver caps a wager at what the opponent can call. The table
  // still needs a legal nominal amount, including a full minimum bet when
  // the opponent has less than one big blind behind.
  function policyMove(row,a){
    const {h,drill:s}=row,l=h.legal,seat=h.seats[h.actor];
    const cap=seat.bet+seat.stack;
    if(a.label==='Fold')return l.call_add>0?{action:'fold',to:0}:null;
    if(a.label==='Check')return l.check?{action:'check',to:0}:null;
    if(a.label.startsWith('Call '))return l.call_add>0&&seat.bet+l.call_add===a.to?{action:'call',to:0}:null;
    const effective=a.label==='All-in '+s.stack&&a.to===s.stack;
    if(!(a.to>seat.bet+l.call_add&&a.to<=cap))return null;
    const cover=effective&&s.cover&&s.path.at(-1)!==s.stack?s.cover.to:0;
    const to=effective?cover||Math.max(a.to,l.min_raise_to??cap):a.to;
    if(to===cap&&l.all_in)return {action:'all_in',to:0};
    if(l.min_raise_to==null||to<l.min_raise_to||to>l.max_raise_to||to>=cap)return null;
    return {action:'raise_to',to};
  }
  // A retry reuses the exact policy shown in the report. It cannot change
  // the recorded choice, start a job, or replace this menu with rollouts.
  function retry(state,row,policy=row.policy){
    state.go(row.i,'retry',policy&&(function mount(target,show){
      const {actions,index,uncertain}=policy;
      const ev=actions.map(a=>decisionEV(a,policy.paid));
      const best=Math.max(...ev);
      const move=a=>a.label==='Fold'?'fold':a.label==='Check'?'check':a.label.startsWith('Call ')?'call':'raise_to';
      target.innerHTML=`<section class="rr-question" data-policy-question>
        <div class="rr-title"><strong>你会怎么打？</strong><small>按解再练 · 第 ${row.n} 步</small></div>
        <div class="rr-options">${actions.map((a,i)=>'<button data-policy-answer="'+i+'" data-move="'+move(a)+'">'+esc(actionName(a))+'</button>').join('')}</div>
        <small class="rr-disclosure">按本次求解的下注选项作答。复练不重复计分。${row.drill.cover?'全压按有效筹码比较。':''}</small>
      </section>`;
      target.onclick=e=>{
        if(!allowed(state)||!panel.hidden)return;
        const btn=e.target.closest('[data-policy-answer]');
        if(!btn)return;
        const chosen=Number(btn.dataset.policyAnswer),a=actions[chosen];
        if(!a)return;
        state.stop();
        const pick=policyMove(row,a);
        if(!pick)return;
        window.riverReview.showChoice(row.h,pick,show);
        const seat=row.h.seats[row.h.actor];
        const nominal=pick.action==='all_in'?seat.bet+seat.stack:pick.to;
        const cover=nominal>a.to?'牌桌下注到 '+fmt(nominal)+'，对手最多跟到 '+fmt(a.to)+'。':'';
        const next=state.list.find(r=>r.i>row.i&&r.policy);
        const title=esc(a.verdict);
        const rows=actions.map((option,i)=>{
          const tags=[i===index?'原选择':'',i===chosen?'你选的':'',ev[i]===best?'最高':''].filter(Boolean).join(' · ');
          return `<div class="rr-row${i===chosen?' selected':''}${!uncertain&&ev[i]===best?' leading':''}"
             data-policy-row data-ev="${ev[i]}" data-frequency="${option.frequency}">
            <div>${esc(actionName(option))}<small>${tags}</small></div>
            <span class="rr-frequency">${freq(option.frequency)}<i style="width:${option.frequency*100}%"></i></span>
            <strong>${amount(ev[i])}</strong><span>${amount(best-ev[i])}</span></div>`;
        }).join('');
        target.innerHTML=`<section class="rr-answer" data-policy-result data-index="${chosen}" data-ev="${ev[chosen]}" data-loss="${best-ev[chosen]}">
          <div class="rr-title"><strong>${title}</strong><small>按解再练 · 第 ${row.n} 步</small></div>
          <p class="rr-pick">你选了 ${esc(actionName(a))}，EV ${amount(ev[chosen])} 筹码。${cover}${uncertain?esc(policy.reason):''}</p>
          <div class="rr-row rr-head"><span>行动</span><span>频率</span><span>EV</span><span>距最高</span></div>
          ${rows}
          <div class="transport"><button data-policy-again>再练这一步</button>${next?'<button class="primary" data-policy-next>下一步 · '+street[next.h.street]+'</button>':''}
          <button class="plain" data-policy-back>整手复盘</button></div></section>`;
        target.onclick=event=>{
          if(!allowed(state)||!panel.hidden)return;
          if(event.target.closest('[data-policy-again]'))retry(state,row,policy);
          if(event.target.closest('[data-policy-next]')&&next)retry(state,next);
          if(event.target.closest('[data-policy-back]'))open();
        };
        target.scrollIntoView({block:'nearest'});
      };
    }));
  }
  function solution(row,spot,iterations,source){
    const {index,actions,paid,uncertain}=spot;
    const ev=actions.map(a=>decisionEV(a,paid));
    const loss=Math.max(...ev)-ev[index];
    const name=actionName;
    const items=actions.map((a,i)=>`
      <tr data-hand-policy data-ev="${ev[i]}" data-frequency="${a.frequency}" data-original="${i===index}">
        <th scope="row">${esc(name(a))}${i===index?'<small>原选择</small>':''}</th>
        <td data-solved-frequency>${freq(a.frequency)}</td><td data-solved-ev>${amount(ev[i])}</td>
      </tr>`).join('');
    const best=ev.indexOf(Math.max(...ev)),selected=actions[index];
    return `<details data-hand-solved data-loss="${loss}" ${row===source?'open':''}>
      <summary>求解 · ${esc(name(selected))} · EV ${amount(ev[index])} · ${uncertain?'只作比较':loss>0?'差 '+amount(loss):'达到最高估值'}</summary>
      <table aria-label="第 ${row.n} 次决策求解策略"><thead><tr><th>打法</th><th>策略频率</th><th>EV</th></tr></thead><tbody>${items}</tbody></table>
      <p>${loss>0?'原选择比 '+esc(name(actions[best]))+' 低 '+amount(loss)+' 筹码。':''}${uncertain?esc(spot.reason):''}${row.drill.cover?'全压按实际可争金额计算。':''}来自第 ${source.n} 步的 ${fmt(iterations)} 轮求解，按当时的双方范围和下注树估值。</p>
    </details>`;
  }
  function listen(state,source,key){
    if(!allowed(state))return;
    // Only the most recently requested solve for a spot can update it.
    source.channel?.close();
    const channel=source.channel=new BroadcastChannel('pokerlab-solved-'+key);
    const id=++state.serial;
    channel.onmessage=({data})=>{
      channel.close();
      if(!allowed(state)||source.channel!==channel)return;
      const expected=state.list.filter(row=>row.i<=source.i&&row.h.street!=='preflop');
      const root=state.frames.find(f=>f.street==='flop');
      const paid=root?.seats[source.h.actor]?.paid;
      const hole=state.mine.cards;
      const error=()=>{source.node.querySelector('.hr-return').textContent='无法核对本次解，请在求解页查看。';};
      if(!data||![hole.join(''),hole[1]+hole[0]].includes(data.combo)||!Number.isSafeInteger(paid)||
        !Number.isSafeInteger(data.iterations)||data.iterations<1||!Array.isArray(data.spots)||
        expected.length!==data.spots.length||!data.spots.at(-1)||!expected.every((row,i)=>
          data.spots[i]===null||matching(row,data.spots[i],data.side,paid)))return error();
      expected.forEach((row,i)=>{
        if(!data.spots[i]||row.solutionId>id)return;
        const box=row.node.querySelector('.hr-solve');
        box.innerHTML=solution(row,data.spots[i],data.iterations,source);
        row.node.querySelector('.hr-board').innerHTML=cards(row.h.board);
        row.node.querySelector('.hr-return').textContent='';
        row.solutionId=id;
        row.policy=data.spots[i];
        row.node.querySelector('[data-hand-retry]').textContent='按解再练';
        row.node.querySelector('[data-hand-drill]').textContent='重新求解 ↗';
        if(row.result)row.node.querySelector('.hr-result').innerHTML=verdict(row);
      });
      progress(state);
    };
  }
  function verdict(row){
    const {rows,best,index,gap,se,confirmed,model,warning,samples}=row.result;
    const picked=rows[index],top=rows[best],behind=gap>0;
    const flag=!confirmed?'尚难区分':behind?'值得重练':'原选择领先';
    const css=!confirmed?'uncertain':behind?'revisit':'ahead';
    const items=rows.map((a,i)=>({a,i})).sort((a,b)=>b.a.ev-a.a.ev);
    const table=items.map(({a,i})=>`
      <tr data-hand-row data-ev="${a.ev}" data-action="${a.action}" data-to="${a.to}"
          data-original="${i===index}" data-best="${i===best}">
        <th scope="row">${esc(a.label)}${i===index?'<small>原选择</small>':''}</th>
        <td>${amount(a.ev)}</td><td>${amount(a.se)}</td>
      </tr>`).join('');
    // Each loss belongs to this prefix alone. Never add losses on
    // counterfactual lines, or equate a sampled ranking with a solution.
    const comparison=`<div class="hr-comparison ${css}">
      <div><small>原选择</small>${esc(picked.label)} <span>EV</span> <b>${amount(picked.ev)}</b></div>
      ${behind?'<div><small>估值最高</small>'+esc(top.label)+' <span>EV</span> <b>'+amount(top.ev)+'</b></div>':''}
      <div class="hr-flag"><b>${flag}</b>${behind?' · 差 '+amount(gap):''}</div>
    </div>
    <details data-hand-more>
      <summary>${esc(model)} · 查看 ${rows.length} 种打法的 EV</summary>
      <table aria-label="第 ${row.n} 次决策的候选动作"><thead>
        <tr><th>打法</th><th>EV</th><th>标准误</th></tr></thead><tbody>${table}</tbody></table>
      <p>${fmt(samples)} 组样本${behind?' · EV 差的配对标准误 '+amount(se):''}。${esc(warning||'')}${row.data.assumedRake&&!warning?.includes('抽水')?'牌谱未记录抽水，按零抽水估算。':''}</p>
    </details>`;
    return row.solutionId?'<details><summary>另看模拟估值 · 下注选项和假设可能不同</summary>'+comparison+'</details>':comparison;
  }
  function progress(state){
    const {list,job}=state,eligible=list.filter(r=>r.data),done=eligible.filter(r=>r.result);
    const errors=eligible.filter(r=>r.error).length;
    const run=el('hand-report-run'),stop=el('hand-report-stop');
    run.hidden=!!job||done.length===eligible.length;
    stop.hidden=!job;
    run.textContent=!state.started?list.some(r=>r.solutionId)?'另算模拟 EV':'分析本手':done.length+errors===eligible.length?'重试未成功的决策':'继续分析';
    const status=state.started?`已算 ${done.length} / ${eligible.length}${job?' · 正在分析第 '+state.current+' 步':errors?' · '+errors+' 步待重试':done.length!==eligible.length?' · 已暂停':''}`:
      list.some(r=>r.solutionId)?'求解结果已收到 · '+list.filter(r=>r.solutionId).length+' 步':eligible.length?'先重练，或分析后查看原选择与各项 EV。':'这手牌缺少可核验的决策。';
    el('hand-report-status').textContent=status;
    const revisit=done.filter(r=>!r.solutionId&&r.result.confirmed&&r.result.gap>0)
      .sort((a,b)=>b.result.gap-a.result.gap);
    const pick=revisit[0];
    const filter=el('hr-filter');
    filter.hidden=!!job||!pick||list.length===revisit.length;
    if(filter.hidden)state.filtered=false;
    filter.setAttribute('aria-pressed',!!state.filtered);
    filter.textContent=state.filtered?'显示全部决策':'只看值得重练的 '+revisit.length+' 步';
    for(const row of list)row.node.hidden=!!state.filtered&&!revisit.includes(row);
    const expand=el('hr-expand');
    expand.hidden=!!job||!list.some(row=>!row.node.hidden&&(row.solutionId||row.result));
    expand.textContent=state.expanded?'收起 EV':'展开所有 EV';
    if(state.expanded)panel.querySelectorAll('li details').forEach(d=>d.open=true);
    const lead=el('hr-focus');
    lead.hidden=!!job||!pick;
    if(!lead.hidden){
      lead.dataset.pick=pick.i;
      lead.textContent='重练第 '+pick.n+' 步 · 模拟 EV 差 '+amount(pick.result.gap).replace('&lt;','<')+' 筹码 →';
    }
  }
  async function run(state){
    if(!live(state)||state.job)return;
    const job=state.job=new AbortController();
    const current=()=>live(state)&&state.job===job;
    state.started=true;
    for(const row of state.list){
      if(!current())return;
      if(!row.data||row.result)continue;
      row.error=false;
      state.current=row.n;
      progress(state);
      const box=row.node.querySelector('.hr-result');
      box.textContent='正在比较打法…';
      const cleanup=()=>{box.textContent='';};
      job.signal.addEventListener('abort',cleanup,{once:true});
      try{
        const result=await window.riverReview.evaluateOriginal(row.h,row.data,{signal:job.signal});
        if(!current())return;
        row.result=result;
        box.innerHTML=verdict(row);
        row.node.querySelector('.hr-board').innerHTML=cards(row.h.board);
      }catch{
        if(!current())return;
        row.error=true;
        row.result=null;
        box.textContent='本次没有取得可信的 EV，可以重试或单独重练。';
      }finally{
        job.signal.removeEventListener('abort',cleanup);
      }
    }
    if(!current())return;
    state.job=null;
    progress(state);
  }
  function back(state){
    cancel(state);
    state.scroll=dialog.scrollTop;
    body.hidden=button.hidden=false;
    panel.hidden=true;
    dialog.scrollTop=state.replayScroll;
    button.focus({preventScroll:true});
  }
  function render(state){
    const {list,frames,hero,mine}=state;
    for(const row of list){
      row.data=window.historyStudy.prepare(frames,row.i,hero);
      row.drill=row.data&&state.drillSource(row.i);
    }
    const {sb,bb,seats}=frames[0];
    panel.innerHTML=`<header>
      <div class="hr-hole">${cards(mine.cards)}</div>
      <div><h3>整手复盘</h3><small>${seats.length} 人桌${Number.isSafeInteger(sb)&&Number.isSafeInteger(bb)?' · '+fmt(sb)+'/'+fmt(bb):''} · ${list.length} 次决策 · 筹码</small></div>
      <button id="hand-report-close">返回回放</button>
    </header>
    <div class="hr-run">
      <span id="hand-report-status" role="status"></span>
      <button id="hand-report-run" class="primary">分析本手</button>
      <button id="hand-report-stop" hidden>暂停</button>
    </div>
    <button id="hr-focus" hidden></button>
    <div class="hr-controls"><button id="hr-filter" class="plain" hidden></button>
      <button id="hr-expand" class="plain" hidden></button></div>
    <ol>${list.map(fragment).join('')}</ol>
    <details class="hr-info"><summary>怎样读这些结果？</summary>
      <p>EV 是从当前决策起算的预期净收益，单位为筹码。不同步骤的 EV 差不能相加。</p>
      <p>服务器根据你的手牌和当时的公开局面模拟后续打法。差距落在误差范围内时，暂不判定优劣。</p>
      <p>双人翻后可选「求解重练」。在新窗口答题后，回到这里查看策略和 EV。</p>
    </details>`;
    list.forEach(row=>row.node=panel.querySelector('[data-frame="'+row.i+'"]'));
    progress(state);
  }
  function open(){
    const state=active;
    if(!allowed(state)||!panel.hidden)return;
    state.stop();
    state.replayScroll=dialog.scrollTop;
    body.hidden=button.hidden=true;
    panel.hidden=false;
    if(!panel.childElementCount)render(state);
    dialog.scrollTop=state.scroll||0;
    el('hand-report-close').focus({preventScroll:true});
  }
  panel.onclick=e=>{
    const state=active,b=e.target.closest('button');
    if(!live(state)||!b||b.hidden||b.disabled)return;
    if(b.id==='hand-report-close')return back(state);
    if(b.id==='hand-report-run')return run(state);
    if(b.id==='hand-report-stop')return cancel(state);
    if(b.id==='hr-filter'){
      state.filtered=!state.filtered;
      progress(state);
      return;
    }
    if(b.id==='hr-expand'){
      state.expanded=!state.expanded;
      panel.querySelectorAll('li details').forEach(d=>d.open=state.expanded);
      progress(state);
      return;
    }
    const row=state.list.find(r=>String(r.i)===(b.dataset.pick??b.closest('[data-frame]')?.dataset.frame));
    if(!row)return;
    const action=b.hasAttribute('data-hand-jump')?'jump':b.hasAttribute('data-hand-drill')?'drill':'retry';
    if(action==='drill'&&!row.drill||action==='retry'&&!row.data)return;
    if(action==='drill'){
      cancel(state);
      state.drill(row.i,key=>listen(state,row,key));
      return;
    }
    back(state);
    if(action==='retry')retry(state,row);
    else state.go(row.i,action);
  };
  button.onclick=open;
  window.addEventListener('pagehide',reset);
  window.handReview={open,attach,reset};
})();
