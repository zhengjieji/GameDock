'use strict';
// A decision fits in a few scalars per legal move. Keep the solver tree,
// future cards and sampled opponents out of the review history.
window.PokerDecisions=(()=>{
  const streets={0:'翻前',3:'翻牌',4:'转牌',5:'河牌'};
  const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const fmt=(v,d=4)=>String(+v.toFixed(d));
  const pct=x=>x>0&&x<.0001?'&lt;0.01%':x<1&&x>.9999?'&gt;99.99%':fmt(100*x,2)+'%';
  const suits={s:'♠',h:'♥',c:'♣',d:'♦'};
  const cards=list=>list.map(c=>'<span class="dv-'+c[1]+'">'+c[0]+suits[c[1]]+'</span>').join(' ');
  const ev=(line,weights)=>line.reduce((sum,r,i)=>sum+r.ev*(weights?weights[i]:r.played),0);
  const peak=line=>Math.max(...line.map(r=>r.ev));
  const policy=line=>line.reduce((v,r)=>v+r.frequency*r.ev,0);
  const loss=a=>Math.max(0,peak(a.line)-ev(a.line));
  const gap=v=>v>1e-10&&v<.0001?'&lt;0.0001':fmt(v);
  const ratio=a=>loss(a)/a.pot;
  const distance=a=>a.line.reduce((s,r)=>s+Math.abs(r.frequency-r.played),0)/2;
  const metric=a=>a.mix?distance(a):ratio(a);
  const measure=(mix,v)=>mix?fmt(100*v,1)+' 点':pct(v);
  const groups={push:'全压或弃牌',defend:'面对全压',multi:'多人模拟',heads:'双人模拟',
    locked:'锁定策略',free:'可过牌',facing:'面对下注'};
  // Group only comparable decisions. Equal-length windows prevent a large
  // early set from dominating the recent trend. Never mix frequency error,
  // simulated decisions and solved EVs in an aggregate.
  function progress(rows){
    const byKind=new Map();
    for(const a of rows){
      if(a.sample!==true||a.uncertain||!Object.hasOwn(groups,a.group))continue;
      const label=(a.board.length?streets[a.board.length]+' · ':'')+groups[a.group];
      const key=Number(!!a.mix)+label;
      if(!byKind.has(key))byKind.set(key,{label,mix:!!a.mix,items:[]});
      byKind.get(key).items.push(a);
    }
    return [...byKind.values()].map(group=>{
      const {items}=group;
      const mean=list=>list.reduce((s,a)=>s+metric(a),0)/list.length;
      const n=Math.min(10,Math.floor(items.length/2));
      const trend=n>=3?mean(items.slice(0,n))-mean(items.slice(n,2*n)):null;
      const queue=[...new Map(items.map(a=>[a.id,a])).values()]
        .sort((a,b)=>metric(b)-metric(a)).slice(0,5);
      return {...group,mean:mean(items),trend,n,queue};
    }).sort((a,b)=>Number(a.mix)-Number(b.mix)||b.mean-a.mean);
  }
  const validRow=r=>r&&typeof r.label==='string'&&Number.isFinite(r.ev)&&
    [r.frequency,r.played].every(v=>Number.isFinite(v)&&v>=0&&v<=1+1e-7);
  const valid=a=>a&&typeof a.source==='string'&&typeof a.id==='string'&&Number.isFinite(a.pot)&&a.pot>0&&
    Array.isArray(a.hand)&&a.hand.length===2&&Array.isArray(a.board)&&Object.hasOwn(streets,a.board.length)&&
    [...a.hand,...a.board].every(c=>typeof c==='string'&&/^[2-9TJQKA][cdhs]$/.test(c))&&
    Array.isArray(a.line)&&a.line.length>=2&&a.line.every(validRow)&&
    ['frequency','played'].every(k=>Math.abs(1-a.line.reduce((s,r)=>s+r[k],0))<1e-6)&&
    (a.mix||a.line.some(r=>r.played===1));
  const label=a=>a.mix?'混合':esc(a.line.find(r=>r.played===1).label);

  // The maximum EV action need not be the most frequently played action.
  // Show both quantities even while the breakdown is collapsed.
  function pair(a){
    const top=peak(a.line),best=a.line.filter(r=>r.ev===top);
    const bestName=best.map(r=>esc(r.label)).join(' / ');
    const frequency=best.map(r=>pct(r.frequency)).join(' / ');
    const played=a.mix?'':pct(a.line.find(r=>r.played===1).frequency);
    const same=!a.mix&&best.length===1&&best[0].played===1;
    const mine='<span><i>你选</i><span>'+label(a)+'</span><i>'+played+'</i><b data-your-ev'+(same?' data-peak-ev':'')+'>'+fmt(ev(a.line))+'</b></span>';
    const bestRow='<span><i>'+(a.uncertain?'估值最高':'最高 EV')+'</i><span>'+bestName+'</span><i>'+frequency+'</i><b data-peak-ev>'+fmt(top)+'</b></span>';
    return '<span class="dv-pair">'+mine+(same?'':bestRow)+'</span>';
  }
  function breakdown(a,weights){
    const top=peak(a.line);
    return '<div class="dv-table'+(a.mix?' dv-mix':'')+'"><div><span>行动</span><span>你的</span><span>策略</span><span>EV</span><span>'+
      (a.uncertain?'差值':'损失')+'</span></div>'+a.line.map((r,i)=>{
        const w=weights?weights[i]:r.played;
        return '<div data-dv-line="'+i+'" class="'+(w?'dv-played ':'')+(r.ev===top?'dv-top':'')+'"><span>'+esc(r.label)+
          '</span><span>'+(a.mix?pct(w):w?'✓':'')+'</span><span>'+pct(r.frequency)+
          '</span><b>'+fmt(r.ev)+'</b><span>'+gap(top-r.ev)+'</span></div>';
      }).join('')+'</div><div class="dv-policy">'+(a.source.startsWith('翻前模拟')?'训练策略':'策略')+
        ' EV <b data-policy-value>'+fmt(policy(a.line))+'</b></div>';
  }
  function attach(page,blocked){
    const button=document.getElementById('review-session'),dialog=document.createElement('dialog');
    dialog.id='decisions';
    dialog.setAttribute('aria-labelledby','dv-title');
    document.body.append(dialog);
    const owner=window.riverAccount.username;
    const allowed=()=>owner===window.riverAccount.username&&window.riverAccount.canStudy;
    const slot='pokerlab.review.v1.'+JSON.stringify([page,owner]);
    const limit=100;
    let history=[],sort='loss',street='',retry=null,report=false;
    const available=()=>history.filter(a=>!blocked(a.id));
    const refresh=()=>{
      const count=available().length;
      button.hidden=!count||!allowed();
      button.textContent='复盘 '+count;
    };
    function write(){
      try{
        if(history.length)sessionStorage.setItem(slot,JSON.stringify(history));
        else sessionStorage.removeItem(slot);
      }catch{
        // Do not resurrect a stale list if quota was exhausted.
        try{sessionStorage.removeItem(slot);}catch{}
      }
      refresh();
    }
    function remember(a){
      if(!allowed()||!valid(a))return;
      history.unshift(a);
      history.length=Math.min(limit,history.length);
      write();
      return (change)=>{
        if(!allowed()||!history.includes(a))return;
        Object.assign(a,change);
        write();
        if(dialog.open&&!retry){
          if(report)showReport();
          else render();
        }
      };
    }
    function clear(){
      dialog.close();history=[];write();
    }
    function heading(a){
      return '<span class="dv-cards"><b>'+esc(a.actor)+'　'+cards(a.hand)+'</b><span>'+cards(a.board)+'</span></span>';
    }
    function context(a){
      return '<div class="dv-context">'+esc(a.source)+' · 底池 '+fmt(a.pot)+(a.context?' · '+esc(a.context):'')+'</div>';
    }
    function verdict(a){
      if(a.uncertain)return '仅比较';
      if(a.mix)return '频率偏差 '+measure(true,distance(a))+' · EV 差 '+gap(loss(a));
      if(loss(a)<1e-10)return '最高 EV';
      return (a.board.length&&ratio(a)<=.005?'容差内 · 差 ':'损失 ')+gap(loss(a))+' · '+pct(ratio(a));
    }
    function updateExpand(){
      const button=dialog.querySelector('[data-dv-expand]');
      if(!button)return;
      const rows=dialog.querySelectorAll('.dv-row');
      button.hidden=rows.length<2;
      const expanded=rows.length>0&&Array.from(rows).every(r=>r.open);
      button.textContent=expanded?'收起明细':'展开明细';
      button.setAttribute('aria-expanded',String(expanded));
    }
    function render(){
      const all=available(),body=dialog.querySelector('.dv-list');
      dialog.querySelector('[data-dv-progress]').hidden=!progress(all).length;
      const rows=all.filter(a=>!street||a.board.length===Number(street));
      if(sort==='loss')rows.sort((a,b)=>Number(!!a.uncertain)-Number(!!b.uncertain)||
        (a.uncertain?0:ratio(b)-ratio(a)));
      if(sort==='first')rows.reverse();
      body.innerHTML=rows.map((a,i)=>'<details class="dv-row"'+(!i?' open':'')+'><summary>'+
        heading(a)+'<strong class="'+(!a.uncertain&&ratio(a)>.005?'dv-loss':'')+'">'+verdict(a)+'</strong>'+
        pair(a)+'</summary>'+context(a)+breakdown(a)+(a.note?'<small>'+esc(a.note)+'</small>':'')+
        '<button data-repeat="'+i+'">重练这一步</button></details>').join('');
      updateExpand();
      body.onclick=e=>{
        const redo=e.target.closest('[data-repeat]');
        if(redo)repeat(rows[+redo.dataset.repeat]);
      };
      dialog.scrollTop=0;
    }
    function open(){
      if(!allowed()||!available().length)return;
      const options=Object.keys(streets).filter(v=>available().some(a=>a.board.length===+v));
      if(!options.includes(street))street='';
      retry=null;report=false;
      dialog.innerHTML='<div class="dv-head"><h2 id="dv-title">练习复盘</h2><button data-dv-progress>练习表现</button><button data-dv-expand aria-controls="dv-list"></button><button data-close aria-label="关闭复盘">×</button></div>'+
        '<div class="dv-tools"><span>决策 EV · 筹码</span>'+
        (options.length>1?'<select aria-label="按牌街筛选"><option value="">全部牌街</option>'+
          options.map(v=>'<option value="'+v+'">'+streets[v]+'</option>').join('')+'</select>':'')+
        '<select aria-label="复盘顺序"><option value="loss">损失占比从高到低</option><option value="recent">最近作答优先</option><option value="first">按作答顺序</option></select></div>'+
        '<div id="dv-list" class="dv-list"></div><small>本标签页 · 最近 '+limit+' 次作答</small>';
      dialog.querySelector('[data-dv-progress]').onclick=showReport;
      dialog.querySelector('[data-dv-expand]').onclick=event=>{
        const open=event.currentTarget.getAttribute('aria-expanded')!=='true';
        for(const row of dialog.querySelectorAll('.dv-row'))row.open=open;
        updateExpand();
        dialog.scrollTop=0;
      };
      dialog.querySelector('.dv-list').addEventListener('toggle',updateExpand,true);
      const [order,filter]=[...dialog.querySelectorAll('select')].reverse();
      order.value=sort;
      order.onchange=()=>{sort=order.value;render();};
      if(filter){filter.value=street;filter.onchange=()=>{street=filter.value;render();};}
      render();
      if(!dialog.open)dialog.showModal();
    }
    function showReport(){
      if(!allowed())return;
      const sets=progress(available());
      if(!sets.length){open();return;}
      report=true;retry=null;
      const section=mix=>{
        const subset=sets.filter(g=>g.mix===mix);
        if(!subset.length)return '';
        return '<section class="dv-progress"><h3>'+(mix?'频率偏差 · 百分点':'EV 差占底池比例')+'</h3>'+
          '<div><span>局面</span><span>平均</span><span>近期变化</span><span>重练</span></div>'+
          subset.map(g=>{
            const diff=g.trend,up=diff>.0005,down=diff<-.0005;
            const trend=diff===null?'—':(up?'+':down?'−':'')+measure(true,Math.abs(diff));
            const start=diff===null?'':'最近 '+g.n+' 题与之前 '+g.n+' 题相比';
            return '<div><span>'+g.label+'<small>'+g.items.length+' 题</small></span>'+
              '<b data-dv-mean="'+g.mean+'">'+measure(mix,g.mean)+'</b>'+
              '<span title="'+start+'" class="'+(down?'dv-improved':'')+'">'+trend+'</span>'+
              '<button data-dv-set="'+sets.indexOf(g)+'" aria-label="重练'+g.label+'">'+g.queue.length+' 题</button></div>';
          }).join('')+'</section>';
      };
      dialog.innerHTML='<div class="dv-head"><button data-back>‹ 复盘</button><h2 id="dv-title">练习表现</h2><button data-close aria-label="关闭复盘">×</button></div>'+
        section(false)+section(true)+
        '<small>仅统计本标签页最近 '+limit+' 次作答中可评分的首答。'+
        (sets.some(g=>g.trend!==null)?'每类满 6 题后比较最近两组，每组最多 10 题。变化以百分点计，数值越低越好。':'')+
        '重练优先选取差距最大的题目，不改变首答成绩。</small>';
      dialog.querySelectorAll('[data-dv-set]').forEach(b=>b.onclick=()=>{
        const {queue}=sets[+b.dataset.dvSet];
        repeat(queue[0],false,{queue,at:0});
      });
      dialog.scrollTop=0;
    }
    function layout(a){
      const paint=list=>list.map(c=>'<span class="dv-face dv-'+c[1]+'">'+
        (c[0]==='T'?'10':c[0])+'<span>'+suits[c[1]]+'</span></span>').join('');
      const stack=Number.isSafeInteger(a.stack)?'剩余 '+a.stack:'';
      const opponent=Number.isSafeInteger(a.opponent)?'对手 '+a.opponent:'';
      const price=Number.isSafeInteger(a.price)&&a.price>0?'跟注 '+a.price:opponent;
      const line=a.path==null?a.context:[a.path,price===opponent?'':opponent].filter(Boolean).join(' · ');
      return '<section class="dv-scene"><div class="dv-price"><span>'+streets[a.board.length]+
        '</span><b>底池 '+fmt(a.pot)+'</b><span>'+price+'</span></div>'+
        (a.board.length?'<div class="dv-board" aria-label="公共牌">'+paint(a.board)+'</div>':'')+
        '<div class="dv-seat"><b>'+esc(a.actor)+'</b><div class="dv-hole" aria-label="你的手牌">'+
        paint(a.hand)+'</div><span>'+stack+'</span></div></section>'+
        (line?'<div class="dv-context">'+esc(line)+'</div>':'');
    }
    function repeat(a,standalone=false,batch=null){
      if(!allowed()||!a||blocked(a.id))return;
      retry=a;
      const question=()=>{
        const title=batch?'重练 '+(batch.at+1)+' / '+batch.queue.length:'重练 · 不计分';
        dialog.innerHTML='<div class="dv-head">'+(standalone?'':batch?'<button data-report>‹ 表现</button>':'<button data-back>‹ 复盘</button>')+'<h2 id="dv-title">'+title+'</h2>'+
          '<button data-close aria-label="关闭复盘">×</button></div><div class="dv-retry">'+layout(a)+
          '<form>'+a.line.map((r,i)=>a.mix?'<label>'+esc(r.label)+' <input type="number" min="0" max="100" step=".01" inputmode="decimal" placeholder="0"> %</label>':
            '<button type="button" data-move="'+i+'">'+esc(r.label)+'</button>').join('')+
          (a.mix?'<span role="status">剩余 100%</span><button class="primary">提交分配</button><span role="alert"></span>':'')+'</form></div>';
        dialog.scrollTop=0;
        const form=dialog.querySelector('form');
        const shares=()=>[...form.querySelectorAll('input')].map(x=>Math.round(Number(x.value)*100));
        const remaining=()=>10000-shares().reduce((s,x)=>s+x,0);
        if(a.mix)form.oninput=()=>{
          const left=remaining();
          form.querySelector('[role=status]').textContent=(left<0?'超出 ':'剩余 ')+fmt(Math.abs(left)/100,2)+'%';
          form.querySelector('[role=alert]').textContent='';
        };
        form.onclick=e=>{
          const b=e.target.closest('[data-move]');
          if(b)answer(a.line.map((_,i)=>Number(i===+b.dataset.move)));
        };
        form.onsubmit=e=>{
          e.preventDefault();
          if(!a.mix)return;
          if(remaining()!==0){
            form.querySelector('[role=alert]').textContent='各项频率之和应为 100%。';return;
          }
          answer(shares().map(x=>x/10000));
        };
        if(!dialog.open)dialog.showModal();
        form.querySelector('input,button').focus({preventScroll:true});
      };
      const answer=weights=>{
        if(!allowed()||blocked(a.id))return;
        const next=ev(a.line,weights),delta=next-ev(a.line);
        const form=dialog.querySelector('form');
        const replay={...a,line:a.line.map((r,i)=>({...r,played:weights[i]}))};
        const improvement=Math.abs(delta)<.00005?'与原答持平':'比原答'+(delta>0?'高 ':'低 ')+gap(Math.abs(delta));
        form.innerHTML='<div class="dv-change" role="status"><span>本次 EV <b data-repeat-ev>'+fmt(next)+'</b> · '+improvement+
          '</span><span>'+verdict(replay)+'</span></div>'+breakdown(a,weights)+
          '<button type="button">再练一次</button>';
        form.querySelector('button').onclick=question;
        if(batch){
          const advance=document.createElement('button'),next=batch.queue[batch.at+1];
          advance.type='button';advance.className='primary';advance.dataset.dvNext='';
          advance.textContent=next?'下一题':'返回表现';
          advance.onclick=next?()=>repeat(next,false,{...batch,at:batch.at+1}):showReport;
          form.append(advance);
        }
        form.querySelector('button:last-child').focus({preventScroll:true});
        form.scrollIntoView({block:'nearest'});
      };
      question();
    }
    dialog.onclick=e=>{
      if(e.target.closest('[data-close]'))dialog.close();
      if(e.target.closest('[data-back]'))open();
      if(e.target.closest('[data-report]'))showReport();
    };
    window.addEventListener('pokerlab-account-reset',clear);
    dialog.onclose=()=>{if(!dialog.open){retry=null;dialog.replaceChildren();}};
    button.onclick=open;
    try{
      const rows=JSON.parse(sessionStorage.getItem(slot));
      if(Array.isArray(rows))history=rows.slice(0,limit).filter(valid);
    }catch{}
    refresh();
    return {remember,refresh,clear,drill:a=>repeat(a,true)};
  }
  return {attach,pair,policy};
})();
