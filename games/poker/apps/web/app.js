'use strict';

const value = id => Number(el(id).value);
const keepKey = 'pokerlab.seat.v1';
const gameHub=window.GameHub;
const archiveId=gameHub&&!gameHub.guest&&location.hash.match(/^#replay=([A-Za-z0-9_-]{1,96})$/)?.[1];
const street = {preflop:'翻牌前',flop:'翻牌',turn:'转牌',river:'河牌',finished:'本手结束'};
const hybridRule = '7–9 人翻牌前用稳健型，翻牌后用策略库。2–6 人全程用策略库。';
const modes = {solo:'人机对战',host:'创建房间',join:'加入房间'};
let mode = 'solo', state = null, ticket = null, savedReview = null;
// Opt-in belongs to one authenticated seat, separate from the wire ticket.
let recentSeat = null;
// Only the input text survives a redraw. Never replay a command on reconnect.
let raiseDraft = null;
let working = false, connected = true, polling = false, toastTimer;
let entryReady=false,restoring=false;
let updateAllowed;
function syncUpdateWindow(){
  if(!gameHub?.setUpdateWindow)return;
  const deadline=state?.next_hand?.deadline_ms;
  // The local player may have folded while the rest of the table is still
  // playing. Only a settled server hand (or a confirmed empty table) is safe.
  const between=ticket ? state?.room===ticket.room &&
    (!state.hand||state.hand.street==='finished') &&
    (!deadline||deadline-Date.now()-serverOffset>1500) : !state;
  const safe=!!(entryReady&&connected&&between&&!archiveId&&!working&&
    !restoring&&!tableMotion&&!savedReview&&!state?.hand?.review_paused&&!el('coach-panel')&&
    !document.querySelector(':is(#dialog,#study,#history,#review-insight,#review-sizes,#sd-review,#rr-range,#all-in-preview)[open]'));
  if(safe!==updateAllowed)gameHub.setUpdateWindow(updateAllowed=safe);
}
function entryControls(){
  const busy=!entryReady||working||!!ticket;
  el('enter').disabled=busy;
  el('resume-seat').disabled=restoring||working||!!ticket;
  el('quick-seat').disabled=busy||mode!=='solo';
  el('quick-coach-option').hidden=mode!=='solo';
  el('quick-coach').disabled=busy||mode!=='solo';
  el('quick-coach').checked=tableSettings.coach;
  const hosting=gameHub&&!gameHub.guest&&mode==='host';
  el('list-room-option').hidden=!hosting;
  el('list-room').disabled=busy||!hosting;
  syncUpdateWindow();
}
window.addEventListener('pokerlab-account-reset',()=>{
  cancelAllIn();
  entryReady=false;
  entryControls();
});
let serverOffset=0,turnClock;
let dealClock;
function dealTime() {
  const end=state?.next_hand?.deadline_ms;
  if(!connected||!end)return '';
  const seconds=Math.min(10,Math.ceil((end-Date.now()-serverOffset)/1000));
  return seconds>0?seconds+' 秒后发牌':'发牌中…';
}
function updateDealClock() {
  clearTimeout(dealClock);
  const label=dealTime();
  for(const node of document.querySelectorAll('[data-deal-clock]')){
    if(node.textContent!==label)node.textContent=label;
    node.hidden=!label;
  }
  if(label)dealClock=setTimeout(()=>{syncUpdateWindow();updateDealClock();},250);
}
// The server deals. A single-player review owns a pause only if it
// actually requested one. A manually paused table stays paused on close.
async function reviewIntermission(dialog) {
  if(!ticket || !state?.next_hand || !dialog.open)return;
  const seat=ticket, hand=state.hand_no;
  const same=()=>seat===ticket && hand===state?.hand_no && state?.next_hand?.can_pause;
  const clock=document.createElement('span');
  clock.dataset.dealClock='';
  dialog.querySelector('h2')?.after(clock);
  updateDealClock();
  const paused=same() && !state.next_hand.paused && state.next_hand.deadline_ms ?
    command('pause_next') : null;
  dialog.addEventListener('close',async()=>{
    clock.remove();
    if(await paused && same() && state.next_hand.paused && !dialog.open)
      await command('resume_next');
  },{once:true});
}
function updateTurnClock(){
  clearTimeout(turnClock);
  const node=el('turn-clock');
  if(!node||!state?.hand?.turn_deadline_ms)return;
  const left=Math.max(0,Math.min(60,Math.ceil((state.hand.turn_deadline_ms-Date.now()-serverOffset)/1000)));
  node.textContent=left+'s';
  const preview=el('all-in-clock');
  if(preview){
    preview.textContent='剩余 '+left+' 秒';
    preview.classList.toggle('urgent',left<=10);
    if(!left)cancelAllIn();
  }
  node.classList.toggle('urgent',left<=10);
  const seat=node.closest('.seat');
  seat.style.setProperty('--clock-left',100*left/60+'%');
  seat.classList.toggle('short-time',left<=10);
  if(left>0)turnClock=setTimeout(updateTurnClock,300);
}
const lastBotCount = {solo:null,host:0};
let lobbyBuyIn = '', guestBuyIn = '';
// Presets track blind size until the user enters an absolute chip amount.
const depths = new Map([['min-buy',50],['max-buy',250],['buyin',100]]);

function message(text) {
  clearTimeout(toastTimer);
  el('notice').textContent = text;
  el('notice').hidden = false;
  toastTimer = setTimeout(() => el('notice').hidden = true, 3800);
}
function setSeat(data,restore=false) {
  cancelAllIn();
  raiseDraft=null;
  const binding=restore&&data?.recent;
  recentSeat=binding&&binding.room===data.room&&binding.user===window.riverAccount.username&&
    typeof binding.id==='string'&&/^[a-f0-9]{32}$/.test(binding.id)?
    {id:binding.id,user:binding.user,room:data.room}:null;
  if(!recentSeat)window.riverHistory?.reset();
  ticket = data ? {room:data.room,token:data.token} : null;
  if(ticket)el('resume-seat').hidden=true;
  savedReview=data?.review??null;
  saveSeat();
}
function saveSeat() {
  try {
    if (ticket) sessionStorage.setItem(keepKey,JSON.stringify({...ticket,
      review:savedReview||undefined,recent:recentSeat||undefined}));
    else sessionStorage.removeItem(keepKey);
    return true;
  } catch { return false; }
}
function reset() {
  preAction=null;
  clearTimeout(dealClock);
  window.riverShowdown?.reset();
  window.riverAccount?.clearStudies?.();
  if(el('dialog').open&&el('suggest-form'))el('dialog').close();
  stopTableMotion();
  setSeat(null);
  el('resume-seat').hidden=true;
  el('coach-panel')?.remove();
  document.querySelector('main').classList.remove('at-table');
  document.title = 'PokerLab · 德州扑克训练室';
  state = null;
  connected = true;
  working = false;
  el('dialog').close();
  el('room-panel').hidden = true;
  el('setup').hidden = false;
  for(const id of ['below','seats','table-head','center'])el(id).replaceChildren();
  entryControls();
  el('form-error').hidden = true;
  resetEntryName();
  updateSetup();
  window.scrollTo(0,0);
}
async function request(path, body, auth) {
  const headers = {'Content-Type':'application/json'};
  if (auth) Object.assign(headers,{'X-Room':auth.room,'X-Token':auth.token});
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(),6000);
  try {
    const res = await fetch('/api/'+path, {
      headers, cache:'no-store', signal:ctrl.signal, method:body?'POST':'GET',
      body:body?JSON.stringify(body):undefined,
    });
    const time=Date.parse(res.headers.get('date'));
    if(Number.isFinite(time))serverOffset=Math.abs(time-Date.now())>2000?time+500-Date.now():0;
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.error) {
      throw Object.assign(new Error(json?.error || '未能读取牌桌信息，请重试'),{status:res.status});
    }
    return json;
  } catch(e) {
    if (e.status) throw e;
    throw new Error('连接牌桌超时，正在重试');
  } finally { clearTimeout(timer); }
}
// Keep the latest authoritative state while a deal, collection or wager is
// still visible. Its cumulative event list supplies every intervening move.
// Never submit an action for a state whose cards have not been revealed yet.
let tableMotion=null;
function stopTableMotion() {
  const current=tableMotion;
  if(!current)return;
  tableMotion=null;
  current.controls.forEach(node=>node.disabled=false);
  el('stage').removeAttribute('aria-busy');
  current.frame.cancel?.();
  el('stage').querySelector('.flights')?.remove();
}
function trackTableMotion(refresh=false) {
  const frame=tableFrames.get(el('stage'));
  if(!frame?.moving)return;
  const controls=document.querySelectorAll(
    '#below :enabled:not(#skip-result),#room-panel :enabled,.table-tools button:enabled');
  controls.forEach(node=>node.disabled=true);
  el('stage').setAttribute('aria-busy','true');
  const current=tableMotion={controls,frame,refresh};
  current.done=frame.done.then(()=>{
    if(current!==tableMotion)return;
    stopTableMotion();
    if(current.refresh)render();
    else syncUpdateWindow();
    runPreAction();
  });
}
function skipTableMotion() {
  tableMotion?.frame.finish?.();
}
el('table-head').addEventListener('change',e=>{
  if(e.target.dataset.ui!=='motion')return;
  const speed=Number(e.target.value);
  tableSettings.motion=speed!==0;
  if(speed)tableSpeed=speed;
  try {
    localStorage.setItem('pokerlab.table.motion',Number(tableSettings.motion));
    localStorage.setItem('pokerlab.table.speed',tableSpeed);
  } catch {}
  if(speed)tableMotion?.frame.setSpeed?.(speed);
  else skipTableMotion();
});
document.addEventListener('visibilitychange',()=>{if(document.hidden)cancelAllIn();});
function cancelPendingActions(){
  cancelAllIn();
  if(!preAction)return;
  preAction=null;
  document.querySelectorAll('[data-preaction][aria-pressed=true]').forEach(b=>b.setAttribute('aria-pressed','false'));
}
window.addEventListener('pagehide',cancelPendingActions);
window.addEventListener('offline',cancelPendingActions);
// A second tab can restore the same seat. Include no credentials or cards.
let seatChannel;
try {
  seatChannel=new BroadcastChannel('pokerlab.seat');
  seatChannel.onmessage=({data})=>{
    if(state&&state.room===data?.room&&state.me===data?.me)cancelPendingActions();
  };
} catch {}
function claimControls(s){
  if(s)seatChannel?.postMessage({room:s.room,me:s.me});
}
function sameDecision(previous,next){
  const a=previous?.hand,b=next?.hand;
  return !!(a?.legal&&b?.legal&&!b.timeout_ready&&!b.review_paused&&
    previous.room===next.room&&previous.hand_no===next.hand_no&&previous.seq===next.seq&&
    previous.me===next.me&&a.actor===b.actor&&a.street===b.street&&
    ['bet','stack','roster_index'].every(k=>a.seats[a.actor][k]===b.seats[b.actor][k])&&
    ['call_add','min_raise_to','max_raise_to','all_in'].every(k=>a.legal[k]===b.legal[k]));
}
function accept(next) {
  if (next.room !== ticket?.room || (state && next.seq < state.seq)) return;
  if(!state)claimControls(next);
  if(state?.seq===next.seq && next.top_up?.revision<state.top_up?.revision)return;
  // Expiry is a one-way transition within a turn. A slow HTTP poll may
  // arrive after the stream has already reported the same seq as expired.
  if(state?.seq===next.seq&&state.hand?.timeout_ready&&!next.hand?.timeout_ready)return;
  if((state?.seq!==next.seq||next.hand?.timeout_ready)&&el('dialog').open&&el('suggest-form'))
    el('dialog').close();
  if(state?.seq!==next.seq)el('coach-panel')?.remove();
  if(savedReview && (!next.hand?.review_paused||savedReview.seq!==next.seq)){
    savedReview=null;
    saveSeat();
  }
  const redraw = !state || state.seq !== next.seq || !connected ||
    state.next_hand?.deadline_ms!==next.next_hand?.deadline_ms ||
    state.next_hand?.paused!==next.next_hand?.paused ||
    state.top_up?.pending!==next.top_up?.pending ||
    state.hand?.timeout_ready !== next.hand?.timeout_ready;
  if(el('dialog').open&&el('top-delta')&&
     (state?.top_up?.revision!==next.top_up?.revision||state?.hand_no!==next.hand_no||
       state?.top_up?.after_hand!==next.top_up?.after_hand||next.hand?.timeout_ready||
       (!next.top_up?.after_hand&&state?.seq!==next.seq)||
       (next.hand?.legal&&!state?.hand?.legal)))el('dialog').close();
  const sameHand=state?.hand_no===next.hand_no;
  if(state?.room===next.room && !sameHand && state?.hand_no>0){
    if(el('history')?.open)el('history').close();
    if(el('dialog').open)el('dialog').close();
  }
  if(!sameHand||state?.room!==next.room||(state?.hand&&!next.hand)||(next.hand&&next.hand.street!=='finished'))
    window.riverShowdown?.reset();
  if(!sameDecision(state,next)){
    raiseDraft=null;
    cancelAllIn();
  }else if(!connected)cancelAllIn();
  reconcilePreAction(next);
  state = next;
  connected = true;
  if(redraw)window.riverHistory?.observe(next);
  if(redraw&&tableMotion&&sameHand&&!document.hidden&&!next.hand?.timeout_ready){
    tableMotion.refresh=true;
    return;
  }
  if (redraw) render();
  if(redraw&&savedReview&&!el('coach-panel'))showChoice(savedReview);
}
async function poll() {
  if (working || polling || !ticket) return;
  const forSeat = ticket;
  polling = true;
  try {
    const fresh = await request('state',null,forSeat);
    if (!working && ticket === forSeat) accept(fresh);
  } catch(e) {
    if (working || ticket !== forSeat) return;
    if ([400,401,403,404,410].includes(e.status) || /不存在|席位已失效|已移除|已被移出/.test(e.message)) {
      reset();
      message(e.message);
    } else if (connected) {
      connected = false;
      cancelPendingActions();
      if (state) render();
      else {
        el('below').innerHTML = '<div class="waiting">正在重新连接牌桌… '+reconnectExit()+'</div>';
        el('resume-seat').hidden=false;
        el('resume-seat').textContent='正在重新连接牌桌…';
        entryControls();
        el('below').scrollIntoView({block:'nearest'});
      }
      message(e.message);
    }
  } finally { polling = false; }
}
function command(action,data = {},expected = state?.seq) {
  if(['check','fold','call','all_in','raise_to','leave'].includes(action))preAction=null;
  const send=()=>sendTableCommand(action,data,expected);
  return ['raise_to','all_in','call'].includes(action)?confirmWager(action,data.to,send):send();
}
async function sendTableCommand(action,data,expected) {
  if (!state || working || !connected || tableMotion) return;
  if (state.seq !== expected) return message('牌桌状态已更新，请重新确认');
  const forSeat = ticket;
  let accepted=false;
  working = true;
  syncUpdateWindow();
  document.querySelectorAll('[data-cmd]').forEach(b => b.disabled = true);
  try {
    const review=tableSettings.coach&&soloRoom()&&state.hand?.legal&&['check','call','fold','raise_to','all_in'].includes(action)
      ?await reviewChoice(forSeat,state,action,data):null;
    if(forSeat!==ticket||state?.seq!==expected)return;
    if(action==='replace_bots'){
      const panel=el('room-panel');
      panel.setAttribute('aria-busy','true');
      panel.querySelectorAll('button').forEach(b=>b.disabled=true);
      panel.querySelector('[data-ui=replace_bots]').textContent='更换中…';
    }
    const next = await request('command',{seq:expected,action,...data,...(review?{review:true}:{})},forSeat);
    if (forSeat !== ticket) return;
    if (next.left) {
      reset();
      if(gameHub?.guest)try{await gameHub.logout();}catch{message('未能退出游客模式，请重试');}
      return;
    }
    accepted=true;
    accept(next);
    if(['replace_bots','rebuy','add_bot','remove_bot','kick'].includes(action)) {
      const proceed=el('room-panel').querySelector('.primary');
      proceed?.focus({preventScroll:true});
      proceed?.scrollIntoView({block:'nearest'});
    }
    if(action==='resume_review')el('stage').scrollIntoView({block:'nearest'});
    if(review){
      if(next.hand?.review_paused){
        savedReview={...review,seq:next.seq};
        saveSeat();
      }
      // Wait for the actual flights, collections and board reveals, including a runout.
      await tableMotion?.done;
      if(forSeat===ticket&&state?.seq===next.seq)showChoice(review);
    }
    return true;
  } catch(e) {
    if (forSeat === ticket) message(e.message);
  } finally {
    working = false;
    syncUpdateWindow();
    if(action==='replace_bots')el('room-panel').removeAttribute('aria-busy');
    if (state && forSeat === ticket) {
      if(!accepted||(state.hand?.review_paused&&!el('coach-panel')))render();
      runPreAction();
      poll();
    }
  }
}

