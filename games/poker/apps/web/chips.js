'use strict';

// Above the cash denominations, add larger denominations in the same
// colour cycle. Even a table at the chip limit needs only a few disks per
// digit, never one element per unit of the amount.
const chipColors=new Map([[1,'white'],[5,'red'],[10,'blue'],[25,'green'],[100,'black'],[500,'violet'],[1000,'gold']]);
for(let scale=1000;scale<=1e12;scale*=1000){
  for(const [unit,tone] of [[5,'red'],[10,'blue'],[25,'green'],[100,'black'],[500,'violet'],[1000,'gold']])
    chipColors.set(unit*scale,tone);
}
const chipDenominations=[...chipColors.keys()].reverse();
// Use the same exact change on the felt, in flight and at the seat. Stack
// different colours in a shared column when space is tight. Compress only
// their vertical separation, never the count or value of the chips.
function chips(amount, limit=3) {
  if(!Number.isSafeInteger(amount)||amount<=0)return '';
  const piles=[],heights=Array(limit).fill(0);
  let left=amount;
  for(const denom of chipDenominations) {
    let count=Math.floor(left/denom);
    // Break one large chip on round buy-ins to leave change on the table.
    if(denom>=100&&!piles.length&&count<=2&&left===count*denom)count--;
    if(!count)continue;
    const col=heights.indexOf(Math.min(...heights));
    heights[col]+=count;
    piles.push({denom,count,col});
    left-=count*denom;
    if(!left)break;
  }
  const total=heights.reduce((a,b)=>a+b,0),offsets=heights.map(()=>0);
  const level=(i,n)=>n<=6?i:Math.round(5000*i/(n-1))/1000;
  let joined=0;
  // A narrow viewport can merge these same disks into a single stack
  // without rebuilding the table or cancelling an animation on resize.
  const layers=piles.reverse().map(({denom,count,col})=>{
    const disks=Array.from({length:count},()=>
      `<i style="--level:${level(offsets[col]++,heights[col])};--joined:${level(joined++,total)}"></i>`).join('');
    return `<span class="chip-pile ${chipColors.get(denom)}" data-denom="${denom}" style="grid-area:1 / var(--chip-column,${col+1})">${disks}</span>`;
  });
  return `<span class="chips" aria-hidden="true" data-amount="${amount}" style="display:inline-grid">${layers.join('')}</span>`;
}
function seatChips(amount){return chips(amount,2);}

// The server supplies cumulative balances and public transfers. Reconstruct
// only the visible chip locations between two snapshots. A stack is debited
// on departure, and a new wager enters the pot when it reaches the felt.
// Incomplete event streams (e.g. an older replay) should just snap to state.
function chipTransitions(previous,hand,events) {
  const seats=hand.seats;
  if(previous&&previous.seats.length!==seats.length)return null;
  const stacks=seats.map((s,i)=>previous?previous.seats[i].stack:s.stack+s.paid-(hand.payouts?.[i]||0));
  const bets=seats.map((_,i)=>previous?previous.seats[i].bet:0);
  const awards=seats.map(()=>0);
  const paid=seats.map((_,i)=>previous?previous.seats[i].paid:0);
  const folded=seats.map((_,i)=>previous?.seats[i].state==='folded');
  const released=seats.map(()=>0);
  let paying=null;
  let pot=previous?.pot||0,bank=pot-bets.reduce((sum,x)=>sum+x,0);
  const snapshot=()=>({stacks:[...stacks],bets:[...bets],awards:[...awards],pot,bank,
    paid:[...paid],folded:[...folded],released:[...released],paying});
  const valid=()=>[pot,bank,...stacks,...bets].every(x=>Number.isSafeInteger(x)&&x>=0);
  if(!valid())return null;
  const start=snapshot(),steps=[];
  for(const event of events){
    const {kind,seat:i,amount}=event;
    const before=steps.at(-1)?.arrived||start;
    const post=['ante','small_blind','big_blind','bet','raise','call'].includes(kind);
    if((post||kind==='return'||kind==='payout'||kind==='fold'||kind==='check')&&!seats[i])return null;
    if(kind==='ante'&&steps.length&&steps.at(-1).event.kind!=='ante')return null;
    if(post)stacks[i]-=amount;
    else if(kind==='fold')folded[i]=true;
    else if(kind==='return'){
      const fromBet=Math.min(bets[i],amount);
      paid[i]-=amount;
      bets[i]-=fromBet;
      bank-=amount-fromBet;
      pot-=amount;
    }else if(kind==='collect'){
      if(amount!==bets.reduce((sum,x)=>sum+x,0))return null;
      bets.fill(0);
    }else if(kind==='payout'||kind==='rake'){
      bank-=amount;
      const k=event.pot_index;
      paying=Number.isSafeInteger(k)&&k>=0&&k<seats.length?k:-1;
      if(paying>=0)released[paying]+=amount;
    }
    if(!valid())return null;
    const sent=snapshot();
    // During collection the wagers are in flight, not yet in the bank.
    if(kind==='collect')sent.collecting=before.bets;
    if(post){
      paid[i]+=amount;
      pot+=amount;
      if(kind==='ante')bank+=amount;
      else bets[i]+=amount;
    }else if(kind==='collect')bank+=amount;
    else if(kind==='return'||kind==='payout'){
      stacks[i]+=amount;
      if(kind==='payout')awards[i]+=amount;
    }
    if(!valid())return null;
    steps.push({event,before,sent,arrived:snapshot()});
  }
  if(pot!==hand.pot||bank!==(hand.street==='finished'?0:pot-bets.reduce((sum,x)=>sum+x,0))||
    seats.some((s,i)=>stacks[i]!==s.stack||bets[i]!==s.bet||paid[i]!==s.paid||awards[i]!==(hand.payouts?.[i]||0)))return null;
  return {start,steps};
}

