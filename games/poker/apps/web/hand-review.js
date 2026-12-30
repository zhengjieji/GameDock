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
    active={frames,hero,stop,go,drillSource,drill,list,mine,expanded:true,serial:0,owner:window.riverAccount?.username};
    button.hidden=false;
  }
  function fragment(row){
    const {i,h,n,data,drill}=row;
    const call=data&&h.legal.call_add;
    const price=call&&window.callEquity?.closingPrice(h);
    return `<li data-frame="${i}">
      <div class="hr-spot"><span class="hr-count">${n}</span>
        <div class="hr-context"><strong>${street[h.street]}</strong>
          <small>底池 ${fmt(h.pot)}${data?(call?' · 需跟 '+fmt(call):' · 可过牌'):''}</small></div>
        <div class="hr-board"></div>
        <div class="hr-buttons">
          <button data-hand-jump>回放</button>
          ${data?'<button data-hand-retry>重练</button>':''}
          ${drill?'<button data-hand-drill title="根据公开行动估算双方范围，在新标签页重练">用求解器重练 ↗</button>':''}
        </div>
      </div>
      ${price?'<small class="hr-price" data-closing-price>'+esc(price)+'</small>':''}
      <div class="hr-return" role="status"></div><div class="hr-solve"></div>
      <div class="hr-result">${data?'':'无法核对原行动或筹码，只能回放。'}</div>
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
        <div class="rr-title"><strong>你会怎么打？</strong><small>按策略重练 · 第 ${row.n} 步</small></div>
        <div class="rr-options">${actions.map((a,i)=>'<button data-policy-answer="'+i+'" data-move="'+move(a)+'">'+esc(actionName(a))+'</button>').join('')}</div>
        <small class="rr-disclosure">选项来自本次求解，重练不计分。${row.drill.cover?'全压按有效筹码比较。':''}</small>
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
        const cover=nominal>a.to?'实际下注到 '+fmt(nominal)+'，对手最多跟到 '+fmt(a.to)+'。':'';
        const next=state.list.find(r=>r.i>row.i&&r.policy);
        const title=esc(a.verdict);
        const rows=actions.map((option,i)=>{
          const tags=[i===index?'原行动':'',i===chosen?'你选的':'',ev[i]===best?'最高':''].filter(Boolean).join(' · ');
          return `<div class="rr-row${i===chosen?' selected':''}${!uncertain&&ev[i]===best?' leading':''}"
             data-policy-row data-ev="${ev[i]}" data-frequency="${option.frequency}">
            <div>${esc(actionName(option))}<small>${tags}</small></div>
            <span class="rr-frequency">${freq(option.frequency)}<i style="width:${option.frequency*100}%"></i></span>
            <strong>${amount(ev[i])}</strong><span>${amount(best-ev[i])}</span></div>`;
        }).join('');
        target.innerHTML=`<section class="rr-answer" data-policy-result data-index="${chosen}" data-ev="${ev[chosen]}" data-loss="${best-ev[chosen]}">
          <div class="rr-title"><strong>${title}</strong><small>按策略重练 · 第 ${row.n} 步</small></div>
          <p class="rr-pick">你选了 ${esc(actionName(a))}，EV ${amount(ev[chosen])} 筹码。${cover}${uncertain?esc(policy.reason):''}</p>
          <div class="rr-row rr-head"><span>行动</span><span>频率</span><span>EV</span><span>EV 差</span></div>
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
  function solution(spot,iterations,source,drill){
    const {index,actions,paid,uncertain}=spot;
    const rows=actions.map((a,i)=>{
      let label=actionName(a);
      if(i===index&&drill.cover&&drill.path.at(-1)!==drill.stack){
        const type=drill.cover.all_in?'全压至 ':drill.original.kind==='bet'?'下注 ':'加注到 ';
        label=type+fmt(drill.cover.to)+'（有效 '+fmt(drill.stack)+'）';
      }
      return {label,ev:decisionEV(a,paid),frequency:a.frequency};
    });
    const top=Math.max(...rows.map(a=>a.ev)),gap=top-rows[index].ev;
    const best=gap?rows.findIndex(a=>a.ev===top):index;
    return {index,rows,best,gap,policy:true,model:'范围求解',confirmed:!uncertain,
      warning:uncertain?spot.reason:'',missed:!uncertain&&spot.missed===true,
      grade:uncertain?'仅供比较':actions[index].verdict,
      method:'第 '+source.n+' 步 · '+fmt(iterations)+' 轮求解'};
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
      const error=()=>{source.node.querySelector('.hr-return').textContent='未能核对求解结果，请到求解页查看。';};
      if(!data||![hole.join(''),hole[1]+hole[0]].includes(data.combo)||!Number.isSafeInteger(paid)||
        (data.rake_bps??0)!==(source.h.rake_bps??0)||(data.rake_bps&&data.rake_cap!==source.h.rake_cap)||
        !Number.isSafeInteger(data.iterations)||data.iterations<1||!Array.isArray(data.spots)||
        expected.length!==data.spots.length||!data.spots.at(-1)||!expected.every((row,i)=>
          data.spots[i]===null||matching(row,data.spots[i],data.side,paid)))return error();
      expected.forEach((row,i)=>{
        if(!data.spots[i]||row.solutionId>id)return;
        const box=row.node.querySelector('.hr-solve');
        row.solved=solution(data.spots[i],data.iterations,source,row.drill);
        box.innerHTML=comparison(row,row.solved,state.expanded);
        row.node.querySelector('.hr-board').innerHTML=cards(row.h.board);
        row.node.querySelector('.hr-return').textContent='';
        row.solutionId=id;
        row.policy=data.spots[i];
        row.node.querySelector('[data-hand-retry]').textContent='按策略重练';
        row.node.querySelector('[data-hand-drill]').textContent='重新求解 ↗';
        if(row.result)row.node.querySelector('.hr-result').innerHTML=comparison(row,row.result,false);
      });
      progress(state);
    };
  }
  // Only one model is primary at a time. An imprecise policy stays visible
  // but cannot turn the same decision into a confirmed rollout mistake.
  const evidence=row=>row.solved||row.result;
  const revisit=result=>result?.confirmed&&result.gap>0&&(!result.policy||result.missed);
  function comparison(row,result,expand){
    const {rows,best,index,gap,se,confirmed,model,warning,samples,policy}=result;
    const picked=rows[index],top=rows[best],behind=gap>0;
    const secondary=!policy&&row.solved;
    const trained=!policy&&Number.isFinite(picked.frequency);
    const players=row.h.seats.filter(s=>s.state!=='folded').length;
    const policyEV=(policy||trained)?rows.reduce((sum,a)=>sum+a.ev*a.frequency,0):null;
    const flag=policy?result.grade:!confirmed?'仅供比较':behind?'建议重练':'原行动领先';
    const css=!confirmed?'uncertain':revisit(result)?'revisit':'ahead';
    const items=rows.map((a,i)=>({a,i}));
    if(!policy)items.sort((a,b)=>b.a.ev-a.a.ev);
    const table=items.map(({a,i})=>{
      const original=i===index,highest=a.ev===top.ev,loss=top.ev-a.ev;
      const alias=trained&&a.representative!==i;
      const group=trained&&rows.some((r,j)=>j!==i&&r.representative===i);
      const tags=[original?'原行动':'',highest?(confirmed?'最高 EV':'估值最高'):'',group?'合并频率':''].filter(Boolean);
      const stats=policy?'data-hand-policy data-frequency="'+a.frequency+'"':
        'data-hand-row data-action="'+a.action+'" data-to="'+a.to+'"'+
        (trained&&!alias?' data-frequency="'+a.frequency+'"':'');
      const rate=!trained&&!policy?'':alias?'同'+esc(rows[a.representative].label):
        '<span class="hr-rate">'+freq(a.frequency)+'<i style="width:'+a.frequency*100+'%"></i></span>';
      return `<tr ${stats} data-ev="${a.ev}" data-loss="${loss}" data-original="${original}" data-best="${i===best}">
        <th scope="row">${esc(a.label)}${tags.length?'<small>'+tags.join(' · ')+'</small>':''}</th>
        <td${policy?' data-solved-frequency':''}>${policy||trained?rate:amount(a.se)}</td>
        <td${policy?' data-solved-ev':''}>${amount(a.ev)}</td><td>${amount(loss)}</td>
      </tr>`;
    }).join('');
    const note=policy?result.method+(row.drill.cover?' · 全压按有效筹码计算':''):
      fmt(samples)+' 组样本'+(behind?' · EV 差的配对标准误 '+amount(se):'')+'。';
    const caution=warning||'';
    const multiway=result.multiway&&[...new Set([index,best])]
      .filter(i=>rows[i].action!=='fold')
      .map(i=>esc(rows[i].label)+' → '+freq(result.multiway[i])).join(' · ');
    const compact=(label,a)=>{
      const rate=trained?rows[a.representative].frequency:a.frequency;
      return '<span><small>'+label+'</small>'+esc(a.label)+
        (Number.isFinite(rate)?' <small>'+freq(rate)+(trained&&rows[a.representative]!==a?' 合并':'')+'</small>':'')+
        ' <b>EV '+amount(a.ev)+'</b></span>';
    };
    return `<details ${policy?'data-hand-solved':'data-hand-more'} data-loss="${gap}"
        ${secondary?'data-secondary':'data-primary'} ${expand&&!secondary?'open':''} class="${css}">
      <summary>
        <span class="hr-model">${secondary?'对照 · ':''}${!policy&&players>2?players+' 人在池 · ':''}${esc(model)}</span>
        ${policyEV===null?'':'<span class="hr-policy" data-hand-expectation="'+policyEV+'">策略 EV <b>'+amount(policyEV)+'</b></span>'}
        <span class="hr-comparison">${compact('原行动',picked)}${behind?compact(confirmed?'最高 EV':'估值最高',top):''}</span>
        <span class="hr-flag"><b>${esc(secondary?'模拟对照':flag)}</b>${behind?' · EV 差 '+amount(gap):''}</span>
      </summary>
      <table aria-label="第 ${row.n} 次决策 · ${esc(model)}"><thead>
        <tr><th>行动</th><th>${policy?'策略频率':trained?'训练频率':'标准误'}</th><th>EV</th><th>${policy&&confirmed?'EV 损失':'EV 差'}</th></tr>
      </thead><tbody>${table}</tbody></table>
      <p>${multiway?'<span class="hr-multi">本街至少两家跟注或加注的比例　'+multiway+'</span><br>':''}
        ${caution?'<span>'+esc(caution)+'</span> ':''}${note}</p>
    </details>`;
  }
  function primary(){
    return [...panel.querySelectorAll('li:not([hidden]) details[data-primary]')];
  }
  function updateExpand(){
    const allOpen=primary().every(d=>d.open);
    el('hr-expand').textContent=allOpen?'收起明细':'展开明细';
  }
  function locate(row){
    const detail=row.node.querySelector('[data-primary]');
    if(detail)detail.open=true;
    const target=detail?.querySelector('summary')||row.node.querySelector('[data-hand-jump]');
    target.focus({preventScroll:true});
    row.node.scrollIntoView({block:'start'});
  }
  function navigation(state){
    const select=el('hr-jump');
    const visible=state.list.filter(row=>!row.node.hidden);
    select.hidden=!!state.job||visible.length<2||!visible.some(evidence);
    if(select.hidden)return;
    const options=visible.map(row=>{
      const result=evidence(row),prefix=row.n+' · '+street[row.h.street];
      if(!result)return new Option(prefix+' · 未分析',row.i);
      const {rows,index,best,confirmed,gap}=result;
      const top=gap&&confirmed?' → '+rows[best].label:'';
      const status=!confirmed?'仅供比较':gap?'EV 差 '+amount(gap).replace('&lt;','<'):'最高 EV';
      return new Option(prefix+' · '+rows[index].label+top+' · '+status,row.i);
    });
    select.replaceChildren(new Option('选择步骤',''),...options);
  }
  function progress(state){
    const {list,job}=state,eligible=list.filter(r=>r.data),done=eligible.filter(r=>r.result);
    const errors=eligible.filter(r=>r.error).length;
    const run=el('hand-report-run'),stop=el('hand-report-stop');
    run.hidden=!!job||done.length===eligible.length;
    stop.hidden=!job;
    run.textContent=!state.started?list.some(r=>r.solutionId)?'模拟估算 EV':'分析本手':done.length+errors===eligible.length?'重新分析失败项':'继续分析';
    const status=state.started?`已分析 ${done.length} / ${eligible.length}${job?' · 正在分析第 '+state.current+' 步':errors?' · '+errors+' 步待重试':done.length!==eligible.length?' · 已暂停':''}`:
      list.some(r=>r.solutionId)?'已有求解结果 · '+list.filter(r=>r.solutionId).length+' 步':eligible.length?'分析后可对比每一步的原行动和最高 EV 行动，也可以直接重练。':'这份牌谱没有可分析的行动。';
    el('hand-report-status').textContent=status;
    const assumption=panel.querySelector('.hr-assumption');
    if(assumption)assumption.hidden=!state.started&&!list.some(r=>r.solved);
    const priority=list.filter(r=>revisit(evidence(r))).sort((a,b)=>evidence(b).gap-evidence(a).gap);
    const pick=priority[0];
    const filter=el('hr-filter');
    filter.hidden=!!job||!pick||list.length===priority.length;
    if(filter.hidden)state.filtered=false;
    filter.setAttribute('aria-pressed',!!state.filtered);
    filter.textContent=state.filtered?'全部步骤':'建议重练 ('+priority.length+')';
    for(const row of list)row.node.hidden=!!state.filtered&&!priority.includes(row);
    navigation(state);
    el('hand-report-status').classList.toggle('hr-complete',!!done.length&&done.length===eligible.length);
    const expand=el('hr-expand');
    expand.hidden=!!job||!primary().length;
    updateExpand();
    const lead=el('hr-focus'),view=el('hr-view');
    view.hidden=lead.hidden=!!job||!pick;
    if(!lead.hidden){
      const {gap,policy}=evidence(pick);
      view.dataset.pick=lead.dataset.pick=pick.i;
      view.textContent=(policy?'求解':'模拟')+' EV 差 '+amount(gap).replace('&lt;','<')+' ↓';
      view.setAttribute('aria-label','查看第 '+pick.n+' 步 · '+view.textContent);
      lead.textContent='重练第 '+pick.n+' 步';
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
        box.innerHTML=comparison(row,row.result,state.expanded);
        row.node.querySelector('.hr-board').innerHTML=cards(row.h.board);
      }catch{
        if(!current())return;
        row.error=true;
        row.result=null;
        box.textContent='暂时无法可靠估算 EV，请重试或直接重练。';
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
      <div><h3>整手复盘</h3><small>${seats.length} 人桌${Number.isSafeInteger(sb)&&Number.isSafeInteger(bb)?' · '+fmt(sb)+'/'+fmt(bb):''} · ${list.length} 次决策 · 单位为筹码</small></div>
      <button id="hand-report-close" aria-label="返回回放"><span>返回</span>回放</button>
    </header>
    <div class="hr-controls">
      <span id="hand-report-status" role="status"></span>
      <button id="hand-report-run" class="primary">分析本手</button>
      <button id="hand-report-stop" hidden>暂停</button>
      <select id="hr-jump" hidden aria-label="选择步骤"></select>
      <button id="hr-view" class="plain" hidden></button>
      <button id="hr-focus" hidden></button>
      <button id="hr-filter" class="plain" hidden></button>
      <button id="hr-expand" class="plain" hidden></button>
    </div>
    ${list.some(r=>r.data?.assumedRake)?'<p class="hr-assumption" hidden>牌谱未记录抽水，按无抽水估算。</p>':''}
    <ol>${list.map(fragment).join('')}</ol>
    <details class="hr-info"><summary>如何看懂 EV 和策略频率？</summary>
      <p>EV 是从这一步开始计算的预期净收益。EV 差等于最高 EV 减去该行动的 EV。不同步骤的差值不能相加。</p>
      <p>策略 EV 按各行动的频率加权计算。翻前训练频率来自自我对弈。翻后模拟只估算收益，标准误反映抽样误差。</p>
      <p>标为「仅供比较」的决策不计入重练建议。可以先练 EV 差最大的一步。</p>
      <p>翻牌后只剩两人时，可选「用求解器重练」。在新标签页作答后，回到这里查看策略和 EV。</p>
    </details>`;
    list.forEach(row=>row.node=panel.querySelector('[data-frame="'+row.i+'"]'));
    el('hr-jump').onchange=e=>{
      const select=e.target;
      if(!live(state)||!select.value)return;
      const row=list.find(item=>String(item.i)===select.value);
      select.value='';
      if(row&&!row.node.hidden)locate(row);
    };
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
  panel.addEventListener('toggle',e=>{
    if(live(active)&&e.target.matches('details[data-primary]'))updateExpand();
  },true);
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
      const details=primary();
      state.expanded=!details.every(d=>d.open);
      details.forEach(d=>d.open=state.expanded);
      updateExpand();
      return;
    }
    const row=state.list.find(r=>String(r.i)===(b.dataset.pick??b.closest('[data-frame]')?.dataset.frame));
    if(!row)return;
    if(b.id==='hr-view')return locate(row);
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