// Use the account name by default. Resolve a duplicate only for this room.
function resetEntryName(){
  if(!gameHub)return;
  const name=el('nickname');
  name.value=gameHub.name;
  name.disabled=true;
  el('name-wrap').hidden=true;
  el('preview-name').textContent=name.value;
}
function modeSelect(next) {
  if(next!==mode)resetEntryName();
  if (mode==='join' && next!=='join') {
    guestBuyIn=el('buyin').value;
    el('buyin').value=lobbyBuyIn;
  } else if (mode!=='join' && next==='join') {
    lobbyBuyIn=el('buyin').value;
    el('buyin').value=guestBuyIn || lobbyBuyIn;
  }
  mode = next;
  const join = mode === 'join';
  el('mode-title').textContent=modes[mode];
  el('quick-seat').hidden=mode!=='solo';
  el('stack-menu').hidden=join;
  el('guest-buy').hidden=!join;
  el('preferences').hidden=join;
  el('limits').open=false;
  if(mode==='solo')el('extra-fields').prepend(el('name-wrap'));
  else el('options').before(el('name-wrap'));
  closePresets();
  el('enter').classList.toggle('primary',mode!=='solo');
  el('enter').title=mode==='solo'?'进入牌桌，稍后手动发牌':'';
  el('enter').querySelector('span').textContent = mode==='solo'?'先入座':modes[mode];
  entryControls();
  document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed',b.dataset.mode===mode));
  el('code-wrap').hidden = !join;
  el('code').required = join;
  el('form-error').hidden = true;
  for (const id of ['options','depth']) el(id).hidden = join;
  el('buyin-bb').disabled = join;
  el('options').disabled = join;
  stakesFields();
  if (!join) updateBotList();
  updateSetup();
}
function stakesFields() {
  const tourney = el('game-mode').value === 'tournament';
  el('tourney').hidden = el('tourney').disabled = mode==='join' || !tourney;
  el('cash-rules').hidden = el('cash-rules').disabled = mode==='join' || tourney;
  el('ante').disabled=mode==='join';
}
function updateBotList() {
  const size = value('capacity');
  const min = mode==='solo' ? 1 : 0;
  el('bots').innerHTML = Array.from({length:size-min},(_,i)=>`<option value="${i+min}">${i+min===0?'无 AI':(i+min)+' 位 AI'}</option>`).join('');
  el('bots').value = Math.min(size-1,lastBotCount[mode] ?? size-1);
}
function updateChipsFromDepth() {
  const bb=value('bb');
  if(!el('bb').validity.valid)return;
  for(const [id,depth] of depths){
    if(id==='buyin'){
      const raw=depth*bb,chips=Math.round(raw);
      const exact=Number.isFinite(raw)&&Math.abs(raw-chips)<=Number.EPSILON*Math.abs(raw);
      el('buyin-bb').setCustomValidity(!exact?'买入金额换算后必须是整数筹码':chips>1e9?'买入不能超过 10 亿筹码':'');
      el('buyin').value=exact&&chips<=1e9?chips:'';
    } else el(id).value=Math.min(1e9,depth*bb);
  }
}
function updateBuyInLimits(bb,chips) {
  if(!Number.isSafeInteger(chips)||chips<bb||chips>1e9)return;
  // Widen the suggested limits for short and deep stacks. Respect explicit table limits.
  if (depths.has('min-buy')) el('min-buy').value=Math.min(chips,bb*depths.get('min-buy'));
  if (depths.has('max-buy')) el('max-buy').value=Math.min(1e9,Math.max(chips,bb*depths.get('max-buy')));
}
function previewSetup(join){
  if(!gameHub?.mountHeader)return;
  const room=el('code').value.trim().toUpperCase();
  const amount=id=>el(id).validity.valid&&value(id)>0?fmt(value(id)):'—';
  const name=el('nickname').value.trim();
  el('preview-name').textContent=name;
  el('preview-buyin').textContent=amount('buyin')+' 筹码';
  const center=el('preview-blinds');
  center.textContent=join?room:amount('sb')+' / '+amount('bb');
  center.setAttribute('aria-label',(join?'房间号 ':'盲注 ')+center.textContent);

  // A room code does not describe the other players or the table limits.
  const seats=el('preview-seats'), size=join?0:value('capacity'), bots=join?0:value('bots');
  const layout=size+'/'+bots;
  if(seats.dataset.layout===layout)return;
  seats.dataset.layout=layout;
  seats.replaceChildren();
  for(let i=1;i<size;i++){
    // Reserve a wider arc at the bottom for the account name.
    const seat=document.createElement('div'), angle=2*Math.PI*(i+.35)/(size+.7);
    seat.className=i<=bots?'preview-bot':'preview-open';
    seat.style.left=(50-38*Math.sin(angle))+'%';
    seat.style.top=(50+38*Math.cos(angle))+'%';
    seat.innerHTML=i<=bots?'<i aria-hidden="true"></i>Bot '+i:icon('person')+'空位';
    seats.append(seat);
  }
}
function updateSetup() {
  const join = mode === 'join', chips = value('buyin');
  el('bot-kind').disabled=join || !value('bots');
  el('hybrid-note').hidden = el('bot-kind').disabled || el('bot-kind').value !== 'hybrid';
  el('hybrid-note').textContent = hybridRule;
  const bb = value('bb'), sb = value('sb'), depth = bb>0 ? chips/bb : 0;
  if(!join && el('bb').validity.valid)updateBuyInLimits(bb,chips);
  const bbInput=el('buyin-bb');
  el('buyin').required=join || !depths.has('buyin') || !bbInput.validity.customError;
  if(document.activeElement!==bbInput){
    bbInput.value=depths.get('buyin') ?? (depth>0?Number(depth.toFixed(6)):'');
    if(!depths.has('buyin'))bbInput.setCustomValidity('');
  }
  document.querySelectorAll('[data-blinds]').forEach(b=>
    b.setAttribute('aria-pressed',b.dataset.blinds===sb+'/'+bb));
  document.querySelectorAll('[data-bb]').forEach(b => {
    b.setAttribute('aria-pressed',Number(b.dataset.bb)===depth);
    b.disabled = !el('bb').validity.valid || bb * Number(b.dataset.bb) > 1e9;
  });
  previewSetup(join);
}
function closePresets(){
  for(const button of document.querySelectorAll('.preset-toggle')){
    button.setAttribute('aria-expanded','false');
    el(button.getAttribute('aria-controls')).hidden=true;
  }
}
for(const button of document.querySelectorAll('.preset-toggle')){
  button.onclick=()=>{
    const box=el(button.getAttribute('aria-controls'));
    const open=box.hidden;
    closePresets();
    button.setAttribute('aria-expanded',String(open));
    box.hidden=!open;
  };
}
el('entry').addEventListener('keydown',e=>{
  if(e.key!=='Escape'||e.isComposing)return;
  const button=el('entry').querySelector('.preset-toggle[aria-expanded=true]');
  if(button){closePresets();button.focus();}
});
el('entry').addEventListener('input',ev => {
  if(ev.target.id==='code'){
    invitation.delete('listing');
    resetEntryName();
  }
  if(ev.target.id==='quick-coach'){
    if(!ev.target.disabled&&ev.target.checked!==tableSettings.coach)toggleTableSetting('coach');
    return;
  }
  if (ev.target.id==='bb') updateChipsFromDepth();
  else if (ev.target.id==='buyin-bb') {
    if(ev.target.value){
      depths.set('buyin',value('buyin-bb'));
      updateChipsFromDepth();
    }else{
      depths.delete('buyin');
      el('buyin').value='';
      ev.target.setCustomValidity('');
    }
  } else if (mode!=='join') depths.delete(ev.target.id);
  if (ev.target.id==='capacity') updateBotList();
  if (ev.target.id==='game-mode') stakesFields();
  if (ev.target.id==='bots') lastBotCount[mode] = value('bots');
  el('form-error').hidden = true;
  updateSetup();
});
el('entry').addEventListener('invalid',ev => {
  if (ev.target.closest('#limits')) el('limits').open = true;
},true);
el('entry').addEventListener('submit',ev => {
  ev.preventDefault();
  enterRoom(false);
});
el('quick-seat').onclick=()=>{
  if(mode==='solo'&&el('entry').reportValidity())enterRoom(true);
};
async function enterRoom(deal) {
  if (working||!entryReady||ticket) return;
  const name = el('nickname').value.trim(), buy_in = value('buyin'), join = mode==='join';
  const room = el('code').value.trim().toUpperCase();
  const sb=value('sb'), bb=value('bb'), ante=value('ante');
  const tourney=el('game-mode').value==='tournament';
  const min_buy_in=tourney?buy_in:value('min-buy'), max_buy_in=tourney?buy_in:value('max-buy');
  const levels=[];
  try {
    if(!name){if(mode==='solo')el('limits').open=true;el('nickname').focus();throw new Error('请输入昵称');}
    if(gameHub&&[...name].length>10)throw new Error('本桌昵称不能超过 10 个字符。');
    if(join&&!room)throw new Error('请输入房间号');
    if (!join) {
      if (sb > bb) throw new Error('小盲不能超过大盲');
      if (tourney) {
        if (buy_in<bb) throw new Error('起始筹码不能少于大盲。');
        for(let i=0;i<value('levels');i++){
          const k=2**i;
          if(k*Math.max(bb,ante)>1e9) throw new Error('末级盲注或前注过大，请减少级数。');
          levels.push({sb:k*sb,bb:k*bb,ante:k*ante,hands:value('hands')});
        }
      } else if (value('rake') && !value('rake-cap')) {
        el('limits').open=true;
        throw new Error('请设置每手抽水上限。');
      }
      if (min_buy_in < bb || min_buy_in > max_buy_in || buy_in < min_buy_in || buy_in > max_buy_in) {
        el('limits').open = true;
        throw new Error(min_buy_in<bb?'最低买入不能小于一个大盲':min_buy_in>max_buy_in?'最低买入不能超过最高买入':
          '买入须在 '+fmt(min_buy_in)+' 到 '+fmt(max_buy_in)+' 筹码之间');
      }
    }
    working = true;
    entryControls();
    el('setup').inert=true;
    el('form-error').hidden=true;
    if(deal)el('quick-seat').querySelector('span').textContent='正在入座…';
    const data = join ? {room,name,buy_in} :
      {name,capacity:value('capacity'),sb,bb,ante,buy_in,min_buy_in,max_buy_in,bots:value('bots'),
        bot_kind:value('bots')&&el('bot-kind').value || undefined,
        mode:el('game-mode').value,levels,rake_bps:tourney?0:Math.round(value('rake')*100),rake_cap:tourney?0:value('rake-cap')};
    if(gameHub&&!gameHub.guest){
      if(!join){
        data.solo=mode==='solo';
        data.listed=mode==='host'&&el('list-room').checked;
      }else if(invitation.get('join')===room&&invitation.has('listing')){
        data.listing=invitation.get('listing');
      }
    }
    const seat = await request(join?'join':'create',data);
    if(!entryReady)return;
    if(!seat.room||!seat.token)throw Error('未能确认入座，请检查网络连接。');
    // Save the seat before attempting the first deal. Neither reconnect
    // nor reload may replay the invitation to deal or create a second table.
    setSeat(seat);
    connected = true;
    if(deal){
      const owner=ticket;
      el('quick-seat').querySelector('span').textContent='正在发牌…';
      const room=await request('state',null,owner);
      if(!entryReady||ticket!==owner)return;
      if(room.room!==owner.room||!Number.isSafeInteger(room.seq))throw Error('未能确认牌桌状态。');
      // Establish the real seats and starting stacks before the opening
      // blinds and cards animate. A restored hand skips this transition.
      accept(room);
      window.scrollTo(0,0);
      // A newly joined human always implies a manual host confirmation.
      if(!room.host||room.hand||room.hand_no||room.players.length!==data.bots+1||
         room.players.some((p,i)=>i!==room.me&&p.kind==='human')){
        message('牌桌已有变化，请确认后手动发牌。');
      }else{
        working=false;
        await command('start',{},room.seq);
      }
    }
  } catch(e) {
    if(!entryReady)return;
    if(ticket)message('已入座。'+e.message+' 正在更新牌桌。');
    else {
      const conflict=gameHub&&join&&/昵称已被使用/.test(e.message);
      if(conflict){
        el('name-wrap').hidden=false;
        el('nickname').disabled=false;
      }
      el('form-error').textContent = conflict?'昵称已被占用，请换一个本桌昵称。':e.message;
      el('form-error').hidden = false;
      el('form-error').scrollIntoView({block:'nearest'});
      if(gameHub&&(!e.status||e.message.includes('返回原牌桌')))offerResume();
    }
  } finally {
    working = false;
    el('setup').inert=false;
    if(!ticket&&!el('form-error').hidden&&gameHub&&!el('name-wrap').hidden){
      el('nickname').focus();
      el('nickname').select();
    }
    el('quick-seat').querySelector('span').textContent='开始对战';
    entryControls();
  }
  if(ticket&&!state)await poll();
  if(state&&!state.hand)el('room-panel').querySelector('.primary')?.scrollIntoView({block:'nearest'});
}