// A transition is an observed pair, never the product of two marginal
// frequencies. Repeated fits reuse the same holdout deck. Pool sums for
// the mean view, without inventing extra independent observations.
function mergeSwitches(group){
  const n=group[0].switch_to.length;
  if(!group.every(g=>g.switch_to.length===n))return null;
  return Array.from({length:n},(_,j)=>{
    const cells=new Map();
    for(const row of group){
      const flows=row.switch_to[j];
      if(!Array.isArray(flows))return null;
      for(const item of flows){
        if(!Array.isArray(item)||item.length!==5||!item.every(Number.isSafeInteger))return null;
        const [from,to,count,old,next]=item,key=from+':'+to;
        const line=cells.get(key)||[from,to,0,0,0];
        line[2]+=count;line[3]+=old;line[4]+=next;
        cells.set(key,line);
      }
    }
    return [...cells.values()];
  });
}

// Check both axes, including chips. A swapped or obsolete menu must
// never show a plausible-looking comparison with the wrong alternative.
function matchSwitches(a,b,flows,n){
  if(!Array.isArray(flows)||!flows.length||flows.length>16)return false;
  const keys=new Set();
  const totals=()=>Array.from({length:4},()=>[0,0]);
  const before=totals(),after=totals();
  for(const item of flows){
    if(!Array.isArray(item)||item.length!==5||!item.every(Number.isSafeInteger))return false;
    const [from,to,count,old,next]=item,key=from*4+to;
    if(!before[from]||!after[to]||count<1||count>n||keys.has(key))return false;
    keys.add(key);
    before[from][0]+=count;before[from][1]+=old;
    after[to][0]+=count;after[to][1]+=next;
  }
  const valid=(action,rows)=>action.breakdown.outcomes.every((o,i)=>
    o.count===rows[i][0]&&Math.abs(n*o.contribution-rows[i][1])<.001);
  return valid(a,before)&&valid(b,after);
}

