'use strict';
// Independent call study. The only input is the visible form.
// A range is a distribution of card pairs, not a list of known opponent cards.
window.riverCallTool=(()=>{
  const $=id=>document.getElementById('ct-'+id);
  const form=$('form'),picker=$('picker'),text=$('range'),grid=$('grid');
  const ranks='AKQJT98765432',suits='shdc',glyph={s:'♠',h:'♥',d:'♦',c:'♣'};
  const fmt=n=>n.toLocaleString('en-US',{maximumFractionDigits:6});
  const name=i=>(i+1)+' 号';
  const count=()=>Number($('count').value),viewer=()=>Number($('viewer').value);
  const seats=()=>Array.from({length:count()},(_,i)=>i);
  const folded=i=>i!==viewer()&&$('fold-'+i).checked;
  const opponents=()=>seats().filter(i=>i!==viewer()&&!folded(i));
  const narrow=()=>window.innerWidth<=930;
  const examples={
    river:{hole:'AcKd',board:'Kh 8s 3c 6d 2h',call:50,seats:[[50],[100,'KK 88 66 33 QJs:0.5 JTs:0.25']]},
    wide:{hole:'AcKd',board:'Kh 8s 3c 6d 2h',call:50,seats:[[50],[100,'KK 88 66 33 QJs:0.5 JTs:0.5']]},
    side:{hole:'QsQd',board:'Js 8h 4c',call:500,seats:[[1000],[1000,'JJ 88 AsKs'],[500,'44 JTs'],[1500,'Ts9s AKs'],[3,null]],fee:5,cap:10},
    short:{hole:'AdJh',board:'Jd 8s 7c 2h',call:40,seats:[[40],[120,'AJ KJs QQ+ T9s QTs:0.5']]},
    pre:{hole:'AsKd',board:'',call:80,seats:[[20],[100,'QQ+ AK']]}
  };
  const quick={all:'*',pairs:'22+',tight:'QQ+ AK',broadway:'TT+ AT+ KT+ QT+ JT',clear:''};
  let ranges=[],selected=1,active=false,job=null,previous=null;

  // Canonicalize only for the grid. The input is sent unchanged unless the
  // user actually edits it. A cell with individual suits can only be edited
  // as text, so a brush stroke never overwrites a precise combination.
  const classes=new Map();
  const pairs=new Map();
  for(let row=0;row<13;row++)for(let col=0;col<13;col++){
    const a=ranks[Math.min(row,col)],b=ranks[Math.max(row,col)];
    const cls=a+b+(row===col?'':row<col?'s':'o');
    const combos=[];
    for(const i of suits)for(const j of suits){
      if(row===col?i>=j:row<col?i!==j:i===j)continue;
      const hand=a+i+b+j;
      combos.push(hand);
      pairs.set(hand,{cls,hand});pairs.set(b+j+a+i,{cls,hand});
    }
    classes.set(cls,combos);
  }
  const shape=/^([AKQJT98765432])([AKQJT98765432])([so]?)$/;
  function readClass(token){
    const m=shape.exec(token);
    if(!m)throw Error('牌类格式错误，请用 QQ、AK、AKs 或 AKo。');
    const high=ranks.indexOf(m[1]),low=ranks.indexOf(m[2]),suffix=m[3];
    if(high>low||high===low&&suffix)throw Error('高点在前，对子不用写 s 或 o。');
    return {high,low,suffix,pair:high===low};
  }
  function expand(segment){
    const plus=segment.endsWith('+'),terms=(plus?segment.slice(0,-1):segment).split('-');
    if(terms.length>2||plus&&terms.length!==1)throw Error('每一段只能使用一个 + 或连字符。');
    const first=readClass(terms[0]),last=terms.length===2?readClass(terms[1]):first;
    if(first.pair!==last.pair||!first.pair&&first.high!==last.high||first.suffix!==last.suffix)
      throw Error('两端须同为对子，或保持高牌与花色类型相同。');
    const end=plus?(first.pair?0:first.high+1):last.low,result=[];
    for(let k=Math.min(first.low,end);k<=Math.max(first.low,end);k++){
      const n=ranks[first.pair?k:first.high]+ranks[k];
      if(first.pair||first.suffix)result.push(n+first.suffix);
      else result.push(n+'s',n+'o');
    }
    return result;
  }
  function parseRange(value){
    const line=value.trim(),entries=new Map();
    if(!line)return entries;
    if(new TextEncoder().encode(line).length>24000)throw Error('每位对手的范围不能超过 24000 字节。');
    if(line==='*'){
      for(const cls of classes.keys())entries.set(cls,{weight:1});
      return entries;
    }
    if(line.includes('*'))throw Error('全范围 * 不能和其他范围混用。');
    if(line.split(',').some(s=>!s.trim()))throw Error('请去掉多余的逗号。');
    const overlap=cls=>{throw Error(cls+' 含重复组合，请去掉重叠的部分。');};
    for(const token of line.split(/[,\s]+/)){
      const [spec,w]=token.split(':');
      if(token.split(':').length>2||w!==undefined&&(!/^(?:1(?:\.0{1,6})?|0?\.\d{1,6})$/.test(w)||Number(w)<=0))
        throw Error('权重须大于 0 且不超过 1，最多六位小数，例如 AKo:0.25。');
      const weight=w===undefined?1:Number(w);
      const exact=pairs.get(spec);
      if(exact){
        const {cls,hand}=exact;
        if(!entries.has(cls))entries.set(cls,{exact:new Map()});
        const specific=entries.get(cls).exact;
        if(!specific||specific.has(hand))overlap(cls);
        specific.set(hand,{weight,token});
      }else for(const cls of expand(spec)){
        if(entries.has(cls))overlap(cls);
        entries.set(cls,{weight});
      }
    }
    return entries;
  }
  function serialize(entries){
    const out=[];
    for(const cls of classes.keys()){
      const entry=entries.get(cls);
      if(entry?.exact)for(const {token} of entry.exact.values())out.push(token);
      else if(entry)out.push(cls+(entry.weight===1?'':':'+entry.weight));
    }
    return out.join(' ');
  }
  function parseValue(value){
    let s=value.trim().replace(/[\s,，/]+/g,'').replace(/10/g,'T').toUpperCase();
    for(const suit of suits)s=s.replaceAll(glyph[suit],suit.toUpperCase());
    if(!/^(?:[2-9TJQKA][SHDC])*$/.test(s))return null;
    return (s.match(/../g)||[]).map(c=>c[0]+c[1].toLowerCase());
  }
  const parseCards=id=>parseValue($(id).value);
  const card=c=>'<span class="sd-card sd-'+c[1]+'">'+(c[0]==='T'?'10':c[0])+glyph[c[1]]+'</span>';
  const maxCards=id=>id==='hole'?2:5;
  const enough=(id,n)=>id==='hole'?n===2:[0,3,4,5].includes(n);
  const slots=(key,cards)=>cards&&cards.length<=maxCards(key)?cards.map(card).join('')+
    '<span class="sd-card sd-empty">＋</span>'.repeat(maxCards(key)-cards.length):'重新选牌';
  function preview(key){
    form.querySelector('[data-ct-pick="'+key+'"]').innerHTML=slots(key,parseCards(key));
  }
  function taken(){
    return new Set(['hole','board'].flatMap(id=>parseCards(id)||[]));
  }
  function free(h,blocked){
    return !blocked.has(h.slice(0,2))&&!blocked.has(h.slice(2));
  }
  function verifyRange(value,blocked){
    const map=parseRange(value);
    if(!map.size)throw Error('请设置范围。');
    if(![...map].some(([cls,entry])=>(entry.exact?[...entry.exact.keys()]:classes.get(cls)).some(h=>free(h,blocked))))
      throw Error('范围中的手牌全部被已知牌挡住。');
  }
  let target,chosen,locked,applySelection;
  function paintCards(){
    $('picked').innerHTML=slots(target,chosen);
    $('apply').disabled=!enough(target,chosen.length);
    for(const b of $('deck').querySelectorAll('button')){
      const c=b.dataset.ctCard,has=chosen.includes(c);
      b.disabled=locked.has(c)||!has&&chosen.length===maxCards(target);
      b.setAttribute('aria-pressed',has);
    }
  }
  function openDeck(id,value,other,apply){
    target=id;
    applySelection=apply;
    locked=new Set(parseValue(other)||[]);
    chosen=[...new Set(parseValue(value)||[])].filter(c=>!locked.has(c)).slice(0,maxCards(id));
    $('picker-label').textContent=id==='hole'?'选择我的手牌':'选择公共牌';
    $('card-tip').textContent=(id==='hole'?'选两张手牌。':'选三至五张牌，翻前留空。')+'再次点击可移除。';
    paintCards();picker.showModal();picker.scrollTop=0;
  }
  $('deck').innerHTML=[...suits].map(s=>'<div class="sd-suit">'+[...ranks].map(r=>
    '<button type="button" class="sd-'+s+'" data-ct-card="'+r+s+'">'+(r==='T'?'10':r)+glyph[s]+'</button>'
  ).join('')+'</div>').join('');
  $('deck').onclick=e=>{
    const c=e.target.dataset.ctCard;
    if(!c||e.target.disabled)return;
    if(chosen.includes(c))chosen.splice(chosen.indexOf(c),1);
    else chosen.push(c);
    paintCards();
  };
  $('clear').onclick=()=>{chosen=[];paintCards();};
  $('cancel').onclick=()=>picker.close();
  $('apply').onclick=()=>{
    picker.close();
    applySelection(chosen.join(target==='hole'?'':' '));
  };
  for(const b of form.querySelectorAll('[data-ct-pick]'))b.onclick=()=>{
    const id=b.dataset.ctPick;
    openDeck(id,$(id).value,$(id==='hole'?'board':'hole').value,value=>{
      $(id).value=value;preview(id);edit();paintGrid();
    });
  };

  // All possible rows stay in the DOM so switching seat count or changing the
  // hero does not destroy previous entries. Omit hidden rows on submission.
  function setup(){
    for(let i=0;i<9;i++){
      const row=document.createElement('div');
      row.className='ct-seat';row.id='ct-seat-'+i;
      row.innerHTML='<b>'+name(i)+'</b><input id="ct-paid-'+i+'" type="number" min="0" max="10000000000" inputmode="numeric" aria-label="'+name(i)+'已投入">'+
        '<button type="button" id="ct-edit-'+i+'" aria-label="编辑'+name(i)+'范围"></button>'+
        '<label><input id="ct-fold-'+i+'" type="checkbox" aria-label="'+name(i)+'弃牌"></label>';
      $('seats').append(row);
      if(i)$('count').add(new Option((i+1)+' 人',i+1));
      $('edit-'+i).onclick=()=>selectSeat(i,true);
    }
    for(const cls of classes.keys()){
      const b=document.createElement('button');
      b.type='button';b.dataset.ctClass=cls;b.textContent=cls;
      b.onclick=()=>stroke(cls);
      b.onpointerenter=()=>{$('detail').textContent=b.title;};
      b.onfocus=()=>{
        const last=grid.querySelector('[tabindex="0"]');
        if(last)last.tabIndex=-1;
        b.tabIndex=0;
        $('detail').textContent=b.title;
      };
      grid.append(b);
    }
    // One tab stop for the matrix. Arrow keys skip fully blocked classes.
    grid.onkeydown=e=>{
      const step={ArrowUp:-13,ArrowDown:13,ArrowLeft:-1,ArrowRight:1}[e.key];
      if(!step)return;
      e.preventDefault();
      let i=Array.prototype.indexOf.call(grid.children,e.target);
      while(grid.children[i+=step]){
        if(!grid.children[i].disabled){grid.children[i].focus();break;}
      }
    };
  }
  function seatNames(){
    for(const k of ['viewer','button']){
      const current=Number($(k).value);
      $(k).replaceChildren(...seats().map(i=>new Option(name(i),String(i))));
      $(k).value=String(current<count()?current:0);
    }
  }
  function describe(i){
    const hero=i===viewer(),dead=folded(i),b=$('edit-'+i),row=$('seat-'+i);
    const v=ranges[i].trim();
    b.textContent=hero?'我':dead?'已弃牌':v==='*'?'全范围':v||'选择范围';
    b.title=b.textContent;
    b.disabled=hero||dead;
    b.setAttribute('aria-pressed',i===selected&&!b.disabled);
    row.classList.toggle('ct-mine',hero);
    $('fold-'+i).disabled=hero;
    if(hero)$('fold-'+i).checked=false;
    row.classList.toggle('ct-long',$('paid-'+i).value.length>7);
  }
  function selectSeat(i,focus=false){
    selected=i;
    for(const j of seats())describe(j);
    $('opponent').value=String(i);
    text.value=ranges[i]||'';
    editor();paintGrid();
    if(focus&&narrow())$('panel').scrollIntoView({block:'start'});
  }
  function layout(){
    const opp=opponents();
    $('opponent').replaceChildren(...opp.map(i=>new Option(name(i),String(i))));
    for(let i=0;i<9;i++)$('seat-'+i).hidden=i>=count();
    selectSeat(opp.includes(selected)?selected:opp[0]);
    summary();
  }
  // A solved exercise is a single-use manual scenario. Do not accept a
  // replay, a room identifier, other players' hole cards, or extra keys.
  const practiceKey='pokerlab.call.practice.v1';
  function takePractice(){
    try{
      const raw=sessionStorage.getItem(practiceKey);
      if(raw===null)return;
      sessionStorage.removeItem(practiceKey);
      if(raw.length>262144)return;
      const only=(o,allowed)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>allowed.includes(k));
      const integer=(x,min,max)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
      const q=JSON.parse(raw);
      if(!only(q,['scenario','model','ranges','samples','seed'])||q.model!=='uniform'||
          q.samples!==undefined&&q.samples!==32768||q.seed!==undefined&&q.seed!==42)return;
      const s=q.scenario;
      if(!only(s,['viewer','button','hole','board','call_add','seats','rake_bps','rake_cap'])||
          !Array.isArray(s.seats)||!Array.isArray(q.ranges)||!Array.isArray(s.hole)||!Array.isArray(s.board))return;
      const n=s.seats.length;
      if(n<2||n>9||q.ranges.length!==n||!integer(s.viewer,0,n-1)||!integer(s.button,0,n-1)||
          !integer(s.call_add,1,1e10)||!integer(s.rake_bps,0,10000)||!integer(s.rake_cap,s.rake_bps?1:0,1e9)||
          s.hole.length!==2||!enough('board',s.board.length))return;
      const all=[...s.hole,...s.board],blocked=new Set(all);
      if(blocked.size!==all.length||!all.every(c=>typeof c==='string'&&/^[AKQJT98765432][shdc]$/.test(c)))return;
      const rows=[];
      let highest=0;
      for(const [i,seat] of s.seats.entries()){
        if(!only(seat,['paid','folded'])||typeof seat.folded!=='boolean'||!integer(seat.paid,0,1e10))return;
        const v=q.ranges[i];
        if(i===s.viewer||seat.folded){
          if(v!==null||i===s.viewer&&seat.folded)return;
          rows.push([seat.paid,seat.folded?null:'*']);
        }else{
          if(seat.paid===0||v!==null&&typeof v!=='string')return;
          verifyRange(v??'*',blocked);
          rows.push([seat.paid,v??'*']);
          highest=Math.max(highest,seat.paid);
        }
      }
      if(rows[s.viewer][0]+s.call_add>highest||rows.some(([paid])=>paid>highest))return;
      return {viewer:s.viewer,button:s.button,hole:s.hole.join(''),board:s.board.join(' '),call:s.call_add,
        seats:rows,fee:s.rake_bps/100,cap:s.rake_cap};
    }catch{
      // Invalid JSON, invalid notation or disabled storage leave the form untouched.
    }
  }
  function load(key,ex=examples[key]){
    stop();
    $('example').value=key;
    $('count').value=String(ex.seats.length);
    seatNames();$('viewer').value=String(ex.viewer??0);$('button').value=String(ex.button??1);
    for(const k of ['board','hole']){$(k).value=ex[k];preview(k);}
    $('call').value=String(ex.call);
    $('rate').value=String(ex.fee||0);$('cap').value=String(ex.cap||0);
    $('fee').open=false;
    ranges=[];
    for(let i=0;i<9;i++){
      const seat=ex.seats[i];
      $('paid-'+i).value=String(seat?.[0]??100);
      $('fold-'+i).checked=seat?.[1]===null;
      ranges.push(seat?.[1]||'*');
    }
    selected=1;
    clearErrors();setWeight(100);layout();
  }
  function summary(){
    const rate=$('rate').valueAsNumber;
    $('fee-summary').textContent='抽水设置 · '+(rate?rate+'% · 封顶 '+($('cap').value||'—'):'不抽水');
    const all=seats().map(i=>$('paid-'+i).valueAsNumber);
    const valid=all.every(n=>Number.isSafeInteger(n)&&n>=0&&n<=1e10);
    const gap=Math.max(0,...opponents().map(i=>all[i]-all[viewer()]));
    $('match').disabled=!valid||!(gap>0);
    $('match').title=valid&&gap?'跟到最高有效投入，需补 '+fmt(gap):'没有更高的在局投入';
    $('summary').textContent=valid?'已投入合计 '+fmt(all.reduce((s,v)=>s+v,0))+' · 跟满需 '+fmt(gap)+'。筹码不足可少填。':'请核对各家已投入金额。';
  }
  function clearErrors(){
    $('message').hidden=true;
    form.querySelectorAll('[aria-invalid]').forEach(el=>el.removeAttribute('aria-invalid'));
  }
  function stop(){
    job?.abort();job=null;
    $('answer').replaceChildren();
  }
  function editor(){
    stop();
    $('heading').textContent=selected==null?'没有在局对手':'对手范围';
    $('opponent').hidden=$('editor').hidden=selected==null;
    $('change').hidden=$('answer').hidden=true;
    $('panel').classList.remove('ct-has-result');
  }
  function edit(){
    if(job)editor();
    $('example').value='';
    clearErrors();summary();
  }
  function setWeight(n){
    if(n!==undefined)$('weight').value=String(n);
    const weight=$('weight').valueAsNumber;
    document.querySelectorAll('[data-ct-weight]').forEach(b=>b.setAttribute('aria-pressed',weight===Number(b.dataset.ctWeight)));
    return weight;
  }
  function problem(msg){
    $('problem').hidden=!msg;$('problem').textContent=msg;
  }
  function paintGrid(){
    let entries,error;
    try{entries=parseRange(text.value);}catch(e){error=e.message;}
    const blocked=taken();
    const last=grid.querySelector('[tabindex="0"]');
    let total=0,count=0,mass=0;
    for(const b of grid.children){
      const cls=b.dataset.ctClass,entry=entries?.get(cls);
      let present=0,possible=0,sum=0;
      for(const hand of classes.get(cls)){
        if(!free(hand,blocked))continue;
        possible++;
        const wt=entry?.weight||entry?.exact?.get(hand)?.weight||0;
        if(wt)present++;
        sum+=wt;
      }
      total+=possible;count+=present;mass+=sum;
      const fraction=possible?(sum/possible)*100:0;
      b.style.setProperty('--ct-fill',fraction+'%');
      b.setAttribute('aria-pressed',fraction===0?'false':fraction===100?'true':'mixed');
      b.classList.toggle('ct-exact',!!entry?.exact);
      b.disabled=!!error||!possible;
      b.tabIndex=-1;
      b.title=cls+' · '+present+'/'+possible+' 组合'+(entry?.exact?' · 指定花色':entry?' · 权重 '+fmt(fraction)+'%':'');
      b.setAttribute('aria-label',b.title);
    }
    const first=last&&!last.disabled?last:grid.querySelector('button:enabled');
    if(first)first.tabIndex=0;
    $('tally').textContent=error?'范围待修正':count+' 组合 · 按权重折合 '+fmt(mass)+' / '+fmt(total);
    $('detail').textContent='';
    problem(error||'');
    $('tip').textContent='点选添加，再点移除。右上同花，左下非同花。'+
      ([...entries?.values()||[]].some(x=>x.exact)?'金角表示指定花色，须在文本中修改。':'');
  }
  function changeRange(value){
    if(selected==null)return;
    text.value=value;ranges[selected]=value;
    edit();describe(selected);paintGrid();
  }
  function stroke(cls){
    const percent=setWeight();
    if(!(percent>0&&percent<=100)||Math.abs(percent*1e4-Math.round(percent*1e4))>1e-6){
      problem('权重请输入 0.0001 到 100，最多四位小数。');$('weight').focus();return;
    }
    const weight=Math.round(percent*1e4)/1e6;
    const entries=parseRange(text.value),entry=entries.get(cls);
    if(entry?.exact){
      problem(cls+' 已指定具体花色，请直接修改范围文字。');text.focus();return;
    }
    if(entry?.weight===weight)entries.delete(cls);
    else entries.set(cls,{weight});
    changeRange(serialize(entries));
    $('detail').textContent=grid.querySelector('[data-ct-class="'+cls+'"]').title;
  }
  text.oninput=()=>changeRange(text.value);
  $('weight').oninput=()=>setWeight();
  $('zoom').onclick=()=>{
    const zoomed=grid.classList.toggle('ct-zoom');
    $('zoom').setAttribute('aria-pressed',zoomed);
    $('zoom').textContent=zoomed?'缩小':'放大';
  };
  for(const b of document.querySelectorAll('[data-ct-weight]'))b.onclick=()=>setWeight(b.dataset.ctWeight);
  for(const b of document.querySelectorAll('[data-ct-set]'))b.onclick=()=>changeRange(quick[b.dataset.ctSet]);
  $('change').onclick=()=>selectSeat(selected,true);
  $('opponent').onchange=()=>selectSeat(Number($('opponent').value));
  $('example').onchange=()=>load($('example').value);
  $('match').onclick=()=>{
    $('call').value=String(Math.max(...opponents().map(i=>$('paid-'+i).valueAsNumber))-$('paid-'+viewer()).valueAsNumber);
    edit();
  };
  form.oninput=e=>{
    edit();
    const k=e.target.id.slice(3);
    if(k==='count')seatNames();
    if(['count','viewer','button'].includes(k)||k.startsWith('fold-'))layout();
    if(k==='board'||k==='hole'){preview(k);paintGrid();}
    if(k.startsWith('paid-'))describe(Number(k.slice(5)));
  };
  function read(){
    function fail(el,message){
      if(el.closest('details'))$('fee').open=true;
      el.setAttribute('aria-invalid','true');el.focus();
      throw Error(message);
    }
    function number(el,min,max,message){
      const n=el.valueAsNumber;
      if(!Number.isSafeInteger(n)||n<min||n>max)fail(el,message);
      return n;
    }
    const hero=viewer(),hole=parseCards('hole'),board=parseCards('board');
    if(!hole||hole.length!==2)fail($('hole'),'请填写两张手牌。');
    if(!board||!enough('board',board.length))fail($('board'),'请填写三到五张公共牌，翻前留空。');
    if(new Set(hole).size!==2)fail($('hole'),'两张手牌不能相同。');
    const blocked=taken();
    if(blocked.size!==hole.length+board.length)fail($('board'),'公共牌与手牌不能重复。');
    const rows=seats().map(i=>({paid:number($('paid-'+i),folded(i)||i===hero?0:1,1e10,'请核对'+name(i)+'已投入的整筹码。'),folded:folded(i)}));
    if(!opponents().length)throw Error('至少保留一名在局对手。');
    const call=number($('call'),1,1e10-rows[hero].paid,'请填写本次要补的正整数筹码，每席总投入不超过 100 亿。');
    const highest=Math.max(...opponents().map(i=>rows[i].paid));
    if(rows[hero].paid+call>highest)fail($('call'),'跟注后总额不能超过在局对手的最高投入。');
    const over=rows.findIndex(s=>s.folded&&s.paid>highest);
    if(over>=0)fail($('paid-'+over),name(over)+'已弃牌，投入不能超过在局对手的最高投入。');
    const rake=$('rate').valueAsNumber,bps=Math.round(rake*100);
    if(!Number.isFinite(rake)||rake<0||rake>100||Math.abs(rake*100-bps)>1e-7)
      fail($('rate'),'抽水为 0 至 100%，最多两位小数。');
    const cap=number($('cap'),bps?1:0,1e9,'抽水需设置正整数封顶，上限为 10 亿。');
    const values=seats().map(i=>{
      if(i===hero||folded(i))return null;
      const v=ranges[i].trim();
      try{verifyRange(v,blocked);}catch(e){
        selectSeat(i);problem(name(i)+' · '+e.message);text.focus();throw Error(name(i)+' · '+e.message);
      }
      return v;
    });
    return {scenario:{viewer:hero,hole,board,button:Number($('button').value),seats:rows,call_add:call,
      rake_bps:bps,rake_cap:cap},ranges:values,labels:seats().map(i=>i===hero?'我':name(i))};
  }
  // Keep a single prior range experiment while the position is unchanged.
  // Comparing two sampled results does not imply a paired confidence bound.
  function showComparison(box,operation,fields){
    const position=JSON.stringify(fields.scenario);
    const choices=fields.ranges.map(x=>x&&serialize(parseRange(x)));
    const prior=previous?.position===position?previous:null;
    const changed=prior?choices.flatMap((x,i)=>x!==prior.choices[i]?[i]:[]):[];
    return r=>{
      if(job!==operation)return;
      previous={position,choices,values:fields.ranges,ev:r.call_ev,margin:r.margin95};
      box.replaceChildren();
      if(!changed.length)return;
      const amount=n=>n.toLocaleString('en-US',{maximumFractionDigits:3,signDisplay:'exceptZero'});
      const summary=document.createElement('summary');
      summary.textContent='同一局面 · 上次跟注 EV '+amount(prior.ev)+(prior.margin?' ±'+fmt(prior.margin):'');
      const detail=document.createElement('details');
      detail.append(summary);
      for(const i of changed){
        const line=document.createElement('p');
        line.textContent=name(i)+' · 上次 '+prior.values[i]+' → 本次 '+fields.ranges[i];
        detail.append(line);
      }
      const delta=document.createElement('small');
      delta.textContent=prior.margin||r.margin95?'含抽样估计，不能仅凭两次估值的变化判断优劣。':
        '改变范围后，跟注 EV 相差 '+amount(r.call_ev-prior.ev)+' 筹码。';
      box.append(detail,delta);
    };
  }
  function calculate(){
    if(!active)return;
    clearErrors();
    try{
      const fields=read();
      stop();
      const operation=new AbortController();
      job=operation;
      $('editor').hidden=$('opponent').hidden=true;
      $('change').hidden=$('answer').hidden=false;
      $('heading').textContent='跟注与弃牌';
      $('panel').classList.add('ct-has-result');
      const host=document.createElement('div'),position=document.createElement('div'),comparison=document.createElement('div');
      position.className='ct-context';comparison.className='ct-comparison';
      position.innerHTML='<span>'+fields.scenario.hole.map(card).join('')+'</span><span>'+
        (fields.scenario.board.map(card).join('')||'翻牌前')+'</span>';
      $('answer').append(position,host,comparison);
      const compare=showComparison(comparison,operation,fields);
      let anchor;
      window.callEquity.mount(host,{...fields,signal:operation.signal,model:'uniform',auto:true,
        onResult:r=>{
          if(job!==operation)return;
          compare(r);
          // The loading line on a phone is much shorter than the result.
          // Reveal the full decision unless the user scrolled in the meantime.
          if(narrow()&&anchor!==undefined&&Math.abs($('panel').getBoundingClientRect().top-anchor)<32)
            $('panel').scrollIntoView({block:'start'});
          anchor=undefined;
        }});
      if(narrow()||$('panel').getBoundingClientRect().top<0)$('panel').scrollIntoView({block:'start'});
      anchor=$('panel').getBoundingClientRect().top;
    }catch(e){
      if(job)editor();
      $('message').hidden=false;$('message').textContent=e.message;
    }
  }
  form.onsubmit=e=>{e.preventDefault();calculate();};
  $('mobile-go').onclick=calculate;
  setup();load('river');
  window.addEventListener('pokerlab-account-reset',()=>{
    if(picker.open)picker.close();
    try{sessionStorage.removeItem(practiceKey);}catch{}
    previous=null;load('river');
  });
  return {openDeck,parseValue,slots,show(on){
    active=on;
    if(on&&location.hash==='#call-equity'){
      const exercise=takePractice();
      if(exercise){previous=null;load('practice',exercise);}
    }
    if(!on){
      if(picker.open)picker.close();
      previous=null;
      if(job)editor();
    }else if(narrow()){
      const tab=document.querySelector('[data-key="call-equity"]');
      tab.parentElement.scrollLeft=tab.offsetLeft-tab.parentElement.offsetLeft-12;
    }
  }};
})();