function roster() {
  return `<div class="row"><h3>入座玩家</h3><small>${state.players.length} / ${state.capacity}</small></div>
    <div class="roster">${state.players.map((p,i)=>{
      const me = i === state.me, human = p.kind==='human';
      const remove = state.host && !me && !state.tournament_started ? `<button class="plain danger" data-ui="remove" data-seat="${i}" aria-label="移除 ${esc(p.name)}">移除</button>` : '';
      const transfer=gameHub&&state.host&&!me&&human&&p.online&&!state.tournament_over?
        `<button class="plain" data-ui="transfer" data-seat="${i}" aria-label="转让房主给 ${esc(p.name)}">转让</button>`:'';
      const label=human&&(me&&state.host||state.owner===i)?'房主':typeName[p.kind];
      return `<div class="roster-item">${avatar(p.kind)}
        <div class="person-name" title="${esc(p.name)}">${esc(p.name)} ${me?'<span class="accent">· 我</span>':''}<small>${p.online===false?'<span class="offline">离线 · </span>':''}${label} · ${fmt(p.stack/state.bb)} BB</small></div>
        <span class="count">${p.eliminated?'已淘汰':fmt(p.stack)}</span>${transfer}${remove}</div>`;
    }).join('')}</div>`;
}
function emptyBots() {
  return state.mode==='tournament'?[]:state.players.filter(p=>p.kind!=='human' && p.stack===0);
}
function waitingSeats(h) {
  if(h?.street!=='finished'||state.mode==='tournament')return '';
  // Keep the settled hand's seat indices intact for payouts and replay.
  // A player joining now, or buying back in after sitting out, has no
  // cards in this hand and should not be drawn in another player's seat.
  const seated=new Set(h.seats.map(p=>p.roster_index));
  const waiting=state.players.flatMap((p,i)=>seated.has(i)||!p.stack?[]:
    [`<span${i===state.me?' class="accent"':''}>${i===state.me?'我 · ':''}${esc(p.name)} <b>${money(p.stack,state.bb)}</b></span>`]);
  if(!waiting.length)return '';
  const mine=!seated.has(state.me)&&state.players[state.me].stack;
  return `<div role="status" class="waiting-seats"><strong>${mine?'你已入座，下一手加入':'下一手加入'}</strong>${waiting.join('')}</div>`;
}
function roomButtons() {
  const me = state.players[state.me];
  if(state.tournament_over)return `<h3 class="accent">冠军 · ${esc(state.winner)}</h3><button ${gameHub?'data-cmd="leave"':'data-ui="reset"'}>${gameHub?'离桌':'返回大厅'}</button>`;
  const playing=state.players.filter(p=>p.stack>0&&(state.tournament_started||p.online!==false));
  const waitForSeats=state.mode==='tournament'&&!state.tournament_started&&state.players.some(p=>p.online===false);
  const canDeal=!waitForSeats&&playing.length>=2 && (state.tournament_started || playing.some(p=>p.kind==='human'));
  const cash=state.mode!=='tournament', broke=cash && !me.stack;
  const open=state.players.length<state.capacity;
  const bots=emptyBots().length;
  const others=cash && state.players.some(p=>p!==me && p.kind==='human' && !p.stack);
  const tools=[];
  const next=state.next_hand, timed=!!next?.deadline_ms;
  const clock='<span data-deal-clock>'+dealTime()+'</span>';
  let main='',notice='';
  function control(ui,label,primary=false) {
    const html=`<button data-ui="${ui}"${primary?' class="primary"':''}>${label}</button>`;
    if(primary)main=html;else tools.push(html);
  }
  if(state.tournament_started) {
    if(me.eliminated)notice='你已被淘汰，可以继续观赛。';
    if(gameHub)tools.push('<button class="plain" data-ui="leave">离桌</button>');
  } else {
    if(broke)notice='筹码已用完，补充后可继续玩。';
    else if(waitForSeats)notice='等待离线玩家回到牌桌。';
    else if(!canDeal && !state.host)notice=open?'等待更多玩家入座。':'等待其他玩家补充筹码或重新连接。';
    else if(!canDeal && state.players.some(p=>p.online===false))notice='等待玩家重新连接。';
    else if(!canDeal && bots)notice=`${bots} 位 AI 已用完筹码，可更换对手。`;
    else if(!canDeal && !open)notice='已满座，等待其他玩家补充筹码。';
    else if(bots||others||(!state.hand && state.hand_no))notice=`下一手 ${playing.length} 人参加。`;
    if(others && (canDeal || bots || open || broke || !state.host))notice+=' 筹码用完后可自行补充。';
    if(state.host && open)control('add_bot',icon('bot')+'添加 AI',!canDeal && !broke && !bots);
    if(open && (gameHub?!gameHub.guest:state.host))control('invite','邀请好友');
    if(state.host && bots)control('replace_bots',icon('bot')+'更换 AI',!canDeal && !broke);
    if(cash && me.stack<state.max_buy_in)control('rebuy','补充筹码',broke);
    if(state.host && !canDeal && !open && !bots && others && state.hand_no)control('manage','管理座位');
    tools.push('<button class="plain" data-ui="leave">离桌</button>');
  }
  if(next?.can_pause && (timed || next.paused)){
    tools.push(next.paused?'<button data-cmd="resume_next">继续计时</button>':
      '<button data-cmd="pause_next">暂停发牌</button>');
  }
  if(timed && (!state.host || broke))notice=clock;
  if(state.host && canDeal) {
    if(broke)tools.push('<button data-cmd="start">发牌并观战</button>');
    else main=timed?
      `<button class="primary" data-cmd="start" aria-label="立即开始下一手" title="立即开始下一手">下一手 · ${clock}</button>`:
      `<button class="primary" data-cmd="start">${state.hand_no?'开始下一手':'开始发牌'} ${icon('arrow')}</button>`;
  } else if(!state.host && canDeal && !broke && !state.hand_no)notice+=' 等待开局。';
  return (notice?`<p class="seat-notice" role="status">${notice}</p>`:'')+
    (tools.length?`<div class="room-tools">${tools.join('')}</div>`:'')+main;
}
function translateLog(entry,h) {
  const words = {'posts ante':'下前注','posts SB':'下小盲','posts BB':'下大盲','bets':'下注','raises to':'加注到','folds':'弃牌','calls':'跟注','checks':'过牌','all-in':'全压','Flop':'翻牌','Turn':'转牌','River':'河牌'};
  return esc(entry.replace(/posts ante|posts SB|posts BB|bets|raises to|folds|calls|checks|all-in|Flop|Turn|River/g,s=>words[s])
    .replace(/^Rake /,'抽水 ')
    .replace(/\b([2-9TJQKA])([shdc])\b/g,(_,rank,suit)=>(rank==='T'?'10':rank)+({s:'♠',h:'♥',d:'♦',c:'♣'})[suit])
    .replace(/ gets (\d+) uncalled chips back$/, ' 收回未被跟注的 $1 筹码')
    .replace(/ wins (\d+)$/, ' 分得 $1')
    .replace(/^Seat (\d+)/,(_,i)=>h.seats[i-1]?.name || '座位 '+i));
}
function activity(h) {
  return `<ol class="events">${h.log.map(l=>`<li>${translateLog(l,h)}</li>`).join('')}</ol>`;
}
// Both the live table and replay quote street totals. Size the raise
// against the pot after matching the outstanding amount, including antes.
function potRaiseTo(h, fraction) {
  const add=h.legal.call_add;
  // Avoid rounding 50 × 29% down to 14 due to a binary fraction.
  const n=h.pot+add;
  const chips=fraction===1/3||fraction===2/3?n*fraction:n*Math.round(fraction*100)/100;
  return h.seats[h.actor].bet+add+Math.round(chips);
}
// Keep sizing preferences separate from seats, hands and account data.
// Store BB values in hundredths and pot sizes as percentages or exact thirds.
const sizeDefaults={open:['2','2.5','3','4'],pot:['1/3','50','75','100']};
const sizeKey='pokerlab.table.sizes.v1';
function parseSizeRow(key,row){
  const open=key==='open';
  const issue=open?'请输入 2 到 99 BB，最多两位小数':'请输入 1 到 999 的整数百分比，也可填 1/3 或 2/3';
  if(!Array.isArray(row)||row.length!==4||row.some(x=>typeof x!=='string'||x.length>8))throw Error(issue);
  const values=row.map(x=>x.trim()).filter(Boolean).map(x=>{
    if(!open&&['1/3','2/3'].includes(x))return x;
    if(!(open?/^\d+(\.\d{1,2})?$/:/^\d+$/).test(x)||Number(x)<(open?2:1)||Number(x)>(open?99:999))throw Error(issue);
    return String(Number(x));
  });
  if(!values.length||new Set(values).size!==values.length)throw Error((open?'翻牌前加注':'底池比例')+'请至少保留一个金额，同一行不能重复');
  return values.concat(Array(4-values.length).fill(''));
}
function parseSizes(v){
  return {open:parseSizeRow('open',v.open),pot:parseSizeRow('pot',v.pot)};
}
let sizeChoice=sizeDefaults;
try{const saved=localStorage.getItem(sizeKey);if(saved)sizeChoice=parseSizes(JSON.parse(saved));}catch{}
function wagerTargets(h,bb,lo,hi,includeAllIn=false){
  const own=h.seats[h.actor].bet,opening=h.street==='preflop'&&own+h.legal.call_add<=bb;
  const targets=new Map();
  for(const size of opening?sizeChoice.open:sizeChoice.pot){
    if(!size)continue;
    const fraction=size==='1/3'?1/3:size==='2/3'?2/3:Number(size)/100;
    const hundredths=opening?bb*Math.round(Number(size)*100):0;
    const to=opening?Math.round(hundredths/100):potRaiseTo(h,fraction);
    const label=opening?(to*100===hundredths?size+' BB':'≈'+inBigBlinds(to,bb)):
      ({'1/3':'⅓ 池','2/3':'⅔ 池','50':'半池','75':'¾ 池','100':'满池'}[size]||size+'%');
    if(to>=lo&&(to<hi||includeAllIn&&to===hi)&&!targets.has(to))targets.set(to,label);
  }
  if(!targets.size)targets.set(lo,'最小');
  return targets;
}
function editSizes(){
  const row=(key,label,help)=>'<fieldset><legend>'+label+'</legend><div>'+
    [0,1,2,3].map(i=>'<input id="'+key+'-'+i+'" aria-label="'+label+' 第 '+(i+1)+' 项" type="text" inputmode="'+(key==='open'?'decimal':'text')+'" maxlength="8" autocomplete="off">').join('')+
    '</div><small>'+help+'</small></fieldset>';
  modal('快捷下注','<form id="size-presets">'+
    row('open','翻牌前加注 · BB','无人加注时，填 2.5 表示加注到 2.5 个大盲。')+
    row('pot','下注与加注 · 底池 %','50 表示半池。加注时按跟注后的底池计算。可填 1/3 或 2/3。')+
    '<small>留空可隐藏按钮。金额四舍五入到整数，重复或超出范围的金额会自动隐藏。设置只保存在本机。</small>'+
    (state.hand?.street&&state.hand.street!=='finished'?'<small class="size-clock">设置期间继续计时。</small>':'')+
    '<div id="size-issue" role="alert"></div><div class="size-actions"><button id="size-defaults" type="button">恢复默认</button><button id="size-save" class="primary" type="submit">保存</button></div></form>');
  const form=el('size-presets'),issue=el('size-issue');
  const fill=s=>{
    for(const key of ['open','pot'])s[key].forEach((x,i)=>{el(key+'-'+i).value=x;});
    issue.textContent='';
  };
  fill(sizeChoice);
  el('size-defaults').onclick=()=>fill(sizeDefaults);
  form.oninput=()=>{issue.textContent='';};
  form.onsubmit=e=>{
    e.preventDefault();
    const read=key=>[0,1,2,3].map(i=>el(key+'-'+i).value);
    try{sizeChoice=parseSizes({open:read('open'),pot:read('pot')});}
    catch(err){issue.textContent=err.message;return;}
    let saved=true;
    try{localStorage.setItem(sizeKey,JSON.stringify(sizeChoice));}catch{saved=false;}
    el('dialog').close();
    // Replace this control only. Never restart a deal, clear the draft,
    // change the current player or submit a command when saving a preference.
    const controls=document.querySelector('#below .bet-controls');
    if(controls&&state?.hand?.legal){
      controls.outerHTML=sizing(state.hand);
      showRaise();
      document.querySelector('#below [data-ui=sizing]')?.focus();
    }
    if(!saved)message('浏览器无法保存设置，刷新前有效。');
  };
}
function sizing(h) {
  const {min_raise_to:lo,max_raise_to:hi}=h.legal;
  if(!canSizeRaise(h.legal))return '';
  const targets=wagerTargets(h,state.bb,lo,hi,h.legal.all_in);
  return `<div class="bet-controls">
    <div class="quick">${[...targets].map(([v,label])=>`<button type="button" data-target="${v}" title="${v} 筹码" aria-pressed="${v===lo}"><span>${label.replace(' BB',' <span class="preset-unit">BB</span>')}</span></button>`).join('')}
    <button type="button" data-ui="sizing" aria-label="设置快捷下注" title="设置快捷下注"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/></svg></button></div>
    <div class="sizing"><input type="range" aria-label="目标金额" min="${lo}" max="${hi}" value="${lo}" id="slider">
    <label class="target"><span>${tableSettings.bb?'BB':'筹码'}</span><input type="number" id="raise" required
      aria-label="下注至总额（${tableSettings.bb?'大盲':'筹码'}）" aria-describedby="raise-bb"
      ${tableSettings.bb?'inputmode="decimal" step="any"':'inputmode="numeric" min="'+lo+'" max="'+hi+'"'}>
    </label></div>
  </div>`;
}
// The slider, presets and wire protocol use chips. Only typed BB amounts
// need conversion. Round decimal half chips up, including e.g. 2.05 × 10.
function bbToChips(raw,bb){
  if(raw.length>24||!/^(?:\d+|\d*\.\d{1,9})$/.test(raw))return null;
  const [whole,part='']=raw.split('.');
  const scale=10n**BigInt(part.length);
  return Number((BigInt(whole+part)*BigInt(bb)+scale/2n)/scale);
}
function raiseText(chips){
  if(!tableSettings.bb)return String(chips);
  // Enough decimal places to distinguish adjacent chips at large blinds.
  return String(Number((chips/state.bb).toFixed(Math.max(2,String(state.bb-1).length))));
}
function wagerBB(chips){
  const rounded=chips*100>=state.bb&&chips*100%state.bb!==0;
  return (rounded?'≈':'')+inBigBlinds(chips,state.bb);
}
function wagerMoney(chips){
  return tableSettings.bb?wagerBB(chips):fmt(chips);
}
function wagerPreview(total, live) {
  const amount = tableSettings.bb ? fmt(total)+' 筹码' : wagerBB(total);
  return (live?'加至 ':'下注 ')+amount;
}
// The dock and the training dialog must quote the same commitment, even
// when the last bet exceeds the caller's entire remaining stack.
function callQuote(h) {
  const add=h.legal.call_add;
  const actor=h.seats[h.actor];
  if(!add)return {add:0,title:'过牌'};
  // Include antes, dead money and prior streets. An overbet may be
  // returned or go into a side pot the short caller cannot contest.
  const cap=actor.paid+add;
  const gross=add+h.seats.reduce((sum,s)=>sum+Math.min(cap,s.paid),0);
  return {add,title:add===actor.stack?'全压跟注':'跟注',gross,capped:gross<h.pot+add};
}
// Only an explicit confirmation in this turn may send the captured action.
// Keep the hint dialog and the player's original raise draft intact on cancel.
function cancelAllIn(){
  const dialog=el('all-in-preview');
  if(!dialog)return;
  dialog.close();
  dialog.remove();
}
function confirmWager(action,to,send){
  const owner=ticket,previous=state,h=previous?.hand;
  if(!owner||!connected||working||tableMotion||!h?.legal||h.timeout_ready||h.review_paused||
     el('all-in-preview'))return;
  const actor=h.seats[h.actor],total=actor.bet+actor.stack;
  if(actor.roster_index!==previous.me)return;
  const calling=h.legal.call_add===actor.stack;
  if(!(action==='all_in'||action==='call'&&calling||action==='raise_to'&&to===total))return send();
  const quote=callQuote(h);
  const closingPrice=calling&&window.callEquity?.closingPrice(h);
  const dialog=document.createElement('dialog');
  dialog.id='all-in-preview';
  dialog.setAttribute('aria-labelledby','all-in-title');
  dialog.setAttribute('aria-describedby','all-in-cost');
  dialog.innerHTML=`
    <div class="row"><h2 id="all-in-title">${calling?'全压跟注':actor.bet?'全压加注':'全压'}</h2>
      ${h.turn_deadline_ms?'<small id="all-in-clock"></small>':''}</div>
    <div id="all-in-cost">
      <div>本次投入全部剩余筹码</div>
      <strong>${fmt(actor.stack)} 筹码</strong> <span>${esc(inBigBlinds(actor.stack,previous.bb))}</span>
      ${actor.bet?`<div>本街已投 ${fmt(actor.bet)} · 合计 ${fmt(total)} 筹码</div>`:''}
      ${calling&&quote.capped?`<div>跟注后可争底池 ${fmt(quote.gross)} 筹码${previous.rake_bps?'（抽水前）':''}</div>`:''}
      ${closingPrice?'<div data-closing-price>'+esc(closingPrice)+'</div>':''}
    </div>
    <div class="all-in-actions">
      <button id="cancel-all-in" type="button" autofocus>取消</button>
      <button id="confirm-all-in" type="button">${calling?'确认全压跟注':'确认全压'}</button>
    </div>`;
  document.body.append(dialog);
  dialog.oncancel=event=>{event.preventDefault();cancelAllIn();};
  el('cancel-all-in').onclick=cancelAllIn;
  el('confirm-all-in').onclick=()=>{
    if(!dialog.open||el('all-in-preview')!==dialog)return;
    cancelAllIn();
    if(owner!==ticket||!connected||working||tableMotion||!sameDecision(previous,state)||
        (h.turn_deadline_ms&&Date.now()+serverOffset>=h.turn_deadline_ms))return;
    send();
  };
  dialog.showModal();
  updateTurnClock();
}
function contestableAfterCall({gross,capped}) {
  if(!capped)return '';
  return `<div class="call-pool">跟注后可争底池 <b title="${fmt(gross)} 筹码">${money(gross,state.bb)}</b>
    <small>含本次跟注 · 按当前投入${state.rake_bps?' · 抽水前':''}</small></div>`;
}
function lastOwnDecision(doc) {
  if(doc?.hand?.street!=='finished'||!doc.replay?.length||window.riverAccount?.canStudy===false)return -1;
  const seat=doc.hand.seats.findIndex(s=>s.roster_index===doc.me);
  if(seat<0)return -1;
  for(let i=doc.replay.length-2;i>=0;i--){
    const f=doc.replay[i];
    if(f.actor===seat&&f.legal&&f.seats[seat]?.roster_index===doc.me)
      return window.historyStudy?.prepare(doc.replay,i,doc.me)?i:-1;
  }
  return -1;
}
function settlement(h) {
  const bb=h.bb||state.bb;
  const amount=n=>esc(!n&&tableSettings.bb?'0 BB':money(n,bb));
  const events=h.events||[],awards=events.filter(e=>e.kind==='payout');
  const layout=splitPots(h);
  const pots=layout?`<details class="split-awards"><summary>查看分池</summary>${layout.pots.map(({index,gross})=>{
    const fee=events.reduce((sum,e)=>sum+(e.kind==='rake'&&e.pot_index===index?e.amount:0),0);
    const prizes=awards.filter(e=>e.pot_index===index).map(e=>esc(h.seats[e.seat].name)+' 分得 '+amount(e.amount));
    return `<div><b>${potName(index)} ${amount(gross)}</b>${fee?' · 抽水 '+amount(fee):''}${prizes.length?' · '+prizes.join('、'):''}</div>`;
  }).join('')}</details>`:'';
  const me=h.seats.findIndex(s=>s.roster_index===state.me);
  let result;
  if(me>=0){
    // Final paid excludes uncalled returns. Payouts are already net of
    // table rake. A rebuy can change the roster balance after this hand.
    const paid=h.seats[me].paid,payout=h.payouts[me],net=payout-paid;
    const returned=events.reduce((sum,e)=>sum+(e.kind==='return'&&e.seat===me?e.amount:0),0);
    result=`<strong class="hand-net ${net>0?'gain':net<0?'loss':''}" data-net="${net}">本手${net>0?'净赢 +':net<0?'净输 −':'持平 '}${amount(Math.abs(net))}${tableSettings.bb?'':' 筹码'}</strong>
      <small class="hand-parts"><span>分得 ${amount(payout)}</span><span>实投 ${amount(paid)}</span>${returned?'<span>退回 '+amount(returned)+'</span>':''}</small>`;
  }else{
    result=h.seats.map((p,i)=>h.payouts[i]?`<strong>${esc(p.name)}</strong> 分得 ${amount(h.payouts[i])}`:'').filter(Boolean).join(' · ');
  }
  const retry=lastOwnDecision(state)>=0;
  return `<div class="results"><div class="hand-summary">${result}${h.rake?'<small>全桌抽水 '+amount(h.rake)+'</small>':''}${pots}</div>
    <div class="hand-actions">${retry?'<button class="retry-hand" data-ui="hand-report">整手复盘</button><button data-ui="retry-hand" aria-label="重练最后一次行动">重练最后一步</button>':''}
    ${state.replay?.length?'<button data-ui="replay">回放本手</button>':''}<button class="plain" data-ui="export">保存牌谱 ↓</button></div></div>`;
}
// One local intent, scoped to a single street. The server still validates
// the current actor, legal action and revision at submission time.
let preAction=null;
function pendingSeat(s) {
  const h=s?.hand;
  if(!h||h.street==='finished'||h.review_paused||h.timeout_ready||h.actor==null)return null;
  const seat=h.seats.find(p=>p.roster_index===s.me);
  if(!seat||seat.state!=='active'||!seat.stack)return null;
  const quote=h.legal||h.pre_action;
  if(!quote)return null;
  return {seat,add:quote.call_add,price:seat.bet+quote.call_add,check:quote.check};
}
function reconcilePreAction(next) {
  if(!preAction)return;
  const q=preAction, p=pendingSeat(next);
  if(!p||q.ticket!==ticket||q.room!==next.room||q.me!==next.me||q.hand!==next.hand_no||
    q.street!==next.hand.street||q.bet!==p.seat.bet||q.stack!==p.seat.stack){
    preAction=null;
    return;
  }
  if(q.action==='check-fold'&&p.add)q.action='fold';
  if((q.action==='check'&&p.add)||(q.action==='call'&&p.price!==q.price)){
    preAction=null;
    message('下注额已变，已取消预选');
  }
}
function preselect(button) {
  const p=pendingSeat(state);
  if(!p||!connected||!ticket||state.hand.legal||tableMotion||!button.isConnected||
    button.dataset.seq!==String(state.seq))return;
  claimControls(state);
  const action=button.dataset.preaction;
  preAction=preAction?.action===action?null:{
    ticket,action,room:state.room,me:state.me,hand:state.hand_no,street:state.hand.street,
    price:p.price,bet:p.seat.bet,stack:p.seat.stack
  };
  for(const b of el('below').querySelectorAll('[data-preaction]'))
    b.setAttribute('aria-pressed',String(preAction?.action===b.dataset.preaction));
}
function runPreAction() {
  if(!preAction||working||tableMotion||!connected||!state?.hand?.legal)return;
  reconcilePreAction(state);
  if(!preAction)return;
  const h=state.hand, l=h.legal, actor=h.seats[h.actor], q=preAction;
  preAction=null;
  if(actor.roster_index!==state.me||q.ticket!==ticket||el('all-in-preview'))return;
  let action=q.action;
  if(action==='check-fold')action=l.check?'check':'fold';
  if(action==='call'&&(l.check||l.call_add!==q.price-q.bet||l.call_add>=actor.stack))return;
  if(action==='check'&&!l.check||action==='fold'&&l.check)return;
  command(action,{},state.seq);
}
function preActions(actor) {
  const p=pendingSeat(state);
  const waiting=`等待 <strong>${esc(actor?.name||'下一位玩家')}</strong> 行动`;
  if(!p)return `<div class="waiting" role="status">${waiting}</div>`;
  const option=(key,text)=>`<button type="button" data-seq="${state.seq}" data-preaction="${key}" aria-pressed="${preAction?.action===key}"><span></span>${text}</button>`;
  const choices=p.add?option('fold','弃牌')+(p.add<p.seat.stack?option('call','跟注 '+wagerMoney(p.add)):''):
    p.check?option('check','过牌')+option('check-fold','过牌 / 弃牌'):
      option('fold',p.price?'遇加注弃牌':'遇下注弃牌');
  return `<div class="action-dock pre-actions"><div class="waiting" role="status">${waiting}</div>
    <div role="group" aria-label="预选行动"><small>预选</small>${choices}</div></div>`;
}
function actionContext(h){
  const l=h.legal, actor=h.seats[h.actor];
  if(l.check){
    if(h.street==='preflop')return l.min_raise_to!=null?'大盲可过牌或加注':'大盲可过牌';
    return street[h.street]+' · 可过牌';
  }
  if(l.call_add===actor.stack)return '跟注需全压';
  if(!l.all_in)return h.seats.some((s,i)=>i!==h.actor&&s.state==='active')?'未达再加注条件':'对手已全压';
  return canSizeRaise(l)?'跟注需 '+wagerMoney(l.call_add):'加注需全压';
}
function dock(h) {
  if(h.street==='finished')return settlement(h);
  const actor=h.seats[h.actor];
  if(!connected)return '<div class="waiting" role="status">连接中断，正在尝试恢复… '+reconnectExit()+'</div>';
  if(h.review_paused){
    if(working||savedReview||el('coach-panel'))return '';
    return '<div class="waiting review-pause" role="status">行动已生效，未能恢复点评 <button class="primary" data-cmd="resume_review">继续对局</button></div>';
  }
  if(h.timeout_ready){
    const name=actor?.roster_index===state.me?'你':esc(actor?.name||'当前玩家');
    const policy=soloRoom()?'继续后，':'系统将自动操作，';
    return `<div class="waiting" role="status"><div><strong>${name}</strong> 已超时<br><small>${policy}能过牌就过牌，否则弃牌</small></div>
      <button class="primary" data-cmd="advance">继续对局</button></div>`;
  }
  if(!h.legal||actor?.roster_index!==state.me)
    return preActions(actor);
  const l=h.legal,raise=canSizeRaise(l),quote=callQuote(h),allInCall=l.call_add===actor.stack;
  const live=h.seats.some(p=>p.bet>0);
  return `<div class="action-dock">
    <div class="your-turn"><h3>轮到你了</h3>
      <small>${actionContext(h)}</small>
      ${raise?`<small id="raise-bb">${esc(wagerPreview(l.min_raise_to,live))}</small>`:''}
    </div>
    ${contestableAfterCall(quote)}
    ${sizing(h)}
    <div class="moves">
    ${!l.check?'<button class="danger" data-cmd="fold">弃牌</button>':''}
    <button data-cmd="${l.check?'check':'call'}" class="${raise?'':'primary'}"${allInCall?' aria-haspopup="dialog"':''}>${quote.title}${quote.add?'<b>'+wagerMoney(quote.add)+'</b>':''}</button>
    ${raise?`<button class="primary" data-cmd="raise_to"><span id="raise-verb"></span><b id="raise-label"></b>${actor.bet?'<small id="raise-extra">再投入 <span></span></small>':''}</button>`:''}
    ${l.all_in&&!allInCall?`<button class="jam" data-cmd="all_in" aria-haspopup="dialog">${actor.bet?'全压至':'全压'}<b>${wagerMoney(actor.bet+actor.stack)}</b>${actor.bet?'<small>再投入 <span>'+wagerMoney(actor.stack)+'</span></small>':''}</button>`:''}
    </div></div>`;
}
function soloRoom() {
  return state.players.every((p,i)=>i===state.me||p.kind!=='human');
}
// Shortcuts only move focus. Native activation takes the normal command path,
// including the seat, turn, amount and all-in checks.
const defaultKeys={enabled:false,fold:'F',call:'C',raise_to:'R'};
const keyLabels={fold:'弃牌',call:'过牌 / 跟注',raise_to:'下注 / 加注'};
const keyPref='pokerlab.table.keys.v1';
function parseKeys(raw){
  const result={enabled:raw.enabled===true};
  const seen=new Set();
  for(const name of Object.keys(keyLabels)){
    const letter=raw[name];
    if(typeof letter!=='string'||!/^[a-z]$/i.test(letter))throw Error('每项请输入一个英文字母');
    if(seen.has(letter.toUpperCase()))throw Error('每个动作需要不同的按键');
    result[name]=letter.toUpperCase();
    seen.add(result[name]);
  }
  return result;
}
let tableKeys=defaultKeys;
try{const saved=localStorage.getItem(keyPref);if(saved)tableKeys=parseKeys(JSON.parse(saved));}catch{}
function labelTableKeys(){
  const tool=document.querySelector('[data-ui=shortcuts]');
  if(tool)tool.dataset.enabled=String(tableKeys.enabled);
  for(const b of document.querySelectorAll('#below .moves [data-cmd]')){
    const cmd=b.dataset.cmd;
    const key=tableKeys[cmd==='check'?'call':cmd];
    if(tableKeys.enabled&&key)b.setAttribute('aria-keyshortcuts',key);
    else b.removeAttribute('aria-keyshortcuts');
  }
}
function editTableKeys(){
  const options=Object.entries(keyLabels).map(([name,label])=>
    `<label>${label}<input name="${name}" type="text" maxlength="1" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>`).join('');
  modal('牌桌快捷键',`<form id="table-keys">
    <label>启用快捷键<input type="checkbox" name="enabled" role="switch"></label>
    <fieldset>${options}</fieldset>
    <small>字母选中动作，数字 1–4 选择快捷金额。按 Enter 确认，Esc 取消选择。全压需再次确认。</small>
    <div role="alert"></div>
    <div class="key-buttons"><button type="button" id="key-defaults">恢复默认</button><button class="primary">保存</button></div>
  </form>`);
  const form=el('table-keys'),fields=form.elements,issue=form.querySelector('[role=alert]');
  let original=tableKeys;
  const refresh=()=>{
    form.querySelector('fieldset').disabled=!fields.enabled.checked;
    issue.textContent='';
  };
  const fill=keys=>{
    fields.enabled.checked=keys.enabled;
    for(const name of Object.keys(keyLabels))fields[name].value=keys[name];
    refresh();
  };
  fill(tableKeys);
  form.oninput=refresh;
  form.onfocusin=e=>{if(e.target.type==='text')e.target.select();};
  el('key-defaults').onclick=()=>{original=defaultKeys;fill(original);};
  form.onsubmit=e=>{
    e.preventDefault();
    try{
      tableKeys=fields.enabled.checked?parseKeys({...Object.fromEntries(new FormData(form)),enabled:true}):{...original,enabled:false};
    }catch(err){issue.textContent=err.message;return;}
    try{localStorage.setItem(keyPref,JSON.stringify(tableKeys));}catch{message('当前设置仅在刷新前有效');}
    labelTableKeys();
    el('dialog').close();
  };
}
function clearTableKey(){
  if(document.activeElement?.matches('#below .moves [aria-keyshortcuts]'))document.activeElement.blur();
}
window.addEventListener('blur',clearTableKey);
document.addEventListener('visibilitychange',()=>{if(document.hidden)clearTableKey();});
document.addEventListener('keydown',e=>{
  if(!tableKeys.enabled||!e.isTrusted||e.defaultPrevented||e.ctrlKey||e.altKey||e.metaKey||e.shiftKey||
     e.isComposing||document.hidden||!document.hasFocus()||document.querySelector('dialog[open]')||
     e.target.isContentEditable||e.target.closest('input,textarea,select,[role=textbox]'))return;
  if(e.key==='Escape'){clearTableKey();return;}
  const h=state?.hand;
  if(!ticket||working||!connected||tableMotion||!h?.legal||h.timeout_ready||h.review_paused||
     h.seats[h.actor]?.roster_index!==state.me||h.turn_deadline_ms&&h.turn_deadline_ms<=Date.now()+serverOffset)return;
  const key=e.key.toUpperCase();
  const preset=/^[1-4]$/.test(key);
  if(!preset&&!Object.values(tableKeys).includes(key))return;
  e.preventDefault();
  if(e.repeat)return;
  clearTableKey();
  if(preset){
    const size=document.querySelectorAll('#below .quick [data-target]')[Number(key)-1];
    if(!size||size.disabled)return;
    raiseAmount(size.dataset.target);
  }
  const action=preset?tableKeys.raise_to:key;
  document.querySelector(`#below .moves [aria-keyshortcuts="${action}"]:enabled`)?.focus();
});
function tableTools(h) {
  const toggle=(key,label,hint)=>`<button data-ui="${key}" title="${hint}" aria-pressed="${tableSettings[key]}">${label}</button>`;
  return `<div class="table-tools">
    ${!h||h.street==='finished'?'<button data-ui="sizing" title="设置快捷下注">快捷下注</button>':''}
    ${soloRoom()?toggle('coach','行动点评','每次行动后暂停，比较各选项的预期收益'):''}
    ${h?.legal&&!h.timeout_ready&&!gameHub?.guest?'<button data-ui="hint">提示</button>':''}
    ${state.top_up?.after_hand&&!h?.timeout_ready&&!h?.review_paused&&(state.top_up.min||state.top_up.pending)?
      `<button data-ui="reserve_rebuy" aria-haspopup="dialog">${state.top_up.pending?'本手后补至 '+fmt(state.top_up.pending):'预约补充筹码'}</button>`:''}
    ${gameHub&&soloRoom()&&h&&h.street!=='finished'?'<button data-ui="leave">离桌</button>':''}
    ${toggle('bb','BB','切换大盲与筹码输入和显示')}
    <select data-ui="motion" aria-label="牌桌动画速度" title="牌桌动画速度">
      ${[1,2,0].map(s=>`<option value="${s}" ${s===(tableSettings.motion?tableSpeed:0)?'selected':''}>${s?'动画 '+s+'×':'无动画'}</option>`).join('')}
    </select>
    ${h?'<button data-ui="log">记录</button>':''}
    <button data-ui="shortcuts" title="牌桌快捷键" aria-label="牌桌快捷键" aria-haspopup="dialog">
      <svg width="19" height="16" viewBox="0 0 22 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><rect x="1" y="1" width="20" height="14" rx="3"/><path d="M5 5h.2 M9 5h.2 M13 5h.2 M17 5h.2 M5 8h.2 M9 8h.2 M13 8h.2 M17 8h.2 M7 11h8"/></svg>
    </button>
    </div>`;
}
function render() {
  if(!state)return; // The lobby also changes the shared coaching preference.
  stopTableMotion();
  el('setup').hidden=true;
  const h=state.hand,inPlay=h&&h.street!=='finished';
  el('room-panel').hidden=!!inPlay;
  // Removing a seat clears the old deal. Stay at the table between hands
  // instead of returning the player to the original room setup layout.
  const atTable=!!h||state.hand_no>0;
  document.querySelector('main').classList.toggle('at-table',atTable);
  const joined=state.players.map((p,i)=>({...p,roster_index:i}));
  if(!h)while(joined.length<state.capacity)joined.push(null);
  const seats=h?h.seats.map(p=>{
    const roster=state.players[p.roster_index],same=roster?.name===p.name;
    return {...p,roster_index:same?p.roster_index:-1,online:same?roster.online:undefined,stack:!inPlay&&same?roster.stack:p.stack};
  }):joined;
  const tournament=state.mode==='tournament';
  el('table-head').innerHTML=`<div class="hand-info"><h2>${h?'第 '+state.hand_no+' 手':atTable?'下一手':'等待发牌'}</h2>
    <span class="status ${connected?'':'bad'}">${!connected?'重连中':h?street[h.street]:'已入座'}</span>
    <small>${tournament?'Lv. '+state.level+' · ':''}${fmt(state.sb)} / ${fmt(state.bb)}${state.ante?' · 前注 '+fmt(state.ante):''}</small>
    <button class="copy-button" data-ui="copy" title="复制房间号">${esc(state.room)} ${icon('copy')}</button></div>
    ${tableTools(h)}`;
  // During a runout the server has already settled the hand. Defer the
  // balance sheet, log and results until the actual flights have ended.
  const settling=showTable(seats,h,state.me);
  if(settling){
    el('table-head').querySelector('.status').textContent='结算中';
    el('room-panel').hidden=true;
  }
  el('below').innerHTML=settling?'<div class="waiting settlement-clock"><span id="settlement-step" role="status">本手结算</span><button type="button" class="plain" id="skip-result">直接看结果</button></div>':h?dock(h):'';
  if(settling)el('skip-result').onclick=skipTableMotion;
  if(el('raise'))showRaise();
  labelTableKeys();
  if(h?.street==='finished'&&!settling)
    window.riverShowdown?.mount(el('below').querySelector('.hand-actions'),h,state.me);
  updateTurnClock();
  const visibility=gameHub&&!gameHub.guest&&state.host&&typeof state.listed==='boolean'?
    `<label class="list-room">在大厅公开<input type="checkbox" data-list-room role="switch"${state.listed?' checked':''}${connected?'':' disabled'}></label>`:
    `<span class="eyebrow">${state.capacity} 人桌</span>`;
  const room=`<div class="room-title"><h2>${tournament?'锦标赛 · 第 '+state.level+' 级':'我的房间'}</h2><small class="compact-seats">入座 ${state.players.length} / ${state.capacity}</small>${visibility}</div>
    ${tournament?`<small>前注 ${fmt(state.ante)} · ${state.hands_left_in_level==null?'末级盲注固定':state.hands_left_in_level?'本级剩余 '+fmt(state.hands_left_in_level)+' 手':'下一手升盲'} · ${state.tournament_started?'席位已锁定':'开赛后锁定席位'}</small>`:
      state.ante||state.rake_bps?`<small>前注 ${fmt(state.ante)} · 抽水 ${state.rake_bps/100}% · 封顶 ${fmt(state.rake_cap)}</small>`:''}
    <div class="room-details"><div><small>小盲 / 大盲</small><b>${fmt(state.sb)} / ${fmt(state.bb)}</b></div><div><small>买入范围</small>
    <b>${fmt(state.min_buy_in)} – ${fmt(state.max_buy_in)}</b></div></div>`;
  el('room-panel').innerHTML=inPlay||settling?'':(atTable?
    `${waitingSeats(h)}<div class="next-hand">${roomButtons()}</div><details class="manage"><summary>房间与座位</summary>${room}${roster()}</details>`:
    room+roster()+'<div class="room-actions">'+roomButtons()+'</div>');
  updateDealClock();
  if(!connected&&!inPlay)el('room-panel').insertAdjacentHTML('beforeend',reconnectExit());
  if(el('continue-play'))el('continue-play').disabled=!connected&&!!h?.review_paused;
  if(!connected)document.querySelectorAll('[data-cmd],[data-ui]:not([data-ui=reset])').forEach(b=>b.disabled=true);
  if(connected)trackTableMotion(!!settling);
  syncUpdateWindow();
  if(preAction&&h?.legal&&!tableMotion)queueMicrotask(runPreAction);
  if(!settling&&el('dialog').open&&el('dialog-content').querySelector('.events')&&h)showLog();
  document.title=(h?.review_paused?'点评暂停 · ':h?.timeout_ready?'行动超时 · ':h?.legal?'轮到你了 · ':'')+'PokerLab · '+state.room;
}
function showLog() {
  modal('第 '+state.hand_no+' 手 · 行动记录',activity(state.hand));
  const events=document.querySelector('.events');
  events.scrollTop=events.scrollHeight;
}
function raiseAmount(n) {
  const input=el('raise');
  if(!input)return;
  if(n!=null)raiseDraft={chips:Number(n)};
  else{
    const raw=input.value,bb=tableSettings.bb;
    raiseDraft={raw,bb,chips:bb?bbToChips(raw,state.bb):input.valueAsNumber};
  }
  showRaise(n==null);
}
function showRaise(typing=false){
  const input=el('raise'),slider=el('slider');
  const lo=Number(slider.min),hi=Number(slider.max);
  const {chips,raw,bb}=raiseDraft??{chips:lo};
  const valid=Number.isSafeInteger(chips)&&chips>=lo&&chips<=hi;
  // Keep unfinished text in its original unit across redraws. In the other
  // unit an invalid draft stays blank and can never become a legal wager.
  if(!typing)input.value=bb===tableSettings.bb?raw:valid?raiseText(chips):'';
  const limits=raiseText(lo)+' – '+raiseText(hi)+(tableSettings.bb?' BB':' 筹码');
  input.setCustomValidity(valid?'':limits);
  if(valid)slider.value=chips;
  slider.setAttribute('aria-valuetext',wagerMoney(Number(slider.value)));
  const h=state.hand,actor=h.seats[h.actor],live=h.seats.some(p=>p.bet>0);
  const jam=valid&&chips===actor.bet+actor.stack;
  const submit=document.querySelector('[data-cmd=raise_to]');
  const shove=document.querySelector('#below .moves [data-cmd=all_in]');
  if(shove)shove.hidden=jam;
  if(jam)submit.setAttribute('aria-haspopup','dialog');
  else submit.removeAttribute('aria-haspopup');
  el('raise-verb').textContent=jam?'全压至':live?'加注到':'下注';
  el('raise-bb').textContent=valid?wagerPreview(chips,live):limits;
  el('raise-label').textContent=valid?wagerMoney(chips):'—';
  const extra=document.querySelector('#raise-extra span');
  if(extra)extra.textContent=valid?wagerMoney(chips-actor.bet):'—';
  document.querySelectorAll('#below [data-target]').forEach(b=>b.setAttribute('aria-pressed',valid&&Number(b.dataset.target)===chips));
  // A response can render the next actor while the previous request is
  // unwinding. Submission and animation guards own that temporary lock.
  submit.disabled=!valid||!connected||!!tableMotion;
}

