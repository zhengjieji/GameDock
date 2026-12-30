'use strict';
const $ = id => document.getElementById(id);
const html=(id,content)=>$(id).innerHTML=content;
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const pct=v=>Number.isFinite(v)?(v*100).toFixed(1)+'%':'—';
const reachPct=v=>v>0&&v<.0005?'＜0.05%':pct(v);
const num=v=>Number.isFinite(v)?String(+v.toFixed(4)):'—';
const gap=n=>Number.isFinite(n)&&n>0 && n<.0001?n.toExponential(2):num(n);
const fields=['pot','stack','max_raises','iterations','target_gap','threads','min_bet'];
const ranks='AKQJT98765432', suits='shdc', glyph={c:'♣',d:'♦',h:'♥',s:'♠'};
const isCard=c=>typeof c==='string' && /^[2-9TJQKA][cdhs]$/.test(c);
const classMap=new Map();
const examples={
  // Editable study ranges. A class token expands to its live suit combinations at submit time.
  study:{
    board:['Js','8s','4d','2c','Kh'],pot:100,stack:150,bets:[33,75],allow_all_in:true,raises:[100],max_raises:1,iterations:300,
    oop:('AA:0.25 KK:0.25 QQ:0.4 JJ TT 99 88 77 66 55 44 33 22 AKs:0.3 AQs AJs ATs A9s A8s A7s A6s A5s A4s A3s A2s '+
      'KQs KJs KTs K9s K8s K7s K6s K5s K4s K3s K2s QJs QTs Q9s Q8s Q7s Q6s JTs J9s J8s J7s J6s T9s T8s T7s '+
      '98s 97s 96s 87s 86s 85s 76s 75s 74s 65s 64s 54s 53s 43s AKo:0.2 AQo AJo ATo A9o:0.5 A8o:0.5 '+
      'KQo KJo KTo K9o:0.5 QJo QTo Q9o:0.5 JTo J9o T9o 98o:0.5 87o:0.5').split(' '),
    ip:('AA KK QQ JJ TT 99 88 77 66 55 44 33 22 AKs AQs AJs ATs A9s A8s A7s A6s A5s A4s A3s A2s '+
      'KQs KJs KTs K9s K8s K7s K6s K5s QJs QTs Q9s Q8s JTs J9s J8s T9s T8s 98s 97s 87s 76s 65s 54s '+
      'AKo AQo AJo ATo KQo KJo KTo QJo QTo JTo').split(' ')
  },
  flop:{board:['As','Kd','2h'],oop:'AhAc 3c4c JsTs KhQh QcQd AdJd QhJh 6s5s Ac5c 2c2d 8h8s 9c8c'.split(' '),
    ip:'KsKc QdQh AcJc Ah5h Ts9s JsJc 6h7h AdQd KcQc 5s4s 3s3h JhTh'.split(' '),
    pot:100,stack:100,bets:[50],raises:[],max_raises:0,algorithm:'dcfr',threads:4,iterations:150,export_runout:[]},
  turn:{board:['As','Kd','2h','7s'],oop:['AhAc','3c4c'],ip:['KsKh','QdQh'],pot:100,stack:100,bets:[50],raises:[100],max_raises:1,iterations:250},
  river:{board:['2c','5d','8s','Jh','Kc'],oop:['AsAd','7h6h','KdQd'],ip:['QcQd','8h8d','AhTs'],pot:100,stack:160,bets:[50,100],raises:[100],max_raises:1,iterations:600},
};
let ranges,player='oop',selected='AA',blockers=new Set(),dirty=false,job=null;
let solved=null,nodes=new Map(),route=[],parents,trainingNodes;
let rootEV=false;
let draftSample=null;
let draftLocks=[],lockedShape=null,originCombos={},busy=false;
let fromReplay=null,selectedLine=[],lineBoard=[];
let pendingResume=null,downloadable=null,readingCheckpoint=false;
let workstation=false,highMemory=false;
const nodeLimit=q=>q.large_tree?300000:110000;
const workstationRequired='此任务需要本机工作站。请保存配置，用 pokerlab --workstation 启动本机服务后再导入。';
const profileReady=fetch('/api/health',{cache:'no-store',signal:AbortSignal.timeout?.(8000)})
  .then(async r=>{
    const health=r.ok?await r.json():null;
    workstation=health?.workstation===true;
    highMemory=workstation&&health.high_memory===true;
  })
  .catch(()=>{workstation=false;}).then(updateProfile);
const comparisons=[];
let comparisonSource;
const hues=['#64d8ae','#eeb86e','#8cb8ff','#c59cf4','#ee9187','#4acecf'];

function fail(msg){throw new Error(msg)}
class RangeInputError extends Error {}
function issue(err) {
  if(err instanceof RangeInputError){
    $('range-entry').open=true;
    $('raw-range').setAttribute('aria-invalid','true');
    $('range-error').hidden=false;
    $('range-error').textContent=err.message;
    $('raw-range').focus();
    $('range-error').scrollIntoView({block:'nearest'});
    return;
  }
  $('problem').hidden=!err;
  const message=err?.message||'';
  const missing=message.match(/Unreachable exact_actions path at (\d+)/);
  const illegal=message.match(/Illegal exact_actions wager (\d+) facing (\d+)/);
  $('problem').textContent=missing?'无法沿指定路线到达下注 '+missing[1]+'。请核对前一步的下注金额和本街菜单。':
    illegal?'面对 '+illegal[2]+' 时无法下注到 '+illegal[1]+'。请核对最小加注和剩余筹码。':
    message.includes('Too many actions at exact_actions node')?'同一决策点最多允许 11 项行动，请减少下注尺寸或指定金额。':message;
  if(err) $('problem').scrollIntoView({block:'nearest'});
}
function guard(fn) {try{issue(null);fn();}catch(e){issue(e);}}
function card(code) {
  if (!isCard(code)) return '<i class="card blank"></i>';
  return `<i class="card face ${'hd'.includes(code[1])?'red':''}"><b>${code[0]==='T'?'10':code[0]}</b><span>${glyph[code[1]]}</span></i>`;
}
const comboParts=c=>[c.slice(0,2),c.slice(2)];
function comboHtml(combo) {
  return '<span class="playing">'+comboParts(combo).map(([r,s])=>`<span class="${'hd'.includes(s)?'warm':''}">${esc(r)}${glyph[s]}</span>`).join(' ')+'</span>';
}
function sortHand(str) {
  if(typeof str!=='string'||str.length!==4)fail('无法识别手牌。');
  const order=c=>ranks.indexOf(c[0])*4+suits.indexOf(c[1]);
  const pair=comboParts(str);
  if(!pair.every(isCard)||pair[0]===pair[1])fail('无法识别手牌 '+str);
  return pair.sort((a,b)=>order(a)-order(b)).join('');
}
for(let a=0;a<13;a++) for(let b=0;b<13;b++){
  const pair=a===b,suited=a<b;
  const p=ranks[Math.min(a,b)],q=ranks[Math.max(a,b)];
  const name=p+q+(pair?'':suited?'s':'o'),combos=[];
  for(const u of suits) for(const v of suits){
    if(pair?suits.indexOf(u)<suits.indexOf(v):(u===v)===suited)combos.push(p+u+q+v);
  }
  classMap.set(name,combos);
}
const unblocked=c=>!comboParts(c).some(k=>blockers.has(k));
const split=s=>s.trim().split(/[\s,，]+/).filter(Boolean);
function readBoard(){
  const board=split($('board').value.replace(/10/g,'T').replace(/[\s,，]/g,'').replace(/(.{2})/g,'$1 '))
    .map(c=>c[0].toUpperCase()+c.slice(1).toLowerCase());
  if(board.length<3||board.length>5||!board.every(isCard)||new Set(board).size!==board.length)fail('请填写 3 到 5 张不同的公共牌，例如 As Kd 2h。');
  return board;
}
function parseRange(rows){
  const map=new Map();
  for(const row of rows){
    let combo,weight;
    if(typeof row==='string'){
      const [hand,w,...rest]=row.split(':');
      if(rest.length)fail('无法识别权重 '+row);
      combo=hand;weight=w===undefined?1:Number(w);
    }else ({combo,weight}=row);
    if(typeof combo!=='string'||!Number.isFinite(weight)||weight<=0)fail('手牌权重必须是正数。');
    for(const key of classMap.get(combo)||[sortHand(combo)])map.set(key,weight);
  }
  return map;
}
function parseRangeText(value){
  const tokens=split(value),map=new Map();
  // Bound repeated expansion before allocating any combinations.
  if(tokens.length>4096)fail('范围文本最多可填 4096 项。');
  for(const token of tokens){
    const [spec,w,...rest]=token.split(':');
    if(rest.length)fail('无法识别权重 '+token);
    const percent=w?.endsWith('%');
    const weight=w===undefined?1:percent?Number(w.slice(0,-1))/100:Number(w);
    if(!Number.isFinite(weight)||weight<=0||percent&&weight>1)fail('无法识别权重 '+token);
    if(spec==='*'){
      if(tokens.length!==1)fail('全范围 * 不能和其他范围混用。');
      for(const keys of classMap.values())for(const hand of keys)map.set(hand,weight);
    }else if(/^(?:[AKQJT2-9][shdc]){2}$/.test(spec)){
      map.set(sortHand(spec),weight);
    }else{
      let names;
      try{names=window.expandPokerClasses(spec);}
      catch(e){fail('无法识别手牌 '+spec+'。'+e.message);}
      for(const name of names)for(const hand of classMap.get(name))map.set(hand,weight);
    }
  }
  return map;
}
// Each editor draft has its own history. Preserve insertion order for locked ranges.
const draftEdits=new WeakMap();
let brush='paint';
function edits(){
  if(!draftEdits.has(ranges))draftEdits.set(ranges,{past:[],future:[]});
  return draftEdits.get(ranges);
}
function updateHistoryButtons(){
  $('undo-range').disabled=dirty||!edits().past.length;
  $('redo-range').disabled=dirty||!edits().future.length;
}
function replaceRange(next){
  const before=ranges[player];
  if(same([...before],[...next]))return;
  const {past,future}=edits();
  past.push({side:player,hand:selected,before,after:next});
  if(past.length>64)past.shift();
  future.length=0;
  ranges[player]=next;
}
function undoEdit(redo){
  if(dirty||busy||$('builder').inert||$('builder').hidden)return;
  const {past,future}=edits();
  const change=(redo?future:past).pop();
  if(!change)return;
  (redo?past:future).push(change);
  player=change.side;
  selected=change.hand;
  ranges[player]=redo?change.after:change.before;
  matrix();
}
$('undo-range').onclick=()=>undoEdit(false);
$('redo-range').onclick=()=>undoEdit(true);
document.addEventListener('keydown',e=>{
  if(stroke||e.defaultPrevented||e.altKey||!(e.ctrlKey||e.metaKey)||e.isComposing||busy||dirty||
     $('builder').hidden||$('builder').inert||document.querySelector('dialog[open]')||
     e.target.closest('input,textarea,select,[contenteditable]'))return;
  const key=e.key.toLowerCase();
  if(key==='z'||key==='y'){
    e.preventDefault();
    undoEdit(key==='y'||e.shiftKey);
  }
});
function capture(){
  if(!dirty)return;
  try{replaceRange(parseRangeText($('raw-range').value));}
  catch(e){throw new RangeInputError(e.message);}
  dirty=false;
  updateHistoryButtons();
}
function clearRangeError(){
  $('raw-range').setAttribute('aria-invalid','false');
  $('range-error').hidden=true;
  $('range-error').textContent='';
}
function boardRefresh(){
  try{
    blockers=new Set(readBoard());
    $('board').removeAttribute('aria-invalid');
    $('board-error').hidden=true;
  }catch{
    blockers=new Set();
    $('board').setAttribute('aria-invalid','true');
    $('board-error').textContent='请输入 3 至 5 张不同的牌';
    $('board-error').hidden=false;
  }
  updateProfile();
  refreshMenus();
  $('street-option').hidden=![3,4].includes(blockers.size);
  if(blockers.size&&!same(lineBoard,[...blockers]))selectedLine=[];
  updateStreet();
  html('cards',Array.from({length:5},(_,i)=>card([...blockers][i])).join(''));
  $('cards').setAttribute('aria-label','选择公共牌 '+[...blockers].join(' '));
  matrix();
}
function liveEntries(p){return [...ranges[p]].filter(([key])=>unblocked(key));}
// Only collapse a complete contiguous group so reapplying the text preserves
// the combo order used by imported lock configurations.
const groupStart=new Map([...classMap].map(([name,keys])=>[keys[0],{name,keys}]));
function rangeText(map) {
  const rows=[...map],tokens=[];
  for(let i=0;i<rows.length;){
    const [key,w]=rows[i],group=groupStart.get(key);
    const whole=group?.keys.every((combo,j)=>rows[i+j]?.[0]===combo&&rows[i+j]?.[1]===w);
    tokens.push((whole?group.name:key)+(w===1?'':':'+w));
    i+=whole?group.keys.length:1;
  }
  return tokens.join(' ');
}
function matrix(){
  updateHistoryButtons();
  const active=document.activeElement?.closest('#matrix button,#combos button')?.dataset;
  const ref=active?.class?'[data-class="'+active.class+'"]':active?.combo?'[data-combo="'+active.combo+'"]':null;
  $('size-result').hidden=true;
  const map=ranges[player],cells=[];
  const scale=Math.max(1,...liveEntries(player).map(([,w])=>w));
  const relative=!!draftSample||scale>1;
  const label=w=>relative?'×'+gap(w):reachPct(w);
  $('relative-weights').hidden=!relative;
  $('relative-weights').textContent=(draftSample?'载入时为'+window.riverPractice.sampleSummary(draftSample):'')+
    '× 为相对权重，可超过 1。满格为 ×'+gap(scale)+'，点击赋权上限为 ×1，更高权重可用范围文本设置。';
  $('weight').style.setProperty('--fill-weight',$('weight').value+'%');
  $('weight-out').textContent=relative?'×'+num(Number($('weight').value)/100):$('weight').value+'%';
  for(const [name,combos] of classMap){
    const live=combos.filter(unblocked);
    const level=live.reduce((sum,s)=>sum+(map.get(s)||0)/scale,0)/(live.length||1);
    const cls=name.length===2?'pair':name.endsWith('s')?'suited':'';
    cells.push(`<button type="button" class="${cls} ${level?'chosen':''} ${selected===name?'selected':''}"
      data-class="${name}" tabindex="${selected===name?0:-1}" aria-pressed="${level>0}" aria-label="${name} · ${label(level*scale)}" style="--pct:${pct(level)}" title="${name} · ${live.length} 个可用组合 · ${label(level*scale)}" ${live.length?'':'disabled'}>${name}</button>`);
  }
  html('matrix',cells.join(''));
  $('class-title').textContent=selected;
  if(!$('matrix').querySelector('button[tabindex="0"]:enabled')){
    const first=$('matrix').querySelector('button:enabled');
    if(first)first.tabIndex=0;
  }
  html('combos',classMap.get(selected).map(c=>{
    const enabled=unblocked(c),w=map.get(c)||0;
    return `<button type="button" class="combo ${w?'chosen':''}" data-combo="${c}" aria-pressed="${!!w}" style="--pct:${pct(Math.min(1,w/scale))}" ${enabled?'':'disabled'}>
      ${comboHtml(c)}<small>${enabled?label(w):'冲突'}</small></button>`;
  }).join(''));
  document.querySelectorAll('[data-player]').forEach(b=>{
    const p=b.dataset.player;
    b.setAttribute('aria-pressed',p===player);
    b.textContent=(p==='oop'?'先手 OOP':'后手 IP')+' · '+liveEntries(p).length;
  });
  const live=liveEntries(player);
  $('range-sum').textContent='总权重 '+num(live.reduce((s,r)=>s+r[1],0))+(map.size>live.length?' · 排除 '+(map.size-live.length):'');
  if(!dirty){
    clearRangeError();
    $('raw-range').value=rangeText(map);
  }
  if(ref)$('builder').querySelector(ref)?.focus({preventScroll:true});
}
function paint(combos){
  if(brush==='inspect')return;
  const map=new Map(ranges[player]),w=Number($('weight').value)/100;
  const clear=brush==='erase'||!w||combos.every(c=>map.get(c)===w);
  for(const c of combos)clear?map.delete(c):map.set(c,w);
  replaceRange(map);
}
function useBrush(mode){
  brush=mode;
  for(const [id,value] of [['inspect-range','inspect'],['paint-range','paint'],['erase','erase']])
    $(id).setAttribute('aria-pressed',mode===value);
  $('builder').dataset.brush=mode;
}
$('paint-range').onclick=()=>useBrush('paint');
$('inspect-range').onclick=()=>useBrush('inspect');
$('erase').onclick=()=>useBrush('erase');
$('weight').addEventListener('input',()=>{
  $('weight').style.setProperty('--fill-weight',$('weight').value+'%');
  useBrush('paint');
});
$('matrix').onkeydown=e=>{
  const step={ArrowUp:-13,ArrowDown:13,ArrowLeft:-1,ArrowRight:1}[e.key];
  if(!step||!e.target.dataset.class)return;
  e.preventDefault();
  const cells=[...$('matrix').children];
  let i=cells.indexOf(e.target);
  while(cells[i+=step]){
    if(cells[i].disabled)continue;
    selected=cells[i].dataset.class;
    matrix();
    $('matrix').querySelector('[tabindex="0"]').focus();
    return;
  }
};
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const validBoard=b=>Array.isArray(b)&&integer(b.length,3,5)&&b.every(isCard)&&new Set(b).size===b.length;
const validMix=values=>Array.isArray(values)&&integer(values.length,1,11)&&
  values.every(v=>Number.isFinite(v)&&v>=0&&v<=1+1e-8)&&Math.abs(values.reduce((a,b)=>a+b,0)-1)<=1e-8;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const algorithmName=a=>a==='dcfr'?'DCFR':'CFR+';

const streets=['flop','turn','river'],streetLabels={flop:'翻牌',turn:'转牌',river:'河牌'};
const validSizes=a=>Array.isArray(a)&&a.length<=8&&a.every(n=>integer(n,1,10000));
const remaining=q=>streets.slice(q.board.length-3);
const menuAt=(q,street)=>q.street_menus?.find(m=>m.street===street)??q;
const menuField=(street,key)=>$('menu-'+street+'-'+key);
let menuOrder=[],presetEligible=false;
html('menu-options',streets.map(street=>`
  <div id="menu-${street}-row">
    <label class="tick"><input type="checkbox" id="menu-${street}-on" aria-controls="menu-${street}-fields">${streetLabels[street]}</label>
    <fieldset id="menu-${street}-fields" aria-label="${streetLabels[street]}专用设置" hidden disabled>
      <div class="split">
        <label>下注 <small>底池 %</small><input id="menu-${street}-bets" placeholder="无常规下注"></label>
        <label>加注 <small>跟注后底池 %</small><input id="menu-${street}-raises" placeholder="无常规加注"></label>
      </div>
      <div class="split">
        <label>加注上限<input id="menu-${street}-max_raises" type="number" min="0" max="8" required></label>
        <label class="tick"><input id="menu-${street}-all_in" type="checkbox">加入全压</label>
      </div>
    </fieldset>
  </div>`).join(''));
