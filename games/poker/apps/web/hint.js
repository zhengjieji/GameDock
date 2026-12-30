'use strict';
// The room code and token stay in the request headers. Replies cannot be applied to another turn.
function modelName(id) {
  return {conditioned_v1:'本手范围推断 V1',conditioned_v2:'本手范围推断 V2',conditioned_v3:'本手范围推断 V3'}[id]||'默认范围';
}
function trainingHint() {
  if (!ticket || !state?.hand?.legal || state.hand.timeout_ready) return;
  const owner=ticket, version=state.seq, hand=state.hand;
  const account=window.riverAccount,identity=account.username;
  const hero=hand.seats[hand.actor],bb=state.bb;
  if(hero?.roster_index!==state.me)return;
  const hu=account.canStudy&&hand.seats.length===2&&
    ['flop','turn','river'].includes(hand.street)&&hero.cards?.length===2;
  const actor=hand.actor===hand.button?'ip':'oop';
  const current=()=>ticket===owner&&identity===account.username&&state?.seq===version&&
    state.hand?.actor===hand.actor&&state.me===hero.roster_index&&state.hand.legal&&!state.hand.timeout_ready;
  const quote=callQuote(hand);
  const amount=n=>money(n,bb), unit=tableSettings.bb?'BB':'筹码';
  const passive=quote.title+(quote.add?' '+amount(quote.add):'');
  const closingPrice=window.callEquity?.closingPrice(hand,amount);
  const live=hand.seats.some(p=>p.bet>0);
  function label(a){
    if(a.action==='fold')return '弃牌';
    if(a.action==='check'||a.action==='call')return passive;
    const cap=hero.bet+hero.stack;
    const jam=a.action==='all_in'||a.to===cap;
    if(jam&&quote.add===hero.stack)return passive;
    const total=jam?cap:a.to;
    const title=jam?(hero.bet?'全压至':'全压'):(live?'加注到':'下注');
    return title+' '+amount(total)+(hero.bet?'，再投入 '+amount(total-hero.bet):'');
  }
  const ev=n=>n==null?'—':!tableSettings.bb?Number(n).toLocaleString('en-US',{maximumFractionDigits:4}):n===0?'0':
    (n<0?'−':'')+inBigBlinds(Math.abs(n),bb).replace(/ BB$/,'');
  modal('训练提示',`<form id="suggest-form">
    <p id="hint-price">第 ${state.hand_no} 手 · ${esc(street[hand.street])} · 总底池 ${esc(amount(hand.pot))}${tableSettings.bb?'':' 筹码'}
      <br><strong class="accent">${esc(passive)}</strong>
      ${quote.capped&&(!closingPrice||state.rake_bps)?`<br>跟注后可争底池 <b>${esc(amount(quote.gross))}</b>${closingPrice?'':' · 按当前投入'}${state.rake_bps?' · 抽水前':''}`:''}
      ${closingPrice?'<br><span data-closing-price>'+esc(closingPrice)+'</span>':''}</p>
    ${hu?`<div class="hint-tabs" role="radiogroup" aria-label="提示来源">
      <label><input type="radio" name="source" value="sample" checked><span>模拟搜索</span></label>
      <label><input type="radio" name="source" value="study"><span>我的求解</span></label>
    </div>`:''}
    <div id="hint-search">
    <label>搜索时限<select id="hint-ms"><option value="100">100 ms</option><option value="250">250 ms</option><option value="1000">1 秒</option></select></label>
    ${hand.street==='preflop'?'<label>翻前策略<select id="hint-mode"><option value="rollout">模拟搜索</option><option value="book">策略库辅助搜索</option></select></label>':''}
    <label>模拟对手范围<select id="hint-range"><option value="legacy">默认范围</option><option value="conditioned_v2">根据本手的公开行动估算 · V2 试用</option>${hand.street==='preflop'?'<option value="conditioned_v3">翻牌前估算 · V3 试用</option>':''}<option value="conditioned_v1">范围推断 · V1</option></select></label>
    </div>
    ${hu?`<div id="hint-studies" hidden>
      <div class="review-board" aria-label="你的手牌与公共牌">${hero.cards.map(card).join('')}<span></span>${hand.board.map(card).join('')}</div>
      <label id="hint-choices">匹配当前行动的求解<select id="hint-study"></select></label>
      <small id="hint-match" role="status"></small>
      <label id="hint-manual" hidden>已完成的任务编号
        <input autocomplete="off" autocapitalize="off" spellcheck="false" id="hint-job" disabled
          placeholder="粘贴 32 位任务编号" aria-describedby="hint-match"></label>
    </div>`:''}
    <button class="primary" type="submit">计算建议</button>
    </form><div id="hint-result" aria-live="polite"></div>`);
  const dialog=el('dialog'),form=el('suggest-form'),result=el('hint-result');
  const submit=form.querySelector('button[type=submit]'),search=el('hint-search');
  const panel=el('hint-studies'),select=el('hint-study'),input=el('hint-job'),match=el('hint-match');
  let studies=[],revision=0,applying=false;
  const usesStudy=()=>hu&&form.elements.source.value==='study';
  const valid=()=>dialog.open&&result===el('hint-result')&&current()&&(!usesStudy()||account.canStudy);
  const selected=()=>select?.value&&select.value!=='manual'?studies[Number(select.value)]:null;
  const jobId=()=>!usesStudy()?'':selected()?.job||(input.disabled?'':input.value.trim().toLowerCase());
  const validId=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
  const unmatched=quote.capped?hand.pot+quote.add-quote.gross:0;
  const matches=s=>validId(s?.job)&&s.actor===actor&&s.pot===hand.pot-unmatched&&(s.unmatched??0)===unmatched&&
    s.board?.length===hand.board.length&&s.board.every((card,i)=>card===hand.board[i]);
  const side=actor==='oop'?'先手 OOP':'后手 IP';
  const title=s=>'#'+s.job.slice(-6)+' · '+(['','','','翻牌','转牌','河牌'][s.root_board.length]||'本街')+'起 · '+fmt(s.iterations)+' 轮';
  function discard(){
    revision++;
    studies=[];
    form.replaceChildren();
    result.replaceChildren();
    if(el('suggest-form')===form&&dialog.open)dialog.close();
    window.removeEventListener('pokerlab-account-reset',discard);
    window.removeEventListener('pagehide',discard);
  }
  dialog.addEventListener('close',discard,{once:true});
  window.addEventListener('pokerlab-account-reset',discard);
  window.addEventListener('pagehide',discard);
  function resetAnswer(){
    revision++;
    submit.hidden=false;
    result.textContent=usesStudy()?'按所选范围和下注树计算，查看策略不会下注。':
      '按你的手牌和公开信息模拟，查看建议不会下注。';
    submit.disabled=applying||usesStudy()&&!validId(jobId());
    submit.textContent=usesStudy()?'查看策略与 EV':'计算建议';
  }
  function chooseStudy(){
    const chosen=selected();
    const manual=select.value==='manual';
    el('hint-manual').hidden=input.disabled=!manual;
    if(!manual)input.value='';
    if(chosen){
      match.textContent=side+' · 起点底池 '+amount(chosen.root_pot)+' · 有效筹码 '+amount(chosen.stack)+
        (chosen.lock_count?' · 含锁定':'');
    }else if(studies.length){
      match.textContent=manual?'请在「范围分析」中复制已完成的任务编号。':
        side+' · '+studies.length+' 个求解与本手行动路线匹配。';
    }
    resetAnswer();
  }
  async function loadStudies(){
    if(!valid())return;
    panel.hidden=!usesStudy();
    search.hidden=usesStudy();
    studies=[];
    input.disabled=el('hint-manual').hidden=true;
    input.value='';
    select.replaceChildren();
    el('hint-choices').hidden=true;
    resetAnswer();
    if(!usesStudy())return;
    const requested=revision;
    const owned=identity===null?account.tableJobs():null;
    match.textContent='正在查找匹配的牌局…';
    try{
      const data=await request('decisions/studies',{seq:version,...(owned?{jobs:owned}:{})},owner);
      if(!valid()||requested!==revision)return;
      if(data.seq!==version){match.textContent='牌局已变化，请重新打开提示。';return;}
      studies=data.studies.filter(s=>matches(s)&&(!owned||owned.includes(s.job)));
      if(!studies.length)match.textContent=(owned?'当前标签页':'当前账号')+
        '没有匹配的求解。可以粘贴任务编号，或切回模拟搜索。';
    }catch(error){
      if(!valid()||requested!==revision)return;
      if([401,403,408,409].includes(error.status)){match.textContent='暂时无法读取，请确认仍在桌上并轮到你行动。';return;}
      match.textContent='暂时无法列出求解。可以粘贴任务编号，或切回模拟搜索。';
    }
    select.replaceChildren(new Option('选择求解…',''),...studies.map((s,i)=>new Option(title(s),String(i))),
      new Option('手动输入任务编号…','manual'));
    el('hint-choices').hidden=!studies.length;
    select.value=studies.length?'':'manual';
    chooseStudy();
  }
  if(hu){
    for(const option of form.elements.source)option.onchange=loadStudies;
    select.onchange=chooseStudy;
    input.oninput=resetAnswer;
  }
  search.onchange=resetAnswer;
  resetAnswer();
  function caution(s,actions){
    const top=Math.max(...actions.map(a=>a.ev));
    if(s.locked)return '频率已锁定。';
    if(s.own_path!=null&&s.own_path<1e-4)return '按原策略，这手牌很少会打到这一步。';
    if(s.continuation_shift>.005*s.pot)return '调整后续打法可能提高部分行动的 EV。';
    if(s.local_mean_gap_pct>.5)return '双方在当前局面的策略还有明显改进空间。';
    if(s.mean_gap_pct>.5)return '这次求解的整体精度有限。';
    if(actions.some(a=>a.frequency>=.01&&top-a.ev>.005*s.pot))return '常用行动之间仍有明显 EV 差距。';
    return '';
  }
  function comparison(s,actions,chosen){
    const top=Math.max(...actions.map(a=>a.ev));
    const gap=top-actions[chosen].ev;
    const epsilon=1e-9*Math.max(1,s.pot,Math.abs(top));
    const margin=.005*s.pot;
    const leaders=actions.filter(a=>top-a.ev<=epsilon);
    const close=actions.filter(a=>top-a.ev>epsilon&&top-a.ev<=margin+epsilon);
    const describe=rows=>rows.map(label).join(' / ');
    const best='模型 EV '+(leaders.length>1?'并列':'')+'最高 · '+describe(leaders);
    const near=close.length?'与「'+describe(close)+'」接近，差距不超过底池的 0.5%。':'';
    const behind=gap>margin+epsilon;
    const draw=(s.locked?'按锁定频率':'按策略频率')+'抽到「'+label(actions[chosen])+'」'+
      (behind?'，比最高项低 '+ev(gap)+' '+unit:'')+'。';
    return {behind,html:'<strong id="hint-best">'+esc(best)+'</strong>'+
      (near?'<span id="hint-near">'+esc(near)+'</span>':'')+
      '<span id="hint-draw">'+esc(draw)+'</span>'};
  }
  function paint(answer,body,use_book,conditioned){
    const {study,actions}=answer;
    const source=study?side+' · '+study.algorithm.toUpperCase()+' · '+fmt(study.iterations)+' 轮':
      (answer.fallback?'基线策略':(use_book?'策略库辅助搜索 · ':'模拟搜索 · ')+fmt(answer.samples)+' 轮')+
      (conditioned?' · '+modelName(answer.range_model):'');
    const compare=study?comparison(study,actions,answer.selected):null;
    const warning=study?caution(study,actions)||(compare.behind?'这次抽取的 EV 偏低。':''):'';
    const note=study?(unmatched?'对手多投的 '+amount(unmatched)+' 会退回，不计入求解底池。':'')+
      (study.lock_count&&!study.locked?'部分行动的频率已锁定。':'')+(warning?'':'模型估值仅供参考。'):
      answer.fallback?'已采用电脑的基础策略。':'选择概率来自电脑策略，EV 由模拟估算。';
    result.innerHTML=`<p class="row"><strong>${esc(source)}</strong><small>${fmt(answer.server_ms)} ms</small></p>
      <div class="hint-line"><small>行动</small><small>${study?'策略频率':'选择概率'}</small><small>EV（${unit}）</small></div>
      ${actions.map((a,i)=>`<div class="hint-line ${i===answer.selected?(warning?'hint-caution':'accent'):''}"><span>${esc(label(a))}</span><span>${fmt(100*a.frequency)}%</span><span>${esc(ev(a.ev))}</span></div>`).join('')}
      ${study?`<div class="hint-base"><small id="hint-basis"></small>${study.invested?'<button id="hint-origin" type="button" class="plain"></button>':''}</div>`:''}
      <p>${compare?.html||''}${warning?'<strong class="hint-caution">'+esc(warning)+'仅供比较。</strong> ':''}${esc(note)}</p>
      <button id="apply-hint" class="${warning?'hint-confirm':'primary'}">${study?'确认执行':'采用建议'} · ${esc(label(answer))}</button>`;
    if(study){
      submit.hidden=true;
      let root=false;
      const origin=el('hint-origin');
      function basis(){
        el('hint-basis').textContent=study.invested?(root?'起点 EV · 含已投入 ':'此刻 EV · 不计已投入 ')+amount(study.invested):'此刻 EV 与起点相同';
        if(origin){
          origin.textContent=root?'查看此刻 EV':'查看起点 EV';
          origin.setAttribute('aria-pressed',String(root));
        }
        result.querySelectorAll('.hint-line span:last-child').forEach((cell,i)=>{
          cell.textContent=ev(root?actions[i].root_ev:actions[i].ev);
        });
      }
      if(origin)origin.onclick=()=>{root=!root;basis();};
      basis();
    }
    const apply=el('apply-hint'),issued=revision;
    const ready=()=>valid()&&!working&&!applying&&issued===revision&&apply===el('apply-hint');
    apply.onclick=()=>{
      if(ready())confirmWager(answer.action,answer.to,submitDecision);
    };
    async function submitDecision(){
      if(!ready())return;
      applying=true;
      apply.disabled=true;
      form.inert=true;
      try{
        const next=await request('decisions/apply',{seq:version,decision_id:body.decision_id},owner);
        if(ticket===owner&&identity===account.username){
          if(result===el('hint-result'))dialog.close();
          accept(next);
        }
      }catch(error){
        if(valid())result.textContent=error.message;
        poll();
      }finally{applying=false;form.inert=false;}
    }
  }
  form.onsubmit=async event=>{
    event.preventDefault();
    if(!valid()||submit.disabled||submit.hidden||applying)return;
    const job=jobId(),ms=job?1000:value('hint-ms');
    if(usesStudy()&&!validId(job))return;
    const use_book=!job&&el('hint-mode')?.value==='book';
    const model=el('hint-range').value;
    const conditioned=!job&&model!=='legacy';
    const decision_id=(conditioned?model+'_':'')+(use_book?'book_'+ms:job?'study_'+job+'_'+ms:'sample_'+ms);
    const body={seq:version,decision_id,use_book,...(conditioned?{range_model:model}:{}),budget_ms:ms,max_samples:1500,...(job?{job}:{})};
    const issued=++revision;
    submit.disabled=true;
    result.textContent=job?'正在读取这个局面的策略…':'正在计算…';
    try{
      const answer=await request('decisions',body,owner);
      if(!valid()||issued!==revision)return;
      if(answer.seq!==version||answer.decision_id!==decision_id||
        (job?(answer.source!=='study'||!matches(answer.study)||answer.study.job!==job):answer.source==='study')){
        result.textContent='牌局或求解结果已变化，请重新打开提示。';
        return;
      }
      if(job)account.rememberJob(job);
      paint(answer,body,use_book,conditioned);
    }catch(error){
      if(valid()&&issued===revision)result.textContent=job&&[403,404].includes(error.status)?
        '无法使用这项求解，请核对账号和任务编号。':error.message;
    }finally{
      if(valid()&&issued===revision)submit.disabled=false;
    }
  };
}

