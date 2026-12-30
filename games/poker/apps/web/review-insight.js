'use strict';

// A decision has one range per seat, before the user's wager. The response
// distributions depend on the wager and must never be used as range weights.
(()=>{
  const ranks='AKQJT98765432',suits='shdc',icons='♠♥♦♣';
  const reply={fold:'弃牌',check:'过牌',call:'跟注',raise:'下注或加注',unreached:'未行动'};
  const box=el('review-insight');
  const asCard=c=>'<span class="ri-code ri-'+c[1]+'">'+(c[0]==='T'?'10':c[0])+icons[suits.indexOf(c[1])]+'</span>';
  const holding=xs=>xs.map(asCard).join('');
  const allCards=[...ranks].flatMap(r=>[...suits].map(s=>r+s));
  const key=(a,b)=>a<b?a+b:b+a;
  const money=x=>Number(x.toFixed(3)).toLocaleString('zh-CN',{maximumFractionDigits:3});
  const pct=x=>x>0&&x<.0001?'&lt;0.01%':x<1&&x>.9999?'&gt;99.99%':Number((100*x).toFixed(2))+'%';
  const cells=[...ranks].flatMap((r,i)=>[...ranks].map((s,j)=>{
    const pair=i===j,suited=i<j;
    const label=pair?r+s:suited?r+s+'s':s+r+'o';
    const cards=[];
    for(const a of suits)for(const b of suits){
      if(pair?a>=b:suited?a!==b:a===b)continue;
      cards.push([label[0]+a,label[1]+b]);
    }
    return {label,cards};
  }));
  function seatLabel(h,i){
    const delta=(i-h.button+h.seats.length)%h.seats.length;
    const role=delta===0?'BTN':delta===(h.seats.length===2?1:2)?'BB':delta===1?'SB':'座位 '+(i+1);
    const s=h.seats[i];
    return role+' · '+s.name+(s.state==='all_in'?' · 已全压':'');
  }
  function grouped(range,h){
    const known=new Set([...h.board,...h.seats[h.actor].cards]);
    const rest=52-known.size,den=rest*(rest-1)/2;
    if(range.combos.length!==den)throw Error();
    const map=new Map();
    let sum=0;
    for(const [combo,p] of range.combos){
      const a=combo.slice(0,2),b=combo.slice(2);
      if(!allCards.includes(a)||!allCards.includes(b)||known.has(a)||known.has(b)||a===b||
         !Number.isFinite(p)||p<0||p>1||map.has(key(a,b)))throw Error();
      map.set(key(a,b),p);
      sum+=p;
    }
    if(Math.abs(sum-1)>1e-7)throw Error();
    return cells.map(({label,cards})=>{
      const rows=cards.map(pair=>({pair,p:map.get(key(...pair))}));
      const n=rows.filter(row=>row.p!==undefined).length;
      const mass=rows.reduce((acc,row)=>acc+(row.p||0),0);
      return {label,rows,n,mass,relative:n?mass*den/n:0};
    });
  }
  const branches={raise:'有人下注或加注',call:'有人跟注，无人加注',fold:'有人弃牌，没人跟注或加注',check:'只有过牌',none:'无人再行动'};
  const keys=Object.keys(reply);
  function open({h,result,mine,prior,name,initial=mine}){
    const {ranges,range_method,responses}=result.explanation;
    const moves=result.actions,n=result.samples;
    const names=moves.map((a,i)=>name(a)+(i===mine?' · 你选的':'')+(i===prior?' · 原行动':''));
    const cardLine=h.board.length?holding(h.board):'翻前';
    const action=moves[mine];
    let selected=initial,focus=null,mode='range',contrast=false,other=prior,byCount=false;
    const first=ranges.find(r=>h.seats[r.seat].state==='active'&&h.seats[r.seat].bet>0)||
      ranges.find(r=>h.seats[r.seat].state==='active')||ranges[0];
    let seat=first.seat;
    box.innerHTML=`<div class="ri-header"><div class="ri-bar">
       <h2 id="ri-title">${h.street==='preflop'?'基础模拟 · ':''}范围与回应</h2><div class="ri-hand"><span>我 ${holding(h.seats[h.actor].cards)}</span>
       <span>${cardLine}</span><span>决策前底池 <b>${fmt(h.pot)}</b></span></div>
       <button type="button" class="circle" aria-label="返回练习" autofocus data-ri-close>×</button>
      </div>
        <div class="ri-choices">
          <div class="ri-top"><label for="ri-seat">对手</label>
            <select id="ri-seat" aria-label="查看对手范围">${ranges.map(r=>'<option value="'+r.seat+'">'+esc(seatLabel(h,r.seat))+'</option>').join('')}</select></div>
          <div class="ri-top"><label for="ri-action">我的行动</label>
            <select id="ri-action" aria-label="比较我的行动">${names.map((label,i)=>'<option value="'+i+'">'+esc(label)+'</option>').join('')}</select></div>
        </div>
      </div>
      <div class="ri-layout">
        <section>
          <div class="ri-match" id="ri-match" hidden>
            <button type="button" id="ri-toggle" aria-pressed="false">对比两种行动</button>
            <label id="ri-alternative" hidden>换成<select id="ri-other"></select></label>
          </div>
          <div id="ri-shift" hidden aria-live="polite"></div>
          <div id="ri-tabs" role="group" aria-label="范围图显示方式"></div>
          <div id="ri-map" aria-label="169 类起手牌"></div>
          <div id="ri-key" class="ri-key"></div>
          <div id="ri-conditional" aria-live="polite" hidden></div>
          <div id="ri-focus" aria-live="polite"></div>
        </section>
        <section>
          <div id="ri-ev" aria-live="polite"></div>
          <div id="ri-responses"></div>
          <div id="ri-class" aria-live="polite"></div>
          <div id="ri-split"></div>
          <details><summary>模型和分组规则</summary>
            <p>排除你的底牌和公共牌后，根据公开行动估算各家底牌的分布。即使有玩家已弃牌，同一张牌也只能分配给一人。${range_method==='exact'?'模型直接计算各手牌的概率。':'每次固定其他玩家的模拟底牌，把该玩家所有可能底牌的概率归一化，再对各次结果取平均。'}颜色比较模型与均匀发牌下每个可用组合的平均概率。灰色表示所有组合被阻断。</p>
            <p>范围权重按全部可用底牌计算。回应图只统计模拟实际抽到的牌和这位对手本街第一次行动。颜色越亮，代表这一类牌在该回应中出现越多。样本为零时不能断定这种打法不可能。</p>
            <p>最终收益按整条本街路线分组。若出现多种回应，依次优先归入下注或加注、跟注、弃牌、过牌。只统计对手的行动。无人再行动可能是本街结束、对手已全压或手牌结束。对手弃牌后仍可能需要与全压者摊牌。各组平均收益按最终结算计算，已包含后续街和边池。分组样本越少，估值波动越大。</p>
          </details>
        </section>
      </div>
      <div class="ri-bottom">按本手信息估算 · ${fmt(n)} 组配对模拟 · 不读取对手底牌 · 回应比例来自模拟，不代表均衡策略</div>`;
    const player=el('ri-seat'),choice=el('ri-action'),map=el('ri-map');
    player.value=String(seat);choice.value=String(initial);
    const counterpart=el('ri-other'),toggle=el('ri-toggle');
    const countsAt=i=>responses[i].by_class.find(r=>r.seat===seat)?.counts;
    const sum=xs=>xs.reduce((a,b)=>a+b,0);
    const signed=x=>(x>0?'+':'')+money(x);
    const act=i=>esc(name(moves[i]));
    function pair(counts,totals){
      const candidates=moves.map((_,i)=>i).filter(i=>i!==selected&&countsAt(i));
      const available=!!counts&&candidates.length>0;
      if(!available)contrast=false;
      el('ri-match').hidden=!available;
      el('ri-alternative').hidden=!contrast;
      el('ri-shift').hidden=!contrast;
      toggle.textContent=contrast?'结束对比':'对比两种行动';
      toggle.setAttribute('aria-pressed',String(contrast));
      if(!contrast)return null;
      if(!candidates.includes(other))other=[prior,mine,...candidates].find(i=>candidates.includes(i));
      counterpart.innerHTML=candidates.map(i=>'<option value="'+i+'">'+act(i)+'</option>').join('');
      counterpart.value=String(other);
      const rows=countsAt(other),b=responses[other].seats.find(r=>r.seat===seat);
      // Each trial replays every candidate against the very same hole cards.
      // Keep unreached trials in the denominator for both alternatives.
      if(rows.length!==169||counts.length!==169||rows.some((r,i)=>sum(r)!==sum(counts[i])))throw Error();
      const ev=moves[other].ev-moves[selected].ev;
      const se=moves[other].difference_se[selected];
      el('ri-shift').innerHTML='<div><b>'+act(selected)+' → '+act(other)+'</b><span>我的 EV '+signed(ev)+' 筹码</span></div>'+
        '<small>'+money(moves[selected].ev)+' → '+money(moves[other].ev)+' · 差值标准误 '+money(se)+
          (Math.abs(ev)<=3*se?' · 差距不明显':'')+'</small>'+
        '<div class="ri-respond">'+keys.filter(k=>totals[k]+b[k]).map(k=>'<div data-shift="'+k+'"><span>'+reply[k]+'</span>'+
          '<span>'+pct(totals[k]/n)+' → '+pct(b[k]/n)+'</span><b>'+signed((b[k]-totals[k])*100/n)+'</b></div>').join('')+
        '</div><small>所选对手本街首次回应，按全部 '+fmt(n)+' 组模拟计算。末列为百分点变化。</small>';
      return {rows,totals:b};
    }
    toggle.onclick=()=>{contrast=!contrast;mode=contrast?'call':'range';draw();};
    counterpart.onchange=()=>{other=Number(counterpart.value);draw();};
    function draw(){
      const groups=grouped(ranges.find(r=>r.seat===seat),h);
      const counts=responses[selected].by_class.find(row=>row.seat===seat)?.counts;
      const totals=responses[selected].seats.find(row=>row.seat===seat);
      const diff=pair(counts,totals);
      const options=counts?keys.filter(k=>k!=='unreached'&&(totals[k]||diff?.totals[k])):[];
      if(!options.includes(mode))mode=diff?options[0]:'range';
      const tabs=el('ri-tabs');
      tabs.innerHTML=(diff?options:['range',...options]).map(k=>'<button data-filter="'+k+'" aria-pressed="'+(k===mode)+'">'+
        (k==='range'?'行动前范围':reply[k])+'</button>').join('');
      tabs.hidden=!options.length;
      tabs.onclick=e=>{
        const key=e.target.closest('button')?.dataset.filter;
        if(key&&key!==mode){mode=key;draw();tabs.querySelector('[aria-pressed=true]').focus({preventScroll:true});}
      };
      const col=keys.indexOf(mode),peak=col<0?0:Math.max(...counts.map(c=>c[col]));
      el('ri-key').innerHTML=col<0?
        '<span>较少</span><i></i><span>均匀</span><i></i><span>较多</span><small>按每个可用组合比较</small>':
        '<span>共 '+fmt(totals[mode])+' 次'+reply[mode]+'</span><small>颜色越亮，该类手牌出现次数越多</small>';
      const deltas=diff?counts.map((r,i)=>diff.rows[i][col]-r[col]):[];
      const scale=diff?Math.max(1,...deltas.map(Math.abs)):1;
      if(diff)el('ri-key').innerHTML='<span class="ri-up">＋ '+reply[mode]+'更多</span><span class="ri-down">− 更少</span><small>颜色深浅按次数差，点格子看样本</small>';
      if(focus===null){
        focus=groups.reduce((i,g,j)=>g.mass>groups[i].mass?j:i,0);
      }
      map.innerHTML=groups.map((g,i)=>{
        const t=Math.log2(Math.max(1/8,g.relative));
        const level=Math.min(1,Math.abs(t)/2.4);
        const fill={raise:'#c85d3f',call:'#16886d',check:'#23776f',fold:'#3378ad'}[mode];
        const color=!g.n?'#142228':col>=0?'color-mix(in srgb, '+fill+' '+Math.sqrt(counts[i][col]/peak)*100+'%, #17272f)':t>=0?'color-mix(in srgb, #078465 '+level*100+'%, #28454a)':
          'color-mix(in srgb, #162734 '+level*100+'%, #28454a)';
        const desc=!g.n?'全部阻断':diff?reply[mode]+' '+counts[i][col]+' → '+diff.rows[i][col]+' 次':col<0?pct(g.mass):reply[mode]+' '+counts[i][col]+' 次';
        if(diff&&g.n){
          const v=deltas[i],base=v>0?'#0b745e':'#a14938';
          const bg=sum(counts[i])?'color-mix(in srgb, '+base+' '+Math.sqrt(Math.abs(v)/scale)*100+'%, #263640)':'#15232b';
          return '<button class="ri-cell" data-hand-class="'+g.label+'" data-shift-count="'+v+'" style="background:'+bg+'" data-at="'+i+
            '" title="'+g.label+' · '+desc+'" aria-pressed="'+(i===focus)+'" tabindex="'+(i===focus?0:-1)+
            '" aria-label="'+g.label+' '+desc+'">'+g.label+(v?'<sup aria-hidden="true">'+(v>0?'+':'−')+'</sup>':'')+'</button>';
        }
        return '<button class="ri-cell" data-hand-class="'+g.label+'" style="background:'+color+'" data-at="'+i+
          '" title="'+g.label+' · '+desc+'" aria-pressed="'+(i===focus)+'" tabindex="'+(i===focus?0:-1)+
          '" aria-label="'+g.label+' '+desc+'"'+(g.n?'':' disabled')+'>'+g.label+'</button>';
      }).join('');
      function drill(i){
        map.children[focus]?.setAttribute('aria-pressed','false');
        map.children[focus].tabIndex=-1;
        focus=i;
        map.children[i].setAttribute('aria-pressed','true');
        map.children[i].tabIndex=0;
        const {label,mass,n,rows,relative}=groups[i];
        const bucket=el('ri-class');
        bucket.hidden=!counts;
        if(counts){
          const total=counts[i].reduce((a,b)=>a+b,0);
          bucket.innerHTML='<strong>'+label+' · 模拟抽到 '+fmt(total)+' 次</strong>'+
            (total?'<div class="ri-list">'+counts[i].map((v,j)=>v?'<span data-n="'+keys[j]+'"><i class="ri-'+keys[j]+'"></i>'+reply[keys[j]]+' <b>'+fmt(v)+'</b></span>':'').join('')+'</div>':'')+
            (total<30?'<small>这一类样本很少，无法据此判断常用打法。</small>':'');
        }
        const conditional=el('ri-conditional');
        conditional.hidden=col<0;
        conditional.replaceChildren();
        if(diff){
          const total=sum(counts[i]);
          conditional.innerHTML='<strong>'+label+' · '+reply[mode]+'</strong>'+
            [selected,other].map((a,k)=>{
              const v=(k?diff.rows:counts)[i][col];
              return '<div data-side="'+k+'"><span>'+act(a)+'</span><b>'+(total?pct(v/total):'—')+'</b><small>'+v+' / '+total+'</small></div>';
            }).join('')+'<small>'+(total<30?'样本很少，不能判断常用打法。':'')+'包括本街未轮到的样本。</small>';
        }else if(col>=0){
          const count=counts[i][col],decisions=counts[i].slice(0,4).reduce((a,b)=>a+b,0);
          const stat=(name,title,den)=>'<div><span>'+title+'</span><b data-stat="'+name+'">'+
            (den?pct(count/den):'—')+'</b><small>'+(den?fmt(count)+' / '+fmt(den):'未轮到')+'</small></div>';
          conditional.innerHTML=stat('within-hand','持 '+label+' 行动时'+reply[mode]+'的比例',decisions)+
            stat('within-reply','所有'+reply[mode]+'中 '+label+' 的占比',totals[mode])+
            (decisions<30?'<small>'+(decisions?'该手牌的行动样本很少。':'未抽到该手牌或本街未轮到行动。')+'</small>':'');
        }
        el('ri-focus').innerHTML=`<div class="ri-top"><strong>${label} · 行动前占比 <b id="ri-mass">${pct(mass)}</b></strong><span>${n}/${rows.length} 个可用组合</span></div>`+(col>=0&&!diff?
          '<small>切回「行动前范围」查看花色组合及阻断。</small>':`
          <div class="ri-combos">${rows.map(({pair,p})=>'<span data-combo="'+pair.join('')+'"'+(p===undefined?' class="ri-blocked"':'')+'>'+holding(pair)+'<small>'+(p===undefined?'阻断':pct(p))+'</small></span>').join('')}</div>
          <small>相当于均匀发牌时的 ${money(relative)} 倍 · 各组合百分比均以该席总范围为准</small>`);
      }
      map.onclick=e=>{
        const button=e.target.closest('[data-at]');
        if(button&&!button.disabled)drill(Number(button.dataset.at));
      };
      map.onkeydown=e=>{
        const step={ArrowRight:1,ArrowLeft:-1,ArrowUp:-13,ArrowDown:13}[e.key];
        if(!step)return;
        e.preventDefault();
        let i=focus+step;
        while(groups[i]&&!groups[i].n)i+=step;
        if(groups[i]){drill(i);map.children[i].focus();}
      };
      drill(focus);
    }
    function compare(){
      const a=moves[selected],row=responses[selected];
      const change=a.ev-action.ev;
      const summary=selected===mine?'你选择的行动':
        '对比你的选择 '+(change>0?'+':'')+money(change)+' · 差值标准误 '+money(a.difference_se[mine]);
      el('ri-ev').innerHTML='<div>模拟 EV <strong>'+money(a.ev)+'</strong></div><small>'+summary+'</small>';
      const s=h.seats[seat],info=row.seats.find(r=>r.seat===seat);
      const split=Object.keys(reply).filter(k=>info[k]>0);
      const title=esc(seatLabel(h,seat))+' · 本街首次回应';
      el('ri-responses').innerHTML='<h3>'+title+'</h3>'+(info.unreached===n?
        '<p>'+(s.state==='all_in'?'已全压，仍有资格参与相应底池的摊牌。':'模拟中，你选择该行动后，本街没有再轮到这位玩家。')+'</p>':
        '<div class="ri-strip">'+split.map(k=>'<i class="ri-'+k+'" style="flex:'+info[k]+'"></i>').join('')+'</div>'+
        '<div class="ri-list">'+split.map(k=>'<span data-reaction="'+k+'"><i class="ri-'+k+'"></i>'+reply[k]+' <b>'+pct(info[k]/n)+'</b></span>').join('')+'</div>');
      const multi=h.seats.filter(s=>s.state==='active').length>2&&Array.isArray(row.responder_counts);
      const counts=multi&&byCount;
      const live=counts?row.responder_counts.map((r,k)=>({...r,response:k})).filter(r=>r.count):
        row.branches.filter(b=>b.count).sort((x,y)=>y.count-x.count);
      const control=multi?'<div class="ri-group" role="group" aria-label="最终收益分组">'+
        '<button data-group="action" aria-pressed="'+!counts+'">按回应</button>'+
        '<button data-group="count" aria-pressed="'+counts+'">按人数</button></div>':'';
      el('ri-split').innerHTML='<h3>所有对手 · 本街回应与最终收益</h3>'+control+
        '<div class="ri-row ri-label"><span>'+(counts?'跟注或加注':'路线')+'</span><span>占比</span><span>组内 EV</span><span>贡献</span></div>'+
        live.map(({response,count,mean_ev})=>`<div class="ri-row" data-${counts?'responders':'branch'}="${response}">
          <span>${counts?response+' 人':branches[response]}<small>${fmt(count)} 组</small></span>
          <span>${pct(count/n)}</span><span>${money(mean_ev)}</span><b class="${mean_ev>0?'ri-plus':mean_ev<0?'ri-minus':''}">${money(mean_ev*count/n)}</b></div>`).join('')+
        (counts?'<p>统计你行动后本街跟注、下注或加注的对手。每人只算一次，已全压的对手不计入人数。</p>':
          '<p>每组只归入一条路线。占比乘以组内 EV 得到贡献，各项相加即为这次选择的模拟 EV。</p>');
      el('ri-split').onclick=event=>{
        const toggle=event.target.closest('[data-group]');
        if(!toggle)return;
        byCount=toggle.dataset.group==='count';
        compare();
        el('ri-split').querySelector('[aria-pressed=true]').focus({preventScroll:true});
      };
    }
    function render(){
      try{draw();compare();}
      catch{box.querySelector('.ri-layout').innerHTML='<p role="alert">本次模拟数据不完整，无法查看对手范围。请返回重算。</p>';}
    }
    player.onchange=()=>{seat=Number(player.value);render();};
    choice.onchange=()=>{const old=selected;selected=Number(choice.value);if(other===selected)other=old;render();};
    box.querySelector('[data-ri-close]').onclick=()=>box.close();
    box.showModal();
    box.scrollTop=0;
    render();
  }
  box.onclose=()=>{if(!box.open)box.replaceChildren();};
  window.reviewInsight={open,close:()=>{if(box.open)box.close();}};
})();
