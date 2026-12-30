'use strict';
// A player who checks when free and folds to every later price cannot
// lose more from here than the new chips committed by this action.
// This is a grading guard only. Neither EV nor a paired error is adjusted.
function continuationConflict(position,pick,top,foldIndex){
  const hero=position.seats[position.actor];
  const cost=pick.action==='call'?position.legal.call_add:pick.action==='raise_to'?pick.to-hero.bet:
    pick.action==='check'?0:null;
  if(cost===null||cost>=hero.stack||pick.ev>=-cost-1e-8)return null;
  // Fold is the constant zero. In the BB with a free check, the maximum
  // shift in a leave-one-out mean is at most one sample standard error.
  const low=foldIndex>=0?top.difference_loo[foldIndex][0]:top.ev-top.se;
  if(top.ev+cost>3*top.se&&low+cost>0)return null;
  return cost;
}

function clearlyAhead(a,b,j){
  return a.ev-b.ev>3*a.difference_se[j]&&a.difference_loo[j][0]>0;
}
// Require the *same* alternative to beat this action in every run. A
// changing winner cannot supply a composite counterfactual. Use the highest
// three-fit mean only to choose which successful comparison to show.
function stableAlternatives(position,runs){
  const fold=runs[0].findIndex(a=>a.action==='fold');
  const totals=runs[0].map((_,k)=>runs[0][k].ev+runs[1][k].ev+runs[2][k].ev);
  return runs[0].map((_,j)=>totals.reduce((best,v,k)=>{
    if(k===j||best!==null&&v<=totals[best])return best;
    return runs.every(rows=>clearlyAhead(rows[k],rows[j],j)&&
      continuationConflict(position,rows[j],rows[k],fold)===null)?k:best;
  },null));
}