// Fix the comparison before later public cards or reactions are available.
async function reviewChoice(owner,position,action,data) {
  const h=position.hand,hero=h.seats[h.actor],max=hero.stack+hero.bet;
  const selected=action==='raise_to'&&data.to===max?'all_in':action;
  const title={fold:'弃牌',call:'跟注 '+fmt(h.legal.call_add),check:'过牌',all_in:'全压至 '+fmt(max)};
  const label=a=>a.action==='raise_to'?(h.seats.some(p=>p.bet>0)?'加注到 ':'下注 ')+fmt(a.to):title[a.action];
  const context={cards:hero.cards,board:h.board,street:h.street,pot:h.pot};
  const noResult=reason=>({...context,reason});
  const line=document.querySelector('.your-turn h3');
  if(line)line.textContent='正在估算…';
  try {
    const body={seq:position.seq,...(tableSettings.conditioned?{range_model:'conditioned_v2'}:{}),decision_id:(tableSettings.conditioned?'fit2_':'review_')+position.seq+'_'+action+'_'+(data.to||0),
      budget_ms:600,max_samples:2000};
    if(action==='raise_to')body.include_to=data.to;
    const answer=await request('decisions',body,owner);
    if(answer.seq!==position.seq||answer.decision_id!==body.decision_id)return noResult('估值与本次行动不匹配。');
    if(answer.source!=='rollout'||answer.fallback||!Number.isSafeInteger(answer.samples)||answer.samples<8||
        !Array.isArray(answer.actions)||!answer.actions.every(a=>Number.isFinite(a.ev)&&Number.isFinite(a.se)&&a.se>=0))
      return noResult('模拟次数不足，暂时无法比较。');
    const options=answer.actions.slice().sort((a,b)=>b.ev-a.ev);
    const mine=options.find(a=>a.action===selected&&(selected!=='raise_to'||a.to===data.to));
    if(!mine)return noResult('本次模拟未包含你所选的金额。');
    return {...context,samples:answer.samples,model:answer.range_model,
      paired:mine.difference_se?.[answer.actions.indexOf(options[0])],
      options:options.map(a=>({action:a.action,to:a.to,label:label(a),ev:a.ev,se:a.se,picked:a===mine,
        // The comparison matrix follows the original action menu, not EV rank.
        difference:mine.difference_se?.[answer.actions.indexOf(a)]}))};
  } catch(e) {return noResult(e.message);}
}