function switchView(container,model,mine,alt,bb,actionName){
  const {actions,samples,pooled}=model,a=actions[mine],b=actions[alt];
  const signed=x=>Math.abs(x)<1e-9?'0.000':(x>0?'+':'')+x.toLocaleString('zh-CN',{minimumFractionDigits:3,maximumFractionDigits:3});
  const flows=a.switch_to[alt].map(([from,to,n,before,after])=>({from,to,n,before,after,
    chips:(after-before)/samples})).sort((x,y)=>Math.abs(y.chips)-Math.abs(x.chips)||y.n-x.n);
  const peak=Math.max(1e-9,...flows.map(x=>Math.abs(x.chips)));
  const label=['弃牌','直接收池','全压摊牌','进入翻后'];
  const ev=flows.reduce((sum,x)=>sum+x.after-x.before,0)/samples;
  const tone=v=>v>0?'gain':v<0?'loss':'';
  const otherSlot=model.indices?.[alt]??alt;
  const se=a.difference_se?.[otherSlot],bounds=a.difference_loo?.[otherSlot];
  // The stored bounds are original minus alternative, the display is
  // alternative minus original. A pooled average has no paired SE here.
  const distinct=!pooled&&Number.isFinite(se)&&se>=0&&Math.abs(ev)>3*se&&
    (ev>0?bounds?.[1]<0:bounds?.[0]>0);
  const percent=v=>v<.0001?'&lt;0.01%':Number((100*v).toFixed(2))+'%';
  const group=xs=>xs.map(x=>{
      const {from,to,n,before,after,chips}=x;
      const route=from===to?'都'+label[from]:label[from]+' → '+label[to];
      return '<details data-route="'+from+'-'+to+'"><summary><span>'+route+'</span><em>'+percent(n/samples)+'</em>'+
        '<strong class="'+tone(chips)+'">'+signed(chips)+'</strong>'+
        '<div class="ev-meter" aria-hidden="true"><i class="'+tone(chips)+'" style="width:'+Math.abs(chips)/peak*50+'%"></i></div></summary>'+
        '<small>只看这组牌，原选平均 '+signed(before/n)+'，改选平均 '+signed(after/n)+' 筹码。乘上这组牌的占比，对总差额贡献 '+signed(chips)+' 筹码。</small></details>';
    }).join('');
  const rest=flows.length>4?flows.slice(3):[];
  const other=rest.reduce((s,x)=>s+x.after-x.before,0)/samples;
  const share=rest.reduce((s,x)=>s+x.n,0)/samples;
  container.innerHTML='<section class="ev-change"><span>改选 <b></b></span><strong class="'+(distinct?tone(ev):'')+'">'+signed(ev/bb)+' BB</strong></section>'+
    '<small>相比你选的<span data-origin></span>，'+(pooled?'三次平均':'本次估计')+' EV 变化 '+signed(ev)+' 筹码。'+
      (pooled?'均值仅供比较。':distinct?'本批差距明显。':'考虑抽样误差，差距还不明确。')+'</small>'+
    '<section class="ev-routes" aria-label="同一批牌的结果变化">'+
    '<div class="ev-key"><span>原选 → 改选</span><span>占比</span><span>贡献 · 筹码</span></div>'+
    (rest.length?group(flows.slice(0,3))+'<details class="ev-more"><summary><span>其余 '+rest.length+' 组</span><em>'+
      percent(share)+'</em><strong class="'+tone(other)+'">'+signed(other)+'</strong></summary>'+group(rest)+'</details>':group(flows))+'</section>'+
    '<small>点开一行看组内平均。'+(pooled?'三次训练共用同一批牌。':'')+'收益拆分只解释这批模拟，不能单凭某一组判对错。</small>';
  container.querySelector('.ev-change b').textContent=actionName(b);
  container.querySelector('[data-origin]').textContent=actionName(a);
}

