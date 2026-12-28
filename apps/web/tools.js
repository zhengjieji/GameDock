'use strict';
(() => {
const by=id=>document.getElementById(id), form=by('studyForm'), report=by('report');
const select=[...document.querySelectorAll('[data-key]')];
let active, serial=0;
const fmt=x=>Number(x).toLocaleString('zh-CN',{maximumFractionDigits:2});
const pct=n=>fmt(n*100)+'%';
function matchNote() {
  const note=by('match-note');
  note.hidden=active!=='match'||![form.elements.kind.value,form.elements.baseline.value].includes('hybrid');
  if(note.hidden)return;
  const players=Number(by('match').querySelector('[name=players]').value);
  note.textContent=players>=7&&players<=9
    ? '本次为 '+players+' 人桌。大桌混合翻前用稳健型，翻后用策略库。'
    : players>=2&&players<=6
      ? '本次为 '+players+' 人桌。大桌混合全程用策略库，7–9 人时才切换翻前策略。'
      : '大桌混合在 7–9 人时翻前用稳健型，翻后用策略库。2–6 人时全程用策略库。';
}
function add(tag,text){const e=document.createElement(tag);e.textContent=text;report.append(e);return e;}
function bar(label,val,max,print=fmt) {
  const group=add('div','');group.className='metric';
  const l=document.createElement('span');l.textContent=label;
  const bg=document.createElement('i'), fill=document.createElement('em');
  fill.style.width=Math.min(100,100*Math.abs(val)/(max||1))+'%';
  if(val<0)fill.className='neg';bg.append(fill);
  const t=document.createElement('b');t.textContent=print(val);group.append(l,bg,t);
}
function bookView(r) {
  const names={unopened:'尚未入池',limped:'一人平跟',multi_limp:'多人平跟',small_open:'小额开池',open:'开池加注',overcall:'加注后有跟注',three_bet:'三下注',four_bet:'四下注',shove:'全压',multi_shove:'多人全压'};
  const p=r.projection;
  add('h2',names[r.context]+' · 第 '+(r.position+1)+' 位行动');
  add('p','底池 '+fmt(r.pot)+' · 需跟 '+fmt(r.legal.call_add)+' · '+(p.exact?'匹配':'近似到')+' '+fmt(p.depth_bb)+' BB，小盲 '+fmt(p.sb_ratio)+' BB，前注 '+fmt(p.ante_bb)+' BB');
  const grid=add('div','');grid.id='bookGrid';
  const details=add('div','');details.id='bookActions';grid.before(details);
  const labels={fold:'弃牌',check:'过牌',call:'跟注',raise_to:'加至 ',all_in:'全压'};
  const tint=(a,i)=>({fold:'#354452',check:'#287899',call:'#287899',all_in:'#a64850'}[a.action]||(i%2?'#ad722b':'#168467'));
  const label=a=>labels[a.action]+(a.action==='raise_to'?fmt(a.to):'')+' '+pct(a.frequency);
  const cells=new Map(r.table.map(row=>[row.class,row]));
  const ranks='AKQJT98765432';
  let selected;
  for(let x=0;x<13;x++)for(let y=0;y<13;y++){
    const name=ranks[Math.min(x,y)]+ranks[Math.max(x,y)]+(x===y?'':x<y?'s':'o');
    const row=cells.get(name), b=document.createElement('button');
    b.textContent=name;
    b.title=name+' · '+row.actions.map(label).join(' · ');
    let from=0;
    const stops=row.actions.map((a,i)=>{
      const first=from;from+=a.frequency*100;
      return tint(a,i)+' '+first+'% '+from+'%';
    });
    b.style.background='linear-gradient(90deg,'+stops.join(',')+')';
    b.onclick=()=>{
      selected?.setAttribute('aria-pressed','false');
      selected=b;b.setAttribute('aria-pressed','true');
      details.replaceChildren(name+'　');
      row.actions.forEach((a,i)=>{
        const part=document.createElement('span');
        part.style.borderBottomColor=tint(a,i);part.textContent=label(a);details.append(part);
      });
    };
    grid.append(b);
    if(name===r.class)b.click();
  }
  add('p','点击任一起手牌查看各行动频率。右上方为同花，左下方为非同花。共 '+fmt(r.coverage.rows)+' 条记录，频率以 1/'+r.coverage.frequency_units+' 为单位。');
}
function parseHistory(history) {
  const names={F:'fold',C:'call',X:'check',A:'all_in'};
  return history.trim().toUpperCase().split(/[\s,，]+/).filter(Boolean).map(t=>{
    if(names[t])return {action:names[t]};
    if(/^\d+$/.test(t)&&Number.isSafeInteger(+t))return {action:'raise_to',to:+t};
    throw Error('请用 F、C、X、A 或加注总额填写此前行动');
  });
}
function view(r) {
  if(active==='book')return bookView(r);
  if(active==='equity') {
    add('h2','平均底池份额');add('strong',pct(r.equity));
    bar('独赢',r.wins/r.samples,1,pct);bar('平分',r.ties/r.samples,1,pct);
    bar('落败',1-(r.ties+r.wins)/r.samples,1,pct);
    add('p',fmt(r.samples)+' 次模拟，权益估计标准误 '+pct(r.se)+'。计算假设所有玩家都到摊牌，未考虑下注与弃牌。');
  } else if(active==='icm') {
    add('h2','各座位的奖金期望');add('strong','合计 '+fmt(r.ev.reduce((a,b)=>a+b)));
    r.ev.forEach((e,i)=>bar('座位 '+(i+1),e,Math.max(...r.ev)));
    add('p','冠军概率依次为 '+r.ranks.map(row=>pct(row[0])).join('、')+'。导出文件含完整名次概率。');
  } else if(active==='preflop') {
    add('h2',r.class+' · '+(r.shoves?'全压跟注':'主动全压')+'频率');
    add('strong',r.shove_freq==null?'样本不足':pct(r.shove_freq));
    add('p','该局面实际到达 '+fmt(r.visits)+' 次，稀有局面的估计可能不稳定。导出 JSON 包含各位置的完整范围表。');
    add('h3','各位置自对战 · BB/100');
    const vals=r.evaluation.self_play_bb100, max=Math.max(...vals.map(Math.abs));
    vals.forEach((v,i)=>bar('位置 '+i,v,max));
  } else if(active==='match') {
    const label=name=>form.elements[name].selectedOptions[0].text;
    add('h2',label('kind')+' 对阵 '+label('baseline')+' · '+r.positions.length+' 人桌');
    add('strong',fmt(r.bb100)+' BB/100');
    add('p',fmt(r.hands)+' 手 · 按独立牌组计算，近似 95% 区间为 '+r.ci95.map(fmt).join(' 到 ')+' BB/100。小样本波动大。');
    const max=Math.max(...r.positions.map(Math.abs));
    r.positions.forEach((v,i)=>bar(i?'庄后 '+i:'庄家',v,max));
    add('small','正值为盈利，负值为损失。该结果只反映这组模拟条件。');
  } else {
    add('h2',r.backend+' · 200 个独立下注尺寸');
    add('strong',fmt(r.elapsed)+' ms');
    if(r.reason)add('p','回退到 CPU。'+r.reason);
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('class','curves');svg.setAttribute('viewBox','0 0 480 220');
    for(const [key,color] of [['call','#88bcff'],['bluff','#70e4b8']]){
      const line=document.createElementNS(svg.namespaceURI,'polyline');line.setAttribute('fill','none');line.setAttribute('stroke',color);line.setAttribute('stroke-width','3');
      line.setAttribute('points',r.rows.map((v,i)=>[18+i*2.23,200-180*v[key]].join(',')).join(' '));svg.append(line);
    }
    report.append(svg);add('small','横轴为底池的 1% 至 200%，纵轴为行动概率 0 至 100%。');
    for(const i of [50,100,200])add('div',i+'% 池　诈唬 '+pct(r.rows[i-1].bluff)+'　跟注 '+pct(r.rows[i-1].call));
    add('p','最大解析误差 '+r.maxError.toFixed(5)+'，与 CPU 的最大差异 '+r.maxDelta.toFixed(6)+'。计时含设备准备和回读。');
  }
}
async function run() {
  const s=++serial;
  const data={};
  for(const [k,v] of new FormData(form)){
    if(['stacks','payouts','board'].includes(k)){
      data[k]=v.trim().split(/[\s,，]+/).filter(Boolean).map(t=>k==='board'?t:Number(t));
    } else data[k]=['history','hero','kind','baseline','backend'].includes(k)?v.trim():Number(v);
  }
  report.replaceChildren();add('p','正在计算…');by('go').disabled=true;
  try {
    let r;
    if(active==='gpu')r=await riverSweep(data.iterations,data.backend==='auto');
    else{
      if(active==='preflop'||active==='book')data.table=true;
      if(active==='book')data.history=parseHistory(data.history);
      const resp=await fetch('/api/study/'+active,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
      r=await resp.json();if(!resp.ok)throw Error(r.error||'参数有误');
    }
    if(serial!==s)return;
    report.replaceChildren();view(r);
    const b=add('button','导出 JSON ↓');b.id='export';
    b.onclick=()=>{ const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify({kind:active,input:data,result:r},null,2)],{type:'application/json'}));a.download='pokerlab-'+active+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500); };
  }catch(e){ if(s===serial)report.textContent=e.message; }
  finally{ if(serial===s)by('go').disabled=false; }
}
function page(k) {
  const exact=k==='showdown',call=k==='call-equity';
  serial++;
  active=k;
  for(const b of select){
    const name=b.dataset.key;
    b.setAttribute('aria-pressed',name===k);
    by(name).hidden=by(name).disabled=name!==k;
  }
  by('study-tools').hidden=exact||call;
  window.riverShowdownTool.show(exact);
  window.riverCallTool.show(call);
  if(exact||call)return;
  by('seedWrap').hidden=form.elements.seed.disabled=!['equity','match','preflop'].includes(k);
  matchNote();
  if(form.checkValidity())run();
  else{serial++;report.textContent='请检查输入';by('go').disabled=false;}
}
form.onsubmit=e=>{e.preventDefault();run();};
form.oninput=()=>{serial++;matchNote();report.textContent='参数已变更，请重新计算。';by('go').disabled=false;};
for(const b of select)b.onclick=()=>{
  const key=b.dataset.key;
  if(active===key&&(key==='showdown'||key==='call-equity'))return;
  history.replaceState(null,'',location.pathname+location.search+(key==='equity'?'':'#'+key));
  page(key);
};
const fromHash=()=>page(select.find(b=>'#'+b.dataset.key===location.hash)?.dataset.key||'equity');
window.addEventListener('hashchange',fromHash);
fromHash();
})();