const coachNumber=v=>v!==0&&Math.abs(v)<.01?v.toPrecision(2):v.toFixed(2);

// Only structured values are restored after a reload, never markup.
function choiceHTML(review) {
  const {cards,board,street:round,pot,options}=review;
  const context=`<div class="choice-context">
    <div class="review-board" aria-label="你的手牌与行动前的公共牌">${cards.map(card).join('')}${board.length?'<span></span>'+board.map(card).join(''):''}</div>
    <span>${esc(street[round])} · 行动前底池 ${fmt(pot)}</span></div>`;
  if(!options)return context+`<p>行动已生效，暂无可比较的 EV。</p><p>${esc(review.reason)}</p>`;
  if(!Array.isArray(options)||options.length<2||options.filter(a=>a.picked).length!==1||
     !options.every((a,i)=>typeof a.picked==='boolean'&&typeof a.label==='string'&&
       Number.isFinite(a.ev)&&Number.isFinite(a.se)&&a.se>=0&&(!i||a.ev<=options[i-1].ev)))
    throw Error('无可比较的行动');
  const best=options[0],num=coachNumber;
  const label=a=>{
    const mark=[a.picked&&'你选',a.ev===best.ev&&'最高'].filter(Boolean).join(' · ');
    return esc(a.label)+(mark?'<small>'+mark+'</small>':'');
  };
  return context+`<div id="choice-compare" role="status" aria-live="polite" aria-atomic="true"></div>
      <table class="choice-ev"><thead><tr><th>行动对比</th><th>EV（筹码）</th><th>距最高</th></tr></thead>
      <tbody>${options.map((a,i)=>`<tr class="${a.picked?'picked':''}" data-choice="${esc(a.action)}" data-amount="${esc(a.to)}">
        <th scope="row">${a.picked?'<span>'+label(a)+'</span>':
          '<button type="button" data-alternative="'+i+'" aria-controls="choice-compare" aria-pressed="false">'+label(a)+'</button>'}</th>
        <td>${num(a.ev)}</td><td>${num(best.ev-a.ev)}</td></tr>`).join('')}</tbody></table>
      <details><summary>${fmt(review.samples)} 组模拟 · ${esc(modelName(review.model))} · 误差</summary>
        <p id="choice-pair"></p>
        <dl class="choice-errors">${options.map(a=>`<div><dt>${esc(a.label)}</dt><dd>标准误 ${num(a.se)}</dd></div>`).join('')}</dl>
        <small>各行动使用相同的模拟发牌。EV 从当前行动起算，单位为筹码。最高估值可能偏高，差距小于两倍配对标准误时很难判断高下。结果取决于模拟打法。</small>
        <label class="tick"><input type="checkbox" id="fit-next" ${tableSettings.conditioned?'checked':''}>下次按本手公开行动推断对手范围（V2 实验）</label>
      </details>`;
}