function refreshMenus(){
  const active=[],paused=[];
  for(const [i,street] of streets.entries()){
    const available=i+3>=blockers.size,checked=menuField(street,'on').checked;
    const group=menuField(street,'fields');
    menuField(street,'row').hidden=!available;
    group.disabled=group.hidden=!available||!checked;
    if(checked)(available?active:paused).push(streetLabels[street]);
  }
  $('menu-paused').hidden=!paused.length;
  $('menu-summary').textContent=(active.length?active.join('、'):'')+(paused.length?' · '+paused.join('、')+'停用':'');
  $('batch-scope').textContent=active.length?'已分街设置，仅替换起始街的下注比例。':'逐个替换下注比例，保留其他参数。';
  $('reach-preset').hidden=!presetEligible||blockers.size!==3;
}
function setMenus(menus=[]){
  // Retain the order of imported overrides, including non-chronological lists.
  menuOrder=menus.map(m=>m.street);
  for(const street of streets){
    const m=menus.find(row=>row.street===street);
    menuField(street,'on').checked=!!m;
    if(!m)continue;
    for(const key of ['bets','raises'])menuField(street,key).value=m[key].join(', ');
    menuField(street,'max_raises').value=m.max_raises;
    menuField(street,'all_in').checked=m.allow_all_in;
  }
  $('street-menus').open=false;
}
for(const street of streets){
  menuField(street,'on').onchange=()=>{
    // A new override starts from the current default. Retain drafts if a
    // street is temporarily unchecked or moved behind the starting board.
    if(!menuOrder.includes(street)){
      menuOrder.push(street);
      for(const key of ['bets','raises','max_raises'])menuField(street,key).value=$(key).value;
      menuField(street,'all_in').checked=$('all_in').checked;
    }
    refreshMenus();
  };
}
$('reach-dual').onclick=()=>{
  const half={bets:[50],raises:[],max_raises:0,allow_all_in:false};
  const menus=[{street:'flop',bets:[33,75],raises:[70],max_raises:1,allow_all_in:false}];
  if(!same(split($('bets').value).map(Number),half.bets)||split($('raises').value).length||
      $('max_raises').valueAsNumber!==0||$('all_in').checked){
    for(const street of ['turn','river'])menus.push({street,...half});
  }
  setMenus(menus);
  refreshMenus();
  $('street-menus').open=true;
  menuField('flop','bets').focus();
};
function readSizes(input,street){
  const sizes=split(input.value).map(Number);
  if(!validSizes(sizes)){
    if(street)$('street-menus').open=true;
    input.focus();
    fail((street?streetLabels[street]+'的':'')+'下注和加注各限 8 个整数比例，每个介于 1 与 10000 之间。');
  }
  return sizes;
}

// A current-street prefix never includes a fold or call. Each earlier
// round instead ends with a second check or a call to the matched total.
let exactRows=[];
function lineText(path){
  return path.map((n,i)=>(i%2?'IP ':'OOP ')+(n?i&&path[i-1]===n?'跟至 '+n:(i&&path[i-1]?'加至 ':'下 ')+n:'过牌')).join(' → ');
}
function priorLabel(rounds,boardLength){
  return rounds.map((path,i)=>streetLabels[streets[i+boardLength-3]]+' · '+lineText(path)).join('  /  ');
}
function prefixPrice(path,stack,min){
  let price=0,last=min;
  for(const [i,to] of path.entries()){
    if(!i&&to===0)continue;
    if(!integer(to,price+last,stack-1))fail('指定路线中的下注或加注不合法。');
    last=to-price;price=to;
  }
  return {price,last};
}
function afterRounds(prior,stack,min,boardLength){
  if(!Array.isArray(prior)||prior.length>5-boardLength)fail('前序行动的街数超出剩余公共牌。');
  for(const round of prior){
    if(!Array.isArray(round)||!integer(round.length,2,11)||round.at(-2)!==round.at(-1)||
       round.filter(Boolean).length>10)fail('每个已完成的下注轮必须以双方过牌或跟注结束。');
    const {price}=prefixPrice(round.slice(0,-1),stack,min);
    stack-=price;
  }
  return stack;
}
function validateExact(rows,stack,min,boardLength=3){
  if(!Array.isArray(rows)||rows.length>32)fail('最多指定 32 条行动路线。');
  const seen=new Set();
  for(const row of rows){
    if(!Array.isArray(row?.path)||!Array.isArray(row.to)||Object.keys(row).some(k=>!['prior','path','to'].includes(k))||
      row.path.length>9||!integer(row.to.length,1,8)||new Set(row.to).size!==row.to.length)
      fail('指定金额的路线或金额列表有误，每个节点可补入 1–8 个不同总额。');
    const prior='prior' in row?row.prior:[];
    const cap=afterRounds(prior,stack,min,boardLength);
    const {price,last}=prefixPrice(row.path,cap,min);
    const key=JSON.stringify([prior,row.path]);
    if(seen.has(key))fail('同一条路线的指定金额请合并在一行。');
    seen.add(key);
    if(row.path.filter(Boolean).length>=9||row.to.some(to=>!integer(to,Math.min(cap,price+last),cap)))
      fail('指定金额不符合有效筹码、最小加注或本街加注次数限制。');
  }
}
function setExact(rows=[]){
  exactRows=rows;
  $('exact-actions').hidden=!rows.length;
  $('exact-actions').open=false;
  $('exact-count').textContent=rows.length+' 处';
  const boardLength=readBoard().length;
  html('exact-list',rows.map((r,i)=>{
    const prior=r.prior||[];
    const street=streetLabels[streets[boardLength-3+prior.length]];
    return '<label>'+(prior.length?'<small>'+esc(priorLabel(prior,boardLength))+'</small>':'')+
      street+' · '+esc(lineText(r.path)||'本街开始')+
      ' · '+(r.path.length%2?'IP':'OOP')+' 到<input id="exact-to-'+i+'" value="'+r.to.join(', ')+'"></label>';
  }).join(''));
}
$('exact-reset').onclick=()=>{
  setExact(exactRows);
  $('exact-actions').open=true;
};
function readExact(req){
  const rows=exactRows.map((r,i)=>({...r,to:split($('exact-to-'+i).value).map(Number)})).filter(r=>r.to.length);
  try{validateExact(rows,req.stack,req.min_bet,req.board.length);}
  catch(e){$('exact-actions').open=true;throw e;}
  if(rows.length)req.exact_actions=rows;
}

// Only the fields defining the ordered public tree and private ranges bind node ids.
function treeKey(q){
  return JSON.stringify([q.board,q.pot,q.stack,q.min_bet,q.bets,q.raises,q.max_raises,!!q.allow_all_in,
    (q.exact_actions||[]).map(r=>[r.prior||[],r.path,r.to]),
    remaining(q).map(street=>{
      const m=menuAt(q,street);
      return m===q?null:[m.bets,m.raises,m.max_raises,m.allow_all_in];
    }),
    ...['oop','ip'].map(p=>q[p].map(row=>typeof row==='string'?[row,1]:[row.combo,row.weight]))]);
}
function validRake(q){
  return integer(q.rake_bps===undefined?0:q.rake_bps,0,10000)&&
    integer(q.rake_cap===undefined?0:q.rake_cap,q.rake_bps?1:0,1e9);
}
function sameRake(a,b){
  return (a.rake_bps||0)===(b.rake_bps||0)&&(!a.rake_bps||a.rake_cap===b.rake_cap);
}
function rakeLabel(q){
  return q.rake_bps?'抽水 '+q.rake_bps/100+'% · 封顶 '+q.rake_cap:'无抽水';
}
function readRake(){
  const rate=$('rake-rate'),cap=$('rake-cap');
  if(!rate.checkValidity())fail('抽水比例为 0 至 100%，最多两位小数。');
  if(!rate.valueAsNumber)return {};
  const fee={rake_bps:Math.round(rate.valueAsNumber*100),rake_cap:cap.valueAsNumber};
  if(!validRake(fee))fail('请填写每手抽水上限。');
  return fee;
}
function showRake(open){
  $('rake-toggle').setAttribute('aria-expanded',String(open));
  $('rake-fields').hidden=!open;
}
function updateRake(){
  const active=$('rake-rate').valueAsNumber>0,cap=$('rake-cap');
  cap.disabled=!active;
  cap.required=active;
  const backend=$('backend');
  backend.querySelector('[value=cuda]').disabled=active;
  if(active&&backend.value==='cuda')backend.value='cpu';
  $('rake-toggle').textContent=$('rake-fields').hidden?
    rakeLabel({rake_bps:Math.round(($('rake-rate').valueAsNumber||0)*100),rake_cap:cap.valueAsNumber}):'完成';
  backend.onchange();
}
function setRake(q){
  $('rake-rate').value=(q.rake_bps||0)/100;
  $('rake-cap').value=q.rake_cap||'';
  showRake(!!q.rake_bps);
  updateRake();
}
$('rake-toggle').onclick=()=>{
  const open=$('rake-fields').hidden;
  if(!open&&!$('rake-fields').querySelector(':invalid')){
    showRake(false);
    updateRake();
    return;
  }
  showRake(true);
  updateRake();
  const target=$('rake-fields').querySelector(':invalid')||$('rake-rate');
  target.focus();target.select();target.reportValidity();
};
$('rake-fields').oninput=updateRake;
function validateConfig(raw){
  const q={min_bet:1,max_raises:0,raises:[],threads:1,algorithm:'cfr_plus',backend:'cpu',locks:[],...raw};
  if(!validBoard(q.board)||!integer(q.stack,1,1e9)||!integer(q.pot,1,1e9)||!integer(q.min_bet,1,1e9)||
    !integer(q.max_raises,0,8)||!integer(q.threads,1,8)||!integer(q.iterations,1,20000)||
    !['cfr_plus','dcfr'].includes(q.algorithm)||!['cpu','cuda','auto'].includes(q.backend)||
    !validRake(q)||(q.rake_bps&&q.backend==='cuda')||
    ('export_runout' in q&&(!Array.isArray(q.export_runout)||q.root_only||!validBoard(q.board.concat(q.export_runout))))||
    (q.target_gap!=null&&(!Number.isFinite(q.target_gap)||q.target_gap<0))||
    ['allow_all_in','root_only','collect_curve','save_checkpoint','large_tree'].some(k=>k in q&&typeof q[k]!=='boolean')||
    ![q.bets,q.raises].every(validSizes))fail('求解配置或下注尺度格式有误。');
  if('exact_actions' in q)validateExact(q.exact_actions,q.stack,q.min_bet,q.board.length);
  if('street_menus' in q){
    const seen=new Set();
    if(!Array.isArray(q.street_menus))fail('分街设置必须是列表。');
    for(const m of q.street_menus){
      if(!remaining(q).includes(m?.street)||seen.has(m.street))fail('分街设置不能重复，也不能早于起始牌面。');
      if(Object.keys(m).length!==5||!validSizes(m.bets)||!validSizes(m.raises)||
        !integer(m.max_raises,0,8)||typeof m.allow_all_in!=='boolean')fail(streetLabels[m.street]+'的下注设置格式有误。');
      seen.add(m.street);
    }
  }
  for(const p of ['oop','ip']){
    if(!Array.isArray(q[p])||!integer(q[p].length,1,1326))fail('手牌范围格式有误。');
    const map=parseRange(q[p]);
    if(![...map.keys()].some(c=>comboParts(c).every(k=>!q.board.includes(k))))fail('手牌范围被公共牌完全阻挡。');
  }
  const keys=new Set();
  if(!Array.isArray(q.locks)||q.locks.length>1326)fail('锁定列表格式有误。');
  for(const lock of q.locks){
    if(!integer(lock.node,0,nodeLimit(q)-1)||!validMix(lock.strategy))fail('节点号或锁定频率有误。');
    const key=lock.node+'-'+sortHand(lock.combo);
    if(keys.has(key))fail('同一节点的手牌被重复锁定。');
    keys.add(key);
  }
  return q;
}
function listLocks(){
  $('locks').hidden=!draftLocks.length;
  html('lock-list',draftLocks.map((item,i)=>
    '<div class="row"><div>节点 '+item.node+'　'+comboHtml(item.combo)+
    '<small>'+item.strategy.map(pct).join(' / ')+'</small></div>'+
    '<button class="plain" type="button" data-remove-lock="'+i+'">解除</button></div>').join(''));
}
$('clear-locks').onclick=()=>{draftLocks=[];listLocks();};
$('lock-list').onclick=e=>{
  const b=e.target.closest('[data-remove-lock]');
  if(b){draftLocks.splice(+b.dataset.removeLock,1);listLocks();}
};

function updateStreet(){
  const on=$('by-street').checked&&!$('street-option').hidden;
  $('street-hint').textContent=on?(selectedLine.length?'已选 '+selectedLine.join(' · ')+'，可换牌':'先看本街，随后选牌')+' · 自动保留检查点':'保留整棵树，随时选牌';
  $('save-checkpoint').disabled=on;
  $('checkpoint-note').hidden=!on&&!$('save-checkpoint').checked;
}
function updateProfile(){
  const large=$('large_tree').checked;
  $('large-controls').hidden=!workstation;
  $('large-disabled').hidden=workstation||!large;
  const fileBudget=highMemory?'10 GiB':'3,456 MiB';
  $('checkpoint-size').textContent=large?fileBudget:'100 MiB';
  $('large-file-limit').textContent=fileBudget;
  $('large-export-limit').textContent=highMemory?'256 MB':'96 MB';
  if(highMemory){
    $('large-mode').textContent='大树求解 · 高内存';
    $('large-budget').textContent='同时只支持一个大树任务，包括暂停和读取。树预算 10 GB，另需运算缓冲、导出和存档空间。最大树建议预留 48 GiB 可用内存。CUDA 工作区上限 21 GiB，建议 24 GiB 以上显存。';
  }
  $('large-summary').textContent=large?
    '已选大树。请确认可用内存，完成后尽快保存检查点。':
    '默认使用普通预算。完整翻牌范围可启用更高的资源上限。';
  $('flop-tip').hidden=blockers.size!==3||large||!$('reach-note').hidden;
  const workload=presetEligible||highMemory?'增加下注尺寸和加注次数会扩大求解树。':'六人桌完整翻牌求解预计约 20 秒至 3 分钟，取决于配置与设备。';
  $('reach-advice').textContent=large?
    '已载入全部组合与原始权重。'+workload+'核对后点击「开始求解」。':
    '已保留原始组合与权重。完整范围翻牌可能超过普通预算。'+(workstation?
      '可在下方勾选大树求解。':'可保存配置，在本机用 pokerlab --workstation 启动后导入并勾选大树求解。');
}
$('large_tree').onchange=updateProfile;
$('use-standard').onclick=()=>{$('large_tree').checked=false;updateProfile();};
$('root_only').onchange=()=>{
  if($('root_only').checked)$('by-street').checked=false;
  updateStreet();
};
$('by-street').onchange=()=>{
  if($('by-street').checked)$('root_only').checked=false;
  updateStreet();
};
function settings(request,retainReview=false,sample=null){
  request=validateConfig(request);
  draftSample=sample?{sample,request}:null;
  $('range-entry').open=false;
  presetEligible=false;
  $('reach-note').hidden=true;
  $('lab-presets').open=true;
  $('large_tree').checked=!!request.large_tree;
  if(!retainReview){
    fromReplay=null;
    $('review-origin').hidden=$('review-blind').hidden=true;
  }
  const maps={oop:parseRange(request.oop),ip:parseRange(request.ip)};
  originCombos={oop:new Map(),ip:new Map()};
  for(const p of ['oop','ip'])for(const row of request[p]){
    const name=typeof row==='string'?row:row.combo;
    if(name.length===4)originCombos[p].set(sortHand(name),{name,weighted:typeof row!=='string'});
  }
  $('algorithm').value=request.algorithm;
  $('backend').value=request.backend;
  setRake(request);
  $('save-checkpoint').checked=!!request.save_checkpoint;
  $('save-checkpoint').onchange();
  $('board').value=request.board.join(' ');
  for(const key of fields)$(key).value=request[key]??'';
  for(const key of ['bets','raises'])$(key).value=request[key].join(', ');
  $('all_in').checked=!!request.allow_all_in;
  setMenus(request.street_menus);
  setExact(request.exact_actions);
  $('root_only').checked=!!request.root_only;
  $('by-street').checked=Array.isArray(request.export_runout);
  selectedLine=request.export_runout||[];
  lineBoard=request.board;
  $('collect_curve').checked=request.collect_curve??true;
  ranges=maps;player='oop';selected='AA';dirty=false;
  $('weight').value=100;
  useBrush('paint');
  boardInput(false);
  draftLocks=request.locks.slice();
  lockedShape=treeKey(request);
  listLocks();
  boardRefresh();
}
function receiveRanges({request,title}){
  if(typeof title!=='string'||!title.trim()||title.length>256)fail('缺少翻前路线。');
  const q=validateConfig(request);
  if(q.board.length!==3||q.locks.length||!q.bets.length)fail('请从练习页重新载入完整的翻牌范围。');
  // A transferred preflop range is a concrete weighted list, never a class
  // shorthand. Reject requests the editor would otherwise collapse or trim.
  for(const side of ['oop','ip']){
    const seen=new Set();
    for(const hand of q[side]){
      const key=sortHand(hand.combo);
      if(!(hand.weight>0&&hand.weight<=1)||seen.has(key)||comboParts(key).some(c=>q.board.includes(c)))
        fail('翻前范围含重复、阻断或权重错误的组合。');
      seen.add(key);
    }
  }
  settings({...q,large_tree:workstation&&(!highMemory||!!q.large_tree)});
  // Display an actual positive-weight holding even when AA never takes
  // the requested preflop line. A later class click still selects any row.
  const first=sortHand(q.oop[0].combo);
  selected=[...classMap].find(([,hands])=>hands.includes(first))[0];
  matrix();
  $('lab-presets').open=false;
  $('reach-title').textContent='翻前范围 · '+title;
  $('reach-counts').textContent='载入时 · 先手 '+q.oop.length+' 组合 · 后手 '+q.ip.length+' 组合';
  $('reach-note').hidden=false;
  presetEligible=q.oop.length<=200&&q.ip.length<=200;
  refreshMenus();
  updateProfile();
  view(false);
}
function build(){
  if(!$('builder').reportValidity())fail('请核对配置字段。');
  capture();
  const board=readBoard();
  boardRefresh();
  const req={board,algorithm:$('algorithm').value,allow_all_in:$('all_in').checked,root_only:$('root_only').checked,...readRake()};
  if(board.length<5&&$('by-street').checked&&!req.root_only)req.export_runout=selectedLine;
  req.collect_curve=$('collect_curve').checked;
  req.backend=$('backend').value;
  if($('large_tree').checked)req.large_tree=true;
  for(const key of fields)if($(key).value!=='')req[key]=$(key).valueAsNumber;
  for(const key of ['bets','raises'])req[key]=readSizes($(key));
  const menus=menuOrder.filter(street=>!menuField(street,'fields').disabled).map(street=>({
    street,bets:readSizes(menuField(street,'bets'),street),raises:readSizes(menuField(street,'raises'),street),
    max_raises:menuField(street,'max_raises').valueAsNumber,allow_all_in:menuField(street,'all_in').checked
  }));
  if(menus.length)req.street_menus=menus;
  readExact(req);
  for(const p of ['oop','ip']){
    req[p]=liveEntries(p).map(([key,weight])=>{
      const original=originCombos[p].get(key),combo=original?.name||key;
      return weight===1&&!original?.weighted?combo:{combo,weight};
    });
    if(!req[p].length)fail(p.toUpperCase()+' 需要至少一个不与牌面冲突的组合。');
  }
  if(draftLocks.length && treeKey(req)!==lockedShape)fail('牌面、范围或下注树有变化。请先解除节点锁定，再重新求解。');
  if(draftLocks.length)req.locks=draftLocks.slice();
  return req;
}
function boardInput(open){
  $('board').hidden=!open;
  $('board').setAttribute('aria-describedby','board-error');
  $('cards').hidden=open;
  $('board-mode').textContent=open?'完成':'键入';
  $('board-mode').setAttribute('aria-expanded',open);
}
let previousBoard='',previousLine=[];
$('board-mode').onclick=()=>{
  if($('board').hidden){
    previousBoard=$('board').value;
    previousLine=selectedLine.slice();
    boardInput(true);
    $('board').focus();
    $('board').select();
  }else{
    if(!blockers.size)return $('board').focus();
    $('board').value=[...blockers].join(' ');
    boardInput(false);
    $('cards').focus();
  }
};
$('board').onkeydown=e=>{
  if(!['Escape','Enter'].includes(e.key)||e.isComposing)return;
  e.preventDefault();
  if(e.key==='Escape'){$('board').value=previousBoard;selectedLine=previousLine;boardRefresh();}
  $('board-mode').click();
};
$('board').oninput=boardRefresh;
let picked=[],linePicker=null;
function deckPreview(){
  html('board-preview',Array.from({length:5},(_,i)=>card(picked[i])).join(''));
  for(const btn of $('board-deck').querySelectorAll('button')){
    const selected=picked.includes(btn.dataset.card);
    btn.setAttribute('aria-pressed',selected);
    btn.disabled=!!linePicker?.fixed.includes(btn.dataset.card)||(!selected&&picked.length>=5);
  }
  $('board-apply').disabled=!validBoard(picked)||(linePicker?.action!=null&&picked.length===linePicker.fixed.length);
}
$('cards').onclick=()=>openDeck([...blockers]);
function openDeck(cards,options=null){
  linePicker=options;
  picked=cards.slice();
  $('board-title').textContent=options?(options.fixed.length===3?'选择转牌与河牌':'选择河牌'):'选择公共牌';
  $('board-help').textContent=options?'点选后续牌，再点一次可撤回。':'按发牌顺序选 3 至 5 张牌';
  $('board-clear').textContent=options?'重选后续牌':'清空';
  $('board-apply').textContent=options?'查看这条路线':'使用此牌面';
  html('board-deck',[...suits].map(s=>'<div>'+[...ranks].map(r=>
    `<button data-card="${r+s}" aria-label="${r+s}" class="${'hd'.includes(s)?'warm':''}">${r}${glyph[s]}</button>`
  ).join('')+'</div>').join(''));
  deckPreview();
  $('board-picker').showModal();
};
$('board-deck').onclick=e=>{
  const key=e.target.closest('[data-card]')?.dataset.card;
  if(!key||linePicker?.fixed.includes(key))return;
  if(picked.includes(key))picked=linePicker?picked.slice(0,picked.indexOf(key)):picked.filter(x=>x!==key);
  else if(picked.length<5)picked.push(key);
  deckPreview();
};
$('board-clear').onclick=()=>{picked=linePicker?.fixed.slice()||[];deckPreview();};
$('board-close').onclick=()=>$('board-picker').close();
$('board-apply').onclick=()=>{
  if(!validBoard(picked))return;
  if(linePicker)return readLine(downloadable,picked.slice(solved.request.board.length),actionPath(linePicker.action),$('board-picker'));
  $('board').value=picked.join(' ');
  boardRefresh();
  $('board-picker').close();
};
$('backend').onchange=()=>{
  $('backend-note').textContent=$('rake-rate').valueAsNumber>0?'有抽水的牌局使用 CPU。':{
    cpu:'翻牌或转牌可并行，河牌使用单线程。',
    auto:'由求解服务器选择可用后端，结果中显示实际使用的设备。',
    cuda:'需要服务器支持 NVIDIA CUDA。设备不可用时会报错，可切换至自动选择。'
  }[$('backend').value];
};
$('save-checkpoint').onchange=()=>$('checkpoint-note').hidden=!$('save-checkpoint').checked;
$('weight').oninput=()=>$('weight-out').textContent=$('relative-weights').hidden?$('weight').value+'%':'×'+num(Number($('weight').value)/100);

