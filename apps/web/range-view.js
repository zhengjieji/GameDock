'use strict';

// The solver exports conditional hand reach, including card removal and the
// opponent's strategy. Multiplying by the typed range weight again is incorrect.
const rangeView=(()=>{
  let node,groups,overall,colors,pinned,exact,shown,previewed,rootOnly,canDeal,basis,assess,archive;
  // These are inspection targets only. Pinning a holding must not remove
  // cards from the other range or change either player's reach weights.
  const targets=new Map();
  // Matrix and comparison rows may be shallow copies. Their action values
  // still belong to the original solution row. The same cards at a new
  // decision or in a separately loaded blind snapshot remain independent.
  const revealed=new WeakSet();
  // A redeal rebuilds rows and renumbers the projection. Keep only the
  // exposed suits per original decision, scoped to this checkpoint handle.
  // Never transfer answers by dense projection id, across solves or from
  // the currently visible study to a separate blind exercise import.
  const archives=new WeakMap(),studies=new WeakMap(),locations=new WeakMap();
  const decision=n=>[n.source_id??n.id,n.actor,n.board.join('')].join('/');
  function bindLocation(doc,n,checkpoint){
    if(!checkpoint)return;
    let known=archives.get(checkpoint);
    if(!known){known=new Map();archives.set(checkpoint,known);}
    studies.set(doc,known);
    const id=decision(n);
    if(!known.has(id))known.set(id,new Set());
    return known.get(id);
  }
  // A suit comparison or a scroll through the table may expose many rows
  // in one paint. Use the same per-deck keys as the street report, and
  // notify other practice tabs with a single write for this decision.
  const pending=new Map();
  function publish(){
    for(const [{deck,user},rows] of pending)window.riverPractice.recordStreetViews(deck,user,rows);
    pending.clear();
  }
  function noteShown(row){
    if(!row?.reach||!Array.isArray(row.action_ev))return;
    const location=locations.get(row.action_ev);
    location?.hands.add(sortHand(row.combo));
    if(location?.deck&&!revealed.has(row.action_ev)){
      if(!pending.size)queueMicrotask(publish);
      if(!pending.has(location))pending.set(location,[]);
      pending.get(location).push({n:location.n,exposed:row});
    }
    revealed.add(row.action_ev);
  }
  function noteStreet(doc,n,checkpoint,combo){
    bindLocation(doc,n,checkpoint)?.add(sortHand(combo));
  }
  function wasRevealed(row,n,doc){
    if(revealed.has(row.action_ev))return true;
    // A player can pick a branch in the drill dialog before visiting it in
    // the rebuilt matrix. Its rows don't have a local binding yet.
    const hands=locations.get(row.action_ev)?.hands||(n&&studies.get(doc)?.get(decision(n)));
    return !!hands?.size&&hands.has(sortHand(row.combo));
  }
  let previewObserver,paint=0;
  let reportObserver;
  function observeReport(n,report){
    reportObserver?.disconnect();
    if(!window.IntersectionObserver)return;
    // The table can hold 1,326 hands. Its unopened and offscreen rows have
    // not shown the player a single answer and remain valid blind targets.
    reportObserver=new IntersectionObserver((entries,observer)=>{
      if(observer!==reportObserver)return;
      for(const entry of entries){
        if(!entry.isIntersecting||!entry.intersectionRect.height||!entry.intersectionRect.width)continue;
        noteShown(n.combos[entry.target.parentElement.sectionRowIndex]);
        observer.unobserve(entry.target);
      }
    });
    for(const tr of report.querySelectorAll('tbody tr')){
      const firstAction=tr.cells[4];
      if(firstAction)reportObserver.observe(firstAction);
    }
  }
  let category='',suit='',categories,totalReach;
  let mode='strategy',focus=null,metric=-1,a=1,b=0;
  const finite=Number.isFinite;
  const sum=(rows,get)=>rows.reduce((s,row)=>s+get(row),0);
  function aggregate(combos,count) {
    const live=combos.filter(c=>c.reach>0);
    const reach=sum(live,c=>c.reach);
    // Missing EV on a reachable hand invalidates the mean. Never silently
    // change the denominator or equate missing values with a check/fold EV.
    const mean=get=>reach&&live.every(row=>finite(get(row)))?
      sum(live,row=>(row.reach/reach)*get(row)):null;
    return {reach,live,ev:mean(row=>row.ev),
      strategy:Array.from({length:count},(_,i)=>mean(row=>row.strategy[i])),
      action_ev:Array.from({length:count},(_,i)=>mean(row=>row.action_ev[i]))};
  }
  // Classify the best made hand on the current board. Include the wheel and
  // straight flushes before counting multiplicities on all five to seven cards.
  const names=['高牌','一对','两对','三条','顺子','同花','葫芦','四条','同花顺'];
  function madeHand(cards) {
    const counts=new Map(),bySuit=new Map();
    for(const [rank,s] of cards){
      counts.set(rank,(counts.get(rank)||0)+1);
      if(!bySuit.has(s))bySuit.set(s,new Set());
      bySuit.get(s).add(rank);
    }
    const straight=set=>{
      let run=0;
      for(const r of ranks+'A'){
        run=set.has(r)?run+1:0;
        if(run>=5)return true;
      }
      return false;
    };
    const flush=[...bySuit.values()].find(set=>set.size>=5);
    const sorted=[...counts.values()].sort((a,b)=>b-a);
    if(flush&&straight(flush))return 8;
    if(sorted[0]===4)return 7;
    if(sorted[0]===3&&sorted[1]>=2)return 6;
    if(flush)return 5;
    if(straight(counts))return 4;
    if(sorted[0]===3)return 3;
    if(sorted[1]===2)return 2;
    return sorted[0]===2?1:0;
  }
  function makeGroups(n) {
    const cards=new Set(n.board),hands=new Map(),result=new Map();
    n.combos.forEach((c,index)=>hands.set(sortHand(c.combo),{...c,index}));
    for(const [name,keys] of classMap){
      const rows=[],blocked=[],outside=[],excluded=[];
      for(const key of keys) {
        if(comboParts(key).some(card=>cards.has(card)))blocked.push(key);
        else if(!hands.has(key))outside.push(key);
        else if((category!==''&&categories.get(key)!==+category)||(suit&&!key.includes(suit)))excluded.push(key);
        else rows.push(hands.get(key));
      }
      result.set(name,{name,rows,blocked,outside,excluded,...aggregate(rows,n.actions.length)});
    }
    return result;
  }
  function actionColors(actions) {
    const bets=actions.filter(x=>/^(Bet|Raise)/.test(x.label));
    let index=0;
    return actions.map(x=>{
      if(x.label==='Fold')return '#477ac4';
      if(/^(Check|Call)/.test(x.label))return '#198664';
      if(x.label.startsWith('All-in'))return '#ac3560';
      const t=index++/Math.max(1,bets.length-1);
      return 'hsl('+Math.round(29-t*29)+' 69% '+(46+t*8)+'%)';
    });
  }
  const action=i=>esc(label(node.actions[i]));
  const color=i=>colors[i];
  const prob=v=>v>0&&v<.0005?'&lt;0.05%':v<1&&v>.9995?'&gt;99.95%':pct(v);
  const compactProb=v=>v>0&&v<.001?'&lt;.1%':v<1&&v>.995?'&gt;99%':+(100*v).toFixed(v>.1?0:1)+'%';
  const relative=c=>totalReach?c.reach/totalReach:null;
  const signed=v=>finite(v)&&v!==0?(v>0?'+':'-')+gap(Math.abs(v)):num(v);
  function short(v){
    if(!finite(v))return '—';
    const abs=Math.abs(v);
    if(abs>=1e9)return +(v/1e9).toFixed(1)+'B';
    if(abs>=1e6)return +(v/1e6).toFixed(1)+'M';
    if(abs>=1e4)return +(v/1e3).toFixed(1)+'k';
    if(abs>0&&abs<.005)return v>0?'+≈0':'−≈0';
    return String(+v.toFixed(abs>99?0:abs>9?1:2));
  }
  function mix(row) {
    return row.strategy.map((p,i)=>p>0?
      `<i style="flex:${p} 1 0;background:${colors[i]}"></i>`:'').join('');
  }
  function value(row){
    if(!row.reach)return null;
    if(mode==='reach')return relative(row);
    if(mode==='ev')return metric===-1?basis.value(row.ev):basis.value(row.action_ev[metric],node.actions[metric]);
    if(mode==='compare'){
      const left=row.action_ev[a],right=row.action_ev[b];
      return finite(left)&&finite(right)?left-right:null;
    }
    return focus===null?null:row.strategy[focus];
  }
  function suitValue(row){
    const v=value(row);
    const text=mode==='compare'?signed(v):num(v);
    const tone=finite(v)&&v!==0?(v>0?'rv-win':'rv-loss'):'';
    return `<small class="rv-value ${tone}">${text}</small>`;
  }
  function suitColumns(count){
    // Keep rows even as board cards and filters remove individual suits.
    const fit=limit=>Math.ceil(count/Math.ceil(count/limit));
    return `--wide:${fit(6)};--medium:${fit(4)};--narrow:${fit(3)}`;
  }
  const leg=(i,text)=>`<span><i class="dot" style="--hue:${colors[i]}"></i>${text}</span>`;
  function selection(id,title,current,allowMix=false) {
    const options=node.actions.map((_,i)=>`<option value="${i}" ${i===current?'selected':''}>${action(i)}</option>`).join('');
    return `<select id="${id}" aria-label="${title}">${allowMix?'<option value="-1">混合策略 EV</option>':''}${options}</select>`;
  }
  function options(){
    const compare=mode==='compare';
    $('range-options').hidden=!(compare||mode==='ev');
    html('range-options',compare?
      selection('range-a','左侧行动',a)+'<span>减</span>'+selection('range-b','右侧行动',b):
      mode==='ev'?selection('range-ev','EV 行动',metric,true):'');
  }
  function updateMode(){
    $('range-modes').querySelectorAll('button').forEach(btn=>{
      btn.setAttribute('aria-pressed',btn.dataset.mode===mode);
      btn.disabled=btn.dataset.mode==='compare'&&node.actions.length<2;
    });
    $('range-reset').hidden=focus===null;
    $('actions').querySelectorAll('[data-focus]').forEach(btn=>btn.setAttribute('aria-pressed',+btn.dataset.focus===focus));
    options();
    grid();
    inspect(pinned,exact);
  }
  function grid(){
    const strategy=mode==='strategy'&&focus===null,percent=mode==='reach'||mode==='strategy';
    const cells=[...groups.values()],values=cells.map(value).filter(finite);
    const limit=mode==='strategy'?1:Math.max(0,...values.map(Math.abs));
    const title={strategy:focus===null?'范围策略':action(focus)+' 频率',ev:'期望值',compare:'行动 EV 差',reach:'节点占比'};
    html('range-title',title[mode]);
    const chips=mode==='compare'?signed(value(overall)):mode==='ev'?num(value(overall)):num(basis.value(overall.ev));
    html('range-summary',overall.reach?
      `<span>${overall.live.length} 个组合 · ${category||suit?'占节点 '+prob(relative(overall)):cells.filter(x=>x.reach>0).length+' 类起手牌'}</span>
      <span>${mode==='compare'?'平均差值':mode==='ev'&&metric!==-1?'平均行动 EV':'范围 EV'} <strong>${chips}</strong> 筹码</span>`:
      '<span class="unreachable">'+(totalReach?'没有组合符合筛选条件，请更改或清除筛选。':'当前路线没有可到达的组合，请返回上一节点。')+'</span>');
    html('range-grid',cells.map(g=>{
      const v=value(g),key=g.name;
      const status=g.reach?'live':g.rows.length?'zero':g.excluded.length?'filtered':g.outside.length?'outside':'blocked';
      const tooltip=g.reach?(strategy?node.actions.map((_,i)=>action(i)+' '+prob(g.strategy[i])).join(' · '):
        percent?prob(v):signed(v)+' 筹码'):{zero:'节点占比为零',filtered:'已筛除',outside:'范围外',blocked:'公共牌阻断'}[status];
      let paint='',text='';
      if(g.reach&&strategy)paint=mix(g);
      else if(g.reach){
        const rate=finite(v)&&limit?Math.min(1,Math.abs(v)/limit):0;
        const tone=mode==='strategy'?colors[focus]:mode==='reach'?'#497dd5':v<0?'#cb4958':'#169874';
        paint=finite(v)?`<i style="flex:1;background:${tone};opacity:${.08+.92*rate}"></i>`:'';
        text=percent?compactProb(v):short(v);
      }
      return `<button type="button" class="range-cell ${status}" data-hand="${key}" title="${key} · ${tooltip}"
        aria-label="${key} · ${tooltip}" aria-pressed="${key===pinned}" tabindex="${key===pinned?0:-1}">
        <span class="range-mix">${paint}</span><b>${key}</b>${text?'<small>'+text+'</small>':''}</button>`;
    }).join(''));
    const legend=strategy?node.actions.map((_,i)=>leg(i,action(i))).join(''):
      mode==='strategy'?leg(focus,'颜色越亮，'+action(focus)+' 频率越高'):
      mode==='reach'?'颜色越亮，占节点范围的比例越高':
      mode==='compare'?'<span class="rv-win">正值 · '+action(a)+' 更优</span><span class="rv-loss">负值 · '+action(b)+' 更优</span>':
      '<span class="rv-loss">负 EV</span><span class="rv-win">正 EV</span>';
    const zeros=cells.some(g=>g.rows.length&&!g.reach)?'<small>斜纹 · 未到达</small>':'';
    html('range-key',`<div>${legend}</div>${zeros}`);
  }
  function drawActions(rootOnly,canDeal){
    html('actions',node.actions.map((step,i)=>{
      const p=overall.strategy[i];
      const next=step.child!=null?`<button data-child="${step.child}" class="rv-next" title="沿${action(i)}进入下一步" aria-label="沿${action(i)}进入下一步">→</button>`:
        step.runouts?.length===1&&node.source_id!=null?`<button data-child="${step.runouts[0].child}">${esc(step.runouts[0].card)} ${glyph[step.runouts[0].card[1]]} →</button>`:
        step.runouts?.length?`<select aria-label="${action(i)} 后的发牌"><option value="">下一张牌</option>${step.runouts.map(r=>
          `<option value="${r.child}">${esc(r.card)} ${glyph[r.card[1]]}</option>`).join('')}</select>`:
          step.needs_card?(canDeal?'<button data-deal="'+i+'">选'+(node.board.length===3?'转':'河')+'牌 →</button>':'<small>未导出下街</small>'):
          '<small>'+(rootOnly?'仅根节点':'终局')+'</small>';
      return `<div class="range-action" style="--hue:${colors[i]}">
        <button data-focus="${i}" title="筛选${action(i)} 频率" ${overall.reach?'':'disabled'}>
          <span>${leg(i,action(i))}</span><b>${prob(p)}</b>
          <i class="rv-bar"><i style="width:${100*(p||0)}%"></i></i>
        </button>${next}</div>`;
    }).join(''));
  }
  function practiceNote(c,quality){
    if(!quality?.uncertain)return '';
    let reason;
    if(quality.chop)reason='按当前对手范围，摊牌一定平分底池。这里的 EV 差来自后续弃牌。';
    else if(quality.rare)reason='这条路线几乎不会出现，当前频率不够可靠。';
    else if(quality.poor)reason='整体求解精度不足，暂时只能对照行动 EV。';
    else reason=window.riverPractice.qualityReason(quality);
    if(!reason){
      const i=quality.conflictIndex;
      reason=comboHtml(c.combo)+' 的「'+action(i)+'」占 '+prob(c.strategy[i])+
        '，但 EV 比「'+action(quality.best[0])+'」低 '+gap(quality.top-c.action_ev[i])+' 筹码。';
    }
    const more=quality.refinable&&canRefine(archive)?
      '<button id="refine-selected">查看续算选项</button>':'';
    return `<div class="rv-quality" role="status"><div><strong>练习不计分</strong>${more}</div>${reason}</div>`;
  }
  function inspect(name,combo,preview=false) {
    const revision=++paint;
    previewObserver?.disconnect();
    previewObserver=null;
    if(!overall.reach&&(!node.combos.length||totalReach)){
      html('range-hand',totalReach?'<p>清除筛选后可查看全部组合。</p>':'<p>本节点没有可分析的组合。</p>');
      return;
    }
    const g=groups.get(name);
    const c=g.rows.find(row=>row.combo===combo);
    const absent=!!combo&&!c;
    const row=c||g;
    shown=name;
    const hand=combo?comboHtml(combo):name;
    const incompatible=c&&noOpponentPair(node,c);
    const lock=c&&!incompatible?`<button class="row-lock" data-lock="${c.index}" aria-pressed="${!!c.locked}">${c.locked?'已锁定':'锁定频率'}</button>`:'';
    const categoryName=c?names[categories.get(sortHand(c.combo))]:null;
    const playable=!absent&&(c?canTest(c):g.rows.some(canTest));
    // A group mean cannot establish whether a particular suit is scoreable.
    const single=c||(!absent&&g.live.length===1?g.live[0]:null);
    const quality=single&&canTest(single)&&!preview?assess(single.index):null;
    const disclosed=r=>r===single||wasRevealed(r);
    const openOnly=playable&&(c||g.live.every(r=>!canTest(r)||disclosed(r)));
    const title=openOnly?'明牌复习':combo?'练这手':'练 '+name;
    const train=preview?'':`<button id="train-selected" ${playable?'':'disabled'}>${title}</button>`;
    // A class and its only suit still have distinct pinning and lock semantics.
    const compact=g.rows.length===1&&!absent;
    const scope=compact?`<div class="tabs rv-scope" role="group" aria-label="${name} 花色组合">
      <button data-suit="" aria-label="整组 ${name}" aria-pressed="${!combo}">${name}</button>
      <button data-suit="${g.rows[0].combo}" aria-pressed="${!!c}">${comboHtml(g.rows[0].combo)}</button>
    </div>`:`<h2>${hand}</h2>`;
    const heading=`<div class="row wrap rv-heading">${scope}
      <small>${node.actor.toUpperCase()} · ${preview?'预览 · ':''}${c?categoryName+' · ':''}${absent?'组合不可用':'占比 '+prob(relative(row))}</small>
      <div class="rv-controls">${train}${lock}</div></div>`;
    // A suit's EV and its mix are both answers. Changing modes must never
    // disclose a fresh suit or consume it as a blind practice target.
    const compare=mode==='compare',values=compare||mode==='ev';
    const caption=compare?action(a)+' − '+action(b):metric===-1?'混合策略 EV':action(metric)+' EV';
    const reveal=!preview&&g.live.length>1&&!g.live.every(disclosed)?
      `<button id="reveal-suits">${values?'对照花色 EV':'对照花色频率'}<small>本组转为明牌复习</small></button>`:'';
    const combos=g.rows.length&&!compact?`<div class="rv-combos" role="group" aria-label="${name} 花色组合">
      <div class="rv-combo-head">
        <button data-suit="" aria-pressed="${!combo}">整组 ${name}${values?suitValue(g):''}</button>
        ${values?`<small class="rv-caption">${caption} · 筹码</small>`:''}
        ${reveal}
      </div>
      <div class="rv-suits" style="${suitColumns(g.rows.length)}">
        ${g.rows.map(r=>`<button data-suit="${r.combo}" aria-pressed="${c===r}">
          ${comboHtml(r.combo)}${!r.reach?'<small>未到达</small>':!disclosed(r)?'':
            values?suitValue(r):'<i class="range-mix">'+mix(r)+'</i>'}</button>`).join('')}
      </div>
    </div>`:'';
    const explanation=[
      g.blocked.length?'公共牌阻断 '+g.blocked.map(comboHtml).join('、'):'',
      g.outside.length?'范围外 '+g.outside.map(comboHtml).join('、'):''
    ].filter(Boolean);
    if(g.excluded.length)explanation.push('已筛除 '+g.excluded.map(comboHtml).join('、'));
    const more=explanation.length?`<details><summary>${g.blocked.length?'阻断 '+g.blocked.length+' 组':''}
      ${g.outside.length?'范围外 '+g.outside.length+' 组':''} ${g.excluded.length?'已筛除 '+g.excluded.length+' 组':''}</summary>
      ${explanation.map(t=>'<p>'+t+'</p>').join('')}</details>`:'';
    let body='';
    if(absent){
      const key=sortHand(combo);
      const reason=g.blocked.includes(key)?'被公共牌阻断':g.excluded.includes(key)?'已被当前条件筛除':'不在当前范围';
      body='<p class="rv-empty" role="status">选定的组合'+reason+'。请换一个组合或返回原节点。</p>';
    }else if(row.reach) {
      const best=row.action_ev.every(finite)?Math.max(...row.action_ev):null;
      body=`<div class="row rv-ev"><strong>${c?'组合':'整组'} EV　${num(basis.value(row.ev))} 筹码</strong>
          <i class="range-mix">${mix(row)}</i></div>
        <div class="rv-grid">
        <small>行动</small><small>频率</small><small>EV</small><small>距最高 EV</small>
        ${node.actions.map((_,i)=>{
          const v=row.action_ev[i],loss=finite(best)?best-v:null;
          return `<span>${leg(i,action(i))}</span><span>${prob(row.strategy[i])}</span>
            <span class="${finite(best)&&v===best&&!quality?.uncertain?'rv-win':''}">${num(basis.value(v,node.actions[i]))}</span>
            <span class="${loss>0&&!quality?.uncertain?'rv-loss':''}">${finite(loss)?loss===0?'最高':gap(loss):'—'}</span>`;
        }).join('')}</div>
        ${compare&&compact?`<p>${caption}　<strong>${signed(value(row))}</strong> 筹码</p>`:''}
        ${basis.available?'':'<small>'+basis.note+'</small>'}`;
    }else{
      body='<p class="rv-empty">'+(incompatible?'对手范围中没有能与这手牌同时发出的组合。':
        g.rows.length?'该组合在当前路线的权重为零。':
        g.excluded.length?'这类手牌未通过当前筛选。':g.outside.length?'当前行动者的范围未包含这类手牌。':'此类手牌全部被公共牌阻断。')+'</p>';
    }
    const why=c?.locked?'这手的策略频率已锁定':c?'这手的节点占比过低或行动 EV 不完整':'本组没有未锁定且能可靠估值的组合';
    const blocked=absent||playable||preview||!row.reach?'':'<p class="rv-empty">'+why+'，不能练习。</p>';
    const details=basis.available?window.riverPractice.riverDetails(node,single,quality,basis.value):'';
    html('range-hand',heading+combos+practiceNote(single,quality)+body+blocked+more+details);
    if(single?.reach){
      // A synchronous route restore paints defaults before the requested
      // hand. Only the final selection is actually disclosed. A mouse preview
      // of a single live suit also gives away the exact answer when visible.
      const mark=()=>{
        if(revision!==paint)return;
        // A drill/report may open synchronously over the freshly built
        // inspector. Only its final selection after closing is visible.
        const modal=document.querySelector('dialog[open]');
        if(modal)modal.addEventListener('close',mark,{once:true});
        else noteShown(single);
      };
      if(preview&&window.IntersectionObserver){
        previewObserver=new IntersectionObserver((entries,observer)=>{
          if(entries.some(e=>e.isIntersecting&&e.intersectionRect.height>0&&e.intersectionRect.width>0)){
            mark();
            observer.disconnect();
          }
        });
        previewObserver.observe($('range-hand').querySelector('.rv-grid > :nth-child(7)'));
      }else queueMicrotask(mark);
    }
  }
  function pin(key,combo=null) {
    pinned=key;
    exact=combo;
    targets.set(node.actor,{pinned,exact});
    previewed=null;
    for(const btn of $('range-grid').children){
      const active=btn.dataset.hand===key;
      btn.setAttribute('aria-pressed',active);
      btn.tabIndex=active?0:-1;
    }
    inspect(key,combo);
  }
  // Checkpoint views rebuild the entire tree. Carry explicit targets for
  // both actors, but only reuse action indices on the same decision.
  function currentSelection(){
    return {pinned,exact,actor:node.actor,mode,a,b,metric,targets:[...targets]};
  }
  function restoreSelection(previous,sameDecision=true){
    if(!previous)return;
    targets.clear();
    for(const [actor,target] of previous.targets)targets.set(actor,target);
    pinned=null;exact=null;
    if(sameDecision&&previous.actor===node.actor){
      mode=previous.mode==='compare'&&node.actions.length<2?'strategy':previous.mode;
      if(previous.a<node.actions.length&&previous.b<node.actions.length){
        a=previous.a;b=previous.b;
      }
      if(previous.metric<node.actions.length)metric=previous.metric;
    }
    refresh();
  }
  function select(combo) {
    const key=sortHand(combo);
    for(const g of groups.values()){
      const row=g.rows.find(c=>sortHand(c.combo)===key);
      if(row){pin(g.name,row.combo);return true;}
    }
    return false;
  }
  function wire() {
    $('range-zoom').onclick=()=>{
      const expanded=$('range-scroll').classList.toggle('zoomed');
      $('range-zoom').setAttribute('aria-pressed',expanded);
      $('range-zoom').textContent=expanded?'缩小':'放大';
      const selected=$('range-grid').querySelector('[aria-pressed=true]');
      if(expanded&&selected)selected.scrollIntoView({block:'nearest',inline:'center'});
    };
    $('range-filter-button').onclick=()=>{
      const state=$('range-filters').hidden;
      $('range-filters').hidden=!state;
      $('range-filter-button').setAttribute('aria-expanded',state);
    };
    $('range-filters').onchange=()=>{
      category=$('range-category').value;
      suit=$('range-suit').value;
      refresh();
    };
    $('range-clear').onclick=()=>{
      $('range-category').value=$('range-suit').value='';
      $('range-filters').onchange();
    };
    $('range-train').onclick=()=>begin({...node,combos:overall.live.map(row=>node.combos[row.index])});
    $('range-modes').onclick=e=>{
      const btn=e.target.closest('[data-mode]');
      if(!btn)return;
      mode=btn.dataset.mode;focus=null;metric=-1;
      updateMode();
    };
    $('range-options').onchange=e=>{
      const id=e.target.id,index=+e.target.value;
      if(id==='range-a'){if(index===b)b=a;a=index;}
      if(id==='range-b'){if(index===a)a=b;b=index;}
      if(id==='range-ev')metric=index;
      updateMode();
      $(id).focus({preventScroll:true});
    };
    $('actions').onclick=e=>{
      const target=e.target.closest('[data-focus]');
      if(!target)return;
      mode='strategy';
      focus=focus===+target.dataset.focus?null:+target.dataset.focus;
      updateMode();
      if(window.matchMedia('(max-width:810px)').matches)$('range-panel').scrollIntoView({block:'start'});
    };
    $('range-reset').onclick=()=>{focus=null;updateMode();};
    const grid=$('range-grid');
    grid.onclick=e=>{
      const cell=e.target.closest('[data-hand]');
      if(cell){
        pin(cell.dataset.hand);
        if(window.matchMedia('(max-width:810px)').matches)$('range-hand').scrollIntoView({block:'nearest'});
      }
    };
    grid.onpointermove=e=>{
      const cell=e.target.closest('[data-hand]');
      if(!cell||e.pointerType!=='mouse'||shown===cell.dataset.hand)return;
      if(!groups.get(cell.dataset.hand).reach){
        if(previewed){inspect(pinned,exact);previewed=null;}
        return;
      }
      previewed=cell.dataset.hand;
      inspect(previewed,previewed===pinned?exact:null,previewed!==pinned);
    };
    grid.onpointerleave=()=>{
      if(previewed){inspect(pinned,exact);previewed=null;}
    };
    grid.onkeydown=e=>{
      const delta={ArrowUp:-13,ArrowDown:13,ArrowLeft:-1,ArrowRight:1}[e.key];
      if(!delta)return;
      e.preventDefault();
      const next=grid.children[[...grid.children].indexOf(e.target)+delta];
      if(next){pin(next.dataset.hand);next.focus();}
    };
    $('range-hand').onclick=e=>{
      if(e.target.closest('#refine-selected')&&canRefine(archive)){
        $('continue-checkpoint').click();
        return;
      }
      if(e.target.closest('#train-selected:enabled')){
        const here=category||suit?{...node,combos:overall.live.map(row=>node.combos[row.index])}:node;
        begin(here,{group:pinned,exact});
        return;
      }
      if(e.target.closest('#reveal-suits')){
        groups.get(pinned).live.forEach(noteShown);
        inspect(pinned,exact);
        $('range-hand').querySelector('[data-suit][aria-pressed=true]')?.focus({preventScroll:true});
        return;
      }
      const button=e.target.closest('[data-suit]');
      if(!button)return;
      const combo=button.dataset.suit;
      pin(shown,combo||null);
      $('range-hand').querySelector(`[data-suit="${combo}"]`).focus({preventScroll:true});
    };
  }
  function reset(){
    targets.clear();
    mode='strategy';pinned=null;exact=null;
  }
  function setBasis(next) {
    basis=next;
    previewed=null;
    grid();
    inspect(pinned,exact);
  }
  function show(n,doc,context,checkpoint,nextBasis) {
    reportObserver?.disconnect();
    reportObserver=null;
    basis=nextBasis;
    archive=checkpoint;
    canDeal=!!checkpoint;
    // Use the full decision, including all preceding reach and blockers.
    // The cache lives only for this node in this exact solve.
    const verdicts=new Map();
    assess=index=>{
      if(!verdicts.has(index))verdicts.set(index,window.riverPractice.assessment({doc,n,context,c:n.combos[index]}));
      return verdicts.get(index);
    };
    if(!node)wire();
    node=n;
    pinned=null;exact=null;
    colors=actionColors(node.actions);
    totalReach=sum(node.combos,row=>row.reach);
    rootOnly=doc.request.root_only;
    category=suit='';
    $('range-suit').value='';
    categories=new Map();
    const counts=Array(names.length).fill(0);
    const hands=bindLocation(doc,n,checkpoint);
    const entry=checkpoint?.archive?.packRow||checkpoint?.archive?.entry;
    const deck=checkpoint?.studyDeck||(entry?.line?'3/deep/'+entry.line:null);
    const location=hands&&{hands,deck,n,user:window.riverAccount?.username};
    for(const c of n.combos){
      if(location)locations.set(c.action_ev,location);
      const hand=madeHand([...n.board,...comboParts(c.combo)]);
      categories.set(sortHand(c.combo),hand);
      if(c.reach)counts[hand]++;
    }
    html('range-category','<option value="">全部成牌</option>'+names.map((name,i)=>
      counts[i]?`<option value="${i}">${name} · ${counts[i]}</option>`:'').reverse().join(''));
    focus=null;metric=-1;a=1;b=0;previewed=null;
    if(mode==='compare'&&n.actions.length<2)mode='strategy';
    refresh();
  }
  function refresh(){
    groups=makeGroups(node);
    const visible=[...groups.values()].flatMap(g=>g.rows).sort((x,y)=>x.index-y.index);
    overall=aggregate(visible,node.actions.length);
    $('range-filter-button').textContent=category||suit?'已筛选':'筛选';
    $('branch-title').textContent=category||suit?'筛选后行动':'范围行动';
    $('range-train').hidden=!category&&!suit;
    $('range-train').disabled=!overall.live.some(canTest);
    if(!overall.reach)focus=null;
    const target=targets.get(node.actor);
    if(target){
      pinned=target.pinned;
      // Zero reach, a blocked card or a filter must not silently substitute
      // a different suit, group EV or training hand for an explicit pin.
      const combo=target.exact;
      const key=combo&&sortHand(combo);
      exact=combo&&(groups.get(pinned).rows.find(c=>sortHand(c.combo)===key)?.combo||combo);
    }else if(!groups.get(pinned)?.reach) {
      const first=overall.live[0]||visible[0];
      if(first){
        pinned=[...groups.values()].find(g=>g.rows.includes(first)).name;
        exact=targets.size?null:first.combo;
      }
      else {pinned='AA';exact=null;}
    }else if(!groups.get(pinned).live.some(row=>row.combo===exact))exact=null;
    drawActions(rootOnly,canDeal);
    updateMode();
  }
  return {show,select,reset,color,setBasis,selection:currentSelection,restoreSelection,
    observeReport,noteShown,noteStreet,wasRevealed,actionColors,madeHand,categoryNames:names};
})();
