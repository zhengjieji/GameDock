'use strict';

// Shared by the live table, hand review and preflop practice.
const el = id => document.getElementById(id);
const fmt = n => Number(n).toLocaleString('en-US', {maximumFractionDigits: 1});
const esc = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const icon = id => `<svg class="icon" aria-hidden="true"><use href="#${id}"/></svg>`;
const typeName = {human:'玩家',steady:'稳健型 AI',loose:'宽松型 AI',tight:'谨慎型 AI',search:'限时搜索 AI',book:'策略库 AI',hybrid:'大桌混合 AI'};
function card(code) {
  if (!code) return '<i class="card blank" aria-hidden="true"></i>';
  if (code==='?') return '<i class="card back" aria-label="暗牌"></i>';
  const [rank,suit] = code, symbol = {c:'♣',s:'♠',h:'♥',d:'♦'}[suit];
  return `<i class="card face ${'hd'.includes(suit)?'red':''}"><b>${esc(rank==='T'?'10':rank)}</b><span>${symbol}</span></i>`;
}

// Seats and their wagers have separate anchors. In portrait, keep the middle
// clear for the board even on a nine-handed table. Start at the viewer, clockwise.
const positions = {
  2:[[50,88,36,74],[50,11,50,27]],
  3:[[50,88,36,74],[19,23,29,34],[81,23,71,34]],
  4:[[50,88,36,74],[10,48,23,48],[50,11,50,27],[90,48,77,48]],
  5:[[50,88,36,74],[10,57,23,57],[28,13,33,29],[72,13,67,29],[90,57,77,57]],
  6:[[50,88,36,74],[15,73,30,65],[15,25,30,34],[50,11,50,27],[85,25,70,34],[85,73,70,65]],
  7:[[50,88,36,74],[18,78,28,66],[10,42,23,43],[31,13,35,30],[69,13,65,30],[90,42,77,43],[82,78,72,66]],
  8:[[50,88,36,74],[20,79,28,66],[10,49,23,49],[19,20,28,32],[50,11,50,27],[81,20,72,32],[90,49,77,49],[80,79,72,66]],
  9:[[50,88,36,74],[20,79,28,66],[9,50,25,50],[13,25,28,34],[35,11,36,27],[65,11,64,27],[87,25,72,34],[91,50,75,50],[80,79,72,66]],
};
const narrowPositions = {
  2:[[50,90,27,77],[50,14,50,27]],
  3:[[50,90,27,77],[22,17,31,31],[78,17,69,31]],
  4:[[50,90,27,77],[14,49,16,63],[50,14,50,27],[86,49,84,63]],
  5:[[50,90,27,77],[14,59,28,68],[25,15,32,29],[75,15,68,29],[86,59,72,68]],
  6:[[50,90,27,77],[14,69,36,63],[14,29,34,33],[50,14,50,27],[86,29,66,33],[86,69,64,63]],
  7:[[50,90,27,77],[14,69,36,63],[14,32,34,34],[32,14,34,27],[68,14,66,27],[86,32,66,34],[86,69,64,63]],
  8:[[50,90,27,77],[14,75,33,65],[13,52,29,42],[14,29,34,33],[50,14,50,27],[86,29,66,33],[87,52,71,42],[86,75,67,65]],
  9:[[50,90,30,80],[14,75,33,65],[13,52,29,42],[14,30,37.5,34],[32,14,37.5,27],[68,14,62.5,27],[86,30,62.5,34],[87,52,71,42],[86,75,67,65]],
};
const actionsZh = {small_blind:'小盲',big_blind:'大盲',call:'跟注',check:'过牌',raise:'加注',bet:'下注',fold:'弃牌'};
// Blind badges already identify the forced bets.
const seatAction=kind=>kind==='small_blind'||kind==='big_blind'?'':actionsZh[kind]||'';
const motionPreference=matchMedia('(prefers-reduced-motion: reduce)');
const tableSettings={bb:false,motion:true,coach:false,conditioned:false};
let tableSpeed=1;
try {
  for(const key in tableSettings) {
    const value=localStorage.getItem('pokerlab.table.'+key);
    if(value!==null)tableSettings[key]=value==='1';
  }
  if(localStorage.getItem('pokerlab.table.speed')==='2')tableSpeed=2;
} catch { /* Storage is optional. */ }
function toggleTableSetting(key) {
  tableSettings[key]=!tableSettings[key];
  try { localStorage.setItem('pokerlab.table.'+key,Number(tableSettings[key])); } catch {}
  render();
}
function inBigBlinds(n,bb) {
  return (n/bb<.01?'<0.01':(n/bb).toLocaleString('en-US',{maximumFractionDigits:2}))+' BB';
}
function money(n,bb) {
  return tableSettings.bb && bb && n ? inBigBlinds(n,bb) : fmt(n);
}
// Preserve the exact chip count in the title. Only the optional BB view
// of unusually deep tables may need a rounded, explicitly marked figure.
function feltMoney(n,bb) {
  if(tableSettings.bb&&bb&&n/bb>=10000){
    const value=n/bb,scale=value>=1e8?1e8:1e4;
    const short=Number((value/scale).toPrecision(4));
    return (Math.round(short*scale)*bb===n?'':'≈')+short+(scale===1e8?'亿':'万')+'BB';
  }
  if(n<100000||tableSettings.bb&&bb)return money(n,bb);
  if(n>=1e8&&n%1e6===0)return n/1e8+'亿';
  if(n%1e4===0)return n/1e4+'万';
  return String(n);
}
function wagerChips(n,bb){
  return n?chips(n,2)+feltLabel(n,bb):'';
}
function feltLabel(n,bb){
  const value=feltMoney(n,bb);
  return '<b'+(value.length>6?' class="wide-value"':'')+'>'+esc(value)+'</b>';
}
function canSizeRaise(legal) {
  // When the only full raise commits the last chip, the all-in action
  // already represents that choice. Some older replays omit the maximum.
  return legal.min_raise_to!=null && !(legal.all_in&&legal.min_raise_to===legal.max_raise_to);
}
const face=n=>['','','2','3','4','5','6','7','8','9','10','J','Q','K','A'][n]||'';
function handName(rank) {
  if(!Array.isArray(rank)||!rank.every(Number.isSafeInteger))return '';
  if(rank[0]===8 && rank[1]===14)return '皇家同花顺';
  const a=face(rank[1]),b=face(rank[2]);
  return [a+' 高牌','一对 '+a,'两对 '+a+'/'+b,'三条 '+a,a+' 高顺子',a+' 高同花',a+' 葫芦 '+b,'四条 '+a,a+' 高同花顺'][rank[0]]||'';
}
// Reconstruct a concrete best five from the engine's exposed showdown rank.
// Prefer a board card over an interchangeable hole card of the same rank.
// The browser never evaluates hidden hands or decides an award.
function showdownFive(board,seat) {
  const r=seat.rank;
  if(!Array.isArray(r)||r.length!==6||!r.every(Number.isSafeInteger)||
    r[0]<0||r[0]>8||board.length!==5||seat.cards?.length!==2)return null;
  let cards=board.concat(seat.cards);
  if(new Set(cards).size!==7||!cards.every(c=>/^[2-9TJQKA][cdhs]$/.test(c)))return null;
  const [kind,a,b,c,d]=r;
  if(kind===5||kind===8){
    const suit=[...'cdhs'].find(s=>cards.filter(v=>v[1]===s).length>=5);
    cards=cards.filter(v=>v[1]===suit);
  }
  const straight=a===5?[5,4,3,2,14]:[a,a-1,a-2,a-3,a-4];
  const wanted=[r.slice(1),[a,a,b,c,d],[a,a,b,b,c],[a,a,a,b,c],straight,
    r.slice(1),[a,a,a,b,b],[a,a,a,a,b],straight][kind];
  const five=[];
  for(const rank of wanted){
    const i=cards.findIndex(v=>'--23456789TJQKA'.indexOf(v[0])===rank);
    if(i<0)return null;
    five.push(cards.splice(i,1)[0]);
  }
  return five;
}
function showdownComparison(player,rows,awards) {
  // A strong short stack may win the main pot and have no claim to a
  // deeper side pot. Compare only players eligible at the selected level.
  const levels=[...new Set(rows.map(row=>row.seat.paid))].sort((a,b)=>a-b);
  const won=awards.find(e=>e.seat===player.i)?.pot_index;
  const index=Number.isSafeInteger(won)&&won>=0&&won<levels.length?won:levels.indexOf(player.seat.paid);
  const eligible=rows.filter(row=>row!==player&&row.seat.paid>=levels[index]);
  const compare=(a,b)=>{
    for(let k=0;k<6;k++){
      const diff=b.seat.rank[k]-a.seat.rank[k];
      if(diff)return diff;
    }
    return 0;
  };
  const opponent=eligible.sort(compare)[0];
  const pot=levels.length>1?(index?'边池 '+index:'主池')+' · ':'';
  if(!opponent)return {text:pot+'最佳五张'};
  const a=player.seat.rank,b=opponent.seat.rank;
  const diff=a.findIndex((v,k)=>v!==b[k]);
  const name=opponent.seat.name;
  if(diff===-1)return {text:pot+'与 '+name+' 平手'};
  const win=a[diff]>b[diff];
  if(diff===0)return {text:pot+(win?'胜过 ':'输给 ')+name+' 的'+handName(b)};
  const kickerStart=[0,2,3,2,0,0,0,2,0][a[0]];
  const kicker=kickerStart&&diff>=kickerStart?'踢脚牌 ':'';
  return {text:pot+kicker+face(a[diff])+(win?' 胜过 ':' 输给 ')+name+' 的 '+face(b[diff]),rank:a[diff]};
}
function highlightFive(stage,hand,index,five,rank){
  function mark(cards,codes,active){
    cards.forEach((node,i)=>{
      const used=active&&five.includes(codes[i]);
      node.classList.toggle('best-five',used);
      node.classList.toggle('unused',active&&!used);
      node.classList.toggle('decisive',used&&'--23456789TJQKA'.indexOf(codes[i][0])===rank);
    });
  }
  mark(stage.querySelectorAll('.board .card'),hand.board,true);
  hand.seats.forEach((seat,i)=>{
    if(seat.rank&&seat.cards?.length===2)mark(
      stage.querySelectorAll('[data-player="'+i+'"] .hole .card'),seat.cards,i===index);
  });
}
function inspectShowdown(stage,hand,events) {
  const rows=hand.seats.map((seat,i)=>({seat,i,five:showdownFive(hand.board,seat)})).filter(r=>r.five);
  if(rows.length<2)return;
  const awards=events.filter(e=>e.kind==='payout');
  let selected=rows.find(row=>row.i===awards[0]?.seat)||rows[0];
  const line=document.createElement('div');
  line.className='showdown-inspect';
  line.innerHTML='<button type="button" aria-label="上一位摊牌玩家">‹</button><div aria-live="polite"><b></b><span></span></div><button type="button" aria-label="下一位摊牌玩家">›</button>';
  const results=stage.closest('.table-area')?.querySelector('.results');
  if(results)results.lastElementChild.before(line);
  else stage.after(line);
  function select(row){
    selected=row;
    const {seat,five}=row,comparison=showdownComparison(row,rows,awards);
    line.querySelector('b').textContent=seat.name+' · '+handName(seat.rank);
    line.querySelector('span').textContent=comparison.text;
    highlightFive(stage,hand,row.i,five,comparison.rank);
    for(const other of rows){
      const target=stage.querySelector('[data-player="'+other.i+'"]');
      target.setAttribute('aria-pressed',String(other===row));
    }
  }
  line.querySelectorAll('button').forEach((btn,i)=>{
    btn.onclick=()=>select(rows[(rows.indexOf(selected)+rows.length+(i?1:-1))%rows.length]);
  });
  for(const row of rows){
    const target=stage.querySelector('[data-player="'+row.i+'"]');
    target.setAttribute('role','button');
    target.setAttribute('aria-label','查看 '+row.seat.name+' 的最佳五张');
    target.tabIndex=0;
    target.onclick=()=>select(row);
    target.onkeydown=e=>{
      if(e.key==='Enter'||e.key===' '){e.preventDefault();select(row);}
    };
  }
  select(selected);
}
// Practice freezes at this decision. Settle an unmatched contribution only
// when nobody can still respond, without mutating the original replay frame.
function refundUncalled(hand) {
  const seats=hand.seats;
  const [high,next]=[...seats].sort((a,b)=>b.paid-a.paid);
  const amount=high.paid-next.paid;
  if(!(amount>0)||seats.some(s=>s!==high&&s.state==='active'&&s.stack>0))return '';
  const seat=seats.indexOf(high);
  seats[seat]={...high,bet:Math.max(0,high.bet-amount),paid:high.paid-amount,stack:high.stack+amount,
    state:high.state==='all_in'?'active':high.state};
  hand.pot-=amount;
  hand.events.push({kind:'return',seat,amount});
  return ' · 退回 '+high.name+' '+money(amount,hand.bb);
}
const potName=index=>index?'边池 '+index:'主池';
// Public contributions determine pot boundaries. The engine alone decides
// winners, odd chips and rake. Never turn a unique high wager into a side pot.
function splitPots(hand,view=null){
  if(!hand||hand.seats.length<3)return null;
  const done=!view&&hand.street==='finished',paying=view?.paying;
  const paid=view?.paid||hand.seats.map(s=>s.paid);
  const folded=view?.folded||hand.seats.map(s=>s.state==='folded');
  const bets=view?.collecting||view?.bets||hand.seats.map(s=>s.bet);
  const capacity=hand.seats.map((s,i)=>s.stack+s.paid-(hand.payouts?.[i]||0));
  if(paid.some((x,i)=>!Number.isSafeInteger(x)||!Number.isSafeInteger(capacity[i])||x<0||x>capacity[i]||
      !Number.isSafeInteger(bets[i])||bets[i]<0||bets[i]>x)||
      paid.reduce((a,b)=>a+b,0)!==(view?.pot??hand.pot))return null;
  const [high,matched]=[...paid].sort((a,b)=>b-a);
  const settled=done||paying!=null;
  if(!matched||settled&&high!==matched)return null;
  const levels=new Set([matched]);
  paid.forEach((v,i)=>{
    if(!folded[i]&&v>0&&v<matched&&(settled||v===capacity[i]))levels.add(v);
  });
  if(levels.size<2)return null;
  let low=0;
  const pots=[...levels].sort((a,b)=>a-b).map((level,index)=>{
    const eligible=[],pending=[];
    const part=x=>Math.max(0,Math.min(x,level)-low);
    let gross=0,gathered=0;
    const stakes=paid.map((v,i)=>{
      if(!folded[i]){
        if(v>=level)eligible.push(i);
        else if(!settled&&capacity[i]>low)pending.push(i);
      }
      gross+=part(v);
      const collected=part(v-bets[i]);
      gathered+=collected;
      return part(v)-collected;
    });
    low=level;
    const bank=done?0:gathered-(view?.released[index]||0);
    return {index,gross,eligible,pending,stakes,bank};
  });
  if(pots.some(p=>!p.eligible.length||p.bank<0)||paying!=null&&!pots[paying])return null;
  const bank=view?.bank??(done?0:hand.pot-bets.reduce((a,b)=>a+b,0));
  if(pots.reduce((sum,p)=>sum+p.bank,0)!==bank)return null;
  // Old imports may lack indexed transfers. Only show a settled breakdown
  // if all the charges reconcile to each layer of the actual showdown.
  if(done){
    const costs=pots.map(()=>0),won=paid.map(()=>0);
    let rake=0;
    for(const e of hand.events||[]){
      if(e.kind!=='payout'&&e.kind!=='rake')continue;
      const p=pots[e.pot_index];
      if(!Number.isSafeInteger(e.pot_index)||!p||!Number.isSafeInteger(e.amount)||e.amount<=0)return null;
      if(e.kind==='payout'){
        if(!p.eligible.includes(e.seat))return null;
        won[e.seat]+=e.amount;
      }else rake+=e.amount;
      costs[e.pot_index]+=e.amount;
    }
    if(pots.some((p,i)=>p.gross!==costs[i])||won.some((n,i)=>n!==hand.payouts?.[i])||rake!==(hand.rake||0))return null;
  }
  return {pots,unmatched:high-matched,paying};
}
// Absolute anchors keep flights aligned when a pile empties or the amount
// changes width. The temporary measuring points share this exact geometry.
function potStop(index,count,contents=''){
  return `<span class="pot-stop" data-pot-index="${index}" data-count="${count}" style="--slot:${index-(count-1)/2};--pots:${count}">${contents}</span>`;
}
function drawPots(stage,frame,bb,view=null){
  const {hand}=frame;
  const layout=splitPots(hand,view);
  const center=stage.querySelector('.bank');
  if(!layout){
    frame.tray?.remove();
    frame.tray=null;
    center.classList.remove('divided');
    return false;
  }
  const {pots,unmatched,paying}=layout;
  const amount=n=>esc(money(n,bb));
  const names=ids=>ids.map(i=>esc(hand.seats[i].name)).join('、');
  center.classList.add('divided');
  center.innerHTML=pots.map(({index:i,bank,gross})=>{
    const figure=amount(gross);
    const label=pots.length<4?potName(i):i?'边'+i:'主';
    return potStop(i,pots.length,`<span class="pot-pile${paying===i?' distributing':''}" data-bank="${bank}"
      title="${potName(i)} ${fmt(gross)} 筹码">${chips(bank,pots.length>3?1:2)}
      <span>${label}${pots.length<=3&&figure.length<=8?` <b class="${figure.length>6?'long':''}">${figure}</b>`:''}</span></span>`);
  }).join('');
  if(!frame.tray){
    frame.tray=document.createElement('section');
    frame.tray.className='pot-tray';
    frame.tray.setAttribute('aria-label','按当前下注额计算，尚未扣除抽水');
    stage.after(frame.tray);
  }
  frame.tray.classList.toggle('many',pots.length>4);
  if(pots.length>4)frame.tray.tabIndex=0;
  else frame.tray.removeAttribute('tabindex');
  const hint=pots.length>4?`<small class="pot-scroll-hint">共 ${pots.length} 个池 · 上下滑动查看全部 ↕</small>`:'';
  frame.tray.innerHTML=hint+pots.map(p=>`<div class="pot-share${p.index===paying?' distributing':''}"
      data-pot-index="${p.index}" data-gross="${p.gross}" data-eligible="${p.eligible.join(',')}">
      <strong title="${fmt(p.gross)} 筹码">${potName(p.index)} <b>${amount(p.gross)}</b></strong>
      <span>可争 ${names(p.eligible)}${p.pending.length?' <small>待跟注 '+names(p.pending)+'</small>':''}</span></div>`).join('')+
    (unmatched?`<small>尚未被跟注 ${amount(unmatched)}</small>`:'');
  return true;
}
function showBoard(hand,bb) {
  if (!hand) return '';
  const over=hand.street==='finished';
  const bank=over?0:hand.pot-hand.seats.reduce((sum,s)=>sum+s.bet,0);
  return `<div class="bank" title="已计入底池 ${fmt(bank)}">${chips(bank)}</div>
    <div class="pot" title="${fmt(hand.pot)} 筹码">${over?'本手底池':'总底池'} ${feltLabel(hand.pot,bb)}</div>
    <div class="board">${hand.board.map(card).join('')}</div>`;
}
function avatar(kind) {
  return `<span class="avatar" aria-label="${typeName[kind]}">${icon(kind==='human'?'person':'bot')}</span>`;
}
const tableFrames=new WeakMap();
// A call can match the leading wager, but it cannot set a new price.
// Folded hands and earlier streets must never keep the lead.
function nextPriceSeat(current,event){
  if(['collect','flop','turn','river','return','rake','payout'].includes(event.kind))return null;
  if(event.kind==='bet'||event.kind==='raise')return event.seat;
  return event.kind==='fold'&&event.seat===current?null:current;
}
function showTable(seats,hand,me,root=null,forward=false,speed=tableSpeed) {
  const n=seats.length;
  const offset=Math.max(0,seats.findIndex(s=>s?.roster_index===me));
  const center=root?root.querySelector('.replay-center'):el('center');
  const table=root?root.querySelector('.replay-seats'):el('seats');
  const stage=table.closest('.stage');
  const bb=hand?.bb || (root?0:state?.bb);
  const previous=tableFrames.get(stage);
  const id=root?'replay':state?.room+'-'+state?.hand_no;
  const same=previous?.id===id;
  const over=hand?.street==='finished';
  const events=Array.isArray(hand?.events)?hand.events.filter(e=>e&&typeof e.kind==='string'&&
    (e.seat===null||(Number.isInteger(e.seat)&&!!seats[e.seat]))&&Number.isSafeInteger(e.amount)&&e.amount>=0):[];
  const last=new Map(),blind=new Map();
  let priceSeat=null;
  for(const e of events) {
    priceSeat=nextPriceSeat(priceSeat,e);
    if(['collect','flop','turn','river'].includes(e.kind))last.clear();
    if(e.kind==='small_blind'||e.kind==='big_blind')blind.set(e.seat,e.kind==='small_blind'?'SB':'BB');
    if(Object.hasOwn(actionsZh,e.kind))last.set(e.seat,e);
  }
  const frame={id,hand,events,last,priceSeat,room:root?null:state?.room};
  if(!root && same && !previous.moving && previous.hand===hand && previous.units===tableSettings.bb &&
    previous.motion===tableSettings.motion && hand&&!over)return;
  frame.units=tableSettings.bb;
  frame.motion=tableSettings.motion;
  tableFrames.set(stage,frame);
  previous?.cancel?.();
  previous?.tray?.remove();
  // Only animate transitions the viewer has actually seen. A reload or
  // arbitrary replay seek starts immediately at the requested snapshot.
  const opening=!root&&(!same||!previous?.hand);
  const changes=hand&&previous&&tableSettings.motion&&!motionPreference.matches&&!document.hidden&&
    (root?forward:previous.room===state?.room)?events.slice(opening?0:previous.events.length):[];
  const prior=opening?null:previous;
  const timeline=changes.length&&changes.length<=48?chipTransitions(prior?.hand,hand,changes):null;
  const pending=over&&!!timeline;
  if(stage.nextElementSibling?.classList.contains('showdown-inspect'))stage.nextElementSibling.remove();
  stage.querySelector('.flights')?.remove();
  stage.classList.toggle('playing',!!hand);
  stage.classList.toggle('settled',over);
  stage.dataset.handed=n;
  stage.toggleAttribute('data-large-stacks',seats.some(s=>s&&s.stack+(s.bet||0)>=(tableSettings.bb?bb*1e4:1e6)));
  center.innerHTML=showBoard(hand,bb);
  table.innerHTML=seats.map((s,i)=>{
    const j=(i-offset+n)%n;
    const [x,y,bx,by]=positions[n][j],[mx,my,mbx,mby]=narrowPositions[n][j];
    const style=`style="--x:${x}%;--y:${y}%;--mx:${mx}%;--my:${my}%"`;
    if(!s)return `<div class="seat empty" ${style}>空位</div>`;
    const mine=s.roster_index===me,actor=i===hand?.actor,folded=s.state==='folded';
    const turn=actor&&!hand.review_paused&&!hand.timeout_ready;
    const payout=pending?0:hand?.payouts?.[i]||0;
    const stack=timeline?timeline.start.stacks[i]:s.stack;
    const balance=feltMoney(stack,bb);
    const covered=pending&&!mine&&s.cards?.length&&(opening||!previous.hand?.seats[i]?.cards?.length);
    // The owner still receives their cards for private hand review. On the
    // live felt keep them only up to the instant this player actually folds.
    const mucked=!root&&folded&&!(timeline&&changes.some(e=>e.kind==='fold'&&e.seat===i));
    const shown=mucked?[]:covered?['?','?']:s.cards?.length?s.cards:(hand&&!folded&&!over?['?','?']:[]);
    const action=last.get(i);
    const flag=payout?'分得 '+money(payout,bb):folded?'弃牌':over?(pending&&!stack?'全压':''):s.state==='all_in'?'全压':actor&&hand.timeout_ready?'已超时':turn?'行动中':seatAction(action?.kind);
    const label=blind.get(i)||'';
    const rank=handName(s.rank);
    const bet=timeline?timeline.start.bets[i]:(!over&&s.bet)||0;
    return `<div class="seat ${mine?'mine':''} ${turn?'turn':''} ${folded?'folded':''} ${payout?'won':''} ${shown.length?'dealt':''}" title="${typeName[s.kind]}" data-player="${i}" data-tone="${i%4}" ${style}>
      ${shown.length?`<div class="hole">${shown.map(card).join('')}</div>`:''}
      ${avatar(s.kind)}<div class="seat-info"><div class="seat-name" title="${esc(s.name)}">${s.online===false?'离线 · ':mine?'我 · ':''}${esc(s.name)}</div>
      <div class="seat-money${balance.length>6?' wide-value':''}" title="${fmt(stack)} 筹码">${esc(balance)}</div></div>
      <div class="stack" title="${fmt(stack)} 筹码">${seatChips(stack)}</div>
      ${hand?.button===i?'<span class="dealer" title="庄家">D</span>':''}
      ${label?`<span class="blind" title="${label==='BB'?'大盲':'小盲'}">${label}</span>`:''}
      ${rank?`<span class="rank">${rank}</span>`:''}
      ${flag?`<span class="seat-flag ${payout?'win':''}">${flag}${turn&&!root&&hand.turn_deadline_ms?'<time id="turn-clock"></time>':''}</span>`:''}
    </div>
    <div class="wager${mine?' my-wager':''}" data-bet="${i}" data-value="${bet}" data-slot="${j}" style="--x:${bx}%;--y:${by}%;--mx:${mbx}%;--my:${mby}%;--toward:${mx>50?'row-reverse':'row'}" title="${fmt(bet)} 筹码">
      ${wagerChips(bet,bb)}
    </div>`;
  }).join('');
  if(timeline)animateTable(stage,prior,frame,timeline,bb,seats,speed);
  else if(hand)drawPots(stage,frame,bb);
  if(!timeline&&!over&&priceSeat!==null&&seats[priceSeat]?.bet){
    table.querySelector('[data-player="'+priceSeat+'"]').classList.add('price-setter');
    table.querySelector('[data-bet="'+priceSeat+'"]').classList.add('price-setter');
  }
  if(over){
    const reveal=()=>{
      if(tableFrames.get(stage)===frame&&stage.isConnected)inspectShowdown(stage,hand,events);
    };
    // Live settlement gets a fresh render with its result panel after
    // trackTableMotion completes. Replays do not have that render pass.
    if(!root&&frame.moving)return true;
    if(frame.moving)frame.done.then(reveal);
    else if(root)reveal();
    else queueMicrotask(reveal);
  }
  return false;
}