function modal(title,content) {
  el('dialog-title').textContent = title;
  el('dialog-content').innerHTML=content;
  el('dialog').showModal();
}
function beforeNavigation(destination){
  if(!ticket||!state)return true;
  if(working){
    message('正在提交行动，请稍后再试。');
    return false;
  }
  const active=state.hand&&state.hand.street!=='finished'&&!soloRoom();
  const logout=destination==='logout';
  if(!active&&!logout)return true;
  const dialog=el('dialog');
  if(dialog.open)return false;
  const label=logout?'退出登录':destination==='home'?'返回大厅':'继续前往';
  const warning=logout&&gameHub.guest?'退出后，游客无法回到原座位。':
    active?'牌局会继续，行动超时将自动过牌或弃牌。':'退出登录后，座位只会暂时保留。';
  modal(logout?'退出登录？':'牌局进行中', '<p>'+warning+'</p>'+
    '<form id="navigate-table" method="dialog"><button value="stay" autofocus>留在牌桌</button>'+
      '<button value="go" class="primary">'+label+'</button></form>');
  dialog.returnValue='stay';
  return new Promise(resolve=>dialog.addEventListener('close',()=>resolve(dialog.returnValue==='go'),{once:true}));
}
function confirmAction(title, text, action, fields={}, markup='') {
  const seq = state.seq, snapshot=state;
  const clears=['leave','kick','remove_bot','replace_bots'].includes(action) && state.hand?.street==='finished';
  const warning=clears?`<div class="history-warning">继续操作会清除第 ${state.hand_no} 手的回放。
    <button type="button" id="save-last-hand">保存本手牌谱 ↓</button></div>`:'';
  modal(title,`<p>${esc(text)}</p>${warning}<form id="confirm-action">${markup}<button type="submit" class="primary">${esc(title)}</button></form>`);
  if(clears)el('save-last-hand').onclick=()=>exportHand(snapshot);
  if (action==='add_bot' || action==='replace_bots') {
    const select=el('confirm-action').elements.kind;
    for (const option of el('bot-kind').options) {
      if (option.value) select.add(new Option(option.text,option.value));
    }
    select.value=action==='replace_bots'?'':'steady';
    select.onchange=()=>{el('add-hybrid-note').hidden=select.value!=='hybrid';};
  }
  el('confirm-action').onsubmit = e=>{
    e.preventDefault();
    const vals = Object.fromEntries(new FormData(e.target));
    if (vals.buy_in) vals.buy_in=Number(vals.buy_in);
    if(action==='replace_bots'){
      if(vals.seat==='all')delete vals.seat;
      else vals.seat=Number(vals.seat);
      if(!vals.kind)delete vals.kind;
    }
    el('dialog').close();
    command(action,{...fields,...vals},seq);
  };
}
function exportHand({hand_no,sb,bb,ante,me,hand,replay}) {
  const data={hand_no,sb,bb,ante,me,hand,replay};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const a=document.createElement('a');
  a.href=url;
  a.download='pokerlab-hand-'+hand_no+'.json';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1500);
}
function reconnectExit(){
  return '<button data-ui="reset">'+(gameHub?'返回德州':'返回大厅')+'</button>';
}
function topUp() {
  const s=state,t=s.top_up;
  if(!t?.min||s.mode!=='cash')return;
  const {min,max,pending,after_hand:later}=t,seat=ticket;
  const balance=s.players[s.me].stack;
  const target=pending||Math.min(max,Math.max(min,s.buy_in>balance?s.buy_in:max));
  modal(later?'预约补充筹码':'补充筹码',`
    <form id="confirm-action" class="top-up">
      <div class="row"><span>当前筹码</span><b>${fmt(balance)}</b></div>
      <label for="top-target">补到 <small>${fmt(min)} – ${fmt(max)}</small></label>
      <div class="row"><input id="top-target" name="buy_in" type="number" inputmode="numeric" required min="${min}" max="${max}" step="1" value="${target}">
        <button id="top-max" type="button">补到上限</button></div>
      <div id="top-delta" aria-live="polite"></div>
      <div class="row">${pending?'<button class="plain" type="button" id="top-cancel">取消预约</button>':''}
        <button type="submit" class="primary">${later?(pending?'修改预约':'确认预约'):'确认补充'}</button></div>
    </form>`);
  const input=el('top-target'),form=el('confirm-action');
  const refresh=()=>{
    const amount=input.valueAsNumber,ok=input.validity.valid;
    form.querySelector('[type=submit]').disabled=!ok||amount===pending;
    el('top-delta').textContent=!ok?'请输入范围内的整数':later?
      '本手结束后，筹码不足 '+fmt(amount)+' 时自动补到该金额，仅此一次。':'增加 '+fmt(amount-balance)+' 筹码';
  };
  input.oninput=refresh;
  el('top-max').onclick=()=>{input.value=max;refresh();};
  const apply=amount=>{
    if(!connected||working||tableMotion||seat!==ticket||state.hand_no!==s.hand_no||
      state.top_up?.after_hand!==later||state.top_up.revision!==t.revision)return;
    el('dialog').close();
    if(later)command('reserve_rebuy',{buy_in:amount,rebuy_revision:t.revision},state.seq);
    else command('rebuy',{buy_in:amount},s.seq);
  };
  if(pending)el('top-cancel').onclick=()=>apply(0);
  form.onsubmit=e=>{e.preventDefault();if(input.validity.valid)apply(input.valueAsNumber);};
  refresh();
}
async function roomTool(ui,seat) {
  if(ui==='rebuy'||ui==='reserve_rebuy')return topUp();
  if (ui==='shortcuts'&&state)return editTableKeys();
  if (ui==='sizing'&&state) return editSizes();
  if (ui==='log')return showLog();
  if (['bb','coach'].includes(ui)){
    toggleTableSetting(ui);
    return;
  }
  if (ui==='hint') return trainingHint();
  if (ui==='reset') { reset();if(gameHub)offerResume();return; }
  if (!state) return;
  if (ui==='copy') {
    const code=state.room;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(code).then(()=>message('已复制房间号 '+code)).catch(()=>message('房间号 '+code));
    } else modal('分享房间号',`<p>请在同一服务器的「加入房间」页输入</p><input readonly value="${esc(code)}" aria-label="房间号">`);
  } else if (ui==='invite') {
    if(gameHub?.guest)return;
    const owner=ticket;
    let url;
    try {
      url=gameHub?new URL(await gameHub.invite(state.room,state.buy_in)):new URL('/',location.origin);
      if(owner!==ticket)return;
      if(!gameHub)url.hash=new URLSearchParams({join:state.room,buyin:state.buy_in});
    } catch(e) {message(e.message||'未能生成邀请链接');return;}
    const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
    modal('邀请好友',`<p>${local?'此链接仅限本机使用。':gameHub?'好友可以登录账号或以游客身份加入。':'好友打开链接后即可填写昵称入座。'}</p>
      <label>房间号<input readonly value="${esc(state.room)}"></label>
      <label>邀请链接<input id="invite-url" readonly value="${esc(url.href)}"></label>
      <button class="primary" id="copy-invite">复制邀请链接</button>`);
    el('copy-invite').onclick=async()=>{
      try {
        await navigator.clipboard.writeText(url.href);
        message('邀请链接已复制');
        if(el('invite-url')?.value===url.href)el('dialog').close();
      } catch {
        el('invite-url')?.select();
        if(el('copy-invite')) el('copy-invite').textContent='请复制已选中的链接';
      }
    };
  } else if (ui==='leave') {
    const notice=state.tournament_started&&!soloRoom()?'离桌后由 AI 接手，本场无法重新入座。':'离开后本次入座的虚拟筹码不会保留。';
    confirmAction('确认离桌',notice+(recentSeat?'本标签页的最近牌局也会清空。':''),'leave');
  } else if(ui==='transfer'){
    confirmAction('转让房主','将房主权限交给 '+state.players[seat].name+'？','transfer',{seat});
  } else if (ui==='manage') {
    const manage=el('room-panel').querySelector('.manage');
    if(manage){
      manage.open=true;
      manage.querySelector('summary').focus();
      manage.scrollIntoView({block:'nearest',behavior:'instant'});
    }
  } else if (ui==='remove') {
    const p=state.players[seat];
    const warning=gameHub&&p.kind==='human'?'该玩家不能重回本桌，已发出的邀请将失效。':'';
    confirmAction('移除玩家','确认移除 '+p.name+'？'+warning,p.kind==='human'?'kick':'remove_bot',{seat});
  } else if (ui==='add_bot' || ui==='replace_bots') {
    const replace=ui==='replace_bots';
    const min=state.min_buy_in;
    const max=state.max_buy_in;
    const initial=Math.min(max,Math.max(min,replace||state.players[state.me].stack===0?state.buy_in:state.bb*100));
    const kinds=`<div><label>AI 类型<select name="kind" aria-describedby="add-hybrid-note">${replace?'<option value="">保留原策略</option>':''}</select></label>
      <small id="add-hybrid-note" class="strategy-note" aria-live="polite" hidden>${hybridRule}</small></div>`;
    if(replace){
      const bots=emptyBots();
      if(!state.host || !bots.length)return;
      const all=bots.length>1?`<option value="all"${soloRoom()?' selected':''}>全部 ${bots.length} 位 AI</option>`:'';
      const options=bots.map(p=>`<option value="${state.players.indexOf(p)}">${esc(p.name)} · ${typeName[p.kind]}</option>`).join('');
      confirmAction('更换 AI','新对手将坐在原来的位置，你的筹码不变。',ui,{},
        `<label>更换对象<select name="seat">${options}${all}</select></label>
        ${kinds}<label>每位 AI 买入 <small>${fmt(min)} – ${fmt(max)} 筹码</small>
        <input name="buy_in" type="number" inputmode="numeric" required min="${min}" max="${max}" value="${initial}"></label>`);
      const form=el('confirm-action'),target=form.elements.namedItem('seat');
      const update=()=>form.querySelector('[type=submit]').textContent=target.value==='all'?
        `更换 ${bots.length} 位 AI`:'更换 '+target.selectedOptions[0].text.split(' · ')[0];
      target.onchange=update;
      update();
      return;
    }
    if(state.mode==='tournament')return confirmAction('添加 AI','固定起始筹码 '+fmt(state.buy_in),ui,{buy_in:state.buy_in},kinds);
    confirmAction('添加 AI',`可选范围 ${fmt(min)} – ${fmt(max)} 筹码`,ui,{},
      `${kinds}<label>买入金额<input name="buy_in" type="number" inputmode="numeric" required min="${min}" max="${max}" value="${initial}"></label>`);
  } else if (ui==='export' && state.hand?.street==='finished') {
    exportHand(state);
  }
}
el('help').onclick=()=>modal('使用说明',gameHub?`
  <p><b>下注</b>　加注框填写本轮要加到的总额，包含已下的筹码。点击「BB」切换大盲和筹码。</p>
  <p><b>重新入座</b>　用原账号打开牌桌，即可回到保留的座位。断线 15 秒后显示离线，房主离线 60 秒后由在线玩家接任。</p>
  <p><b>房间</b>　全员离线后保留 5 分钟。第一手开始前，连续 30 分钟无人操作会关闭房间。</p>
  <p><b>离桌</b>　两手之间可以离桌。离线满 5 分钟后，常规桌在本手结束后释放座位，锦标赛由 AI 接手。</p>
  <p><b>计时</b>　多人桌每次行动限时 60 秒。超时自动过牌，无法过牌时自动弃牌。满足发牌条件后，倒计时 10 秒自动开始下一手。</p>
  <p><b>补充筹码</b>　常规桌可在两手之间补到最高买入额。对局中可预约，本手结算后自动补一次。</p>`:
  `<p><b>人机对战</b>　选择座位数和 AI 人数，点击「开始对战」。也可以先入座，再开始发牌。</p>
  <p><b>下注</b>　点击「BB」可按大盲输入金额。实际下注四舍五入到整筹码，切换单位保留下注总额。</p>
  <p><b>练习与分析</b>　「练习」按设定的范围和行动树计算预期收益（EV）。人机对战开启「行动点评」后，每次行动都会暂停，方便比较各选项的模拟 EV。本手结束后，点「整手复盘」可逐步重练。</p>
  <p><b>大桌混合</b>　${hybridRule}</p>
  <p><b>多人对战</b>　建房后把邀请链接发给好友。好友也可在同一服务器输入房间号加入。</p>
  <p><b>牌桌规则</b>　无限注德州扑克使用虚拟筹码。加注框填写本轮下注总额。常规桌可在两手之间补充筹码、调整 AI 或离桌。锦标赛开赛后锁定座位，直到只剩一人持有筹码。</p>
  <p><b>重新连接</b>　连接中断时，请刷新原标签页。</p>
  <p><b>退出登录</b>　常规桌请先离桌再退出登录。锦标赛请等比赛结束。</p>`);
