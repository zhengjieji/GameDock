'use strict';

// One fixed betting line, one varying public card. All frequencies and EVs
// come from the stored strategy, never from a showdown equity proxy.
const streetReport=(()=>{
  const fmt=(n,d=2)=>Number.isFinite(n)?String(+n.toFixed(d)):'—';
  const signed=v=>Number.isFinite(v)?(v>0?'+':'')+fmt(v,3):'—';
  const suit=c=>c[0]+glyph[c[1]];
  const pocket=c=>suit(c.slice(0,2))+' '+suit(c.slice(2));
  const tag=c=>`<b class="sr-card sr-${c[1]}">${suit(c)}</b>`;
  const title=size=>size===3?'转牌':'河牌';
  const planStep=(n,index)=>({actor:n.actor,street:n.board.length,index,a:n.actions[index]});
  const actionKey=a=>[a.label,a.to];
  const cardOrder=()=>[...suits].flatMap(s=>[...ranks].map(r=>r+s));
  let state,controller;
  window.addEventListener('pokerlab-account-reset',()=>{
    controller?.abort();
    state=null;
    $('street-report')?.close();
  });
  const active=s=>state===s&&s.source===downloadable&&s.doc===solved&&
    window.riverAccount.canStudy&&s.user===window.riverAccount.username;
  function shape(raw){
    const q=validateConfig(raw);
    return [treeKey(q),q.algorithm,q.locks.map(c=>[c.node,c.combo,c.strategy])];
  }
  function attach(n,ctx,source){
    const box=$('street-options');
    box.replaceChildren();
    box.hidden=true;
    if(!source||solved.request.board.length>4)return;
    const prior=ctx.route.map(({p,index})=>planStep(p,index));
    function add(board,steps,caption,selected){
      box.hidden=false;
      const b=document.createElement('button');
      b.textContent=caption;
      b.dataset.street=board.length+1;
      b.onclick=()=>{
        const {targets}=rangeView.selection();
        const preferred=new Map(targets.map(([seat,v])=>[seat,v.exact]));
        open({board,steps,selected,preferred,source});
      };
      box.append(b);
    }
    if(n.board.length>solved.request.board.length)
      add(n.board.slice(0,-1),prior,'比较'+title(n.board.length-1),n.board.at(-1));
    if(n.board.length===5)return;
    const steps=prior.slice();
    let p=n;
    for(let i=0;i<2;i++){
      const direct=p.actions.findIndex(a=>a.needs_card||a.runouts?.length);
      if(direct>=0){
        steps.push(planStep(p,direct));
        const desc=steps.length-prior.length===2?'双方过牌':p.actions[direct].label==='Check'?'过牌':'跟注';
        add(n.board,steps,desc+'后比较'+title(n.board.length));
        return;
      }
      const check=p.actions.findIndex(a=>a.label==='Check'&&a.child!=null);
      if(check<0)return;
      steps.push(planStep(p,check));
      p=nodes.get(p.actions[check].child);
    }
  }
  function open({board,steps,source,preferred=new Map(),selected=null}){
    if(readingCheckpoint||busy||source!==downloadable)return;
    const d=$('street-report');
    d.innerHTML=`<header><div><small id="sr-context"></small><h2 id="sr-title">${title(board.length)}策略</h2></div>
      <div class="sr-board">${board.map(tag).join('')}<b class="sr-mystery">?</b></div>
      <button id="sr-close" aria-label="关闭报告">×</button></header>
      <div id="sr-route"></div>
      <div id="sr-status" role="status"></div>
      <div id="sr-body" hidden>
        <div id="sr-tools">
          <select id="sr-holding" aria-label="行动范围或具体手牌"></select>
          <div class="tabs" id="sr-tabs"><button data-mode="mix">频率</button><button data-mode="ev">策略 EV</button><button data-mode="gap">行动差</button><button data-mode="br">后续提升</button></div>
          <div id="sr-pair"><select id="sr-action" aria-label="比较行动"></select><span>减</span><select id="sr-base" aria-label="基准行动"></select></div>
          <select id="sr-order" aria-label="排列方式"><option value="suit">按花色</option><option value="high">从高到低</option><option value="low">从低到高</option></select>
        </div>
        <div id="sr-summary"></div>
        <div id="sr-grid" role="group" aria-label="选择公共牌"></div>
        <div id="sr-detail"></div>
        <details id="sr-about"><summary>发牌概率和 EV 怎么算？</summary>
          <p>概率以所选路线为条件，包含双方的行动、手牌权重和阻断效应。选择具体手牌后只在这手牌能到达的局面间重新加权。选牌只改变这张报告，不会影响上一街的解。</p>
          <p>策略 EV 按每手牌自己的策略计算。行动 EV 表示让所选手牌或整个范围统一采用该行动，再按原策略继续。所有金额均为筹码。两项行动 EV 接近时，频率仍可能不同。</p>
          <p>后续提升是先做同一个行动，再把自己的后续选择改成最佳回应所增加的 EV。对手仍按原策略打，尚未发出的河牌按合法概率平均。数值越大，越要留意原策略在后续决策上的不足。</p>
          <p>灰格的「牌面」和「手牌」表示该牌已被占用。「无组合」表示双方没有兼容的底牌。「未到达」表示牌可发出，但按这条路线不会走到这里。明牌复习不计入盲练首答。</p>
        </details>
      </div>`;
    state={source,board:board.slice(),doc:solved,preferred,selected,steps,mode:'mix',
      runout:board.slice(solved.request.board.length),root:rootEV,user:window.riverAccount?.username};
    $('sr-close').onclick=()=>d.close();
    d.onclose=()=>{if(!d.open){controller?.abort();state=null;d.replaceChildren();}};
    d.showModal();
    load(steps);
  }
  function check(data,steps,s){
    const r=data?.result,q=s.doc.request,orig=s.doc.result;
    const bad=()=>fail('报告与原局面或所选路线不一致，未显示数据。');
    if(!r||!same(r.path,steps.map(m=>m.index))||!same(r.export_runout,s.runout)||
       !same(shape(data.request),shape(q))||
       r.iterations!==s.source.iteration||!['ip_ev','oop_ev'].every(k=>Math.abs(r[k]-orig[k])<1e-6)||
       !Array.isArray(r.nodes)||!integer(r.nodes.length,48-s.board.length,52-s.board.length))bad();
    const paid={oop:0,ip:0},bets={oop:0,ip:0};
    let street=q.board.length;
    for(const m of steps){
      if(m.street!==street){street=m.street;bets.oop=bets.ip=0;}
      paid[m.actor]+=m.a.to-bets[m.actor];
      bets[m.actor]=m.a.to;
    }
    const actor=street===s.board.length?'oop':steps.at(-1).actor==='oop'?'ip':'oop';
    const pot=q.pot+paid.oop+paid.ip;
    const actions=r.nodes[0].actions;
    if(!Array.isArray(actions)||!integer(actions.length,1,11)||
      !actions.every(a=>integer(a.to,0,q.stack)&&/^(?:Check|Fold|(?:Bet|Call|Raise to|All-in) [0-9]{1,10})$/.test(a.label)))bad();
    const byCard=new Map(),sourceIds=new Set(),pockets=new Set();
    let prob=0;
    for(const n of r.nodes){
      if(!validBoard(n.board)||!same(n.board.slice(0,-1),s.board)||n.pot!==pot||n.actor!==actor||
         !integer(n.source_id,1,Number.MAX_SAFE_INTEGER)||sourceIds.has(n.source_id)||
         !same(n.actions.map(actionKey),actions.map(actionKey))||!Number.isFinite(n.weight)||
         n.weight<0||n.weight>1+1e-7||!Array.isArray(n.combos)||n.combos.length>1326)bad();
      const draw=n.board.at(-1);
      if(byCard.has(draw))bad();
      byCard.set(draw,n);
      sourceIds.add(n.source_id);
      prob+=n.weight;
      let reach=0;
      const seen=new Set();
      for(const c of n.combos){
        if(typeof c.combo!=='string'||c.combo.length!==4||!comboParts(c.combo).every(isCard)||
           new Set([...n.board,...comboParts(c.combo)]).size!==n.board.length+2||seen.has(c.combo)||
           !Number.isFinite(c.reach)||c.reach<0||c.reach>1.0000001||
           typeof c.locked!=='boolean'||!validMix(c.strategy)||c.strategy.length!==actions.length||
           c.action_ev?.length!==actions.length||!c.action_ev.every(v=>Number.isFinite(v)||v===null)||
           (c.reach>0&&(!Number.isFinite(c.ev)||!c.action_ev.every(Number.isFinite))))bad();
        seen.add(c.combo);
        reach+=c.reach;
        pockets.add(c.combo);
      }
      if(n.weight>0&&Math.abs(reach-1)>1e-6)bad();
      window.riverPractice.validateResponse(n,n.response);
    }
    if(prob&&Math.abs(prob-1)>1e-6)bad();
    return {paid:paid[actor],pot,actor,actions,byCard,pockets,steps};
  }
  function status(message,error=false){
    $('sr-status').textContent=message;
    $('sr-status').hidden=!message;
    $('sr-status').classList.toggle('bad',error);
  }
  async function load(steps){
    const s=state,source=s.source,o=source.archive;
    controller?.abort();
    controller=new AbortController();
    const {signal}=controller;
    $('sr-body').hidden=true;
    status('正在比较各张'+title(s.board.length)+'…');
    const entry=o?.streetPack?o.packRow:o?.entry;
    const url=entry?'/api/study/practice-'+(o.streetPack?'pack':'library'):'/api/jobs'+source.path;
    const body={path:steps.map(m=>m.index),runout:s.runout};
    if(entry)Object.assign(body,{entry:entry.entry,line:entry.line});
    try{
      const res=await fetch(url+'/sweep',{...send('POST',body),signal,cache:'no-store'});
      if(res.status===422){
        const error=await res.json().catch(()=>null);
        throw Error(error?.error?.includes('输出限制')?'整份报告超出输出限制，请在范围分析中逐张选牌。':'所选行动没有可比较的后续决策。');
      }
      if(!res.ok)throw Error(({401:'请先登录。',403:'当前账号没有研究权限。',404:'已找不到原题或任务。',409:'原题或存档已更新，请重新打开。',410:'原任务没有保留可索引的策略，请启用分街浏览后重新求解。',429:'正在处理另一份报告，请稍后再试。'})[res.status]||'未能读取策略，请检查存档。');
      const doc=await res.json();
      if(signal.aborted||state!==s)return;
      if(!active(s))fail('当前局面已变更，请重新打开。');
      Object.assign(s,check(doc,steps,s));
      controls();
      paint();
      status('');
      $('sr-body').hidden=false;
    }catch(e){
      if(signal.aborted||state!==s)return;
      status(e.message,true);
      const retry=document.createElement('button');
      retry.textContent='重试';
      retry.onclick=()=>load(steps);
      $('sr-status').append(retry);
    }
  }
  function controls(){
    const s=state,{actor,actions,steps,board,pockets}=s;
    const first=steps.findIndex(step=>step.street>board.length);
    $('sr-title').textContent=title(board.length)+' · '+(actor==='oop'?'先手':'后手')+' '+actor.toUpperCase();
    $('sr-context').textContent=`底池 ${s.pot}　${s.root?'起点':'此刻'} EV · 筹码`;
    const path=steps.map((m,i)=>{
      const move=m.actor.toUpperCase()+' '+label(m.a);
      return i>=first&&first>=0?`<button data-prev="${i}" title="返回这一步之前">${move} ×</button>`:
        (i&&steps[i-1].street!==m.street?tag(board[m.street-1]):'')+`<span>${move}<b data-prior="${i}"></b></span>`;
    });
    path.splice(first<0?path.length:first,0,`<strong>${title(board.length)} ?</strong>`);
    html('sr-route',path.join('<i>›</i>'));
    $('sr-route').onclick=e=>{
      const b=e.target.closest('[data-prev]');
      if(b)load(steps.slice(0,+b.dataset.prev));
    };
    const holding=$('sr-holding');
    const combos=[...pockets].sort((a,b)=>sortHand(a).localeCompare(sortHand(b)));
    holding.replaceChildren(new Option('整个范围',''),...combos.map(v=>new Option(pocket(v),v)));
    const pinned=s.preferred.get(actor);
    const matched=pinned&&combos.find(v=>sortHand(v)===sortHand(pinned));
    if(pinned&&!matched)holding.add(new Option(pocket(pinned)+' · 不可达',pinned));
    holding.value=matched||pinned||'';
    const main=$('sr-action'),base=$('sr-base');
    for(const select of [main,base]){
      select.replaceChildren(...actions.map((a,i)=>new Option(label(a),i)));
      select.onchange=()=>{
        if(base.value===main.value&&actions.length>1)(select===base?main:base).selectedIndex=(select.selectedIndex+1)%actions.length;
        paint();
      };
    }
    main.selectedIndex=Math.min(1,actions.length-1);
    holding.onchange=()=>{s.preferred.set(actor,holding.value);paint();};
    $('sr-order').onchange=paint;
    if(actions.length<2&&s.mode==='gap')s.mode='mix';
    $('sr-tabs').onclick=e=>{
      if(e.target.dataset.mode){s.mode=e.target.dataset.mode;paint();}
    };
    s.colors=rangeView.actionColors(actions);
  }
  // Frequencies before the draw are knowable without conditioning earlier
  // decisions on future cards. Show only the selected seat's own actions.
  function previousActions(s){
    const slots=$('sr-route').querySelectorAll('[data-prior]');
    for(const slot of slots)slot.textContent='';
    if(!s.combo)return 1;
    const all=s.doc.result.nodes;
    let node=all[0],prob=1;
    for(const [i,m] of s.steps.entries()){
      if(m.street>s.board.length)break;
      const slot=slots[i];
      const a=node?.actions[m.index];
      if(!a||node.actor!==m.actor||node.board.length!==m.street||!same(actionKey(a),actionKey(m.a)))
        fail('无法核对发牌前的行动。');
      if(m.actor===s.actor){
        const hand=node.combos.find(c=>sortHand(c.combo)===sortHand(s.combo));
        if(!hand||hand.reach<=0)return null;
        const freq=hand.strategy[m.index];
        slot.textContent=' '+(freq>0&&freq<.0001?'＜0.01%':freq<1&&freq>.9999?'＞99.99%':fmt(100*freq,2)+'%');
        slot.title=pocket(s.combo)+' 在这一步采用'+label(m.a)+'的频率';
        slot.classList.toggle('sr-rare',freq<.01);
        prob*=freq;
      }
      const child=a.child??a.runouts.find(r=>r.card===s.board[m.street])?.child;
      node=all[child];
    }
    return prob;
  }
  // A hand's reach already contains card removal and both players' actions.
  // Use P(card | path) * P(hand | card, path), then normalize across cards.
  function aggregate(s,draw){
    const n=s.byCard.get(draw),combo=s.combo;
    const reason=s.board.includes(draw)?'牌面':combo&&comboParts(combo).includes(draw)?'手牌':
      !n?'无组合':!n.weight?'未到达':null;
    if(reason)return {draw,reason};
    const rows=n.combos.filter(c=>c.reach>0&&(!combo||c.combo===combo));
    if(!rows.length)return {draw,reason:'未到达'};
    const reach=rows.reduce((t,c)=>t+c.reach,0);
    const mean=f=>rows.reduce((t,c)=>t+c.reach*f(c),0)/reach;
    const strategy=n.actions.map((a,i)=>mean(c=>c.strategy[i]));
    const ev=n.actions.map((a,i)=>!s.root&&a.label==='Fold'?0:mean(c=>c.action_ev[i])+s.offset);
    const mixed=mean(c=>c.ev)+s.offset;
    const byHand=new Map(n.combos.map((c,i)=>[c,n.response.rows[i]]));
    const continuation=n.actions.map((a,i)=>!s.root&&a.label==='Fold'?0:mean(c=>byHand.get(c)[2+i])+s.offset);
    const localRatio=(n.response.ip_gain+n.response.oop_gain)/(2*n.pot);
    const value=s.mode==='mix'?strategy[s.main]:s.mode==='gap'?ev[s.main]-ev[s.base]:
      s.mode==='br'?continuation[s.main]-ev[s.main]:mixed;
    const exposed=rows.length===1?rows[0]:null;
    if(exposed)rangeView.noteStreet(s.doc,n,s.source,exposed.combo);
    return {draw,n,value,weight:n.weight*reach,ev,mixed,strategy,continuation,localRatio,exposed,locked:rows.some(c=>c.locked),train:rows.some(canTest)};
  }
  function paint(){
    const s=state;
    if(!s||!active(s))return $('street-report').close();
    s.combo=$('sr-holding').value;
    const prior=previousActions(s);
    s.main=+$('sr-action').value;s.base=+$('sr-base').value;
    s.offset=s.root?0:s.paid;
    const mix=s.mode==='mix',gap=s.mode==='gap';
    for(const b of $('sr-tabs').children){
      b.setAttribute('aria-pressed',b.dataset.mode===s.mode);
      b.disabled=b.dataset.mode==='gap'&&s.actions.length<2;
    }
    $('sr-pair').hidden=s.mode==='ev';
    $('sr-base').hidden=$('sr-pair').querySelector('span').hidden=!gap;
    const rows=cardOrder().map(c=>aggregate(s,c));
    const live=rows.filter(r=>!r.reason).sort((a,b)=>b.value-a.value);
    const total=live.reduce((t,r)=>t+r.weight,0);
    live.forEach(r=>r.weight/=total);
    const entry=s.source.archive?.packRow||s.source.archive?.entry;
    const deck=s.source.studyDeck||(entry?'3/deep/'+entry.line:null);
    const recorded=!deck||window.riverPractice.recordStreetViews(deck,s.user,live.filter(r=>r.exposed));
    const order=$('sr-order').value;
    const sorted=order==='suit'?rows:order==='high'?live:live.slice().reverse();
    s.rows=live;
    if(!live.some(r=>r.draw===s.selected))s.selected=live[0]?.draw;
    const avg=live.reduce((t,r)=>t+r.value*r.weight,0);
    const show=mix?pct:gap||s.mode==='br'?signed:n=>fmt(n);
    const metric=mix?label(s.actions[s.main])+' 频率':gap?'行动 EV 差':s.mode==='br'?label(s.actions[s.main])+' 后续提升':'策略 EV';
    const edge=(r,word)=>`<button data-edge="${r.draw}">${word} ${tag(r.draw)} ${show(r.value)}</button>`;
    html('sr-summary',live.length?`<span>${live.length} 张可达 · ${metric}均值 <b id="sr-avg">${show(avg)}</b></span>
      <div>${edge(live[0],'最高')}${edge(live.at(-1),'最低')}</div>`:'这条路线没有可到达的牌，请换手牌或返回上一步。');
    const high=live[0]?.value,low=live.at(-1)?.value;
    const scale=Math.max(Math.abs(high),Math.abs(low))||1;
    const tint=mix?s.colors[s.main]:s.mode==='br'?'#b67a31':'#309c85';
    $('sr-grid').classList.toggle('sr-suits',order==='suit');
    html('sr-grid',sorted.map(r=>{
      const value=r.value;
      const intensity=mix?value:gap?Math.abs(value)/scale:(value-low)/(high-low||1);
      const color=gap&&value<0?'#cc5975':tint;
      return `<button data-draw="${r.draw}" ${r.reason?'disabled':`style="--tone:${color};--heat:${Math.round(intensity*76+4)}%"`}
          aria-label="${suit(r.draw)} ${r.reason||metric+' '+show(value)}">${tag(r.draw)}
          <span>${r.reason||(mix?value>0&&value<.001?'＜0.1%':value<1&&value>.999?'＞99.9%':fmt(value*100,1)+'%':(gap&&value>0?'+':'')+fmt(value,1))}</span></button>`;
    }).join(''));
    $('sr-grid').onclick=e=>{
      const btn=e.target.closest('[data-draw]:enabled');
      if(btn)select(btn.dataset.draw,true);
    };
    $('sr-summary').onclick=e=>{
      const btn=e.target.closest('[data-edge]');
      if(btn)select(btn.dataset.edge,true);
    };
    const warnings=[];
    if(prior!==null&&prior<.01)warnings.push('这手牌走前面这条路线的自身行动频率不足 1%，请结合前街选择理解结果。');
    if(!recorded)warnings.push('其他标签页可能无法同步明牌标记。');
    if(s.doc.result.gap*50/s.doc.request.pot>.5)warnings.push('解的平均可利用度超过底池的 0.5%，细小差异仅供参考。');
    if(s.doc.sample)warnings.push(window.riverPractice.sampleSummary(s.doc));
    s.warning=warnings.join(' ');
    select(s.selected);
  }
  function responsePanel(s,r){
    const {n,ev,continuation}=r;
    const flip=window.riverPractice.reversal(s.actions,ev,continuation,n.pot);
    const rows=s.actions.map((a,i)=>{
      const extra=continuation[i]-ev[i];
      return `<div data-br-action="${i}" class="${s.mode==='br'&&s.main===i?'sr-focus':''}">
        <span>${label(a)}</span><span>${fmt(ev[i],4)}</span><b data-br-ev>${fmt(continuation[i],4)}</b><span>${signed(extra)}</span></div>`;
    }).join('');
    const note=s.combo?'':'每手牌先选同一行动，之后各自择优，按到达概率加权。';
    return `<details id="sr-response" ${s.mode==='br'?'open':''}><summary>如果改变后续打法</summary>
      ${flip?'<p class="sr-reversal">'+flip+'</p>':''}
      <div class="sr-br-head"><span>行动</span><span>原策略 EV</span><span>后续最佳 EV</span><span>提升</span></div>${rows}
      <p>对手保持原策略，自己从下一次行动起选择 EV 最高的打法。${note}${s.doc.request.locks?.length?'后续锁定照常生效。':''}全范围双方可提高的 EV 平均占底池 ${fmt(100*r.localRatio,3)}%。</p></details>`;
  }
  function select(draw,manual=false){
    const s=state,r=s.rows.find(v=>v.draw===draw);
    s.selected=draw;
    for(const b of $('sr-grid').children)b.setAttribute('aria-pressed',b.dataset.draw===draw);
    const panel=$('sr-detail');
    panel.hidden=!r;
    if(!r)return;
    const {n,ev,strategy,mixed}=r;
    const best=Math.max(...ev);
    const detail=s.actions.map((a,i)=>{
      const color=s.colors[i],diff=ev[i]-best;
      const next=/^(Bet |Raise |All-in )/.test(a.label)||a.label==='Check'&&s.actor==='oop';
      return `<div class="sr-act" data-index="${i}" style="--tone:${color}">
        <span><i></i>${label(a)}</span><span class="sr-meter"><i style="width:${strategy[i]*100}%"></i></span>
        <strong>${reachPct(strategy[i])}</strong><b>${fmt(ev[i],4)}</b>
        <span class="${diff===0?'sr-best':''}">${diff===0?'最高':signed(diff)}</span>
        ${next?`<button data-next="${i}" aria-label="比较${label(a)}后对手的行动">后续 ›</button>`:''}</div>`;
    }).join('');
    const compare=s.mode==='gap'?`<span>${label(s.actions[s.main])} 减 ${label(s.actions[s.base])} <b>${signed(r.value)}</b></span>`:'';
    const warnings=[s.warning];
    const {changed,margin,boundary}=window.riverPractice.compareContinuation(ev,r.continuation,n.pot);
    if(r.locked||s.doc.request.locks?.length)warnings.push('含锁定策略，行动 EV 只作比较。');
    const limit=window.riverPractice.tolerance;
    if(s.combo&&changed&&margin===null)
      warnings.push('改变后续打法可提高超过底池的 0.5%，暂不据此判错。');
    else if(s.combo&&boundary)warnings.push(window.riverPractice.boundaryNote(s.actions,boundary));
    else if(r.localRatio>limit)warnings.push('双方可提高的 EV 平均超过底池的 0.5%，暂不据此判错。');
    else if(s.combo&&strategy.some((v,i)=>v>=.01&&best-ev[i]>limit*s.pot))
      warnings.push('混合策略中有行动落后超过底池的 0.5%，暂不据此判错。');
    if(s.combo&&r.exposed?.reach<1e-8)warnings.push('这手牌极少到达此处，结果仅供参考。');
    const takeaway=warnings.join(' ').trim();
    panel.innerHTML=`<div class="sr-info">${tag(draw)}<strong>${s.combo?pocket(s.combo):'整个范围'}</strong>
      <span>条件概率 <b>${fmt(r.weight*100,4)}%</b></span><span>策略 EV <b>${fmt(mixed,4)}</b></span>${compare}</div>
      <div class="sr-act sr-label"><span>行动</span><span></span><span>频率</span><span>行动 EV</span><span>距最高</span></div>
      ${detail}
      ${responsePanel(s,r)}
      <footer><small>${s.combo&&margin!=null?window.riverPractice.marginNote(s.actions,ev,margin)+' ':''}${esc(takeaway||(!s.root&&s.paid?`已投入 ${s.paid}，此刻 EV 不再扣除。`:'金额为筹码。'))}</small>
      <div><button id="sr-train" ${r.train?'':'disabled'}>${!r.train?'无可练手牌':s.combo?'明牌复习':'抽一手练习'}</button>
      <button id="sr-open" class="primary">查看 ${suit(draw)} 范围 →</button></div></footer>`;
    panel.onclick=e=>{
      const b=e.target.closest('[data-next]');
      if(b)load(s.steps.concat(planStep(n,+b.dataset.next)));
    };
    $('sr-open').onclick=()=>jump(r,false);
    $('sr-train').onclick=()=>jump(r,true);
    if(manual&&matchMedia('(max-width:760px)').matches)panel.scrollIntoView({block:'nearest'});
  }
  async function jump(row,train){
    const s=state,d=$('street-report'),runout=s.runout.concat(row.draw);
    const path=s.steps.map(m=>m.index);
    const reject=()=>fail('所选牌的实际解与报告不一致，请重新打开报告。');
    const verify=doc=>{
      if(!active(s)||!same(shape(doc.request),shape(s.doc.request)))reject();
      const all=doc.result.nodes;
      let node=all[0];
      for(const m of s.steps){
        const a=node?.actions[m.index];
        if(!a||node.actor!==m.actor||!same(actionKey(m.a),actionKey(a)))reject();
        node=all[nextSteps(a)[0]?.child];
      }
      if(!node||node.source_id!==row.n.source_id||!same(node.board,row.n.board)||node.pot!==s.pot||
         node.actor!==s.actor||!same(node.actions.map(actionKey),s.actions.map(actionKey))||
         node.combos.length!==row.n.combos.length)reject();
      const info=window.riverPractice.responseFor(doc.result,node);
      if(!info||!['source_id','actor','board','rows','oop_gain','ip_gain'].every(k=>same(info[k],row.n.response[k])))reject();
      const tuple=c=>[c.combo,c.reach,!!c.locked,c.ev,c.strategy,c.action_ev];
      if(node.combos.some((c,i)=>!same(tuple(c),tuple(row.n.combos[i]))))reject();
    };
    try{
      status('正在打开 '+suit(row.draw)+' 的范围…');
      await readLine(s.source,runout,path,d,{verify,combo:s.combo,train});
    }catch(e){
      if(state===s){status(e.message,true);$('sr-status').scrollIntoView({block:'nearest'});}
    }
  }
  async function example(){
    await profileReady;
    if(window.riverAccount&&!await window.riverAccount.ready)fail('请先登录，再打开转牌示例。');
    const helper=window.riverPractice.archive;
    const {entries}=await helper.bundled();
    const row=entries.find(r=>helper.streetPack(r)&&r.line.startsWith('b2-6-')&&r.board.join('')==='Ts9h8d');
    let source;
    if(row){
      const doc=await helper.readFlop(row);
      const archive=await helper.bindEntry(row,doc,workstation);
      if(!archive)fail('当前用户无法读取这套多街存档。');
      source={archive,iteration:doc.result.iterations,size:row.street_bytes,request:doc.request};
      showResult(doc,null,source);
    }else{
      settings(examples.flop);
      $('lab-presets').open=true;
      const el=$('turns-example');
      el.removeAttribute('target');
      el.textContent='未挂载示例包 · 点此求解当前翻牌并比较转牌 →';
      el.onclick=async e=>{
        e.preventDefault();
        if(busy||dirty||readingCheckpoint)return issue(Error('请确认当前配置后，在下方开始求解。'));
        const previous=solved;
        await submit();
        if(solved!==previous){
          const option=$('street-options').querySelector('button');
          if(option)option.click();
        }
      };
      el.scrollIntoView({block:'center'});
      return;
    }
    const root=nodes.get(0),step=(n,pattern)=>planStep(n,n.actions.findIndex(a=>pattern.test(a.label)));
    const check=step(root,/^Check$/),ip=nodes.get(check.a.child),bet=step(ip,/^Bet 60$/);
    const response=nodes.get(bet.a.child),call=step(response,/^Call 60$/);
    const hand=ip.combos.find(c=>sortHand(c.combo)===sortHand('KsKh'));
    if(!hand)fail('示例中没有 K♠ K♥。');
    reviewDecision(ip,hand);
    const next={actor:'oop',street:4,index:0,a:{label:'Check',to:0}};
    open({board:root.board,steps:[check,bet,call,next],source,preferred:new Map([['ip',hand.combo]]),selected:'5c'});
  }
  function compare(n){
    const btn=$('street-options').querySelector('[data-street="'+n.board.length+'"]');
    if(btn)btn.click();
    else issue(Error('没有这条路线的可用存档。'));
  }
  return {attach,example,compare};
})();