// Each animation is tied to one transition. Removing the layer on a new
// snapshot cancels its flights without a timer able to mutate the next hand.
function animateTable(stage,prior,frame,timeline,bb,seats,speed) {
  const {hand}=frame;
  const layer=document.createElement('div');
  layer.className='flights';
  layer.setAttribute('aria-hidden','true');
  stage.append(layer);
  const center=stage.querySelector('.bank');
  const player=i=>stage.querySelector('[data-player="'+i+'"]');
  const wager=i=>stage.querySelector('[data-bet="'+i+'"]');
  const box=stage.getBoundingClientRect();
  const point=node=>{
    const r=node.getBoundingClientRect();
    return [r.x+r.width/2-box.x,r.y+r.height/2-box.y];
  };
  function hideUntil(node,delay) {
    if(node&&delay>0)node.animate([{opacity:0,visibility:'hidden'},{opacity:0,visibility:'hidden'}],{duration:delay});
  }
  function fly(from,to,html,kind,delay,duration,via=[],turn=false) {
    if(!from||!to||!html)return;
    const [x,y]=Array.isArray(from)?from:point(from),[tx,ty]=point(to);
    const holder=document.createElement('div');
    holder.className='flight';
    holder.dataset.kind=kind;
    holder.style.left=x+'px';holder.style.top=y+'px';
    holder.innerHTML=html;
    layer.append(holder);
    const t=(a,b,s=1)=>`translate(-50%,-50%) translate(${a-x}px,${b-y}px) scale(${s})`;
    const fold=kind==='fold',end=fold?.68:1;
    const frames=[{transform:t(x,y,.86)+(turn?' rotateY(90deg)':''),opacity:1}];
    if(via.length)for(const [a,b,k] of via)frames.push({transform:t(a,b),opacity:1,offset:k});
    else frames.push({transform:t((tx+x)/2,(ty+y)/2-6,1),opacity:1,offset:.5});
    frames.push({transform:t(x+end*(tx-x),y+end*(ty-y),fold?.58:1),opacity:fold?0:1});
    const anim=holder.animate(frames,{delay,duration,easing:'cubic-bezier(.28,.1,.32,.94)',fill:'backwards'});
    if(delay)hideUntil(holder,delay);
    anim.onfinish=()=>holder.remove();
    return anim;
  }
  // Use the pile itself, not the centre of a player's nameplate. Route
  // pay-outs past the left edge of the owner's hand. Keep simultaneous
  // transfers free of floating amounts as the piles converge at the bank.
  function transfer(from,to,v,kind,delay,duration){
    const incoming=to.classList.contains('stack');
    const anchor=incoming?to:from,other=incoming?from:to;
    const mine=anchor.closest('.mine')||anchor.classList.contains('my-wager');
    const [x,y]=point(anchor),[tx,ty]=point(other),via=[];
    const awarded=kind==='payout'&&hand.street==='finished'&&hand.seats.some(s=>s.rank);
    if(mine&&(other===center||other.classList.contains('pot-stop'))){
      const cards=stage.querySelector('.mine .hole')?.getBoundingClientRect();
      const edge=cards?cards.left-box.left-30:x;
      const rail=Math.min(x,edge);
      via.push([rail,y+(ty-y)*.24,.24],[rail,ty,.62]);
    }else if(awarded){
      // Keep the winning cards readable while the stacks are travelling.
      // The bank sits below the board in a finished hand. Approach the
      // top seats from the nearer side rather than across the board.
      const board=stage.querySelector('.board').getBoundingClientRect();
      const clearance=box.width<675?13:23;
      const bottom=board.bottom-box.y+clearance,top=board.top-box.y-clearance;
      if(y<=bottom){
        const right=x>box.width/2;
        const edge=right?board.right-box.x+clearance:board.left-box.x-clearance;
        if(y<top)via.push([edge,top,.34],[edge,Math.max(bottom,ty-6),.66]);
        else via.push([x,Math.max(bottom,ty-6),.38]);
      }
    }else if(anchor.classList.contains('stack')&&tx>x+12){
      // At left-hand seats the stack is on the outside of the table.
      // Round the seat instead of sweeping through the player's balance.
      const seat=anchor.parentElement.getBoundingClientRect();
      const edge=(ty<seat.top-box.y?seat.top-15:seat.bottom+15)-box.y;
      via.push([x,edge,.32],[x+(tx-x)*.57,edge,.68]);
    }
    if(incoming)via.reverse().forEach(v=>v[2]=1-v[2]);
    const single=kind!=='collect'&&kind!=='ante'&&(!awarded||frame.room===null);
    return fly(from,to,chips(v,2)+(single?'<b'+(mine?' class="own-transfer"':'')+'>'+esc(feltMoney(v,bb))+'</b>':''),
      kind,delay,duration,via);
  }
  function potTransfer(target,p,count,amount,kind,duration){
    center.insertAdjacentHTML('beforeend',potStop(p.index,count));
    const anchor=center.lastElementChild;
    const [from,to]=kind==='collect'?[target,anchor]:[anchor,target];
    const motion=transfer(from,to,amount,kind,at,duration);
    anchor.remove();
    const node=motion.effect.target;
    node.dataset.potIndex=p.index;
    node.dataset.amount=amount;
    if(kind==='payout')node.querySelector('b')?.prepend(potName(p.index)+' · ');
    return motion;
  }
  // Use a single ordered queue for both real flights and their launch
  // points. Animations can finish out of order after a tab switch or skip.
  const queue=[];
  const current=()=>tableFrames.get(stage)===frame&&layer.isConnected;
  function schedule(animation,apply){
    const item={apply,ready:false};
    queue.push(item);
    const run=()=>{
      if(!current())return;
      item.ready=true;
      while(queue[0]?.ready)queue.shift().apply();
    };
    if(animation)animation.finished.then(run,()=>{});
    else run();
  }
  let at=0;
  const landings=[],pause=205;
  const launch=apply=>schedule(at?layer.animate([],{duration:at}):null,apply);
  function describe(text){
    if(frame.room===null||hand.street!=='finished')return;
    const update=()=>{
      const line=el('settlement-step');
      if(current()&&line)line.textContent=text;
    };
    if(at)launch(update);else queueMicrotask(update);
  }
  const pot=stage.querySelector('.pot'),rows=seats.map((s,i)=>{
    const seat=player(i),flag=seat.querySelector('.seat-flag'),turn=seat.classList.contains('turn');
    if(flag)flag.hidden=true;
    seat.classList.remove('turn');
    const folded=prior?.hand.seats[i].state==='folded';
    seat.classList.toggle('folded',folded);
    // A later fold in a burst should not muck a player's cards early.
    let backs;
    if(!folded&&!seat.querySelector('.hole')){
      backs=document.createElement('div');
      backs.className='hole';
      backs.innerHTML=card('?')+card('?');
      seat.prepend(backs);
      seat.classList.add('dealt');
    }
    const label=document.createElement('span');
    label.className='seat-flag';
    seat.append(label);
    return {seat,flag,turn,backs,label,folded,action:prior?.last.get(i)?.kind,
      money:seat.querySelector('.seat-money'),pile:seat.querySelector('.stack'),front:wager(i)};
  });
  function dropBacks(row){
    if(!row.backs)return;
    row.backs.remove();
    row.seat.classList.remove('dealt');
    row.backs=null;
  }
  let displayed,priceSeat=prior?.priceSeat??null;
  function paint(view){
    const {stacks,bets,pot:total,bank,awards}=view;
    if(total!==displayed?.pot){
      pot.title=fmt(total)+' 筹码';
      const label=pot.querySelector('b');
      label.textContent=feltMoney(total,bb);
      label.classList.toggle('wide-value',label.textContent.length>6);
    }
    const divided=center.classList.contains('divided');
    if(bank!==displayed?.bank)center.title='已计入底池 '+fmt(bank);
    if(!drawPots(stage,frame,bb,view)&&(divided||bank!==displayed?.bank))center.innerHTML=chips(bank);
    rows.forEach((row,i)=>{
      const {seat,pile,front,label}=row;
      const stack=stacks[i],bet=bets[i],payout=awards[i];
      if(stack!==displayed?.stacks[i]){
        row.money.title=pile.title=fmt(stack)+' 筹码';
        row.money.textContent=feltMoney(stack,bb);
        row.money.classList.toggle('wide-value',row.money.textContent.length>6);
        pile.innerHTML=seatChips(stack);
      }
      if(bet!==displayed?.bets[i]){
        front.dataset.value=bet;
        front.title=fmt(bet)+' 筹码';
        front.innerHTML=wagerChips(bet,bb);
      }
      const text=payout?'分得 '+money(payout,bb):row.folded?'弃牌':!stack?'全压':seatAction(row.action);
      label.hidden=!text;
      if(label.textContent!==text)label.textContent=text;
      label.classList.toggle('win',!!payout);
      seat.classList.toggle('won',!!payout);
      seat.classList.toggle('folded',!!row.folded);
      seat.classList.toggle('price-setter',priceSeat===i);
      front.classList.toggle('price-setter',priceSeat===i&&bet>0);
    });
    displayed=view;
  }
  paint(timeline.start);
  function deal(){
    for(let k=0;k<2;k++)for(let j=1;j<=hand.seats.length;j++){
      const i=(hand.button+j)%hand.seats.length;
      const target=player(i)?.querySelectorAll('.hole .card')[k];
      if(!target)continue;
      const delay=at+12*(j+k*hand.seats.length);
      hideUntil(target,delay+143);
      fly(center,target,card('?'),'deal',delay,150);
    }
    at+=150+24*hand.seats.length;
  }
  const newBoard=stage.querySelectorAll('.board .card');
  let dealt=!!prior,showdownTime=null,exposeTime=null;
  // Only the server's final public snapshot can authorize a runout.
  // A short stack all-in alone does not close betting for deeper seats.
  const lockedStreet=hand.street==='finished'&&hand.board.length===5&&
    hand.seats.filter(s=>s.state!=='folded'&&s.rank&&s.cards?.length===2).length>=2
      ?({0:'flop',3:'turn',4:'river'})[hand.locked_board]:null;
  const runoutStart=timeline.steps.findIndex(step=>step.event.kind===lockedStreet);
  const runout=runoutStart>=0&&!timeline.steps.slice(runoutStart).some(({event})=>
    Object.hasOwn(actionsZh,event.kind));
  // All forced antes are posted together, before the live blinds.
  const antes=timeline.steps.filter(step=>step.event.kind==='ante');
  if(antes.length){
    const last=antes.at(-1);
    paint({...timeline.start,stacks:last.sent.stacks});
    const flights=antes.map(({event:e})=>transfer(rows[e.seat].pile,center,e.amount,'ante',0,150));
    schedule(flights.at(-1),()=>paint(last.arrived));
    at+=185;
  }
  for(const [index,{event:e,before,sent,arrived}] of timeline.steps.entries()){
    if(e.kind==='ante')continue;
    const i=e.seat,seat=player(i),front=wager(i);
    const blind=e.kind==='small_blind'||e.kind==='big_blind';
    if(!dealt&&!blind){deal();dealt=true;}
    if(runout&&index===runoutStart){
      exposeTime=at;
      describe('下注结束 · 公开底牌');
      at+=560;
    }
    const pocket=e.kind==='fold'&&seat.querySelector('.hole');
    const origin=pocket&&point(pocket),turn=!!(pocket&&pocket.querySelector('.face'));
    if(turn){
      pocket.animate([{rotate:'y 0deg'},{rotate:'y 90deg'}],{delay:at,duration:80});
      at+=80;
    }
    if(e.kind==='payout'||e.kind==='rake'){
      if(showdownTime===null){
        showdownTime=at;
        if(exposeTime===null&&hand.seats.some(s=>s.rank))describe('摊牌');
        at+=hand.seats.some(s=>s.rank)?(exposeTime===null?340:185):80;
      }else if(before.paying!==e.pot_index)at+=180;
      if(e.kind==='payout'&&hand.seats[i].rank){
        const five=showdownFive(hand.board,hand.seats[i]);
        if(five){
          const seat=hand.seats[i];
          describe(potName(e.pot_index??0)+' · '+seat.name+' · '+handName(seat.rank)+' · +'+money(e.amount,bb));
          launch(()=>highlightFive(stage,hand,i,five));
          at+=245;
        }
      }
    }
    launch(()=>{
      priceSeat=nextPriceSeat(priceSeat,e);
      if(e.kind==='collect'||['flop','turn','river'].includes(e.kind)){
        rows.forEach(row=>row.action=null);
      }else if(i!=null&&Object.hasOwn(actionsZh,e.kind)){
        rows[i].action=e.kind;
        if(e.kind==='fold'){
          rows[i].folded=true;
          dropBacks(rows[i]);
          if(pocket&&pocket.isConnected){
            pocket.hidden=true;
            seat.classList.remove('dealt');
          }
        }
      }
      paint(sent);
    });
    let flight;
    if(blind||['bet','raise','call'].includes(e.kind)){
      const duration=blind?130:250;
      flight=transfer(rows[i].pile,front,e.amount,e.kind,at,duration);
      at+=duration;
    }else if(e.kind==='fold'){
      fly(origin||seat,center,card('?')+card('?'),'fold',at,turn?225:185,[],turn);
      at+=turn?225:145;
    }else if(e.kind==='check'){
      // Without a chip flight, a check used to disappear in a batch of
      // bot actions. A brief double tap follows the same event clock.
      rows[i].label.animate([{translate:'0 0'},{translate:'0 -4px'},{translate:'0 0'},
        {translate:'0 -2px'},{translate:'0 0'}],{delay:at,duration:210});
      at+=210;
    }else if(e.kind==='return'){
      describe('退回无人跟注的 '+money(e.amount,bb));
      const back=Math.min(before.bets[i],e.amount);
      if(back)flight=transfer(front,rows[i].pile,back,'return',at,210);
      if(back<e.amount)flight=transfer(center,rows[i].pile,e.amount-back,'return',at,210);
      at+=210;
    }else if(e.kind==='collect'){
      describe('收池');
      const layout=splitPots(hand,before);
      if(layout&&!layout.unmatched){
        for(const p of layout.pots)p.stakes.forEach((amount,j)=>{
          if(amount)flight=potTransfer(wager(j),p,layout.pots.length,amount,'collect',225);
        });
      }else before.bets.forEach((amount,j)=>{
        if(amount)flight=transfer(wager(j),center,amount,'collect',at,225);
      });
      at+=225;
    }else if(['flop','turn','river'].includes(e.kind)){
      describe({flop:'翻牌',turn:'转牌',river:'河牌'}[e.kind]);
      for(const j of {flop:[0,1,2],turn:[3],river:[4]}[e.kind]){
        newBoard[j]?.animate([{visibility:'hidden',opacity:0,transform:'perspective(300px) rotateY(88deg) translateY(-14px)'},{visibility:'visible',opacity:1,transform:'none'}],
          {duration:175,delay:at,fill:'backwards',easing:'ease-out'});
        at+=53;
      }
      // The last card is still turning for 122 ms after the stagger.
      // Leave a beat to read the street before dealing the next one.
      at+=exposeTime===null?160:e.kind==='river'?355:510;
    }else if(e.kind==='payout'){
      const layout=splitPots(hand,sent),source=layout?.pots[e.pot_index];
      if(source?.eligible.includes(i)){
        flight=potTransfer(rows[i].pile,source,layout.pots.length,e.amount,'payout',350);
        at+=350;
      }else{
        flight=transfer(center,rows[i].pile,e.amount,'payout',at,280);
        at+=280;
      }
    }
    if(flight){
      schedule(flight,()=>paint(arrived));
      if(timeline.steps[index+1]?.event.kind==='collect'){
        landings.push(at);
        at+=pause;
      }else at+=blind?30:45;
    }
  }
  if(!dealt)deal();
  if(hand.street==='finished'){
    // The final rank and winning five must never spoil the next card.
    showdownTime??=at;
    exposeTime??=showdownTime;
    hand.seats.forEach((s,i)=>{
      const current=player(i);
      hideUntil(current?.querySelector('.rank'),showdownTime+125);
      const pocket=current?.querySelector('.hole');
      if(s.state!=='folded'&&s.rank&&s.cards?.length===2&&pocket?.querySelector('.back')){
        // Rotate independently of the portrait layout's translateX anchor.
        const flip=pocket.animate([{rotate:'y 0deg'},{rotate:'y 90deg'}],{duration:80,delay:exposeTime});
        flip.finished.then(()=>{
          if(pocket.isConnected)pocket.innerHTML=s.cards.map(card).join('');
        },()=>{});
        pocket.animate([{rotate:'y -90deg'},{rotate:'y 0deg'}],{duration:80,delay:exposeTime+80});
      }
    });
  }
  // Catch up to a burst of public actions without spending the player's
  // entire turn on old bets. Keep the relative order and timing intact.
  const motions=stage.getAnimations({subtree:true}).filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime));
  if(hand.street!=='finished'&&at>1000){
    // Preserve the brief final price on the felt even in a burst. Apply
    // the same clock to launches, landings, labels and board reveals.
    const fixed=pause*landings.length;
    const scale=Math.max(400,1000-fixed)/(at-fixed);
    const clock=t=>{
      const held=landings.reduce((n,start)=>n+Math.min(pause,Math.max(0,t-start)),0);
      return held+(t-held)*scale;
    };
    for(const a of motions){
      const {delay,duration}=a.effect.getTiming();
      if(typeof duration==='number')a.effect.updateTiming({delay:clock(delay),duration:clock(delay+duration)-clock(delay)});
    }
  }
  // Use one clock for flights, hidden cards, price changes and awards.
  // Changing the rate should keep each effect at its current position.
  if(speed!==1)for(const a of motions)a.playbackRate=speed;
  frame.setSpeed=rate=>{
    for(const a of motions)if(a.playState==='running')a.updatePlaybackRate(rate);
  };
  frame.finish=()=>{
    for(const a of motions)if(a.playState!=='idle'&&a.playState!=='finished')a.finish();
  };
  frame.moving=true;
  // Replays and practice can be stepped, rewound or replaced mid-flight.
  // The live page also manages its own action controls in trackTableMotion.
  const skip=()=>{
    if(document.hidden||motionPreference.matches)frame.finish();
  };
  motionPreference.addEventListener('change',skip);
  document.addEventListener('visibilitychange',skip);
  const release=()=>{
    motionPreference.removeEventListener('change',skip);
    document.removeEventListener('visibilitychange',skip);
    delete frame.cancel;
    delete frame.setSpeed;
    delete frame.finish;
  };
  frame.cancel=()=>{
    release();
    for(const a of motions)if(a.playState!=='finished')a.cancel();
  };
  const done=()=>{
    release();
    if(!current())return;
    frame.moving=false;
    // Restore the exact authoritative frame. This also handles an immediate
    // finish when the user enables reduced motion partway through a hand.
    paint({...timeline.steps.at(-1).arrived,stacks:seats.map(s=>s.stack)});
    if(hand.street==='finished'&&!drawPots(stage,frame,bb))center.replaceChildren();
    rows.forEach(({seat,flag,turn,label,backs},i)=>{
      if(backs){backs.remove();seat.classList.remove('dealt');}
      const folded=seat.querySelector('.hole[hidden]');
      if(folded){
        if(frame.room===null){folded.hidden=false;seat.classList.add('dealt');}
        else folded.remove();
      }
      seat.classList.toggle('turn',turn);
      seat.classList.toggle('folded',seats[i].state==='folded');
      if(hand.street==='finished'){
        flag?.remove();
        if(!hand.payouts?.[i]&&seats[i].state!=='folded')label.remove();
      }else{
        label.remove();
        if(flag)flag.hidden=false;
      }
    });
    layer.remove();
  };
  if(motions.length)frame.done=Promise.allSettled(motions.map(a=>a.finished)).then(done);
  else done();
}