el('dismiss').onclick=()=>el('dialog').close();
el('room-panel').addEventListener('change',async e=>{
  const toggle=e.target;
  if(!toggle.matches('[data-list-room]'))return;
  const seat=ticket,expanded=!!toggle.closest('.manage[open]');
  toggle.disabled=true;
  await command('set_listing',{listed:toggle.checked});
  if(seat!==ticket)return;
  const current=el('room-panel').querySelector('[data-list-room]');
  if(!current)return;
  current.checked=state.listed;
  current.disabled=!connected;
  const details=current.closest('.manage');
  if(expanded&&details)details.open=true;
  current.focus({preventScroll:true});
});
document.addEventListener('click',ev=>{
  const button=ev.target.closest('button');
  if (!button || button.disabled || working) return;
  const d=button.dataset;
  if (d.preaction) preselect(button);
  else if (d.mode) modeSelect(d.mode);
  else if (d.bb || d.blinds) {
    if(d.blinds)[el('sb').value,el('bb').value]=d.blinds.split('/');
    else depths.set('buyin',Number(d.bb));
    closePresets();
    el('entry').querySelector('[aria-controls="'+(d.blinds?'blind-presets':'presets')+'"]').focus();
    el('form-error').hidden=true;
    updateChipsFromDepth();
    updateSetup();
  }
  else if (d.target) raiseAmount(d.target);
  else if (d.ui) roomTool(d.ui,Number(d.seat));
  else if (d.cmd==='raise_to') {
    if (el('raise').reportValidity()) command(d.cmd,{to:raiseDraft?.chips??state.hand.legal.min_raise_to});
  } else if (d.cmd) command(d.cmd);
});
document.addEventListener('input',ev=>{
  if (ev.target.id==='slider') raiseAmount(ev.target.value);
  if (ev.target.id==='raise') raiseAmount();
});