(async()=>{
  const $=el, stage=$('pf-view'), prompt=$('pf-prompt'), editor=$('pf-editor'), chart=$('pf-chart');
  const ranks='AKQJT98765432',suits='shdc',symbols={s:'♠',h:'♥',d:'♦',c:'♣'};
  const deck=[...suits].flatMap(s=>[...ranks].map(r=>r+s));
  const labels=['UTG','UTG+1','MP','LJ','HJ','CO','BTN','SB','BB'];
  const seats=n=>n===2?['SB','BB']:labels.slice(-n);
  const spotNames={open:'首个入池',face:'面对首加注',three:'面对再加注',flat:'加注后有人跟',limp:'面对平跟',shove:'面对全压',push:'小盲先行动',defend:'大盲面对全压',library:'策略库局面'};
  const names={fold:'弃牌',call:'跟注',check:'过牌',raise_to:'加注到',all_in:'全压'};
  const decimal=(x,k=3)=>Number(x.toFixed(k)).toLocaleString('en-US',{maximumFractionDigits:k});
  const precisionBB=(x,bb)=>decimal(x/bb,Math.abs(x/bb)<.0005?6:3);
  const pc=p=>p==null?'—':p>0&&p<.0001?'<0.01%':p<1&&p>.9999?'>99.99%':decimal(100*p,2)+'%';
  const combo=h=>[h.slice(0,2),h.slice(2)];
  const handLabel=h=>{
    const [a,b]=combo(h).sort((x,y)=>ranks.indexOf(x[0])-ranks.indexOf(y[0]));
    return a[0]+b[0]+(a[0]===b[0]?'':a[1]===b[1]?'s':'o');
  };
  const draw=()=>{
    const i=Math.floor(Math.random()*52),j=Math.floor(Math.random()*51);
    return deck[i]+deck[j>=i?j+1:j];
  };
  const seed=()=>crypto.getRandomValues(new Uint32Array(1))[0];
  const move=(action,to=0)=>({action,to});
  const same=(a,b)=>a.action===b.action&&a.to===b.to;
  const jam=c=>c.spot==='push'||c.spot==='defend';
  const mode=c=>jam(c)?'jam':'cash';
  const cash={n:6,sb:1,bb:2,ante:0,buy:200,spot:'face',actor:3,rival:1,open:5,three:16};
  const heads={...cash,n:2,buy:20,actor:0,rival:1,spot:'push'};
  const presets={cash, jam:heads};
  let lastManual=cash;
  const policySeed=t=>t.c.library?.training_seed??t.s;
  // Preparation and the conditional draw must never carry a training seed.
  const training=c=>c.library?{training_seed:c.library.training_seed}:{};
  function policyNote(t,model,first=false){
    const hit=model?.policy_source==='library';
    if(!hit&&!t.c.library)return '';
    return '<span class="pf-policy" data-policy="'+(hit?'library':'live')+'">'+
      (first?'首次 · ':'')+(hit?'复用策略库训练':'现场训练')+' · EV 独立估算</span>';
  }
  const slots=(n,spot)=>{
    const ids=Array.from({length:n},(_,i)=>i);
    if(spot==='push')return [0];
    if(spot==='defend')return [1];
    if(spot==='flat')return ids.slice(2);
    return spot==='open'||spot==='three'?ids.slice(0,-1):ids.slice(1);
  };
  const rivals=(n,spot,hero)=>{
    if(['push','defend','open'].includes(spot))return [];
    return Array.from({length:n},(_,i)=>i).filter(i=>spot==='three'?i>hero:i<hero-(spot==='flat'?1:0));
  };
  function line(c){
    if(c.library)return c.library.history;
    const first=c.spot==='open'||c.spot==='three'||c.spot==='push'?c.actor:c.spot==='defend'?0:c.rival;
    const moves=Array.from({length:first},()=>move('fold'));
    if(c.spot==='open'||c.spot==='push')return moves;
    if(c.spot==='defend')return [move('all_in')];
    moves.push(c.spot==='limp'?move('call'):c.spot==='shove'?move('all_in'):move('raise_to',c.open));
    if(c.spot==='three'){
      for(let i=c.actor+1;i<c.n;i++)moves.push(i===c.rival?move('raise_to',c.three):move('fold'));
    } else {
      for(let i=first+1;i<c.actor;i++)moves.push(i===c.actor-1&&c.spot==='flat'?move('call'):move('fold'));
    }
    return moves;
  }
  function message(c){
    const pos=seats(c.n),h=pos[c.actor],other=pos[c.rival],amount=n=>money(n,c.bb);
    if(c.library)return publicLine(c,amount)+'，轮到 '+h+' 行动';
    switch(c.spot){
      case 'open':return '前面无人入池，轮到 '+h+' 行动';
      case 'limp':return other+' 平跟，轮到 '+h+' 行动';
      case 'face':return other+' 加注到 '+amount(c.open)+'，轮到 '+h+' 行动';
      case 'flat':return other+' 加到 '+amount(c.open)+'，'+pos[c.actor-1]+' 跟注';
      case 'three':return h+' 加到 '+amount(c.open)+'，'+other+' 再加到 '+amount(c.three);
      case 'push':return '小盲先行动，只能全压或弃牌';
      case 'defend':return '小盲已全压，大盲只能跟注或弃牌';
      default:return other+' 全压，轮到 '+h+' 行动';
    }
  }
  function request(c,hero,s){
    return {players:c.n,sb:c.sb,bb:c.bb,ante:c.ante,...(c.stacks?{stacks:c.stacks}:{buy_in:c.buy}),
      hero,history:line(c),seed:s,...(c.include?{include_to:c.include}:{}),...(c.second?{second_to:c.second}:{})};
  }
  // Library sizes belong to the original question. A free-form wager
  // changes the fitted strategy but shouldn't discard that comparison.
  function withWager(t,to){
    const c=t.c;
    if(!to||t.data.choices.some(x=>x.action==='raise_to'&&x.to===to))return c;
    return c.library?.fixed?{...c,include:c.library.fixed,second:to}:{...c,include:to};
  }
  // Keep wire indices for choices, paired errors and counterfactual flows.
  // A custom raise may be appended after all-in by the solver.
  const actionOrder=rows=>{
    const rank={fold:0,check:1,call:1,raise_to:2,all_in:3};
    return rows.map((_,i)=>i).sort((i,j)=>rank[rows[i].action]-rank[rows[j].action]||rows[i].to-rows[j].to);
  };
  const displayRows=(rows,render)=>actionOrder(rows).map(i=>render(rows[i],i));
  const pbtn=(label,cls,data)=>'<button '+data+' class="'+cls+'">'+label+'</button>';
  let frequencyMode=new URLSearchParams(location.search).get('mode')==='frequency';
  let current,serial=0,controller,busy=false;
  function bar(){
    $('pf-library').hidden=jam(current.c);
    document.querySelectorAll('[data-game]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.game===mode(current.c)));
  }
  const output=async(kind,q,signal)=>{
    const response=await fetch('/api/study/'+kind,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(q),signal});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw Error(typeof data.error==='string'?data.error:'暂时无法计算，请重试');
    return data;
  };
  function start(){
    if(current?.result?.precision)closePrecision(current);
    if(current?.result?.checks){
      cancelReview(current);
      // A rejected edit leaves the previous answer visible.
      reviewPanel(current);
    }
    controller?.abort();
    controller=new AbortController();
    busy=true;
    return {id:++serial,signal:controller.signal};
  }
  let historyOwner;
  const ownsHistory=()=>window.riverAccount.canStudy&&window.riverAccount.username===historyOwner;
  // The deal seed alone is not a question ID. A new wager changes the
  // counterfactual menu, even if the hole cards and public line match.
  const questionKey=t=>JSON.stringify([mode(t.c),t.c.actor,request(t.c,t.hero,t.s),policySeed(t)]);
  const sameQuestion=(x,y)=>questionKey(x)===questionKey(y);
  const validDeal=d=>d&&d.c&&typeof d.c.spot==='string'&&Object.hasOwn(spotNames,d.c.spot)&&
    Number.isSafeInteger(d.s)&&d.s>=0&&Number.isInteger(d.c.n)&&d.c.n>=2&&d.c.n<=9&&
    typeof d.hero==='string'&&/^(?:[2-9TJQKA][shdc]){2}$/.test(d.hero)&&d.hero.slice(0,2)!==d.hero.slice(2)&&
    ['actor','rival','open','three','sb','bb','buy','ante'].every(k=>Number.isSafeInteger(d.c[k]))&&
    d.c.actor>=0&&d.c.actor<d.c.n&&d.c.rival>=0&&d.c.rival<d.c.n&&
    ['include','second'].every(k=>d.c[k]==null||Number.isSafeInteger(d.c[k])&&d.c[k]>0)&&
    (d.c.stacks==null||Array.isArray(d.c.stacks)&&d.c.stacks.length===d.c.n&&d.c.stacks.every(v=>Number.isSafeInteger(v)&&v>0))&&
    (d.c.spot==='library'?validLibrary(d.c)&&d.c.library.history.length<=256:!d.c.library);
  const validNote=d=>validDeal(d)&&!jam(d.c)&&[quickCount,fullCount,'robust','branch'].includes(d.count)&&
    Array.isArray(d.choices)&&d.choices.length>=2&&d.choices.length<=12&&
    d.choices.every(a=>a&&typeof a.action==='string'&&Object.hasOwn(names,a.action)&&
      Number.isSafeInteger(a.to)&&(a.action==='raise_to'?a.to>0:a.to===0))&&
    d.selected&&d.choices.some(a=>same(a,d.selected));
  const sameMenu=(d,choices)=>Array.isArray(choices)&&choices.length===d.choices.length&&choices.every((a,i)=>a&&same(a,d.choices[i]));
  const notebook=()=>historyData.cash.saved||[];
  const findNote=t=>notebook().find(v=>sameQuestion(v,t));
  const removeNote=note=>{
    if(!ownsHistory())return;
    historyData.cash.saved=notebook().filter(d=>d!==note);
    save();counters();
    if(current?.result?.precision)precisionPanel(current);
  };
  function listNotes(){
    const list=$('pf-notes'),dialog=$('pf-notebook');
    list.replaceChildren();
    if(!ownsHistory()||!notebook().length){dialog.close();return;}
    for(const d of [...notebook()].reverse()){
      const {c}=d;
      const row=document.createElement('li'),play=document.createElement('button'),remove=document.createElement('button');
      const faces=combo(d.hero).map(s=>s[0]+symbols[s[1]]).join(' ');
      const title=faces+' · '+identity(d)+' · '+c.n+' 人 · '+inBigBlinds(c.stacks?.[c.actor]??c.buy,c.bb);
      play.innerHTML='<b>'+esc(title)+'</b><span>'+esc(message(c))+'</span><small>'+
        (d.count==='branch'?'两种应对模型':d.count==='robust'?'三种后续打法':'单手精算 · '+fmt(d.count)+' 组')+'　重新作答 →</small>';
      play.onclick=()=>{
        dialog.close();
        if(ownsHistory()&&!busy)deal(c,d.hero,d.s,false,false,true,seed(),d);
      };
      remove.textContent='移除';remove.setAttribute('aria-label','移除 '+title);
      remove.onclick=()=>{removeNote(d);listNotes();};
      row.append(play,remove);list.append(row);
    }
    if(!dialog.open)dialog.showModal();
  }
  const stateKey=(v=3)=> 'pokerlab.preflop.v'+v+'.'+JSON.stringify(window.riverAccount.username);
  const empty=()=>({count:0,conflicts:0,close:0,loss:0,misses:[]});
  let historyData={cash:empty(),jam:empty()},persisted=true,lastSnapshot=null,historyConflict=false;
  const validTotals=v=>v&&['count','close','conflicts'].every(k=>Number.isSafeInteger(v[k])&&v[k]>=0)&&
    v.close+v.conflicts<=v.count&&Number.isFinite(v.loss)&&v.loss>=0;
  const clearCount=v=>v.count-v.conflicts-v.close;
  function load(){
    historyOwner=window.riverAccount.username;
    try{
      const newest=localStorage.getItem(stateKey());
      lastSnapshot=newest;
      const previous=newest??localStorage.getItem(stateKey(2));
      const saved=JSON.parse(previous??localStorage.getItem(stateKey(1)));
      if(saved&&['cash','jam'].every(k=>validTotals(saved[k])&&Array.isArray(saved[k].misses)&&saved[k].misses.every(validDeal))){
        const stats=saved.cash;
        // Old totals pool close hands with clear hands. Keep the original
        // summary if its loss cannot be split, plus every saved question.
        // v1 predates the current cash-game evaluator.
        if(!newest&&stats.count&&(!previous||stats.close)){
          const {count,conflicts,close,loss}=stats;
          stats.legacy={count,conflicts,close,loss};
          stats.loss=0;
        }
        if(stats.legacy&&(!validTotals(stats.legacy)||clearCount(stats.legacy)>clearCount(stats)))return;
        if('saved' in stats)stats.saved=Array.isArray(stats.saved)?stats.saved.filter(validNote).slice(-60):[];
        historyData=saved;
        if(!newest)save();
      }
    }catch{persisted=false;}
  }
  function syncHistory(){
    if(!ownsHistory())return;
    try{
      if(localStorage.getItem(stateKey())===lastSnapshot)return;
    }catch{return;}
    const previous=historyData.cash;
    historyData={cash:empty(),jam:empty()};
    load();
    // A notebook or heads-up change does not invalidate an in-flight
    // cash review. A reset or a different cash score does.
    const score=({saved,...totals})=>JSON.stringify(totals);
    if(score(previous)===score(historyData.cash)){
      if(historyData.cash.saved)previous.saved=historyData.cash.saved;
      else delete previous.saved;
      historyData.cash=previous;
    }
    counters();
    if($('pf-notebook').open)listNotes();
    if(!busy&&current.result?.precision)precisionPanel(current);
  }
  function save(){
    if(!ownsHistory()){persisted=false;return;}
    try{
      // A different tab can write before its storage event reaches us.
      // Never replace a newer snapshot with stale answers or a stale list.
      if(localStorage.getItem(stateKey())!==lastSnapshot){
        historyConflict=true;syncHistory();return;
      }
      const raw=JSON.stringify(historyData);
      localStorage.setItem(stateKey(),raw);
      lastSnapshot=raw;persisted=true;historyConflict=false;
    }
    catch{persisted=false;}
  }
  function counters(){
    const k=mode(current.c),stats=historyData[k],old=stats.legacy;
    const graded=k==='jam'?stats.count-stats.conflicts:clearCount(stats)-(old?clearCount(old):0);
    $('pf-saved').hidden=k!=='cash'||!notebook().length||!ownsHistory();
    $('pf-saved').textContent='复练本 · '+notebook().length;
    $('pf-misses').textContent=(current.mix?'行动错题':'错题复练')+' · '+stats.misses.length;
    $('pf-misses').disabled=!stats.misses.length;
    $('pf-stats').innerHTML='<span>'+(k==='jam'?'双人全压':'常规桌')+' · 首答 <b>'+stats.count+'</b></span>'+
      '<span>平均'+(k==='jam'?'':'模拟 ')+'EV 差 <b>'+(graded?decimal(stats.loss/graded)+' BB':'—')+'</b>'+(k==='cash'?'（'+graded+' 题）':'')+'</span>'+
      (k==='jam'?'<span>近似混合 <b>'+stats.close+'</b></span>':
        '<span>未计分 <b>'+(stats.conflicts+stats.close)+'</b></span><span>其中难以区分 <b>'+stats.close+'</b></span>');
    if(k==='cash'&&old){
      const n=old.count-old.conflicts;
      $('pf-stats').insertAdjacentHTML('beforeend','<details id="pf-legacy"><summary>旧版记录 · '+old.count+' 题</summary>'+
        '<p>首答和错题已保留。旧版平均 EV 差 '+(n?decimal(old.loss/n)+' BB':'—')+'，共 '+n+' 题，其中难以区分 '+old.close+' 题。旧记录没有逐题差值，单独列出，未加入当前平均值。</p></details>');
    }
    if(current.mix){
      const f=stats.frequency;
      $('pf-stats').innerHTML='<span>频率首答 <b>'+(f?.count||0)+'</b></span>'+
        '<span>平均偏差 <b>'+(f?.count?decimal(f.error/f.count,2)+' 个百分点':'—')+'</b></span>'+
        '<span>平均 EV 差 <b>'+(f?.count?decimal(f.loss/f.count)+' BB':'—')+'</b></span>';
    }
    $('pf-storage').textContent=historyConflict?'另一页面刚更新了记录，本次更改未保存，请重试':
      persisted?'仅保存在此浏览器':'无法写入浏览器，记录仅保留至关闭';
  }
  function updateMiss(stats,t,result){
    const pending=stats.misses.filter(v=>!sameQuestion(v,t));
    // Inconclusive reviews cannot open a mistake or dismiss one. Keep the
    // original menu even if the retry tried a different amount.
    if(!result.correct&&(result.previousMiss||result.bad))
      pending.push(result.previousMiss||{c:t.c,s:t.s,hero:t.hero});
    stats.misses=pending.slice(-60);
    save();
  }
  function record(t,result){
    const stats=historyData[mode(t.c)];
    if(t.study)return;
    if(!t.counted&&!t.repeat){
      stats.count++;
      if(!result.conflict&&(jam(t.c)||!result.close))stats.loss+=result.loss/t.c.bb;
      stats.close+=+result.close;
      stats.conflicts=(stats.conflicts||0)+Number(!!result.conflict);
    }
    // A confirmed mistake on a retry still needs a way back into the
    // practice queue. Never rewrite the original answer's score.
    if(!t.counted||t.repeat||result.correct||result.previousMiss||result.bad)updateMiss(stats,t,result);
    t.counted=true;
    counters();
  }
  const identity=t=>seats(t.c.n)[t.c.actor];
  function table(t,pick=null,animate=false){
    const {c,data}=t,p=data.position;
    const titles=seats(c.n),events=[{kind:'small_blind',seat:c.n-2,amount:c.sb},{kind:'big_blind',seat:c.n-1,amount:c.bb}];
    const row=p.seats.map((s,i)=>({...s,name:titles[i],kind:'human',roster_index:i,cards:i===p.actor?combo(t.hero):[]}));
    const bets=row.map((_,i)=>i===c.n-1?c.bb:i===c.n-2?c.sb:0);
    t.q.history.forEach((a,k)=>{
      const i=data.actors[k],total=a.action==='raise_to'?a.to:a.action==='all_in'?(c.stacks?.[i]??c.buy)-c.ante:
        a.action==='call'?Math.min(Math.max(...bets),(c.stacks?.[i]??c.buy)-c.ante):bets[i];
      events.push({kind:a.action==='raise_to'||a.action==='all_in'?'raise':a.action,seat:i,amount:total-bets[i]});
      bets[i]=total;
    });
    let returned='';
    const hand={...p,bb:c.bb,button:Math.max(0,c.n-3),seats:row,events,review_paused:!!(t.mix&&t.result)};
    if(pick){
      const hero=row[p.actor],a=pick.action;
      const add=a==='call'?p.legal.call_add:a==='all_in'?hero.stack:a==='raise_to'?pick.to-hero.bet:0;
      hero.stack-=add;hero.bet+=add;hero.paid+=add;hand.pot+=add;
      if(!hero.stack)hero.state='all_in';
      if(a==='fold'){hero.state='folded';hero.cards=[];}
      events.push({kind:a==='raise_to'||a==='all_in'?'raise':a,seat:p.actor,amount:add});
      returned=refundUncalled(hand);
      hand.review_paused=true;
    }
    $('pf-stakes').textContent=c.n+' 人 · '+fmt(c.sb)+' / '+fmt(c.bb)+(c.ante?' · 前注 '+fmt(c.ante):'')+
      ' · 买入 '+fmt(c.stacks?.[p.actor]??c.buy);
    $('pf-unit').setAttribute('aria-pressed',tableSettings.bb);
    $('pf-line').textContent=pick?'你的选择 · '+name(t,pick)+' · 决策前底池 '+money(p.pot,c.bb)+returned:message(c);
    stage.hidden=false;
    showTable(row,hand,c.actor,stage,animate);
  }
  function name(t,a,chips=false){
    const p=t.data.position,s=p.seats[p.actor],amount=n=>chips?fmt(n)+' 筹码':money(n,t.c.bb);
    return a.action==='raise_to'?'加注到 '+amount(a.to):a.action==='all_in'?(s.bet?'全压至 ':'全压 ')+amount(s.bet+s.stack):
      a.action==='call'?'跟注 '+amount(p.legal.call_add):names[a.action];
  }
  let recent;
  // Block the same visible spot during a blind repeat, even with new
  // training seeds. Store no solver responses or opponent hole cards.
  const spotID=t=>JSON.stringify([t.hero,t.c.actor,t.c.n,t.c.sb,t.c.bb,t.c.ante,t.c.stacks??t.c.buy,t.q.history]);
  function decision(t,r){
    const {c}=t,p=t.data.position,review=r.verified;
    const exact=jam(c);
    const labels=seats(c.n);
    const context=[c.sb+' / '+c.bb+(c.ante?' 前注 '+c.ante:''),message(c),
      p.seats.map((s,i)=>labels[i]+' '+s.stack).join(' · ')].join(' · ');
    const moveRows=t.mix?[{...move('fold'),ev:0,f:1-r.row.frequency},
      {...move(c.spot==='push'?'all_in':'call'),ev:r.row.ev,f:r.row.frequency}]:review?.rows||r.rows;
    const rep=i=>representative(r.res.adaptive,i);
    const line=moveRows.flatMap((a,i)=>i===rep(i)?[{
      label:name(t,a,true).replace(' 筹码',''),frequency:a.f,ev:a.ev,played:t.mix?(i?r.q:1-r.q):Number(rep(r.i)===i)
    }]:[]);
    return {id:spotID(t),board:[],hand:combo(t.hero),actor:identity(t),context,pot:p.pot,mix:t.mix,line,
      stack:p.seats[p.actor].stack,price:p.legal.call_add,
      sample:!t.study&&!t.repeat,group:exact?c.spot:c.n>2?'multi':'heads',
      source:exact?'双人全压 · 求解策略':review?'翻前模拟 · 三次训练均值':'翻前模拟 · 自我对弈',
      uncertain:!!(t.study||r.conflict||(!exact&&(r.close||!(review?review.clear:r.unique)))),
      note:t.study?'明牌复习':r.conflict?(r.verified?r.reason:'本题尚无一致结论。'):!exact&&r.close?'估值接近，无法区分。':''};
  }
  function question(t){
    if(t.result?.precision)closePrecision(t);
    cancelReview(t);
    t.choice=null;t.result=null;
    recent.refresh();
    table(t);
    if(t.mix){mixQuestion(t);return;}
    const {c,data}=t,pos=data.position,l=pos.legal,call=l.call_add;
    const options=jam(c)?[move('fold'),move(c.spot==='defend'?'call':'all_in')]:data.choices;
    const allow=!t.drill&&!jam(c)&&l.min_raise_to!=null&&l.min_raise_to<l.max_raise_to;
    const colors={fold:'pf-fold',raise_to:'pf-green',all_in:'pf-jam',check:'',call:''};
    const hero=pos.seats[pos.actor];
    const pot=call+pos.seats.reduce((a,s)=>a+Math.min(s.paid,hero.paid+call),0);
    prompt.innerHTML='<div class="pf-role">'+(t.drill?'自主复练 · 不计分 · ':t.repeat?'错题复练 · ':t.study?'范围复练 · 不计分 · ':'')+identity(t)+' · '+(jam(c)?'双人全压或弃牌':'常规桌')+
      (jam(c)||t.study||t.repeat?'':' · '+t.source)+'</div>'+
      '<h2>'+handLabel(t.hero)+'</h2>'+
      (call?'<div class="pf-price"><span>跟注需补 <b>'+money(call,c.bb)+'</b></span><span>回本需要 <b>'+pc(call/pot)+'</b></span></div>':'')+
      '<div class="pf-options">'+displayRows(options,(a,i)=>pbtn(name(t,a),colors[a.action],'data-pf-act="'+i+'" data-action="'+a.action+'" data-to="'+a.to+'"')).join('')+'</div>'+
      (allow?'<label class="pf-convert" for="pf-to">加注到（筹码）<b id="pf-equiv"></b></label><div class="pf-custom"><input type="number" id="pf-to" inputmode="numeric" min="'+l.min_raise_to+'" max="'+l.max_raise_to+'" step="1" required placeholder="'+fmt(l.min_raise_to)+' – '+fmt(l.max_raise_to)+'" aria-label="自选加注总额"><button id="pf-bet" disabled>自选加注</button></div>':'')+
      (t.drill?'<div class="pf-detail">按原下注重练，答完可比较两次 EV。</div>':'')+
      '<div class="pf-nav"><button class="pf-link" id="pf-deal">换一手</button>'+
      (t.repeat||t.drill?'':'<button class="pf-link" id="pf-study">看范围 · 本手不计分</button>')+'</div>';
    if(jam(c)&&!t.repeat)mixTabs(t);
    if($('pf-study'))$('pf-study').onclick=()=>studyRange(t);
    if(c.spot==='push')prompt.querySelector('.pf-price')?.remove();
    const buttons=[...prompt.querySelectorAll('[data-pf-act]')];
    buttons.forEach((b,i)=>{
      b.onclick=()=>submit(t,options[+b.dataset.pfAct]);
      b.onkeydown=e=>{
        if(e.altKey||e.metaKey||e.shiftKey||e.ctrlKey)return;
        const step={ArrowLeft:-1,ArrowRight:1}[e.key];
        if(!step)return;
        e.preventDefault();
        buttons[(i+step+buttons.length)%buttons.length].focus();
      };
    });
    if(allow){
      const field=$('pf-to'),bet=$('pf-bet');
      field.oninput=()=>{
        $('pf-equiv').textContent=field.valueAsNumber>0?'约 '+inBigBlinds(field.valueAsNumber,c.bb):'';
        bet.disabled=!field.validity.valid;bet.textContent=+field.value===l.max_raise_to?'全压':'自选加注';};
      bet.onclick=()=>submit(t,move(+field.value===l.max_raise_to?'all_in':'raise_to',+field.value===l.max_raise_to?0:+field.value));
      field.onkeydown=e=>{if(e.key==='Enter'&&!bet.disabled)bet.click();};
    }
    $('pf-deal').onclick=()=>deal(c);
  }

  function mixBar(t,part){
    return '<div class="pf-proportions" aria-hidden="true"><i style="width:'+(part*100)+'%;background:'+(t.c.spot==='push'?'#bf5659':'#239676')+'"></i></div>';
  }
  function mixTabs(t){
    const tabs=document.createElement('div');
    tabs.className='tabs pf-format';tabs.setAttribute('role','group');tabs.setAttribute('aria-label','作答方式');
    tabs.innerHTML=['选行动','配频率'].map((label,i)=>'<button data-format="'+i+'" aria-pressed="'+(!!i===t.mix)+'">'+label+'</button>').join('');
    prompt.prepend(tabs);
    tabs.querySelectorAll('button').forEach(b=>b.onclick=()=>{
      const mix=b.dataset.format==='1';
      if(t.mix===mix)return;
      frequencyMode=mix;t.mix=mix;
      history.replaceState(null,'','/practice/preflop?mode='+(mix?'frequency':'jam'));
      question(t);counters();
    });
  }
  const activeLabel=t=>t.c.spot==='push'?'全压':'跟注';
  function mixQuestion(t){
    const play=activeLabel(t);
    prompt.innerHTML='<div class="pf-role">'+(t.study?'范围复练 · 不计分 · ':'')+identity(t)+' · '+handLabel(t.hero)+'</div>'+
      '<h2>遇到这种局面，你会多常'+play+'？</h2>'+
      '<p>假设同样的起手牌和局面出现 100 次。其余次数都弃牌。</p>'+
      '<form id="pf-split"><div><label for="pf-share">'+play+'频率</label><input id="pf-share" required type="number" min="0" max="100" step="0.01" inputmode="decimal"><span>%</span></div>'+
      '<input id="pf-slider" type="range" aria-label="'+play+'频率百分比" min="0" max="100">'+
      '<div class="pf-quicks">'+[0,25,50,75,100].map(x=>'<button type="button" data-split="'+x+'">'+x+'%</button>').join('')+'</div>'+
      '<div id="pf-rest" aria-live="polite"></div><button id="pf-send" class="pf-green" type="submit">提交频率</button></form>'+
      '<button class="pf-link" id="pf-deal">换一手牌 →</button>';
    mixTabs(t);
    const field=$('pf-share'),slider=$('pf-slider');
    const sync=()=>{
      const ok=field.validity.valid;
      $('pf-send').disabled=!ok;
      $('pf-rest').textContent=ok?'弃牌 '+pc(1-field.valueAsNumber/100):'请填入 0 到 100';
      if(ok){slider.value=field.value;t.guess=field.valueAsNumber;}
    };
    const set=x=>{field.value=x;sync();};
    set(t.guess??50);
    field.oninput=sync;slider.oninput=()=>set(slider.value);
    prompt.querySelectorAll('[data-split]').forEach(b=>b.onclick=()=>set(b.dataset.split));
    $('pf-deal').onclick=()=>deal(t.c);
    $('pf-split').onsubmit=e=>{e.preventDefault();if(field.validity.valid)submitMix(t,field.valueAsNumber/100);};
  }
  const headsRequest=t=>({sb:t.c.sb,bb:t.c.bb,ante:t.c.ante,stacks:t.c.stacks||[t.c.buy,t.c.buy],hero:t.hero,refine:true});
  async function submitMix(t,q){
    if(busy||t!==current)return;
    const {id,signal}=start();
    prompt.innerHTML='<h2>求解双方策略…</h2>';
    try{
      const res=await output('hu_jam',headsRequest(t),signal);
      if(id!==serial)return;
      const entries=res[t.c.spot==='push'?'shove':'call'],row=entries?.find(x=>x.class===handLabel(t.hero));
      if(res.class!==handLabel(t.hero)||entries?.length!==169||!row||!Number.isFinite(res.nash_conv_bb)||
         !entries.every(x=>Number.isFinite(x.ev)&&Number.isFinite(x.frequency)&&x.frequency>=0&&x.frequency<=1))
        throw Error('求解结果和当前手牌不匹配。');
      const delta=q-row.frequency,ev=q*row.ev,loss=Math.max(0,row.ev)-ev;
      t.result={entries,res,row,q,delta,ev,loss};
      if(!t.counted&&!t.study){
        recent.remember(decision(t,t.result));
        const record=historyData.jam.frequency??={count:0,error:0,loss:0};
        record.count++;record.error+=Math.abs(delta)*100;record.loss+=loss/t.c.bb;
        t.counted=true;save();counters();
      }
      recent.refresh();
      busy=false;mixFeedback(t);
    }catch(e){
      if(id!==serial)return;
      busy=false;t.result=null;
      prompt.innerHTML='<h2>未计分</h2><p>'+esc(e.message)+'</p><button id="pf-back">返回本题</button>';
      $('pf-back').onclick=()=>question(t);
    }
  }
  function mixFeedback(t){
    const {entries,res,row,q,delta,ev,loss}=t.result;
    table(t);
    $('pf-line').textContent='你的频率 · '+activeLabel(t)+' '+pc(q)+' · 弃牌 '+pc(1-q);
    const play=activeLabel(t),gap=decimal(Math.abs(delta)*100,2);
    const bar=(label,x)=>'<div class="pf-ratio"><span>'+label+'</span><b>'+play+' '+esc(pc(x))+'</b><span>弃牌 '+esc(pc(1-x))+'</span></div>'+mixBar(t,x);
    const diff=gap==='0'?'与参考频率相符':play+(delta>0?'偏多 ':'偏少 ')+gap+' 个百分点';
    prompt.innerHTML='<div class="pf-role">频率练习 · '+identity(t)+' · '+row.class+'</div><h2 id="pf-mix-diff">'+diff+'</h2>'+
      bar('你的选择',q)+bar('求解参考',row.frequency)+
      '<div class="pf-result pf-alt"><div><span>行动</span><span>参考频率</span><span>EV · 筹码</span></div>'+
      '<div data-mixed="play"><span>'+play+'</span><span>'+esc(pc(row.frequency))+'</span><b>'+decimal(row.ev,5)+'</b></div>'+
      '<div data-mixed="fold"><span>弃牌</span><span>'+esc(pc(1-row.frequency))+'</span><b>0</b></div></div>'+
      '<p>你的混合 EV 为 <b id="pf-mix-ev">'+decimal(ev,5)+'</b> 筹码，比本手最高单项 EV 少 <b id="pf-mix-loss">'+decimal(loss/t.c.bb,5)+'</b> BB。</p>'+
      '<p class="pf-why">'+(Math.abs(row.ev)/t.c.bb<0.01?'两项 EV 相差不到 0.01 BB。频率差很大时，面对固定策略的收益差也可能很小。':
        row.ev>0?'这里每多弃一次，就放弃了约 '+decimal(row.ev)+' 筹码的预期收益。':'这里每多'+play+'一次，预期多损失约 '+decimal(-row.ev)+' 筹码。')+'</p>'+
      '<div class="pf-nav"><button id="pf-retry">重试</button><button id="pf-range">范围分析</button><button id="pf-next" class="pf-green">下一手 →</button></div>'+
      '<button id="pf-near" class="pf-link">练一道 EV 接近的题 →</button>'+
      '<details class="pf-detail"><summary>频率和 EV 怎么比较</summary><p>固定对手的求解策略，混合 EV 等于'+play+'频率乘以'+play+'收益。这里没有计算对手针对你调整策略后的损失。双方改用最佳回应，合计可多赢 '+decimal(res.nash_conv_bb,8)+' BB / 手。临界题从当前局面两项收益差最小的 12 类其他手牌中抽取。</p></details>';
    $('pf-retry').onclick=()=>question(t);
    $('pf-next').onclick=()=>deal(t.c);
    $('pf-range').onclick=()=>openChart(t);
    $('pf-near').onclick=()=>{
      const near=entries.filter(x=>x.class!==row.class).sort((a,b)=>Math.abs(a.ev)-Math.abs(b.ev)).slice(0,12);
      const hands=combinations(near[Math.floor(Math.random()*near.length)].class);
      deal(t.c,hands[Math.floor(Math.random()*hands.length)]);
    };
  }

  const checkState=(data,q,c)=>{
    if(data.hero!==q.hero||data.position.actor!==c.actor||data.position.seats.length!==c.n||
       (c.library&&(data.position.pot!==c.library.pot||data.actors.some((v,i)=>v!==c.library.actors[i])))||
       data.actors.length!==q.history.length||data.position.street!=='preflop'||!data.choices.length)
      throw Error('翻前位置或行动无法还原。');
  };
  async function deal(c,hero,s=seed(),repeat=false,editing=false,study=false,dealSeed=seed(),drill=null){
    const {id,signal}=start();
    const reach=!hero&&!jam(c)&&c.method!=='uniform';
    const source=hero?'指定手牌':reach?'按前序行动发牌':'等概率发牌';
    const q=request(c,hero||(reach?undefined:draw()),s);
    if(!editing){stage.hidden=true;prompt.innerHTML='<p>正在摆放筹码…</p>';}
    try{
      const data=await output('preflop_drill',reach?{...q,deal_seed:dealSeed}:q,signal);
      if(id!==serial)return;
      // Freeze the two dealt cards before answering or inspecting. Future
      // requests never rerun the conditional draw, including a missed hand.
      if(reach){
        const h=data.hero;
        if(typeof h!=='string'||h.length!==4||combo(h).some(x=>!deck.includes(x))||h.slice(0,2)===h.slice(2))
          throw Error('底牌不完整，请重新发牌。');
        q.hero=h;
      }
      checkState(data,q,c);
      if(!ownsHistory())throw Error('当前账号已切换，请刷新页面。');
      if(drill&&!sameMenu(drill,data.choices))throw Error('可选金额与收藏时不同，不能直接对比。');
      current={c,q,hero:q.hero,s,repeat,data,study,source,drill};
      if(!repeat&&!drill){
        presets[mode(c)]=c;
        if(!jam(c)&&!c.library)lastManual=c;
      }
      if(editing){$('pf-err').textContent='';editor.close();}
      current.mix=jam(c)&&frequencyMode&&!repeat;
      history.replaceState(null,'','/practice/preflop?mode='+(current.mix?'frequency':mode(c)));
      busy=false;bar();counters();question(current);
      if(matchMedia('(max-width: 760px)').matches&&window.scrollY>stage.offsetTop)stage.scrollIntoView({block:'start'});
    }catch(e){
      if(id!==serial)return;
      busy=false;
      if(editing){$('pf-err').textContent=e.message;return;}
      prompt.innerHTML='<h2>本题未能开始</h2><p>'+esc(e.message)+'</p><button id="pf-again">重新载入</button>';
      $('pf-again').onclick=()=>deal(c,hero,s,repeat,false,study,dealSeed,drill);
    }
  }
  // Several wagers may exhaust every other live stack. Keep the
  // customer's input but compare distinct decisions once, even on refit.
  const representative=(model,i)=>model?.representative_indices?.[i]??i;
  function coveredNote(t,model){
    if(!model?.representative_indices)return '';
    const amounts=model.actions.filter((a,i)=>representative(model,i)!==i);
    if(!amounts.length)return '';
    const target=representative(model,model.actions.indexOf(amounts[0]));
    return '<p class="pf-caption" data-covered>'+amounts.map(a=>name(t,a)).join('、')+'与'+
      name(t,model.actions[target])+'等效。对手最多跟到同一金额，超出部分退回，频率合并显示。</p>';
  }

  function grade(t,res,a,inspection=false){
    const exact=jam(t.c);
    let rows,chosen=a,entries;
    if(exact){
      const target=t.c.spot==='push'?'shove':'call';
      const row=res[target]?.find(r=>r.class===handLabel(t.hero));
      if(!row||!Number.isFinite(row.ev)||!Number.isFinite(row.frequency)||!Number.isFinite(res.nash_conv_bb))
        throw Error('这个节点没有可用的求解结果。');
      rows=[{...move('fold'),ev:0,f:1-row.frequency},{...move(target==='shove'?'all_in':'call'),ev:row.ev,f:row.frequency}];
      entries=res[target];
    }else{
      checkState(res,t.q,t.c);
      const ev=res.evaluation;
      if(!ev?.review_ready||ev.samples<128)throw Error('完整样本不足，暂不判分。请重算本题。');
      if(ev.seed!==t.s||JSON.stringify(res.position)!==JSON.stringify(t.data.position)||(!inspection&&!same(res.answer,a)))throw Error('作答与出题时的局面不一致。');
      chosen=inspection?a:res.answer;
      const model=res.adaptive;
      if(res.adaptive_error||!model||(!inspection&&model.training_seed!==policySeed(t))||model.method!=='preflop_mccfr'||model.samples<128||model.seed!==t.s)
        throw Error(res.adaptive_error||'翻前自我对弈结果不完整，请重算。');
      rows=model.actions.map(r=>({...r,f:r.frequency}));
      entries=model.table;
      const hand=entries.find(r=>r.class===handLabel(t.hero));
      if(!hand?.visits||new Set(entries.map(r=>r.class)).size!==169||
         !entries.every(r=>Number.isSafeInteger(r.visits)&&r.visits>=0&&r.frequencies.length===(r.visits?rows.length:0)&&
         r.frequencies.every(v=>Number.isFinite(v)&&v>=0&&v<=1)&&(!r.visits||Math.abs(r.frequencies.reduce((a,b)=>a+b,0)-1)<1e-6))||
         !rows.every((r,i)=>r.f===hand.frequencies[i]&&same(r,ev.actions[i]))||
         entries.reduce((sum,r)=>sum+r.visits,0)!==model.train_samples)
        throw Error('练习与范围数据不一致，请重算。');
      if(entries.length!==169||rows.length!==res.choices.length||
        !rows.every((r,i)=>Number.isFinite(r.ev)&&Number.isFinite(r.se)&&r.se>=0&&same(r,res.choices[i])&&r.difference_se.length===rows.length&&
          r.difference_se.every(v=>Number.isFinite(v)&&v>=0)&&r.difference_loo.length===rows.length&&
          r.difference_loo.every(pair=>pair.length===2&&pair.every(Number.isFinite))))
        throw Error('估值数据不完整，请重算。');
    }
    const i=rows.findIndex(r=>same(r,chosen));
    if(i<0)throw Error('这次选择没有可比的估值。');
    const reps=res.adaptive?.representative_indices;
    if(reps&&(!Array.isArray(reps)||reps.length!==rows.length||!reps.every((k,j)=>
       Number.isInteger(k)&&k>=0&&k<rows.length&&reps[k]===k&&
       (k===j||rows[j].action==='raise_to'&&rows[j].f===0&&rows[j].ev===rows[k].ev&&rows[j].difference_se[k]===0))))
      throw Error('等效金额与估值不符，请重新计算。');
    const first=k=>representative(res.adaptive,k)===k;
    const best=representative(res.adaptive,rows.reduce((k,r,j)=>r.ev>rows[k].ev?j:k,0));
    const loss=rows[best].ev-rows[i].ev;
    const better=k=>k!==best&&(exact?
      (rows[k].f<.01&&rows[best].ev-rows[k].ev>0.0001*t.c.bb):
      clearlyAhead(rows[best],rows[k],k));
    const plausible=rows.map((_,k)=>!better(k));
    const foldIndex=rows.findIndex(r=>r.action==='fold');
    const unique=plausible.filter((v,k)=>v&&first(k)).length===1&&(exact||rows.every((r,k)=>
      !first(k)||k===best||continuationConflict(res.position,r,rows[best],foldIndex)===null));

    const allIn=rows.find(r=>r.action==='all_in'),check=res.jam_check;
    if(!exact&&allIn&&(!check||check.seed!==t.s||!Number.isFinite(check.ev)||!Number.isFinite(check.se)||!Number.isFinite(check.check_ev??check.fold_ev)))
      throw Error('缺少全压复核数据。');
    const decline=rows.find(r=>r.action==='check'||r.action==='fold');
    // Decide whether the *whole spot* is gradeable before looking at
    // the chosen index. Disjoint sets of plausible actions are a warning.
    let reason='';
    if(!exact){
      const base=res.evaluation.actions;
      const lead=base.reduce((a,b)=>a.ev>b.ev?a:b);
      const gap=allIn?check.ev-(check.check_ev??check.fold_ev):0;
      const bounds=check?.difference_loo;
      const paired=Number.isFinite(check?.difference_se)&&check.difference_se>=0&&Array.isArray(bounds)&&bounds.length===2&&
        bounds.every(Number.isFinite)&&bounds[0]<=gap+1e-7&&bounds[1]>=gap-1e-7;
      const flip=paired&&clearlyAhead(allIn,decline,rows.indexOf(decline))&&gap < -3*check.difference_se&&bounds[1]<0;
      const reverse=paired&&clearlyAhead(decline,allIn,rows.indexOf(allIn))&&gap > 3*check.difference_se&&bounds[0]>0;
      if(entries.find(r=>r.class===handLabel(t.hero)).visits<96)reason='这类起手牌的训练次数不足。';
      else if(allIn&&!paired)reason='缺少全压与备选行动的配对误差，暂不判分。';
      else if(flip||reverse)reason='只允许跟注或弃牌时，全压和'+name(t,decline)+'的收益排序反转。';
      else if(rows.every((_,k)=>better(k)||clearlyAhead(lead,base[k],k)))reason='基础模拟与自我对弈支持不同的行动。'+
        '按固定规则应对时，'+name(t,lead)+'的估值最高。首次自我对弈中，'+name(t,rows[best])+'的估值最高。';
      else{
        const frequent=rows.find((r,k)=>better(k)&&r.f>=.1);
        if(frequent)reason=name(t,frequent,true)+'（训练频率 '+pc(frequent.f)+'）在评估中明显落后于'+name(t,rows[best],true)+'。';
      }
    }
    const bound=!exact&&!reason&&better(i)?continuationConflict(res.position,rows[i],rows[best],foldIndex):null;
    if(bound!==null)reason=(bound?'这次再投 '+fmt(bound)+' 筹码。之后能过就过、要付就弃，最多亏这笔钱。':'过牌不花筹码。之后能过就过、要付就弃，无需再投入。')+
      '模拟亏得更多，无法单凭后续打法判这一步错。';
    const conflict=!!reason,bad=!conflict&&better(i),close=!bad&&!unique&&!conflict;
    return {rows,best,i,loss,bad,reason,bound,conflict,unique,plausible,close,
      correct:!conflict&&!bad&&(exact||!close),entries,res};
  }
  async function submit(t,a,again=false){
    if(busy||t!==current)return;
    const {id,signal}=start();
    const owner=window.riverAccount.username;
    t.choice=a;
    if(!again)table(t,a,true);
    prompt.innerHTML='<div class="pf-role">'+identity(t)+' · '+name(t,a)+'</div><h2>'+(jam(t.c)?'求解双方策略…':'计算各项收益…')+'</h2><p>比较行动 EV 并验证估值…</p>';
    if(t.drill){
      const stop=document.createElement('button');
      stop.id='pf-note-stop';stop.textContent='停止等待';
      stop.onclick=()=>{if(id===serial)controller.abort();};
      prompt.append(stop);
    }
    try{
      const {c}=t;
      const q=a.action==='raise_to'?request(withWager(t,a.to),t.hero,t.s):t.q;
      const data=jam(c)?await output('hu_jam',headsRequest(t),signal):
        await output('preflop_drill',{...q,...training(c),
          answer:a,table:true,adaptive:true,stress:true,max_samples:2000,budget_ms:2000},signal);
      if(id!==serial)return;
      if(!window.riverAccount.canStudy||owner!==window.riverAccount.username)throw Error('当前账号已切换，请重新发牌。');
      t.result=grade(t,data,a);
      if(!jam(c)){
        const [first,second]=data.choices.filter(x=>x.action==='raise_to'&&!data.book.actions.some(y=>same(y,x)));
        if(c.include!==first?.to||c.second!==second?.to)t.preview=null;
        t.c={...c,include:first?.to,second:second?.to};t.q=request(t.c,t.hero,t.s);
        t.data.choices=data.choices;
      }
      const r=t.result,confirm=!jam(c)&&r.bad&&!t.study;
      if(!jam(c)){
        r.owner=owner;
        r.original={bad:r.bad,conflict:r.conflict,reason:r.reason,correct:r.correct,close:r.close};
        r.stats=historyData.cash;r.first=!t.counted&&!t.repeat&&!t.study;
        r.previousMiss=r.stats.misses.find(v=>sameQuestion(v,t));
        if(confirm)Object.assign(r,{bad:false,conflict:true,reason:'换两次训练、另发一批牌后，再决定是否记错。'});
      }
      if(t.drill){
        await recomputeNote(t,signal);
        if(id!==serial)return;
        if(!sameOwner(r)||!ownsHistory())throw Error('当前账号已切换，请重新发牌。');
      }
      if(!t.counted&&!t.study)r.updateReview=recent.remember(decision(t,r));
      recent.refresh();
      busy=false;record(t,r);feedback(t);
      if(confirm)verify(t);
      if(matchMedia('(max-width: 1000px)').matches&&prompt.getBoundingClientRect().bottom>innerHeight)
        prompt.scrollIntoView({block:jam(c)?'nearest':'start',behavior:motionPreference.matches?'instant':'smooth'});
    }catch(e){
      if(id!==serial)return;
      busy=false;t.result=null;
      prompt.innerHTML='<h2>未计分</h2><p>'+esc(signal.aborted?'已停止等待。':e.message)+'</p><p>已保留你的选择 · '+name(t,a)+'</p><button id="pf-recalc" class="pf-green">重算本题</button> <button id="pf-back">重新选择</button>';
      $('pf-recalc').onclick=()=>submit(t,a,true);
      $('pf-back').onclick=()=>question(t);
    }
  }
  // Retain checked replies on this answer only. They never enter history,
  // local storage, a fresh deal or a retry (even with the same seeds).
  function cancelReview(t,retain=false){
    const r=t?.result;
    if(!r||!r.checks)return;
    r.job?.abort();
    r.job=null;
    if(!retain){r.checks=null;r.issue='';}
  }
  const sameOwner=r=>window.riverAccount.canStudy&&r.owner===window.riverAccount.username;
  const reviewSteps=['换牌估值','第一次重训','第二次重训'];
  const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
  const range=values=>[Math.min(...values),Math.max(...values)];
  const band=([lo,hi])=>pc(lo)===pc(hi)?pc(lo):pc(lo)+' – '+pc(hi);
  // The first three policies share deals. Pool their equal-sized outcome
  // counts for display only. These are not three independent holdouts.
  function averageAction(group){
    const {action,to}=group[0];
    const row={action,to,f:mean(group.map(a=>a.f)),ev:mean(group.map(a=>a.ev)),
      all_fold_frequency:mean(group.map(a=>a.all_fold_frequency))};
    const parts=group.map(a=>a.breakdown);
    if(!parts.every(b=>Array.isArray(b?.outcomes)&&b.outcomes.length===4))return row;
    const sum=xs=>xs.reduce((a,b)=>a+b,0);
    const outcomes=parts[0].outcomes.map(({kind},i)=>{
      const sample=parts.map(b=>b.outcomes[i]),count=sum(sample.map(p=>p.count));
      return {kind,count,ev:count?sum(sample.map(p=>p.count*p.ev))/count:null,
        contribution:mean(sample.map(p=>p.contribution))};
    });
    // Pool matched outcome totals only within each training run. The
    // three runs share holdout deals, so do not count them as fresh draws.
    if(group.every(g=>Array.isArray(g.switch_to)))row.switch_to=mergeSwitches(group);
    row.breakdown={outcomes};
    for(const k of ['opponent_jams','untrained','decisions'])row.breakdown[k]=sum(parts.map(b=>b[k]));
    return row;
  }
  function reconcile(t,r,checks){
    const fitted=[{...r,...r.original},checks[0],checks[1]],all=[...fitted,checks[2]];
    const rows=r.rows.map((a,k)=>({
      ...averageAction(fitted.map(s=>s.rows[k])),frequency:range(fitted.map(s=>s.rows[k].f))
    }));
    const entries=r.entries.map((row,i)=>{
      const group=fitted.map(s=>s.entries[i]);
      const visits=Math.min(...group.map(x=>x.visits));
      const series=visits?r.rows.map((_,j)=>group.map(x=>x.frequencies[j])):[];
      const before=visits&&group.every(x=>x.before_adjustment?.length===series.length)?
        series.map((_,j)=>mean(group.map(x=>x.before_adjustment[j]))):null;
      return {class:row.class,visits,frequencies:series.map(mean),bands:series.map(range),before_adjustment:before};
    });
    const changed=all.some(x=>x.best!==r.best);
    const common=r.rows.some((_,k)=>all.every(x=>x.plausible[k]));
    const clear=!changed&&all.every(x=>x.unique);
    const alternatives=stableAlternatives(r.res.position,all.map(x=>x.rows))
      .map(k=>k===null?null:representative(r.res.adaptive,k));
    const verified=all.every(x=>x.bad);
    const limit=all.findIndex(s=>s.bound!==null);
    const veto=limit>=0?limit:all.findIndex(s=>s.conflict);
    const reason=veto>=0?['首次估值','第二次训练','第三次训练','换牌复核'][veto]+'时，'+all[veto].reason:
      (!common?'每个行动都至少有一次明显落后。':
       all.some(s=>s.bad)!==verified?'四次比较未能一致判断你的选择是否落后。':
       verified&&alternatives[r.i]===null?'没有同一个行动在四次比较里都明显胜过你的选择。':
       !verified&&alternatives[r.i]!==null?'逐项比较和对照最高项的判断不一致。':'');
    const conflict=!!reason;
    const close=!conflict&&!verified&&(changed||all.some(x=>x.close));
    const loss=Math.max(...rows.map(a=>a.ev))-rows[r.i].ev;
    const result={...r,...r.original,bad:!conflict&&verified,correct:!conflict&&!verified&&!close,close,conflict,loss,
      reason,job:null,checks:null,source:'mean',verified:{rows,entries,changed,clear,alternatives,runs:all.map(x=>x.rows),redraw:checks[2].rows,redrawSeed:checks[2].res.adaptive.seed}};
    // Replace the provisional grade, but never add a second attempt or
    // modify a score after the history has been cleared.
    if(r.stats===historyData.cash){
      if(r.first){
        const stats=r.stats;
        stats.close+=Number(close)-Number(r.close);
        stats.conflicts+=Number(conflict)-Number(r.conflict);
        stats.loss=Math.max(0,stats.loss+((conflict||close?0:loss)-(r.conflict||r.close?0:r.loss))/t.c.bb);
        updateMiss(stats,t,result);
        counters();
      }else if(!t.study){
        record(t,result);
      }
    }
    t.result=result;
    r.updateReview?.(decision(t,result));
    feedback(t);
  }
  async function verify(t){
    const r=t.result;
    if(busy||t!==current||!r||r.job||r.verified||r.precision?.job)return;
    if(r.precision?.open)closePrecision(t);
    if(!sameOwner(r)){reviewPanel(t);return;}
    const original=r.res.adaptive,job=new AbortController(),s=t.s;
    const independent=offset=>((s+offset)>>>0)+(t.c.library?2**32:0);
    const runs=[[original.training_seed,(s+0xdaa66d2b)>>>0],[independent(0x9e3779b9),s],[independent(0x3c6ef372),s]];
    const valid=()=>{
      if(current!==t||t.result!==r||r.job!==job||job.signal.aborted)return false;
      if(sameOwner(r))return true;
      reviewPanel(t);
      return false;
    };
    const checks=(r.checks??=[]);
    r.job=job;r.issue='';
    try{
      // Redraw while the original policy is resident, before two
      // independent fits can evict it. Only advance after full validation.
      while(checks.length<runs.length){
        const [training_seed,seed]=runs[checks.length];
        reviewPanel(t);
        const data=await output('preflop_drill',{...t.q,seed,training_seed,inspect:true,
          adaptive:true,stress:true,budget_ms:2000,max_samples:original.samples},job.signal);
        if(!valid())return;
        const fit=data.adaptive;
        if(!data.inspected||data.answer||fit?.training_seed!==training_seed||fit.samples!==original.samples||
           fit.train_samples!==original.train_samples||!Array.isArray(fit.actions)||fit.actions.length!==r.rows.length||
           !Array.isArray(fit.table)||fit.table.length!==r.entries.length||
           !fit.actions.every((a,k)=>same(a,r.rows[k]))||!fit.table.every((v,k)=>v.class===r.entries[k]?.class)||
           (seed!==s&&JSON.stringify(fit.table)!==JSON.stringify(r.entries)))
          throw Error(data.adaptive_error||'局面、行动或策略发生变化，无法复核。');
        checks.push(grade({...t,s:seed},data,t.choice,true));
      }
      // Reporting always groups the three fits on the original holdout.
      reconcile(t,r,[checks[1],checks[2],checks[0]]);
    }catch(e){
      if(!valid())return;
      r.job=null;r.issue=e.message;reviewPanel(t);
    }
  }
  function reviewPanel(t){
    const box=$('pf-review'),r=t.result;
    if(!box||current!==t||!r)return;
    $('pf-check-tools').classList.toggle('pf-running',!!r.job||!sameOwner(r));
    if(!r.verified){
      if(!sameOwner(r)){
        cancelReview(t);
        box.innerHTML='<span role="alert">当前账号已切换，请重新发牌。</span>';
        return;
      }
      const focus=box.contains(document.activeElement);
      if(!r.checks){
        box.innerHTML='<button id="pf-verify">稳定性复核<small>换牌一次，重训两次</small></button>';
      }else{
        const done=r.checks.length,phase=reviewSteps[done]||'汇总结果';
        const title=r.job?'正在'+phase:r.issue?'复核中断':'已停止等待';
        const next=r.job?'':' · 待完成'+phase;
        box.innerHTML='<div class="pf-progress"><div role="status"><b>'+title+'</b>'+
          '<span>已完成 '+done+'/3'+next+'</span></div>'+
          (r.job?'<button id="pf-stop" title="停止在本页等待，服务器可能仍在计算">停止等待</button>':
            '<button id="pf-verify" class="pf-green">继续复核</button>')+'</div>'+
          (r.issue?'<p class="pf-issue" role="alert">'+esc(r.issue)+'</p>':'');
      }
      if(r.job)$('pf-stop').onclick=()=>{cancelReview(t,true);reviewPanel(t);};
      else $('pf-verify').onclick=()=>verify(t);
      if(focus)box.querySelector('button').focus({preventScroll:true});
      return;
    }
    const v=r.verified;
    box.innerHTML='<details><summary>训练频率范围与换牌对照</summary>'+
      '<div class="pf-result"><div><span>行动</span><span>频率范围</span><span>均值 EV</span><span>换牌 EV</span></div>'+
      displayRows(v.rows,(a,i)=>representative(r.res.adaptive,i)!==i?'':'<div data-verified="'+i+'" class="'+(representative(r.res.adaptive,r.i)===i?'pf-mine':'')+'"><span>'+name(t,r.rows[i])+'</span><span>'+esc(band(a.frequency))+'</span><b>'+decimal(a.ev)+'</b><span>'+decimal(v.redraw[i].ev)+'</span></div>').join('')+
      '</div><p>前三次独立训练都用同一批牌验证，列出频率范围和平均 EV。换牌一列用首次策略在另一批牌上估值。单位为筹码。</p>'+
      '</details><button id="pf-compare" class="pf-link">查看 169 类手牌的频率波动 →</button>';
    $('pf-compare').onclick=()=>openChart(t,'average');
  }

  // A precision pass uses the first fixed policy and fresh deals. It is
  // deliberately outside the grading, review and mistake-record paths.
  const quickCount=32768,fullCount=131072;
  function precisionContext(t,data){
    checkState(data,t.q,t.c);
    const first=t.result.res.adaptive,n=first.actions.length;
    const error=v=>Number.isFinite(v)&&v>=0;
    const vector=(v,valid)=>Array.isArray(v)&&v.length===n&&v.every(valid);
    const near=(x,y)=>Math.abs(x-y)<1e-7*Math.max(1,Math.abs(x),Math.abs(y));
    if(!data.inspected||data.answer||JSON.stringify(data.position)!==JSON.stringify(t.data.position)||
       JSON.stringify(data.actors)!==JSON.stringify(t.data.actors)||!vector(data.choices,(a,i)=>same(a,first.actions[i])))
      throw Error('局面或金额已改变，未替换原表。');
    return {first,error,vector,near};
  }
  function validatePrecision(t,data,count){
    const {first,error,vector,near}=precisionContext(t,data),m=data.precision;
    const weighted=v=>first.actions.reduce((s,a,k)=>s+a.frequency*v[k],0);
    if(m?.method!==first.method||m.seed!==t.s||m.training_seed!==first.training_seed||
       m.samples!==count||m.train_samples!==first.train_samples||JSON.stringify(m.table)!==JSON.stringify(first.table)||
       !error(m.mix_se)||!vector(m.vs_mix_se,error)||!Array.isArray(m.halves)||m.halves.length!==2||
       !m.halves.every(h=>vector(h.ev,Number.isFinite)&&vector(h.se,error)&&
         vector(h.difference_se,row=>vector(row,error))&&near(weighted(h.ev),h.mix_ev))||
       !vector(m.actions,(a,i)=>same(a,first.actions[i])&&a.frequency===first.actions[i].frequency&&
         error(a.se)&&vector(a.difference_se,error)&&vector(a.difference_loo,p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite))&&
         representative(first,i)===representative(m,i)&&a.ev===m.actions[representative(first,i)].ev&&
         near(a.ev,(m.halves[0].ev[i]+m.halves[1].ev[i])/2))||
       !near(weighted(m.actions.map(a=>a.ev)),m.mix_ev))
      throw Error('本次局面、训练或估值不一致，未替换原表。');
    return m;
  }
  function validResponse(v){
    return v&&Number.isSafeInteger(v.decisions)&&Number.isSafeInteger(v.untrained)&&
      v.untrained>=0&&v.untrained<=v.decisions;
  }
  // Count decisions, not hands. A covered bet and its equivalent shove
  // share one path. Keep each independent policy's counters separate.
  function responseNote(t,model,actions,profiles){
    const rows=actionOrder(actions).filter(i=>representative(model,i)===i)
      .map(i=>({label:name(t,actions[i]),counts:profiles.map(p=>p[i])}));
    if(!rows.every(r=>r.counts.every(validResponse)))return '<small>未获得后续应对的训练覆盖数据。</small>';
    if(!rows.some(r=>r.counts.some(c=>c.untrained)))return '';
    return '<details class="pf-support"><summary>部分后续应对由模型估计，EV 可能受影响</summary>'+
      '<p>下表显示采取该行动后，因缺少训练记录而使用起始策略的次数，以及翻前决策总次数。一手牌可能包含多次决策。增加发牌次数只能减小抽样误差。</p>'+
      profiles.map((_,k)=>(profiles.length===1?'':'<strong>'+(profiles.length===6?familyTitle(k):['首次','重训一','重训二'][k])+'</strong>')+
        rows.filter(r=>r.counts[k].decisions).map(r=>{
          const {untrained,decisions}=r.counts[k];
          return '<div><span>'+r.label+'</span><span data-coverage>'+fmt(untrained)+' / '+fmt(decisions)+'</span></div>';
        }).join('')).join('')+'</details>';
  }
  function validateRobust(t,data){
    const {first,error,vector,near}=precisionContext(t,data),m=data.robust;
    const fits=m?.profiles,p=t.result.precision;
    const mix=v=>vector(v,(x,i)=>error(x)&&x<=1&&(representative(first,i)===i||x===0))&&near(v.reduce((a,b)=>a+b),1);
    const projected=v=>m.strategy.reduce((s,f,k)=>s+f*v[k],0);
    const matches=(model,ev,se)=>!model||model.actions.every((a,i)=>near(a.ev,ev[i])&&near(a.se,se[i]));
    const distinct=key=>fits.every(r=>Number.isSafeInteger(r[key])&&r[key]>=0)&&new Set(fits.map(r=>r[key])).size===3;
    if(m?.method!=='preflop_minimax_regret'||m.seed!==t.s||m.training_seed!==first.training_seed||
       m.selection_samples!==quickCount||m.validation_samples!==fullCount||!mix(m.strategy)||
       !vector(m.representative_indices,(a,i)=>a===representative(first,i))||
       !Array.isArray(fits)||fits.length!==3||!distinct('seed')||!distinct('training_seed')||
       fits[0].training_seed!==first.training_seed||fits[0].seed!==t.s||
       !fits.every(r=>mix(r.frequencies)&&vector(r.selection_ev,Number.isFinite)&&vector(r.selection_se,error)&&
         vector(r.ev,Number.isFinite)&&vector(r.se,error)&&vector(r.difference_se,row=>vector(row,error))&&
          vector(r.vs_strategy_se,error)&&near(projected(r.ev),r.strategy_ev)&&vector(r.response_counts,validResponse)&&
         r.ev.every((v,i)=>v===r.ev[m.representative_indices[i]]&&r.difference_se[i][m.representative_indices[i]]===0))||
       !first.actions.every((a,i)=>a.frequency===fits[0].frequencies[i])||
       !matches(p[quickCount],fits[0].selection_ev,fits[0].selection_se)||!matches(p[fullCount],fits[0].ev,fits[0].se)||
       !near(m.max_regret,Math.max(...fits.map(r=>Math.max(...r.selection_ev)-projected(r.selection_ev))))||
       !near(m.validated_max_regret,Math.max(...fits.map(r=>Math.max(...r.ev)-r.strategy_ev))))
      throw Error('三份策略与当前手牌或估值不一致，请重试。');
    return m;
  }
  const familyTitle=k=>(k<3?'原':'扩展')+' '+(k%3+1);
  const hasBranch=t=>t.result.res.adaptive.actions.some(a=>a.action==='all_in')&&
    t.data.position.seats.filter((s,i)=>i!==t.data.position.actor&&s.state==='active'&&s.stack>0).length>=2;

  function acceptBranch(t,data){
    const {first,vector,error,near}=precisionContext(t,data),base=validateRobust(t,data);
    const m=data.branch_check,p=t.result.precision,fits=m?.profiles;
    const fail=()=>{throw Error('两种应对模型的局面或计算结果不一致，未替换原表。');};
    const equal=(x,y)=>JSON.stringify(x)===JSON.stringify(y);
    const sum=v=>v.reduce((s,x)=>s+x,0);
    const dot=(w,v)=>sum(w.map((x,i)=>x*v[i]));
    const mix=v=>vector(v,(x,i)=>error(x)&&x<=1&&(representative(first,i)===i||x===0))&&near(sum(v),1);
    if(!hasBranch(t)||m?.method!=='preflop_branch_minimax'||!equal(m.representative_indices,base.representative_indices)||
      m.seed!==base.seed||m.training_seed!==base.training_seed||m.selection_samples!==quickCount||m.validation_samples!==fullCount||
      !mix(m.strategy)||!Array.isArray(fits)||fits.length!==6||
      !Array.isArray(m.model_weights)||m.model_weights.length!==6||!m.model_weights.every(error)||!near(sum(m.model_weights),1))fail();
    if(p.robust&&(!equal(p.robust.profiles,base.profiles)||!equal(p.robust.strategy,base.strategy)))fail();
    for(const [i,r] of fits.entries()){
      const original=base.profiles[i%3];
      if(r.seed!==original.seed||r.training_seed!==original.training_seed||
         !mix(r.frequencies)||!vector(r.selection_ev,Number.isFinite)||!vector(r.selection_se,error)||
         !vector(r.ev,Number.isFinite)||!vector(r.se,error)||!vector(r.response_counts,validResponse)||
         !vector(r.vs_strategy_se,error)||!vector(r.difference_se,row=>vector(row,error))||
         !near(dot(m.strategy,r.ev),r.strategy_ev))fail();
      if(i<3&&!['frequencies','selection_ev','selection_se','ev','se','response_counts','difference_se'].every(k=>equal(r[k],original[k])))fail();
      for(const [j,rep] of m.representative_indices.entries()){
        if(r.ev[j]!==r.ev[rep]||r.difference_se[j][rep]!==0||r.selection_ev[j]!==r.selection_ev[rep]||
           !equal(r.response_counts[j],r.response_counts[rep]))fail();
      }
    }
    const gap=(w,k)=>Math.max(0,...fits.map(f=>Math.max(...f[k])-dot(w,f[k])));
    const lower=Math.min(...m.strategy.map((_,i)=>dot(m.model_weights,fits.map(f=>Math.max(...f.selection_ev)-f.selection_ev[i]))));
    if(!near(m.baseline_max_regret,gap(base.strategy,'selection_ev'))||
       !near(m.baseline_validated_max_regret,gap(base.strategy,'ev'))||
       !near(m.max_regret,gap(m.strategy,'selection_ev'))||!near(m.validated_max_regret,gap(m.strategy,'ev'))||
       !near(m.lower_bound,lower)||!near(m.lower_bound,m.max_regret))fail();
    p.robust=base;p.branch=m;
  }
  function closePrecision(t){
    const p=t.result.precision;
    p.job?.abort();p.job=null;p.open=false;p.comparing=false;p.extended=false;p.error='';
    if(current===t)precisionPanel(t);
  }
  async function precise(t,count){
    const r=t.result;
    if(t!==current||!r||busy||r.job||r.precision?.job)return;
    const p=r.precision??={};
    if(!sameOwner(r)){precisionPanel(t);return;}
    const extended=count==='branch',robust=extended||count==='robust';
    const show=()=>{
      if(!robust)p.count=count;
      p.extended=extended;p.comparing=robust;p.open=true;p.error='';
    };
    const display=()=>{
      precisionPanel(t);
      const box=$('pf-precision');
      if(robust&&!p.error&&box.getBoundingClientRect().top<0)box.scrollIntoView({block:'start',behavior:'instant'});
    };
    if(p[count]){show();display();return;}
    const job=p.job=new AbortController();
    const valid=()=>current===t&&t.result===r&&p.job===job&&!job.signal.aborted;
    p.target=count;p.error='';precisionPanel(t);
    try{
      const data=await output('preflop_drill',{...t.q,training_seed:r.res.adaptive.training_seed,
        inspect:true,adaptive:true,...(extended?{branch_check:true,robust:true}:robust?{robust:true}:{precision_samples:count})},job.signal);
      if(!valid()||!sameOwner(r))return;
      if(extended)acceptBranch(t,data);
      else p[count]=robust?validateRobust(t,data):validatePrecision(t,data,count);
      show();
    }catch(e){
      if(valid())p.error=e.message||'未能完成精算，稍后可重试。';
    }finally{
      if(valid()){
        p.job=null;
        display();
      }
    }
  }
  // Store a question and its original action. Recompute both alternatives
  // on the SAME trials after each blind retry. Never reuse a saved EV.
  async function recomputeNote(t,signal){
    const count=t.drill.count,extended=count==='branch',robust=extended||count==='robust',r=t.result;
    if(!sameMenu(t.drill,r.res.choices))throw Error('可选行动与收藏时不同，请重新出题。');
    prompt.querySelector('h2').textContent=extended?'正在比较两种应对模型…':robust?'正在用三种后续打法对比…':'正在精算两次选择…';
    const data=await output('preflop_drill',{...t.q,training_seed:r.res.adaptive.training_seed,
      inspect:true,adaptive:true,...(extended?{branch_check:true,robust:true}:robust?{robust:true}:{precision_samples:count})},signal);
    if(signal.aborted)throw Error('已停止等待。');
    const p=r.precision={count:robust?quickCount:count,open:true,extended,comparing:robust};
    if(extended)acceptBranch(t,data);
    else p[count]=robust?validateRobust(t,data):validatePrecision(t,data,count);
  }
  function comparison(t,p){
    const r=t.result,d=t.drill;
    const model=p.extended?p.branch:p.comparing?p.robust:p[p.count],actions=r.res.adaptive.actions;
    const old=actions.findIndex(a=>same(a,d.selected));
    const i=representative(model,r.i),j=representative(model,old);
    const header='<strong>'+name(t,actions[old])+' → '+name(t,actions[r.i])+'</strong>';
    if(i===j)return header+'<div>'+(old===r.i?'与收藏时选择相同':'两个金额等效，超额退回')+' · EV 差 0 BB</div>';
    const profiles=p.comparing?model.profiles:[{
      ev:model.actions.map(a=>a.ev),se:model.actions.map(a=>a.se),difference_se:model.actions.map(a=>a.difference_se)
    }];
    const val=x=>precisionBB(x,t.c.bb);
    const deltas=profiles.map((f,k)=>{
      const gap=f.ev[i]-f.ev[j],se=f.difference_se[i][j];
      const row=x=>({...actions[x],ev:f.ev[x],se:f.se[x]});
      const [hi,lo]=gap>0?[i,j]:[j,i];
      const clear=Math.abs(gap)>3*se&&(p.comparing||model.halves.every(h=>h.ev[hi]-h.ev[lo]>3*h.difference_se[hi][lo]));
      const guarded=clear&&continuationConflict(r.res.position,row(lo),row(hi),-1)!==null;
      return {gap,se,clear:clear&&!guarded,guarded,title:p.extended?familyTitle(k):p.comparing?['首次','重训一','重训二'][k]:'本次'};
    });
    const higher=deltas.filter(r=>r.clear&&r.gap>0).length,lower=deltas.filter(r=>r.clear&&r.gap<0).length;
    const verdict=higher===deltas.length?'这次选择明显更高':lower===deltas.length?'收藏时的选择明显更高':
      higher&&lower?'换打法后，优劣反转':deltas.some(r=>r.guarded)?'收益受后续打法影响，暂不判断':
      higher||lower?'仅部分打法能拉开差距':'两次选择难分高低';
    const signed=x=>(x>0?'+':'')+val(x);
    const line=group=>group.map(r=>'<b data-note-delta>'+signed(r.gap)+'</b>').join(' / ');
    return header+'<div>'+verdict+'</div><p>'+(p.extended?
      '原应对 '+line(deltas.slice(0,3))+' BB<br>扩展 '+line(deltas.slice(3)):'本次 EV 变化 '+line(deltas))+' BB</p>'+
      '<details><summary>同一批牌上比较两次选择</summary><div class="pf-result"><div><span>训练</span><span>收藏时 EV</span><span>本次 EV</span><span>差值标准误</span></div>'+
      deltas.map((r,k)=>'<div data-note-row><span>'+r.title+'</span><span>'+val(profiles[k].ev[j])+'</span><span>'+
        val(profiles[k].ev[i])+'</span><span>'+val(r.se)+'</span></div>').join('')+
      '</div><p>用当前模型重算两项，单位为 BB。'+(p.extended?'原应对与扩展应对的同号行用同一批验证牌。':p.comparing?'三种打法分别用独立验证牌比较。':'前后两半也须各自领先。')+
      '差值超过三倍配对标准误，且通过后续打法检查，才算明显。复练不修改首答。</p></details>';
  }
  function notePanel(t,p,box){
    const existing=findNote(t);
    if(t.drill){
      const wrapper=document.createElement('section');
      wrapper.id='pf-change';
      wrapper.innerHTML=comparison(t,p);
      box.querySelector('.pf-precision-pick').after(wrapper);
    }
    const bar=document.createElement('div');
    bar.className='pf-note-actions';
    if(existing){
      bar.innerHTML='<button id="pf-practice-note">再练这手</button><button class="pf-link" id="pf-unmark">移出复练本</button>';
      bar.firstChild.onclick=()=>{if(!busy&&ownsHistory())deal(existing.c,existing.hero,existing.s,false,false,true,seed(),existing);};
      bar.lastChild.onclick=()=>removeNote(existing);
    }else{
      bar.innerHTML='<button id="pf-mark">加入复练本</button><small>下次先作答，再比较两次 EV</small>';
      bar.firstChild.onclick=()=>{
        if(busy||t!==current||!ownsHistory()||findNote(t))return;
        if(notebook().length>=60){bar.lastChild.textContent='已收藏 60 手，请先移除一手。';return;}
        const copy=a=>move(a.action,a.to);
        const entry={c:t.c,s:t.s,hero:t.hero,choices:t.data.choices.map(copy),
          selected:copy(t.choice),count:p.extended?'branch':p.comparing?'robust':p.count};
        if(!validNote(entry)){bar.lastChild.textContent='牌局信息不完整，请重新出题。';return;}
        if(t.drill)t.drill=entry;
        historyData.cash.saved=[...notebook(),entry];save();counters();precisionPanel(t);
      };
    }
    box.querySelector('.pf-precision-foot').before(bar);
    bar.querySelectorAll('button').forEach(b=>b.disabled=!!p.job);
  }

  function precisionPanel(t){
    const r=t.result,p=r.precision||{},open=$('pf-precise'),box=$('pf-precision');
    if(!box||current!==t)return;
    const allowed=sameOwner(r),show=allowed&&p.open&&p[p.comparing?'robust':p.count],alert=$('pf-precision-error');
    if(!allowed){p.job?.abort();delete r.precision;}
    $('pf-original').hidden=$('pf-original-more').hidden=!!show;
    box.hidden=!show;
    $('pf-range').textContent=show?'原策略范围':'范围分析';
    open.disabled=!allowed;
    if($('pf-verify'))$('pf-verify').disabled=!allowed||!!p.job;
    open.innerHTML=(p.job?'停止等待':p.count?'查看精算':p.error?'重试精算':'精算本手')+
      '<small>'+(p.job?'正在估算':'首次策略')+' · '+fmt(p.count||quickCount)+' 组</small>';
    open.onclick=()=>p.job?closePrecision(t):precise(t,p.count||quickCount);
    alert.textContent=allowed?p.error||'':'当前账号已切换，请重新发牌。';
    alert.hidden=!alert.textContent;
    if(!show){box.replaceChildren();return;}
    if(p.extended){
      box.setAttribute('aria-label','全压应对模型对比');
      branchPanel(t,p,box);notePanel(t,p,box);return;
    }
    box.setAttribute('aria-label',p.comparing?'三种后续打法对比':'固定首次策略精算');
    if(p.comparing){robustPanel(t,p,box);notePanel(t,p,box);return;}
    const m=p[p.count],rows=m.actions,bb=t.c.bb,own=representative(m,r.i);
    const ids=actionOrder(rows).filter(i=>representative(m,i)===i);
    const peak=values=>ids.filter(i=>values[i]===Math.max(...ids.map(j=>values[j])));
    const ev=rows.map(a=>a.ev),tops=peak(ev),popular=peak(rows.map(a=>a.frequency));
    const halves=m.halves.map(h=>peak(h.ev));
    const changed=halves[0].join()!==halves[1].join();
    const label=i=>name(t,rows[i===own?r.i:i]),namesOf=group=>group.map(label).join('、');
    const val=x=>precisionBB(x,bb);
    const signed=x=>(x>0?'+':'')+val(x);
    const mixGap=ev[own]-m.mix_ev,se=m.vs_mix_se[own];
    const near=Math.abs(mixGap)<=3*se||m.halves.some(h=>(h.ev[own]-h.mix_ev)*mixGap<=0);
    const above=(i,j)=>ev[i]-ev[j]>3*rows[i].difference_se[j]&&
      m.halves.every(h=>h.ev[i]-h.ev[j]>3*h.difference_se[i][j]);
    const sole=tops.length===1&&ids.every(i=>i===tops[0]||above(tops[0],i));
    const fold=rows.findIndex(a=>a.action==='fold');
    const better=ids.filter(i=>above(i,own)&&continuationConflict(r.res.position,rows[own],rows[i],fold)===null)
      .sort((a,b)=>ev[b]-ev[a])[0];
    const top=tops[0],gap=ev[top]-ev[own],first=tops.includes(own);
    const selection=first?'你选了'+(tops.length>1?'并列':'')+'最高项 · EV '+val(ev[own])+' BB':
      '比你选的'+label(own)+' 高 <b data-precision-lead>'+val(gap)+' BB</b>，差值标准误 '+val(rows[top].difference_se[own]);
    const summary=changed?'两半第一名不同，前半是'+namesOf(halves[0])+'，后半是'+namesOf(halves[1])+'。':
      sole?'前后两半都明显领先。':better===top?'两半都明显高于你的选择。':
      first?'两半第一名相同，仍有其他行动与它接近。':
      !above(top,own)?'两半第一名相同，但至少一半与所选难分高低。':'两半第一名相同，估值仍受后续打法影响。';
    const advice=better!=null?'可先复练'+label(better)+'。':changed&&!first?'暂不建议改选。':'';
    const tags=i=>[i===own?'你选的':'',popular.includes(i)?'最常用':'',tops.includes(i)&&i!==own?
      (tops.length>1?'并列最高':'EV 最高'):''].filter(Boolean).join(' · ');
    const lines=ids.map(i=>'<div data-precise-row="'+i+'" class="'+(own===i?'pf-mine':'')+'">'+
      '<span>'+label(i)+(tags(i)?'<small>'+tags(i)+'</small>':'')+'</span><span>'+esc(pc(rows[i].frequency))+'</span>'+
      '<b>'+val(ev[i])+'</b><span>'+(own===i?'—':signed(ev[i]-ev[own]))+'</span></div>').join('');
    box.innerHTML='<div class="row"><span>'+identity(t)+' · '+suited(t.hero)+' · '+fmt(m.samples)+' 组</span><button id="pf-precision-back">回看原表</button></div>'+
      '<h2>'+(tops.length>1?'并列最高':'本次估值最高')+' · '+namesOf(tops)+'</h2>'+
      '<div class="pf-precision-pick">'+selection+'</div>'+
      '<div class="pf-halves">'+summary+advice+'</div>'+
      responseNote(t,m,rows,[rows.map(a=>a.breakdown)])+
      '<div class="pf-result"><div><span>行动</span><span>训练频率</span><span>EV · BB</span><span>相对所选</span></div>'+lines+'</div>'+
      (ids.length<rows.length?'<p class="pf-equivalent">'+(r.i!==own?label(own):'覆盖对手筹码的加注')+'与全压等效，超额退回，频率合并。</p>':'')+
      '<div class="pf-mixture"><span>相对混合打法 <b data-precision-gap>'+signed(mixGap)+' BB</b>'+(near?' · 难分高低':'')+'</span>'+
        '<span>混合 EV <b>'+val(m.mix_ev)+'</b> · 差值标准误 <b>'+val(se)+'</b></span></div>'+
      '<details><summary>各项误差与计算方法</summary>'+
      '<p>收益和误差均为 BB。按训练频率加权得到混合 EV，标准误为 '+val(m.mix_se)+'。差值用同一批牌逐手相减，超过 3 倍配对标准误才视为明显。建议改选还要求两半各自都明显领先。</p>'+
      '<div class="pf-result"><div><span>行动</span><span>前半 EV</span><span>后半 EV</span><span>与所选差值标准误</span></div>'+
      ids.map(i=>'<div data-precise-part="'+i+'"><span>'+label(i)+'</span><span>'+val(m.halves[0].ev[i])+'</span>'+
        '<span>'+val(m.halves[1].ev[i])+'</span><span>'+val(rows[i].difference_se[own])+'</span></div>').join('')+'</div>'+
      '<p>固定首次训练的后续打法。两档精算和首次估值各用独立发牌。换策略对比会额外重训两次，不改成绩。</p></details>'+
      '<div class="pf-precision-foot"><button id="pf-robust" title="换两份后续打法，用独立发牌比较三次，不改成绩">'+
        (p.job&&p.target==='robust'?'停止等待':p.robust?'查看策略对比':p.error&&p.target==='robust'?'重试策略对比':'换策略再算')+'</button>'+
      (p.count<fullCount?'<button id="pf-precise-more">'+(p.job&&p.target===fullCount?'停止等待':p.error&&p.target===fullCount?'重试 131,072 组':'加到 131,072 组')+'</button>':'<span>首次策略 · 不改成绩</span>')+'</div>'+
      (p.job&&p.target==='robust'?'<small role="status">保留首次策略，另训两份，分别用新牌验证…</small>':'')+
      (p.error?'<small role="alert">'+esc(p.error)+' 已保留本档估值。</small>':'');
    notePanel(t,p,box);
    $('pf-precision-back').onclick=()=>closePrecision(t);
    for(const [button,target] of [[$('pf-precise-more'),fullCount],[$('pf-robust'),'robust']]){
      if(!button)continue;
      button.disabled=!!p.job&&p.target!==target;
      button.onclick=()=>{
        if(p.job){p.job.abort();p.job=null;precisionPanel(t);}
        else precise(t,target);
      };
    }
  }

  function branchPanel(t,p,box){
    const r=t.result,m=p.branch,rows=m.profiles,actions=r.res.adaptive.actions;
    const ids=actionOrder(actions).filter(i=>representative(m,i)===i);
    const own=representative(m,r.i),others=ids.filter(i=>i!==own);
    const label=i=>name(t,actions[i===own?r.i:i]);
    const value=x=>precisionBB(x,t.c.bb),signed=x=>(x>0?'+':'')+value(x);
    const leader=f=>ids.filter(i=>f.ev[i]===Math.max(...f.ev));
    const wins=(f,i,j)=>f.ev[i]-f.ev[j]>3*f.difference_se[i][j]&&
      continuationConflict(r.res.position,{...actions[j],ev:f.ev[j]},{...actions[i],ev:f.ev[i],se:f.se[i]},-1)===null;
    const common=ids.find(i=>rows.every(f=>ids.every(j=>i===j||wins(f,i,j))));
    const change=rows.slice(0,3).filter((f,k)=>!leader(f).some(i=>leader(rows[k+3]).includes(i))).length;
    const confident=others.find(i=>rows.every(f=>wins(f,i,own)));
    // Pick a starting comparison using the smaller, selection-only batches.
    // All displayed deltas below come from the separate validation deals.
    const weight=i=>p.robust.strategy[i];
    const best=others.reduce((a,b)=>weight(a)>weight(b)||weight(a)===weight(b)&&
      rows.slice(0,3).reduce((s,f)=>s+f.selection_ev[a]-f.selection_ev[b],0)>=0?a:b);
    const focus=others.includes(p.focus)?p.focus:best;
    const topCounts=ids.map(i=>[i,rows.filter(f=>leader(f).includes(i)).length]).filter(x=>x[1]).sort((a,b)=>b[1]-a[1]);
    const headline=common!=null?'两种模型都支持'+label(common):change?'换模型后，EV 最高的行动变了':
      topCounts.length===1?label(topCounts[0][0])+'的 EV 六次都最高，但有时优势很小':'各次训练中 EV 最高的行动不同';
    const worse=f=>ids.some(i=>wins(f,i,own));
    const losses=rows.filter(worse).length;
    const judgment=common===own?'在六次验证中都明显领先。':confident!=null?
      label(confident)+'在六次验证中都明显更高。':losses?
      '有 '+losses+' 次明显落后，暂时没有同一项每次都明显胜出。':'六次验证中都没有明显落后。';
    const maxGap=Math.max(...rows.map(f=>Math.max(...f.ev)-f.ev[own]));
    const before=m.baseline_validated_max_regret,after=m.validated_max_regret;
    const proposed=ids.filter(i=>m.strategy[i]>0);
    const changeText=value(before)===value(after)?'与原方案接近':after<before?'比原方案缩小 '+value(before-after)+' BB':'比原方案扩大 '+value(after-before)+' BB';
    const useful=after<Math.min(before,maxGap)&&value(after)!==value(Math.min(before,maxGap));
    box.innerHTML='<div class="row"><span>'+identity(t)+' · '+suited(t.hero)+' · 换应对模型</span><button id="pf-precision-back">回看原表</button></div>'+
      '<h2 id="pf-branch-title">'+headline+'</h2>'+
      '<div class="pf-precision-pick">你选了'+label(own)+'。'+judgment+'</div>'+
      '<p class="pf-branch-context">EV 最高次数（含并列）<br>'+topCounts.map(([i,n])=>label(i)+' '+n+' 次').join(' · ')+
        '。'+(change?'同样的三组牌中，有 '+change+' 组换模型后换了最高项。':'同一组牌换模型后，最高项仍有重合。')+'</p>'+
      '<div class="pf-contrast"><label for="pf-alternative">与所选比</label><select id="pf-alternative">'+
        others.map(i=>'<option value="'+i+'" '+(i===focus?'selected':'')+'>'+label(i)+'</option>').join('')+'</select></div>'+
      '<div id="pf-branch-deltas" aria-live="polite"></div>'+
      '<h3>把两种模型都考虑进去</h3>'+
      '<div class="pf-weights">'+proposed.map(i=>'<span data-branch-weight="'+i+'">'+label(i)+' <b>'+esc(pc(m.strategy[i]))+'</b></span>').join('')+'</div>'+
      '<p class="pf-losses">六次验证中，距最高 EV 最多差多少<br>你的选择 <b data-branch-own>'+value(maxGap)+'</b> · 原方案 <b data-branch-old>'+value(before)+'</b> · 新方案 <b data-branch-new>'+value(after)+'</b> BB</p>'+
      '<p id="pf-branch-outcome">'+changeText+'。'+(useful?'只在这六次验证中占优，换一批策略可能更差。':'本次验证不足以建议改用新方案。')+'</p>'+
      '<details id="pf-branch-details"><summary>每次验证的最高项与误差</summary>'+
        '<div class="pf-result"><div><span>应对</span><span>最高项</span><span>高出所选</span><span>标准误</span></div>'+
        rows.map((f,k)=>{
          const top=leader(f),i=top.includes(own)?own:top[0];
          return '<div data-branch-profile="'+k+'"><span>'+familyTitle(k)+'</span><span>'+top.map(label).join('、')+
            '</span><b>'+value(f.ev[i]-f.ev[own])+'</b><span>'+value(f.difference_se[i][own])+'</span></div>';
        }).join('')+'</div><p>原模型只在抽到全压时训练对手的应对。扩展模型对每组牌都模拟全压。若其余玩家只能跟注或弃牌，还会分别计算前两人的跟注和弃牌。两种模型都会重新训练其他行动，结果均为估算。</p>'+
        '<p>每份策略先用 32,768 组牌选比例，再用 131,072 组新牌检验。两模型同号行共享训练种子和验证发牌。收益与标准误单位为 BB。只比较这些应对，无法证明均衡。</p></details>'+
      responseNote(t,m,actions,rows.map(f=>f.response_counts))+
      '<div class="pf-precision-foot"><button id="pf-branch-return">回到三次结果</button><span>不改成绩</span></div>';
    function contrast(j){
      p.focus=j;
      const scores=rows.map(f=>({gap:f.ev[j]-f.ev[own],se:f.difference_se[j][own],
        direction:wins(f,j,own)?1:wins(f,own,j)?-1:0}));
      const reverse=scores.slice(0,3).filter((v,k)=>v.direction*scores[k+3].direction<0).length;
      const result=reverse?'有 '+reverse+' 组在换模型后明显反转。':
        scores.every(v=>v.direction===1)?'六次都明显高于你的选择。':
        scores.every(v=>v.direction===-1)?'六次都明显低于你的选择。':'没有一致的明显优势。';
      const cell=v=>'<span data-branch-gap>'+signed(v.gap)+'<small>± '+value(v.se)+'</small></span>';
      $('pf-branch-deltas').innerHTML='<div class="pf-delta-grid"><div><span>差值 · BB</span><span>原应对</span><span>扩展应对</span></div>'+
        scores.slice(0,3).map((v,k)=>'<div><span>第 '+(k+1)+' 组</span>'+cell(v)+cell(scores[k+3])+'</div>').join('')+
        '</div><p>'+label(j)+'减去'+label(own)+'。'+result+'</p><small>± 为配对标准误，超过三倍且通过后续打法检查才算明显。</small>'+
        '<details class="pf-detail" id="pf-branch-values"><summary>查看两个行动各自的 EV</summary>'+
        '<div class="pf-delta-grid"><div><span>EV · BB</span><span>'+label(own)+'</span><span>'+label(j)+'</span></div>'+
        rows.map((f,k)=>'<div><span>'+familyTitle(k)+'</span><span data-branch-ev>'+signed(f.ev[own])+'</span><span data-branch-ev>'+signed(f.ev[j])+'</span></div>').join('')+'</div></details>';
    }
    contrast(focus);
    $('pf-alternative').onchange=e=>contrast(Number(e.target.value));
    $('pf-precision-back').onclick=()=>closePrecision(t);
    $('pf-branch-return').onclick=()=>precise(t,'robust');
  }

  function robustPanel(t,p,box){
    const r=t.result,m=p.robust,actions=r.res.adaptive.actions,own=representative(m,r.i);
    const ids=actionOrder(actions).filter(i=>representative(m,i)===i);
    const label=i=>name(t,actions[i===own?r.i:i]),titles=['首次','重训一','重训二'];
    const value=n=>{
      const x=n/t.c.bb;
      return Math.abs(x)<1e-9?'0':decimal(x,Math.abs(x)<.0005?6:3);
    };
    const signed=n=>(n/t.c.bb>=1e-9?'+':'')+value(n);
    // Choose the mix on the small batches only. Every displayed comparison
    // below is made on holdout deals, within a single continuation policy.
    const rows=m.profiles.map(f=>{
      const peak=Math.max(...ids.map(k=>f.ev[k]));
      const leaders=ids.filter(i=>f.ev[i]===peak);
      const top=leaders.includes(own)?own:leaders[0];
      const gap=peak-f.ev[own],se=f.difference_se[top][own];
      const clear=leaders.length===1&&ids.every(i=>i===top||peak-f.ev[i]>3*f.difference_se[top][i]);
      return {leaders,gap,se,clear,lead:gap>3*se,ev:f.strategy_ev,change:f.strategy_ev-f.ev[own],error:f.vs_strategy_se[own]};
    });
    const first=rows[0].leaders,different=rows.some(row=>row.leaders.join()!==first.join());
    const stable=!different&&rows.every(row=>row.clear);
    // A different winner can be a sampling fluctuation. Reserve "明显"
    // for a pair of winners that actually separate in both directions.
    const reversal=different&&rows.some((a,i)=>rows.some((b,j)=>a.leaders.some(x=>b.leaders.some(y=>
      m.profiles[i].ev[x]-m.profiles[i].ev[y]>3*m.profiles[i].difference_se[x][y]&&
      m.profiles[j].ev[y]-m.profiles[j].ev[x]>3*m.profiles[j].difference_se[y][x]))));
    const heading=stable?'三次都明显领先 · '+label(first[0]):different?
      (reversal?'后续打法不同，EV 最高的行动也不同':'EV 最高的行动不同，但差距不够明显'):
      first.length>1?'三次都有并列最高项':'三次最高都是'+label(first[0])+'，仍有接近的选项';
    const behind=rows.filter(row=>row.lead).length;
    const improve=rows.filter(row=>row.change>3*row.error).length;
    const worse=rows.filter(row=>row.change< -3*row.error).length;
    const proposed=ids.filter(i=>m.strategy[i]>0);
    const same=proposed.length===1&&proposed[0]===own;
    const maxGap=Math.max(...rows.map(row=>row.gap));
    const failed=!same&&m.validated_max_regret>=maxGap;
    const outcome=same?'方案与你选的行动相同。':
      improve||worse?'方案 EV '+[improve&&improve+' 次明显更高',worse&&worse+' 次明显更低'].filter(Boolean).join('，')+'。':
        '三次都没和你的选择拉开明显差距。';
    box.innerHTML='<div class="row"><span>'+identity(t)+' · '+suited(t.hero)+' · 换策略对比</span><button id="pf-precision-back">回看原表</button></div>'+
      '<h2 id="pf-robust-title">'+heading+'</h2>'+
      '<div class="pf-precision-pick">你选了'+label(own)+' · '+(behind?'有 '+behind+' 次明显落后':'没有一次明显落后')+'</div>'+
      responseNote(t,m,actions,m.profiles.map(f=>f.response_counts))+
      '<div class="pf-result pf-scenarios"><div><span>训练</span><span>EV 最高项</span><span>高出 BB</span><span>标准误</span></div>'+
      rows.map((row,i)=>'<div data-profile="'+i+'"><span>'+titles[i]+'</span><span>'+row.leaders.map(label).join('、')+
        '</span><b>'+value(row.gap)+'</b><span>'+value(row.se)+'</span></div>').join('')+'</div>'+
      (ids.length<actions.length?'<p class="pf-equivalent">'+(r.i===own?'覆盖对手筹码的加注':label(own))+'与全压等效，按一项比较。</p>':'')+
      '<h3>尽量缩小最大 EV 差</h3>'+
      '<div class="pf-weights">'+proposed.map(i=>'<span data-weight="'+i+'">'+label(i)+' <b>'+esc(pc(m.strategy[i]))+'</b></span>').join('')+'</div>'+
      '<p class="pf-losses">'+(failed?'独立验证时，最大差距未缩小':'与各自最高项的最大差距（独立验证）')+
        '<br>你的选择 <b>'+value(maxGap)+' BB</b> · 方案 <b>'+value(m.validated_max_regret)+' BB</b></p>'+
      '<p class="pf-robust-result">'+outcome+'</p>'+
      '<details id="pf-robust-details"><summary>方案与所选的收益差和误差</summary>'+
        '<div class="pf-result"><div><span>训练</span><span>方案 EV</span><span>相对所选</span><span>标准误</span></div>'+
        rows.map((row,i)=>'<div data-policy-gap="'+i+'"><span>'+titles[i]+'</span><span>'+value(row.ev)+
          '</span><b>'+signed(row.change)+'</b><span>'+value(row.error)+'</span></div>').join('')+'</div>'+
        '<p>每行用同一批牌比较，差值超过 3 倍配对标准误才算明显。收益与误差均为 BB。“相对所选”为正，表示方案 EV 更高。</p>'+
        '<p>保留首次训练，独立重训两次。每种后续打法先用 '+fmt(m.selection_samples)+' 组牌选出同一套行动比例，'+
        '再用另外 '+fmt(m.validation_samples)+' 组验证上面的差距。首次沿用本手两档精算的发牌。</p></details>'+
      '<small>只比较这三种后续打法，不保证均衡。</small>'+
      (hasBranch(t)?'<div class="pf-switch"><button id="pf-branch">'+(p.job&&p.target==='branch'?'停止等待':p.branch?'查看两模型对比':p.error&&p.target==='branch'?'重试换应对模型':'换应对模型')+
        '</button><small role="status">'+(p.job&&p.target==='branch'?'正在加练全压后的应对，保留当前结果…':'全压后对手换一种打法，结论还成立吗？')+'</small></div>':'')+
      '<div class="pf-precision-foot"><button id="pf-robust-return">回到单手精算</button><span>不改成绩</span></div>';
    $('pf-precision-back').onclick=()=>closePrecision(t);
    const back=$('pf-robust-return'),branch=$('pf-branch');
    if(branch){
      branch.disabled=!!p.job&&p.target!=='branch';
      branch.onclick=()=>{
        if(p.job){p.job.abort();p.job=null;precisionPanel(t);}
        else precise(t,'branch');
      };
    }
    back.disabled=!!p.job;
    if(p.job&&p.target!=='branch')back.textContent='正在精算…';
    if(p.error)back.insertAdjacentHTML('afterend','<small role="alert">'+esc(p.error)+'</small>');
    back.onclick=()=>precise(t,p.count);
  }

  function adjustment(model,row,actions,label,average=false){
    const count=model?.adjustment_per_class,before=row?.before_adjustment;
    if(!count||!Array.isArray(before)||before.length!==actions.length||!before.every(Number.isFinite))return '';
    return '<div class="pf-tuning"><p>'+row.class+' · '+(average?'每次训练后调整行动频率，最后取三次的平均值。':'表中显示调整后的行动频率。')+
      '每次先训练 '+fmt(model.train_samples)+' 次，再为每类手牌另发 '+fmt(count)+' 组牌，调整这一步各行动的频率。最终 EV 用另一批牌估算。</p>'+
      '<div><span>行动</span><span>原始频率</span><span>调整后</span></div>'+
      displayRows(actions,(a,i)=>representative(model,i)!==i?'':'<div data-tuning="'+i+'"><span>'+label(a)+'</span><span>'+esc(pc(before[i]))+
        '</span><b>'+esc(pc(row.frequencies[i]))+'</b></div>').join('')+
      '<p>原始频率来自 MCCFR 自我对弈。每对行动用收益差除以两倍配对标准误，限制在 −1 到 1 之间，再乘两项原始频率的乘积，向较高收益的一方分配。每项最多增至原来的两倍，不保证均衡。</p></div>';
  }
  // Always compare the same two real actions. Per-run uncertainty
  // belongs to that paired difference, never to the three-fit mean.
  function pairedReport(t,ref){
    const {rows,i,verified:v,res}=t.result;
    if(!v)return '';
    const own=representative(res.adaptive,i);
    const other=v.alternatives[own]??(own===ref?
      rows.map((_,k)=>k).filter(k=>k!==own&&representative(res.adaptive,k)===k)
        .sort((a,b)=>v.rows[b].ev-v.rows[a].ev)[0]:ref);
    if(other==null)return '';
    const captions=['首次','重训一','重训二','换牌'];
    const fold=rows.findIndex(a=>a.action==='fold');
    const gap=v.runs.map(run=>{
      const a=run[other],b=run[own];
      const leads=(x,y,k)=>clearlyAhead(x,y,k)&&continuationConflict(res.position,y,x,fold)===null;
      return {diff:a.ev-b.ev,se:a.difference_se[own],ahead:leads(a,b,own),behind:leads(b,a,other)};
    });
    const wins=gap.filter(x=>x.ahead).length,losses=gap.filter(x=>x.behind).length;
    return '<details class="pf-pairs" data-reference="'+other+'"><summary>逐次比较 · '+name(t,rows[other])+'，'+wins+' 次明显领先</summary>'+
      '<p>'+name(t,rows[other])+' 减去你选的'+name(t,rows[i])+'，正数表示前者收益更高。单位为筹码。</p>'+
      '<div><span>评估</span><span>EV 差</span><span>配对标准误</span><span>结果</span></div>'+
      gap.map((g,k)=>'<div data-pair="'+k+'"><span>'+captions[k]+'</span><b>'+(g.diff>0?'+':'')+decimal(g.diff)+'</b><span>'+decimal(g.se)+'</span><span>'+(g.ahead?'对照高':g.behind?'你选的高':'难区分')+'</span></div>').join('')+
      '<p>你的选择明显领先 '+losses+' 次。前三行共用一批评估牌，末行只换评估牌。这里只比较这两个行动。计分时还会检查其他打法下的结果是否一致。</p></details>';
  }

  function estimates(t,clear,previous){
    const result=t.result,{rows,i,res,verified:v}=result,exact=jam(t.c);
    const box=$('pf-estimates');
    const captions={mean:'三次训练共用同一批牌，频率和 EV 取平均。',
      first:'首次训练和首次发牌。',redraw:'沿用首次训练，只换一批评估牌。'};
    const tabs=prompt.querySelectorAll('[data-estimate]');
    function show(source){
      result.source=source;
      tabs.forEach(b=>b.setAttribute('aria-pressed',b.dataset.estimate===source));
      const average=source==='mean';
      const values=average?v.rows:source==='redraw'?v.redraw:rows;
      const peak=Math.max(...values.map(a=>a.ev));
      const caption=v?captions[source]:'翻前自我对弈。';
      const ref=representative(res.adaptive,values.findIndex(a=>a.ev===peak));
      const own=representative(res.adaptive,i);
      const delta=peak-values[i].ev;
      const tied=values.some((a,k)=>k!==ref&&representative(res.adaptive,k)===k&&a.ev===peak);
      const bestName=name(t,rows[ref]);
      const certain=exact||clear;
      const heading=(exact?(result.close?'近似等价 · ':'最高 EV · '):
        v?'四次均明显领先 · ':'本次明显领先 · ')+bestName;
      const alternative=v?.alternatives[own];
      const title=certain?heading:result.bad&&alternative!=null?'复练建议 · '+name(t,rows[alternative]):
        result.conflict&&!v&&result.original?.bad?'确认后再判分':'还不能确定哪项更好';
      $('pf-verdict').textContent=title;
      const precision=delta>0&&delta<.0005?6:3;
      const high=decimal(peak,precision);
      const emphasis=delta>0?'比你的选择高 '+(delta/t.c.bb<.0005?'不到 0.001':decimal(delta/t.c.bb,3))+' BB':
        own===ref&&!tied?'你选了最高项':'你的选择与最高项等值';
      const lead=certain?'EV':(tied?'并列最高':average?'均值最高':'估值最高')+' · '+bestName+'　EV';
      const top='<div class="pf-leader" data-leading="'+ref+'"><span>'+lead+' <b>'+high+'</b> 筹码</span><strong>'+emphasis+'</strong></div>';
      const selected='<span>你选了 <b>'+name(t,rows[i])+'</b></span><span>EV <b>'+decimal(values[i].ev)+
        '</b></span><span>距最高 <b>'+decimal(peak-values[i].ev)+'</b></span>';
      box.innerHTML=top+(i!==ref?'<div class="pf-pick">'+selected+'</div>':'')+
        '<div class="pf-caption">'+(exact?'全压或弃牌。':caption)+'单位为筹码。</div>'+
        '<div class="pf-result"><div><span>行动</span><span>'+(exact?'求解频率':average?'平均频率':'训练频率')+
        '</span><span>'+(average?'平均 EV':'EV')+'</span><span>距最高</span></div>'+
        displayRows(values,(a,k)=>{
          if(representative(res.adaptive,k)!==k)return '';
          const mine=representative(res.adaptive,i)===k;
          const other=v?.alternatives[k];
          const comparison=other!=null?'四次低于'+name(t,rows[other]):'';
          const label=mine?(i===k?'你选的':'与你的选择等效'):ref===k?(tied?'并列最高 EV':'最高 EV'):'';
          const muted=mine&&comparison?'<small>'+comparison+'</small>':'';
          return '<div data-index="'+k+'" data-result="'+a.action+'" data-to="'+a.to+'" '+
            (comparison?'data-beaten-by="'+other+'" ':'')+
            'class="'+(mine?'pf-mine ':'')+(result.best===k&&clear?'pf-best':'')+'"><span>'+name(t,rows[k])+
            (label?'<small>'+label+'</small>':'')+muted+'</span><span>'+esc(pc(a.f))+'</span><b>'+decimal(a.ev)+
            '</b><span>'+decimal(peak-a.ev)+'</span></div>';
        }).join('')+'</div>'+coveredNote(t,res.adaptive)+
        (exact?'':responseNote(t,res.adaptive,rows,[values.map(a=>a.breakdown)]))+pairedReport(t,ref);
      if(exact)return;
      const hand=(average?v.entries:result.entries).find(r=>r.class===handLabel(t.hero));
      const detail=adjustment(res.adaptive,hand,rows,a=>name(t,a),average);
      $('pf-tuning-note').innerHTML=detail?'<details class="pf-detail"><summary>对比调整前后的行动频率</summary>'+detail+'</details>':'';
      const paths=prompt.querySelector('.ev-paths')||previous;
      paths?.remove();
      const indices=actionOrder(values).filter(k=>representative(res.adaptive,k)===k);
      const actions=indices.map(k=>({...values[k],switch_to:indices.map(j=>values[k].switch_to?.[j])}));
      const model={actions,indices,samples:res.adaptive.samples*(average?3:1),pooled:average};
      const mine=indices.indexOf(own);
      mountEvBreakdown($(v?'pf-review':'pf-tuning-note'),model,t.c.bb,mine,a=>name(t,a),paths);
    }
    tabs.forEach(b=>b.onclick=()=>show(b.dataset.estimate));
    show(v?(result.source||'mean'):'first');
  }

  function feedback(t){
    const paths=prompt.querySelector('.ev-paths');
    const {rows,best,i,loss,close,bad,res,entries,conflict,reason,unique,verified:review}=t.result;
    const exact=jam(t.c),pick=rows[i],top=rows[best],c=t.c;
    const pending=!review&&conflict&&t.result.original?.bad;
    const status=t.study?'范围复练 · 未计分':pending?'尚未完成复核 · 未计分':conflict?'仅供参考 · 未计分':bad?'建议复练':
      close?exact?'近似混合策略':'难以区分 · 未计分':exact?'符合求解策略':'模拟 EV 最高';
    const caveat=!review?'':review.changed?'复核时最高项有变化':conflict?'本题估值需谨慎':!review.clear?'多项行动难分高低':'';
    const retained=!t.study&&t.result.previousMiss&&!t.result.correct&&!bad;
    const other=review?.alternatives[i];
    const clear=!conflict&&(exact||(review?review.clear:unique));
    const why=(()=>{
      if(exact){
        const r=entries.find(x=>x.class===res.class);
        return c.spot==='push'?'你全压后，大盲用 '+pc(r.opponent_frequency)+' 的范围跟注。被跟注时你的底池份额为 '+pc(r.showdown_equity)+'。':
          '面对小盲全压，你的底池份额为 '+pc(r.showdown_equity)+'。跟注需要 '+pc((res.effective_stack-c.ante-c.bb)/(2*res.effective_stack))+' 才能回本。';
      }
      if(pending)return '';
      if(other!=null){
        const gap=review.rows[other].ev-review.rows[i].ev;
        return name(t,rows[other])+' 四次都明显优于'+name(t,pick)+'，前三次平均多 '+decimal(gap)+' 筹码。'+
          (conflict?reason:clear?'':'其他行动的排名仍不确定。');
      }
      if(conflict)return reason+(review&&review.alternatives.every(k=>k==null)?
        '没有一对行动能在四次估值中都拉开明显差距。':'');
      if(close)return (review?'没有同一个行动四次都明显胜过你的选择。':'抽样波动可能影响排序。')+'本次不记错，差值不计入平均。';
      if(bad)return '你的选择在本次估值中明显落后。';
      return top.action==='all_in'||top.action==='raise_to'?
        '首次发牌中，翻前直接收池的比例为 '+pc(top.all_fold_frequency)+'。':'';
    })();
    const stress=res.jam_check;
    const extra=stress?'<div class="pf-stress"><div>只允许对手跟注或弃牌</div><strong>全压 EV '+decimal(stress.ev)+'</strong> · '+
      (stress.check_ev!=null?'过牌到底 EV '+decimal(stress.check_ev):'无人跟注且直接获胜 '+pc(stress.uncontested_frequency))+
      '<div>可回应的对手全部弃牌 · 基础模拟 '+pc(stress.base_all_fold_frequency)+'，复核 '+pc(stress.all_fold_frequency)+'</div>'+
      '<details><summary>查看各席跟注率</summary>'+stress.responses.map(v=>'<div>'+seats(c.n)[v.seat]+' 补 '+money(v.call_add,c.bb)+'<b>'+pc(v.call_frequency)+'</b></div>').join('')+
      '<p>按公开行动估计范围，再单独训练全压后的跟弃。多人结果受模型和抽样影响。</p></details></div>':'';
    const note=exact?'双人全压或弃牌 · '+fmt(res.iterations)+' 轮。胜平负来自全量发牌计数。'+
      (res.refined?'已复核双方各 169 类手牌。':'')+
      '双方分别改用最佳回应，合计可多赢 '+decimal(res.nash_conv_bb,8)+' BB / 手。':
      '每次训练 '+fmt(res.adaptive.train_samples)+' 次，固定策略后用 '+fmt(res.adaptive.samples)+' 组牌估值。'+
      (i===best?'':'首次与最高项差值的标准误为 '+decimal(top.difference_se[i])+' 筹码。')+
      '每项收益来自同一批发牌。翻后使用固定策略，有限次训练不能保证均衡。';
    const compare=exact?'':'<details class="pf-detail"><summary>对照基础模拟和近似牌表</summary>'+
      '<div class="pf-result pf-alt"><div><span>行动</span><span>牌表频率</span><span>基础 EV</span></div>'+
      displayRows(res.evaluation.actions,r=>'<div data-base="'+r.action+'"><span>'+name(t,r)+'</span><span>'+esc(pc(res.book.actions.find(a=>same(a,r))?.frequency))+'</span><b>'+decimal(r.ev)+'</b></div>').join('')+'</div>'+
      '<p>基础模拟按固定规则应对。牌表只提供近似频率，未收录的金额以横线表示。'+
      (res.book.projection.exact?'':'该牌表采用邻近的 '+res.book.projection.depth_bb+' BB 深度。')+'</p>'+extra+'</details>';
    const panel='<section id="pf-review" aria-label="稳定性复核"></section>';
    prompt.innerHTML=(exact?'':'<div id="pf-original">')+'<div class="pf-role '+(bad&&!t.study?'pf-warn':'')+'">'+status+' · '+identity(t)+'　'+combo(t.hero).map(s=>s[0]+symbols[s[1]]).join(' ')+'</div>'+
      '<h2 id="pf-verdict"></h2>'+
      (exact?'':policyNote(t,res.adaptive,!!review))+
      (exact?'':'<div id="pf-check-tools"><button id="pf-precise"></button>'+(!review?panel:'')+'</div><div id="pf-precision-error" role="alert" hidden></div>')+
      (caveat?'<div class="pf-caution">'+caveat+(bad?' · 你的选择仍落后':'')+'</div>':'')+
      (review?'<div class="pf-views" role="group" aria-label="选择估值"><button data-estimate="mean">三次均值</button><button data-estimate="first">首次</button><button data-estimate="redraw">换牌</button></div>':'')+
      '<div id="pf-estimates" aria-live="polite"></div>'+
      (why||retained?'<p class="pf-why">'+esc(why)+(retained?' 已保留原错题。':'')+'</p>':'')+
      (exact?'':'</div><section id="pf-precision" aria-label="固定首次策略精算" hidden></section>')+
      '<div class="pf-nav"><button id="pf-retry">重试</button><button id="pf-range">范围分析</button><button id="pf-next" class="pf-green">下一手 →</button></div>'+
      (exact?'':'<div id="pf-original-more">'+(review?panel:'')+'<div id="pf-tuning-note"></div>')+
      compare+'<details class="pf-detail"><summary>EV 从决策前算起 · 筹码</summary><p>'+esc(note)+'</p>'+(exact?'<p>只计算小盲全压或弃牌、大盲跟注或弃牌的无抽水模型。近似混合表示双方行动都有一定频率，或收益差极小。</p>':'<p>差距超过三倍配对标准误且去掉任意一组仍领先，才认为有明显差距。首答四次都明显落后于当次最高项和同一个替代行动，不同模型的结论一致，且有行动四次都未明显落后，才计入错题。</p><p>差距不明显或不同模型的结论相反时，不计分，也不移除已有错题。平均差只统计已计分的首答。复核后按三次平均 EV 计算与最高项的差距。切换表格或重试不改变首答成绩。</p>')+'</details>'+(exact?'':'</div>');
    estimates(t,clear,paths);
    if(!exact){reviewPanel(t);precisionPanel(t);}
    $('pf-retry').onclick=()=>question(t);
    $('pf-next').onclick=()=>deal(c);
    $('pf-range').onclick=()=>{
      // Both precision views use the first fit, independent of the source
      // selected in the hidden answer table. Keep that selection on return.
      const r=t.result,p=r.precision,m=p?.open&&sameOwner(r)&&p[p.comparing?'robust':p.count];
      if(!m)return openChart(t,({mean:'average',redraw:'redraw'})[r.source]||'adaptive');
      openChart(t,'adaptive',r,p.comparing?
        {ev:p.robust.profiles[0].ev,count:p.robust.validation_samples,label:'策略对比 · 首次训练验证'}:
        {ev:m.actions.map(a=>a.ev),count:m.samples,label:'首次训练 · 单手精算'});
    };
  }

  function combinations(label){
    const list=[];
    for(const x of suits)for(const y of suits){
      if(label[0]===label[1]?suits.indexOf(x)>=suits.indexOf(y):(x===y)!==(label[2]==='s'))continue;
      list.push(label[0]+x+label[1]+y);
    }
    return list;
  }
  const suited=h=>combo(h).map(v=>'<span class="pf-'+v[1]+'">'+v[0]+symbols[v[1]]+'</span>').join(' ');
  // Viewing the answer in advance permanently ungrades this deal. No
  // action, mistake record or synthetic answer is submitted for inspection.
  async function studyRange(t){
    if(t!==current||busy)return;
    const field=$('pf-to');
    if(field&&(field.value||field.validity.badInput)&&!field.reportValidity())return;
    const total=field?.valueAsNumber;
    const exact=jam(t.c),c=withWager(t,total);
    const q=request(c,t.hero,t.s);
    const {id,signal}=start();
    prompt.innerHTML='<h2>正在计算 169 类手牌…</h2><button id="pf-back">取消</button>';
    $('pf-back').onclick=()=>{serial++;controller.abort();busy=false;question(t);};
    try{
      let report=t.preview;
      if(!report||c.include!==t.c.include||c.second!==t.c.second){
        const res=exact?await output('hu_jam',headsRequest(t),signal):
          await output('preflop_drill',{...q,...training(c),inspect:true,adaptive:true,table:true,budget_ms:2000},signal);
        if(id!==serial)return;
        if(!exact){
          checkState(res,q,c);
          if(!res.inspected||res.answer||!res.evaluation?.review_ready||res.adaptive?.training_seed!==policySeed(t)||
             res.adaptive.seed!==t.s||res.adaptive.actions.length!==res.choices.length||
             !res.choices.every((a,i)=>same(a,res.adaptive.actions[i]))||res.book?.table?.length!==169)
            throw Error(res.adaptive_error||'局面信息或训练结果不完整。');
        }
        const entries=exact?res[c.spot==='push'?'shove':'call']:res.adaptive.table;
        if(entries?.length!==169||new Set(entries.map(r=>r.class)).size!==169)
          throw Error('范围没有覆盖所有起手牌。');
        report={res,entries};
      }
      if(!exact)t.data.choices=report.res.choices;
      Object.assign(t,{study:true,q,c,preview:report});
      busy=false;question(t);
      openChart(t,'adaptive',report);
    }catch(e){
      if(id!==serial)return;
      busy=false;question(t);
      prompt.insertAdjacentHTML('beforeend','<p role="alert">'+esc(e.message)+'</p>');
    }
  }
  function openChart(t,source="adaptive",report=t.result,precision=null){
    const {res,entries}=report,exact=jam(t.c),grid=$('pf-grid'),info=$('pf-info');
    const tag=handLabel(t.hero);
    let role=t.c.spot==='push'?'shove':'call',chosen=tag,hero=t.hero,filter=-1;
    const bar=$('pf-chart-bar');
    $('pf-chart-library').hidden=exact;
    const palette=['#27567e','#18705c','#a35c28','#ac4343','#87324c','#734982','#3c638e','#63622e'];
    const key=h=>combo(h).sort().join('');
    const estimates=new Map([[key(t.hero),res.adaptive?.actions]]);
    let pending,failed='';
    const verified=report.verified;
    const redraws=new Map([[key(t.hero),verified?.redraw]]);
    const cancel=()=>{pending?.abort();pending=null;failed='';};
    // Keep the specific-combination holdout and the whole-class study
    // separate, including when changing actions or reopening the dialog.
    // Matrices stay with this exact decision. Never overwrite the fitted
    // frequencies, single-combination EVs or the grade with a study result.
    const study=report.rangeStudy??={};
    const rounds={reference:'原表',redraw:'换牌',refit:'重训'};
    let comparing=false,job,rangeIssue='',stage='reference';
    const base=res.adaptive?.actions||[];
    let left=exact?1:base.findIndex(a=>a.action==='raise_to'&&a.to===(t.c.second??t.c.include));
    if(left<0)left=base.findIndex(a=>a.action==='raise_to'||a.action==='all_in');
    if(left<0)left=1;
    left=representative(res.adaptive,left);
    let right=exact?0:base.findIndex(a=>a.action==='call'||a.action==='check');
    if(right<0||left===right)right=0;
    const stopRange=()=>{job?.abort();job=null;rangeIssue='';};
    const sign=(n,digits=3)=>(Number(n.toFixed(digits))>0?'+':'')+decimal(n,digits);
    const inBB=v=>v/t.c.bb;
    const vector=(x,n)=>Array.isArray(x)&&x.length===n&&x.every(Number.isFinite);
    function validateMatrix(r,q,phase){
      checkState(r,t.q,t.c);
      const m=r.range_eval,n=base.length;
      if(!r.inspected||r.answer||r.choices.length!==n||!r.choices.every((a,i)=>same(a,base[i]))||
         JSON.stringify(r.position)!==JSON.stringify(res.position)||m?.method!=='preflop_range'||
         m.seed!==q.seed||m.training_seed!==q.training_seed||m.samples_per_class!==q.range_samples||
         m.train_samples!==res.adaptive.train_samples||!vector(m.ev,n)||!vector(m.frequencies,n)||
         !Number.isFinite(m.mix_ev)||m.table?.length!==169||!m.table.every((row,k)=>
           row.class===entries[k].class&&Number.isFinite(row.reach)&&row.reach>=0&&row.reach<=1&&
           Number.isFinite(row.mix_ev)&&Number.isFinite(row.mix_se)&&row.mix_se>=0&&
           vector(row.frequencies,n)&&row.frequencies.every(p=>p>=0&&p<=1)&&
           Math.abs(row.frequencies.reduce((a,b)=>a+b,0)-1)<1e-7&&
           (phase==='refit'?row.reach===study.redraw.table[k].reach:
             row.frequencies.every((p,i)=>p===entries[k].frequencies[i]))&&
           vector(row.ev,n)&&vector(row.se,n)&&row.se.every(e=>e>=0)&&row.difference_se?.length===n&&
           row.difference_se.every(v=>vector(v,n)&&v.every(e=>e>=0)))||
         Math.abs(m.table.reduce((s,r)=>s+r.reach,0)-1)>1e-7)
        throw Error('局面或频率与当前训练不一致，请重新出题。');
      return m;
    }
    async function compare(count,phase='reference'){
      cancel();stopRange();
      source='adaptive';filter=-1;
      if(exact||study[phase]?.samples_per_class>=count){comparing=true;paint();return;}
      // Original practice seeds are uint32. Reserve disjoint safe-integer
      // regions for the two new random streams. Reuse the new deal stream
      // for the refit, not as a third independent batch of observations.
      const q={...t.q,inspect:true,adaptive:true,range_samples:count,
        seed:phase==='reference'?t.s:phase==='redraw'?(study.dealSeed??=2**32+seed()):study.redraw.seed,
        training_seed:phase==='refit'?(study.fitSeed??=2**33+seed()):res.adaptive.training_seed};
      const request=new AbortController();job=request;paint();
      try{
        const r=await output('preflop_drill',q,request.signal);
        if(job!==request||!chart.open||current!==t)return;
        study[phase]=validateMatrix(r,q,phase);
        if(phase==='reference')study.redraw=study.refit=null;
        stage=phase;comparing=true;
      }catch(e){
        if(job!==request||!chart.open)return;
        rangeIssue=e.message;
      }
      job=null;paint();
    }
    chart.onclose=()=>{cancel();stopRange();};
    function paint(){
      const matrix=comparing?study[stage]:study.reference;
      const phases=Object.keys(rounds).filter(k=>study[k]);
      bar.innerHTML=exact?'<div class="tabs"><button data-side="shove" aria-pressed="'+(role==='shove')+'">小盲全压</button><button data-side="call" aria-pressed="'+(role==='call')+'">大盲跟注</button></div><span>有效筹码 '+decimal(res.effective_stack/t.c.bb)+' BB · '+(role==='shove'?'全压 '+pc(res.shove_frequency):'面对全压跟注 '+pc(res.call_frequency))+'</span>':
        '<div class="tabs"><button data-source="adaptive" aria-pressed="'+(source==='adaptive')+'">'+(verified?'首次训练':'自我对弈')+'</button>'+(verified?'<button data-source="average" aria-pressed="'+(source==='average')+'">三次均值</button><button data-source="redraw" aria-pressed="'+(source==='redraw')+'">换牌</button>':'')+'<button data-source="book" aria-pressed="'+(source==='book')+'">近似牌表</button></div><span>'+t.c.n+' 人 · '+fmt(t.c.sb)+' / '+fmt(t.c.bb)+(t.c.ante?' · 前注 '+fmt(t.c.ante):'')+
          ' · '+identity(t)+' '+inBigBlinds(t.c.stacks?.[t.c.actor]??t.c.buy,t.c.bb)+' · '+esc(message(t.c))+'</span>';
      if(comparing&&study.redraw)bar.querySelector('[data-source=adaptive]').textContent='范围 EV';
      bar.querySelectorAll('[data-source]').forEach(b=>b.onclick=()=>{cancel();stopRange();comparing=false;source=b.dataset.source;filter=-1;paint();});
      bar.querySelectorAll('[data-side]').forEach(b=>b.onclick=()=>{role=b.dataset.side;filter=-1;paint();});
      const redraw=!exact&&source==='redraw';
      const learned=!exact&&(source==='adaptive'||redraw),average=!exact&&source==='average';
      if(learned)bar.insertAdjacentHTML('beforeend',policyNote(t,comparing?matrix:res.adaptive,redraw));
      const rows=exact?res[role]:average?verified.entries:learned?entries:res.book.table,byClass=new Map(rows.map(r=>[r.class,r]));
      const list=row=>exact?[{...move('fold'),frequency:1-row.frequency,ev:0},
        {...move(role==='shove'?'all_in':'call'),frequency:row.frequency,ev:row.ev}]:(learned||average)?res.adaptive.actions.map((a,i)=>({...move(a.action,a.to),frequency:row.frequencies[i]??null})):row.actions;
      const label=a=>exact?names[a.action]:name(t,a);
      const actions=list(rows[0]);
      const alias=i=>(learned||average)&&representative(res.adaptive,i)!==i;
      const order=actionOrder(actions).filter(i=>!alias(i));
      const sizes=actions.filter(a=>a.action==='raise_to').map(a=>a.to).sort((a,b)=>a-b);
      const swatch=a=>palette[a.action==='fold'?0:a.action==='call'||a.action==='check'?1:a.action==='all_in'?4:
        [2,3,5,7,6][sizes.indexOf(a.to)]??6];
      const actionName=i=>label(actions[i]);
      const toolbar=$('pf-contrast'),legend=$('pf-legend');
      const modeButton=comparing?(stage==='refit'?'看原策略频率':'看行动频率'):(exact||matrix?'比较 EV':(learned&&!redraw?'计算全范围 EV':'看首次训练的 EV'));
      bar.insertAdjacentHTML('beforeend','<button id="pf-mode" aria-pressed="'+comparing+'">'+(job?'取消计算':modeButton)+'</button>');
      $('pf-mode').onclick=()=>{
        if(job){stopRange();paint();}
        else if(comparing){comparing=false;paint();}
        else compare(256);
      };
      const map=new Map(comparing?(exact?rows.map(r=>[r.class,{ev:list(r).map(a=>a.ev)}]):matrix.table.map(r=>[r.class,r])):[]);
      const delta=row=>inBB(row.ev[left]-row.ev[right]);
      const error=row=>exact?0:inBB(row.difference_se[left][right]);
      const edge=row=>Math.abs(delta(row))<=2*error(row)+1e-10?0:Math.sign(delta(row));
      const tone=row=>edge(row)>0?'ahead':edge(row)<0?'behind':'near';
      // Compare the same two actions, class by class. Each row's paired
      // error describes its own action gap, never a change between fits.
      const checks=new Map();
      if(comparing&&study.redraw)study.reference.table.forEach(({class:id},i)=>{
        const values=phases.map(k=>study[k].table[i]);
        const edges=values.map(edge);
        const uncertain=edges.includes(0);
        const opposed=edges.includes(-1)&&edges.includes(1);
        const direction=opposed||uncertain?0:edges[0];
        checks.set(id,{values,opposed,direction});
      });
      const option=selected=>displayRows(actions,(a,i)=>alias(i)?'':'<option value="'+i+'" '+(selected===i?'selected':'')+'>'+label(a)+'</option>').join('');
      const compareName=()=>actionName(left)+' − '+actionName(right);
      if(comparing){
        const count=matrix?.samples_per_class;
        const checked=!!study.redraw;
        const caption={reference:'原策略，第一批牌',redraw:'原策略，第二批牌',refit:'新策略，第二批牌'};
        toolbar.innerHTML='<div class="pf-compare"><select id="pf-left" aria-label="首先比较的行动">'+option(left)+'</select>'+
          '<button id="pf-swap" aria-label="交换两个行动">⇄</button><select id="pf-right" aria-label="对照行动">'+option(right)+'</select>'+
          '<span>左减右 · BB</span></div>'+
          (!exact?'<div class="pf-coverage">策略 EV <b>'+sign(inBB(matrix.mix_ev))+' BB</b> · 每类 '+fmt(count)+' 组'+
            (count<4096&&!job?'<button id="pf-more">'+(checked?'原表':'')+'加到 '+fmt(count*4)+' 组</button>':'')+
            (!checked&&!job?'<button id="pf-redraw" title="固定原策略，另发一批牌检查所有牌型">换牌复核</button>':'')+'</div>':'')+
          (checked?'<div class="pf-rounds"><div role="group" aria-label="选择全范围估值">'+
            phases.map(k=>'<button data-stage="'+k+'" aria-pressed="'+(stage===k)+'">'+rounds[k]+'</button>').join('')+
            '</div><span>'+caption[stage]+' · 不改成绩</span>'+
            (!study.refit&&!job?'<button id="pf-refit" title="重新训练，仍用第二批牌评估">重训复核</button>':'')+'</div>':'');
        const swap=()=>{[left,right]=[right,left];paint();};
        $('pf-swap').onclick=swap;
        $('pf-left').onchange=e=>{const i=+e.target.value;if(i===right)return swap();left=i;paint();};
        $('pf-right').onchange=e=>{const i=+e.target.value;if(i===left)return swap();right=i;paint();};
        if($('pf-more'))$('pf-more').onclick=()=>compare(count*4);
        if($('pf-redraw'))$('pf-redraw').onclick=()=>compare(count,'redraw');
        if($('pf-refit'))$('pf-refit').onclick=()=>compare(count,'refit');
        toolbar.querySelectorAll('[data-stage]').forEach(b=>b.onclick=()=>{stage=b.dataset.stage;paint();});
        const split=[1,0,-1].map((dir,i)=>{
          const part=[...map.values()].filter(r=>edge(r)===dir);
          const count=exact?part.length+' 类':pc(part.reduce((s,r)=>s+r.reach,0));
          const label=[actionName(left)+' 较高',exact?'相同':'差距未明',actionName(right)+' 较高'][i];
          return '<span><i class="'+['ahead','near','behind'][i]+'"></i>'+label+' '+esc(count)+'</span>';
        });
        legend.innerHTML=split.join('')+'<small>'+(exact?'全压或弃牌模型 · 两项 EV 之差':'按到达范围加权。差值在两倍配对标准误内标灰。')+'</small>';
        if(checked){
          const all=[...checks.values()];
          const stable=all.filter(r=>r.direction!==0).length,flips=all.filter(r=>r.opposed).length;
          legend.insertAdjacentHTML('beforeend','<small id="pf-cross-count">169 类对照 · 同向 '+stable+' · 反向 '+flips+' · 难分 '+(all.length-stable-flips)+'</small>');
        }
      }else{
        toolbar.innerHTML='';
        legend.innerHTML=displayRows(actions,(a,i)=>alias(i)?'':'<button data-filter="'+i+'" aria-pressed="'+(filter===i)+'"><i style="background:'+swatch(a)+'"></i>'+label(a)+(matrix&&learned?' '+esc(pc(matrix.frequencies[i])):'')+'</button>').join('');
        legend.querySelectorAll('button').forEach(b=>b.onclick=()=>{filter=filter===+b.dataset.filter?-1:+b.dataset.filter;paint();});
      }
      if(job||rangeIssue)toolbar.insertAdjacentHTML('beforeend','<span role="status">'+(job?'正在评估 169 类手牌…':esc(rangeIssue))+'</span>');
      toolbar.hidden=!toolbar.innerHTML;
      grid.classList.toggle('pf-heat',comparing);
      grid.innerHTML=[...ranks].flatMap((x,i)=>[...ranks].map((y,j)=>{
        const k=i===j?x+y:i<j?x+y+'s':y+x+'o',row=byClass.get(k);
        if(comparing){
          const estimate=map.get(k),v=delta(estimate);
          const text=k+' · '+(checks.size?rounds[stage]+' · ':'')+compareName()+' '+sign(v)+' BB'+(exact?'':' · 标准误 '+decimal(error(estimate))+' BB');
          const number=Math.abs(v)>=10?sign(v,0):Math.abs(v)>=.05?sign(v,1):Math.abs(v)>.0005?(v>0?'+<.1':'−<.1'):'0';
          return '<button data-class="'+k+'" aria-pressed="'+(chosen===k)+'" aria-label="'+esc(text)+'" title="'+esc(text)+'" class="'+tone(estimate)+(k===tag?' pf-origin':'')+'">'+k+'<small>'+esc(number)+'</small></button>';
        }
        const mix=list(row),active=filter<0?order.map(i=>mix[i]):[mix[filter]];
        let sum=0;
        const colors=active.filter(a=>a.frequency>0).map(a=>{
          const lo=sum;sum+=a.frequency*100;
          return swatch(a)+' '+lo+'% '+sum+'%';
        });
        const hint=k+' · '+active.map(a=>label(a)+' '+pc(a.frequency)).join(' / ');
        return '<button data-class="'+k+'" aria-label="'+esc(hint)+'" title="'+esc(hint)+'" aria-pressed="'+(chosen===k)+'" class="'+(k===tag?'pf-origin':'')+'" style="background:linear-gradient(to right,'+(colors.length?colors.join(',')+',':'#1b3036 0%,')+'#1b3036 '+sum+'%)">'+k+'</button>';
      })).join('');
      function show(){
        const row=byClass.get(chosen),mix=list(row);
        const hands=combinations(chosen),cache=redraw?redraws:estimates;
        const original=key(hero)===key(t.hero);
        const fine=precision&&!comparing&&source==='adaptive'&&original;
        const ev=average&&original?verified.rows:learned&&cache.get(key(hero)),showEv=exact||!!ev;
        const amount=k=>fine?precisionBB(precision.ev[k],t.c.bb):decimal(exact?mix[k].ev:ev[k].ev);
        const spread=k=>average?'<span>'+esc(row.visits?band(row.bands[k]):'—')+'</span>':'';
        const estimate=map.get(chosen);
        // Rank the entire current class independently of the two chart axes.
        // For a refit, both frequency and EV must come from that refit.
        let primary;
        const summary=()=>{
          if(!estimate||exact)return '';
          const most=key=>order.reduce((i,j)=>estimate[key][j]>estimate[key][i]?j:i);
          primary=most('frequencies');
          const high=most('ev'),peak=estimate.ev[high],common=estimate.frequencies[primary];
          const ties=order.filter(i=>Math.abs(estimate.ev[i]-peak)<1e-10);
          const add=primary!==left&&primary!==right&&common>0;
          return '<div class="pf-strategy" data-primary="'+primary+'" data-peak="'+high+'">'+
            (common>0?'<div>最常用 <strong>'+actionName(primary)+' · '+esc(pc(common))+'</strong></div>':'')+
            '<div>'+(ties.length>1?'并列最高估值':'最高估值')+' <b>'+ties.map(actionName).join('、')+' · '+sign(inBB(peak))+' BB</b></div>'+
            (add?'<button id="pf-primary">用'+actionName(primary)+'对比'+actionName(right)+'</button>':'')+'</div>';
        };
        const compareInfo=()=>{
          if(checks.has(chosen)){
            const {values,direction,opposed}=checks.get(chosen);
            const changed=values.findIndex((row,i)=>i&&delta(values[i-1])*delta(row)<0);
            const verdict=direction?actionName(direction>0?left:right)+' 在各表中都较高':
              opposed?'不同表的领先行动相反，结果不稳定':
              changed>=0?rounds[phases[changed]]+'后差值变号，仍难分高低':'至少有一表难分高低';
            return '<div id="pf-gap" class="pf-checked" aria-live="polite"><div><b>'+chosen+' · '+compareName()+'</b></div>'+
              '<div class="pf-check-line"><span>评估</span><span>差值 · BB</span><span>配对标准误</span><span>方向</span></div>'+
              phases.map((k,i)=>{
                const v=values[i],side=edge(v);
                return '<div class="pf-check-line" data-compare="'+k+'" aria-current="'+(stage===k)+'">'+
                  '<span>'+rounds[k]+'</span><b>'+sign(delta(v))+'</b><span>'+decimal(error(v))+'</span>'+
                  '<span class="'+tone(v)+'">'+(side===0?'难分':side>0?'左高':'右高')+'</span></div>';
              }).join('')+'<div class="pf-verdict">'+verdict+'</div></div>';
          }
          const value=delta(estimate),dir=edge(estimate);
          const title=dir?actionName(dir>0?left:right)+' 估值较高':exact?'两项 EV 相同':'这两项还难分高低';
          return '<div id="pf-gap" class="'+tone(estimate)+'"><span>'+compareName()+'</span><strong>'+sign(value)+' BB</strong>'+
            '<b>'+title+'</b>'+(exact?'':'<span>配对标准误 '+decimal(error(estimate))+' BB</span>')+'</div>';
        };
        const intro=exact?'全压或弃牌模型，按当前行动点计算。':estimate?
          '范围占比 '+pc(estimate.reach)+' · 该牌型策略 EV '+sign(inBB(estimate.mix_ev))+' BB。':'';
        const detail=learned||average?adjustment(comparing?matrix:res.adaptive,comparing?estimate:row,mix,label,average):'';
        const classInfo=exact?'':'<details><summary>'+(detail?'行动频率与 EV 的计算方法':'怎样读这张表')+'</summary>'+detail+'<p>每格从该牌型的所有花色组合中抽样，同一组牌比较所有行动。用左项 EV 减右项 EV，差值在两倍配对标准误内标灰。标准误只反映这次发牌的抽样波动，不代表策略质量。</p>'+
          '<p>换牌只改变评估用的牌。重训只改变训练种子，仍用第二批牌评估。三张表只用了两批独立发牌。每次只比较你选的两项，复核不改变原训练结果和练习成绩。</p>'+
          (checks.size?'<p>同向表示各表都超出灰区，且领先方向相同。反向表示至少有两表超出灰区且方向相反。其余归为难分。统计按牌型计数，不按到达率加权。</p>':'')+
          '<p>范围占比考虑了行动历史和其他玩家的底牌占用。策略 EV 先按各手牌的行动频率计算，再按范围占比汇总。原表加量后可按相同组数重新复核。</p></details>';
        const handReport=comparing?summary()+compareInfo()+
          '<div class="pf-result pf-class-ev"><div><span>'+(checks.size?rounds[stage]+' · ':'')+'行动</span><span>频率</span><span>EV · BB</span></div>'+
          displayRows(mix,(a,i)=>alias(i)?'':'<div data-range-move="'+i+'" class="'+(i===left||i===right?'pf-mark':'')+'"><span>'+label(a)+'</span><span>'+esc(pc(exact?a.frequency:estimate.frequencies[i]))+'</span><b>'+sign(inBB(estimate.ev[i]))+'</b></div>').join('')+'</div>'+
          '<p>'+esc(intro)+'</p>'+classInfo+'<small>选花色练这手'+(checks.size?' · 沿用原训练':'')+'</small>':'';
        const origin=fine?'<div id="pf-range-precision">'+suited(hero)+' · '+precision.label+' · '+fmt(precision.count)+' 组</div>':
          comparing&&precision?'<small>整类抽样 · 所有花色共 '+fmt(matrix.samples_per_class)+' 组</small>':'';
        info.innerHTML='<h2>'+chosen+' <small>'+hands.length+' 种组合</small></h2>'+origin+((learned||average)?coveredNote(t,res.adaptive):'')+
          (comparing?handReport:'<div class="pf-result'+(average?' pf-mean':'')+(average&&showEv?' pf-combo-mean':'')+'"><div><span>行动</span><span>'+(average?'均值':'频率')+'</span>'+(average?'<span>频率范围</span>':'')+(showEv?'<span>'+(fine?'EV · BB':(average?'均值 EV':'EV')+(precision?' · 筹码':''))+'</span>':'')+'</div>'+
          displayRows(mix,(a,k)=>alias(k)?'':'<div data-mix="'+k+'"><span><i style="background:'+swatch(a)+'"></i>'+label(a)+'</span><b>'+esc(pc(a.frequency))+'</b>'+spread(k)+(showEv?'<span>'+amount(k)+'</span>':'')+'</div>').join('')+'</div>'+
          '<p>'+(exact?(role==='shove'?'大盲跟注率 ':'小盲全压率 ')+pc(row.opponent_frequency)+' · 摊牌底池份额 '+pc(row.showdown_equity)+'。EV 单位为筹码。':
            average?(row.visits?'三次独立训练的平均频率和频率范围。'+(ev?suited(hero)+' 的平均 EV 以筹码计，使用同一批评估牌。':'其他组合可切换到首次训练查看 EV。'):'有一次未抽到该手牌，暂不计算均值。'):
            learned?(row.visits?(redraw?'沿用首次训练，换牌估值。':'')+'该牌型训练 '+fmt(row.visits)+' 次。'+(fine?'其他花色可单独估值。':ev?suited(hero)+' 的 EV 以筹码计。':'选择具体花色，查看该组合的收益。'):'未抽到此牌型，没有可用频率。'):
            '牌表只展示近似频率。切换到自我对弈可查看各组合的收益。')+'</p>'+
            (detail?'<details><summary>对比调整前后的行动频率</summary>'+detail+'</details>':''))+
          '<div id="pf-combos">'+hands.map(h=>'<button data-combo="'+h+'" aria-pressed="'+combo(h).every(x=>combo(hero).includes(x))+'">'+suited(h)+'</button>').join('')+'</div>'+
          (!comparing&&learned&&!ev&&row.visits?'<button id="pf-inspect" '+(pending?'disabled':'')+'>'+(pending?'计算中…':'计算所选组合的 EV')+'</button><div class="pf-issue" role="status">'+esc(failed)+'</div>':'')+
          '<button class="pf-green" id="pf-focus">练习 '+(exact?role==='shove'?'小盲':'大盲':identity(t))+' · '+chosen+'</button>';
        if($('pf-primary'))$('pf-primary').onclick=()=>{left=primary;paint();};
        info.querySelectorAll('[data-combo]').forEach(b=>b.onclick=()=>{cancel();hero=b.dataset.combo;show();});
        if($('pf-inspect'))$('pf-inspect').onclick=async()=>{
          cancel();
          const q={...t.q,...training(t.c),hero,inspect:true,adaptive:true,budget_ms:2000,max_samples:res.adaptive.samples,
            ...(redraw?{seed:verified.redrawSeed,training_seed:res.adaptive.training_seed}:{})};
          const job=new AbortController();
          pending=job;show();
          try{
            const r=await output('preflop_drill',q,job.signal);
            if(pending!==job||!chart.open)return;
            checkState(r,q,t.c);
            const m=r.adaptive;
            if(!r.inspected||r.answer||!m||m.seed!==q.seed||m.training_seed!==res.adaptive.training_seed||m.samples!==res.adaptive.samples||
              m.actions.length!==mix.length||m.actions.some((a,i)=>!same(a,mix[i])||a.frequency!==mix[i].frequency||!Number.isFinite(a.ev))||
              JSON.stringify(m.table)!==JSON.stringify(res.adaptive.table))
              throw Error(r.adaptive_error||'组合和当前策略不匹配。请重试。');
            cache.set(key(hero),m.actions);
          }catch(e){
            if(pending!==job||!chart.open)return;
            failed=e.message;
          }
          pending=null;show();
        };
        if(comparing)$('pf-focus').innerHTML='练习 '+(exact?role==='shove'?'小盲':'大盲':identity(t))+' · '+combo(hero).map(c=>c[0]+symbols[c[1]]).join(' ');
        $('pf-focus').onclick=()=>{
          chart.close();
          const c=exact?{...t.c,spot:role==='shove'?'push':'defend',actor:role==='shove'?0:1,rival:role==='shove'?1:0}:t.c;
          deal(c,hero,exact?seed():t.s,false,false,true);
        };
      }
      grid.querySelectorAll('button').forEach(b=>b.onclick=()=>{
        cancel();grid.querySelector('[aria-pressed=true]').setAttribute('aria-pressed',false);
        b.setAttribute('aria-pressed',true);
        chosen=b.dataset.class;hero=chosen===tag?t.hero:combinations(chosen)[0];
        show();
      });
      show();
    }
    paint();chart.showModal();
  }

  // The catalogue contains public decisions only. The engine still deals
  // a private hand and checks the entire action sequence for each question.
  function validLibrary(c){
    const v=c.library,seat=i=>Number.isInteger(i)&&i>=0&&i<c.n;
    return v?.training_seed===42&&seat(c.actor)&&Number.isSafeInteger(v.pot)&&v.pot>0&&
      Array.isArray(v.history)&&Array.isArray(v.actors)&&v.history.length===v.actors.length&&v.actors.every(seat)&&
      v.history.every(a=>a&&Object.hasOwn(names,a.action)&&Number.isSafeInteger(a.to)&&
        (a.action==='raise_to'?a.to>0:a.to===0));
  }
  function publicLine(c,amount=fmt){
    const {actors,history}=c.library,titles=seats(c.n),parts=[];
    for(let i=0;i<history.length;i++){
      const a=history[i],who=titles[actors[i]];
      if(a.action==='fold'){
        const start=i;
        while(history[i+1]?.action==='fold')i++;
        parts.push((i===start?who:i-start+1+' 人')+'弃牌');
      }else parts.push(who+' '+names[a.action]+(a.to?' '+amount(a.to):''));
    }
    return parts.join('，')||'首位行动';
  }
  function catalogSpot(entry,training_seed){
    const {id,name,actor,pot,actors,request:q}=entry;
    const positive=n=>Number.isSafeInteger(n)&&n>0;
    if(typeof id!=='string'||typeof name!=='string'||!q||!Number.isInteger(q.players)||q.players<2||q.players>9||
       !positive(q.sb)||!positive(q.bb)||!(q.ante==null||q.ante===0||positive(q.ante))||
       !(q.stacks?Array.isArray(q.stacks)&&q.stacks.length===q.players&&q.stacks.every(positive):positive(q.buy_in))||
       q.include_to!=null&&!positive(q.include_to))throw Error('策略库的盲注或筹码配置不完整。');
    const c={...cash,n:q.players,sb:q.sb,bb:q.bb,ante:q.ante??0,stacks:q.stacks,buy:q.buy_in??q.stacks[actor],
      spot:'library',actor,include:q.include_to,
      library:{history:(q.history??[]).map(a=>move(a.action,a.to)),actors,pot,training_seed,fixed:q.include_to}};
    if(!validLibrary(c))throw Error('无法还原策略库中的行动。');
    const depth=inBigBlinds(c.stacks?.[actor]??c.buy,c.bb);
    const meta=c.n+' 人 · '+fmt(c.sb)+' / '+fmt(c.bb)+(c.ante?' · 前注 '+fmt(c.ante):'')+
      ' · '+seats(c.n)[actor]+' '+depth+' · 底池 '+fmt(pot);
    const line=publicLine(c)+(c.include?' · 含加注到 '+fmt(c.include):'');
    const stacks=c.stacks?.map((v,i)=>seats(c.n)[i]+' '+fmt(v)).join(' · ');
    return {id,name,c,meta,line,stacks,search:[id,name,meta,line,stacks].join(' ').toLowerCase().replace(/[\s,]/g,'')};
  }
  const catalog=$('pf-catalog'),filter=$('pf-seats'),search=$('pf-search'),list=$('pf-entries'),found=$('pf-found');
  let catalogRequest,catalogOwner,spots=[];
  function filterLibrary(){
    const terms=search.value.toLowerCase().trim().replaceAll(',','').split(/\s+/);
    const items=spots.filter(r=>(!filter.value||r.c.n===+filter.value)&&terms.every(t=>r.search.includes(t)));
    found.textContent=items.length?items.length+' 个局面':'没有匹配的局面。试试其他位置或人数。';
    list.replaceChildren();
    let shown=0;
    function append(){
      const batch=items.slice(shown,shown+30);
      list.insertAdjacentHTML('beforeend',batch.map((s,j)=>
        '<article data-spot="'+esc(s.id)+'"><div><h3>'+esc(s.name)+'</h3><div class="pf-meta">'+esc(s.meta)+'</div>'+
        '<div>'+esc(s.line)+'</div>'+(s.stacks?'<details><summary>各席买入</summary>'+esc(s.stacks)+'</details>':'')+
        '</div><div class="pf-launch"><button class="pf-green" data-play="'+(shown+j)+'">练习</button>'+
        '<button data-analyze="'+(shown+j)+'">看范围</button></div></article>').join(''));
      shown+=batch.length;
      if(shown<items.length)list.insertAdjacentHTML('beforeend','<button id="pf-load-more">更多局面</button>');
    }
    append();
    list.onclick=async e=>{
      const b=e.target.closest('button');
      if(!b)return;
      if(b.id==='pf-load-more'){b.remove();append();return;}
      const spot=items[b.dataset.play??b.dataset.analyze];
      if(!spot||busy)return;
      if(!window.riverAccount.canStudy||window.riverAccount.username!==catalogOwner){
        found.textContent='当前账号已切换，请重新打开策略库。';return;
      }
      catalog.close();
      if(chart.open)chart.close();
      const analyze=b.hasAttribute('data-analyze');
      await deal(spot.c,undefined,seed(),false,false,analyze);
      if(analyze&&current.c===spot.c&&current.data)await studyRange(current);
    };
  }
  filter.onchange=search.oninput=filterLibrary;
  catalog.onclose=()=>{
    if(catalog.open)return;
    catalogRequest?.abort();spots=[];list.replaceChildren();list.onclick=null;
  };
  $('pf-library').onclick=$('pf-chart-library').onclick=async()=>{
    if(busy||!window.riverAccount.canStudy)return;
    const job=catalogRequest=new AbortController();
    catalogOwner=window.riverAccount.username;
    const filters=catalog.querySelector('.pf-search');
    filters.hidden=true;list.replaceChildren();found.textContent='正在读取局面…';
    if(!catalog.open)catalog.showModal();
    try{
      const data=await output('preflop_library',{},job.signal);
      if(job.signal.aborted||!catalog.open||catalogRequest!==job)return;
      if(!window.riverAccount.canStudy||window.riverAccount.username!==catalogOwner)throw Error('当前账号已切换。');
      if(data.version!==1||!Array.isArray(data.entries)||data.entries.length!==data.count||
         data.training_seed!==42||data.train_samples!==65536)throw Error('策略库版本不匹配。');
      spots=data.entries.map(s=>catalogSpot(s,data.training_seed));
      if(!spots.length){
        found.textContent='此服务器尚未安装策略库。关闭后仍可现场训练和分析范围。';return;
      }
      const selected=filter.value;
      filter.replaceChildren(new Option('全部人数',''),...Array.from(new Set(spots.map(s=>s.c.n))).sort().map(n=>new Option(n+' 人',n)));
      if(spots.some(s=>s.c.n===+selected))filter.value=selected;
      filters.hidden=false;filterLibrary();
    }catch(e){
      if(job.signal.aborted||!catalog.open||catalogRequest!==job)return;
      found.textContent='暂时无法读取策略库，仍可现场训练。';
      list.innerHTML='<button id="pf-library-again">重试</button>';
      $('pf-library-again').onclick=$('pf-library').onclick;
    }
  };

  const fields=['n','spot','hero','rival','sb','bb','ante','buy','open','three'];
  const val=k=>$('pf-'+k).value;
  const input=k=>+val(k);
  const custom=$('pf-custom'),cards=$('pf-cards'),stackGrid=$('pf-stacks');
  const entered=()=>cards.value.trim().replace(/\s/g,'').replace(/10/g,'T').split('').map((v,i)=>i%2?v.toLowerCase():v.toUpperCase()).join('');
  function describeDraw(){
    const uniform=val('method')==='uniform';
    $('pf-method-help').textContent=entered()?'本题使用指定手牌。换一手时再按上面的方式发牌。':
      uniform?'1,326 种底牌组合机会相同，适合练习罕见的手牌。':
        '用模型估计前面各家的范围，包括你已做过的行动，并排除撞牌。';
  }
  $('pf-method').onchange=()=>{cards.value='';previewCards();};
  function previewCards(){
    describeDraw();
    const selected=entered().match(/[AKQJT2-9][shdc]/g)||[];
    $('pf-picked').innerHTML=selected.slice(0,2).map(card).join('');
    $('pf-deck').querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',selected.includes(b.dataset.card)));
  }
  $('pf-deck').innerHTML=deck.map(x=>'<button type="button" data-card="'+x+'" class="pf-'+x[1]+'">'+x[0]+symbols[x[1]]+'</button>').join('');
  $('pf-deck').querySelectorAll('button').forEach(b=>b.onclick=()=>{
    const pick=b.dataset.card,list=entered().match(/[AKQJT2-9][shdc]/g)||[];
    cards.value=list.includes(pick)?list.filter(x=>x!==pick).join(''):list.length>=2?pick:list.join('')+pick;
    previewCards();
  });
  cards.oninput=previewCards;
  $('pf-random').onclick=()=>{cards.value='';previewCards();};
  function setOptions(k,ids,options,wanted){
    const select=$('pf-'+k);
    select.replaceChildren(...ids.map(i=>new Option(options?.[i]??i,i)));
    if(ids.includes(wanted))select.value=wanted;
    select.disabled=ids.length<=1;
  }
  function selectPosition(want,hero,rival){
    const n=input('n'),titles=seats(n),exact=jam(current.c);
    setOptions('spot',exact?['push','defend']:['open','face','three',...(n>=3?['flat']:[]),'limp','shove'],spotNames,want);
    const spot=val('spot');
    setOptions('hero',slots(n,spot),titles,hero);
    const opponents=rivals(n,spot,input('hero'));
    setOptions('rival',opponents,titles,rival);
    $('pf-hero-label').hidden=exact;
    $('pf-rival-label').hidden=!opponents.length;
    for(const [k,visible] of [['open',['face','flat','three'].includes(spot)],['three',spot==='three']]){
      $('pf-'+k+'-label').hidden=!visible;
      $('pf-'+k).disabled=!visible;
    }
  }
  const stackValues=()=>Array.from(stackGrid.querySelectorAll('input'),e=>+e.value);
  function setStacks(values=[]){
    stackGrid.innerHTML=seats(input('n')).map((v,i)=>'<label>'+v+'<input type="number" inputmode="numeric" min="2" max="1000000000" required value="'+(values[i]??input('buy'))+'"></label>').join('');
    stackGrid.hidden=!custom.checked;
    for(const field of stackGrid.querySelectorAll('input'))field.disabled=!custom.checked;
    $('pf-buy').disabled=custom.checked;
  }
  function config(){
    if(!$('pf-fixed').hidden)return {...current.c,method:val('method')};
    const c=Object.fromEntries(fields.map(k=>[k==='hero'?'actor':k,k==='spot'?val(k):input(k)]));
    if(custom.checked)c.stacks=stackValues();
    if(!jam(c))c.method=val('method');
    return c;
  }
  function preview(){
    const c=config();
    $('pf-preview').textContent=message(c);
    const depth=(c.stacks?.[c.actor]??c.buy)/c.bb;
    $('pf-depth').textContent=Number.isFinite(depth)?'我有 '+decimal(depth,2)+' BB':'请输入大盲';
    $('pf-err').textContent='';
  }
  for(const k of ['n','spot','hero','rival']){
    $('pf-'+k).onchange=()=>{
      selectPosition(val('spot'),input('hero'),input('rival'));
      if(k==='n')setStacks(stackValues());
      preview();
    };
  }
  $('pf-form').oninput=()=>preview();
  custom.onchange=()=>{setStacks(custom.checked?[]:stackValues());preview();};
  document.querySelectorAll('[data-depth]').forEach(b=>b.onclick=()=>{
    const amount=+b.dataset.depth*input('bb');
    if(custom.checked)stackGrid.querySelectorAll('input')[input('hero')].value=amount;
    else $('pf-buy').value=amount;
    preview();
  });
  function lockSpot(fixed){
    $('pf-fixed').hidden=!fixed;
    $('pf-settings').hidden=$('pf-settings').disabled=fixed;
    if(fixed){
      const c=current.c;
      $('pf-fixed').querySelector('strong').textContent=c.n+' 人 · '+fmt(c.sb)+' / '+fmt(c.bb)+
        (c.ante?' · 前注 '+fmt(c.ante):'')+' · '+identity(current)+' '+inBigBlinds(c.stacks?.[c.actor]??c.buy,c.bb);
    }
  }
  $('pf-manual').onclick=()=>{lockSpot(false);preview();};
  $('pf-config').onclick=()=>{
    if(busy)return;
    const c=current.c.library?lastManual:current.c;
    lockSpot(!!current.c.library);
    setOptions('n',jam(c)?[2]:[2,3,4,5,6,7,8,9],null,c.n);
    for(const k of ['sb','bb','ante','buy','open','three'])$('pf-'+k).value=c[k];
    selectPosition(c.spot,c.actor,c.rival);
    custom.checked=!!c.stacks;setStacks(c.stacks);
    $('pf-draw').hidden=jam(c);
    $('pf-method').value=current.c.method==='uniform'?'uniform':'reach';
    cards.value=jam(c)||current.source==='指定手牌'||current.repeat||current.study?current.hero||'':'';
    previewCards();preview();
    editor.showModal();
  };
  $('pf-form').onsubmit=async e=>{
    e.preventDefault();
    if(busy)return;
    const c=config(),h=entered(),err=$('pf-err');
    if(h&&(h.length!==4||combo(h).some(v=>!deck.includes(v))||h.slice(0,2)===h.slice(2))){
      err.textContent='请选择两张不同的牌，例如 AsKd。';return;
    }
    if(c.sb>c.bb||(c.stacks||[c.buy]).some(n=>n<=c.ante+c.bb)){
      err.textContent='小盲不能超过大盲，各席买入须大于前注加大盲。';return;
    }
    err.textContent='正在检查下注与座次…';
    await deal(c,h||undefined,seed(),false,true);
  };
  $('pf-unit').onclick=()=>{
    if(!current?.data||busy)return;
    tableSettings.bb=!tableSettings.bb;
    if(current.mix&&current.result){mixFeedback(current);}
    else if(current.choice){
      table(current,current.choice);
      if(current.result)feedback(current);
    }else{
      const total=$('pf-to')?.value;
      question(current);
      if(total){$('pf-to').value=total;$('pf-to').oninput();}
    }
  };
  document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
  editor.onclose=()=>{if(busy&&$('pf-err').textContent.startsWith('正在')){controller?.abort();serial++;busy=false;}};
  document.querySelectorAll('[data-game]').forEach(b=>b.onclick=()=>{
    if(!busy&&mode(current.c)!==b.dataset.game)deal(presets[b.dataset.game]);
  });
  $('pf-saved').onclick=()=>{if(!busy)listNotes();};
  $('pf-misses').onclick=()=>{
    const item=historyData[mode(current.c)].misses[0];
    if(item&&!busy&&ownsHistory())deal(item.c,item.hero,item.s,true);
  };
  $('pf-clear').onclick=()=>{if(!busy)$('pf-reset').showModal();};
  $('pf-forget').onclick=()=>{
    if(!ownsHistory()){$('pf-reset').close();return;}
    recent.clear();
    historyData={cash:empty(),jam:empty()};save();
    try{for(const v of [1,2])localStorage.removeItem(stateKey(v));}catch{persisted=false;}
    counters();
    $('pf-reset').close();
    if(current.repeat||current.drill)deal(current.c);
    else if(current.result?.precision)precisionPanel(current);
  };
  if(!await window.riverAccount.ready||!window.riverAccount.canStudy){
    $('pf').textContent='请使用有练习权限的账号进入。';return;
  }
  recent=window.PokerDecisions.attach('preflop',id=>current?.q&&!current.result&&spotID(current)===id);
  const entry=new URLSearchParams(location.search).get('mode');
  const initial=['cash','range'].includes(entry)?cash:heads;
  load();current={c:initial};bar();counters();await deal(initial);
  window.addEventListener('storage',e=>{if(e.key===null||e.key===stateKey())syncHistory();});
  window.addEventListener('pageshow',syncHistory);
  syncHistory();
  if(entry==='range'&&current.data)await studyRange(current);
})();
