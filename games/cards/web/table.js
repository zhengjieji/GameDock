'use strict';
const $ = selector => document.querySelector(selector);
const game = document.documentElement.dataset.game;
const ddz = game === 'ddz';
const title = ddz ? '斗地主' : '十三水';
document.title = title + ' · GameDock';
const hub = window.GameHub;
const lobby = $('#lobby'), table = $('#table'), modal = $('dialog');
const here=document.createElement('button'), archive=document.createElement('button'), help=document.createElement('button');
here.textContent='牌桌';here.setAttribute('aria-current','page');
here.onclick=()=>$('#setup [name]')?.focus();
archive.textContent='战绩';archive.onclick=()=>hub.history();
help.textContent='?';help.setAttribute('aria-label','玩法');help.onclick=rules;
hub.mountHeader({host:$('header'),title,nav:[here,archive],tools:[help]});
const esc = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const sign = n => n>0?'+'+n:String(n);
const sizes = [3,5,5], labels = ['头墩','中墩','尾墩'];
const hash = new URLSearchParams(location.hash.slice(1));
let mode = 'solo', code = hub.room || hash.get('join') || '', listing = hash.get('listing');
let state, lastRender, pending=false, polling=false, remote=false, timer, until=0, revision=0;
let selected=new Set(), rows=[[],[],[]], backups=[], cursor=-1, gesture;
function alertUser(text){
  clearTimeout(timer);
  $('#notice').textContent=text;
  $('#notice').hidden=false;
  timer=setTimeout(()=>$('#notice').hidden=true,3000);
}
function button(id,text,kind='',disabled=false){
  return `<button type="button" class="${kind}" data-do="${id}" ${disabled?'disabled':''}>${text}</button>`;
}
function dialog(name,content,action){
  modal.innerHTML=`<h2 id="modal-title">${name}</h2>${content}<footer>${button('dismiss',action?'取消':'知道了')+ (action||'')}</footer>`;
  if(!modal.open) modal.showModal();
  updateWindow();
}
modal.addEventListener('close',updateWindow);
function updateWindow(){
  hub.setUpdateWindow?.(!remote&&!pending&&!modal.open&&!document.body.classList.contains('offline')&&
    (!state?!!$('#setup'):!state.round||!!state.score&&until>Date.now()+1500));
}
function rules(){
  dialog(title+'玩法',ddz?`<p>三人轮流叫 1 至 3 分，最高分者收下底牌先出。无人叫分就重新发牌。</p>
    <p>顺子至少五张，连对至少三对，飞机可带单张或对子。2 和王不能接入顺子、连对或飞机。四带二可带两张或两对。</p>
    <p>炸弹、王炸、春天和反春各翻一倍。农民共输赢，地主计双份。</p>`:
    `<p>头墩 3 张，中墩和尾墩各 5 张。尾墩不小于中墩，中墩不小于头墩。点牌再点目标墩，或直接拖入。选两张不同墩的牌可互换。</p>
    <p>逐家比牌，每墩 1 水。头墩三条 3 水，中墩葫芦 2 水。四条和同花顺在尾墩计 4、5 水，在中墩计 8、10 水。</p>
    <p>开启打枪时，三墩全胜翻倍，四人桌通杀三家算四倍。报特殊牌型后直接比特殊牌型，同型平局，不算打枪。</p>
    <details><summary>特殊牌型 · 从高到低</summary><p>至尊青龙 52、一条龙 26、十二皇族 24、三同花顺 20、三分天下 20、全大 10、全小 10、凑一色 10、四套三条 8、五对三条 6、六对半 4、三同花 3、三顺子 3。</p></details>`);
}
async function request(path,data){
  const response=await fetch(path,{cache:'no-store',headers:{'Content-Type':'application/json','X-Page-Session':hub.revision},
    ...(data?{method:'POST',body:JSON.stringify(data)}:{}),signal:AbortSignal.timeout(10000)});
  const value=await response.json();
  if(!response.ok)throw Object.assign(Error(value.error||'连接中断'),{status:response.status});
  return value;
}
function area(playing){
  $('header').hidden=playing;
  table.hidden=!playing;lobby.hidden=playing;
  (playing?lobby:table).replaceChildren();
  document.body.classList.toggle('playing',playing);
}
const choices={capacity:ddz?3:4,seconds:ddz?30:90,special:true,shooting:true,listed:true};
let joinCode=code;
// Keep unfinished setup on reload. An invite always takes precedence.
const setupKey=game+'.setup';
function restoreSetup(){
  if(code||hub.guest)return 'join';
  try{
    const saved=JSON.parse(sessionStorage.getItem(setupKey));
    if(!saved||!['solo','create','join'].includes(saved.mode))return 'solo';
    if(!ddz&&[2,3,4].includes(saved.capacity))choices.capacity=saved.capacity;
    if([0,15,30,60,90,120].includes(saved.seconds))choices.seconds=saved.seconds;
    for(const key of ['special','shooting','listed'])if(typeof saved[key]==='boolean')choices[key]=saved[key];
    if(/^[a-z0-9]{1,6}$/i.test(saved.joinCode||''))joinCode=saved.joinCode;
    return saved.mode;
  }catch{return 'solo';}
}
function rememberSetup(){
  if(!hub.guest)try{sessionStorage.setItem(setupKey,JSON.stringify({...choices,mode,joinCode}));}catch{}
}
function preview(room){
  if(!room&&mode==='join')return `<div class="topic joining"><strong>${title}</strong><span>${esc(hub.name)}</span></div>`;
  const {capacity:n,seconds}=room||choices;
  function seat(offset){
    const player=room?.players[(room.me+offset)%n];
    const name=player?.name||(!room&&mode==='solo'?'Bot '+offset:'');
    return `<div class="peer ${name?'':'open'}"><i></i><span>${esc(name||'空位')}</span></div>`;
  }
  return `${n===3?'<div></div>':seat(n/2)}
    <div class="pairs">${n>2?seat(1):'<div></div>'}
      <div class="topic"><strong>${title}</strong><small>${n} 人 · ${seconds?seconds+' 秒':'不限时'}</small></div>
      ${n>2?seat(n-1):'<div></div>'}</div>
    <b class="me">${esc(room?.players[room.me].name||hub.name)}</b>`;
}
function portal(body,room){
  lobby.innerHTML=`<section class="portal"><aside class="preview" aria-hidden="true">${preview(room)}</aside><div class="panel">${body}</div></section>`;
  updateWindow();
}
function setup(tab){
  area(false);mode=tab;
  rememberSetup();
  const join=mode==='join';
  const options=(list,current)=>list.map(([n,label])=>`<option value="${n}" ${n===current?'selected':''}>${label}</option>`).join('');
  const toggle=(name,label)=>`<label class="check">${label}<input name="${name}" type="checkbox" ${choices[name]?'checked':''}></label>`;
  portal(`${hub.guest?'<h1 class="line head">加入房间</h1>':`<div class="tabs">${[['solo','人机对战'],['create','创建房间'],['join','加入房间']].map(([k,n])=>`<button type="button" data-do="${k}" aria-pressed="${k===tab}">${n}</button>`).join('')}</div>`}
    <form id="setup"><div class="fields">
    ${join?`<label>房间号<input name="code" required maxlength="6" minlength="6" pattern="[A-Za-z0-9]{6}" placeholder="输入 6 位房间号" autocomplete="off" value="${esc(joinCode)}" ${hub.guest?'readonly':''}></label>`:
    `<label>人数${ddz?'<strong>3 人</strong>':`<select name="capacity">${options([2,3,4].map(n=>[n,n+' 人']),choices.capacity)}</select>`}</label>
     <label>${ddz?'出牌时间':'摆牌时间'}<select name="seconds">${options([0,15,30,60,90,120].map(n=>[n,n?n+' 秒':'不限时']),choices.seconds)}</select></label>
     ${ddz?'':`<div class="toggles">${toggle('special','特殊牌型')}${toggle('shooting','打枪')}</div>`}
     ${mode==='create'?toggle('listed','在大厅公开'):''}`}
    </div><button class="primary" type="submit">${join?'加入房间':mode==='solo'?'开始对战':'创建房间'}</button></form>`);
}
lobby.addEventListener('input',({target})=>{
  if(!target.closest('#setup'))return;
  if(target.name==='code'){joinCode=target.value;return rememberSetup();}
  if(!Object.hasOwn(choices,target.name))return;
  choices[target.name]=target.type==='checkbox'?target.checked:Number(target.value);
  rememberSetup();
  $('.preview').innerHTML=preview();
});
window.addEventListener('gamedock:profile',()=>{
  if($('#setup'))$('.preview').innerHTML=preview();
});
lobby.addEventListener('submit',event=>{
  event.preventDefault();
  const form=new FormData(event.target);
  if(mode==='join'){
    const input=String(form.get('code')).trim().toUpperCase();
    return send('join',{code:input,...(listing&&code===input?{listing}:{})});
  }
  const capacity=ddz?3:Number(form.get('capacity'));
  send('create',{capacity,bots:mode==='solo'?capacity-1:0,seconds:Number(form.get('seconds')),
    special:form.has('special'),shooting:form.has('shooting'),listed:form.has('listed')});
});
function waiting(v){
  area(false);
  const host=v.players[v.me].host;
  portal(`<div class="line head"><h1>${button('copy',esc(v.code),'link room-code')}</h1>${button('leave','离开','link')}</div>
    <div class="list roster"><small>${v.capacity} 人 · ${v.seconds?v.seconds+' 秒':'不限时'}${!ddz? (v.rules.special?' · 特殊牌型':'')+(v.rules.shooting?' · 打枪':''):''}</small>
    ${Array.from({length:v.capacity},(_,i)=>{
      const p=v.players[i];
      return `<div class="line"><span>${p?esc(p.name)+(i===v.me?'（我）':''):'空位'}</span>${!p?'':p.host?'<small>房主</small>':host?button('kick-'+i,'移出','link'):p.online?'':'离线'}</div>`;
    }).join('')}
    ${host&&!hub.guest?`<label class="check">在大厅公开<input type="checkbox" id="listed" ${v.listed?'checked':''}></label>`:''}</div>
    <footer>${!hub.guest&&v.players.length<v.capacity?button('invite','邀请好友'):''}${host?button('start',v.players.length<v.capacity?'补齐电脑并开始':'开始对局','primary'):'等待房主开始'}</footer>
    `,v);
}
function clean(){
  selected.clear();rows=[[],[],[]];backups=[];gesture=null;cursor=-1;
}
function accept(v){
  if(!v.active){
    state=null;lastRender=null;code='';joinCode='';listing=null;clean();modal.close();
    if(hub.guest){
      // Clear the cards and clock before the account page starts loading.
      area(false);
      return hub.account();
    }
    setup('solo');
    try{sessionStorage.removeItem(setupKey);}catch{}
    return;
  }
  const key=JSON.stringify([v.id,v.number,v.step,v.players,v.score,v.listed,!!v.round]);
  if(!state)try{sessionStorage.removeItem(setupKey);}catch{}
  state=v;until=Date.now()+v.remaining;
  if(lastRender===key)return;
  lastRender=key;
  if(!v.round)return waiting(v);
  const identity=v.id+'-'+v.number;
  if(table.dataset.round!==identity){
    clean();table.dataset.round=identity;modal.close();
    if(!ddz&&!v.score&&!v.round.submitted[v.me]){
      try{
        const draft=JSON.parse(sessionStorage.getItem(game+'.draft'));
        if(draft?.id===identity){
          const restored=draft.rows.map(row=>row.map(index=>v.round.hand[index]));
          if(restored.length===3 && restored.every((r,i)=>r.length<=sizes[i]) &&
             restored.flat().every(Number.isInteger) && new Set(restored.flat()).size===restored.flat().length)rows=restored;
        }
      }catch{}
    }
    if(v.round.redeals)alertUser('无人叫分，已重新发牌');
  }
  if(!ddz && v.round.mine)rows=structuredClone(v.round.mine);
  if(!ddz && (v.score||v.round.submitted[v.me])){selected.clear();try{sessionStorage.removeItem(game+'.draft');}catch{}}
  if(ddz && (v.round.actor!==v.me || !v.round.hand?.every(Number.isInteger) ||
    [...selected].some(c=>!v.round.hand.includes(c))))selected.clear();
  if(v.score && modal.open && !modal.querySelector('[data-do=quit]'))modal.close();
  area(true);draw();
}
async function send(op,params={}){
  if(pending)return;
  pending=true;revision++;updateWindow();
  try{
    const v=await request('/api/'+op,{code,id:state?.id,number:state?.number,step:state?.step,...params});
    if(op==='hint'){
      selected=new Set(v.cards||[]);mark();
      if(v.pass)$('#table [data-do=pass]')?.classList.add('active');
    }else{
      if(op==='play')selected.clear();
      if(op==='create'||op==='join'){code=v.code;listing=null;history.replaceState(null,'',location.pathname);}
      accept(v);
    }
  }catch(e){
    if(!state&&['join','create'].includes(op)&&(!e.status||e.status>=500||e.status===409)){
      // A lost reply can leave the seat committed. Never repeat a create.
      try{if(await resumeSeat())return;}catch{}
    }
    if(state&&e.status===409)setTimeout(poll,0);
    alertUser(e.status?e.message:'连接中断，请稍后重试');
    if(!state)setup(mode);
    if(state && op==='listed')waiting(state);
  }finally{pending=false;revision++;updateWindow();}
}
async function poll(){
  if(!state || pending || polling || remote || gesture)return;
  const ticket=revision;
  polling=true;
  try{
    const value=await request('/api/state',{code});
    if(ticket===revision && !gesture)accept(value);
    document.body.classList.remove('offline');
  }catch(e){
    if(ticket!==revision)return;
    if([403,404].includes(e.status)){accept({active:false});alertUser(e.message);}
    else document.body.classList.add('offline');
  }finally{polling=false;updateWindow();}
}
setInterval(poll,550);
window.addEventListener('online',poll);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)poll();});
const rank=c=>c===53?'大王':c===52?'小王':['2','3','4','5','6','7','8','9','10','J','Q','K','A'][Math.floor(c/4)];
const suit=c=>c>=52?'':['♠','♥','♣','♦'][c%4];
// Use the same outlines and optical centre on all platforms, including mobile.
const pips=[
  'M16 1C13 6 2 12 2 19a7 7 0 0 0 12 5q0 4-4 7h12q-4-3-4-7a7 7 0 0 0 12-5C30 12 19 6 16 1Z',
  'M16 30C12 26 1 18 1 11a8 8 0 0 1 15-4 8 8 0 0 1 15 4c0 7-11 15-15 19Z',
  'M16 1a7.5 7.5 0 0 1 5.5 12.5A7.5 7.5 0 1 1 18 25q0 3 4 6H10q4-3 4-6a7.5 7.5 0 1 1-3.5-11.5A7.5 7.5 0 0 1 16 1Z',
  'M16 0 28 16 16 32 4 16Z'
];
// A vertical text run can measure zero on systems without vertical font
// metrics. Draw the two rank marks on the same grid as the suit symbols.
function rankMark(c){
  if(c<52)return `<b>${rank(c)}</b>`;
  const first=c===53?'M2 7H18M10 2C10 11 8 15 2 18M10 7Q12 15 18 18':
    'M10 2V16.5Q10 18 8.5 18H7M5 7Q4 12 2 14M15 7Q17 11 18 14';
  return `<b><svg viewBox="0 0 20 42" role="img" aria-label="${rank(c)}">
    <path fill="none" stroke="currentColor" stroke-width="2.9" stroke-linecap="square"
      d="${first}M3 25H17M4 32H16M2 39H18M10 25V39"/></svg></b>`;
}
function card(c,active=false){
  const joker=c>=52,red=joker?c===53:c%2;
  const face=joker?`<svg viewBox="0 0 44 44" aria-hidden="true"><path d="M6 11Q17 10 22 24Q24 12 38 11L34 30H10Z"/><path d="M13 33H31" stroke-width="4" stroke-linecap="round" stroke="currentColor"/><circle cx="5" cy="9" r="3"/><circle cx="39" cy="9" r="3"/><path d="M22 4L29 13L22 20L15 13Z"/></svg>`
    :`<svg class="suit" viewBox="0 0 32 32" role="img" aria-label="${suit(c)}"><path d="${pips[c%4]}"/></svg>`;
  const tag=active?'button':'div';
  return `<${tag} ${active?`data-card="${c}" aria-label="${rank(c)+suit(c)}" aria-pressed="${selected.has(c)}"`:''} class="card ${red?'red':''} ${joker?'joker':''}">${rankMark(c)}${face}</${tag}>`;
}
function pile(cards,cls='',active=false){
  return `<div class="pile ${cls}">${cards.map(c=>card(c,active)).join('')}</div>`;
}
function tools(){
  const v=state;
  return `<div class="rail"><div><strong>${title}</strong><span>第 ${v.number} 局</span>${!v.solo&&!remote?`<span>${esc(v.code)}</span>`:''}</div>
    <div>${!remote&&!v.score?button('auto',v.players[v.me].autoplay?'取消托管':'AI 托管',v.players[v.me].autoplay?'active':''):''}
    ${button('rules','玩法')}${button(remote?'back':'leave',remote?'返回战绩':'离开')}</div></div>`;
}
function countdown(){
  if(state?.score)updateWindow();
  const clock=$('#clock');
  if(clock){
    const secs=Math.max(0,Math.ceil((until-Date.now())/1000));
    clock.textContent=state.score?secs+' 秒后开局':secs+' 秒';
    clock.classList.toggle('low',secs<=5);
  }
}
setInterval(countdown,200);
function seat(i,cls){
  const v=state,r=v.round,p=v.players[i];
  const mine=v.me===i;
  const role=r.lord===null?'':r.lord===i?'地主':'农民';
  const status=!p.online?'离线':ddz?role:r.submitted[i]?'已提交':'摆牌中';
  return `<div class="seat ${cls} ${ddz&&r.actor===i?'acting':''}">${ddz&&!mine?'<div class="fan"><i></i><i></i></div>':''}<strong>${mine?'我':esc(p.name)}</strong>${status?`<span class="${ddz&&r.lord===i?'gold':''}">${status}</span>`:''}
    ${p.autoplay&&!mine?'<small>托管</small>':''}${ddz?`<b class="${r.counts[i]<3?'gold':''}">${r.counts[i]} 张</b>`:''}</div>`;
}
function describe(e){
  if(!e)return '';
  if('bid' in e)return e.bid?e.bid+' 分':'不叫';
  if(e.pass)return '不出';
  return pile(e.cards,'played')+`<small>${e.kind}</small>`;
}
function landlord(){
  const v=state,r=v.round,i=v.me,playing=r.lord!==null;
  const mine=i===r.actor && !v.players[i].autoplay;
  const event=j=>{
    const e=r.events.slice(-2).findLast(m=>m.seat===j);
    return e && (playing===!('bid' in e))?describe(e):'';
  };
  const recent=r.events.slice(-2).filter(e=>e.cards).at(-1);
  const play=button('pass','不出','',!mine||!r.pass)+button('hint','提示','',!mine)+button('play','出牌','golden',!mine||!selected.size);
  const bid=[0,1,2,3].map(n=>button('bid-'+n,n?n+' 分':'不叫',n===3?'golden':'',!mine||!!n&&r.bid>=n)).join('');
  return `<div class="felt"></div><div class="bottom">${playing?pile(r.bottom):'<div class="backs"><i></i><i></i><i></i></div>'}
    <div>${playing?`底分 ${r.bid}　× ${r.multiplier}`:'叫地主'}</div></div>
    ${seat((i+1)%3,'east')+seat((i+2)%3,'west')+seat(i,'south')}
    <div class="trick">${[2,1,0].map((d,k)=>`<div class="move ${['west','east','south'][k]} ${recent?.seat===(i+d)%3?'lead':''}">${event((i+d)%3)}</div>`).join('')}</div>
    <div class="commands">${v.seconds?'<span id="clock"></span>':''}${playing?play:bid}</div>
    <div class="hand">${pile(r.hand,'own',true)}</div>`;
}
// Mirror Rust's (category, ranks, kickers) order for instant draft feedback.
// The server validates the full layout again when a player submits it.
function strength(cards){
  const counts=new Map();
  for(const c of cards){
    const r=(c>>2)+2;
    counts.set(r,(counts.get(r)||0)+1);
  }
  const ranks=[...counts.keys()].sort((a,b)=>counts.get(b)-counts.get(a)||b-a);
  const a=counts.get(ranks[0]),b=counts.get(ranks[1]);
  const flush=cards.length===5&&cards.every(c=>c%4===cards[0]%4);
  const wheel=ranks.join()==='14,5,4,3,2';
  const run=ranks.length===5&&(wheel||ranks[0]-ranks[4]===4);
  const type=flush&&run?8:a===4?7:a===3&&b===2?6:flush?5:run?4:a===3?3:a===2&&b===2?2:a===2?1:0;
  const key=run?[wheel?5:ranks[0]]:ranks;
  let value=type;
  for(let i=0;i<5;i++)value=16*value+(key[i]||0);
  return {value,name:['高牌','一对','两对','三条','顺子','同花','葫芦','四条','同花顺'][type]};
}
function choiceIndex(options){
  return options.findIndex(layout=>layout.every((row,i)=>row.every(c=>rows[i].includes(c))));
}
function alternatives(options,active){
  if(options.length<2)return '';
  return `<div class="alternatives" role="group" aria-label="摆牌方案">${options.map((layout,i)=>
    `<button type="button" data-do="choice-${i}" aria-pressed="${active===i}">
      ${layout.map(row=>`<span><small>${strength(row).name}</small><b>${row.map(rank).join(' ')}</b></span>`).join('')}
    </button>`).join('')}</div>`;
}
function locationOf(card){return rows.findIndex(row=>row.includes(card));}
function arrange(){
  const v=state,r=v.round,locked=r.submitted[v.me]||v.players[v.me].autoplay;
  const free=r.hand.filter(c=>locationOf(c)<0);
  const active=choiceIndex(r.choices);
  const hands=rows.map((row,i)=>row.length===sizes[i]?strength(row):null);
  const foul=locked?-1:hands.findIndex((h,i)=>h&&hands[i+1]&&h.value>hands[i+1].value);
  const warning=foul<0?'':`<div class="foul" role="status">倒水 · ${labels[foul]}大于${labels[foul+1]}</div>`;
  const opponents=v.players.map((_,i)=>i===v.me?'':seat(i,'')).join('');
  const lanes=rows.map((row,i)=>`<section class="lane" data-row="${i}">
    <div><strong>${labels[i]}</strong><span>${r.labels?.[i]||hands[i]?.name||''}</span></div>
    <div class="slots">${row.map(c=>card(c,!locked)).join('')}${'<i class="slot"></i>'.repeat(sizes[i]-row.length)}</div>
    </section>`).join('');
  return `<div class="opponents">${opponents}</div>
    <div class="lanes">${lanes}</div>${warning}
    <div class="commands">${v.seconds?'<span id="clock"></span>':''}
    ${locked?`<strong>${r.declared?'已报'+esc(r.special):r.submitted[v.me]?'已提交，等待其他玩家':'托管中'}</strong>`:
    button('undo','撤销','',!backups.length)+button('reset','重摆','',free.length===13)+button('arrange',active<0?'自动摆牌':'换一种', '',active>=0&&r.choices.length<2)+
    (r.special?button('special','报'+esc(r.special)):'')+button('submit','提交','golden',free.length>0||foul>=0)}</div>
    <div class="hand" data-row="-1">${free.length?pile(free,'own',!locked):!locked?alternatives(r.choices,active):''}
    ${!locked&&[...selected].some(c=>locationOf(c)>=0)?`<div class="swap">${button('take','收回')}${button('swap','互换','',selected.size!==2||new Set([...selected].map(locationOf)).size!==2)}</div>`:''}</div>`;
}
function scoreLine(v,i,remaining){
  const name=esc(v.names[i])+(i===v.me?'（我）':'');
  if(remaining!==undefined)return `<div class="player-name"><strong>${name}</strong><small>${remaining} 张</small></div>`;
  return `<div class="player-name"><strong>${name}</strong>
    <span class="${v.score[i]>0?'gold':''}">${sign(v.score[i])}${ddz?' 分':' 水'}</span>${v.totals?`<small>累计 ${sign(v.totals[i])}</small>`:''}</div>`;
}
function finished(v=state){
  const r=v.round;
  const next=remote?'':`<div id="clock"></div>`;
  if(!ddz){
    const rows=r.layouts.map((layout,j)=>{
      const labels=layout.special?`<small class="hand-label special">${esc(layout.special)}</small>`
        :layout.labels.map(label=>`<small class="hand-label">${esc(label)}</small>`).join('');
      return `<div class="result-line">${scoreLine(v,j)}${layout.rows.map(row=>pile(row,'mini')).join('')}${labels}</div>`;
    }).join('');
    return `<div class="results">${rows}</div><div class="foot">${button('details','计分明细')}${next}</div>`;
  }
  if(cursor<0)cursor=r.events.length;
  const hands=r.hands.map(h=>[...h]);
  for(const e of r.events.slice(cursor)) if(e.cards)hands[e.seat].push(...e.cards);
  const bidding=cursor<r.events.filter(e=>'bid' in e).length;
  if(bidding)hands[r.lord]=hands[r.lord].filter(c=>!r.bottom.includes(c));
  const e=r.events[cursor-1];
  const ending=cursor===r.events.length;
  const outcome=(r.winner===r.lord?'地主胜':'农民胜')+(r.spring?(r.winner===r.lord?' · 春天':' · 反春'):'');
  const order=c=>c>=52?c+8:c<4?c+52:c;
  const line=hands.map((h,j)=>`<div class="result-line ${e?.seat===j?'current':''}">${scoreLine(v,j,ending?undefined:h.length)}
    <small>${bidding?'':j===r.lord?'地主':'农民'}</small>
    ${h.length?pile(h.sort((a,b)=>order(b)-order(a)),'mini'):'<strong>已出完</strong>'}</div>`).join('');
  const action=e?`<span>${esc(v.names[e.seat])}</span> ${describe(e)}`:'发牌';
  return `<div class="results ddz">${line}</div>
    <div class="frame">${ending?`<strong class="gold">${outcome}　${r.bid} 分 × ${r.multiplier}</strong>`:''}${action}</div>
    <div class="foot">${button('first','开局','',cursor===0)}${button('prev','上一步','',cursor===0)}<span>${cursor} / ${r.events.length}</span>${button('next','下一步','',ending)}${button('last','结算','',ending)}${next}</div>`;
}
function draw(){
  const v=state;
  table.innerHTML=tools()+(v.score?finished():ddz?landlord():arrange());
  countdown();
  updateWindow();
}
function details(seat=state.me){
  const v=state,r=v.round;
  const perspective=`<select aria-label="查看玩家">${v.names.map((name,i)=>
    `<option value="${i}" ${i===seat?'selected':''}>${esc(name)}${i===v.me?'（我）':''}</option>`).join('')}</select>`;
  const content=r.matches.filter(m=>m.a===seat||m.b===seat).map(m=>{
    const d=m.a===seat?1:-1,j=m.a===seat?m.b:m.a;
    const cells=m.points.map(p=>`<td>${sign(p*d)}</td>`).join('');
    const special=[r.layouts[seat].special,r.layouts[j].special].filter(Boolean).join(' / ');
    const factor=m.factor===4?'全垒打 ×4':m.factor===2?'打枪 ×2':'';
    return `<tr class="breakdown"><th scope="row">${esc(v.names[j])}${factor?`<small>${factor}</small>`:''}</th>
      ${m.special?`<td colspan="3">${esc(special)}</td>`:cells}<td>${sign(m.total*d)}</td></tr>`;
  }).join('');
  dialog('计分明细',`<div class="line tally">${perspective}<strong>${sign(v.score[seat])} 水</strong></div>
    <table class="water"><thead><tr><th>对手</th><th>头墩</th><th>中墩</th><th>尾墩</th><th>得水</th></tr></thead><tbody>${content}</tbody></table>`);
  modal.querySelector('select').onchange=e=>{details(Number(e.target.value));modal.querySelector('select').focus();};
}
function mark(){
  table.querySelectorAll('[data-card]').forEach(el=>el.setAttribute('aria-pressed',String(selected.has(Number(el.dataset.card)))));
  if(ddz){
    $('#table [data-do=pass]')?.classList.remove('active');
    const play=$('[data-do=play]');
    if(play)play.disabled=!selected.size||state.me!==state.round.actor||state.players[state.me].autoplay;
  }else{
    const swap=selected.size===2;
    for(const b of table.querySelectorAll('[data-do=swap]'))b.disabled=!swap;
  }
}
function saveDraft(){
  if(ddz||!state||state.score||state.round.submitted[state.me])return;
  // Keep the user's in-progress layout as offsets, never the underlying deck.
  const offsets=rows.map(row=>row.map(c=>state.round.hand.indexOf(c)));
  try{sessionStorage.setItem(game+'.draft',JSON.stringify({id:table.dataset.round,rows:offsets}));}catch{}
}
function edit(next){
  backups.push(rows);
  if(backups.length>64)backups.shift();
  rows=next;selected.clear();saveDraft();draw();
}
function move(target){
  if(!selected.size)return;
  const out=rows.map(r=>r.filter(c=>!selected.has(c)));
  if(target>=0){
    if(out[target].length+selected.size>sizes[target])return alertUser('这一墩放不下这些牌');
    out[target].push(...selected);out[target].sort((a,b)=>b-a);
  }
  edit(out);
}
function swap(){
  if(selected.size!==2)return;
  const [a,b]=selected;
  if(locationOf(a)===locationOf(b))return alertUser('请从不同位置各选一张牌');
  edit(rows.map(r=>r.map(c=>c===a?b:c===b?a:c).sort((x,y)=>y-x)));
}
table.addEventListener('pointerdown',e=>{
  if(e.button!==0 || gesture || pending)return;
  const el=e.target.closest('[data-card]');
  if(!el)return;
  e.preventDefault();
  const id=Number(el.dataset.card);
  gesture={pointer:e.pointerId,first:id,base:new Set(selected),x:e.clientX,y:e.clientY,source:locationOf(id)};
  // Keep the trailing click on the original card. Capturing it on the
  // table would turn a completed mouse drag into a click on empty felt.
  el.setPointerCapture(e.pointerId);
  if(selected.has(id))selected.delete(id);else selected.add(id);
  mark();
});
table.addEventListener('pointermove',e=>{
  if(!gesture||gesture.pointer!==e.pointerId)return;
  const g=gesture;
  if(Math.hypot(e.clientX-g.x,e.clientY-g.y)<5&&!g.moved)return;
  g.moved=true;
  const dest=document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-row]');
  const to=dest?Number(dest.dataset.row):null;
  table.querySelectorAll('.target').forEach(el=>el.classList.remove('target'));
  if(!ddz && dest && to!==g.source){
    dest.classList.add('target');
    selected=new Set(g.base);selected.add(g.first);
  }else{
    const elems=Array.from(table.querySelectorAll('[data-card]')).filter(c=>locationOf(Number(c.dataset.card))===g.source);
    const a=elems.findIndex(c=>Number(c.dataset.card)===g.first);
    let b=elems.findLastIndex(el=>el.getBoundingClientRect().left<=e.clientX);
    b=Math.max(0,b);
    selected=new Set(g.base);
    for(const el of elems.slice(Math.min(a,b),Math.max(a,b)+1)){
      const c=Number(el.dataset.card);
      if(g.base.has(g.first))selected.delete(c);else selected.add(c);
    }
  }
  mark();
});
table.addEventListener('pointerup',e=>{
  if(!gesture||gesture.pointer!==e.pointerId)return;
  const g=gesture;gesture=null;
  if(!ddz){
    const target=document.elementFromPoint(e.clientX,e.clientY);
    const dest=target?.closest('[data-row]');
    if(g.moved && dest && Number(dest.dataset.row)!==g.source){
      const row=Number(dest.dataset.row), other=target?.closest('[data-card]');
      if(row>=0 && rows[row].length===sizes[row] && selected.size===1 && other){
        selected.add(Number(other.dataset.card));swap();
      }else move(row);
    }
    draw();
  }
});
table.addEventListener('lostpointercapture',()=>{
  if(gesture){selected=gesture.base;gesture=null;draw();}
});
table.addEventListener('click',e=>{
  const card=e.target.closest('[data-card]');
  if(card && e.detail===0){
    const c=Number(card.dataset.card);
    if(selected.has(c))selected.delete(c);else selected.add(c);
    mark();if(!ddz)draw();
  }
  if(card || e.target.closest('button') || !state || state.score)return;
  const lane=e.target.closest('[data-row]');
  if(!ddz && lane && selected.size)return move(Number(lane.dataset.row));
  selected.clear();if(ddz)mark();else draw();
});
document.addEventListener('keydown',e=>{
  if(!modal.open && e.key==='Escape' && selected.size){selected.clear();draw();}
  if(ddz&&state?.score&&!modal.open&&!e.altKey&&!e.metaKey&&!e.ctrlKey){
    const at={ArrowLeft:cursor-1,ArrowRight:cursor+1,Home:0,End:state.round.events.length}[e.key];
    if(Number.isInteger(at)){e.preventDefault();cursor=Math.max(0,Math.min(state.round.events.length,at));draw();}
  }
});
document.addEventListener('change',e=>{if(e.target.id==='listed')send('listed',{enabled:e.target.checked});});
document.addEventListener('click',async event=>{
  const op=event.target.closest('[data-do]')?.dataset.do;
  if(!op||pending)return;
  if(['join','solo','create'].includes(op))return setup(op);
  if(op==='dismiss')return modal.close();
  if(op==='rules')return rules();
  if(op==='back')return hub.history();
  if(op==='retry')return init();
  if(op==='details')return details();
  if(op==='copy'){
    try{await navigator.clipboard.writeText(code);alertUser('房间号已复制');}
    catch{dialog('房间号',`<input readonly value="${esc(code)}">`);modal.querySelector('input').select();}
    return;
  }
  if(op==='invite'){
    try{
      const link=await hub.invite(code);
      try{await navigator.clipboard.writeText(link);alertUser('邀请链接已复制');}
      catch{dialog('邀请好友',`<input readonly value="${esc(link)}">`);modal.querySelector('input').select();}
    }catch(e){alertUser(e.message);}
    return;
  }
  const v=state;
  if(op==='leave')return dialog('离开房间？',v.round&&!v.score&&!v.solo?'<p>离开后将由电脑代打本局。</p>':'',button('quit','离开','primary'));
  if(op==='quit'){modal.close();return send('leave');}
  if(op.startsWith('kick-')){
    const i=Number(op.slice(5));
    dialog('移出玩家？',`<p>${esc(v.players[i].name)} 将无法重新加入本房间。</p>`,button('remove','移出','primary'));
    const p=v.players[i],version=v.players.map(p=>p.player).join('/');
    modal.querySelector('[data-do=remove]').onclick=()=>{
      modal.close();
      if(state.players.map(p=>p.player).join('/')===version)send('kick',{seat:i,player:p.player});
    };
    return;
  }
  if(op==='start')return send('start');
  if(op==='auto')return send('autoplay',{enabled:!v.players[v.me].autoplay});
  if(op==='hint')return send('hint');
  if(op==='pass')return send('play',{pass:true});
  if(op==='play')return send('play',{cards:[...selected]});
  if(op.startsWith('bid-'))return send('play',{bid:Number(op.slice(4))});
  if(op==='first'||op==='last'){cursor=op==='first'?0:v.round.events.length;return draw();}
  if(op==='prev'||op==='next'){cursor+=op==='prev'?-1:1;return draw();}
  if(op==='arrange'||op.startsWith('choice-')){
    const choices=v.round.choices,active=choiceIndex(choices);
    const i=op==='arrange'?(active+1)%choices.length:Number(op.slice(7));
    if(i!==active&&choices[i])edit(structuredClone(choices[i]));
    return;
  }
  if(op==='reset')return edit([[],[],[]]);
  if(op==='undo'&&backups.length){rows=backups.pop();selected.clear();saveDraft();return draw();}
  if(op==='swap')return swap();
  if(op==='take')return move(-1);
  if(op==='submit')return send('play',{rows});
  if(op==='special'){
    const witness=v.round.special_rows;
    const sample=witness?'<div class="witness">'+witness.map(cards=>pile(cards)).join('')+'</div>':'';
    dialog('报'+esc(v.round.special)+'？',sample,button('declare','确认报牌','primary'));
    const number=v.number;
    modal.querySelector('[data-do=declare]').onclick=()=>{
      modal.close();
      if(number===state.number)send('play',{special:true});
    };
  }
});
async function resumeSeat(){
  const active=await request('/api/platform/resume');
  if(!active.active)return false;
  if(code&&active.code!==code)alertUser('你已在另一间房，已为你恢复座位');
  const restored=await request('/api/state',{code:active.code});
  code=active.code;listing=null;
  history.replaceState(null,'',location.pathname);
  accept(restored);
  return true;
}
async function init(){
  const id=hash.get('replay');
  try{
    if(id){
      if(!/^[A-Za-z0-9_-]{1,96}$/.test(id))throw Error('战绩不存在');
      const {replay}=await request('/_hub/replay/'+id);
      if(replay.game!==game)throw Error('战绩不存在');
      remote=true;state=replay;area(true);return draw();
    }
    if(!await resumeSeat())setup(restoreSetup());
  }catch(e){
    area(false);
    lobby.innerHTML=`<section class="panel"><p>${esc(e.message)}</p><footer>${button('retry','重试','primary')}</footer></section>`;
  }
}
init();