$('clear').onclick=()=>guard(()=>{capture();replaceRange(new Map());matrix();});
$('raw-range').oninput=()=>{dirty=true;updateHistoryButtons();clearRangeError();};
$('apply').onclick=()=>guard(()=>{capture();matrix();});
$('range-entry').ontoggle=()=>{
  if(!$('range-entry').open&&dirty)guard(()=>{capture();matrix();});
};
$('builder').addEventListener('click',e=>{
  const button=e.target.closest('button');
  if(!button)return;
  const d=button.dataset;
  if(d.example)return guard(()=>settings(examples[d.example]));
  if(!(d.class||d.combo||d.player))return;
  guard(()=>{
    capture();
    if(d.player)player=d.player;
    if(d.class){
      selected=d.class;
      if(!e.shiftKey)paint(classMap.get(selected).filter(unblocked));
    }
    if(d.combo)paint([d.combo]);
    matrix();
  });
});

// A stroke edits each class once, then records a single reversible change.
let stroke=null;
const grid=$('matrix');
function endStroke(commit){
  const drag=stroke;
  stroke=null;
  if(!drag?.map)return;
  if(grid.hasPointerCapture(drag.id))grid.releasePointerCapture(drag.id);
  if(commit){replaceRange(drag.map);selected=drag.last;}
  matrix();
}
grid.addEventListener('pointerdown',e=>{
  const cell=e.target.closest('[data-class]:enabled');
  if(!cell||e.shiftKey||e.button!==0||e.pointerType==='touch'||!e.isPrimary||brush==='inspect')return;
  stroke={id:e.pointerId,start:cell,previous:cell,seen:new Set()};
});
grid.addEventListener('pointermove',e=>{
  if(!stroke||stroke.id!==e.pointerId)return;
  if(!(e.buttons&1))return endStroke(false);
  const cell=document.elementFromPoint(e.clientX,e.clientY)?.closest('#matrix button:enabled');
  if(!cell){
    if(!grid.contains(document.elementFromPoint(e.clientX,e.clientY)))stroke.previous=null;
    return;
  }
  if(cell===stroke.previous||(!stroke.map&&cell===stroke.start))return;
  if(!stroke.map){
    try{capture();}catch(err){endStroke(false);issue(err);return;}
    grid.setPointerCapture(e.pointerId);
    stroke.map=new Map(ranges[player]);
    const value=Number($('weight').value)/100;
    const first=classMap.get(stroke.start.dataset.class).filter(unblocked);
    stroke.weight=brush==='erase'||first.every(c=>stroke.map.get(c)===value)?0:value;
  }
  // A fast pointer may jump several classes between delivered events.
  const cells=grid.children,at=target=>Array.prototype.indexOf.call(cells,target);
  const from=at(stroke.previous||cell),to=at(cell);
  const x=from%13,y=Math.floor(from/13),dx=to%13-x,dy=Math.floor(to/13)-y;
  const steps=Math.max(1,Math.abs(dx),Math.abs(dy));
  const path=!stroke.seen.size?[stroke.start]:[];
  for(let i=0;i<=steps;i++)path.push(cells[Math.round(y+dy*i/steps)*13+Math.round(x+dx*i/steps)]);
  stroke.previous=cell;
  for(const target of path){
    if(target.disabled||stroke.seen.has(target))continue;
    stroke.seen.add(target);
    stroke.last=target.dataset.class;
    for(const c of classMap.get(stroke.last).filter(unblocked)){
      if(stroke.weight)stroke.map.set(c,stroke.weight);
      else stroke.map.delete(c);
    }
    target.classList.toggle('chosen',stroke.weight>0);
    target.style.setProperty('--pct',pct(stroke.weight));
  }
});
document.addEventListener('pointerup',e=>{if(stroke?.id===e.pointerId)endStroke(true);});
document.addEventListener('pointercancel',e=>{if(stroke?.id===e.pointerId)endStroke(false);});
window.addEventListener('blur',()=>endStroke(false));
$('matrix').oncontextmenu=e=>{
  const cell=e.target.closest('[data-class]');
  if(!cell)return;
  e.preventDefault();
  guard(()=>{capture();selected=cell.dataset.class;matrix();});
};