// Both decision views use the same paired preflop holdout. Never derive
// branch values from the frequency table or the separate rollout model.
function mountEvBreakdown(before,model,bb,mine,actionName,previous=null) {
  const {actions,samples}=model;
  const kinds=['fold','uncontested','runout','postflop'];
  const count=x=>Number.isSafeInteger(x)&&x>=0;
  const near=(x,y)=>Math.abs(x-y)<=1e-7*Math.max(1,Math.abs(y));
  if(!before||!actions[mine]||!count(samples)||!samples||!count(bb)||!bb)return;
  const valid=action=>{
    const b=action.breakdown,parts=b?.outcomes;
    return Array.isArray(parts)&&parts.length===4&&
      parts.every((p,j)=>p?.kind===kinds[j]&&count(p.count)&&Number.isFinite(p.contribution)&&
        (p.count?Number.isFinite(p.ev)&&near(p.ev*p.count/samples,p.contribution):p.ev===null&&p.contribution===0))&&
      parts.reduce((s,p)=>s+p.count,0)===samples&&near(parts[1].count/samples,action.all_fold_frequency)&&
      near(parts.reduce((s,p)=>s+p.contribution,0),action.ev)&&
      [b.opponent_jams,b.untrained,b.decisions].every(count)&&b.untrained<=b.decisions&&
      b.opponent_jams<=Math.min(samples,b.decisions);
  };
  if(!actions.every(valid))return;
  const box=document.createElement('details');
  box.className='ev-paths';
  box.innerHTML='<summary>收益从哪来</summary><select aria-label="查看行动的收益构成"></select>'+
    '<div class="ev-parts" aria-live="polite"></div>';
  const select=box.querySelector('select'),body=box.querySelector('.ev-parts');
  const base=actions[mine];
  const reps=model.representative_indices||actions.map((_,k)=>k);
  const options=actions.map((a,k)=>k).filter(k=>reps[k]===k&&reps[mine]!==k);
  const supported=options.length>0&&options.every(k=>matchSwitches(base,actions[k],base.switch_to?.[k],samples));
  const previousState=previous?.dataset;
  let compare=supported&&previousState?.view==='compare';
  const selected=previous?.querySelector('select')?.value;
  let single=compare?Number(previousState.single):Number(selected);
  if(!actions[single])single=mine;
  let alt=Number(compare?selected:previousState?.alt);
  if(!options.includes(alt))alt=options.reduce((i,k)=>actions[k].ev>actions[i].ev?k:i,options[0]);
  const controls=document.createElement('div');
  if(supported){
    controls.className='ev-tabs';
    controls.setAttribute('role','group');controls.setAttribute('aria-label','收益构成视图');
    controls.innerHTML='<button type="button" data-view="single">单项收益</button><button type="button" data-view="compare">和我的选择比</button>';
    select.before(controls);
    for(const button of controls.children)button.onclick=()=>{compare=button.dataset.view==='compare';refresh();};
  }
  function refresh(){
    box.dataset.view=compare?'compare':'single';
    box.dataset.single=single;box.dataset.alt=alt;
    for(const button of controls.children)button.setAttribute('aria-pressed',button.dataset.view===box.dataset.view);
    select.setAttribute('aria-label',compare?'选择对照行动':'查看行动的收益构成');
    select.replaceChildren(...actions.flatMap((a,k)=>compare&&!options.includes(k)?[]:
      [new Option(actionName(a)+(k===mine?' · 你选的':''),String(k))]));
    select.value=String(compare?alt:single);
    if(compare)switchView(body,model,mine,alt,bb,actionName);
    else draw();
  }
  box.open=!!previous?.open;
  const percent=x=>x>0&&x<.0001?'&lt;0.01%':x<1&&x>.9999?'&gt;99.99%':Number((x*100).toFixed(2))+'%';
  const fixed=n=>n.toLocaleString('zh-CN',{minimumFractionDigits:3,maximumFractionDigits:3});
  function draw(){
    const a=actions[select.selectedIndex],b=a.breakdown;
    // Round to thousandths of a chip as a group so the displayed rows add
    // up to exactly the same three-decimal chip EV as the action table.
    const exact=b.outcomes.map(p=>p.contribution*1000),units=exact.map(Math.floor);
    const total=Math.round(Number(a.ev.toFixed(3))*1000);
    const left=total-units.reduce((x,y)=>x+y,0);
    const order=units.map((_,i)=>i).sort((i,j)=>(exact[j]-units[j])-(exact[i]-units[i]));
    for(const j of order.slice(0,left))units[j]++;
    const labels=['翻前弃牌','直接收池','全压摊牌','翻后仍有行动'];
    const notes=['按自我对弈的独立发牌计算，贡献已乘发生比例。'];
    if(b.opponent_jams)notes.push('有 '+percent(b.opponent_jams/samples)+' 的牌局遇到对手全压加注。');
    if(b.untrained)notes.push('<span data-ev-untrained>'+percent(b.untrained/b.decisions)+'</span> 的后续决策未在训练中出现，按起手牌表估算。');
    body.innerHTML='<div class="ev-head"><span>结果</span><span>占比</span><span>贡献 · 筹码</span></div>'+
      b.outcomes.map((p,j)=>'<div data-ev-branch="'+kinds[j]+'"><span>'+labels[j]+'</span><span>'+
        percent(p.count/samples)+'</span><b class="'+(units[j]>0?'gain':units[j]<0?'loss':'')+'">'+
        (units[j]>0?'+':'')+fixed(units[j]/1000)+'</b></div>').join('')+
      '<div class="ev-total"><span>合计 EV</span><span>100%</span><b>'+fixed(total/1000)+'</b></div>'+
      '<small class="ev-bb">折合 '+fixed(Number((a.ev/bb).toFixed(3))||0)+' BB</small>'+
      '<small>'+notes.join('')+'</small>';
  }
  select.onchange=()=>{if(compare)alt=+select.value;else single=+select.value;refresh();};
  refresh();
  before.before(box);
}
