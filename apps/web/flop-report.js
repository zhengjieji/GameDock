'use strict';
// A board is the unit of comparison. Reach weights combine hands within
// one decision only. They must never be used to weight different boards.
(() => {
  const $=id=>document.getElementById(id);
  const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const ranks='23456789TJQKA',suits={s:'♠',c:'♣',d:'♦',h:'♥'};
  const num=(v,d=2)=>String(+v.toFixed(d));
  const pct=v=>v>0&&v<.0001?'&lt;0.01%':v<1&&v>.9999?'&gt;99.99%':num(100*v)+'%';
  const cards=board=>board.map(([r,s])=>'<b class="fr-'+s+'">'+(r==='T'?'10':r)+suits[s]+'</b>').join('');
  const boardKey=board=>board.slice().sort().join('');
  const option=(v,k)=>new Option(v,String(k));
  const handType=a=>a.label.replace(/^Check$/,'过牌').replace(/^Fold$/,'弃牌').replace(/^Bet /,'下注 ')
    .replace(/^All-in /,'全下 ').replace(/^Call /,'跟注 ').replace(/^Raise to /,'加注到 ');
  const shape=n=>n.actions.map(a=>[a.label,a.to,a.child,!!a.needs_card]);
  const mean=(rows,pick)=>rows.reduce((sum,r)=>sum+pick(r),0)/rows.length;
  const scale=(a,i,n)=>a.label==='Fold'?'#78b9eb':a.label==='Check'||a.label.startsWith('Call ')?'#69d8b3':
    'hsl('+Math.round(41-50*(i-1)/Math.max(1,n-2))+' 87% 68%)';
  function groups(items,blind){
    const skip=boardKey(blind),seen=new Set(),map=new Map();
    let excluded=0;
    for(const item of items){
      const {row}=item,board=boardKey(row.board);
      if(board===skip){excluded++;continue;}
      // Only the public flop changes. Keep book version, preflop history,
      // blind/ante/stack configuration and all three street menus intact.
      const key=[row.line.replace('-'+row.board.join('')+'-','-*-'),row.pot,row.stack].join('/');
      const unique=key+'/'+board;
      if(seen.has(unique))continue;
      seen.add(unique);
      if(!map.has(key))map.set(key,[]);
      map.get(key).push(item);
    }
    return {excluded,sets:[...map.values()].filter(group=>group.length>=2).sort((a,b)=>b.length-a.length)};
  }
  function names(pre){
    const [count,opener,defender]=pre.values;
    const order=seat=>count===2?1-seat:(seat+2)%count;
    const sorted=[opener,defender].sort((a,b)=>order(a)-order(b)).map(i=>pre.names[i]);
    return {oop:sorted[0],ip:sorted[1]};
  }
  const bad=()=>{throw Error('无法核对范围权重或行动树');};
  const sum=values=>values.reduce((s,v)=>s+v,0);
  const finite=Number.isFinite;
  // Normalize physical cards, including pocket pairs whose suit order can
  // differ in hand-written requests. Keep the solver's spelling for links.
  const cardIndex=c=>ranks.indexOf(c[0])*4+'cdhs'.indexOf(c[1]);
  const pocket=combo=>{
    if(!/^(?:[2-9TJQKA][cdhs]){2}$/.test(combo))bad();
    const [a,b]=combo.match(/../g);
    if(a===b)bad();
    return cardIndex(a)>cardIndex(b)?a+b:b+a;
  };
  const family=k=>k[0]+k[2]+(k[0]===k[2]?'':k[1]===k[3]?'s':'o');
  const pocketName=k=>k.match(/../g).map(([r,s])=>(r==='T'?'10':r)+suits[s]).join(' ');
  const delta=(n,i)=>n.ev[i]-n.ev[n.base];
  const signed=v=>(v>=.00005?'+':'')+num(v,4);
  function narrow(n,hand,combo,concept){
    if(!hand)return n;
    const subset=combo?[n.live.get(combo)].filter(Boolean):
      [...n.live].filter(([k])=>hand===concept?.id?concept.matches(n.board,k):family(k)===hand).map(([,c])=>c);
    if(!subset.length)return null;
    const mass=sum(subset.map(h=>h.reach));
    const avg=fn=>sum(subset.map(h=>h.reach*fn(h)))/mass;
    return {...n,combos:subset.length,value:avg(h=>h.ev),
      freq:n.freq.map((_,i)=>avg(h=>h.strategy[i])),ev:n.ev.map((_,i)=>avg(h=>h.action_ev[i])),
      single:subset.length===1?subset[0].combo:null};
  }
  function summarize(n,ctx,request){
    const {actor,paid,other}=ctx,facing=other>paid;
    if(!n||n.actor!==actor||n.pot!==request.pot+paid+other||other<paid||!n.actions?.length||
      !Array.isArray(n.combos)||n.actions.some(a=>!Number.isSafeInteger(a.to)||a.to<0||a.to>request.stack||
        !(a.label==='All-in '+a.to&&a.to===request.stack&&a.to>other||
          (facing?(a.label==='Fold'&&a.to===0||a.label==='Call '+(other-paid)&&a.to===other||
            a.label==='Raise to '+a.to&&a.to>other):
            (a.label==='Check'&&a.to===paid||a.label==='Bet '+a.to&&a.to>other)))))bad();
    const live=new Map(),ev=Array(n.actions.length).fill(0),freq=ev.slice();
    const base=n.actions.findIndex(a=>a.label===(facing?'Fold':'Check'));
    if(base<0||n.actions.length<2)bad();
    let mass=0,value=0;
    for(const c of n.combos){
      if(!finite(c.reach)||c.reach<0||c.locked)bad();
      if(!c.reach)continue;
      const k=pocket(c.combo);
      if(live.has(k)||k.match(/../g).some(card=>request.board.includes(card))||
        !finite(c.ev)||c.strategy.length!==freq.length||
        c.action_ev.length!==freq.length||!c.action_ev.every(finite)||
        !c.strategy.every(p=>finite(p)&&p>=0)||Math.abs(sum(c.strategy)-1)>1e-7)bad();
      // Stored EV starts at the flop. A player responding to a raise has
      // already committed chips. From this decision, folding is worth zero.
      if(facing&&Math.abs(c.action_ev[base]+paid)>1e-7)bad();
      const hand=paid?{...c,ev:c.ev+paid,action_ev:c.action_ev.map(v=>v+paid)}:c;
      live.set(k,hand);
      mass+=c.reach;value+=hand.ev*c.reach;
      for(let j=0;j<freq.length;j++){
        freq[j]+=c.strategy[j]*c.reach;
        ev[j]+=hand.action_ev[j]*c.reach;
      }
    }
    if(!mass)return null;
    if(Math.abs(mass-1)>1e-6)bad();
    return {id:n.id,source:n.source_id??n.id,live,base,board:request.board,combos:live.size,value:value/mass,freq:freq.map(p=>p/mass),
      ev:ev.map(v=>v/mass),actions:n.actions.map(handType),
      colors:n.actions.map((a,i)=>scale(a,i,n.actions.length))};
  }
  function project(item,{request:q,result:r}){
    const {pre,row}=item;
    if(q.min_bet!==pre.estimate.min_bet||q.pot!==pre.estimate.pot||q.stack!==pre.estimate.stack||
      q.locks?.length||q.exact_actions?.length||r.lock_count>0)bad();
    const menu=m=>JSON.stringify([m.bets,m.raises,m.max_raises,m.allow_all_in]);
    for(const street of ['flop','turn','river']){
      const actual=(q.street_menus||[]).find(m=>m.street===street)||q;
      const expected=pre.menus.find(m=>m.street===street)||{bets:[50],raises:[],max_raises:0,allow_all_in:false};
      if(menu(actual)!==menu(expected))bad();
    }
    const pending=new Map([[0,{actor:'oop',paid:0,other:0,path:[],labels:[],route:[],reachable:true}]]);
    const choices=[],views={};
    for(const n of r.nodes){
      const ctx=pending.get(n.id);
      if(!ctx||r.nodes[n.id]!==n)bad();
      pending.delete(n.id);
      const summary=summarize(n,ctx,q);
      const {actor,path,labels,paid,other,reachable}=ctx;
      if(reachable&&!summary)bad();
      if(summary)summary.caution=combo=>{
        const c=n.combos.find(h=>h.combo===combo),practice=window.riverPractice;
        if(!practice.eligible(c))return '这手牌极少出现，仅供比较';
        const grade=practice.assessment({n,c,doc:{request:q,result:r},context:ctx});
        if(grade.rare||grade.rareOwn)return '这条路线极少出现，仅供比较';
        if(grade.conflict)return '频率和 EV 有冲突，仅供比较';
        return '';
      };
      const id=path.length===0?'oop':path.length===1&&path[0]==='Check'?'ip':'node-'+n.id;
      choices.push({id,actor,path,labels,pot:n.pot,paid,other});
      views[id]=reachable?summary:null;
      n.actions.forEach((a,i)=>{
        if(a.child==null)return;
        if(!Number.isSafeInteger(a.child)||a.child<=n.id||pending.has(a.child)||a.to<other)bad();
        pending.set(a.child,{actor:actor==='oop'?'ip':'oop',paid:other,other:a.to,
          path:[...path,a.label],labels:[...labels,handType(a)],route:[...ctx.route,{p:n,index:i}],
          reachable:reachable&&summary.freq[i]>0});
      });
    }
    if(pending.size||!views.oop||!('ip' in views))bad();
    const high=Math.max(...row.board.map(card=>ranks.indexOf(card[0])));
    const tree=JSON.stringify(r.nodes.map(n=>[n.actor,n.pot,shape(n)]));
    return {...item,tree,high,choices,...views,check:views.oop.freq[views.oop.base],
      gap:50*r.gap/q.pot,algorithm:r.algorithm};
  }
  function mix(row){
    const bars=row.freq.map((v,i)=>'<i style="width:'+100*v+'%;background:'+row.colors[i]+'"></i>').join('');
    const keys=row.actions.map((name,i)=>'<span style="--tone:'+row.colors[i]+'">'+esc(name)+' <b data-fr-freq="'+i+'">'+pct(row.freq[i])+'</b></span>').join('');
    return '<div class="fr-distribution"><div class="fr-bar" aria-hidden="true">'+bars+'</div><div class="fr-key">'+keys+'</div></div>';
  }
  function detail(r,node,hand){
    const line=node.actions.map((name,i)=>'<span>'+esc(name)+'</span><b>'+pct(node.freq[i])+'</b><b data-fr-action-ev="'+i+'">'+num(node.ev[i],4)+'</b>').join('');
    return '<details><summary>各行动 EV</summary><div class="fr-detail"><span>行动</span><span>频率</span><span>'+(hand?'所选手牌':'全范围')+' EV</span>'+line+
      '</div><small>假设所选组合在此都选同一个行动，之后仍按原策略打。'+esc(r.algorithm.toUpperCase())+' · '+r.row.iterations+' 轮 · 整体平均改善占底池 '+num(r.gap,4)+'%。</small></details>';
  }
  const template=`
    <div class="fr-header"><div><small>完整范围题库</small><h2 id="flop-title">翻牌对比</h2></div>
      <button class="circle" id="flop-close" aria-label="关闭翻牌对比" autofocus>×</button></div>
    <div id="flop-controls">
      <label>翻前路线与下注树<select id="flop-group"></select></label>
      <label>比较决策<select id="flop-actor"></select></label>
    </div>
    <p id="flop-line"></p>
    <div class="fr-load"><span id="flop-status" role="status"></span>
      <button id="flop-cancel" hidden>取消读取</button><button id="flop-retry" hidden>重新读取</button></div>
    <p id="flop-error" role="alert"></p>
    <div id="flop-content" hidden>
      <div class="fr-focus">
        <label>我的手牌<select id="flop-hand"></select></label>
        <label id="flop-specific" hidden>具体组合<select id="flop-combo"></select></label>
        <label><span id="flop-reference">与过牌比较</span><select id="flop-action"></select></label>
      </div>
      <div class="fr-filters">
        <label>花色<select id="flop-suits"><option value="">全部花色</option><option>同花</option><option>双色</option><option>彩虹</option></select></label>
        <label>对子<select id="flop-pair"><option value="">全部牌型</option><option>无对子</option><option>有对子</option><option>三条</option></select></label>
        <label>排序<select id="flop-sort"></select></label>
        <button id="flop-order" aria-label="切换排序方向">↓ 降序</button>
      </div>
      <div id="flop-summary"></div>
      <p id="flop-method"></p>
      <div id="flop-rows"></div>
    </div>
    <p id="flop-policy"></p>`;
  function open({items,blind,read,analyze,expose,focus}){
    const concept=focus?.concept;
    const initialHand=concept?.id||focus?.hand||'',initialCombo=focus?.combo?pocket(focus.combo):'';
    const user=window.riverAccount?.username;
    const builtIn=items.length>0&&items.every(item=>item.row?.source==='pack');
    const allowed=()=>window.riverAccount?.canStudy&&window.riverAccount.username===user&&
      (builtIn||user===null);
    const dialog=$('flop-dialog');
    if(!allowed()||dialog.open)return;
    const {sets,excluded}=groups(items,blind);
    dialog.innerHTML=template;
    if(builtIn)dialog.querySelector('.fr-header small').textContent='翻牌专项训练';
    const group=$('flop-group'),actor=$('flop-actor'),sort=$('flop-sort'),order=$('flop-order');
    const stop=$('flop-cancel'),retry=$('flop-retry'),status=$('flop-status'),error=$('flop-error');
    const content=$('flop-content'),list=$('flop-rows'),summary=$('flop-summary');
    const hand=$('flop-hand'),combo=$('flop-combo'),action=$('flop-action');
    let projected=[],controller,descending=true,pinnedPath=null,loaded=false;
    const clear=()=>{
      controller?.abort();
      controller=null;
      projected=[];
      stop.hidden=retry.hidden=content.hidden=true;
      error.textContent='';
      list.replaceChildren();summary.replaceChildren();
    };
    function dispose(){
      clear();
      dialog.replaceChildren();
      if(dialog.open)dialog.close();
      window.removeEventListener('pokerlab-account-reset',dispose);
      window.removeEventListener('pagehide',dispose);
      dialog.removeEventListener('close',dispose);
    }
    window.addEventListener('pokerlab-account-reset',dispose);
    window.addEventListener('pagehide',dispose);
    dialog.addEventListener('close',dispose);
    $('flop-close').onclick=dispose;
    dialog.showModal();
    const omitted=items.length-sets.reduce((n,g)=>n+g.length,0);
    $('flop-policy').textContent=(excluded?'已隐藏当前盲题的翻牌。':'')+
      '仅比较同一翻前路线、策略库版本、筹码和三街下注树。每组至少两张不同翻牌。'+
      (omitted>excluded?'另有 '+(omitted-excluded)+' 项未成组或重复。':'');
    if(!sets.length){
      $('flop-controls').hidden=true;
      status.textContent='所选牌面没有可比较的同组样本。请返回题库扩大筛选，或保存相同设置下的其他翻牌。';
      return;
    }
    for(const [i,groupRows] of sets.entries()){
      const {pre}=groupRows[0];
      const flop=pre.menus.find(m=>m.street==='flop')||{bets:[50]};
      const menu=flop.bets.map(v=>v+'%').concat(flop.allow_all_in?'全下':[]).join(' / ');
      const seats=names(pre);
      group.add(option(groupRows.length+' 张 · '+pre.target.players+' 人 · '+seats.oop+' / '+seats.ip+' · '+menu+' · '+pre.title,i));
    }
    function fillCombos(){
      const prev=combo.value,keys=new Set();
      $('flop-specific').hidden=!hand.value||hand.value===concept?.id;
      if(hand.value)for(const r of projected){
        const n=r[actor.value];
        if(n)for(const k of n.live.keys())if(family(k)===hand.value)keys.add(k);
      }
      combo.replaceChildren(option('所有花色',''),...[...keys].sort((a,b)=>cardIndex(b)-cardIndex(a)||
        cardIndex(b.slice(2))-cardIndex(a.slice(2))).map(k=>option(pocketName(k),k)));
      if(keys.has(prev))combo.value=prev;
    }
    function controls(preserve){
      const type=preserve?hand.value:initialHand,prev=preserve?combo.value:initialCombo;
      const act=action.selectedOptions[0]?.textContent;
      const nodes=projected.map(r=>r[actor.value]).filter(Boolean);
      const types=new Set();
      for(const n of nodes)for(const k of n.live.keys())types.add(family(k));
      // Preserve an explicit selection across seat changes, even if the
      // other player never holds this hand. Never silently widen a filter.
      if(type&&type!==concept?.id)types.add(type);
      const order=k=>ranks.indexOf(k[0])*32+ranks.indexOf(k[1])*2+Number(k.endsWith('s'));
      hand.replaceChildren(option('全部范围',''),...(concept?[option(concept.label,concept.id)]:[]),
        ...[...types].sort((a,b)=>order(b)-order(a)).map(k=>option(k,k)));
      hand.value=type;
      fillCombos();
      if(prev&&combo.value!==prev)combo.add(option(pocketName(prev),prev));
      combo.value=prev;
      const model=nodes[0];
      $('flop-reference').textContent=model?'与'+model.actions[model.base]+'比较':'行动对比';
      action.replaceChildren(option('选择行动',''));
      model?.actions.forEach((a,i)=>{if(i!==model.base)action.add(option(a,i));});
      const previous=preserve&&act&&[...action.options].find(o=>o.textContent===act);
      if(previous)action.value=previous.value;
      else if(focus&&type&&action.options.length===2)action.selectedIndex=1;
    }
    function render(resetSort=false){
      if(!dialog.open||!allowed())return;
      const side=actor.value;
      const spot=projected[0].choices.find(c=>c.id===side);
      if(!spot)return;
      const ref=spot.other>spot.paid?'弃牌':'过牌';
      const {pre,menu}=projected[0];
      $('flop-line').textContent=pre.title+' · '+pre.stakes+' · 底池 '+spot.pot+
        (spot.other?' · 已投 '+spot.paid+' · 需跟 '+(spot.other-spot.paid):' · 有效筹码 '+projected[0].row.stack)+' · '+menu;
      const pool=projected.filter(r=>r[side]);
      list.replaceChildren();summary.replaceChildren();
      const unavailable=projected.length-pool.length;
      const measure=action.value===''?null:Number(action.value);
      if(resetSort){
        const previous=sort.value;
        sort.replaceChildren(option('策略 EV','value'),option('组合数量','combos'),option('最高牌点','high'),
          ...(pool[0]?.[side].actions||[]).map((name,i)=>option(name+'频率','freq'+i)));
        if(measure!==null)sort.add(option('相对'+ref+' EV 差','delta'));
        if([...sort.options].some(o=>o.value===previous))sort.value=previous;
      }
      const filtered=pool.filter(r=>['suits','pair'].every(k=>{
        const value=$('flop-'+k).value;
        return !value||r[k]===value;
      }));
      const rows=[],revealed=[];
      let blocked=0;
      for(const r of filtered){
        const n=narrow(r[side],hand.value,combo.value,concept);
        if(n){
          rows.push({...r,[side]:n});
          if(n.single)revealed.push({line:r.row.line,source:n.source,combo:n.single});
        }else if(combo.value&&combo.value.match(/../g).some(c=>r.row.board.includes(c)))blocked++;
      }
      if(revealed.length)expose?.(revealed);
      const outside=filtered.length-rows.length-blocked;
      $('flop-method').textContent=(combo.value?'只看 '+pocketName(combo.value)+'。':
        '同一牌面内按'+(hand.value?hand.selectedOptions[0].textContent+' ':'')+'组合的到达权重计算。')+
        'EV 从当前决策起算，单位为筹码。'+(spot.paid?'已投入的 '+spot.paid+' 不重复扣除。':'')+
        '翻牌等权，不代表实际发牌分布。'+
        (unavailable?'有 '+unavailable+' 张牌面未到达这个决策，已排除。':'')+
        (blocked?'公共牌阻断 '+blocked+' 张。':'')+(outside?'范围外或不可达 '+outside+' 张。':'')+
        (measure===null?'':'正值表示所选行动收益高于'+ref+'。');
      if(!rows.length){
        summary.innerHTML=pool.length?'没有符合条件的可达组合。<button id="flop-reset">清除筛选</button>':'这组牌面都没有到达这个决策。请选择其他行动路线。';
        if(pool.length)$('flop-reset').onclick=()=>{
          $('flop-suits').value=$('flop-pair').value='';
          hand.value='';fillCombos();
          render();
        };
        return;
      }
      const model=rows[0][side];
      const value=mean(rows,r=>r[side].value);
      const freq=model.freq.map((_,i)=>mean(rows,r=>r[side].freq[i]));
      summary.innerHTML='<div class="fr-stat"><small data-fr-count>'+rows.length+' / '+projected.length+' 张 · 等权平均 EV</small><strong data-fr-mean>'+num(value,4)+'</strong></div>'+
        mix({...model,freq});
      function difference(v){
        return '<small class="fr-delta">'+esc(model.actions[measure])+' − '+ref+' <b class="'+(v<0?'fr-minus':'')+'" data-fr-delta>'+signed(v)+'</b></small>';
      }
      if(measure!==null)summary.querySelector('.fr-stat').insertAdjacentHTML('beforeend',difference(mean(rows,r=>delta(r[side],measure))));
      const score=r=>sort.value==='delta'?delta(r[side],measure):sort.value==='high'?r.high:sort.value.startsWith('freq')?r[side].freq[+sort.value.slice(4)]:r[side][sort.value];
      rows.sort((a,b)=>(descending?-1:1)*(score(a)-score(b))||boardKey(a.row.board).localeCompare(boardKey(b.row.board)));
      for(const r of rows){
        const n=r[side],article=document.createElement('article');
        const caution=n.single?n.caution(n.single):'';
        article.dataset.board=r.row.board.join('');
        article.innerHTML='<div class="fr-board"><div>'+cards(r.row.board)+'</div><small>'+r.suits+' · '+r.pair+'</small></div>'+
          '<div class="fr-stat"><div><small>EV </small><strong data-fr-ev>'+num(n.value,4)+'</strong></div><small data-fr-combos>'+n.combos+' 个组合'+(n.single?' · '+pocketName(n.single):'')+'</small></div>'+
          mix(n)+'<button data-fr-open>范围分析 ↗</button>'+
          '<div class="fr-extra">'+(measure===null?'':difference(delta(n,measure)))+detail(r,n,hand.value)+(side==='ip'?'<small>先手过牌 '+pct(r.check)+'</small>':'')+
          (caution?'<small class="fr-warn">'+esc(caution)+'</small>':'')+
          (r.gap>.5?'<small class="fr-warn">整体精度有限</small>':'')+'</div>';
        article.querySelector('[data-fr-open]').onclick=()=>{
          if(!dialog.open||!allowed())return;
          error.textContent='';
          analyze(r.row,n.id,error,n.single);
        };
        list.append(article);
      }
    }
    async function load(){
      clear();
      const items=sets[+group.value],{pre,row,menu}=items[0];
      const positions=names(pre);
      actor.replaceChildren();
      actor.disabled=true;
      $('flop-line').innerHTML='<span>'+esc(pre.title)+' · </span>'+esc(pre.stakes)+' · 底池 '+row.pot+' · 有效筹码 '+row.stack+' · '+esc(menu);
      $('flop-pair').value=$('flop-suits').value='';
      sort.replaceChildren();
      stop.hidden=false;
      const active=controller=new AbortController();
      const valid=()=>controller===active&&dialog.open&&allowed();
      let failed=0,reason='';
      // Read sequentially. As soon as a report is closed or replaced, the
      // next board is never requested. A missing index must not open a tree.
      for(const [i,item] of items.entries()){
        if(!valid())return;
        status.textContent='正在读取翻牌 '+(i+1)+' / '+items.length;
        try{
          const doc=await read(item.row,active.signal);
          if(!valid())return;
          const row=project(item,doc);
          if(projected.length&&row.tree!==projected[0].tree)bad();
          projected.push(row);
        }catch(e){
          if(!valid())return;
          if(e.status===401||e.status===403){dispose();return;}
          failed++;
          if(e.status===429){reason='请求较多，请稍后重试。';break;}
          reason=e.status===410?'旧存档缺少轻量翻牌索引。':e.status===404?'有存档已移除。':'部分翻牌无法读取或核验。';
        }
      }
      if(!valid())return;
      stop.hidden=true;
      retry.hidden=!failed;
      status.textContent=failed?reason+' 已读取 '+projected.length+' / '+items.length+' 张。':'';
      if(projected.length<2){status.textContent+='有效样本不足两张，未生成对比。';return;}
      // Keep a single betting line across every board. When a drill permits
      // several sizes, start at the matching line with the most examples.
      let selected='',largest=-1,retained='';
      for(const {id,actor:side,path,labels} of projected[0].choices){
        const title=id==='oop'?'先手 · 翻牌起点':id==='ip'?'后手 · 先手过牌后':labels.join(' → ')+' 后';
        actor.add(option(positions[side]+' · '+title,id));
        // Identical node numbers can describe different bet sizes across groups.
        if(pinnedPath===JSON.stringify(path))retained=id;
        if(focus&&!focus.matches(items[0],side,path))continue;
        const count=projected.filter(r=>r[id]&&narrow(r[id],initialHand,initialCombo,concept)).length;
        if(count>largest){largest=count;selected=id;}
      }
      if(!selected){status.textContent='所选训练场景没有匹配的决策。请返回专项训练更换条件。';return;}
      actor.value=retained||selected;
      if(pinnedPath&&!retained)status.textContent+=' 新组没有上次所选的行动路线，请核对当前决策。';
      actor.disabled=false;
      content.hidden=false;
      controls(loaded);
      loaded=true;
      render(true);
    }
    group.onchange=retry.onclick=load;
    stop.onclick=()=>{
      clear();
      status.textContent='读取已取消。';
      retry.hidden=false;
    };
    actor.onchange=()=>{
      pinnedPath=JSON.stringify(projected[0].choices.find(c=>c.id===actor.value).path);
      controls(true);render(true);
    };
    hand.onchange=()=>{fillCombos();render();};
    combo.onchange=()=>render();
    action.onchange=()=>render(true);
    for(const id of ['flop-suits','flop-pair','flop-sort'])$(id).onchange=()=>render();
    order.onclick=()=>{descending=!descending;order.textContent=descending?'↓ 降序':'↑ 升序';render();};
    load();
  }
  window.riverFlopReport={open};
})();