const entryFragment=location.hash;
const invitation=new URLSearchParams(entryFragment.slice(1));
if(gameHub){
  if(gameHub.setUpdateWindow){
    const observer=new MutationObserver(syncUpdateWindow);
    document.querySelectorAll('#history,#study,#dialog,#review-insight,#review-sizes')
      .forEach(node=>observer.observe(node,{attributeFilter:['open']}));
    // Standalone showdown and all-in dialogs are appended only while open.
    observer.observe(document.body,{childList:true});
    syncUpdateWindow();
  }
  window.riverAccount.guardNavigation(beforeNavigation);
  resetEntryName();
  el('name-wrap').querySelector('span').textContent='本桌昵称';
  el('nickname').maxLength=20;
  el('nickname').placeholder='1–10 个字符';
  window.addEventListener('gamedock:profile',resetEntryName);
  if(gameHub.guest){
    invitation.set('join',gameHub.room);
    el('setup').classList.add('guest');
    el('setup').querySelector('.tabs').hidden=true;
    el('code').readOnly=true;
    el('load-history').hidden=true;
  }
}
const hasInvite=/^[A-Z0-9]{6}$/.test(invitation.get('join')||'');
if(hasInvite){
  el('code').value=invitation.get('join');
  const amount=Number(invitation.get('buyin'));
  if(Number.isSafeInteger(amount)&&amount>=1&&amount<=1e9)guestBuyIn=String(amount);
  modeSelect('join');
} else modeSelect('solo');
function offerResume(){
  const button=el('resume-seat');
  button.hidden=false;
  button.textContent='返回牌桌';
  button.onclick=()=>restoreSeat(true);
}
async function restoreSeat(manual=false){
  if(restoring||working||ticket)return;
  let saved;
  try{saved=JSON.parse(sessionStorage.getItem(keepKey));}catch{}
  if(gameHub){
    // Keep the lobby editable while checking for a prior seat. Only joining
    // or dealing depends on that check, including after a network retry.
    restoring=true;
    entryReady=false;
    entryControls();
    try{
      // A stored ticket is only a local cache. A newly signed-in device
      // resumes the same room, and cannot replay a stale deal or join.
      const current=await request('platform/resume');
      if(!current.active){
        saved=null;
        el('resume-seat').hidden=true;
        if(manual)message('没有保留的座位');
      }else if(current.token!==saved?.token||current.room!==saved?.room){
        saved=current;
      }
    }catch{
      offerResume();
      el('resume-seat').textContent='重新连接牌桌';
      restoring=false;
      entryControls();
      return;
    }
    restoring=false;
  }
  entryReady=true;
  if(saved?.room&&saved?.token){
    setSeat(saved,true);
    if(hasInvite&&saved.room!==invitation.get('join'))message('已回到原牌桌，离桌后可加入受邀房间。');
    poll();
  }
  try{
    if(!saved?.token)sessionStorage.removeItem(keepKey);
    if(!recentSeat)sessionStorage.removeItem(window.riverAccount.recentKey);
  }catch{}
  entryControls();
}
window.riverAccount.ready.then(ok=>{
  if(!ok||archiveId)return;
  // Signing in reloads this page. Keep the invite through that reload.
  if(hasInvite && location.hash===entryFragment)
    history.replaceState(history.state,'',location.pathname+location.search);
  restoreSeat();
});