// Calculation jobs are independent of any live table.
const sleep=ms=>new Promise(res=>setTimeout(res,ms));
const send=(method,data)=>({method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
async function api(path,options){
  const resp=await fetch('/api/jobs'+path,{cache:'no-store',...options});
  const obj=await resp.json().catch(()=>null);
  if(!resp.ok)throw Object.assign(Error(obj?.error||'任务请求失败 · HTTP '+resp.status),{status:resp.status});
  return obj;
}
function lock(active){
  busy=active;
  $('open-checkpoint').disabled=active||readingCheckpoint;
  if(!busy)$('paused-checkpoint').hidden=true;
  $('progress-wrap').hidden=!busy;
  $('builder').inert=busy;
  $('import').disabled=busy;
  $('import-drill').disabled=busy;
  $('save').disabled=busy;
  $('run').disabled=$('review-blind').disabled=busy;
  $('comparison').inert=busy;
  $('view-tabs').hidden=busy||!solved;
}
// Only measure on request. Changes to a menu, board or hand selection
// invalidate the quote. This action never enqueues a training job.
function sizeResult(report,q){
  const count=n=>n.toLocaleString('zh-CN');
  const memory=n=>n>=1e9?(n/1e9).toFixed(2)+' GB':n>=1e6?(n/1e6).toFixed(2)+' MB':Math.ceil(n/1000)+' KB';
  const reject=reason=>report.reasons.includes(reason);
  const block=$('size-result'),adjust=$('size-adjust'),cap=report.max_iterations;
  const prefix=report.complete?'':'至少 ';
  const tips=[];
  adjust.hidden=true;
  if(reject('workstation'))tips.push('需要用 --workstation 启动本机服务。');
  if(reject('node_count')||reject('tree_bytes')){
    tips.push('请减少下注尺寸、加注次数或缩小范围。');
    if(!highMemory&&report.complete&&report.node_count<=300000&&report.tree_bytes<=1e10&&
       report.export_bytes<=256e6&&report.work_per_pass*(q.iterations+2)<=360e9){
      if(report.tree_bytes<=3.3e9&&report.export_bytes<=96e6&&report.work_per_pass*(q.iterations+2)<=64e9){
        tips.push(workstation?'也可勾选大树求解。':'也可在本机用 --workstation 启动并勾选大树求解。');
      }else tips.push('如可预留 48 GiB 内存，可在本机用 --high-memory 启动，勾选大树后再检查。');
    }
  }
  else if(reject('export_bytes'))tips.push(q.export_runout?'请缩短浏览路线或只返回根节点。':'请改为分街浏览或只返回根节点。');
  else if(reject('work')){
    if(cap>0){
      tips.push('当前配置最多可算 '+count(cap)+' 轮。');
      if(report.reasons.length===1){
        adjust.textContent='改为 '+count(cap)+' 轮';
        adjust.hidden=false;
        adjust.onclick=()=>{$('iterations').value=cap;block.hidden=true;$('iterations').focus();};
      }
    }else tips.push('当前配置无法完成一轮，请减少分支。');
  }
  if(report.fits)tips.push(count(q.iterations)+' 轮在预算内，预计树占用 '+memory(report.tree_bytes)+'。');
  $('size-title').textContent=(report.fits?'规模可用':'超出预算')+' · '+prefix+count(report.node_count)+' 个决策节点';
  $('size-hint').textContent=tips.join('');
  $('size-stats').textContent=['树内存 '+prefix+memory(report.tree_bytes)+' / '+memory(report.limits.tree_bytes),
    '导出 '+prefix+memory(report.export_bytes)+' / '+memory(report.limits.export_bytes),
    '决策节点上限 '+count(report.limits.node_count),
    report.complete?'按计算量最多 '+count(cap)+' 轮':'规模已超限，以上数值为下界'].join('\n');
  block.dataset.fit=String(report.fits);
  block.hidden=false;
  block.scrollIntoView({block:'nearest'});
}
$('builder').addEventListener('invalid',e=>{
  for(let group=e.target.closest('details');group;group=group.parentElement.closest('details'))group.open=true;
},true);
const compactEditor=matchMedia('(max-width:860px)');
function positionActions(){
  const actions=$('run-actions');
  if(compactEditor.matches)$('builder').append(actions);
  else $('size-result').before(actions);
}
compactEditor.addEventListener('change',positionActions);
positionActions();
$('builder').addEventListener('input',()=>{$('size-result').hidden=true;});
$('builder').addEventListener('click',e=>{
  if(e.target.closest('button')&&!e.target.closest('#size-result'))$('size-result').hidden=true;
});
$('estimate').onclick=async()=>{
  if(busy||readingCheckpoint)return;
  issue(null);
  const button=$('estimate');
  button.textContent='计算中…';
  button.disabled=true;
  $('size-result').hidden=true;
  try{
    await profileReady;
    const q=build();
    $('builder').inert=true;
    const report=await api('/estimate',send('POST',q));
    if(!busy&&same(build(),q))sizeResult(report,q);
  }catch(e){issue(e);}
  finally{button.textContent='检查规模';button.disabled=false;$('builder').inert=busy;}
};
const backendName=b=>b==='auto'?'自动选择':b==='cuda'?'CUDA':'CPU';
// A checkpoint preview can project a different runout and root_only.
// Compare training inputs rather than the preview's display settings.
function resumeShape(raw){
  const q=validateConfig(raw);
  return [treeKey(q),q.algorithm,q.threads,!!q.large_tree,q.collect_curve,q.target_gap,q.rake_bps||0,q.rake_cap||0,
    q.locks.map(v=>[v.node,v.combo,v.strategy])];
}
async function resumeJob({source,backend,targetGap},iterations){
  const body={iterations};
  const expected={...source.request};
  if(targetGap!=null)body.target_gap=expected.target_gap=targetGap;
  // Omitting backend also preserves old archives without a backend field.
  if(backend)body.backend=backend;
  const submitted=await api(source.path+'/resume',send('POST',body));
  const q=submitted.request;
  if(submitted.resumed_from!==source.iteration||q?.iterations!==iterations||
    q.backend!==(backend||source.request.backend)||!same(resumeShape(q),resumeShape(expected)))
    fail('续算任务的起点、设备或原始设置不一致。');
  return submitted;
}
async function calculate(request,prefix,resume=null,batch=false){
  if(request.large_tree){
    await profileReady;
    if(!workstation)fail(workstationRequired);
  }
  $('progress').value=0;
  $('job-label').textContent=prefix+'正在提交任务…';
  $('pause').disabled=$('cancel').disabled=true;
  $('pause').textContent='暂停';
  $('progress-wrap').scrollIntoView({block:'nearest'});
  $('paused-checkpoint').hidden=true;
  const keep=!batch&&($('save-checkpoint').checked||!!resume||Array.isArray(request.export_runout));
  const submitted=resume
    ? await resumeJob(resume,request.iterations)
    : await api('',send('POST',keep?{...request,save_checkpoint:true}:request));
  const {id}=submitted;
  if(resume)request=submitted.request;
  job={path:'/'+encodeURIComponent(id),stopping:false};
  $('cancel').disabled=false;
  while(true){
    const data=await api(job.path);
    if(data.status==='done'){
      if(job.stopping)fail('已停止后续计算。');
      window.riverAccount?.rememberJob?.(id);
      const checkpoint=data.checkpoint_ready?{path:job.path,size:data.checkpoint_bytes,iteration:data.checkpoint_iteration,
        request,goalMet:data.result.stop_reason==='target',actual:data.result.backend}:null;
      return {doc:{request,result:data.result},id,checkpoint};
    }
    if(data.status==='error'){
      const detail=data.error||'求解失败';
      if(/Tree memory limit|Work limit|Board cache exceeds/i.test(detail)){
        const action=request.large_tree?'请减少下注尺寸或加注次数。':workstation?'可勾选大树求解。':'可在本机用 pokerlab --workstation 启动并勾选大树求解。';
        fail((/Work limit/i.test(detail)?'计算量超出预算，可降低迭代上限。':'求解树或牌力缓存超出预算。')+action+'原始范围未被缩减。');
      }
      if(/Node output exceeds/i.test(detail))fail('结果预计超过 '+(request.large_tree?(highMemory?256:96):50)+' MB。请使用分街浏览或只返回起始节点。');
      if(/CUDA/i.test(detail))fail('CUDA 求解失败，可改用 CPU。'+detail);
      if(/checkpoint exceeds/i.test(detail))fail('检查点超过容量上限。请缩小范围、减少下注尺度，或关闭保留检查点。');
      fail(detail);
    }
    if(data.status==='cancelled')fail('已取消计算。');
    const phase=job.stopping?'正在取消':({queued:'等待计算',running:'正在求解',paused:'已暂停'})[data.status];
    job.paused=data.status==='paused';
    const ready=data.checkpoint_ready&&data.checkpoint_iteration===data.current;
    $('paused-checkpoint').hidden=!keep||!job.paused||!ready;
    if(ready){
      job.savedIteration=data.checkpoint_iteration;
      job.savedBytes=data.checkpoint_bytes;
    }
    $('pause').disabled=job.stopping||data.status==='queued';
    $('pause').textContent=job.paused?'继续':'暂停';
    $('job-label').textContent=prefix+phase+' · '+data.current+' / '+data.total+' 轮'+
      (keep&&job.paused&&!ready?' · 正在保存检查点…':'');
    $('progress').value=data.current/(data.total||1);
    await sleep(250);
  }
}
async function solveBatch(request){
  if(request.locks?.length)fail('批量比较将变更下注树，请先解除所有节点锁定。');
  const sizes=[...new Set(split($('batch-sizes').value).map(Number))];
  if(!integer(sizes.length,2,6)||!sizes.every(n=>integer(n,1,10000)))fail('请输入 2–6 个不同的下注比例，整数范围为 1 至 10000。');
  if(sizes.length+comparisons.length>8)fail('对比最多保留 8 组，请先移除部分方案。');
  const {export_runout,...base}=request;
  const completed=[];
  for(const [i,size] of sizes.entries()){
    const sample={...base,root_only:true};
    if(base.street_menus?.length){
      const street=remaining(base)[0],m=menuAt(base,street);
      const first={street,bets:[size],raises:m.raises,max_raises:m.max_raises,allow_all_in:m.allow_all_in};
      sample.street_menus=[first,...base.street_menus.filter(row=>row.street!==street)];
    }else sample.bets=[size];
    const {doc}=await calculate(sample,'第 '+(i+1)+' / '+sizes.length+' 组 · '+size+'% · ',null,true);
    validateResult(doc);
    completed.push(summary(doc,doc.result.nodes[0]));
  }
  comparisons.push(...completed);
  compare(true);
}
async function submit(batch=false,blind=false,reportKey=null){
  if(busy||readingCheckpoint)return;
  issue(null);
  try{
    const request=build();
    lock(true);
    if(batch)await solveBatch(request);
    else {
      if(blind)checkReplayTarget(fromReplay,request);
      const {doc,id,checkpoint}=await calculate(request,'');
      if(blind)practiceFirst(doc,id,checkpoint,reportKey);
      else showResult(doc,id,checkpoint);
    }
  }catch(e){issue(e);}
  finally{job=null;lock(false);}
}
$('builder').onsubmit=e=>{e.preventDefault();submit();};
$('run-batch').onclick=()=>submit(true);
$('review-blind').onclick=()=>submit(false,true);
$('pause').onclick=async()=>{
  if(!job)return;
  const active=job;
  $('pause').disabled=true;
  try{await api(active.path,send('PATCH',{pause:!active.paused}));}
  catch(e){if(job===active)issue(e);}
};
$('cancel').onclick=async()=>{
  if(!job)return;
  const active=job;
  active.stopping=true;
  $('cancel').disabled=true;
  if(active.upload)return active.upload.abort();
  try{await api(active.path,{method:'DELETE'});}
  catch(e){if(job===active){active.stopping=false;$('cancel').disabled=false;issue(e);}}
};
function downloadBlob(blob,name){
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;a.download=name;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1200);
}
function save(obj,file){
  downloadBlob(new Blob([JSON.stringify(obj)],{type:'application/json'}),file+'.json');
}
const fileSize=n=>n<1048576?(n/1024).toFixed(1)+' KiB':(n/1048576).toFixed(2)+' MiB';
const sendCheckpoint=body=>({method:'POST',headers:{'Content-Type':'application/octet-stream'},body});
async function checkpointResponse(path){
  const resp=await fetch('/api/jobs'+path+'/checkpoint',{cache:'no-store'});
  if(!resp.ok){
    if(resp.status===404)fail('服务器已清理此任务。请从本机导入此前下载的 .rrcp 文件。');
    const error=await resp.json().catch(()=>null);
    fail(error?.error||'检查点下载失败 · HTTP '+resp.status);
  }
  if(!resp.headers.get('Content-Type')?.startsWith('application/octet-stream'))fail('服务器没有返回有效检查点。');
  return resp;
}
async function readCheckpoint(path){
  return (await checkpointResponse(path)).blob();
}
async function saveCheckpoint(button,path,iteration,size){
  if(!path)return;
  button.disabled=true;
  try{
    issue(null);
    const name='pokerlab-'+iteration+'.rrcp';
    if(size>100*1024*1024&&!window.riverAccount?.username){
      // Do not materialize a second multi-GiB Blob in a tab. A native
      // download is only valid when no custom session header is needed.
      const state=await api(path+'?summary=true');
      if(!state.checkpoint_ready||state.checkpoint_iteration!==iteration)
        fail('此检查点已更新或已被清理，请重新选择。');
      const a=document.createElement('a');
      a.href='/api/jobs'+path+'/checkpoint';
      a.download=name;
      a.click();
    }else if(size>100*1024*1024&&window.showSaveFilePicker){
      // Authenticated requests must go through the same-origin fetch wrapper.
      const handle=await window.showSaveFilePicker({suggestedName:name});
      const resp=await checkpointResponse(path);
      await resp.body.pipeTo(await handle.createWritable());
    }else downloadBlob(await readCheckpoint(path),name);
  }catch(e){if(e.name!=='AbortError')issue(e);}
  finally{button.disabled=false;}
}
$('paused-checkpoint').onclick=e=>saveCheckpoint(e.currentTarget,job?.path,job?.savedIteration,job?.savedBytes);
function libraryNotice(source,reading=false){
  const note=$('library-usage');
  $('update-exercise').hidden=!source?.exercise||!!source.saved;
  if(source?.exercise){
    note.hidden=false;
    note.setAttribute('aria-busy','false');
    note.textContent=source.saved?'已更新原题。重新开始练习时会使用这份策略。':
      '续算结果尚未写入题库。原题仍为 '+source.exercise.iterations+' 轮。';
    return;
  }
  note.hidden=!source?.archive;
  note.setAttribute('aria-busy',String(reading));
  note.textContent=!source?.archive?'':source.archive.streetPack?'只读多街策略。换牌后可查看原解在该牌面的打法。':
    reading?'正在读取完整策略，请稍候…':
    source.path?'完整策略已载入，可以下载或查看续算条件。':'换牌时按需读取所选牌面。下载、续算或打开旧版存档时会读取完整策略。';
}
let updatingExercise=null;
$('update-exercise').onclick=()=>{
  if(busy||readingCheckpoint||!downloadable?.exercise||downloadable.saved)return;
  const row=downloadable.exercise,actual=50*solved.result.gap/solved.request.pot;
  $('exercise-change').textContent=row.board.map(c=>c[0]+glyph[c[1]]).join(' ')+' · '+row.iterations+' → '+downloadable.iteration+' 轮\n'+
    '平均可利用度占底池 '+gap(row.mean_gap_pct)+'% → '+gap(actual)+'%'+
    (actual>row.mean_gap_pct?'。本次平均可利用度升高，建议保留原题。':'');
  updatingExercise=downloadable;
  $('exercise-confirm').showModal();
  $('exercise-cancel').focus();
};
$('exercise-cancel').onclick=()=>$('exercise-confirm').close();
$('exercise-save').onclick=async()=>{
  const source=updatingExercise;
  $('exercise-confirm').close();
  if(!source||source!==downloadable||source.saved||readingCheckpoint||busy)return;
  const button=$('update-exercise'),note=$('library-usage');
  readingCheckpoint=true;
  button.disabled=true;
  note.setAttribute('aria-busy','true');
  note.textContent='正在保存续算结果和分支索引…';
  try{
    const row=await api(source.path+'/practice',send('POST',{line:source.exercise.line}));
    if(row?.line!==source.exercise.line||row.iterations!==source.iteration||!row.entry||row.entry===source.exercise.entry)
      fail('未能确认保存结果。请重新打开题库核对。');
    source.exercise=row;
    source.saved=true;
    if(source===downloadable)libraryNotice(source);
  }catch(e){
    if(source===downloadable){
      note.textContent=e.status===409?'题目已被替换或删除。请重新打开题库。':e.message;
      note.setAttribute('aria-busy','false');
    }
  }finally{
    readingCheckpoint=false;
    button.disabled=false;
    updatingExercise=null;
  }
};
// Browsing an archive must not acquire the workstation's full-tree slot.
// Verify an existing handle before reuse, including after a server restart.
async function ensureArchive(source){
  if(!source?.archive)return;
  if(source.archive.streetPack)fail('多街练习包只提供策略查看。');
  const original=solved;
  const assertCurrent=()=>{
    if(source!==downloadable||solved!==original)fail('当前局面已经改变，请从新局面重试。');
  };
  assertCurrent();
  if(source.path){
    try{
      const state=await api(source.path+'?summary=true');
      assertCurrent();
      if(state.status!=='done'||!state.checkpoint_ready||state.checkpoint_iteration!==source.iteration||
         state.checkpoint_bytes!==source.size)fail('已打开的策略与原练习不一致。');
      return;
    }catch(e){
      if(e.status!==404&&e.status!==410)throw e;
      assertCurrent();
      source.path=null;
      $('job-info').hidden=$('job-details').hidden=true;
      $('job-id').value='';
    }
  }
  libraryNotice(source,true);
  const controls=['download-checkpoint','continue-checkpoint','import','open-checkpoint','refine-selected']
    .map($).filter(Boolean).map(button=>[button,button.disabled,button.textContent]);
  for(const [button] of controls){
    button.disabled=true;
    if(button.id==='refine-selected'||button.id==='continue-checkpoint')button.textContent='正在读取完整策略…';
  }
  try{
    const request=await window.riverPractice.archive.openSaved(original,source.archive);
    assertCurrent();
    source.request=request;
    source.path='/'+source.archive.id;
    $('job-id').value=source.archive.id;
    $('job-info').hidden=false;
    $('job-info').textContent='原求解任务号';
  }finally{
    if(source===downloadable)libraryNotice(source);
    for(const [button,disabled,label] of controls){
      button.disabled=disabled;
      if(button.id==='refine-selected'||button.id==='continue-checkpoint')button.textContent=label;
    }
  }
}
$('download-checkpoint').onclick=async e=>{
  if(readingCheckpoint||busy||!downloadable||downloadable.archive?.streetPack)return;
  const button=e.currentTarget,source=downloadable;
  if(!source.archive)return saveCheckpoint(button,source.path,source.iteration,source.size);
  readingCheckpoint=true;
  const previous=button.textContent;
  try{
    issue(null);
    button.textContent='正在读取完整策略…';
    await ensureArchive(source);
    await saveCheckpoint(button,source.path,source.iteration,source.size);
  }catch(err){issue(err);}
  finally{
    readingCheckpoint=false;
    if(source===downloadable)button.textContent=previous;
  }
};

// Preserve the action sequence across boards. Exported node ids are local
// to a view and must never be used as identifiers in a second view.
function actionPath(extra){
  const path=route.slice(1).map(({id},i)=>nodes.get(route[i].id).actions.findIndex(a=>
    nextSteps(a).some(step=>step.child===id)));
  if(extra!=null)path.push(extra);
  return path;
}
function followLine(path){
  // Paths are absolute, including after a resume which auto-selects the
  // recorded decision while painting the refreshed EV summary.
  route=[{id:0,desc:'起始节点'}];
  for(const action of path){
    const node=nodes.get(route.at(-1).id);
    const step=node.actions[action];
    if(!step)break;
    const next=nextSteps(step)[0];
    if(!next)break;
    route.push({id:next.child,desc:parents.get(next.child).desc});
  }
  display();
}
async function readLine(source,runout,path,dialog,report=null){
  if(readingCheckpoint||busy){
    if(report)fail('正在读取另一个局面，请稍后重试。');
    return;
  }
  readingCheckpoint=true;
  const apply=$('board-apply');
  const previous=apply.textContent;
  dialog.inert=true;
  dialog.setAttribute('aria-busy','true');
  dialog.oncancel=e=>e.preventDefault();
  apply.textContent='正在读取…';
  try{
    issue(null);
    const original=solved;
    const helpers=window.riverPractice.archive;
    const origin=source.archive&&{...source.archive};
    const doc=origin?await helpers.projection({doc:original,origin},runout,
      step=>{apply.textContent=helpers.readMessage(step)+'…';}):
      await api(source.path+'/view',send('POST',{runout}));
    if(source!==downloadable||original!==solved)fail('当前局面已经改变，请重新选择公共牌。');
    if(doc?.result?.iterations!==source.iteration||!same(doc?.request?.export_runout,runout))fail('返回的求解轮数或公共牌与所选路线不一致。');
    if(report)report.verify(doc);
    const selection=source===downloadable?rangeView.selection():null;
    const sameDecision=same(path,actionPath(null));
    showResult(doc,null,source);
    // A legacy projection may open a transient job. Adopt it only after
    // validating its displayed study and the optional report target.
    if(origin)Object.assign(source.archive,origin);
    if(origin?.id&&origin.checkpoint?.size===source.size&&/^[a-f0-9]{32}$/.test(origin.id))
      source.path='/'+origin.id;
    if(path.length)followLine(path);
    if(path.length===route.length-1)rangeView.restoreSelection(selection,sameDecision);
    if(report?.combo)rangeView.select(report.combo);
    dialog.close();
    if(report){
      $('context').scrollIntoView({block:'start'});
      if(report.train){
        const group=report.combo&&[...classMap].find(([,hands])=>hands.includes(sortHand(report.combo)))[0];
        begin(nodes.get(route.at(-1).id),report.combo?{group,exact:report.combo}:null);
      }
    }
  }catch(e){
    if(report)throw e;
    dialog.close();
    issue(/blocked export_runout/i.test(e.message)?new Error('所选发牌没有可用组合，请换一张牌。'):e);
  }finally{
    readingCheckpoint=false;
    apply.textContent=previous;
    dialog.oncancel=null;
    dialog.inert=false;
    dialog.removeAttribute('aria-busy');
  }
}
$('open-saved').onclick=()=>{
  if(!pendingResume?.doc)return;
  const {doc,source}=pendingResume;
  $('checkpoint-dialog').close();
  guard(()=>showResult(doc,null,source));
};
function chooseLine(action=null){
  if(!downloadable||busy||readingCheckpoint)return;
  const q=solved.request, current=nodes.get(route.at(-1).id);
  const fixed=action==null?q.board:current.board;
  const selected=action==null&&q.export_runout?q.board.concat(q.export_runout):current.board;
  openDeck(selected,{fixed,action});
}
$('choose-line').onclick=()=>chooseLine();

// Upload once. A finished import is a regular job that owns the original
// bytes. The first view travels with its result, so opening it needs no POST.
async function openCheckpoint(file){
  const limit=highMemory?10240:workstation?3456:100;
  if(file.size<16||file.size>limit*1024*1024){
    const advice=file.size>3456*1024*1024&&!highMemory?'请在本机用 --high-memory 启动后再试。':
      file.size>100*1024*1024&&!workstation?'大树检查点请在本机工作站导入。':'';
    fail('请选择有效的 .rrcp 文件，当前服务最大 '+limit+' MiB。'+advice);
  }
  lock(true);
  $('browser').inert=true;
  $('pause').hidden=true;
  $('cancel').textContent='取消打开';
  $('cancel').disabled=false;
  $('progress').removeAttribute('value');
  $('job-label').textContent='正在上传并校验检查点 · '+fileSize(file.size);
  $('progress-wrap').scrollIntoView({block:'nearest'});
  job={upload:new AbortController(),stopping:false};
  try{
    const opened=await api('/checkpoint-open',{...sendCheckpoint(file),signal:job.upload.signal});
    const {id,request,opened_at:iteration,goal_met:goalMet}=opened;
    const path='/'+encodeURIComponent(id);
    job={path,stopping:false};
    $('job-label').textContent='正在读取第 '+iteration+' 轮的策略与行动 EV…';
    while(true){
      const state=await api(path);
      if(job.stopping||state.status==='cancelled')fail('已取消打开检查点。');
      if(state.status==='error')fail(state.error||'检查点读取失败。');
      if(state.status==='done'){
        if(!state.checkpoint_ready||state.checkpoint_iteration!==iteration||state.checkpoint_bytes!==file.size||
           state.result?.iterations!==iteration||!same(state.result.export_runout,request.export_runout))
          fail('返回的存档大小、轮数或公共牌与所选检查点不一致。');
        return {source:{path,request,iteration,goalMet,size:state.checkpoint_bytes},doc:{request,result:state.result}};
      }
      await sleep(250);
    }
  }finally{
    job=null;
    $('pause').hidden=false;
    $('cancel').textContent='取消计算';
    $('browser').inert=false;
    lock(false);
  }
}
// Offer inline refinement only for a live, unfinished archive. Recheck its
// identity and work limit when opened, never on every range hover.
function canRefine(source){
  return !!(source?.path||source?.archive)&&!source.archive?.streetPack&&(!source.goalMet||source.request.target_gap>0&&solved.result.gap>0)&&
    !source.blocked&&integer(source.iteration,1,19999);
}
function resumeDevice(){
  const choice=$('resume-backend'),note=$('resume-device-note');
  const backend=choice.value||pendingResume?.source.request.backend;
  const raked=!!pendingResume?.source.request.rake_bps;
  choice.querySelector('[value=cuda]').disabled=raked;
  note.textContent=raked?'有抽水的牌局使用 CPU。':backend==='cuda'?'需要求解服务器支持 NVIDIA CUDA。没有可用显卡时可改选 CPU。':
    backend==='auto'?'由服务器按任务和可用设备选择，完成后可查看实际设备。':'';
  note.hidden=choice.disabled||!note.textContent;
}
$('resume-backend').onchange=resumeDevice;
$('resume-form').oninput=()=>$('resume-error').hidden=true;
async function previewCheckpoint(file){
  if(busy||readingCheckpoint||!file&&downloadable?.archive?.streetPack)return;
  readingCheckpoint=true;
  for(const id of ['open-checkpoint','continue-checkpoint','import','run','run-batch'])$(id).disabled=true;
  try{
    issue(null);
    await profileReady;
    if(file){
      pendingResume=await openCheckpoint(file);
    }else{
      const source=downloadable;
      await ensureArchive(source);
      const {path,iteration}=source;
      const state=await api(path+'?summary=true');
      if(source!==downloadable)fail('当前局面已经改变，请重新打开续算。');
      if(!state.checkpoint_ready||state.checkpoint_iteration!==iteration){
        downloadable.blocked=true;
        $('refine-selected')?.remove();
        fail('此检查点已更新或已被清理，请导入本机保存的 .rrcp 文件。');
      }
      pendingResume={source:downloadable,previous:{path:actionPath(null),runout:solved.request.export_runout,selection:rangeView.selection()}};
    }
    const {request,iteration:n,goalMet,size}=pendingResume.source;
    const q=validateConfig(request);
    if(q.large_tree&&!workstation)fail(workstationRequired);
    if(!integer(n,1,q.iterations))fail('检查点中的轮数无效。');
    // The work meter pays for the new iterations and two evaluation
    // traversals. The job API still accepts an absolute iteration target.
    const achieved=(pendingResume.doc||solved).result.gap;
    const ceiling=goalMet?Math.min(achieved,q.target_gap):q.target_gap;
    const cannotTighten=goalMet&&!(ceiling>0);
    let limit=20000;
    if(!cannotTighten&&n<limit){
      const plan=await api('/estimate',send('POST',request));
      // A target reached without a saved curve needs one more pass to
      // check the tighter stopping criterion before touching regrets.
      const check=goalMet&&!q.collect_curve?1:0;
      limit=plan.complete&&integer(plan.max_iterations,0,20000)&&plan.reasons.every(r=>r==='work')?
        Math.min(limit,n+Math.max(0,Math.floor(plan.limits.work/plan.work_per_pass)-2-check)):n;
    }
    const blocked=cannotTighten||n>=limit;
    if(!file&&blocked){
      pendingResume.source.blocked=true;
      $('refine-selected')?.remove();
    }
    const target=$('resume-iterations');
    target.min=n+1;
    target.max=limit;
    target.disabled=$('resume-run').disabled=blocked;
    target.value=blocked?'':Math.min(limit,q.iterations>n?q.iterations:Math.max(n*2,n+25));
    const device=$('resume-backend');
    device.disabled=$('resume-settings').hidden=$('resume-min').hidden=blocked;
    device.options[0].textContent='沿用 · '+backendName(q.backend);
    device.value='';
    resumeDevice();
    $('resume-error').hidden=true;
    $('resume-min').textContent='已完成 '+n+' 轮 · 本次最多新增 '+(limit-n)+' 轮 · 总上限 '+limit;
    const input=$('resume-gap');
    input.disabled=$('resume-goal').hidden=blocked||!(ceiling>0);
    input.required=goalMet&&!input.disabled;
    input.value='';
    if(!input.disabled){
      const percent=v=>Number((50*v/q.pot).toPrecision(4));
      pendingResume.ceiling=ceiling;
      input.placeholder='沿用 '+percent(q.target_gap)+'%';
      if(goalMet)input.value=percent(Math.min(q.target_gap/2,achieved*.8));
      $('resume-gap-help').textContent='当前 '+percent(achieved)+'%，原目标 '+percent(q.target_gap)+'%。'+
        (goalMet?'已达标。请设置更低的目标继续求解。':'留空沿用，也可设置更低的目标。');
    }
    $('resume-note').textContent=blocked?(cannotTighten?'当前可利用度已为零，无需续算。':'已达到当前预算的迭代上限。'):
      '续算沿用范围、下注树和锁定设置。到达总轮数或满足精度目标时停止。';
    $('checkpoint-info').textContent=[...(q.large_tree?['大树 · 本机工作站']:[]),algorithmName(q.algorithm),
      '底池 '+q.pot,'有效筹码 '+q.stack,'锁定 '+q.locks.length+' 项','已完成 '+n+' 轮',fileSize(size)].join(' · ');
    html('checkpoint-board',q.board.concat(pendingResume.previous?.runout||q.export_runout||[]).map(card).join(''));
    $('open-saved').hidden=$('checkpoint-loaded').hidden=!file;
    $('checkpoint-dialog').showModal();
    $('checkpoint-dialog').scrollTop=0;
    if(!file&&!blocked)target.focus();
    if(file)$('open-saved').focus();
  }catch(e){
    pendingResume=null;
    if(e.name==='AbortError')issue(new Error('已取消打开检查点。'));
    else if(/requires workstation/i.test(e.message))issue(new Error('大树检查点需在本机用 pokerlab --workstation 启动后导入。'));
    else if(/checkpoint checksum mismatch/i.test(e.message))issue(new Error('检查点校验失败，文件可能不完整。请重新下载或选择其他存档。'));
    else if(/insufficient host memory for checkpoint/i.test(e.message))issue(new Error('服务器内存不足，无法读取此检查点。请释放内存后重试。'));
    else if(/invalid checkpoint|damaged|checkpoint format/i.test(e.message))issue(new Error('检查点损坏或格式不受支持。请选择由此版本导出的 .rrcp 文件。'));
    else issue(e);
  }finally{
    readingCheckpoint=false;
    for(const id of ['open-checkpoint','continue-checkpoint','import','run','run-batch'])$(id).disabled=busy;
  }
}
$('continue-checkpoint').onclick=()=>previewCheckpoint(null);
$('open-checkpoint').onclick=()=>$('checkpoint-file').click();
$('checkpoint-file').onchange=e=>{
  const file=e.target.files[0];
  e.target.value='';
  if(file)previewCheckpoint(file);
};
$('close-checkpoint').onclick=()=>$('checkpoint-dialog').close();
$('checkpoint-dialog').onclose=()=>{if(!$('checkpoint-dialog').open)pendingResume=null;};
$('resume-form').onsubmit=async e=>{
  e.preventDefault();
  if(busy||!pendingResume||$('resume-run').disabled)return;
  const context=pendingResume,{source,previous}=context;
  const {request,iteration:from}=source;
  const backend=$('resume-backend').value,wasResult=!$('browser').hidden;
  const next={...request,iterations:$('resume-iterations').valueAsNumber};
  const precision=$('resume-gap');
  let targetGap;
  if(!precision.disabled&&precision.value!==''){
    targetGap=precision.valueAsNumber*request.pot/50;
    if(!(targetGap>=0&&targetGap<context.ceiling)){
      $('resume-error').textContent='目标必须低于'+(source.goalMet?'已达到的精度':'原目标')+'。';
      $('resume-error').hidden=false;
      precision.focus();
      return;
    }
  }
  let committed=false;
  $('checkpoint-dialog').close();
  try{
    issue(null);
    view(false);
    lock(true);
    const {doc,id,checkpoint}=await calculate(next,'从第 '+from+' 轮续算 · ',{source,backend,targetGap});
    const exercise=source.exercise||source.archive?.entry;
    if(checkpoint&&exercise)checkpoint.exercise=exercise;
    const project=previous?.runout&&!same(previous.runout,doc.request.export_runout);
    if(!previous)settings({...doc.request,save_checkpoint:true,collect_curve:!!doc.request.collect_curve});
    else if(downloadable===source){
      if($('iterations').valueAsNumber===solved.request.iterations)$('iterations').value=next.iterations;
      if(targetGap!=null&&$('target_gap').valueAsNumber===request.target_gap)$('target_gap').value=targetGap;
      if(backend&&$('backend').value===(request.backend||'cpu')){
        $('backend').value=backend;
        $('backend').onchange();
      }
    }
    showResult(doc,id,checkpoint);
    committed=true;
    if(project){
      const chosen=await api(checkpoint.path+'/view',send('POST',{runout:previous.runout}));
      showResult(chosen,null,checkpoint);
    }
    if(previous){
      followLine(previous.path);
      rangeView.restoreSelection(previous.selection);
    }
  }catch(err){
    if(!committed)view(wasResult);
    if(committed||job?.stopping||err.message==='已取消计算。')issue(err);
    else{
      // The failed attempt has its own id. Keep the original source and
      // user's total so even a large file can be retried without re-upload.
      pendingResume=context;
      const error=$('resume-error');
      error.textContent=/CUDA/i.test(err.message)?'CUDA 续算失败。可改选 CPU 后重试，原检查点未更改。':err.message;
      error.hidden=false;
      $('checkpoint-dialog').showModal();
      $('resume-backend').focus();
      error.scrollIntoView({block:'nearest'});
    }
  }
  finally{job=null;lock(false);}
};
$('save').onclick=()=>guard(()=>save($('browser').hidden?build():solved.request,'pokerlab-config'));
$('save-all').onclick=()=>guard(()=>save({format:'pokerlab-snapshot-v1',...solved},'pokerlab-snapshot'));
document.addEventListener('click',e=>{
  if($('file-menu').open&&!e.target.closest('#file-menu summary'))$('file-menu').open=false;
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&$('file-menu').open)$('file-menu').open=false;
});
$('import').onclick=()=>$('file').click();
$('file').onchange=async e=>{
  const file=e.target.files[0];
  e.target.value='';
  if(!file||busy)return;
  try{
    issue(null);
    $('import').disabled=true;
    if(file.size>128*1024*1024)fail('文件超过 128 MiB。');
    const doc=JSON.parse(await file.text());
    if(busy)fail('请等计算结束再导入。');
    if(!doc||typeof doc!=='object'||(doc.format&&!['pokerlab-snapshot-v1','riverroom-snapshot-v1'].includes(doc.format)))fail('请选择求解配置或结果 JSON。');
    if('result' in doc||'request' in doc||'format' in doc)showResult(doc);
    else{settings(doc);view(false);}
  }catch(err){issue(err);}
  finally{$('import').disabled=busy;}
};
function view(results){
  if(!results)rangeEquity.close();
  $('view-tabs').hidden=!solved;
  $('save-all').hidden=!results;
  $('builder').hidden=results;
  $('browser').hidden=!results;
  $('results').setAttribute('aria-pressed',results);
  $('edit').setAttribute('aria-pressed',!results);
  window.scrollTo(0,0);
}
$('edit').onclick=()=>view(false);
$('results').onclick=()=>view(true);