// The user has already acted. Compare estimates captured at that decision,
// without using any subsequent board cards, reactions or additional requests.
function bindChoiceComparison(panel,review) {
  const {options}=review,box=panel.querySelector('#choice-compare');
  if(!box)return;
  const buttons=panel.querySelectorAll('[data-alternative]');
  const mine=options.find(a=>a.picked);
  function compare(button) {
    const alt=options[Number(button.dataset.alternative)];
    const delta=alt.ev-mine.ev;
    // Older saved answers only recorded the difference from the top action.
    const error=alt.difference??(alt===options[0]?review.paired:undefined);
    const known=Number.isFinite(error)&&error>=0;
    const verdict=!known?'unknown':Math.abs(delta)<=2*error?'close':delta>0?'ahead':'behind';
    const line={
      unknown:'缺少配对标准误，无法判断差距',
      close:'差距在抽样误差内',
      ahead:'新选择的模拟 EV 更高',
      behind:'原行动的模拟 EV 更高'
    }[verdict];
    for(const node of buttons)node.setAttribute('aria-pressed',String(node===button));
    box.dataset.action=alt.action;
    box.dataset.amount=alt.to;
    box.dataset.verdict=verdict;
    const signed=n=>(n>0?'+':'')+coachNumber(n);
    box.innerHTML=`<div class="choice-actions"><span>${esc(mine.label)}</span><b>→ ${esc(alt.label)}</b></div>
      <div class="choice-change" title="更改行动后 EV 的变化（筹码）">ΔEV <strong id="choice-delta">${signed(delta)}</strong></div>
      <p>${line}</p><span>${signed(delta/state.bb)} BB</span>`;
    panel.querySelector('#choice-pair').innerHTML=known?
      `<b>${esc(alt.label)}</b> 与 <b>${esc(mine.label)}</b> 的 EV 差，配对标准误为 <b id="paired-error">${coachNumber(error)}</b> 筹码。`:
      '当前对比缺少配对标准误。';
  }
  for(const button of buttons)button.onclick=()=>compare(button);
  compare(buttons[0]);
}
function showChoice(review) {
  const panel=document.createElement('aside'),paused=!!state.hand?.review_paused;
  panel.id='coach-panel';
  panel.className='panel';
  panel.setAttribute('aria-labelledby','choice-title');
  panel.innerHTML=`<div class="choice-heading"><h2 id="choice-title" tabindex="-1">行动点评</h2><span>模拟估算</span></div>
    <div class="coach-review"><div class="choice-content"></div>
      <button class="primary" id="continue-play" ${paused?'data-cmd="resume_review"':''}>${paused?'继续对局':'查看本手结果'}</button></div>`;
  const content=panel.querySelector('.choice-content');
  try{
    content.innerHTML=choiceHTML(review);
    bindChoiceComparison(panel,review);
  }catch{
    content.textContent='未能恢复点评。行动已生效，可以继续对局。';
  }
  el('room-panel').before(panel);
  if(el('fit-next'))el('fit-next').onchange=()=>toggleTableSetting('conditioned');
  if(!paused)el('continue-play').onclick=()=>{
    panel.remove();
    if(state.next_hand?.paused && state.next_hand.can_pause)command('resume_next');
    el('stage').scrollIntoView({block:'nearest'});
  };
  const title=el('choice-title');
  title.focus({preventScroll:true});
  // A restored seat may arrive before the browser restores its scroll offset.
  // Place the comparison in view once, without scrolling away from a new focus.
  const reveal=()=>requestAnimationFrame(()=>{
    if(!panel.isConnected||document.activeElement!==title)return;
    const rect=panel.getBoundingClientRect();
    if(rect.top>=el('stage').getBoundingClientRect().bottom&&(rect.top<0||rect.bottom>innerHeight))
      panel.scrollIntoView({block:'start',behavior:'instant'});
  });
  if(document.readyState==='complete')reveal();
  else window.addEventListener('pageshow',reveal,{once:true});
}
