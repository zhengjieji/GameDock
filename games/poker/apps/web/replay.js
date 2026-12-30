'use strict';

// Replay navigation is local. Separate study tools require a user action.
(()=>{
  const dialog=el('history'), content=el('history-body'), upload=el('history-file');
  let frames=[],pos=0,hero=-1,playback,exampleRequest,fileRequest,playSpeed=1,pauseOnTurn=false;
  const speeds=[0.5,1,1.5,2];
  try{
    const saved=Number(localStorage.getItem('pokerlab.replay.speed'));
    if(speeds.includes(saved))playSpeed=saved;
  }catch{}
  function cancelRead(){
    fileRequest=null;
    exampleRequest?.abort();
    exampleRequest=null;
  }
  const isCard=c=>typeof c==='string'&&/^[2-9TJQKA][shdc]$/.test(c);
  const chip=(n,min=0)=>Number.isSafeInteger(n)&&n>=min&&n<=1e9;
  const seatIndex=(n,count)=>Number.isSafeInteger(n)&&n>=0&&n<count;
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const sum=(list,get)=>list.reduce((n,x)=>n+get(x),0);
  const check=(condition,reason='history')=>{if(!condition)throw Error(reason);};
  function nextSeat(h,start,filter){
    for(let d=1;d<=h.seats.length;d++){
      const i=(start+d)%h.seats.length;
      if(filter(i))return i;
    }
    return null;
  }
  function sameTable(root,h){
    return h.seats.length===root.seats.length&&h.button===root.button&&
      ['sb','bb','ante','rake_bps','rake_cap'].every(k=>h[k]===root[k])&&
      h.seats.every((s,i)=>s.roster_index===root.seats[i].roster_index);
  }
  // The engine moves only live bets to the centre. A checked-through
  // street therefore has a reveal without a preceding collect.
  function verifyDeal(street,next,amount){
    const events=next.events;
    check(Array.isArray(events)&&events.length===(amount?2:1));
    function matches(e,kind,when,value){
      return e?.kind===kind&&e.seat===null&&e.street===when&&e.amount===value&&e.to===0&&e.all_in===false;
    }
    if(amount)check(matches(events[0],'collect',street,amount));
    check(matches(events.at(-1),next.street,next.street,0));
  }
  // The book starts with BTN in heads-up, or the seat after BB otherwise.
  // Rebuild forced posts and every public transition before trusting this
  // prefix. The Rust engine independently replays the normalized actions.
  function preflop(history,flopIndex,oop,ip,viewer){
    const flop=history[flopIndex],deal=history[0];
    const {button,sb,bb,ante}=flop,n=flop.seats.length;
    check(flopIndex>=2&&flopIndex<=129&&deal.street==='preflop'&&
      Array.isArray(deal.events)&&deal.events.length,'missing');
    check(chip(sb,1)&&sb<=bb&&chip(ante)&&sameTable(deal,flop));
    const small=n===2?button:(button+1)%n,big=(small+1)%n,first=(big+1)%n;
    const normalize=i=>(i-first+n)%n;
    const chips=deal.seats.map(s=>s.stack+s.paid);
    check(chips.every(x=>chip(x,1)));
    const buy_in=chips[0];
    check(chips.every(x=>x>ante+bb),'short');
    const stacks=chips.slice(first).concat(chips.slice(0,first));
    const initial=chips.every(x=>x===buy_in)?{buy_in}:{stacks};
    let post=0;
    function verifyPost(kind,seat,amount,to){
      const e=deal.events[post++];
      check(e?.kind===kind&&e.seat===seat&&e.street==='preflop'&&e.all_in===false&&e.amount===amount&&e.to===to);
    }
    if(ante)deal.seats.forEach((_,i)=>verifyPost('ante',i,ante,0));
    verifyPost('small_blind',small,sb,sb);
    verifyPost('big_blind',big,bb,bb);
    check(post===deal.events.length);
    const bets=deal.seats.map((_,i)=>i===small?sb:i===big?bb:0);
    const folded=new Set(),acted=new Set(),actions=[],actors=[];
    let actor=first,price=bb,last=bb;
    for(let j=0;j<flopIndex;j++){
      const h=history[j];
      check(h.street==='preflop'&&!h.board.length&&sameTable(deal,h)&&h.actor===actor&&
        same(h.seats[viewer].cards,flop.seats[viewer].cards)&&
        h.pot===sum(bets,v=>v+ante)&&h.seats.every((s,i)=>s.bet===bets[i]&&s.paid===ante+bets[i]&&
          s.stack===chips[i]-s.paid&&s.state===(folded.has(i)?'folded':'active')));
      if(j===flopIndex-1){check(actor===null);break;}
      check(actor!==null);
      const events=history[j+1].events,e=events?.[0];
      check(Array.isArray(events)&&events.length===1&&e?.street==='preflop'&&
        e.seat===actor&&e.all_in===false&&chip(e.to)&&e.to<chips[actor]-ante&&e.amount===e.to-bets[actor]);
      const call=price-bets[actor];
      switch(e.kind){
        case 'fold':check(call>0&&!e.amount);folded.add(actor);break;
        case 'check':check(!call&&!e.amount);break;
        case 'call':check(call>0&&e.amount===call);break;
        case 'raise':check(e.to>=price+last);last=e.to-price;price=e.to;break;
        default:throw Error('history');
      }
      bets[actor]=e.to;
      acted.add(actor);
      actors.push(normalize(actor));
      actions.push(e.kind==='raise'?{action:'raise_to',to:e.to}:{action:e.kind});
      actor=nextSeat(h,actor,i=>!folded.has(i)&&(!acted.has(i)||bets[i]<price));
    }
    const collected=sum(bets,x=>x);
    verifyDeal('preflop',flop,collected);
    check(folded.size===n-2&&flop.seats.every((s,i)=>s.paid===ante+bets[i]&&s.stack===chips[i]-s.paid&&
      s.bet===0&&s.state===(folded.has(i)?'folded':'active'))&&flop.pot===n*ante+collected&&flop.actor===oop);
    return {request:{players:n,sb,bb,ante,...initial,history:actions,board:flop.board.slice()},
      actors,oop_seat:normalize(oop),ip_seat:normalize(ip)};
  }
  function publicMove(h,next,price,last,cap){
    // Only the first action delta can identify this decision. Never read
    // next.board, next.seats, later public events or an opponent's cards.
    let e=next?.events?.[0];
    const seat=h.actor,s=h.seats[seat],call=price-s.bet;
    if(!e&&!next?.events?.length){
      // Legacy histories have no structured events. Only accept an
      // anchored check or bet and never use text to derive book ranges.
      const m=/^Seat ([1-9]) (checks|bets ([1-9]\d{0,9}))(?: \(all-in\))?$/.exec(next?.log?.[0]);
      if(!m||Number(m[1])!==seat+1)return null;
      const to=Number(m[3]||0);
      e={seat,street:h.street,kind:to?'bet':'check',amount:to,to,all_in:to===s.stack};
    }
    if(e?.seat!==seat||e.street!==h.street||!chip(e.to)||!chip(e.amount)||
      e.to!==s.bet+e.amount||e.amount>s.stack||e.all_in!==(e.amount===s.stack))return null;
    if(e.kind==='check'&&!call&&!e.amount)return {kind:'check'};
    if(e.kind==='fold'&&call>0&&!e.amount)return {kind:'fold'};
    if(e.kind==='call'&&call>0&&e.amount===call)return {kind:'call',to:price};
    if(price<cap&&e.kind===(price?'raise':'bet')&&e.to>price&&(e.to>=price+last||e.all_in)){
      if(e.to>cap){
        // Only heads-up, with a verified action delta. Chips above the
        // other player's street total never enter the contested pot.
        if(!next?.events?.length||e.all_in&&h.legal?.all_in===false||
           !e.all_in&&h.legal&&Object.hasOwn(h.legal,'max_raise_to')&&
             (e.to>h.legal.max_raise_to||e.to<h.legal.min_raise_to))return null;
        return {kind:e.kind,to:cap,cover:{to:e.to,amount:e.amount,stack:s.stack,all_in:e.all_in}};
      }
      return {kind:e.kind,to:e.to};
    }
    return null;
  }
  // Replay either a completed heads-up street (including the closing
  // check/call), or only the prefix before the selected decision. Recompute
  // each seat's contribution independently from the displayed frames.
  function readStreet(history,start,end,oop,ip,viewer,complete){
    const root=history[start],path=[],bets=root.seats.map(()=>0);
    const cap=Math.min(root.seats[oop].stack,root.seats[ip].stack);
    let actor=oop,price=0,last=root.bb,structured=true,cover;
    for(let j=start;j<=end;j++){
      const f=history[j];
      check(f.street===root.street&&sameTable(root,f)&&same(f.board,root.board)&&f.actor===actor&&
        same(f.seats[viewer].cards,root.seats[viewer].cards)&&f.pot===root.pot+sum(bets,v=>v)&&
        f.seats.every((s,i)=>s.bet===bets[i]&&chip(s.stack)&&s.stack+s.bet===root.seats[i].stack&&
          (root.seats[i].paid===undefined?s.paid===undefined:s.paid===root.seats[i].paid+s.bet)&&
          s.state===(s.stack?root.seats[i].state:'all_in')));
      if(j===end)break;
      check(actor!==null);
      const next=history[j+1],events=next.events;
      if(!Array.isArray(events)||events.length!==1){
        check(!complete&&(!events||Array.isArray(events)&&!events.length));
        structured=false;
      }
      const move=publicMove(f,next,price,last,cap);
      check(move&&['check','bet','raise','call'].includes(move.kind));
      const to=move.to??0,closes=move.kind==='call'||move.kind==='check'&&path.length===1;
      check(!complete||to<cap);
      check(!closes||complete&&j+1===end);
      // Keep the raw contribution to validate the next frame. The
      // effective path and price are used for the solver and short call.
      if(move.cover)cover=move.cover;
      bets[actor]=move.cover?.to??to;
      if(to>price){last=Math.max(last,to-price);price=to;}
      path.push(to);
      actor=closes?null:actor===oop?ip:oop;
    }
    check((actor===null)===complete&&path.filter(Boolean).length<=9+(complete?1:0));
    return {path,price,last,cap,structured,cover};
  }
  function earlierStreets(history,start,oop,ip,viewer){
    const current=history[start],streets=['flop','turn','river'];
    let cursor=0;
    while(cursor<start&&history[cursor].street==='preflop')cursor++;
    check(history[cursor].street==='flop','missing');
    const book=preflop(history,cursor,oop,ip,viewer),prior=[];
    for(let i=0;i<streets.indexOf(current.street);i++){
      const root=history[cursor];
      check(cursor<start&&root.street===streets[i]&&same(root.board,current.board.slice(0,3+i))&&
        sameTable(root,current)&&same(root.seats[viewer].cards,current.seats[viewer].cards)&&
        root.seats.every((s,k)=>s.state===current.seats[k].state));
      let end=cursor;
      while(end+1<start&&history[end+1].street===root.street)end++;
      const {path,price}=readStreet(history,cursor,end,oop,ip,viewer,true);
      const closed=history[end],next=history[end+1];
      check(next.street===streets[i+1]&&next.actor===oop&&sameTable(root,next)&&next.pot===closed.pot&&
        next.seats.every((s,k)=>s.bet===0&&s.stack===closed.seats[k].stack&&s.paid===closed.seats[k].paid&&
          s.state===closed.seats[k].state));
      verifyDeal(root.street,next,2*price);
      prior.push(path);
      cursor=end+1;
    }
    check(cursor===start);
    return prior.length?{book,prior}:{book};
  }
  function studyFrame(history,index,me){
    const h=history[index];
    if(!seatIndex(me,9)||!h||({flop:3,turn:4,river:5})[h.street]!==h.board.length)return null;
    let start=index;
    while(start&&history[start-1].street===h.street)start--;
    const root=history[start],n=root.seats.length;
    const {rake_bps=0,rake_cap=0}=root;
    if(!chip(rake_bps)||rake_bps>10000||!chip(rake_cap,rake_bps?1:0)||
      !sameTable(root,h))return null;
    const heroSeat=root.seats.findIndex(s=>s.roster_index===me);
    const heroCards=root.seats[heroSeat]?.cards;
    const active=root.seats.map((s,i)=>s.state==='active'?i:-1).filter(i=>i>=0);
    if(active.length!==2||!active.includes(heroSeat)||!seatIndex(root.button,n)||
      !root.seats.every(s=>seatIndex(s.roster_index,9)&&s.bet===0&&chip(s.stack,1)&&['active','folded'].includes(s.state))||
      new Set(root.seats.map(s=>s.roster_index)).size!==n||!chip(root.bb,1)||!chip(root.pot,1)||
      heroCards?.length!==2||!root.board.concat(heroCards).every(isCard)||
      new Set(root.board.concat(heroCards)).size!==root.board.length+2)return null;
    const oop=nextSeat(root,root.button,i=>active.includes(i)),ip=active.find(i=>i!==oop);
    if(root.actor!==oop||h.actor!==heroSeat&&index!==start)return null;
    if(root.seats.some(s=>s.paid!==undefined)&&(!root.seats.every(s=>chip(s.paid))||
      root.pot!==sum(root.seats,s=>s.paid)))return null;
    let prefix;
    try{prefix=readStreet(history,start,index,oop,ip,heroSeat,false);}
    catch{return null;}
    const {path,price,last,cap}=prefix;
    const s=h.seats[heroSeat];
    let original=null;
    if(h.actor===heroSeat&&h.legal?.check===(price===s.bet)&&
       (h.legal.call_add===undefined||h.legal.call_add===price-s.bet)){
      original=publicMove(h,history[index+1],price,last,cap);
    }
    const cover=prefix.cover||original?.cover;
    if(cover){
      // No unmatched contribution from a prior street or live side action.
      const paid=root.seats[oop].paid;
      if(!chip(paid)||root.seats[ip].paid!==paid||root.seats.some(seat=>seat.paid>paid))return null;
      if(original?.cover)original={kind:original.kind,to:original.to};
    }
    const result={board:root.board.slice(),hero:heroCards.join(''),side:heroSeat===oop?'oop':'ip',
      path,original,pot:root.pot,stack:cap,min_bet:root.bb};
    if(rake_bps)Object.assign(result,{rake_bps,rake_cap});
    if(cover)result.cover={...cover,pot:h.pot};
    try{
      check(prefix.structured,'missing');
      Object.assign(result,earlierStreets(history,start,oop,ip,heroSeat));
    }catch(err){result.bookIssue=['missing','short'].includes(err.message)?err.message:'history';}
    return result;
  }
  function sendStudy(practice=false,report=null){
    if(window.riverAccount?.canStudy===false)return message('当前账号没有研究权限。');
    const source=frames,owner=window.riverAccount?.username;
    const data=studyFrame(frames,report?.frame??pos,hero);
    if(!data)return;
    if(!window.BroadcastChannel)return message('请使用支持 BroadcastChannel 的浏览器。');
    const key=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
    const channel=new BroadcastChannel('pokerlab-review-'+key);
    const timer=setTimeout(()=>{channel.close();message('未连接求解页，请允许打开新标签页并重试。');},15000);
    channel.onmessage=e=>{
      if(e.data!=='ready')return;
      clearTimeout(timer);
      if(source===frames&&dialog.open&&window.riverAccount?.canStudy!==false&&owner===window.riverAccount?.username){
        if(report)data.report=true;
        channel.postMessage(data);
      }
      channel.close();
    };
    const hash=(practice?'retrain':'review')+'-'+key;
    if(!window.riverAccount)window.open('/lab#'+hash,'_blank','noopener,noreferrer');
    else if(!window.riverAccount.openLab(hash)){
      clearTimeout(timer);channel.close();message('无法打开分析页，请允许新标签页后重试。');
      return;
    }
    // Order solves by the user's clicks, not by which tab loads first.
    report?.listen(key);
  }
  function valid(h){
    return h && Object.hasOwn(street,h.street) && Array.isArray(h.seats) &&
      h.seats.length>=2 && h.seats.length<=9 && h.seats.every(s=>
        typeof s?.name==='string' && Object.hasOwn(typeName,s.kind) &&
        Array.isArray(s.cards) && s.cards.length<=2 && s.cards.every(isCard) &&
        Number.isSafeInteger(s.bet) && Number.isSafeInteger(s.stack)) &&
      Array.isArray(h.board) && h.board.length<=5 && h.board.every(isCard) &&
      Array.isArray(h.log) && h.log.every(v=>typeof v==='string') &&
      Array.isArray(h.payouts) && h.payouts.every(Number.isSafeInteger) &&
      Number.isSafeInteger(h.pot);
  }
  // Only build records from the seat's finished server snapshots, never from
  // imported files, rendered DOM, examples or live decisions. Use a whitelist
  // even for nested data so new wire fields cannot leak into browser storage.
  const recentKey=window.riverAccount.recentKey,maxHands=20,maxChars=768*1024;
  const eventKinds=new Set(['ante','small_blind','big_blind','fold','check','call','bet','raise',
    'return','collect','flop','turn','river','rake','payout']);
  const publicLine=/^(?:Seat [1-9] (?:(?:posts (?:ante|SB|BB)|calls|bets|raises to|wins) \d+|gets \d+ uncalled chips back|folds|checks)(?: \(all-in\))?|Rake \d+)$/;
  function numbers(obj,keys){
    const out={};
    for(const k of keys){
      const v=obj[k];
      check(v===null||Number.isSafeInteger(v)&&v>=0);
      out[k]=v;
    }
    return out;
  }
  function recordOf({hand_no,me,replay}){
    check(Number.isSafeInteger(hand_no)&&hand_no>0&&seatIndex(me,9)&&Array.isArray(replay)&&
      replay.length>0&&replay.length<=1024&&replay.every(valid));
    const root=replay[0],seat=root.seats.findIndex(s=>s.roster_index===me);
    check(seat>=0&&root.seats[seat].cards.length===2&&root.seats[seat].kind==='human');
    const clean=replay.map((f,i)=>{
      const done=i===replay.length-1;
      check(done===(f.street==='finished')&&sameTable(root,f)&&
        same(f.seats[seat].cards,root.seats[seat].cards)&&typeof f.street==='string');
      const showdown=done&&f.board.length===5&&f.seats.filter(s=>s.state!=='folded').length>1;
      const seats=f.seats.map((s,j)=>{
        check(['active','folded','all_in'].includes(s.state)&&typeof s.kind==='string');
        const shown=showdown&&s.state!=='folded'&&s.cards.length===2;
        const out={...numbers(s,['roster_index','stack','bet','paid']),kind:s.kind,state:s.state,
          name:j===seat?'我':'座位 '+(j+1),cards:j===seat||shown?s.cards:[]};
        if(shown&&Array.isArray(s.rank)&&s.rank.every(Number.isSafeInteger))out.rank=s.rank;
        return out;
      });
      const events=f.events.map(e=>{
        check(eventKinds.has(e.kind)&&typeof e.street==='string'&&Object.hasOwn(street,e.street));
        return {...numbers(e,['seat','amount','to',...(e.pot_index==null?[]:['pot_index'])]),
          kind:e.kind,street:e.street,all_in:e.all_in===true};
      });
      const log=f.log.filter(s=>publicLine.test(s));
      if(i&&f.board.length>replay[i-1].board.length)
        log.push(street[f.street]+' '+f.board.slice(replay[i-1].board.length).join(' '));
      const legal=seat===f.actor&&f.legal?{...numbers(f.legal,['call_add','min_raise_to','max_raise_to']),
        check:f.legal.check===true,all_in:f.legal.all_in===true}:null;
      return {...numbers(f,['button','actor','pot','sb','bb','ante','rake','rake_bps','rake_cap']),
        ...(showdown&&[0,3,4,5].includes(f.locked_board)?{locked_board:f.locked_board}:{}),
        street:f.street,board:f.board,payouts:f.payouts,seats,events,log,legal};
    });
    return {hand_no,me,replay:clean};
  }
  let recent=null,warning='',lastSeen=0;
  function resetRecent(){
    cancelRead();
    window.handReview?.reset();
    recent=null;recentSeat=null;lastSeen=0;warning='';
    try{sessionStorage.removeItem(recentKey);}
    catch{warning='浏览器不允许访问会话存储。';}
    if(dialog.open)dialog.close();
  }
  window.addEventListener('pokerlab-account-reset',resetRecent);
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
  function bound(){
    return !!recentSeat&&!!ticket&&state?.room===ticket.room&&
      recentSeat.room===ticket.room&&recentSeat.user===window.riverAccount.username;
  }
  function persist(rows){
    // The random linkage only exists locally. No room code, account, seat
    // token, session key or nickname appears in this independent record.
    while(true){
      const raw=JSON.stringify({id:recentSeat.id,rows});
      if(raw.length<=maxChars){
        try{
          sessionStorage.setItem(recentKey,raw);
          recent=rows;warning='';return;
        }catch(err){
          if(err.name!=='QuotaExceededError'||rows.length<=1)throw err;
        }
      }
      check(rows.length>1);
      rows.pop();
    }
  }
  function observe(next){
    const pendingMenu=dialog.open&&el('recent-controls')&&!el('recent-controls').firstChild;
    if(!bound()){
      if(pendingMenu)renderRecent();
      return;
    }
    if(!recent){
      try{
        const raw=sessionStorage.getItem(recentKey);
        check(raw&&raw.length<=maxChars);
        const saved=JSON.parse(raw);
        check(saved.id===recentSeat.id&&Array.isArray(saved.rows)&&saved.rows.length<=maxHands);
        recent=saved.rows.map(recordOf);
        check(recent.every((row,i)=>row.hand_no<=(i?recent[i-1].hand_no-1:next.hand_no)));
      }catch{
        resetRecent();saveSeat();
        warning='上次保存的牌谱无法验证，已关闭自动保存。';
        return;
      }
    }
    if(pendingMenu)renderRecent();
    if(next.hand?.street!=='finished'||next.hand_no<=lastSeen)return;
    lastSeen=next.hand_no;
    if(recent[0]?.hand_no===next.hand_no||!next.hand.seats.some(s=>s.roster_index===next.me))return;
    try{
      const row=recordOf(next);
      check(same(next.hand.seats.find(s=>s.roster_index===next.me).cards,
        row.replay[0].seats.find(s=>s.roster_index===row.me).cards));
      persist([row,...recent].slice(0,maxHands));
    }catch{
      warning='第 '+next.hand_no+' 手未保存，请检查回放是否完整或浏览器空间是否足够。';
      message(warning);
    }
    if(dialog.open&&el('recent-list'))renderRecent();
  }
  window.riverHistory={reset:resetRecent,observe};
  function enableRecent(){
    if(!ticket||ticket.room!==state?.room||!connected||recentSeat)return;
    try{
      const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,'0')).join('');
      recentSeat={id,user:window.riverAccount.username,room:ticket.room};
      check(saveSeat());
      persist([]);
      observe(state);
    }catch{
      resetRecent();saveSeat();
      warning='无法开启自动保存，请检查浏览器的存储权限和剩余空间。';
    }
    menu();
  }
  const decisions=doc=>doc.replay.flatMap((f,i)=>
    f.legal&&f.seats[f.actor]?.roster_index===doc.me?[i]:[]);
  function renderRecent(confirm=false){
    const box=el('recent-controls');
    if(!box||!state||!ticket)return;
    const enabled=bound()&&recent;
    const header=`<div class="recent-top"><h3>最近牌局</h3>${enabled?
      '<button class="plain danger" data-replay="recent-stop">关闭并清空</button>':
      '<button data-replay="recent-on">开启自动保存</button>'}</div>`;
    if(confirm){
      box.innerHTML=`<p>关闭自动保存并删除本标签页中的 ${recent.length} 手牌谱？无法撤销。</p>
        <div class="transport"><button data-replay="recent-cancel">取消</button>
        <button class="danger" data-replay="recent-clear">确认清空</button></div>`;
      box.querySelector('button').focus();
      return;
    }
    const note=enabled?'仅保存在本标签页，离桌或退出登录后清空。选择一手牌，跳到你最后一次决策。':
      '本标签页可保存你在当前座位最近 20 手牌的记录，包括本手牌、你的底牌、公开行动和摊牌结果。空间不足时移除最早的记录，离桌或退出登录后清空。';
    const row=doc=>{
      const {hand_no,replay,me}=doc;
      const mine=replay[0].seats.find(s=>s.roster_index===me);
      const moves=decisions(doc);
      const face=code=>`<span class="suit-${code[1]}">${code[0]==='T'?'10':code[0]}${({c:'♣',s:'♠',h:'♥',d:'♦'})[code[1]]}</span>`;
      return `<button data-replay="recent-open" data-hand="${hand_no}">
        <span>第 ${hand_no} 手</span><b>${mine.cards.map(face).join(' ')}</b>
        <small>${moves.length?street[replay[moves.at(-1)].street]+' · '+moves.length+' 次决策':'仅回放'} ›</small></button>`;
    };
    box.innerHTML=header+'<small>'+note+'</small>'+(warning?'<p role="alert">'+esc(warning)+'</p>':'')+
      (enabled?'<div id="recent-list">'+(recent.map(row).join('')||'<small>你参与的第一手牌结束后，记录会显示在这里。</small>')+'</div>':'');
  }
  function open(){
    if(!dialog.open){
      dialog.showModal();
      reviewIntermission(dialog);
    }
    dialog.scrollTop=0;
  }
  const currentFrame=()=>tableFrames.get(content.querySelector('.stage'));
  const settling=()=>pos===frames.length-1&&currentFrame()?.moving;
  function transportLabel(){
    if(el('autoplay'))el('autoplay').textContent=settling()?'跳过':playback?'暂停':'播放';
  }
  function stop(){
    clearTimeout(playback?.timer);
    playback=null;
    transportLabel();
  }
  function schedule(delay){
    const tick=playback={delay,start:performance.now()};
    function advance(){
      if(playback!==tick)return;
      if(!dialog.open||document.hidden)return stop();
      step(pos+1,{animate:true});
      if(pos===frames.length-1||pauseOnTurn&&canRetry(frames[pos]))return stop();
      schedule(frames[pos].events?.some(e=>e.kind==='collect')?1200:900);
    }
    tick.timer=setTimeout(()=>{
      // A busy browser or a long series of actions must not cut a deal short.
      const frame=currentFrame();
      if(frame?.moving)frame.done.then(()=>{
        if(playback===tick)schedule(200);
      });
      else advance();
    },delay/playSpeed);
  }
  function setReplaySpeed(speed){
    if(!speeds.includes(speed))return;
    const remaining=playback&&playback.delay-(performance.now()-playback.start)*playSpeed;
    playSpeed=speed;
    try{localStorage.setItem('pokerlab.replay.speed',speed);}catch{}
    currentFrame()?.setSpeed?.(speed);
    if(playback){
      clearTimeout(playback.timer);
      schedule(Math.max(0,remaining));
    }
  }
  function play(){
    if(settling())return currentFrame().finish();
    if(playback)return stop();
    if(pos===frames.length-1){
      step(0);
      if(pauseOnTurn&&canRetry(frames[pos]))return stop();
    }
    schedule(900);
    transportLabel();
  }
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  dialog.addEventListener('keydown',e=>{
    if(!dialog.open||!frames.length||!el('hand-report').hidden||e.defaultPrevented||e.isComposing||
       e.altKey||e.metaKey||e.ctrlKey||e.shiftKey||e.target.isContentEditable||
       e.target.closest('input,select,textarea,#review,#study-frame,[role=button]'))return;
    const target={ArrowLeft:pos-1,ArrowRight:pos+1,Home:0,End:frames.length-1}[e.key];
    if(!Number.isInteger(target))return;
    e.preventDefault();
    stop();
    if(!e.repeat&&target!==pos&&target>=0&&target<frames.length)step(target,{animate:e.key==='ArrowRight'});
  });
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    window.riverShowdown?.reset();
    cancelRead();stop();window.riverReview?.clear();window.handReview?.reset();
    currentFrame()?.cancel?.();
    frames=[];hero=-1;content.replaceChildren();
    if(new URLSearchParams(location.search).get('history')==='1'){
      const url=new URL(location.href);
      url.searchParams.delete('history');
      history.replaceState(history.state,'',url);
    }
  });
  function menu(error=''){
    currentFrame()?.cancel?.();
    window.handReview?.reset();
    cancelRead();
    stop();
    window.riverReview?.clear();
    el('history-title').textContent='牌谱回放';
    frames=[];hero=-1;
    content.innerHTML=`<section id="recent-controls"></section>
      <div class="replay-menu">
        ${state?.replay?.length?'<button data-replay="current">回放本手</button>':''}
        <button class="primary" data-replay="upload">导入 JSON 牌谱</button>
        <p class="error" role="alert">${esc(error)}</p>
        <p>牌谱在本地读取，练习时向当前服务器发送你的手牌和公开局面。</p>
        <div class="replay-examples">
          <h3>示例牌局</h3>
          <button data-replay="hand-review">整手复盘示例</button>
          <button data-replay="example">练习四人底池</button>
          <button data-replay="river-response">练习河牌下注</button>
        </div>
      </div>`;
    renderRecent();
    open();
  }
  async function example(river=false,report=''){
    cancelRead();
    const req=exampleRequest=new AbortController();
    try{
      const demo=river?'river-response':report==='solve'?'BB-replay':'multiway';
      const res=await fetch('/examples/'+demo+'.json',{signal:req.signal});
      if(!res.ok)throw Error();
      const doc=await res.json();
      if(report)await window.riverAccount.ready;
      if(exampleRequest!==req||!dialog.open)return;
      load(doc,report?decisions(doc)[0]??0:river?10:7,false,river);
      if(report)window.handReview?.open();
    }catch{
      if(exampleRequest===req)menu('未能加载示例，请重试。');
    }
  }
  function load(doc,start=0,archived=false,quick=false){
    const history=doc.replay?.length?doc.replay:[doc.hand];
    if(!Array.isArray(history)||!history.every(valid)||history.at(-1).street!=='finished')throw new Error();
    currentFrame()?.cancel?.();
    cancelRead();
    window.handReview?.reset();
    stop();
    pos=-1;
    hero=Number.isInteger(doc.me)?doc.me:-1;
    frames=history.map(h=>h.street==='finished'?h:{...h,seats:h.seats.map(s=>
      s.roster_index===hero&&hero>=0?s:{...s,cards:[],rank:null})});
    el('history-title').textContent='牌谱回放'+(Number.isInteger(doc.hand_no)?' · 第 '+doc.hand_no+' 手':'');
    const moves=decisions({replay:frames,me:hero});
    const back=`<div class="recent-nav">
      <button class="plain" data-replay="recent-back">← ${archived?'最近牌局':'选择牌谱'}</button>
      <button class="plain" data-replay="upload" aria-label="导入 JSON 牌谱">导入</button>
      ${moves.length>1?`<select id="recent-move" aria-label="跳到我的决策">
        <option value="" disabled>我的决策</option>
        ${moves.map((i,n)=>`<option value="${i}">${street[frames[i].street]} · 第 ${n+1} 次决策</option>`).join('')}
      </select>`:''}</div>`;
    const chapters=Object.keys(street).map(name=>{
      const index=frames.findIndex(h=>h.street===name);
      return index<0?'':`<button data-replay="street" data-start="${index}">${name==='finished'?'结算':street[name]}</button>`;
    }).join('');
    content.innerHTML=`<div class="rr-board"><div class="table-area"><div class="stage">
        <div class="rail"><div class="felt"></div></div><div class="replay-center"></div><div class="replay-seats"></div>
      </div></div></div>
      <div class="rr-decision">${back}
      <div class="replay-streets" role="group" aria-label="跳转牌局阶段">${chapters}</div>
      <div class="transport"><button data-replay="play" id="autoplay" ${frames.length===1?'disabled':''}>播放</button><button data-replay="prev" id="rewind" aria-keyshortcuts="ArrowLeft" title="上一步 ←">上一步</button>
       <input id="seek" aria-label="回放进度" type="range" min="0" max="${frames.length-1}" step="1">
       <button data-replay="next" id="forward" aria-keyshortcuts="ArrowRight" title="下一步 →">下一步</button>
       <select id="replay-speed" aria-label="回放速度">${speeds.map(s=>`<option value="${s}" ${s===playSpeed?'selected':''}>${s}×</option>`).join('')}</select></div>
      <div class="row"><small id="counter"></small>
        ${moves.length?`<label class="pause-turn"><input id="pause-turn" type="checkbox" ${pauseOnTurn?'checked':''}>轮到我时暂停</label>`:''}
        <button class="plain" data-replay="decision" id="jump">下一次决策 →</button></div>
      <div id="delta" aria-live="polite"></div>
      <div id="review"></div>
      <aside id="study-frame" hidden><div class="transport">
      <button class="primary" id="replay-drill" data-replay="drill" hidden>重练这一手</button>
      <button id="replay-quick" data-replay="call-review" hidden>快速试答 · 比较跟注方式</button>
      <button id="replay-call" data-replay="call-review" hidden>试答后比较跟注范围</button>
      <button data-replay="study">导入翻后求解器 →</button></div>
      <small id="study-note"></small></aside><small id="study-unavailable" hidden></small></div>`;
    el('seek').oninput=e=>{stop();if(e.target.valueAsNumber!==pos)step(e.target.valueAsNumber);};
    el('replay-speed').onchange=e=>setReplaySpeed(Number(e.target.value));
    if(el('pause-turn'))el('pause-turn').onchange=e=>{pauseOnTurn=e.target.checked;};
    if(el('recent-move'))el('recent-move').onchange=e=>{
      const i=Number(e.target.value);
      if(moves.includes(i)){stop();step(i);}
    };
    step(start,{tryCall:quick});
    const source=frames;
    window.handReview?.attach({
      frames:source,hero,stop,
      drillSource(i){
        const data=studyFrame(source,i,hero);
        return canDrill(source[i],data)?data:null;
      },
      drill:(frame,listen)=>sendStudy(true,{frame,listen}),
      go(i,action,policy){
        if(source!==frames||!dialog.open||!canRetry(source[i]))return;
        stop();
        step(i,{tryCall:action==='retry',policy});
        dialog.scrollTop=0;
        if(action==='retry'&&el('review').childElementCount)
          el('review').scrollIntoView({block:'nearest'});
      }
    });
    open();
  }
  function canDrill(h,source){return !!(source?.book&&source.original&&(h.rake_bps||0)===(source.rake_bps||0));}
  function canRetry(h){return !!h.legal && h.seats[h.actor]?.roster_index===hero;}
  function nextDecision(){
    for(let i=pos+1;i<frames.length;i++)if(canRetry(frames[i]))return i;
    // Wrap to an earlier decision, never reset the current answer.
    for(let i=0;i<pos;i++)if(canRetry(frames[i]))return i;
    return -1;
  }
  function step(i,{tryCall=false,policy=null,animate=false}={}){
    window.riverShowdown?.reset();
    const answered=window.riverReview?.clear()||el('review').querySelector?.('[data-policy-result]');
    pos=Math.min(frames.length-1,Math.max(i,0));
    const h=frames[pos];
    const events=frames.slice(0,pos+1).flatMap(frame=>Array.isArray(frame.events)?frame.events:[]);
    // Scrubbing, jumping to a decision and changing chapters are instant,
    // even when the destination happens to be just one frame away.
    showTable(h.seats,{...h,events},hero,content,animate&&!answered,playSpeed);
    transportLabel();
    el('counter').textContent=street[h.street]+' · '+(pos+1)+' / '+frames.length;
    el('seek').value=pos;
    content.querySelectorAll('[data-replay=street]').forEach(button=>{
      button.setAttribute('aria-pressed',frames[Number(button.dataset.start)].street===h.street);
    });
    if(el('recent-move'))el('recent-move').value=canRetry(h)?String(pos):'';
    el('rewind').disabled=!pos;
    el('forward').disabled=pos===frames.length-1;
    el('jump').hidden=nextDecision()<0;
    const delta=h.log.map(l=>translateLog(l,h)).join('　·　');
    // Hide the winners and board in the log until their cards are visible.
    const frame=currentFrame();
    if(frame.moving&&(h.street==='finished'||h.board.length>frames[pos-1].board.length)){
      el('delta').textContent=h.street==='finished'?'结算中':street[h.street];
      frame.done.then(()=>{
        if(currentFrame()!==frame)return;
        el('delta').innerHTML=delta;
        transportLabel();
      });
    }else el('delta').innerHTML=delta;
    el('review').innerHTML='';
    el('review').onclick=el('review').onpointerdown=el('review').onfocusin=null;
    if(pos===frames.length-1&&h.street==='finished')
      window.riverShowdown?.mount(el('review'),{...h,events},hero,content.querySelector('.stage'));
    const authorized=window.riverAccount?.canStudy!==false;
    const source=authorized&&studyFrame(frames,pos,hero);
    el('study-frame').hidden=!source;
    const drill=canDrill(h,source);
    el('replay-drill').hidden=!drill;
    el('replay-drill').textContent=tryCall?'用求解器重练':'重练这一手';
    el('replay-drill').classList.toggle('primary',!tryCall);
    el('study-note').textContent=drill?
      (tryCall?'输入双方范围并求解后，可查看策略频率。':'作答后可对照原行动和各项 EV。'):source?.prior?
      '从翻牌开始，按原下注金额还原牌局。':source?.book?
      '可根据翻前的公开行动估算双方范围。':'导入当前局面后，手动填写范围。';
    el('study-unavailable').hidden=!!source||!canRetry(h)||!['flop','turn','river'].includes(h.street);
    el('study-unavailable').textContent=authorized?'仅支持本街开始时有两人能行动且没有边池的局面。请检查牌谱中的筹码和行动记录。':'当前账号仅能对战与回放，求解和重练需要研究权限。';
    el('replay-quick').hidden=true;
    el('replay-call').hidden=true;
    if(!canRetry(h)||pos===frames.length-1)return;
    const data=authorized&&window.historyStudy?.prepare(frames,pos,hero);
    // Keep the full-tree drill first. Reveal neither study's answer
    // merely because the history happens to open at a closing call.
    if(drill&&!tryCall){
      el('replay-call').hidden=!(data&&window.callEquity&&window.riverReview?.closesOnCall(h));
      el('replay-quick').hidden=!(data&&window.riverReview&&el('replay-call').hidden);
      return;
    }
    function previewChoice(event,seat){
      const seats=h.seats.map((s,j)=>j===h.actor?seat:s);
      const preview={...h,seats,actor:null,legal:null,pot:h.pot+event.amount,events:[...events,event]};
      const returned=refundUncalled(preview);
      showTable(seats,preview,hero,content,true,playSpeed);
      el('delta').textContent='重练中的选择'+returned+' · 切换步骤将返回原牌谱';
    }
    if(policy&&drill&&data){
      el('study-frame').hidden=true;
      policy(el('review'),previewChoice);
      return;
    }
    if(data&&window.riverReview?.mount(h,data,previewChoice,stop)){
      el('study-unavailable').hidden=true;
      if(source&&h.rake_bps)el('study-note').textContent='模拟与求解均按原桌抽水 '+h.rake_bps/100+'%，封顶 '+h.rake_cap+' 筹码。';
    }else if(!source){
      el('study-unavailable').hidden=false;
      if(authorized)el('study-unavailable').textContent='行动记录、座位或筹码无法核对，这手牌只能回放。练习需要包含公开行动的完整牌谱。';
    }
  }
  content.onclick=e=>{
    const b=e.target.closest('[data-replay]');
    if(!b||b.disabled)return;
    if(b.dataset.replay==='play')return play();
    stop();
    switch(b.dataset.replay){
      case 'recent-on':enableRecent();break;
      case 'recent-stop':if(bound()&&recent)renderRecent(true);break;
      case 'recent-cancel':renderRecent();break;
      case 'recent-clear':
        if(bound()){
          recentSeat=null;recent=null;lastSeen=0;warning='';
          try{sessionStorage.removeItem(recentKey);}
          catch{warning='浏览器未能删除记录，请清除浏览器的站点数据。';}
          saveSeat();
          renderRecent();
        }
        break;
      case 'recent-back':menu();break;
      case 'recent-open':{
        const doc=bound()&&recent?.find(row=>row.hand_no===Number(b.dataset.hand));
        if(doc)load(doc,decisions(doc).at(-1)??0,true);
        break;
      }
      case 'study':sendStudy();break;
      case 'call-review':if(!b.hidden)step(pos,{tryCall:true});break;
      case 'drill':sendStudy(true);break;
      case 'street':step(Number(b.dataset.start));break;
      case 'prev':step(pos-1);break;
      case 'next':step(pos+1,{animate:true});break;
      case 'decision':{
        const next=nextDecision();
        if(next>=0)step(next);
        break;
      }
      case 'retry':step(pos,{tryCall:true});break;
      case 'example':example();break;
      case 'hand-review':example(false,'solve');break;
      case 'river-response':example(true);break;
      case 'upload':cancelRead();upload.click();break;
      case 'current':state?.replay?.length?load(state):menu('请在本手结束后查看。');break;
    }
  };
  upload.onchange=async e=>{
    const file=e.target.files[0];
    e.target.value='';
    if(!file)return;
    cancelRead();
    if(file.size>16*1024*1024)return menu('请选择 16 MiB 以内的牌谱。');
    // File.text cannot be aborted. A second import, navigation, close or
    // account change must invalidate both success and failure callbacks.
    const req=fileRequest={},owner=window.riverAccount?.username,wasOpen=dialog.open;
    const current=()=>req===fileRequest&&owner===window.riverAccount?.username&&dialog.open===wasOpen;
    let source;
    try{source=await file.text();}
    catch{if(current())menu('无法读取该牌谱文件，请重新选择。');return;}
    if(!current())return;
    try{load(JSON.parse(source));}
    catch{menu('无法读取该牌谱，请导入 PokerLab 保存的已结束牌局。');}
  };
  el('close-history').onclick=()=>dialog.close();
  el('load-history').onclick=()=>menu();
  document.addEventListener('click',e=>{
    if(e.target.closest('[data-ui="hand-report"]:enabled')){
      const start=lastOwnDecision(state);
      if(start>=0){load(state,start);window.handReview?.open();}
      return;
    }
    if(e.target.closest('[data-ui="retry-hand"]:enabled')){
      const start=lastOwnDecision(state);
      if(start>=0)load(state,start,false,true);
      return;
    }
    if(e.target.closest('[data-ui="replay"]')&&state?.replay?.length)load(state);
  });
  async function platformReplay(id){
    if(!await window.riverAccount.ready)return;
    cancelRead();
    const req=exampleRequest=new AbortController();
    const owner=window.riverAccount.username;
    el('history-title').textContent='牌谱回放';
    el('close-history').setAttribute('aria-label','返回战绩');
    el('close-history').title='返回战绩';
    dialog.addEventListener('close',()=>{
      if(owner===window.riverAccount.username)window.GameHub.history();
    },{once:true});
    content.textContent='正在加载牌谱…';
    open();
    const timer=setTimeout(()=>req.abort(),15000);
    try{
      const response=await fetch('/_hub/replay/'+id,{cache:'no-store',redirect:'error',
        credentials:'same-origin',signal:req.signal,headers:{'X-Page-Session':window.GameHub.revision}});
      if(!response.ok)throw Error();
      const data=await response.json();
      if(exampleRequest!==req||!dialog.open||window.riverAccount.username!==owner)return;
      load(data.replay);
    }catch{
      if(exampleRequest===req&&dialog.open){
        content.innerHTML='<p class="error" role="alert">未能载入这手牌。</p>'+
          '<button id="return-history" class="primary">返回战绩</button>';
        el('return-history').onclick=()=>dialog.close();
      }
    }finally{clearTimeout(timer);}
  }
  const archive=location.hash.match(/^#replay=([A-Za-z0-9_-]{1,96})$/);
  if(window.GameHub?.guest)return;
  if(window.GameHub&&archive)platformReplay(archive[1]);
  else if(location.hash==='#multiway'){menu();example();}
  else if(location.hash==='#hand-review'){menu();example(false,'multi');}
  else if(location.hash==='#solve-review'){menu();example(false,'solve');}
  else if(location.hash==='#river-response'){menu();example(true);}
  else if(location.hash==='#replay'||new URLSearchParams(location.search).get('history')==='1')menu();
})();