function label(a){
  return String(a.label).replace(/^Raise to/,'加注到').replace(/^Fold/,'弃牌').replace(/^Check/,'过牌')
    .replace(/^All-in/,'全压').replace(/^Bet/,'下注').replace(/^Call/,'跟注');
}
function nextSteps(a){
  if(a.child!=null)return [{child:a.child,card:''}];
  return a.runouts||[];
}
const hue=i=>hues[i%hues.length];
const canTest=c=>window.riverPractice.eligible(c);
const boardView=n=>`<div class="row"><h3>${n.actor.toUpperCase()} 行动</h3><span class="accent">底池 ${num(n.pot)}</span></div><div class="board">${n.board.map(card).join('')}</div>`;
function drawCurve(result){
  const series=result.curve;
  $('curve').hidden=true;
  if(!Array.isArray(series)||!series.length||series.length>801||!series.every((p,i)=>
    Number.isSafeInteger(p?.iterations)&&p.iterations>(series[i-1]?.iterations||0)&&
    Number.isFinite(p.gap)&&p.gap>=0))return;
  const first=series[0],last=series.at(-1);
  const max=Math.max(...series.map(p=>p.gap));
  const delta=Math.log2(last.iterations/first.iterations);
  const xy=series.map(p=>{
    const x=delta?Math.log2(p.iterations/first.iterations)/delta:1;
    return [4+592*x,6+64*(1-p.gap/(max||1))];
  });
  const dots=xy.map(([x,y],i)=>{
    const p=series[i];
    const r=i===xy.length-1?3.4:xy.length>50?1.5:2.5;
    return `<circle cx="${x}" cy="${y}" r="${r}"><title>第 ${p.iterations} 轮 · ${gap(p.gap)} 筹码</title></circle>`;
  }).join('');
  const plot=series.length===1?'<small>仅记录到一次评估。</small>':`
    <div class="curve-plot">
      <div><small>${gap(max)}</small><small>0</small></div>
      <svg viewBox="0 0 600 76" preserveAspectRatio="none" aria-label="双方增益之和随迭代轮数的变化" role="img">
        <path d="M4 6H596 M4 38H596 M4 70H596" stroke="#425358" stroke-dasharray="4 4"/>
        <polyline points="${xy.map(point=>point.join(',')).join(' ')}" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/>
        ${dots}
      </svg>
    </div>
    <div class="row"><small>第 ${first.iterations} 轮</small><small>迭代轮数 · 对数轴</small><small>第 ${last.iterations} 轮</small></div>`;
  html('curve',`<div class="curve-chart">${plot}</div><div class="curve-text">
    <h3>收敛曲线</h3><small>双方增益之和 · 筹码</small>
    <strong class="accent">${series.length>1?gap(first.gap)+' → ':''}${gap(last.gap)}</strong>
    <small>${result.stop_reason==='target'?'已达到停止目标':'迭代完成'}</small>
    </div>
    <details><summary>查看 ${series.length} 个采样点</summary><div class="curve-log">
      <table><thead><tr><th>迭代轮数</th><th>双方增益之和</th><th>平均可利用度 / 底池</th></tr></thead>
      <tbody>${series.map(p=>`<tr><td>${p.iterations}</td><td>${gap(p.gap)}</td><td>${gap(p.mean_gap_pct)}%</td></tr>`).join('')}</tbody></table>
    </div></details>`);
  $('curve').hidden=false;
}
function validateResult(doc){
  const q=validateConfig(doc.request),r=doc.result;
  if(doc.sample!==undefined&&(!['oop','ip'].every(p=>integer(doc.sample?.[p],q[p].length,1326))||
     !['oop','ip'].some(p=>doc.sample[p]>q[p].length)))fail('原范围与抽样组合数不符。');
  if(!r||![r.oop_ev,r.ip_ev,r.gap].every(Number.isFinite)||r.gap<0||!integer(r.iterations,1,q.iterations)||
    !sameRake(q,r)||(q.rake_bps&&(!Number.isFinite(r.expected_rake)||r.expected_rake<0||r.expected_rake>q.rake_cap||
      Math.abs(q.pot-r.oop_ev-r.ip_ev-r.expected_rake)>1e-7*(q.pot+q.stack)))||
    (r.backend!==undefined&&!['cpu','cuda'].includes(r.backend))||
    (r.algorithm!==undefined&&r.algorithm!==q.algorithm)||(r.threads!==undefined&&!integer(r.threads,1,8))||
    (r.lock_count!==undefined&&r.lock_count!==q.locks.length))fail('求解结果摘要无效。');
  const all=r.nodes;
  if(!Array.isArray(all)||!integer(all.length,1,nodeLimit(q)))fail('缺少可浏览节点。');
  const projected=Array.isArray(q.export_runout),path=q.board.concat(q.export_runout||[]);
  if(!same(r.export_runout,q.export_runout)||(r.exported_nodes!==undefined&&r.exported_nodes!==all.length)||
    (projected&&(r.root_only||r.exported_nodes!==all.length||!integer(r.node_count,all.length,nodeLimit(q)))))fail('导出路径或节点数与配置不符。');
  const available=[], tree=new Map(), links=new Map();
  for(const n of all){
    if(n.id!==tree.size||!['ip','oop'].includes(n.actor)||!validBoard(n.board)||!integer(n.pot,1,3e9)||
      !Array.isArray(n.actions)||!integer(n.actions.length,1,11))fail('节点数据错误。');
    if(projected?(!integer(n.source_id,n.id?all[n.id-1].source_id+1:0,n.id?r.node_count-1:0)||
       !same(n.board,path.slice(0,n.board.length))||n.board.length<q.board.length):n.source_id!==undefined)fail('节点原始编号或发牌路径无效。');
    if(!Array.isArray(n.combos)||n.combos.length>1326||!n.combos.every(c=>
      typeof c.combo==='string'&&c.combo.length===4&&comboParts(c.combo).every(isCard)&&
      new Set([...n.board,...comboParts(c.combo)]).size===n.board.length+2&&
      (c.locked===undefined||typeof c.locked==='boolean')&&Number.isFinite(c.reach)&&c.reach>=0&&c.reach<=1+1e-8&&
      (c.ev===null||Number.isFinite(c.ev))&&validMix(c.strategy)&&c.strategy.length===n.actions.length&&
      Array.isArray(c.action_ev)&&c.action_ev.length===n.actions.length&&c.action_ev.every(v=>v===null||Number.isFinite(v))))fail('组合策略格式不正确。');
    tree.set(n.id,n);
    if(n.combos.some(canTest))available.push(n);
    for(const a of n.actions){
      if(typeof a.label!=='string'||! /^(?:Check|Fold|(?:Bet|Call|Raise to|All-in) [0-9]{1,10})$/.test(a.label)||
        !integer(a.to,0,1e9)||!Array.isArray(a.runouts)||a.runouts.length>52||
          (a.needs_card!==undefined&&(!projected||a.needs_card!==true||a.child!=null||a.runouts.length||n.board.length!==path.length||n.board.length>=5))||
        (a.child!=null&&a.runouts.length))fail('节点行动格式错误。');
      for(const step of nextSteps(a)){
        if(!integer(step.child,n.id+1,all.length-1)||links.has(step.child)||
          (a.child==null&&!isCard(step.card)))fail('节点链接格式错误。');
        if(!same(all[step.child]?.board,step.card?n.board.concat(step.card):n.board))fail('行动与后续公共牌不匹配。');
        links.set(step.child,{id:n.id,desc:n.actor.toUpperCase()+' '+label(a)+(step.card?' · '+step.card:'')});
      }
    }
  }
  const root=tree.get(0);
  if(root.actor!=='oop'||!same(root.board,q.board)||root.pot!==q.pot||!root.combos.length||
    links.size!==tree.size-1)fail('根节点与配置不符，或节点之间缺少连接。');
  window.riverPractice.validateRiver(r,links);
  return {tree,links,available};
}
function showResult(doc,id=null,checkpoint=null){
  // Validate all descendants before replacing any part of the current study.
  const {tree,links,available}=validateResult(doc);
  const sameSource=checkpoint&&checkpoint===downloadable;
  const previous=sameSource?solved:id?draftSample:null;
  const sample=doc.sample||(previous?.sample&&['board','oop','ip'].every(key=>
    same(previous.request[key],doc.request[key]))?previous.sample:null);
  if(!id&&!sameSource)settings(doc.request,false,sample);
  if(sameSource&&same([...blockers],doc.request.board)&&$('by-street').checked){
    selectedLine=doc.request.export_runout;
    updateStreet();
  }
  solved={request:doc.request,result:doc.result};nodes=tree;parents=links;trainingNodes=available;
  if(!sameSource)comparisonSource={};
  if(sample)solved.sample={oop:sample.oop,ip:sample.ip};
  $('sample-source').hidden=!sample;
  $('sample-source').textContent=sample?window.riverPractice.sampleSummary(solved):'';
  const r=doc.result;
  downloadable=checkpoint;
  libraryNotice(checkpoint);
  const readOnly=!!checkpoint?.archive?.streetPack;
  $('choose-line').hidden=!checkpoint||doc.request.board.length>=5;
  const line=doc.request.export_runout;
  $('choose-line').textContent=line?.length?'换牌 · '+line.join(' '):doc.request.board.length===3?'选转牌 / 河牌':'选河牌';
  $('download-checkpoint').hidden=!checkpoint||readOnly;
  $('continue-checkpoint').hidden=!checkpoint||readOnly;
  if(checkpoint&&!readOnly)$('download-checkpoint').textContent='下载检查点 ↓ · '+fileSize(checkpoint.size);
  $('review-ev').hidden=!fromReplay;
  $('review-ev').open=!!fromReplay;
  const count=r.lock_count??doc.request.locks?.length??0;
  const device=!id&&checkpoint?
    (checkpoint.actual?'求解用 '+backendName(checkpoint.actual):'存档设置 '+backendName(doc.request.backend))+' · CPU 读取':
    r.backend==='cuda'?'CUDA'+(typeof r.gpu?.device==='string'?' · '+r.gpu.device:''):
    (r.backend==='cpu'?(doc.request.backend==='auto'?'自动选择 CPU':'CPU'):'旧结果 · 未记录设备');
  $('result-label').textContent=[id?'求解完成':readOnly?'多街练习包 · 只读':checkpoint?.archive?'本机题库 · 按需读取':checkpoint?'检查点浏览':'只读快照',r.iterations+' 轮','平均可利用度 / 底池 '+gap(50*r.gap/doc.request.pot)+'%',...(count?['锁定 '+count+' 项']:[])].join(' · ');
  $('solver-info').textContent=[...(doc.request.large_tree?[readOnly?'完整范围':'大树 · 本机工作站']:[]),algorithmName(r.algorithm??doc.request.algorithm),device,
    (r.threads||1)+' 线程',count?'锁定 '+count+' 项 · 增益在锁定约束下计算':'自由策略',
    ...(doc.request.rake_bps?[rakeLabel(doc.request),'平均抽水 '+num(r.expected_rake)]:[]),
    ...(Number.isSafeInteger(r.accumulator_bytes)?['策略累计量 '+fileSize(r.accumulator_bytes)]:[]),
    ...(Number.isSafeInteger(r.gpu?.score_bytes)?['GPU 胜负表 '+fileSize(r.gpu.score_bytes)]:[])].join('　·　');
  const originalId=id||checkpoint?.path?.slice(1);
  $('job-id').value=originalId||'';
  $('job-info').hidden=!originalId;
  $('job-info').textContent=sameSource?'原求解任务号':'查看任务号';
  $('job-details').hidden=true;
  $('copy-job').textContent='复制';
  drawCurve(r);
  const metrics=[['OOP 起点 EV',num(r.oop_ev)],['IP 起点 EV',num(r.ip_ev)],['平均可利用度 / 底池',gap(50*r.gap/doc.request.pot)+'%'],['双方增益之和',gap(r.gap)],['完成迭代',num(r.iterations)],['可浏览节点',line?tree.size+' / '+r.node_count:tree.size]];
  html('metrics',metrics.map(([title,val])=>`<div><small>${title}</small><b>${val}</b></div>`).join(''));
  rangeView.reset();
  route=[{id:0,desc:'起始节点'}];display();view(true);
  if(fromReplay)showReplayResult(fromReplay,doc.request,r.nodes,!sameSource);
}
// EVs in a solution and its downloadable snapshot always use the solve
// root. Recover the acting seat's own sunk chips over all streets, including
// raises to a street total. Never use half the pot increase facing a bet.
function evAtBasis(v,paid,action){
  if(!Number.isFinite(v))return null;
  if(rootEV)return v;
  if(paid===null)return null;
  return action?.label==='Fold'?0:v+paid;
}
function evBasis(n,ctx=window.riverPractice.trace(solved,n,parents),q=solved.request){
  const paid=q.stack-ctx.left[n.actor],other=q.stack-ctx.left[n.actor==='oop'?'ip':'oop'];
  const known=integer(paid,0,q.stack)&&integer(other,paid,q.stack)&&
    q.pot+paid+other===n.pot&&other-paid===Math.abs(ctx.bets.ip-ctx.bets.oop);
  const note=rootEV?'起点 EV 已计入从求解开始到此处的投入。':
    !known?'无法核对已投入的筹码。切到起点 EV 查看原值。':
    paid?'此刻 EV 不再扣除已投入的 '+paid+' 筹码。':'此刻 EV 与求解起点相同。';
  return {note,paid:known?paid:null,available:rootEV||known,
    value:(v,action)=>evAtBasis(v,known?paid:null,action)
  };
}
function evControls(n,ctx){
  const basis=evBasis(n,ctx);
  $('ev-current').setAttribute('aria-pressed',!rootEV);
  $('ev-root').setAttribute('aria-pressed',rootEV);
  $('ev-paid').textContent=basis.paid===null?'投入无法核对':
    basis.paid?n.actor.toUpperCase()+' 已投 '+basis.paid:'';
  $('ev-origin').title=basis.note;
  $('combo-ev-base').textContent=basis.note+'单位为筹码。';
  return basis;
}
function switchEV(root){
  if(!solved||rootEV===root)return;
  rootEV=root;
  const n=nodes.get(route.at(-1).id);
  const basis=evControls(n);
  rangeView.setBasis(basis);
  if(comparisons.length)compare();
  if($('combo-report').open)showComboReport(n,basis,true);
  // The recorded position can differ from the currently browsed node.
  if(fromReplay)showReplayResult(fromReplay,solved.request,solved.result.nodes,false);
}
$('ev-current').onclick=()=>switchEV(false);
$('ev-root').onclick=()=>switchEV(true);
function display(){
  rangeEquity.close();
  const n=nodes.get(route.at(-1).id);
  html('trail',route.map((step,i)=>`<button data-step="${i}" ${i===route.length-1?'disabled':''}>${esc(step.desc)}</button>`).join('›'));
  const street=['翻牌','转牌','河牌'][n.board.length-3];
  const ctx=window.riverPractice.trace(solved,n,parents);
  const {left,bets}=ctx,basis=evControls(n,ctx);
  const call=Math.max(bets.oop,bets.ip)-bets[n.actor];
  html('node',`<div class="board">${n.board.map(card).join('')}</div>
    <div><small>${street} · ${n.actor==='oop'?'先手':'后手'}</small><h3>${n.actor.toUpperCase()} 行动</h3></div>
    <div><small>底池</small><h3>${num(n.pot)}</h3></div>
    <div><small>身后筹码</small><h3 id="left-stack">${num(left[n.actor])}</h3></div>
    ${call?`<div><small>跟注需</small><h3 id="to-call">${num(call)}</h3></div>`:''}`);
  $('precision-info').hidden=50*solved.result.gap/solved.request.pot<=.5;
  rangeView.show(n,solved,ctx,downloadable,basis);
  rangeEquity.attach(solved,n,ctx);
  streetReport.attach(n,ctx,downloadable);
  $('strategy').replaceChildren();
  $('test-here').disabled=!n.combos.some(canTest);
  $('test-any').disabled=!trainingNodes.length;
  if($('combo-report').open)showComboReport(n,basis);
}
$('combo-report').ontoggle=()=>{
  if($('combo-report').open&&solved)showComboReport(nodes.get(route.at(-1).id));
};
function showComboReport(n,basis=evBasis(n),retain=false){
  const report=$('strategy'),top=report.scrollTop,left=report.scrollLeft;
  const head=n.actions.map((a,i)=>`<th><span class="dot" style="--hue:${rangeView.color(i)}"></span>${esc(label(a))}<small><br>频率 / EV</small></th>`).join('');
  const body=n.combos.map((c,index)=>{
    const bar=c.reach?c.strategy.map((p,i)=>`<span style="width:${pct(p)};--hue:${rangeView.color(i)}"></span>`).join(''):'';
    const vals=c.action_ev.map((v,i)=>`<td>${c.reach?pct(c.strategy[i]):'—'}<small>${c.reach?num(basis.value(v,n.actions[i])):'—'}</small></td>`).join('');
    const control=noOpponentPair(n,c)?'<small>无合法配对</small>':
      '<button class="row-lock" data-row-lock="'+index+'" aria-pressed="'+!!c.locked+'">'+(c.locked?'已锁定':'锁定')+'</button>';
    return `<tr><td>${comboHtml(c.combo)}<div class="mix">${bar}</div></td><td>${control}</td><td>${pct(c.reach)}</td><td>${c.reach?num(basis.value(c.ev)):'—'}</td>${vals}</tr>`;
  }).join('');
  html('strategy',`<table><thead><tr><th>组合</th><th>节点 ${n.source_id??n.id}</th><th>节点占比</th><th>EV</th>${head}</tr></thead><tbody>${body}</tbody></table>`);
  report.scrollTop=retain?top:0;
  report.scrollLeft=retain?left:0;
  rangeView.observeReport(n,report);
}
function navigate(id){
  const link=parents.get(id);
  if(!link||link.id!==route.at(-1).id||route.some(step=>step.id===id))return;
  route.push({id,desc:link.desc});
  display();
  if(window.matchMedia('(max-width:810px)').matches)$('context').scrollIntoView({block:'start'});
}
$('browser').onclick=e=>{
  const b=e.target.closest('button');
  if(!b)return;
  const index=b.dataset.lock??b.dataset.rowLock;
  if(index!=null)editLock(+index);
  if(b.dataset.deal!=null)chooseLine(+b.dataset.deal);
  if(b.dataset.child)navigate(+b.dataset.child);
  if(b.dataset.step){route.length=Number(b.dataset.step)+1;display();}
};
$('actions').onchange=e=>{if(e.target.value)navigate(+e.target.value);};
function reviewDecision(n,c,scroll=true){
  const path=[];
  let id=n.id;
  while(parents.has(id)){
    const link=parents.get(id);
    path.unshift({id,desc:link.desc});
    id=link.id;
  }
  route=[{id:0,desc:'起始节点'},...path];
  display();
  if(c)rangeView.select(c.combo);
  if(scroll)$('node').scrollIntoView({block:'start'});
}
// Keep the imported strategy out of the range browser until the player
// explicitly opens the answer. Closing a drill preserves the previous study.
function startDrill(doc,links,nodes,current,initial,imported=false){
  window.riverPractice.inLab({doc,links,nodes,current,initial,imported,classes:classMap,
    compareStreet:!imported&&downloadable?({n,c})=>{
      $('drill').close();
      reviewDecision(n,c);
      streetReport.compare(n);
    }:null,
    refine:!imported&&canRefine(downloadable)?({n,c})=>{
      afterReplayDrill=()=>{reviewDecision(n,c);previewCheckpoint(null);};
      $('drill').close();
    }:null,
    review:({n,c})=>{
      $('drill').close();
      if(imported)showResult(doc);
      reviewDecision(n,c);
    }});
}
function begin(here,initial){
  startDrill(solved,parents,trainingNodes,here,initial);
  $('drill').showModal();
}
$('test-any').onclick=()=>begin(null);
$('test-here').onclick=()=>begin(nodes.get(route.at(-1).id));
$('close').onclick=()=>$('drill').close();
let drillRead=0,afterReplayDrill=null;
$('drill').onclose=()=>{
  if($('drill').open)return;
  ++drillRead;
  window.riverPractice.closeDrill();
  const after=afterReplayDrill;
  afterReplayDrill=null;
  if(after)guard(after);
};
$('import-drill').onclick=()=>{
  if(busy||readingCheckpoint)return;
  window.riverPractice.closeDrill();
  $('drill-import').hidden=false;
  $('sample-drill').disabled=$('load-drill').disabled=false;
  $('drill-file-error').hidden=true;
  $('drill').showModal();
};
$('load-drill').onclick=()=>$('drill-file').click();
$('sample-drill').onclick=()=>readDrill(null);
$('drill-file').onchange=e=>{
  const file=e.target.files[0];
  e.target.value='';
  if(file)readDrill(file);
};
async function readDrill(file){
  if(busy||!$('drill').open||$('load-drill').disabled)return;
  const read=++drillRead;
  const status=$('drill-file-error');
  status.hidden=true;
  $('sample-drill').disabled=$('load-drill').disabled=true;
  try{
    if(file?.size>128*1024*1024)fail('快照不能超过 128 MiB。');
    const source=file||await fetch('/examples/hj-btn.json');
    if(!file&&!source.ok)fail('无法读取内置牌例，请稍后重试。');
    const input=await source.text();
    if(read!==drillRead||!$('drill').open)return;
    const doc=JSON.parse(input);
    if(!doc?.request||!doc.result||(doc.format&&!['pokerlab-snapshot-v1','riverroom-snapshot-v1'].includes(doc.format)))
      fail('请选择含求解结果的快照 JSON。只有配置时，请先在范围分析里求解。');
    const {links,available}=validateResult(doc);
    if(!available.length)fail('快照中没有可练习的组合。已排除锁定、未到达和缺少行动 EV 的手牌。');
    const initial=file?null:{group:'AKs',exact:'AsKs',table:{
      stakes:'9 人桌 · 1/2 · 100 BB',title:'HJ 加到 5 → BTN 再加到 13 → HJ 跟注',
      positions:{oop:'HJ',ip:'BTN'}
    }};
    startDrill(doc,links,available,doc.result.nodes[0],initial,true);
  }catch(err){
    if(read!==drillRead)return;
    status.textContent=err instanceof SyntaxError?'无法解析快照，请选择有效的结果 JSON。':err.message;
    status.hidden=false;
  }finally{if(read===drillRead)$('sample-drill').disabled=$('load-drill').disabled=false;}
}
$('job-info').onclick=()=>{
  $('job-details').hidden=!$('job-details').hidden;
  if(!$('job-details').hidden)$('job-id').select();
};
$('copy-job').onclick=async()=>{
  const field=$('job-id');
  if(!field.value)return;
  field.select();
  try{
    await navigator.clipboard.writeText(field.value);
    $('copy-job').textContent='已复制';
  }catch{$('copy-job').textContent='请手动复制';}
};

