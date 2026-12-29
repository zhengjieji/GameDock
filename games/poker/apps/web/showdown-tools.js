'use strict';
// Independent manual study. No table state, history or seat credentials.
window.riverShowdownTool=(()=>{
  const $=id=>document.getElementById('sd-'+id);
  const form=$('form'),out=$('result'),picker=$('picker');
  const glyph={s:'♠',h:'♥',d:'♦',c:'♣'},suits=Object.keys(glyph),ranks=[...'AKQJT98765432'];
  const pack=suits.flatMap(s=>ranks.map(r=>r+s));
  const examples={
    side:{board:'Ks 8s 7d',seats:[['AcAd',60],['KhKc',150],['QsJs',150],['',15]]},
    pair:{board:'',seats:[['AsAh',100],['KcKd',100]]},
    split:{board:'As Ks Qs Js Ts',seats:[['2c3c',50],['4h5h',50],['6d7d',50],['',1]]},
    nine:{board:'Ad 9d 8h 5s',seats:[['AsAc',50],['QdJd',100],['7c6c',200],['9s9h',200],
      ['AhKh',200],['Td8d',150],['8c8s',100],['5h5c',150],['',20]]}
  };
  const input=key=>key==='board'?$('board'):$('hand-'+key);
  const count=()=>Number($('count').value);
  const all=()=>Array.from({length:count()},(_,i)=>i);
  const folded=i=>$('fold-'+i).checked;
  const name=i=>(i+1)+' 号';
  const cap=key=>key==='board'?5:2;
  const validLength=(key,n)=>key==='board'?[0,3,4,5].includes(n):n===2;
  const seatTag=(i,button)=>name(i)+(i===button?' · 庄':'');
  const fmt=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
  const chips=n=>n!==0&&Math.abs(n)<.005?(n<0?'＞−0.005':'＜0.005'):fmt.format(n);
  const signed=n=>(n>0?'+':'')+chips(n);
  const percent=n=>n===null?'—':n>0&&n<.00005?'＜0.01%':n<1&&n>.99995?'＞99.99%':fmt.format(100*n)+'%';
  const tint=n=>n>0?'sd-up':n<0?'sd-down':'';
  const face=c=>(c[0]==='T'?'10':c[0])+glyph[c[1]];
  const card=c=>'<span class="sd-card sd-'+c[1]+'">'+face(c)+'</span>';
  const empty='<span class="sd-card sd-empty">＋</span>';
  const slots=(cards,size)=>cards.map(card).join('')+empty.repeat(size-cards.length);
  function parse(value){
    let text=value.trim().replace(/[\s,，/]+/g,'').replace(/10/g,'T').toUpperCase();
    for(const s of suits)text=text.replaceAll(glyph[s],s.toUpperCase());
    if(!/^(?:[2-9TJQKA][SHDC])*$/.test(text))return null;
    return (text.match(/../g)||[]).map(c=>c[0]+c[1].toLowerCase());
  }
  function preview(key){
    const cards=parse(input(key).value);
    const b=key==='board'?$('board-pick'):$('pick-'+key);
    b.innerHTML=b.disabled?'已弃牌':cards&&cards.length<=cap(key)?slots(cards,cap(key)):'重新选牌';
  }
  // Keep edits in the form when temporarily reducing the seat count.
  function setup(){
    for(let i=0;i<9;i++){
      const row=document.createElement('div');
      row.className='sd-row';row.id='sd-player-'+i;
      row.innerHTML='<b>'+name(i)+'</b><div class="sd-hand">'+
        '<button type="button" id="sd-pick-'+i+'" data-sd-pick="'+i+'" aria-label="选择'+name(i)+'底牌"></button>'+
        '<input id="sd-hand-'+i+'" aria-label="'+name(i)+'底牌" autocomplete="off" maxlength="12" spellcheck="false" placeholder="AsKd"></div>'+
        '<label class="sd-stake"><span>总投入</span><input id="sd-paid-'+i+'" type="number" min="0" max="9007199254740991" inputmode="numeric" aria-label="'+name(i)+'总投入"></label>'+
        '<label class="sd-fold"><input type="checkbox" id="sd-fold-'+i+'" aria-label="'+name(i)+'弃牌"></label>';
      $('players').append(row);
      input(i).oninput=()=>preview(i);
      $('paid-'+i).oninput=()=>row.classList.toggle('sd-long',$('paid-'+i).value.length>7);
      $('fold-'+i).onchange=()=>updateSeat(i);
      if(i)$('count').add(new Option((i+1)+' 人',String(i+1)));
    }
    $('board').oninput=()=>preview('board');
  }
  function updateSeat(i){
    const dead=folded(i);
    input(i).disabled=$('pick-'+i).disabled=dead;
    $('player-'+i).classList.toggle('sd-folded',dead);
    preview(i);
  }
  function resize(){
    const b=Number($('button').value)||0;
    $('button').replaceChildren(...all().map(i=>new Option(name(i),String(i))));
    $('button').value=String(b<count()?b:0);
    for(let i=0;i<9;i++)$('player-'+i).hidden=i>=count();
  }
  function rakeTitle(){
    const rate=Number($('rate').value);
    $('charge-label').textContent='抽水设置 · '+(rate?rate+'% · 封顶 '+($('cap').value||'—'):'不抽水');
  }
  function load(key){
    const {board,seats}=examples[key];
    $('example').value=key;
    $('count').value=String(seats.length);
    $('board').value=board;preview('board');
    resize();$('button').value='0';
    $('rate').value=$('cap').value='0';$('charge').open=false;rakeTitle();
    for(let i=0;i<9;i++){
      const row=seats[i];
      input(i).value=row?.[0]||'';
      $('paid-'+i).value=String(row?.[1]??100);
      $('paid-'+i).oninput();
      $('fold-'+i).checked=!!row&&!row[0];
      updateSeat(i);
    }
  }

  function deck(){
    return suits.map(s=>'<div class="sd-suit">'+ranks.map(r=>{
      const c=r+s;
      return '<button type="button" class="sd-'+s+'" data-sd-card="'+c+'">'+face(c)+'</button>';
    }).join('')+'</div>').join('');
  }
  let target,picks,blocked;
  function paintDeck(){
    $('picked').innerHTML=slots(picks,cap(target));
    for(const b of $('deck').querySelectorAll('button')){
      const c=b.dataset.sdCard,selected=picks.includes(c);
      b.disabled=blocked.has(c)||(!selected&&picks.length===cap(target));
      b.setAttribute('aria-pressed',selected);
    }
    $('apply').disabled=!validLength(target,picks.length);
    $('picker-help').textContent=(target==='board'?'选 3 至 5 张，翻前留空。':'选两张底牌。')+'再次点选可移除，灰色牌不可选。';
  }
  function choose(key){
    target=key;
    const fields=['board',...all().filter(i=>!folded(i))];
    blocked=new Set(fields.filter(k=>k!==key).flatMap(k=>parse(input(k).value)||[]));
    picks=[...new Set(parse(input(key).value)||[])].filter(c=>!blocked.has(c)).slice(0,cap(key));
    $('picker-title').textContent=target==='board'?'选择公共牌':'选择'+name(target)+'底牌';
    paintDeck();picker.showModal();picker.scrollTop=0;
  }
  $('deck').innerHTML=deck();
  $('deck').onclick=e=>{
    const c=e.target.dataset.sdCard;
    if(!c||e.target.disabled)return;
    if(picks.includes(c))picks.splice(picks.indexOf(c),1);
    else picks.push(c);
    paintDeck();
  };
  $('clear').onclick=()=>{picks=[];paintDeck();};
  $('cancel').onclick=()=>picker.close();
  $('apply').onclick=()=>{
    input(target).value=picks.join(target==='board'?' ':'');
    preview(target);picker.close();edited();
  };
  form.onclick=e=>{
    const b=e.target.closest('[data-sd-pick]');
    if(b&&!b.disabled)choose(b.dataset.sdPick==='board'?'board':Number(b.dataset.sdPick));
  };

  function read(){
    const seen=new Map();
    const fail=(el,message)=>{
      if(el.closest('details'))$('charge').open=true;
      el.setAttribute('aria-invalid','true');
      el.focus();
      throw Error(message);
    };
    const cards=key=>{
      const el=input(key),label=key==='board'?'公共牌':name(key)+'底牌',list=parse(el.value);
      if(!list||!validLength(key,list.length))fail(el,key==='board'?'公共牌请填 3、4 或 5 张，翻前留空。':
        label+'请填两张，例如 AsKd。底牌未知的在局玩家请改用「多人胜率」。');
      for(const c of list){
        if(seen.has(c))fail(el,face(c)+' 重复出现在'+seen.get(c)+'和'+label+'。');
        seen.set(c,label);
      }
      return list;
    };
    const integer=(el,min,max,message)=>{
      const n=el.valueAsNumber;
      if(!Number.isSafeInteger(n)||n<min||n>max)fail(el,message);
      return n;
    };
    const board=cards('board');
    const seats=all().map(i=>({
      cards:folded(i)?[]:cards(i),
      paid:integer($('paid-'+i),folded(i)?0:1,Number.MAX_SAFE_INTEGER,
        name(i)+'总投入请填'+(folded(i)?'非负整数':'正整数')+'，单席与全桌上限为 9,007,199,254,740,991。')
    }));
    if(seats.filter(s=>s.cards.length).length<2)throw Error('至少保留两位未弃牌的玩家。');
    if(!Number.isSafeInteger(seats.reduce((sum,s)=>sum+s.paid,0)))throw Error('全桌总投入超出 9,007,199,254,740,991 筹码。');
    const [high,runner]=seats.slice().sort((a,b)=>b.paid-a.paid);
    const returned=high.paid-runner.paid,index=seats.indexOf(high);
    if(!seats.some(s=>s.paid===high.paid&&s.cards.length))throw Error('最高投入的玩家全部弃牌。请核对投入和弃牌状态。');
    high.paid=runner.paid;
    const rate=$('rate').valueAsNumber,bps=Math.round(rate*100);
    if(!Number.isFinite(rate)||rate<0||rate>100||Math.abs(rate*100-bps)>1e-7)
      fail($('rate'),'抽水比例为 0 至 100%，最多两位小数。');
    const limit=integer($('cap'),bps?1:0,1e9,'抽水封顶请填不超过 10 亿的整数，抽水时须大于 0。');
    return {request:{board,seats,button:Number($('button').value),rake_bps:bps,rake_cap:limit},returned,index};
  }
  function verify(result,q){
    const size=q.seats.length,used=new Set([...q.board,...q.seats.flatMap(s=>s.cards)]);
    const pot=q.seats.reduce((v,s)=>v+s.paid,0);
    const total=list=>list.reduce((v,n)=>v+n,0);
    const close=(a,b)=>Math.abs(a-b)<=Math.max(1e-7,pot*Number.EPSILON*16);
    const rate=n=>Number.isFinite(n)&&n>=0&&n<=1;
    const amount=n=>Number.isFinite(n)&&n>=0;
    const rows=a=>Array.isArray(a)&&a.length===size;
    const reject=()=>{throw Error('返回的牌面、底池或分配数据不完整。请重新计算。');};
    const left=52-used.size,need=5-q.board.length;
    let boards=1;
    for(let i=1;i<=need;i++)boards=boards*(left-i+1)/i;
    if(!result||result.boards!==boards||result.pot!==pot||!Number.isSafeInteger(result.rake)||
      result.rake<0||result.rake>pot||!rows(result.seats)||!Array.isArray(result.pots)||
      !result.pots.length||result.pots.length>size||!Array.isArray(result.next))reject();
    for(const p of result.pots){
      if(!p||!Number.isSafeInteger(p.gross)||p.gross<=0||!Number.isSafeInteger(p.rake)||p.rake<0||p.rake>p.gross||
        !Array.isArray(p.eligible)||!p.eligible.length||!p.eligible.every(i=>Number.isInteger(i)&&q.seats[i]?.cards.length)||
        !rows(p.seats)||!p.seats.every(s=>rate(s?.win)&&rate(s.tie)&&rate(s.share)&&amount(s.payout))||
        !close(total(p.seats.map(s=>s.payout)),p.gross-p.rake)||
        Math.abs(total(p.seats.map(s=>s.share))-1)>1e-8)reject();
    }
    const distributable=pot-result.rake;
    if(total(result.pots.map(p=>p.gross))!==pot||total(result.pots.map(p=>p.rake))!==result.rake||
      !result.seats.every((s,i)=>amount(s?.payout)&&rate(s.cash)&&rate(s.scoop)&&Number.isFinite(s.net)&&
        close(s.net,s.payout-q.seats[i].paid)&&close(s.payout,total(result.pots.map(p=>p.seats[i].payout)))))reject();
    if(result.next.length!==([1,2].includes(need)?left:0))reject();
    for(const step of result.next){
      if(!pack.includes(step?.card)||used.has(step.card)||step.boards!==(need===2?left-1:1)||
        !rows(step.payouts)||!step.payouts.every(amount)||!close(total(step.payouts),distributable))reject();
      used.add(step.card);
    }
  }

  let pageActive=false,started=false,pending=null,current=null,previous=[],perspective=null;
  const street=length=>({0:'翻前',3:'翻牌',4:'转牌',5:'河牌'})[length];
  const calcLabel='计算摊牌权益';
  function render(){
    const {request:q,result:r,returned,index}=current;
    const netPot=r.pot-r.rake;
    out.classList.toggle('sd-large',r.pot>=100000);
    // Fractional shares are theoretical. Rounding an odd chip to the next
    // winner changes the payout but must never alter a seat's hand equity.
    const weighted=i=>netPot?r.pots.reduce((v,p)=>v+p.seats[i].share*(p.gross-p.rake),0)/netPot:null;
    const person=i=>'<span class="sd-person">'+seatTag(i,q.button)+
      '<span class="sd-cards">'+(q.seats[i].cards.map(card).join('')||'弃牌')+'</span></span>';
    const summary=r.seats.map((s,i)=>{
      const share=weighted(i);
      return `<div class="sd-value" data-sd-seat="${i}">${person(i)}
        <span class="sd-share" data-sd-share>${percent(share)}<i style="width:${(share||0)*100}%"></i></span>
        <span data-sd-payout>${chips(s.payout)}</span><strong class="${tint(s.net)}" data-sd-net>${signed(s.net)}</strong>
      </div>`;
    }).join('');
    const pots=r.pots.map((p,j)=>`<details class="sd-pool" data-sd-pot="${j}">
      <summary>${j?'边池 '+j:'主池'} · ${chips(p.gross-p.rake)} 筹码　<small>${p.eligible.map(i=>i+1).join('、')} 号可争</small></summary>
      <small>扣费前 ${chips(p.gross)} · 抽水 ${chips(p.rake)}</small>
      <div class="sd-breakdown sd-head"><span>座位</span><span>独赢</span><span>并列</span><span>权益</span><span>到账</span></div>
      ${p.eligible.map(i=>{
        const s=p.seats[i];
        return `<div class="sd-breakdown" data-sd-eligible="${i}"><span>${name(i)}</span><span>${percent(s.win)}</span>
          <span>${percent(s.tie)}</span><span>${percent(s.share)}</span><span>${chips(s.payout)}</span></div>`;
      }).join('')}</details>`).join('');
    out.innerHTML=`<div class="sd-line"><div class="sd-public sd-cards">${q.board.map(card).join('')||'<b>翻前全压</b>'}</div>
      ${previous.length?'<button id="sd-back">返回'+street(q.board.length-1)+'</button>':''}
      <small>精确枚举 ${chips(r.boards)} 种牌面</small></div>
      <div class="sd-line sd-total"><h2>可分配 ${chips(netPot)}</h2><span>总底池 ${chips(r.pot)} · 抽水 ${chips(r.rake)}</span></div>
      ${returned?`<p id="sd-refund">${name(index)} 退回未跟注的 ${chips(returned)}，有效投入 ${chips(q.seats[index].paid)}。到账不含退回额。</p>`:''}
      <div class="sd-value sd-head"><span>座位</span><span>总权益</span><span>平均到账</span><span>平均净收益</span></div>
      ${summary}
      <p class="sd-note">总权益按各池扣费后金额加权，平分按份额计。到账含零头筹码，净收益已扣有效投入。${!netPot?'抽水后没有可分配筹码，总权益不适用。':''}</p>
      <div class="sd-pools">${pots}</div>
      <details><summary>获奖与独赢全池概率</summary>
        <small>获奖指实际分得筹码，独赢全池要求独自赢下每个有剩余筹码的池。</small>
        ${r.seats.map((s,i)=>`<div class="sd-line"><span>${name(i)}</span><span>获奖 ${percent(s.cash)}</span><span>独赢全池 ${percent(s.scoop)}</span></div>`).join('')}
      </details>
      ${r.next.length?`<section id="sd-runout">
        <div class="sd-line"><h3>如果${street(q.board.length+1)}是…</h3>
          <select id="sd-view" aria-label="选择到账变化视角">${q.seats.map((s,i)=>s.cards.length?'<option value="'+i+'">'+name(i)+' 的变化</option>':'').join('')}</select></div>
        <p>点牌比较每席到账。<span class="sd-up">＋ 增加</span>　<span class="sd-down">− 减少</span></p>
        <div id="sd-next">${deck()}</div>
        <div id="sd-compare" hidden></div>
      </section>`:q.board.length?'':'<p class="sd-note">输入三张翻牌，可继续比较每一张转牌的影响。</p>'}
      <button id="sd-export" class="plain">导出本次计算 JSON ↓</button>`;
    out.hidden=false;
    $('status').textContent='';
    if($('back'))$('back').onclick=()=>{
      stop();
      current=previous.pop();
      $('board').value=current.request.board.join(' ');preview('board');
      message('');render();
    };
    $('export').onclick=()=>{
      const a=document.createElement('a');
      a.download='pokerlab-showdown.json';
      a.href=URL.createObjectURL(new Blob([JSON.stringify(current,null,2)],{type:'application/json'}));
      a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500);
    };
    if(r.next.length)runout(r,q);
  }
  function runout(r,q){
    const steps=new Map(r.next.map(step=>[step.card,step]));
    let selected='';
    const change=(step,i)=>step.payouts[i]-r.seats[i].payout;
    function paint(){
      const seat=Number($('view').value);
      for(const btn of $('next').querySelectorAll('[data-sd-card]')){
        const c=btn.dataset.sdCard,step=steps.get(c);
        btn.disabled=!step;
        btn.setAttribute('aria-pressed',c===selected);
        if(!step)continue;
        const diff=change(step,seat);
        btn.dataset.diff=diff>0?'up':diff<0?'down':'same';
        btn.title=face(c)+' · '+name(seat)+' 到账变化 '+signed(diff);
        btn.setAttribute('aria-label',btn.title);
      }
    }
    if(perspective!==null)$('view').value=perspective;
    $('view').onchange=()=>{perspective=$('view').value;paint();};
    paint();
    $('next').onclick=e=>{
      const step=steps.get(e.target.dataset.sdCard);
      if(!step||pending)return;
      selected=step.card;paint();
      const box=$('compare');
      box.hidden=false;
      box.innerHTML=`<div class="sd-line"><div class="sd-cards">${q.board.concat(selected).map(card).join('')}</div>
        <small>${chips(step.boards)} 种牌面</small></div>
        <div class="sd-diff sd-head"><span>座位</span><span>原到账</span><span>新到账</span><span>变化</span></div>
        ${r.seats.map((s,i)=>`<div class="sd-diff" data-sd-diff="${i}"><span>${name(i)}</span><span>${chips(s.payout)}</span>
          <span>${chips(step.payouts[i])}</span><b class="${tint(change(step,i))}">${signed(change(step,i))}</b></div>`).join('')}
        ${r.pot>2**40?'<small>超大底池中细小到账变化可能被舍入，带入下一街查看净收益。</small>':''}
        <button id="sd-advance">带入${street(q.board.length+1)} ${face(selected)}，查看权益与分池 →</button>
        <p id="sd-error" role="alert"></p>`;
      $('advance').onclick=()=>calculate(selected);
      box.scrollIntoView({block:'nearest'});
    };
  }
  function message(text){
    $('message').textContent=text;
    $('message').hidden=!text;
  }
  function stop(){
    pending?.abort();
    pending=null;
    $('go').textContent=calcLabel;
    $('status').textContent='';
    if($('advance')){
      $('advance').disabled=false;
      $('error').textContent='';
    }
  }
  function clear(){
    stop();current=null;previous=[];perspective=null;
    out.replaceChildren();out.hidden=true;
    message('');
    for(const el of form.querySelectorAll('[aria-invalid]'))el.removeAttribute('aria-invalid');
  }
  function edited(){
    clear();rakeTitle();
    $('example').value='';
    $('status').textContent='设置已更新。点「计算摊牌权益」查看结果。';
  }
  async function calculate(extra=null,focus=true){
    if(!pageActive)return;
    if(extra)stop();
    else clear();
    let data;
    try{
      data=read();
      if(extra)data.request.board.push(extra);
    }catch(e){message(e.message);return;}
    const operation=new AbortController();
    pending=operation;
    const busy=extra?'正在核对下一街的分池…':'正在枚举公共牌…';
    $('go').textContent='停止等待';
    if(extra){$('advance').disabled=true;$('error').textContent=busy;}
    else $('status').textContent=busy;
    const timer=setTimeout(()=>operation.abort(),60000);
    try{
      const ok=await window.riverAccount.ready;
      if(operation!==pending)return;
      if(!ok||!window.riverAccount.canStudy)throw Error('请使用有研究权限的账号登录。');
      const response=await fetch('/api/study/showdown',{method:'POST',cache:'no-store',redirect:'error',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(data.request),signal:operation.signal});
      const result=await response.json().catch(()=>null);
      if(operation!==pending)return;
      if(!response.ok)throw Error(({401:'请先登录。',403:'此账号没有研究权限。',404:'当前服务不支持精确摊牌计算。',
        429:'计算请求较多，请稍后再试。'})[response.status]||result?.error||'计算失败，请稍后重试。');
      verify(result,data.request);
      if(extra){
        previous.push(current);
        $('board').value=data.request.board.join(' ');preview('board');
      }
      current={...data,result};
      render();
      if(focus&&($('output').getBoundingClientRect().top<0||window.innerWidth<=930))$('output').scrollIntoView({block:'start'});
    }catch(e){
      if(operation!==pending)return;
      const text=operation.signal.aborted?'等待超时，请重试。':e instanceof TypeError?'未能连接计算服务，请检查网络后重试。':e.message;
      $('status').textContent='';
      if(extra)$('error').textContent=text+' 已保留当前牌面。';
      else message(text);
    }finally{
      clearTimeout(timer);
      if(operation===pending){
        pending=null;
        $('go').textContent=calcLabel;
        if($('advance'))$('advance').disabled=false;
      }
    }
  }
  setup();
  load('side');
  $('count').onchange=resize;
  $('example').onchange=e=>{load(e.target.value);calculate();};
  form.oninput=edited;
  form.onsubmit=e=>{
    e.preventDefault();
    if(pending){stop();message('已停止等待，可重新计算。');}
    else calculate();
  };
  window.addEventListener('pokerlab-account-reset',()=>{
    if(picker.open)picker.close();
    clear();load('side');started=false;
  });
  return {show(active){
    pageActive=active;
    if(!active){
      if(picker.open)picker.close();
      if(pending){stop();message('上次读取已中止，请重新计算。');}
    }else if(!started){
      started=true;calculate(null,false);
    }
  }};
})();
