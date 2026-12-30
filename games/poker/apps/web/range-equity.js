'use strict';

// Start with each player's own range. Solver reach is already a posterior
// marginal and must never be fed into the mutual card removal calculation.
const rangeEquity=(()=>{
  const root=document.getElementById('range-duel');
  const sides=['oop','ip'], titles={oop:'先手 OOP',ip:'后手 IP'};
  const modes=[['grid','组合矩阵'],['dist','权益分布'],['next','发牌影响']];
  const filters=['0–20%','20–40%','40–60%','60–80%','80–100%'];
  const pack=x=>x*100;
  const format=x=>!Number.isFinite(x)?'—':x>0&&x<.00005?'＜0.005%':
    x<1&&x>.99995?'＞99.995%':Number(pack(x).toFixed(2))+'%';
  const delta=x=>(x>0.00005?'+':'')+Number(pack(x).toFixed(2));
  const cardName=c=>(c[0]==='T'?'10':c[0])+glyph[c[1]];
  const suit=c=>'<span class="eq-card '+('hd'.includes(c[1])?'warm':'')+'">'+cardName(c)+'</span>';
  const total=(rows,f)=>rows.reduce((a,r)=>a+f(r),0);
  const ratio=(rows,f)=>{const mass=total(rows,r=>r.reach);return mass?total(rows,r=>(r.reach/mass)*f(r)):null;};
  const check=(ok,msg='局面数据不完整，请重新求解。')=>{if(!ok)throw Error(msg);};
  let doc,node,trace,mode='grid',edge=-1,extra=[],pinned=null,group='',active='oop';
  let filter=null,data,stop,serial=0;
  const cache=new Map();
  const bucket=x=>Math.min(4,Math.floor(x*5));
  const matches=r=>!filter||filter.type==='made'&&r.made===filter.key||
    filter.type==='band'&&bucket(r.equity)===filter.key;

  function weightedInput(source,current,path,action=-1,runout=[],fixed=null){
    const board=[...current.board,...runout],dead=new Set(board);
    check(dead.size===board.length&&board.every(isCard)&&board.length<=5);
    const q={board};
    for(const side of sides){
      // Relative weights are sufficient. Renormalize in log space on deep
      // branches, where multiplying reach directly can erase an entire range.
      const weights=new Map();
      const original=source.request[side];
      const raw=parseRange(original);
      if(original.every(row=>/^([2-9TJQKA][cdhs]){2}$/.test(typeof row==='string'?row:row.combo))){
        check(original.length===raw.size,'范围中包含重复手牌，请重新检查原始范围。');
      }
      for(const [combo,w] of raw){
        if(!comboParts(combo).some(c=>dead.has(c)))weights.set(combo,Math.log(w));
      }
      const line=action<0?path.route:[...path.route,{p:current,index:action}];
      for(const {p,index} of line){
        if(p.actor!==side)continue;
        const frequencies=new Map(p.combos.map(r=>[sortHand(r.combo),r.strategy[index]]));
        check(frequencies.size===p.combos.length,'求解结果中有重复的手牌组合，请重新求解。');
        for(const [combo,w] of weights){
          const f=frequencies.get(combo);
          check(Number.isFinite(f)&&f>=0&&f<=1+1e-10,'缺少此前各步的组合策略，无法还原范围。');
          if(f>0)weights.set(combo,w+Math.log(f));else weights.delete(combo);
        }
      }
      if(fixed?.side===side){
        check(weights.has(fixed.combo),'按当前策略，这手牌无法到达此节点。');
        q[side]=[fixed.combo];
      }else{
        check(weights.size,'双方范围中没有能走到这一步的手牌组合。');
        const max=Math.max(...weights.values());
        q[side]=[...weights].map(([combo,w])=>{
          const weight=Math.exp(w-max);
          check(weight>0,'这条路线的权重差距过大，无法保留全部组合。');
          return weight===1?combo:{combo,weight};
        });
      }
    }
    return q;
  }

  function verify(result,q){
    const probability=n=>Number.isFinite(n)&&n>=0&&n<=1;
    const near=(a,b)=>Math.abs(a-b)<1e-8;
    const checkFractions=r=>[r.win,r.tie,r.equity].every(probability)&&near(r.win+r.tie/2,r.equity);
    check(result.board.join()===q.board.join()&&result.runouts===[990,44,1][q.board.length-3]);
    check(Number.isSafeInteger(result.pairs)&&result.pairs>0&&result.pairs<=q.oop.length*q.ip.length);
    check(near(result.oop.equity+result.ip.equity,1)&&near(result.oop.tie,result.ip.tie));
    const current=new Map(node.combos.map(c=>[sortHand(c.combo),c]));
    check(current.size===node.combos.length,'求解结果中有重复的手牌组合，请重新求解。');
    for(const side of sides){
      const r=result[side],rows=r.combos;
      check(checkFractions(r)&&rows.length===q[side].length);
      for(const [i,h] of rows.entries()){
        const combo=q[side][i]?.combo??q[side][i];
        check(combo===h.combo&&probability(h.reach));
        check(h.reach>0?checkFractions(h):[h.win,h.tie,h.equity].every(x=>x===null));
        if(side===node.actor&&edge<0&&!pinned&&!extra.length){
          check(near(h.reach,current.get(h.combo)?.reach),'求解结果中的到达权重与行动路线不符，已停止比较。');
        }
        h.made=rangeView.madeHand([...q.board,...comboParts(combo)]);
      }
      check(near(total(rows,c=>c.reach),1)&&near(total(rows,c=>c.reach*c.equity),r.equity));
    }
    const next=result.next;
    check(q.board.length===5?next.length===0:next.length>0);
    if(next.length){
      check(new Set(next.map(r=>r.card)).size===next.length);
      check(next.every(r=>isCard(r.card)&&!q.board.includes(r.card)&&probability(r.probability)&&
        r.probability>0&&probability(r.oop)&&probability(r.ip)&&near(r.oop+r.ip,1)));
      check(near(total(next,r=>r.probability),1)&&near(total(next,r=>r.probability*r.oop),result.oop.equity));
    }
  }

  function cancel(){
    ++serial;
    if(stop)stop.abort();
    stop=null;
    data=null;
    root.removeAttribute('aria-busy');
  }
  function show(visible){
    root.hidden=!visible;
    $('policy-workspace').hidden=visible;
    $('ev-origin').hidden=visible;
    $('view-policy').setAttribute('aria-pressed',!visible);
    $('view-equity').setAttribute('aria-pressed',visible);
    $('browser').classList.toggle('show-equity',visible);
    if(!visible)$('browser').classList.remove('eq-conditional');
  }
  function close(){
    cancel();
    show(false);
    root.replaceChildren();
  }
  function attach(source,current,context){
    if(doc!==source||node!==current)cache.clear();
    doc=source;node=current;trace=context;
    edge=-1;extra=[];pinned=null;filter=null;active=node.actor;group='';mode='grid';
  }
  function badge(){
    const parts=[];
    if(pinned)parts.push('<button data-eq-unpin>'+titles[pinned.side]+' · '+comboHtml(pinned.combo)+' ×</button>');
    if(extra.length)parts.push('<button data-eq-undo>假设发 '+extra.map(suit).join(' ')+' ↶</button>');
    return parts.join('');
  }
  function header(){
    const options=node.actions.map((a,i)=>{
      const p=total(node.combos,c=>c.reach*c.strategy[i]);
      const usable=p>0||node.combos.some(c=>c.reach>0&&c.strategy[i]>0);
      return '<option value="'+i+'" '+(edge===i?'selected ':'')+(usable?'':'disabled')+'>'+
        esc(label(a))+' · '+(!p&&usable?'＜0.005%':format(p))+'</option>';
    });
    return '<div class="eq-tools"><label>'+titles[node.actor]+
      ' <select id="eq-line" aria-label="按当前行动筛选双方范围"><option value="-1">行动前</option>'+
      options.join('')+'</select></label>'+badge()+
      (edge>=0||pinned||extra.length?'<button data-eq-clear class="plain">重置条件</button>':'')+
      '<span class="space"></span><small>'+(doc.sample?'抽样范围 · ':'')+(edge>=0?'按此行动筛选 · ':'')+'直接摊牌 · 平局均分</small></div>';
  }
  function failure(msg){
    root.innerHTML=header()+'<div class="eq-pending panel"><p role="alert">'+esc(msg)+'</p>'+
      '<button data-eq-retry>再试一次</button><button data-eq-exit>返回策略</button></div>';
  }
  async function load(){
    cancel();
    $('browser').classList.toggle('eq-conditional',edge>=0||!!pinned||!!extra.length);
    const ticket=serial;
    const user=window.riverAccount?.username;
    const key=JSON.stringify([user,edge,extra,pinned]);
    root.setAttribute('aria-busy','true');
    root.innerHTML=header()+'<div class="eq-pending panel" role="status">正在枚举所有可能的对阵和后续公共牌… <button data-eq-exit>取消</button></div>';
    const task=new AbortController();
    stop=task;
    const alarm=setTimeout(()=>task.abort(),30000);
    try{
      const q=weightedInput(doc,node,trace,edge,extra,pinned);
      let result=cache.get(key);
      if(!result){
        const response=await fetch('/api/study/range-equity',{...send('POST',q),cache:'no-store',signal:task.signal});
        if(response.status===422&&(await response.clone().text()).includes('f64 precision')){
          throw Error('范围中的权重差距过大，当前精度无法表示全部概率。');
        }
        if(!response.ok)throw Error(response.status===429?'分析队列繁忙，请稍后重试。':
          response.status===422?'该条件下没有可计算的合法对阵，请重置条件或检查原始范围。':
          response.status===403?'当前账号没有研究权限。':'未能读取范围，请检查服务与登录状态。');
        result=await response.json();
      }
      if(ticket!==serial||user!==window.riverAccount?.username)return;
      check(!task.signal.aborted,'计算超时，请稍后再试。');
      verify(result,q);
      if(cache.size>=6&&!cache.has(key))cache.delete(cache.keys().next().value);
      cache.set(key,result);
      data=result;
      render();
    }catch(err){
      if(ticket===serial)failure(task.signal.aborted?'计算超时，请稍后再试。':err.message);
    }finally{
      clearTimeout(alarm);
      if(ticket===serial){stop=null;root.removeAttribute('aria-busy');}
    }
  }
  function cellData(side){
    const all=data[side].combos.filter(c=>c.reach>0);
    const rows=all.filter(matches);
    const lookup=new Map(rows.map(c=>[c.combo,c]));
    const map=new Map();
    for(const [name,combos] of classMap){
      const list=combos.map(combo=>lookup.get(combo)).filter(Boolean);
      if(!list.length)continue;
      map.set(name,{name,list,reach:total(list,r=>r.reach),eq:ratio(list,r=>r.equity)});
    }
    return {map,count:rows.length,reach:total(rows,r=>r.reach)};
  }
  function human(combo){
    return comboParts(combo).map(cardName).join(' ');
  }
  function highlight(eq){
    // Keep the text light even where one player has almost all the equity.
    const low=[103,57,63],mid=[53,67,82],high=[11,114,86];
    const a=eq<.5?low:mid,b=eq<.5?mid:high,x=eq<.5?2*eq:2*eq-1;
    return 'rgb('+a.map((v,i)=>Math.round(v+(b[i]-v)*x)).join(',')+')';
  }
  const sideTabs=()=>'<div class="eq-side-tabs tabs" aria-label="选择一方">'+sides.map(s=>
    '<button data-eq-side="'+s+'" aria-pressed="'+(active===s)+'">'+titles[s]+'</button>').join('')+'</div>';
  function matrices(){
    const state=Object.fromEntries(sides.map(s=>[s,cellData(s)]));
    if(!sides.some(s=>state[s].map.has(group))){
      const target=rangeView.selection();
      group=target.pinned;
      if(!sides.some(s=>state[s].map.has(group))){
        const rows=[...state[active].map.values(),...state[otherSide()].map.values()];
        group=rows.sort((a,b)=>b.reach-a.reach)[0]?.name||'';
      }
    }
    const matrix=side=>{
      const {map,count,reach}=state[side];
      const keys=[...classMap.keys()];
      const selected=map.has(group)?group:map.keys().next().value;
      const cells=keys.map(name=>{
        const g=map.get(name);
        if(!g)return '<span class="eq-blank">'+name+'</span>';
        const hint=name+' · 权益 '+format(g.eq)+' · 占比 '+format(g.reach)+' · '+g.list.length+' 组合';
        return '<button data-eq-class="'+name+'" tabindex="'+(name===selected?0:-1)+'" aria-pressed="'+(name===group)+
          '" title="'+hint+'" aria-label="'+hint+'" style="background:'+highlight(g.eq)+'">'+
          name+'<span>'+Math.round(100*g.eq)+'</span></button>';
      }).join('');
      return '<section class="panel eq-half" data-eq-panel="'+side+'" data-active="'+(active===side)+'">'+
        '<div class="row"><h3 class="eq-'+side+'">'+titles[side]+'</h3>'+
        '<small>'+count+' 组合'+(filter?' · 占原范围 '+format(reach):'')+'</small></div>'+
        '<div class="eq-cells" role="group" aria-label="'+titles[side]+'的摊牌权益">'+cells+'</div>'+
        '<div class="eq-holdings"></div></section>';
    };
    const tag=filter?(filter.type==='made'?rangeView.categoryNames[filter.key]:filters[filter.key]):'';
    return '<div class="eq-grid-controls">'+sideTabs()+
      (tag?'<button data-eq-unfilter>'+tag+' ×</button>':'')+
      '<div class="eq-legend"><small>权益 %</small>0 <i></i> 100</div></div>'+
      '<div class="eq-pair">'+sides.map(matrix).join('')+'</div>'+
      (tag?'<small>筛选只改变显示的组合，对手仍用上方完整范围。占比相对于筛选前的全部可达手牌。</small>':'');
  }

  function holdings(){
    for(const side of sides){
      const panel=root.querySelector('[data-eq-panel="'+side+'"]');
      const g=cellData(side).map.get(group);
      const target=panel.querySelector('.eq-holdings');
      if(!g){
        target.innerHTML='<small>'+(group?group+' 在此范围或筛选下不可达。':'没有符合条件的牌。')+'</small>';
        continue;
      }
      const lines=g.list.sort((a,b)=>b.equity-a.equity||a.combo.localeCompare(b.combo)).map(row=>{
        const same=pinned?.side===side&&pinned.combo===row.combo;
        return '<tr data-eq-combo="'+row.combo+'"><th scope="row">'+comboHtml(row.combo)+'</th>'+
          '<td>'+format(row.reach)+'</td><td>'+format(row.win)+'</td><td>'+format(row.tie)+'</td>'+
          '<td><b>'+format(row.equity)+'</b></td><td>'+
          (same?'<button class="plain" data-eq-unpin>取消</button>':
            '<button class="plain" data-eq-pin="'+row.combo+'" title="仅保留这手牌并重新计算对手范围">单手</button>')+
          '</td></tr>';
      });
      const selected=panel.querySelector('[aria-pressed="true"][data-eq-class]');
      for(const btn of panel.querySelectorAll('[data-eq-class][tabindex="0"]'))btn.tabIndex=-1;
      if(selected)selected.tabIndex=0;
      const canStudy=side===node.actor&&!extra.length;
      target.innerHTML='<div class="row"><strong>'+group+' · '+format(g.eq)+'</strong><small>范围占比 '+format(g.reach)+
        '</small></div><table><thead><tr><th>组合</th><th>占比</th><th>胜</th><th>平</th><th>权益</th><th></th></tr></thead><tbody>'+
        lines.join('')+'</tbody></table>'+
        (canStudy?'<div class="eq-strategy"><label>看原策略 <select aria-label="查看原策略的手牌">'+g.list.map(r=>
          '<option value="'+r.combo+'">'+human(r.combo)+'</option>').join('')+
          '</select></label><button data-eq-policy>行动 EV →</button></div>':'');
    }
  }
  function otherSide(){return active==='oop'?'ip':'oop';}
  function pinClass(name){
    group=name;
    for(const c of root.querySelectorAll('[data-eq-class]')){
      c.setAttribute('aria-pressed',c.dataset.eqClass===name);
    }
    holdings();
  }
  root.addEventListener('keydown',e=>{
    if(!e.target.matches('[data-eq-class]'))return;
    const step={ArrowLeft:-1,ArrowRight:1,ArrowUp:-13,ArrowDown:13}[e.key];
    if(!step)return;
    e.preventDefault();
    const cells=[...e.target.parentElement.children];
    for(let i=cells.indexOf(e.target)+step;i>=0&&i<cells.length;i+=step){
      const name=cells[i].dataset.eqClass;
      if(name){pinClass(name);cells[i].focus({preventScroll:true});break;}
    }
  });
  let percentile=50;
  function sorted(side){
    return data[side].combos.filter(c=>c.reach>0).sort((a,b)=>a.equity-b.equity||a.combo.localeCompare(b.combo));
  }
  function curve(rows){
    let x=0,path='';
    for(const r of rows){
      const y=(100*(1-r.equity)).toFixed(5);
      path+=path?'V'+y:'M0 '+y;
      x+=r.reach;
      path+='H'+(100*x).toFixed(6);
    }
    return path;
  }
  function bands(type,caption,labels){
    const values={};
    for(const side of sides){
      const bins=labels.map(()=>0);
      for(const r of data[side].combos)if(r.reach>0)bins[type==='made'?r.made:bucket(r.equity)]+=r.reach;
      values[side]=bins;
    }
    const scale=Math.max(...values.oop,...values.ip);
    const bars=labels.map((name,i)=>{
      const a=values.oop[i],b=values.ip[i];
      if(!a&&!b)return '';
      const bar=(side,value)=>'<span class="eq-'+side+'" style="--extent:'+100*value/scale+'%"><b>'+format(value)+'</b><i></i></span>';
      return '<button data-eq-bin="'+i+'" data-eq-kind="'+type+'" title="查看双方属于此类的手牌">'+
        bar('oop',a)+'<strong>'+name+'</strong>'+bar('ip',b)+'</button>';
    });
    return '<div class="eq-bands"><div class="row"><small class="eq-oop">OOP</small><h3>'+caption+
      '</h3><small class="eq-ip">IP</small></div>'+bars.reverse().join('')+'</div>';
  }
  function distribution(){
    const line=side=>'<path class="eq-'+side+'" stroke="currentColor" stroke-width="2.5" vector-effect="non-scaling-stroke" fill="none" d="'+curve(sorted(side))+'"/>';
    return '<div class="eq-chart-grid"><section class="panel eq-chart"><h3>从弱到强的权益分布</h3>'+
      '<p>横轴按每手牌在本方范围中的占比累加，纵轴为摊牌权益。</p>'+
      '<div class="eq-graph"><span>100%</span><span>50%</span><span>0%</span>'+
      '<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">'+line('ip')+line('oop')+'</svg>'+
      '<div id="eq-guide"><i class="eq-oop"></i><i class="eq-ip"></i></div>'+
      '<input id="eq-percentile" type="range" min="0" max="100" step="0.1" value="'+percentile+'" aria-label="双方范围从弱到强的分位点"></div>'+
      '<div class="eq-axis"><small>弱</small><output id="eq-position" for="eq-percentile"></output><small>强</small></div>'+
      '<div id="eq-readout"></div><small>同一分位的牌分别对阵对方的整个范围。点击手牌可回到矩阵。</small></section>'+
      '<section class="panel eq-breakdown">'+bands('band','权益区间',filters)+bands('made','当前成牌',rangeView.categoryNames)+
      '<small>点一行筛选矩阵。各组按范围占比计，区间包含左端点，最后一组包含 100%。</small></section></div>';
  }
  function wireGraph(){
    const ordered={oop:sorted('oop'),ip:sorted('ip')},guide=$('eq-guide'),slider=$('eq-percentile');
    function move(){
      percentile=+slider.value;
      guide.style.left=percentile+'%';
      $('eq-position').textContent='第 '+percentile+' 百分位';
      const label=[];
      $('eq-readout').innerHTML=sides.map(side=>{
        const rows=ordered[side];
        let end=0;
        const hand=rows.find(r=>(end+=r.reach)*100>percentile)||rows.at(-1);
        guide.querySelector('.eq-'+side).style.bottom=pack(hand.equity)+'%';
        label.push(titles[side]+' '+human(hand.combo)+' 权益 '+format(hand.equity));
        return '<button data-eq-show="'+hand.combo+'" data-eq-player="'+side+'"><span class="eq-'+side+'">'+side.toUpperCase()+
          '</span>'+comboHtml(hand.combo)+'<b>'+format(hand.equity)+'</b></button>';
      }).join('');
      slider.setAttribute('aria-valuetext',label.join('，'));
    }
    slider.oninput=move;
    slider.onpointermove=e=>{
      if(e.pointerType!=='mouse'||e.buttons)return;
      const bounds=slider.getBoundingClientRect();
      slider.value=100*(e.clientX-bounds.left)/bounds.width;
      move();
    };
    move();
  }

  function streets(){
    const remaining=data.next;
    const street=data.board.length===3?'转牌':'河牌';
    const impact=r=>r[active]-data[active].equity;
    const span=Math.max(0.01,...remaining.map(r=>Math.abs(impact(r))));
    const byCard=new Map(remaining.map(r=>[r.card,r]));
    const all=[];
    for(const rank of ranks)for(const s of suits){
      const c=rank+s,r=byCard.get(c);
      if(!r){all.push('<span class="eq-dead">'+cardName(c)+'</span>');continue;}
      const swing=delta(impact(r));
      const text=cardName(c)+' · '+titles[active]+' 权益 '+format(r[active])+'，变化 '+swing+' 个百分点，发牌概率 '+format(r.probability);
      all.push('<button data-eq-deal="'+c+'" aria-label="'+text+'" title="'+text+'" style="background:'+
        highlight(.5+.5*impact(r)/span)+'">'+suit(c)+'<small>'+swing+'</small></button>');
    }
    return '<div class="panel eq-future"><div class="row wrap"><h3>不同'+street+'对'+titles[active]+'的影响</h3>'+sideTabs()+'</div>'+
      '<p>绿色表示权益上升，红色表示下降。数字是变化的百分点，颜色越深，变化越大。点选牌面可试发。</p>'+
      '<div id="eq-deals">'+all.join('')+'</div><div id="eq-impact" aria-live="polite"></div>'+
      '<small>按当前双方范围估算发牌概率，已剔除不能发出的牌。每张牌出现的机会可能不同。</small></div>';
  }
  function inspectDeal(c){
    const r=data.next.find(x=>x.card===c);
    if(!r)return;
    $('eq-impact').innerHTML='<strong>'+suit(c)+'</strong> <span>发牌概率 '+format(r.probability)+'</span>'+
      sides.map(s=>'<span class="eq-'+s+'">'+s.toUpperCase()+' '+format(data[s].equity)+' → '+format(r[s])+'</span>').join('');
    for(const el of root.querySelectorAll('[data-eq-deal]'))el.classList.toggle('preview',el.dataset.eqDeal===c);
  }

  function draw(){
    if(mode==='next'&&!data.next.length)mode='grid';
    const nav=modes.filter(([id])=>id!=='next'||data.next.length).map(([id,text])=>
      '<button data-eq-tab="'+id+'" aria-pressed="'+(mode===id)+'">'+text+'</button>').join('');
    $('eq-body').innerHTML='<div class="eq-nav"><div class="tabs" role="group" aria-label="权益视图">'+nav+
      '</div>'+(mode==='grid'?'<small>点格子比较具体花色</small>':'')+'</div>'+
      (mode==='grid'?matrices():mode==='dist'?distribution():streets());
    if(mode==='grid')holdings();
    if(mode==='dist')wireGraph();
    if(mode==='next'){
      const first=data.next.reduce((a,b)=>a[active]>=b[active]?a:b);
      inspectDeal(first.card);
      for(const e of ['focusin','pointerover'])$('eq-deals').addEventListener(e,event=>{
        const target=event.target.closest('[data-eq-deal]');
        if(target)inspectDeal(target.dataset.eqDeal);
      });
    }
  }

  function interact(btn){
    const d=btn.dataset;
    if(d.eqTab){mode=d.eqTab;filter=null;}
    else if(d.eqSide)active=d.eqSide;
    else if(d.eqBin!==undefined){
      filter={type:d.eqKind,key:+d.eqBin};group='';mode='grid';
      const has=s=>data[s].combos.some(r=>r.reach&&matches(r));
      if(!has(active))active=otherSide();
    }else if(d.eqUnfilter!==undefined)filter=null;
    else if(d.eqClass){
      active=btn.closest('[data-eq-panel]').dataset.eqPanel;
      pinClass(d.eqClass);
      const details=btn.closest('section').querySelector('.eq-holdings');
      if(details.getBoundingClientRect().top>innerHeight-120)details.scrollIntoView({block:'nearest'});
      return;
    }else if(d.eqShow){
      active=d.eqPlayer;
      group=[...classMap].find(([,rows])=>rows.includes(d.eqShow))[0];mode='grid';filter=null;
    }else if(d.eqPin){
      active=btn.closest('[data-eq-panel]').dataset.eqPanel;
      pinned={side:active,combo:d.eqPin};
      return apply();
    }else if(d.eqPolicy!==undefined){
      const combo=btn.parentElement.querySelector('select').value;
      close();
      $('range-clear').click();
      if(!rangeView.select(combo))return issue(Error('原策略中找不到这手牌。'));
      $('range-hand').scrollIntoView({block:'nearest'});return;
    }else if(d.eqDeal){
      extra.push(d.eqDeal);
      mode='grid';return apply();
    }else return;
    draw();
    if(d.eqShow||d.eqBin!==undefined||d.eqUnfilter!==undefined)
      $('eq-body').scrollIntoView({block:'start'});
  }

  function summary(){
    const player=side=>{
      const r=data[side];
      const live=r.combos.filter(c=>c.reach>0);
      return '<div class="eq-seat eq-'+side+'"><span>'+titles[side]+'</span><b data-eq-score="'+side+'">'+
        format(r.equity)+'</b><small>'+live.length+' 组合 · 胜 '+format(r.win)+' · 平 '+format(r.tie)+'</small></div>';
    };
    return '<div class="eq-hero panel">'+player('oop')+'<div class="eq-rail"><i style="width:'+pack(data.oop.equity)+'%"></i></div>'+
      player('ip')+'</div>';
  }
  function render(){
    const runout=extra.length?'<div class="eq-runout"><div class="board">'+data.board.map(card).join('')+
      '</div><span>假设'+(data.board.length===5?'河牌':'转牌')+' · 仅重算摊牌权益</span></div>':'';
    root.innerHTML=header()+runout+summary()+'<div id="eq-body"></div>'+
      '<details class="eq-about"><summary>如何理解这里的权益？</summary><p>固定当前范围，不再下注并发完所有公共牌，赢得的平均底池份额称为摊牌权益。它不计弃牌、未来下注和抽水，不能单独用来决定行动。</p>'+
      '<p>双方各自的初始权重乘上沿途的行动频率，再联合排除冲突底牌。筛选行动后，对手范围也会受阻断影响。假设发牌只改变权益，不代表原求解树中存在这条路线。</p>'+
      '<p>'+data.pairs.toLocaleString('zh-CN')+' 种合法底牌对阵，每种枚举 '+data.runouts+' 种剩余牌面。'+
      (doc.sample?'求解时对范围做了抽样，这里只计算抽中的组合。':'')+'</p></details>';
    draw();
  }
  function apply(){
    if(root.getBoundingClientRect().top<0)root.scrollIntoView({block:'start'});
    filter=null;group=pinned?[...classMap].find(([,c])=>c.includes(pinned.combo))[0]:'';load();
  }
  root.onchange=e=>{
    if(e.target.id==='eq-line'){
      edge=Number(e.target.value);pinned=null;extra=[];apply();
    }
  };
  root.onclick=e=>{
    const btn=e.target.closest('button');
    if(!btn)return;
    if(btn.hasAttribute('data-eq-exit'))return close();
    if(btn.hasAttribute('data-eq-retry'))return load();
    if(btn.hasAttribute('data-eq-clear')){edge=-1;pinned=null;extra=[];return apply();}
    if(btn.hasAttribute('data-eq-undo')){extra.pop();return apply();}
    if(btn.hasAttribute('data-eq-unpin')){pinned=null;return apply();}
    if(data)interact(btn);
  };
  document.getElementById('view-policy').onclick=close;
  document.getElementById('view-equity').onclick=()=>{
    if(!node||!root.hidden)return;
    show(true);load();
  };
  window.addEventListener('pagehide',()=>{cache.clear();close();});
  return {attach,close};
})();