// A zero-probability betting line can still be locked. Check only the
// physical cards in the saved opponent range, just as the solver does.
const lockOpponents=new WeakMap();
function noOpponentPair(n,c){
  if(c.reach!==0||c.locked)return false;
  let hands=lockOpponents.get(n);
  if(!hands){
    const range=solved.request[n.actor==='oop'?'ip':'oop'];
    hands=[...parseRange(range).keys()].map(comboParts).filter(pair=>pair.every(card=>!n.board.includes(card)));
    lockOpponents.set(n,hands);
  }
  const [a,b]=comboParts(c.combo);
  return !hands.some(pair=>!pair.includes(a)&&!pair.includes(b));
}
function editLock(index){
  const n=nodes.get(route.at(-1).id),c=n.combos[index];
  if(!c||noOpponentPair(n,c))return;
  const source=n.source_id??n.id;
  const original=validateConfig(solved.request);
  const locks=lockedShape===treeKey(original)?draftLocks:original.locks;
  const matches=item=>item.node===source&&sortHand(item.combo)===sortHand(c.combo);
  const current=locks.find(matches);
  $('lock-caption').textContent='节点 '+source+' · '+n.actor.toUpperCase()+' · '+c.combo+' · '+n.board.join(' ');
  html('lock-inputs',n.actions.map((a,i)=>
    '<div class="row"><label for="weight-'+i+'">'+esc(label(a))+'</label>'+
    '<input id="weight-'+i+'" type="number" min="0" max="100" step="any" required>%'+
    '<button data-only="'+i+'">全选此项</button></div>').join(''));
  const inputs=[...$('lock-inputs').querySelectorAll('input')];
  const values=()=>inputs.map(el=>el.valueAsNumber/100);
  function update(){
    const p=values(),sum=p.reduce((x,y)=>x+y,0);
    const valid=inputs.every(el=>el.validity.valid)&&validMix(p);
    $('lock-total').textContent='合计 '+num(100*sum)+'%';
    $('lock-total').className=valid?'accent':'error';
    $('apply-lock').disabled=!valid;
  }
  function write(probabilities){
    const percentages=probabilities.map(v=>+Math.min(100,v*100).toFixed(6));
    const best=percentages.indexOf(Math.max(...percentages));
    percentages[best]=+(100-percentages.reduce((v,p,i)=>v+(i===best?0:p),0)).toFixed(6);
    inputs.forEach((el,i)=>el.value=percentages[i]);
    update();
  }
  write(current?.strategy||c.strategy);
  $('lock-inputs').oninput=update;
  $('lock-inputs').onclick=e=>{
    const b=e.target.closest('[data-only]');
    if(b)write(inputs.map((_,i)=>Number(i===+b.dataset.only)));
  };
  $('lock-reset').onclick=()=>write(c.strategy);
  $('apply-lock').onclick=()=>guard(()=>{
    const strategy=values();
    if(!validMix(strategy))return;
    const next=locks.filter(item=>!matches(item));
    next.push({node:source,combo:c.combo,strategy});
    settings({...original,locks:next},!!fromReplay,solved.sample);
    $('lock-dialog').close();
    view(false);
    $('locks').scrollIntoView({block:'center'});
  });
  $('lock-dialog').showModal();
}
$('lock-close').onclick=()=>$('lock-dialog').close();

// Save one decision, never the full tree or a reference to its ancestors.
// A local node id (or action index) may mean something else after a new deal.
function summary(doc,node,source=null){
  const {request,result}=doc;
  const ctx=window.riverPractice.trace(doc,node,parents);
  const rows=new Map(node.combos.map(c=>[sortHand(c.combo),c]));
  if(rows.size!==node.combos.length)fail('同一节点内的手牌组合重复，无法比较。');
  const line=ctx.route.map(({p,index,child})=>{
    const a=p.actions[index];
    return p.actor.toUpperCase()+' '+label(a)+(p.board.length<child.board.length?' · '+child.board.at(-1):'');
  });
  const position=[request.board,request.pot,request.stack,node.actor,node.board,node.pot,line,ctx.left];
  return {
    request,node,source,position,rows,line,left:ctx.left[node.actor],sample:doc.sample,
    paid:evBasis(node,ctx,request).paid,
    // Reach already includes card removal and the probability of getting here.
    ev:node.id===0?result.oop_ev:compareMean(node.combos,c=>c.ev),
    ip:result.ip_ev,gap:result.gap,iterations:result.iterations,
    algorithm:algorithmName(result.algorithm??request.algorithm),
    count:result.lock_count??request.locks?.length??0
  };
}
function compareMean(combos,get){
  let total=0,sum=0;
  for(const row of combos){
    if(!row.reach)continue;
    const v=get(row);
    if(!Number.isFinite(v))return null;
    total+=row.reach;
    sum+=row.reach*v;
  }
  return total?sum/total:null;
}
const deltaText=n=>n>0?'+'+num(n):num(n);
const letter=i=>String.fromCharCode(65+i);
function compareDelta(entry,ev,base){
  return same(entry.position,comparisons[0].position)&&Number.isFinite(ev)&&Number.isFinite(base)?
    deltaText(ev-base):'—';
}
function compareHand({node,rows,paid},key){
  const keys=classMap.get(key)||[key];
  const combos=keys.map(k=>rows.get(k)).filter(Boolean);
  const reason=!combos.length?(keys.every(k=>comboParts(k).some(c=>node.board.includes(c)))?'公共牌阻断':'范围外'):
    !combos.some(c=>c.reach>0)?'未到达':'';
  const ev=evAtBasis(compareMean(combos,c=>c.ev),paid);
  return {reason,ev,actions:node.actions.map((a,i)=>({
    name:label(a),freq:compareMean(combos,c=>c.strategy[i]),
    ev:evAtBasis(compareMean(combos,c=>c.action_ev[i]),paid,a)
  }))};
}
function drawMix(){
  const combo=$('compare-combo').value;
  if(!$('compare-body').hidden){
    for(const entry of comparisons){
      const shown=(classMap.get(combo)||[combo]).map(key=>entry.rows.get(key)).filter(row=>row?.reach>0);
      if(shown.length===1)rangeView.noteShown(shown[0]);
    }
  }
  const hands=comparisons.map(entry=>compareHand(entry,combo));
  const frequency=v=>v>0&&v<.0005?'&lt;0.05%':v<1&&v>.9995?'&gt;99.95%':pct(v);
  const labels=[...new Set(hands.flatMap(hand=>hand.actions.map(a=>a.name)))];
  const head=labels.map(a=>'<th>'+esc(a)+'<small>频率 / EV</small></th>').join('');
  const body=hands.map(({ev,actions,reason},i)=>{
    // Align by actual action and amount, not by the order of the sizing menu.
    const aligned=labels.map(name=>actions.find(a=>a.name===name));
    const segments=aligned.map((a,j)=>a?.freq?'<span style="width:'+a.freq*100+'%;--hue:'+hue(j)+'"></span>':'').join('');
    const entry=comparisons[i];
    const diff=compareDelta(entry,ev,hands[0].ev);
    const values=aligned.map((a,j)=>a&&a.freq!==null?
      '<td><span class="dot" style="--hue:'+hue(j)+'"></span>'+frequency(a.freq)+'<small>'+num(a.ev)+'</small></td>':'<td>—</td>').join('');
    return '<tr><td>'+letter(i)+' · '+entry.node.actor.toUpperCase()+
      (reason?'<small>'+reason+'</small>':'<div class="mix">'+segments+'</div>')+
      '</td><td>'+num(ev)+'</td><td>'+diff+'</td>'+values+'</tr>';
  }).join('');
  html('compare-mix','<table><thead><tr><th>方案</th><th>'+(classMap.has(combo)?'整组':'组合')+' EV</th><th>相对 A</th>'+head+'</tr></thead><tbody>'+body+'</tbody></table>');
}
function expandCompare(open){
  $('compare-body').hidden=!open;
  $('collapse-compare').textContent=open?'收起':'展开';
  $('collapse-compare').setAttribute('aria-expanded',open);
}
function compare(focus=false,selection=null){
  $('comparison').hidden=!comparisons.length;
  if(!comparisons.length){
    html('compare-values','');html('compare-mix','');html('compare-combo','');
    return;
  }
  if(focus)expandCompare(true);
  const first=comparisons[0];
  const roots=comparisons.every(x=>x.node.id===0);
  const different=comparisons.some(x=>!same(x.position,first.position));
  const rangeChanged=comparisons.some(x=>!same(x.request.oop,first.request.oop)||!same(x.request.ip,first.request.ip));
  $('compare-scope').textContent=(roots?'OOP · 起始节点':'当前行动方 · '+(rootEV?'起点 EV':'此刻 EV'))+' · '+comparisons.length+' / 8';
  $('compare-basis').hidden=roots;
  $('compare-root').setAttribute('aria-pressed',rootEV);
  $('compare-current').setAttribute('aria-pressed',!rootEV);
  const note=$('compare-note');
  const base='A 为基准。'+(roots?'':'范围 EV 只计算轮到该位置行动时的收益。'+
    (rootEV?'起点 EV 扣除已投入筹码。':'此刻 EV 不再扣除已投入筹码。'));
  note.textContent=base+(different?'位置、牌面、行动路线或筹码不同的节点只并排展示。':'')+
    (rangeChanged?'起始范围不同，也会影响差值。':'');
  const rows=comparisons.map((entry,i)=>{
    const {request:q,node:n}=entry;
    const sizesOf=m=>[...m.bets.map(v=>v+'%'),...(m.allow_all_in?['全压']:[])].join(' / ')||'只过牌';
    const sizes=q.street_menus?.length?remaining(q).map(street=>streetLabels[street]+' '+sizesOf(menuAt(q,street))).join(' · '):sizesOf(q);
    const baseButton=i?'<button data-base="'+i+'">设为基准</button>':'';
    const ev=evAtBasis(entry.ev,entry.paid);
    const diff=compareDelta(entry,ev,evAtBasis(first.ev,first.paid));
    const line=entry.line.length?entry.line.join(' › '):'起始节点';
    return '<tr><td><b>'+letter(i)+' · '+n.actor.toUpperCase()+'</b><small>'+esc(sizes)+'</small></td>'+
      '<td class="compare-position">'+esc(n.board.join(' '))+'<small>'+esc(line)+'</small>'+
      '<small>底池 '+n.pot+' · 身后 '+entry.left+(entry.paid===null?' · 投入无法核对':entry.paid?' · 已投 '+entry.paid:'')+'</small></td>'+
      '<td>'+num(ev)+'</td><td>'+diff+'</td>'+(roots?'<td>'+num(entry.ip)+'</td>':'')+
      '<td>'+entry.algorithm+' · '+entry.iterations+' 轮<small>全局 Gap '+gap(entry.gap)+(entry.count?' · 锁定 '+entry.count:'')+
      (entry.sample?' · 抽样':'')+'</small></td><td>'+baseButton+
      '<button data-plan="'+i+'">载入配置</button><button class="plain danger" data-drop="'+i+'">移除</button></td></tr>';
  }).join('');
  html('compare-values','<table><thead><tr><th>方案 / 下注</th><th>牌面与行动路线</th><th>'+(roots?'OOP':'范围')+
    ' EV</th><th>相对 A</th>'+(roots?'<th>IP EV</th>':'')+'<th>求解</th><th>管理</th></tr></thead><tbody>'+rows+'</tbody></table>');
  // A blocked pin is still the selected hand. Keep it in the selector and
  // show why it cannot be played instead of substituting a different suit.
  const previous=selection?.exact?sortHand(selection.exact):selection?.pinned||$('compare-combo').value;
  const combos=new Set(comparisons.flatMap(item=>[...item.rows.keys()]));
  if(previous&&!classMap.has(previous))combos.add(previous);
  const groups=[...classMap].filter(([key,cards])=>cards.some(c=>combos.has(c))||key===previous);
  html('compare-combo',[...combos].map(c=>'<option>'+esc(c)+'</option>').join('')+
    groups.map(([key])=>'<option value="'+key+'">'+key+' 整组</option>').join(''));
  if(combos.has(previous)||groups.some(([key])=>key===previous))$('compare-combo').value=previous;
  drawMix();
  if(focus)$('comparison').scrollIntoView({block:'start'});
}
$('compare-add').onclick=()=>guard(()=>{
  const node=nodes.get(route.at(-1).id);
  if(!node)fail('找不到当前节点，请重新选择行动。');
  const entry=summary(solved,node,comparisonSource);
  if(!comparisons.some(item=>item.source===entry.source&&same(item.position,entry.position))){
    if(comparisons.length>=8)fail('对比最多保留 8 组，请移除一组后再试。');
    comparisons.push(entry);
  }
  compare(true,rangeView.selection());
});
$('compare-current').onclick=()=>switchEV(false);
$('compare-root').onclick=()=>switchEV(true);
$('compare-combo').onchange=drawMix;
$('collapse-compare').onclick=()=>{
  expandCompare($('compare-body').hidden);
  if(!$('compare-body').hidden)drawMix();
};
$('clear-compare').onclick=()=>{comparisons.length=0;compare();};
$('compare-values').onclick=e=>guard(()=>{
  const b=e.target.closest('button');
  if(!b)return;
  const d=b.dataset;
  if(d.plan!=null){
    settings(comparisons[+d.plan].request);
    view(false);expandCompare(false);
    return;
  }
  if(d.drop!=null)comparisons.splice(+d.drop,1);
  if(d.base!=null)comparisons.unshift(...comparisons.splice(+d.base,1));
  compare();
});

