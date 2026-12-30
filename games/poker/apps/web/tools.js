'use strict';
(() => {
const by=id=>document.getElementById(id),form=by('studyForm'),report=by('report');
const tabs=[...document.querySelectorAll('.tool-nav [data-key]')];
const {openDeck,parseValue,slots}=window.riverCallTool;
const fmt=x=>Number(x).toLocaleString('zh-CN',{maximumFractionDigits:2});
const pct=n=>n==null?'—':fmt(n*100)+'%';
const signed=n=>(n>0?'+':'')+fmt(n);
const seats=n=>n===2?['SB','BB']:['UTG','UTG+1','MP','LJ','HJ','CO','BTN','SB','BB'].slice(-n);
const target=(id,key)=>by(id).querySelector('[name='+key+']');
const labels={equity:'计算胜率',icm:'计算奖金期望',match:'开始对战',book:'查看策略',preflop:'训练策略',gpu:'比较下注尺寸'};
let active,controller;
function el(parent,tag,text,cls){
  const node=document.createElement(tag);
  if(text!=null)node.textContent=text;
  if(cls)node.className=cls;
  parent.append(node);
  return node;
}
const add=(tag,text,cls)=>el(report,tag,text,cls);
function table(head,rows,highlight=-1){
  const table=add('table',null,'tool-table');
  const row=table.createTHead().insertRow();
  for(const name of head)el(row,'th',name).scope='col';
  const body=table.createTBody();
  rows.forEach((values,i)=>{
    const tr=body.insertRow();
    if(highlight===i)tr.className='active';
    for(const value of values)tr.insertCell().textContent=value;
  });
  return table;
}
function summary(title,value,note){
  add('h2',title);
  const group=add('div',null,'tool-summary');
  el(group,'strong',value,'tool-stat'+(String(value).startsWith('-')?' negative':''));
  if(note)el(group,'small',note);
}
function metric(label,val,max){
  const group=add('div',null,'metric');
  el(group,'span',label);
  const fill=el(el(group,'i'),'em',null,val<0?'neg':'');
  fill.style.width=Math.min(50,50*Math.abs(val)/(max||1))+'%';
  el(group,'b',signed(val));
}
function statistic(container,label,value,shade){
  const stat=el(container,'span');
  const heading=el(stat,'span');
  if(shade)el(heading,'i').style.setProperty('--shade',shade);
  heading.append(label);
  return el(stat,'b',value);
}
function equityView(r,q){
  summary('我的底池权益',pct(r.equity),q.players+' 人桌 · '+fmt(r.samples)+' 次模拟');
  const band=add('div',null,'tool-band'),legend=add('div',null,'tool-legend');
  for(const [label,n,shade] of [['独赢',r.wins,'#0066cc'],['平分',r.ties,'#d98409'],['落败',r.samples-r.wins-r.ties,'#b7bcc7']]){
    if(n){
      const part=el(band,'span');
      part.style.flex=String(n);
      part.style.setProperty('--shade',shade);
    }
    statistic(legend,label,pct(n/r.samples),shade);
  }
  add('p','平分时只计入你分得的份额。权益估计标准误为 '+pct(r.se)+'。');
}
async function compareSeats(button,r,q,job){
  button.disabled=true;
  report.querySelector('.tool-error')?.remove();
  const rows=[];
  try{
    for(let players=2;players<=9;players++){
      button.textContent='正在比较 '+players+' 人桌…';
      const result=players===q.players?r:await request('equity',{...q,players},job);
      if(job!==controller)return;
      rows.push([players+' 人',pct(result.wins/result.samples),pct(result.ties/result.samples),
        pct((result.samples-result.wins-result.ties)/result.samples),pct(result.equity)]);
    }
    button.parentElement.before(table(['人数','独赢','平分','落败','权益'],rows,q.players-2));
    button.remove();
  }catch(e){
    if(job!==controller)return;
    button.textContent='重新比较';
    button.disabled=false;
    button.parentElement.before(add('p',e.message,'tool-error'));
  }
}
function icmView(r,q){
  const prize=q.payouts.reduce((a,b)=>a+b,0);
  summary('总奖金',fmt(prize),q.stacks.length+' 人 · '+q.payouts.filter(v=>v>0).length+' 个获奖名额');
  table(['座位','筹码','夺冠','获奖','奖金期望'],r.ev.map((value,i)=>[
    (i+1)+' 号',fmt(q.stacks[i]),pct(r.ranks[i][0]),
    pct(r.ranks[i].reduce((sum,p,k)=>sum+(q.payouts[k]>0?p:0),0)),fmt(value)
  ]));
  const line=add('div',null,'row');
  el(line,'h3','名次分布');
  const select=el(line,'select');
  select.setAttribute('aria-label','查看座位名次分布');
  q.stacks.forEach((_,i)=>select.add(new Option((i+1)+' 号',String(i))));
  let previous;
  select.onchange=()=>{
    previous?.remove();
    previous=table(['名次','概率','奖金','期望贡献'],r.ranks[select.value].map((prob,i)=>{
      const amount=q.payouts[i]||0;
      return [i+1,pct(prob),fmt(amount),fmt(prob*amount)];
    }));
    line.after(previous);
  };
  select.onchange();
}
function matchView(r,q){
  const name=key=>target('match',key).selectedOptions[0].text;
  summary(name('kind')+' 对阵 '+name('baseline')+' · '+q.players+' 人桌',signed(r.bb100)+' BB/100',fmt(r.hands)+' 手');
  add('p','每百手收益的 95% 估计区间为 '+r.ci95.map(fmt).join(' 到 ')+' BB。');
  const max=Math.max(...r.positions.map(Math.abs)),names=seats(q.players);
  const dealer=Math.max(0,q.players-3);
  r.positions.forEach((v,i)=>metric(names[(i+dealer)%q.players],v,max));
}
function strategyGrid(rows,hand,items){
  const detail=add('div'),grid=add('div');
  detail.id='bookActions';grid.id='bookGrid';
  grid.setAttribute('role','group');
  grid.setAttribute('aria-label','起手牌策略');
  const cells=new Map(rows.map(r=>[r.class,r]));
  const ranks='AKQJT98765432';
  let selected;
  for(let x=0;x<13;x++)for(let y=0;y<13;y++){
    const name=ranks[Math.min(x,y)]+ranks[Math.max(x,y)]+(x===y?'':x<y?'s':'o');
    const row=cells.get(name),actions=items(row),b=el(grid,'button',name);
    b.title=name+' · '+(actions.map(a=>a.label+' '+pct(a.p)).join(' · ')||'样本不足');
    b.setAttribute('aria-label',b.title);b.tabIndex=-1;
    b.setAttribute('aria-pressed','false');
    let from=0;
    const stops=actions.map(a=>{
      const start=from;from+=100*a.p;
      return a.color+' '+start+'% '+from+'%';
    });
    if(stops.length)b.style.background='linear-gradient(90deg,'+stops.join(',')+')';
    b.onclick=()=>{
      if(selected){selected.setAttribute('aria-pressed','false');selected.tabIndex=-1;}
      selected=b;b.tabIndex=0;b.setAttribute('aria-pressed','true');
      detail.replaceChildren();el(detail,'b',name);
      if(!actions.length)el(detail,'span','样本不足');
      for(const action of actions){
        const part=el(detail,'span',action.label+' '+pct(action.p));
        part.style.setProperty('--shade',action.color);
      }
      if(row.visits!=null)el(detail,'small','实际到达 '+fmt(row.visits)+' 次');
    };
    b.onkeydown=e=>{
      const d=({ArrowRight:1,ArrowLeft:-1,ArrowDown:13,ArrowUp:-13})[e.key];
      if(!d)return;
      e.preventDefault();
      const next=grid.children[13*x+y+d];
      if(next){next.focus();next.click();}
    };
    if(name===hand)b.click();
  }
  add('small','选择起手牌查看行动频率。右上方为同花，左下方为不同花。');
}
function bookView(r,q){
  const names={unopened:'无人入池',limped:'一人平跟',multi_limp:'多人平跟',small_open:'小额开池',open:'开池加注',overcall:'加注后有跟注',three_bet:'3-bet',four_bet:'4-bet',shove:'全压',multi_shove:'多人全压'};
  const p=r.projection;
  add('h2',seats(q.players)[r.position]+' · '+names[r.context]);
  add('p','底池 '+fmt(r.pot)+' · 需跟 '+fmt(r.legal.call_add)+' · '+(p.exact?'匹配':'最接近')+' '+fmt(p.depth_bb)+' BB');
  const namesByAction={fold:'弃牌',check:'过牌',call:'跟注',raise_to:'加至 ',all_in:'全压'};
  const colors={fold:'#e8eaef',check:'#abd6fc',call:'#abd6fc',all_in:'#ffa6aa'};
  strategyGrid(r.table,r.class,row=>row.actions.map((a,i)=>({
    label:namesByAction[a.action]+(a.action==='raise_to'?fmt(a.to):''),
    p:a.frequency,color:colors[a.action]||(i%2?'#ffcd88':'#90dcbe')
  })));
}
function preflopView(r,q){
  add('h2',seats(q.players)[q.position]+' · '+(r.shoves?'跟全压':'主动全压'));
  strategyGrid(r.table.filter(row=>row.position===q.position&&row.shoves===q.shoves),r.class,
    row=>row.shove_freq==null?[]:[
      {label:r.shoves?'跟注':'全压',p:row.shove_freq,color:'#ffbaba'},
      {label:'弃牌',p:1-row.shove_freq,color:'#e2e7ef'}
    ]);
  add('h3','各位置自我对弈 · BB/100');
  const values=r.evaluation.self_play_bb100,max=Math.max(...values.map(Math.abs));
  values.forEach((v,i)=>metric(seats(q.players)[i],v,max));
}
function curveView(r){
  add('h2','下注金额与行动频率');
  const legend=add('div',null,'tool-legend');
  const colors={call:'#0066cc',bluff:'#087349'};
  const call=statistic(legend,'跟注','',colors.call),bluff=statistic(legend,'诈唬','',colors.bluff);
  const ns='http://www.w3.org/2000/svg';
  function draw(parent,tag,attrs){
    const node=document.createElementNS(ns,tag);
    for(const [name,v] of Object.entries(attrs))node.setAttribute(name,v);
    parent.append(node);
    return node;
  }
  const svg=draw(report,'svg',{class:'curves',viewBox:'0 0 476 234',role:'img','aria-label':'横轴为下注占底池比例，纵轴为行动概率'});
  const x=size=>43+size*2.03,y=p=>205-190*p;
  for(const p of [0,.25,.5,.75,1]){
    draw(svg,'line',{x1:x(0),x2:x(200),y1:y(p),y2:y(p),stroke:'#e2e3e7'});
    draw(svg,'text',{x:36,y:y(p)+4,'text-anchor':'end'}).textContent=pct(p);
    draw(svg,'text',{x:x(p*200),y:226,'text-anchor':'middle'}).textContent=pct(p*2);
  }
  for(const [key,color] of Object.entries(colors)){
    draw(svg,'polyline',{stroke:color,'stroke-width':2.5,fill:'none',points:r.rows.map(v=>x(v.percent)+','+y(v[key])).join(' ')});
  }
  const cross=draw(svg,'line',{y1:15,y2:205,stroke:'#74767c','stroke-dasharray':'4 4'});
  const dots=Object.values(colors).map(fill=>draw(svg,'circle',{fill,r:4.5,stroke:'white'}));
  const line=add('label',null,'tool-slider');
  const caption=el(line,'span');
  const slider=el(line,'input');
  Object.assign(slider,{type:'range',min:1,max:r.rows.length,step:1,value:100});
  slider.oninput=()=>{
    const v=r.rows[slider.valueAsNumber-1];
    caption.textContent='下注 '+v.percent+'% 池';
    call.textContent=pct(v.call);bluff.textContent=pct(v.bluff);
    cross.setAttribute('x1',x(v.percent));cross.setAttribute('x2',x(v.percent));
    dots.forEach((dot,i)=>{
      dot.setAttribute('cx',x(v.percent));dot.setAttribute('cy',y(i?v.bluff:v.call));
    });
  };
  slider.oninput();
  svg.onclick=e=>{
    const p=new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    slider.value=Math.round((p.x-x(0))/2.03);slider.oninput();
  };
  const details=add('details');
  el(details,'summary',r.backend+' · '+fmt(r.elapsed)+' ms');
  if(r.reason)el(details,'p','已改用 CPU。'+r.reason);
  el(details,'p','与解析解的最大误差 '+r.maxError.toFixed(5)+'，与 CPU 的最大差异 '+r.maxDelta.toFixed(6)+'。');
}
function parseHistory(history) {
  const names={F:'fold',C:'call',X:'check',A:'all_in'};
  return history.trim().toUpperCase().split(/[\s,，]+/).filter(Boolean).map(t=>{
    if(names[t])return {action:names[t]};
    if(/^\d+$/.test(t)&&Number.isSafeInteger(+t))return {action:'raise_to',to:+t};
    throw Error('请用 F、C、X、A 或加注总额填写此前行动');
  });
}
function read(){
  const q={};
  for(const [k,v] of new FormData(form)){
    if(['stacks','payouts'].includes(k)){
      q[k]=v.trim().split(/[\s,，]+/).filter(Boolean).map(Number);
      if(!q[k].length||q[k].some(n=>!Number.isSafeInteger(n)||n<0))throw Error('请用空格分隔整数。');
    }else if(k==='hero'||k==='board'){
      const cards=parseValue(v);
      if(!cards||!(k==='hero'?[2]:[0,3,4,5]).includes(cards.length)){
        throw Error(k==='hero'?'请选择两张手牌。':'请选择三至五张公共牌，翻前留空。');
      }
      q[k]=k==='hero'?cards.join(''):cards;
    }else if(k==='history')q.history=parseHistory(v);
    else q[k]=['kind','baseline','backend'].includes(k)?v:Number(v);
  }
  if(q.hero){
    const cards=[...parseValue(q.hero),...(q.board||[])];
    if(new Set(cards).size!==cards.length)throw Error('所选牌有重复，请重新选牌。');
  }
  if(active==='preflop'||active==='book')q.table=true;
  return q;
}
async function request(kind,q,job){
  if(kind==='gpu')return riverSweep(q.iterations,q.backend==='auto');
  const ok=await window.riverAccount.ready;
  job.signal.throwIfAborted();
  if(!ok||!window.riverAccount.canStudy)throw Error('请使用有研究权限的账号登录。');
  const timer=setTimeout(()=>job.abort(),60000);
  try{
    const response=await fetch('/api/study/'+kind,{method:'POST',redirect:'error',cache:'no-store',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(q),signal:job.signal});
    const r=await response.json().catch(()=>null);
    if(!response.ok||!r)throw Error(r?.error||'计算失败，请稍后重试。');
    return r;
  }catch(e){
    if(job.signal.aborted)throw Error('计算超时，请重试。');
    if(e instanceof TypeError)throw Error('连接失败，请检查网络。');
    throw e;
  }finally{clearTimeout(timer);}
}
function invalidate(){
  controller?.abort();
  controller=null;
  by('go').disabled=false;
  report.removeAttribute('aria-busy');
  report.replaceChildren();
}
async function run(focus=false){
  invalidate();
  const job=controller=new AbortController(),kind=active;
  add('p','正在计算…');by('go').disabled=true;report.setAttribute('aria-busy','true');
  try{
    const q=read(),r=await request(kind,q,job);
    if(controller!==job)return;
    report.replaceChildren();
    ({equity:equityView,book:bookView,preflop:preflopView,match:matchView,icm:icmView,gpu:curveView})[kind](r,q);
    const footer=add('div',null,'tool-footer');
    if(kind==='equity'){
      const compare=el(footer,'button','比较 2–9 人桌');
      compare.onclick=()=>compareSeats(compare,r,q,job);
    }
    const save=el(footer,'button','导出 JSON');
    save.id='export';
    save.onclick=()=>{
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob([JSON.stringify({kind,input:q,result:r},null,2)],{type:'application/json'}));
      a.download='pokerlab-'+kind+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500);
    };
  }catch(e){
    if(controller!==job)return;
    report.replaceChildren();
    add('p',e.message,'tool-error').setAttribute('role','alert');
  }finally{
    if(controller===job){
      by('go').disabled=false;report.removeAttribute('aria-busy');
      if(focus&&innerWidth<=930)report.scrollIntoView({block:'nearest'});
    }
  }
}
function matchNote(){
  const note=by('match-note');
  note.hidden=active!=='match'||![form.elements.kind.value,form.elements.baseline.value].includes('hybrid');
  if(note.hidden)return;
  const players=Number(target('match','players').value);
  note.textContent=players>=7&&players<=9
    ? '本次为 '+players+' 人桌。大桌混合翻牌前用稳健型，翻牌后用策略库。'
    : players>=2&&players<=6
      ? '本次为 '+players+' 人桌。大桌混合全程用策略库，7–9 人时才切换翻牌前策略。'
      : '大桌混合在 7–9 人时翻牌前用稳健型，翻牌后用策略库。2–6 人时全程用策略库。';
}
function positions(){
  const n=Number(target('preflop','players').value);
  if(!Number.isInteger(n)||n<2||n>9)return;
  const pos=target('preflop','position'),shoves=target('preflop','shoves');
  const p=Math.min(n-1,Number(pos.value)),m=Math.min(p,Number(shoves.value));
  pos.replaceChildren(...seats(n).map((name,i)=>new Option(name,i,false,i===p)));
  shoves.replaceChildren(...Array.from({length:p+1},(_,i)=>new Option(i+' 人',i,false,i===m)).slice(p===n-1?1:0));
}
for(const toggle of form.querySelectorAll('[data-entry]')){
  const group=toggle.closest('fieldset');
  const fields=[...group.querySelectorAll('[data-pick]')].map(button=>{
    const input=target(group.id,button.dataset.pick);
    button.id=input.id+'-pick';
    return {button,input,label:input.labels[0]};
  });
  function mode(typing,focus){
    toggle.textContent=typing?'选牌':'键入';
    toggle.setAttribute('aria-expanded',typing);
    for(const {button,input,label} of fields){
      button.hidden=typing;
      input.hidden=!typing;
      input.required=typing&&input.name==='hero';
      label.htmlFor=typing?input.id:button.id;
    }
    if(focus)(typing?fields[0].input:fields[0].button).focus();
  }
  mode(false,false);
  toggle.onclick=()=>mode(fields[0].input.hidden,true);
  group.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.isComposing&&!fields[0].input.hidden){
      e.preventDefault();
      mode(false,true);
    }
  });
}
for(const button of form.querySelectorAll('[data-pick]')){
  const id=button.closest('fieldset').id,key=button.dataset.pick;
  const input=target(id,key),other=target(id,key==='hero'?'board':'hero');
  const area=key==='hero'?'hole':'board';
  const preview=()=>button.innerHTML=slots(area,parseValue(input.value));
  input.addEventListener('input',preview);preview();
  button.onclick=()=>openDeck(area,input.value,other?.value||'',value=>{
    input.value=value;
    input.dispatchEvent(new Event('input',{bubbles:true}));
  });
}
for(let n=2;n<=9;n++){
  by('eq-players').add(new Option(n+' 人',n,false,n===6));
  const button=el(by('eq-seats'),'button',n);
  button.type='button';
  button.setAttribute('aria-label',n+' 人');
  button.setAttribute('aria-pressed',n===6);
  button.onclick=()=>{
    by('eq-players').value=n;
    for(const b of by('eq-seats').children)b.setAttribute('aria-pressed',b===button);
    if(form.reportValidity())run();
    else invalidate();
  };
}
for(const button of form.querySelectorAll('[data-move]')){
  button.onclick=()=>{
    const input=target('book','history');
    const line=input.value.trim().split(/[\s,，]+/).filter(Boolean);
    if(button.dataset.move==='undo')line.pop();
    else line.push(button.dataset.move);
    input.value=line.join(' ');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
}
function page(k){
  invalidate();
  active=k;
  for(const b of tabs){
    const name=b.dataset.key;
    b.setAttribute('aria-pressed',name===k);
    by(name).hidden=by(name).disabled=name!==k;
  }
  const exact=k==='showdown',call=k==='call-equity';
  by('study-tools').hidden=exact||call;
  window.riverShowdownTool.show(exact);
  window.riverCallTool.show(call);
  if(exact||call)return;
  by('seedWrap').hidden=form.elements.seed.disabled=!['equity','match','preflop'].includes(k);
  by('eq-model').hidden=k!=='equity';
  by('eq-samples').hidden=by('eq-samples').querySelector('input').disabled=k!=='equity';
  by('go').textContent=labels[k];
  matchNote();
  if(form.checkValidity())run();
  else add('p','请检查输入。');
}
form.onsubmit=e=>{e.preventDefault();run(true);};
form.oninput=e=>{
  invalidate();
  if(active==='preflop'&&['players','position'].includes(e.target.name))positions();
  matchNote();
  add('p','设置已更新，点击「'+labels[active]+'」查看结果。');
};
for(const b of tabs)b.onclick=()=>{
  const k=b.dataset.key;
  if(active===k)return;
  history.replaceState(null,'',location.pathname+location.search+(k==='equity'?'':'#'+k));
  page(k);
};
const fromHash=()=>page(tabs.find(b=>'#'+b.dataset.key===location.hash)?.dataset.key||'equity');
window.addEventListener('hashchange',fromHash);
window.addEventListener('pokerlab-account-reset',invalidate);
positions();
fromHash();
})();