// Standalone study tool, using only data typed into this form.
const tokens = id => el(id).value.trim().split(/[\s,，]+/).filter(Boolean);
function refreshStudy() {
  const board = tokens('river');
  el('analysis').replaceChildren();
  el('river-cards').innerHTML = board.length===5 && board.every(c=>/^[2-9TJQKA][cdhs]$/.test(c))
    ? board.map(card).join('') : '';
}
el('close-study').onclick=()=>el('study').close();
if (location.hash==='#river'){refreshStudy();el('study').showModal();}
el('solve').oninput=refreshStudy;
function studyInput() {
  return {board:tokens('river'),oop:tokens('oop'),ip:tokens('ip'),
    pot:value('pot'),bet:value('bet'),iterations:value('iterations')};
}
function frequencies(title,rows,key) {
  return '<div><h3>'+title+'</h3>'+rows.map(row=>{
    const freq=(row[key]*100).toFixed(1)+'%';
    return '<div class="freq">'+esc(row.combo)+'<span style="--p:'+freq+'"></span><b>'+freq+'</b></div>';
  }).join('')+'</div>';
}
el('solve').onsubmit=async ev=>{
  ev.preventDefault();
  const data=studyInput(), out=el('analysis');
  if (data.board.length!==5 || !data.board.every(c=>/^[2-9TJQKA][cdhs]$/.test(c)) ||
      ![data.oop,data.ip].every(r=>r.length && r.length<=64 && r.every(c=>/^([2-9TJQKA][cdhs]){2}$/.test(c)))) {
    out.textContent='请填写五张公共牌，每方输入 1 至 64 个具体组合，例如 AsAd。';
    return;
  }
  el('compute').disabled=true;
  out.textContent='正在计算…';
  try {
    const r=await request('solve/river',data);
    if (JSON.stringify(data)!==JSON.stringify(studyInput())) return;
    out.innerHTML='<div class="row"><b>先手 EV '+r.oop_ev.toFixed(3)+'</b><b class="accent">差距 '+r.gap.toFixed(4)+'</b></div>'+
      '<small>'+r.pairs+' 个有效对局组合 · '+fmt(r.iterations)+' 次迭代 · 单位为筹码</small>'+
      '<div class="split">'+frequencies('先手下注',r.oop,'bet_freq')+frequencies('后手跟注',r.ip,'call_freq')+'</div>'+
      '<p>EV 包含争取的原底池。差距是双方单独改用最佳回应时能多赢的筹码之和，只衡量上述简化规则。</p>';
    out.scrollIntoView({block:'nearest'});
  } catch(e) { out.textContent=e.message; }
  finally { el('compute').disabled=false; }
};