// Validate the history independently in the receiving tab. Earlier sizes
// apply to every board after exactly the same actions. Public cards only
// select the exported path and never determine the menu on earlier streets.
function flopStart(s){
  if(!s.book||!Array.isArray(s.prior)||s.prior.length!==s.board.length-3||!s.prior.length)
    fail('未能核验从翻牌到当前决策的完整路线。');
  if(!s.prior.every(a=>Array.isArray(a)&&integer(a.length,2,11)&&a.every(v=>integer(v,0,1e9))))
    fail('前街行动记录格式有误。');
  const invested=s.prior.reduce((sum,line)=>sum+line.at(-1),0);
  const pot=s.pot-2*invested,stack=s.stack+invested,board=s.board.slice(0,3);
  if(!integer(pot,1,1e9)||!integer(stack,1,1e9)||!same(board,s.book.request?.board)||
      afterRounds(s.prior,stack,s.min_bet,3)!==s.stack)fail('无法从牌谱还原翻牌底池与有效筹码。');
  return {board,pot,stack,min_bet:s.min_bet};
}
function replayPlan(s){
  const root=flopStart(s);
  const rows=[],menus=[];
  let pot=root.pot;
  // Prefer a single exact percentage if it rounds to the live wager.
  // Otherwise keep the ordinary menu and add the unrounded total as well.
  for(let i=0;i<=s.prior.length;i++){
    const round=s.prior[i];
    const prefix=s.prior.slice(0,i);
    let actions;
    if(round){
      actions=[];
      round.slice(0,-1).forEach((to,j)=>{
        if(to)actions.push({path:round.slice(0,j),to:[to]});
      });
    }else actions=replayMenu(s).rows;
    for(const row of actions)rows.push(prefix.length?{...row,prior:prefix}:row);
    const first=actions[0]?.to[0],ratio=Math.round(100*first/pot);
    if(integer(ratio,1,10000)&&ratio!==50&&Math.round(pot*ratio/100)===first){
      menus.push({street:streets[i],bets:[ratio],raises:[],max_raises:0,allow_all_in:false});
    }
    if(round)pot+=round.at(-1)*2;
  }
  validateExact(rows,root.stack,root.min_bet,3);
  return {root,rows,menus};
}
function replayRoot(s,q){
  const root=s.prior?.length&&q.board.length===3?flopStart(s):s;
  if(!same(root.board,q.board)||!sameRake(s,q)||['pot','stack','min_bet'].some(k=>root[k]!==q[k]))
    fail('局面参数已更改，无法对照。');
  return root;
}
function checkReplayTarget(s,q){
  if(!s?.original)fail('没有可以核验的原行动。');
  const root=replayRoot(s,q);
  if(q.root_only&&(!same(s.board,q.board)||s.path.length))fail('请关闭「只返回起始节点」，以便保留你的决策。');
  if(q.export_runout&&!same(s.board,q.board.concat(q.export_runout).slice(0,s.board.length)))
    fail('请恢复牌谱中的公共牌路线，再重练原决策。');
  if(!q[s.side].some(x=>sortHand(typeof x==='string'?x:x.combo)===sortHand(s.hero)))
    fail('你的手牌不在求解范围内，请核对组合权重。');
  return root;
}
function replayStreetRoot(src,q,tree){
  const root=replayRoot(src,q);
  let n=tree[0],pot=root.pot;
  if(!same(src.board,root.board)){
    for(const [street,line] of src.prior.entries()){
      const board=src.board.slice(0,3+street);
      const bet=[0,0];
      for(const [j,to] of line.entries()){
        const seat=j%2,price=bet[1-seat];
        const label=to===0?'Check':to===price?'Call '+(price-bet[seat]):price?'Raise to '+to:'Bet '+to;
        const a=n?.actions.find(row=>row.label===label&&row.to===to);
        if(!a||n.actor!==(seat?'ip':'oop')||!same(n.board,board)||n.pot!==pot)
          fail('结果不含牌谱的前街行动，请核对指定金额和下注菜单。');
        pot+=to-bet[seat];bet[seat]=to;
        if(j===line.length-1){
          const card=src.board[board.length];
          const edge=a.runouts.find(x=>x.card===card);
          if(!edge)fail('当前显示的发牌路线与牌谱不同。请换回 '+src.board.slice(3).join(' ')+' 后对照。');
          n=tree[edge.child];
        }else{
          if(a.child==null)fail('前街缺少后续行动，请保留完整路线。');
          n=tree[a.child];
        }
      }
    }
  }
  if(!n||!same(n.board,src.board)||n.pot!==src.pot||n.actor!=='oop')fail('本街起点和原牌谱不符，无法对照。');
  return n;
}
function replaySpot(src,q,tree){
  let n;
  try{n=replayStreetRoot(src,q,tree);}catch(e){return {error:e.message};}
  const orig=src.original;
  if(!orig)return {error:'这一步没有可核对的行动。请回到轮到你行动的那一步。'};
  let price=0,invested=0;
  for(const [i,to] of src.path.entries()){
    const a=n?.actions.find(a=>a.to===to&&(!to?a.label==='Check':to===src.stack?
      a.label==='All-in '+to:a.label===(price?'Raise to ':'Bet ')+to));
    if(n?.actor!==(i%2?'ip':'oop')||!same(n.board,src.board)||a?.child==null)
      return {error:'求解结果中没有这条行动路线。请保留指定金额并关闭“只返回起始节点”。'};
    n=tree[a.child];invested=price+to;price=to;
  }
  if(!n||n.actor!==src.side||!same(n.board,src.board)||n.pot!==src.pot+invested)
    return {error:'牌面、行动位置或节点底池不符，无法对照。'};
  const row=n.combos.find(c=>sortHand(c.combo)===sortHand(src.hero));
  if(!row)return {error:'本次范围不含你的手牌，无法比较个人行动。可返回编辑配置调整范围。'};
  if(!(row.reach>0)||row.action_ev?.length!==n.actions.length||!row.action_ev.every(Number.isFinite))
    return {error:'这手牌无法到达当前节点，或缺少可用的 EV，无法比较。',n,row};
  const i=n.actions.findIndex(a=>{
    if(orig.kind==='check')return a.label==='Check'&&a.to===0;
    if(orig.kind==='fold')return a.label==='Fold'&&a.to===0;
    if(orig.kind==='call')return a.to===price&&a.to===orig.to&&a.label==='Call '+(price-(src.path.at(-2)||0));
    return a.to===orig.to&&(a.label===(orig.kind==='raise'?'Raise to ':'Bet ')+a.to||a.label==='All-in '+a.to);
  });
  if(i<0)return {error:'下注树没有原行动的精确金额，无法对照。',n,row};
  const best=Math.max(...row.action_ev),loss=best-row.action_ev[i];
  return {n,row,i,best,loss};
}
function replayInitial(src,n,row,i){
  const cover=replayCover(src);
  const initial={group:src.heroClass,exact:row.combo,record:{node:n.id,combo:row.combo,index:i,
    note:cover?cover.note+(cover.facing?'你当时选择了':'相当于'):null}};
  if(src.book){
    const {request,oop_seat,ip_seat}=src.book;
    if(integer(request?.players,2,9)&&integer(request.sb,1,1e9)&&integer(request.bb,1,1e9)&&
       integer(oop_seat,0,request.players-1)&&integer(ip_seat,0,request.players-1)){
      const names=window.riverPractice.seats(request.players);
      initial.table={positions:{oop:names[oop_seat],ip:names[ip_seat]},
        stakes:request.players+' 人桌 · '+request.sb+' / '+request.bb,title:'牌谱复盘 · '+names[src.side==='oop'?oop_seat:ip_seat]};
    }
  }
  return initial;
}
// Send only the hero's actually visited decisions on the solved path. A
// later board card must never be used to condition an earlier node's EV.
function returnReplay(reportKey,doc,links,n,combo,original){
  const api=window.riverPractice;
  const route=api.trace(doc,n,links).route.filter(({p})=>p.actor===n.actor);
  const spots=[...route,{p:n,index:original}].map(({p,index})=>{
    const c=p.combos.find(v=>sortHand(v.combo)===sortHand(combo));
    if(!c||!canTest(c))return null;
    const context=api.trace(doc,p,links);
    const {paid}=evBasis(p,context,doc.request);
    if(paid===null)return null;
    const quality=api.assessment({doc,n:p,c,context});
    const reason=api.qualityReason(quality)||(quality.chop?'与对手摊牌总会平分底池。':
      quality.rare?'这条路线在求解策略中出现得很少。':quality.uncertain?'求解精度不足，暂不判分。':'');
    const grades=p.actions.map((_,j)=>api.grade({n:p,c,quality},j));
    return {board:p.board,pot:p.pot,index,paid,uncertain:quality.uncertain,reason,missed:grades[index].missed,
      actions:p.actions.map((a,j)=>({label:a.label,to:a.to,ev:c.action_ev[j],frequency:c.strategy[j],
        verdict:grades[j].title}))};
  });
  const reply=new BroadcastChannel('pokerlab-solved-'+reportKey);
  const {rake_bps=0,rake_cap=0}=doc.request;
  try{reply.postMessage({combo,side:n.actor,iterations:doc.result.iterations,spots,rake_bps,rake_cap});}
  finally{reply.close();}
}
function practiceFirst(doc,id,checkpoint,reportKey){
  const {links,available}=validateResult(doc);
  const {n,row,i,error}=replaySpot(fromReplay,doc.request,doc.result.nodes);
  if(error||!canTest(row)){
    // Keep the solution and its archive accessible even if a single holding
    // is unreachable. Never substitute an unrelated exercise.
    showResult(doc,id,checkpoint);
    fail(error||'你的手牌组合已锁定，或几乎不可能走到这一步。求解结果已保留，本题无法重练。');
  }
  // Do not paint strategy or EV behind a translucent dialog. Publish the
  // result only when the user leaves the drill or explicitly asks to study.
  const reveal=()=>showResult(doc,id,checkpoint);
  const owner=window.riverAccount?.username;
  const answered=reportKey?()=>{
    if(window.riverAccount?.canStudy===false||owner!==window.riverAccount?.username)return;
    // An unavailable opener must not interfere with the drill's own feedback.
    try{returnReplay(reportKey,doc,links,n,row.combo,i);}
    catch{issue(Error('未能将结果同步到整手复盘，仍可在此查看。'));}
  }:null;
  function inspect({n,c},refine){
    afterReplayDrill=()=>{
      reveal();
      reviewDecision(n,c);
      if(refine)previewCheckpoint(null);
    };
    $('drill').close();
  }
  window.riverPractice.inLab({doc,links,nodes:available,current:n,classes:classMap,
    initial:replayInitial(fromReplay,n,row,i),answered,
    review:spot=>inspect(spot,false),refine:canRefine(checkpoint)?spot=>inspect(spot,true):null});
  $('drill').showModal();
  afterReplayDrill=reveal;
}
function showReplayResult(src,q,tree,jump=true){
  const {n,row,i,best,loss,error}=replaySpot(src,q,tree);
  const basis=error?null:evBasis(n);
  const cover=replayCover(src);
  const recorded=j=>(cover&&!cover.facing&&j===i?'有效':'')+label(n.actions[j]);
  const quality=!error&&basis?.available&&canTest(row)?window.riverPractice.assessment({
    n,c:row,doc:solved,context:window.riverPractice.trace(solved,n,parents)
  }):null;
  const note=quality?.uncertain?' '+(window.riverPractice.qualityReason(quality)||
    (quality.chop?'与对手摊牌总会平分底池。':'当前估值不足以判断对错。'))+'仅供比较，不计分。':'';
  $('review-ev-base').textContent=basis?.available?basis.note:'';
  const value=j=>num(basis.value(row.action_ev[j],n.actions[j]));
  $('review-answer').textContent=error||(!basis.available?basis.note:
    (cover?.note||'')+'原行动 · '+recorded(i)+'，EV '+value(i)+
    ' 筹码。本节点最高行动 EV '+value(row.action_ev.indexOf(best))+'，相差 '+gap(loss)+' 筹码。仅适用于本次范围和下注树。'+note);
  html('review-values',!basis?.available?'':n.actions.map((a,j)=>'<span class="'+(!quality?.uncertain&&row.action_ev[j]===best?'best':'')+'">'+
    (i===j?'本人 · ':'')+esc(recorded(j))+'　EV '+value(j)+(row.action_ev[j]===best?' · 最高':'')+'</span>').join(''));
  $('review-jump').hidden=!row;
  const drill=$('review-practice');
  drill.hidden=!!error||!row||!canTest(row);
  drill.onclick=drill.hidden?null:()=>begin(n,replayInitial(src,n,row,i));
  $('review-jump').onclick=row?()=>reviewDecision(n,row):null;
  // readLine will restore the requested sequence itself. Jumping first
  // would append that sequence twice on returning to the recorded board.
  if(row&&jump)reviewDecision(n,row,false);
}

// A cover can only be the final wager in a heads-up prefix or the
// recorded action itself. Recheck the nominal street total, stack and
// displayed pot here. Only the effective amounts enter exact_actions.
function replayCover(s){
  const c=s.cover;
  if(c==null)return null;
  const facing=s.path.at(-1)===s.stack;
  const before=facing?s.path.slice(0,-1):s.path;
  const {price,last}=prefixPrice(before,s.stack,s.min_bet);
  const paid=before.at(-2)||0,extra=c.to-s.stack;
  const pot=s.pot+(s.path.at(-1)||0)+(s.path.at(-2)||0);
  if(!integer(c.stack,1,1e9-paid)||!integer(c.to,s.stack+1,c.stack+paid)||
      c.amount!==c.to-paid||c.all_in!==(c.amount===c.stack)||!c.all_in&&c.to<price+last||
      !facing&&(s.original?.to!==s.stack||s.original.kind!==(price?'raise':'bet'))||
      c.pot!==pot+(facing?extra:0))fail('原下注、可跟筹码或决策前底池与牌谱不符。');
  const note=(facing?'对手':'你')+'原'+(price?'加注到 ':'下注 ')+c.to+'，有效 '+s.stack+
    '。若跟满，退回 '+extra+' 筹码。'+(facing?'决策前底池按 '+pot+' 计。':'');
  return {facing,note};
}
function replayMenu(s){
  const orig=s.original,rows=[],path=[];
  if(!validBoard(s.board)||!validRake(s)||!['oop','ip'].includes(s.side)||!Array.isArray(s.path)||s.path.length>10||
    ![s.pot,s.stack,s.min_bet].every(n=>integer(n,1,1e9))||comboParts(sortHand(s.hero)).some(k=>s.board.includes(k))||
    (orig&&s.side!==(s.path.length%2?'ip':'oop')))fail('这一步的牌面、位置或金额不符合求解条件。');
  let price=0,last=s.min_bet;
  for(const [i,to] of s.path.entries()){
    if(!i&&to===0){path.push(0);continue;}
    if(!integer(to,Math.min(s.stack,price+last),s.stack)||price===s.stack)fail('本街下注路线有误。');
    rows.push({path:path.slice(),to:[to]});
    last=to-price;price=to;path.push(to);
  }
  if(orig){
    if(!(price?['fold','call','raise']:['check','bet']).includes(orig.kind)||
        orig.kind==='call'&&orig.to!==price)fail('原行动与此街下注不一致。');
    if(['bet','raise'].includes(orig.kind))rows.push({path,to:[orig.to]});
  }
  // Include a legal alternative at the reviewed decision (only), so a
  // fold/call comparison can also evaluate raising when it was available.
  const canRaise=['fold','call'].includes(orig?.kind)&&price<s.stack&&rows.length<9;
  if(canRaise){
    const half=Math.round((s.pot+2*price)/2);
    rows.push({path,to:[Math.min(s.stack,price+Math.max(last,half))]});
  }
  validateExact(rows,s.stack,s.min_bet);
  return {rows,canRaise,cover:replayCover(s)};
}
function replayBookRequest(s){
  const {request:q,actors,oop_seat,ip_seat}=s.book;
  if(!integer(q.players,2,9)||q.bb!==s.min_bet||!integer(q.sb,1,q.bb)||!integer(q.ante,0,1e9)||
    !same(q.board,s.board)||s.board.length!==3||!Array.isArray(q.history)||!integer(q.history.length,1,128)||
    !Array.isArray(actors)||actors.length!==q.history.length||oop_seat===ip_seat||
    ![...actors,oop_seat,ip_seat].every(i=>integer(i,0,q.players-1)))fail('翻前路线的座位、牌面或盲注有误。');
  const stacks=q.stacks??Array(q.players).fill(q.buy_in);
  if(!Array.isArray(stacks)||stacks.length!==q.players||!stacks.every(n=>integer(n,q.bb+q.ante+1,1e9)))
    fail('无法核验每位玩家的起始筹码。');
  const history=q.history.map(move=>{
    if(move.action==='raise_to'&&integer(move.to,1,1e9))return {action:'raise_to',to:move.to};
    if(['fold','check','call'].includes(move.action))return {action:move.action};
    fail('无法核验翻前行动。');
  });
  // Explicit allowlist. Neither hero nor the replay frame is a study input.
  return {players:q.players,sb:q.sb,bb:q.bb,ante:q.ante,...(q.stacks?{stacks}:{buy_in:q.buy_in}),board:q.board,history};
}
function replayBookNotes(full){
  const shifts=full.projections.map(p=>'第 '+p.step+' 步加至 '+p.to+'，按库内 '+p.projected_to+' 估计');
  const grids=(full.depth_projections||[{projection:full.projection}]).filter(x=>!x.projection.exact);
  if(grids.length){
    const levels=[...new Set(grids.map(x=>x.projection.depth_bb))];
    shifts.push('翻前筹码、盲注或前注按邻近档位估计，涉及 '+levels.join(' / ')+' BB');
  }
  return shifts.join('。')+(shifts.length?'。底池和翻后金额仍按牌谱计算。':'');
}
function reviewError(message=''){
  $('review-error').hidden=!message;
  $('review-error').textContent=message;
}
function reviewBookLabel(s){
  return s.prior?.length?'从翻牌起算 · 载入翻前范围':'按翻前路线载入双方范围';
}
function reviewManualNote(s){
  const issue={missing:'缺少完整结构化翻前记录。',short:'有玩家起始筹码不超过前注与大盲之和。',
    history:'前序记录与牌局状态不符，无法自动还原。'}[s.bookIssue];
  $('review-source').textContent=(issue||'')+'从'+streetLabels[streets[s.board.length-3]]+'起算 · 请填写对手范围，也可扩大你的起始范围。';
  $('review-help').textContent=(s.prior?.length?'想按前几轮的行动更新双方范围，可改从翻牌起算。':s.book?'可按翻前策略库估计双方范围。':'')+
    '按有效筹码计算筹码 EV，'+rakeLabel(s)+'。'+s.help;
  $('review-manual').hidden=true;
  $('review-book').hidden=!s.book;
  $('review-book').textContent=reviewBookLabel(s);
  $('review-flop').hidden=!s.prior?.length;
  $('review-projection').hidden=true;
}
function prepareReviewSwitch(s){
  issue(null);reviewError();
  if(draftLocks.length)fail('切换范围前请解除节点锁定。');
  capture();
  if(!sameRake(s,readRake())||!same(readBoard(),s.board)||['pot','stack','min_bet'].some(k=>$(k).valueAsNumber!==s[k]))
    fail('请先恢复牌谱的公共牌、底池、有效筹码、最小下注和抽水。');
  return s.prior?.length?replayPlan(s):null;
}
// A draft may still have an empty opponent range or partially entered menu.
// Preserve raw controls rather than forcing a valid request at switch time.
function switchReviewRoot(s,plan){
  const draft={ranges,originCombos,player,selected,large:$('large_tree').checked};
  if(plan){
    const controls=['board',...fields,'bets','raises','all_in','by-street','root_only','backend','algorithm','collect_curve','save-checkpoint'].map($);
    for(const street of streets)for(const field of ['on','bets','raises','max_raises','all_in'])controls.push(menuField(street,field));
    draft.street={lineBoard,selectedLine,menuOrder,exactRows,
      amounts:exactRows.map((_,i)=>$('exact-to-'+i).value),
      controls:controls.map(el=>[el.id,el.type==='checkbox'?'checked':'value',el.type==='checkbox'?el.checked:el.value])};
    const {root,rows,menus}=plan;
    $('board').value=root.board.join(' ');
    for(const k of ['pot','stack','min_bet'])$(k).value=root[k];
    $('threads').value=8;
    $('iterations').value=100;
    $('max_raises').value=0;
    $('bets').value=50;
    $('raises').value='';
    $('all_in').checked=$('root_only').checked=false;
    $('by-street').checked=true;
    setMenus(menus);setExact(rows);
    lineBoard=root.board;
    selectedLine=s.board.slice(3);
  }
  s.manual=draft;
  $('review-manual').textContent=plan?'返回'+streetLabels[streets[s.board.length-3]]+'草稿':'恢复手动范围';
  $('review-manual').hidden=false;
  $('review-flop').hidden=$('review-book').hidden=true;
  dirty=false;
}
$('review-flop').onclick=()=>{
  const s=fromReplay;
  if(!s?.prior?.length||s.manual||busy||readingCheckpoint||s.loading)return;
  try{
    const plan=prepareReviewSwitch(s);
    switchReviewRoot(s,plan);
    ranges={oop:new Map(ranges.oop),ip:new Map(ranges.ip)};
    originCombos={oop:new Map(originCombos.oop),ip:new Map(originCombos.ip)};
    $('review-source').textContent='从翻牌起算 · 已复制手动范围。请按翻牌时的信息调整双方组合。';
    $('review-help').textContent='保留原下注，求解所有后续发牌。只展示牌谱中的路线，按各自行动更新权重。'+s.help;
    boardRefresh();
  }catch(err){
    if(err instanceof RangeInputError)issue(err);
    else reviewError(err.message);
  }
};
$('review-book').onclick=()=>loadReviewBook();
async function loadReviewBook(){
  const s=fromReplay;
  if(!s?.book||s.manual||busy||readingCheckpoint||s.loading)return;
  const button=$('review-book');
  try{
    const plan=prepareReviewSwitch(s);
    const root=plan?.root||s;
    const request=replayBookRequest({...s,...root});
    s.loading=true;button.disabled=true;button.textContent='正在核对翻前路线…';
    $('builder').inert=true;
    const response=await fetch('/api/study/book_ranges',{...send('POST',request),signal:AbortSignal.timeout?.(15000)});
    const full=await response.json();
    await profileReady;
    if(s!==fromReplay||busy||readingCheckpoint)return;
    if(!response.ok)fail(full?.error||'策略库未能给出此路线的范围。');
    if(!same(full.actors,s.book.actors)||full.oop_seat!==s.book.oop_seat||full.ip_seat!==s.book.ip_seat||
       !same(full.board,root.board)||['pot','stack','min_bet'].some(k=>full[k]!==root[k]))
      fail('根据翻前行动还原的玩家、位置、筹码或翻牌与牌谱不符，范围未更改。');
    const maps={},originals={};
    for(const side of ['oop','ip']){
      if(!Array.isArray(full[side])||!integer(full[side].length,1,1176))fail('翻前范围缺少组合。');
      maps[side]=parseRange(full[side]);
      originals[side]=new Map();
      for(const h of full[side]){
        const key=sortHand(h.combo);
        if(originals[side].has(key)||!(h.weight>0&&h.weight<=1)||comboParts(key).some(c=>root.board.includes(c)))
          fail('翻前组合重复、被阻断或权重无效。');
        originals[side].set(key,{name:h.combo,weighted:true});
      }
    }
    const notes=replayBookNotes(full);
    switchReviewRoot(s,plan);
    ranges=maps;originCombos=originals;player=s.side;selected=s.heroClass;
    const supported=ranges[player].has(sortHand(s.hero));
    $('review-source').textContent='翻牌起始范围 · 先手 '+full.oop.length+' 组合 · 后手 '+full.ip.length+' 组合。'+
      (supported?'':'你的手牌在策略库中的权重为零。要进行比较，请手动设置该组合的权重。');
    $('review-help').textContent=notes+(plan?'按牌谱行动更新范围，求解所有发牌，定位到原决策。':'')+(supported?s.help:'')+
      (highMemory?'请核对是否需要大树求解并检查资源。':workstation?'已勾选大树求解，开始前请检查资源。':'完整范围可能需本机工作站。');
    $('review-projection').hidden=false;
    $('review-method').textContent='翻前按自己的每次行动概率相乘，排除公共牌阻断。仅估计两位留在底池中的玩家，不推断实际底牌。'+
      (request.stacks?'各座位按实际起始筹码重放。':'')+'按有效筹码计算，'+rakeLabel(s)+'。可自行调整范围。';
    if(workstation&&!highMemory)$('large_tree').checked=true;
    boardRefresh();
    return {full,notes,supported};
  }catch(err){
    if(s===fromReplay){
      if(err instanceof RangeInputError)issue(err);
      else reviewError(err.message+' 可保留手动范围。');
    }
  }finally{
    if(s.loading&&!busy)$('builder').inert=false;
    s.loading=false;button.disabled=false;button.textContent=reviewBookLabel(s);
  }
}
$('review-manual').onclick=()=>{
  const s=fromReplay;
  if(!s?.manual||busy||readingCheckpoint||s.loading)return;
  if(draftLocks.length)return reviewError('切换范围前请解除节点锁定。');
  ({ranges,originCombos,player,selected}=s.manual);
  $('large_tree').checked=s.manual.large;
  const d=s.manual.street;
  if(d){
    for(const [id,key,value] of d.controls)$(id)[key]=value;
    $('backend').onchange();
    ({lineBoard,selectedLine,menuOrder}=d);
    setExact(d.exactRows);
    d.amounts.forEach((v,i)=>$('exact-to-'+i).value=v);
  }
  dirty=false;s.manual=null;
  reviewError();reviewManualNote(s);boardRefresh();
};
// The replay shortcut uses the same editable inputs, range weights and solver
// as the study page. Only quote a plan here. The player starts the job.
async function preparePractice(s,reportKey=null){
  const start=$('quick-start'),edit=$('quick-edit'),status=$('quick-state');
  $('quick-prepare').hidden=false;
  $('builder').hidden=true;
  start.disabled=edit.disabled=true;
  const {request,oop_seat,ip_seat}=s.book;
  const positions=window.riverPractice.seats(request.players);
  const name=positions[s.side==='oop'?oop_seat:ip_seat];
  const street=streetLabels[streets[s.board.length-3]];
  $('quick-place').textContent=request.players+' 人桌 · '+request.sb+' / '+request.bb+' · '+name;
  $('quick-title').textContent='重练'+street+'决策';
  html('quick-hand',comboParts(s.hero).map(card).join(''));
  html('quick-board',s.board.map(card).join(''));
  const [price=0,paid=0]=s.path.slice(-2).reverse();
  $('quick-pot').textContent='底池 '+(s.pot+price+paid)+' · 有效筹码 '+(s.stack-paid)+
    (price?' · 跟注需 '+(price-paid):' · 轮到你');
  $('quick-line').textContent=$('review-line').textContent;
  status.textContent='正在按翻前路线估计双方范围…';
  const leave=()=>{$('quick-prepare').hidden=true;view(false);};
  edit.onclick=leave;
  try{
    const loaded=await loadReviewBook();
    if(!loaded)fail($('review-error').textContent||'无法还原翻前范围，可改用手动范围。');
    const {full,notes,supported}=loaded;
    $('quick-note').textContent=notes+'双人筹码 EV · '+rakeLabel(s)+'。作答后显示原行动、策略频率和 EV 差。'+
      (reportKey?'请保留原回放页。作答后可回到该页，查看每一步的求解结果。':'');
    if(!supported)fail('你的手牌在翻前策略库中权重为零。可调整范围后再求解。');
    $('iterations').value=100;
    $('threads').value=8;
    $('large_tree').checked=workstation;
    const q=build();
    checkReplayTarget(s,q);
    status.textContent='正在检查求解规模…';
    const report=await api('/estimate',send('POST',q));
    const count=full.oop.length.toLocaleString('zh-CN')+' × '+full.ip.length.toLocaleString('zh-CN');
    if(!report.fits){
      sizeResult(report,q);
      fail('翻牌范围 '+count+' 组合，超出当前预算。'+$('size-hint').textContent);
    }
    const bytes=report.tree_bytes;
    const amount=bytes>=1e9?(bytes/1e9).toFixed(2)+' GB':Math.ceil(bytes/1e6)+' MB';
    status.textContent='翻牌范围 '+count+' 组合 · 计算至河牌';
    $('quick-cost').textContent='100 轮 · 求解树约 '+amount+'，另需运算与存档空间。'+
      (bytes>3300000000?'建议预留 48 GiB 内存。':bytes>96000000?'请确认工作站有足够可用内存。':'');
    start.disabled=false;
    start.onclick=async()=>{
      if(busy||start.disabled)return;
      start.disabled=edit.disabled=true;
      try{await submit(false,true,reportKey);}
      finally{
        $('quick-prepare').hidden=true;
        if($('browser').hidden&&!$('drill').open)$('builder').hidden=false;
      }
    };
  }catch(e){status.textContent=e.message;}
  finally{edit.disabled=false;}
}
function receiveReplay(key,practice=false){
  history.replaceState(null,'','/lab');
  const channel=new BroadcastChannel('pokerlab-review-'+key);
  $('builder').inert=true;
  const done=()=>{channel.close();$('builder').inert=false;};
  const timer=setTimeout(()=>{done();issue(Error('未收到牌谱，请回到回放页重试。'));},15000);
  channel.onmessage=({data:s})=>{
    clearTimeout(timer);done();
    guard(()=>{
      const {rows,canRaise,cover}=replayMenu(s);
      if(s.prior!=null)flopStart(s);
      const other=s.side==='oop'?'ip':'oop';
      const heroKey=sortHand(s.hero);
      const heroClass=[...classMap].find(([,hands])=>hands.includes(heroKey))[0];
      // If one percentage exactly reproduces the opening bet, avoid
      // widening a full flop tree. Exact entries always stay in the request.
      const bet=rows[0]?.to[0],ratio=Math.round(100*bet/s.pot);
      const opening=integer(ratio,1,10000)&&Math.round(ratio*s.pot/100)===bet?ratio:50;
      const flop=s.board.length===3;
      $('algorithm').value='dcfr';
      $('backend').value='auto';setRake(s);
      $('board').value=s.board.join(' ');
      const opts={pot:s.pot,stack:s.stack,min_bet:s.min_bet,threads:flop?4:1,max_raises:0,iterations:[20,250,600][s.board.length-3]};
      for(const k of fields)$(k).value=opts[k]??'';
      $('bets').value=50;$('raises').value='';
      $('all_in').checked=false;
      setMenus(opening===50?[]:[{street:streets[s.board.length-3],bets:[opening],raises:[],max_raises:0,allow_all_in:false}]);
      setExact(rows);
      $('root_only').checked=false;
      $('by-street').checked=flop;
      lineBoard=s.board;selectedLine=[];
      ranges={oop:new Map(),ip:new Map()};
      ranges[s.side].set(heroKey,1);
      player=other;dirty=false;originCombos={oop:new Map(),ip:new Map()};
      draftLocks=[];lockedShape=null;listLocks();boardRefresh();
      const help=canRaise?'本次额外比较一次跟注后半池加注，按最小加注和筹码上限调整。':
        s.original?'保留本街指定金额可对照原行动。':'这一步没有可核对的行动。';
      fromReplay={...s,heroClass,help,manual:null,loading:false};
      $('lab-presets').open=false;
      $('review-info').textContent='牌谱复盘 · '+s.side.toUpperCase()+' · '+s.hero;
      const path=cover?.facing?[lineText(s.path.slice(0,-1)),cover.note].filter(Boolean).join(' → '):lineText(s.path);
      $('review-line').textContent=(s.prior?.length?priorLabel(s.prior,3)+' / ':'')+
        streetLabels[streets[s.board.length-3]]+' · '+(path||'本街开始');
      $('review-blind').hidden=!s.original;
      reviewManualNote(fromReplay);
      $('review-origin').hidden=false;
      if(practice&&s.book&&s.original){
        replayBookRequest(s.prior?.length?{...s,...flopStart(s)}:s);
        preparePractice(fromReplay,s.report===true?key:null).catch(err=>{$('quick-prepare').hidden=true;view(false);issue(err);});
      }
    });
  };
  channel.postMessage('ready');
}
function openDrillLink(){
  if(location.hash!=='#drill'&&location.hash!=='#example')return;
  const example=location.hash==='#example';
  history.replaceState(null,'','/lab');
  $('import-drill').click();
  if(example)$('sample-drill').click();
}
settings(examples.study);
for(const name of ['ranges','turns'])$(name+'-example').onclick=e=>{
  if(!window.riverAccount)return;
  e.preventDefault();
  if(!window.riverAccount.openLab(name))issue(Error(window.riverAccount.canStudy?
    '请允许本页打开示例牌局。':'当前账号没有研究权限。'));
};
if(location.hash==='#turns'){
  $('builder').inert=true;
  history.replaceState(null,'','/lab');
  streetReport.example().catch(issue).finally(()=>{$('builder').inert=false;});
}
if(location.hash==='#ranges'){
  // Open a separate study. Nothing is submitted to the strategy solver.
  const loadRangesExample=async()=>{
    $('builder').inert=true;
    try{
      await profileReady;
      if(window.riverAccount&&!await window.riverAccount.ready)fail('请先登录，再打开范围示例。');
      history.replaceState(null,'','/lab');
      const response=await fetch('/examples/BTN-BB-Js8h4c.json',{signal:AbortSignal.timeout(15000)});
      if(!response.ok)fail('未能打开范围示例，请检查连接。');
      showResult(await response.json());
      $('view-equity').click();
      $('context').scrollIntoView({block:'start'});
    }catch(e){issue(e);}
    finally{$('builder').inert=false;}
  };
  loadRangesExample();
}
window.addEventListener('hashchange',openDrillLink);
openDrillLink();
const replayKey=/^#(review|retrain)-([a-f0-9]{32})$/.exec(location.hash);
if(replayKey){
  const receive=()=>receiveReplay(replayKey[2],replayKey[1]==='retrain');
  if(!window.riverAccount)receive();
  else window.riverAccount.ready.then(ok=>{
    if(ok&&window.riverAccount.canStudy)receive();
    else{
      history.replaceState(null,'','/lab');
      issue(Error('复盘需要有效的研究权限。请登录后从原牌谱重新打开。'));
    }
  });
}
const practiceKey=/^#practice-([a-f0-9]{32})$/.exec(location.hash);
async function practiceArchive(ref,doc){
  // Only an opaque job id can cross tabs. This tab checks the authenticated
  // job summary without downloading either the root result or the archive.
  if(typeof ref?.id!=='string'||!/^[a-f0-9]{32}$/.test(ref.id)||!Number.isSafeInteger(ref.size)||ref.size<16)return null;
  const path='/'+ref.id;
  try{
    const state=await api(path+'?summary=true',{signal:AbortSignal.timeout?.(8000)});
    if(state.status!=='done'||!state.checkpoint_ready||state.checkpoint_bytes!==ref.size||
       state.checkpoint_iteration!==doc.result.iterations)return null;
    return {path,size:ref.size,iteration:state.checkpoint_iteration,request:doc.request,goalMet:doc.result.stop_reason==='target'};
  }catch{return null;}
}
if(practiceKey){
  $('builder').inert=true;
  profileReady.then(()=>window.riverPractice.receive(practiceKey[1],async({doc,id,combo,preflop,checkpoint,practiceEntry,flopReport,rootEV:atRoot,compareDraw,studyDeck,studyUser})=>{
    if(preflop)return receiveRanges(preflop);
    let archive=null;
    if(practiceEntry){
      // A removed or inaccessible entry does not prevent studying the
      // projection already transferred by the player.
      const origin=await window.riverPractice.archive.bindEntry(practiceEntry,doc,workstation).catch(()=>null);
      if(origin)archive={archive:origin,request:doc.request,iteration:doc.result.iterations,
        size:origin.streetPack?origin.packRow.street_bytes:origin.entry.bytes,goalMet:doc.result.stop_reason==='target'};
    }else archive=await practiceArchive(checkpoint,doc);
    if(archive&&studyUser===window.riverAccount.username&&typeof studyDeck==='string'&&
       /^[34]\/(?:deep|basic|advanced)\/[\w~.,!-]{1,550}$/.test(studyDeck)&&
       +studyDeck[0]===doc.request.board.length&&(!practiceEntry||studyDeck.endsWith('/'+practiceEntry.line)))
      archive.studyDeck=studyDeck;
    rootEV=atRoot===true;
    showResult(doc,null,archive);
    if(!archive){
      const why=checkpoint?'原检查点已失效或暂时无法读取':'本题未保留检查点';
      $('result-label').textContent+=practiceEntry?.source==='pack'?' · 内置翻牌策略 · 未加载后续牌街。':practiceEntry?' · 题库存档不可用，仍可查看已读取的局面。':' · '+why+'，可编辑配置后重新求解。';
    }
    const n=nodes.get(id),c=n?.combos.find(row=>row.combo===combo);
    if(flopReport===true){
      if(!practiceEntry||!n||(combo!=null&&(!c||!canTest(c)))||n.board.length!==3||
          (id!==0&&!parents.has(id)))fail('翻牌报告的局面不可用。');
      return reviewDecision(n,c??null);
    }
    if(!c||!canTest(c))fail('此练习局面不可用。');
    reviewDecision(n,c);
    if(compareDraw===true&&archive)streetReport.compare(n);
  },issue));
}
