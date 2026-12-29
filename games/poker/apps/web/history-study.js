'use strict';

// Input is a completed PokerLab replay, already checked by the file loader.
// Only read the prefix through this decision and the next frame's first
// action. Keep logs, names, other pockets and settlement out of the request.
(()=>{
  const streets=['preflop','flop','turn','river'];
  const chip=(v,min=0)=>Number.isSafeInteger(v)&&v>=min;
  const index=(v,n)=>chip(v)&&v<n;
  const card=v=>typeof v==='string'&&/^[2-9TJQKA][shdc]$/.test(v);
  const check=ok=>{if(!ok)throw Error('Invalid replay prefix');};
  const total=(seats,key)=>seats.reduce((n,s)=>n+s[key],0);
  const active=s=>!s.folded&&s.stack>0;

  function extract(frames,pos,hero){
    check(Array.isArray(frames)&&frames.length<=1024&&index(pos,frames.length-1)&&index(hero,9));
    const deal=frames[0],{button,sb,bb,ante}=deal;
    check(Array.isArray(deal.seats));
    const n=deal.seats.length;
    check(n>=2&&n<=9&&index(button,n)&&chip(sb,1)&&chip(bb,sb)&&chip(ante));
    const assumedRake=!Object.hasOwn(deal,'rake_bps')&&!Object.hasOwn(deal,'rake_cap');
    const rake_bps=assumedRake?0:deal.rake_bps,rake_cap=assumedRake?0:deal.rake_cap;
    check(chip(rake_bps)&&rake_bps<=10000&&chip(rake_cap,rake_bps?1:0));
    const roster=deal.seats.map(s=>s.roster_index),viewer=roster.indexOf(hero);
    check(roster.every(i=>index(i,9))&&new Set(roster).size===n&&viewer>=0);
    const cards=deal.seats[viewer].cards;
    check(Array.isArray(cards)&&cards.length===2&&card(cards[0])&&card(cards[1])&&cards[0]!==cards[1]);
    const hole=[cards[0],cards[1]];
    const stacks=deal.seats.map(s=>{
      check(chip(s.stack)&&chip(s.paid));
      return s.stack+s.paid;
    });
    check(stacks.every(v=>chip(v,1))&&chip(stacks.reduce((a,b)=>a+b,0)));
    const seats=stacks.map(stack=>({stack,paid:0,bet:0,folded:false,acted:false}));
    const small=n===2?button:(button+1)%n,big=(small+1)%n;
    const history=[];
    let round=0,after=big,board=[];

    // Use the event totals to reconcile a chip ledger against every public
    // frame. Raise reopening and full game legality belong to the Rust engine.
    function pay(e,seat,amount,dead=false){
      const s=seats[seat];
      check(chip(amount)&&amount<=s.stack&&e.amount===amount&&e.seat===seat&&
        e.street===streets[round]&&e.all_in===(amount===s.stack));
      s.stack-=amount;
      s.paid+=amount;
      if(!dead)s.bet+=amount;
      check(e.to===s.bet);
    }
    let posted=0;
    function post(kind,seat,nominal){
      const amount=Math.min(nominal,seats[seat].stack);
      if(!amount)return; // An ante can exhaust a blind's stack.
      const e=deal.events[posted++];
      check(e.kind===kind);
      pay(e,seat,amount,kind==='ante');
    }
    check(Array.isArray(deal.events));
    if(ante)for(let i=0;i<n;i++)post('ante',i,ante);
    post('small_blind',small,sb);
    post('big_blind',big,bb);
    check(deal.events.length===posted);

    function reveal(events){
      const live=total(seats,'bet');
      check(events.length===(live?2:1)&&round<3&&seats.filter(active).length>=2);
      function marker(e,kind,amount){
        check(e.kind===kind&&e.street===streets[round]&&e.seat===null&&
          e.amount===amount&&e.to===0&&e.all_in===false);
      }
      if(live)marker(events[0],'collect',live);
      round++;
      marker(events.at(-1),streets[round],0);
      for(const s of seats){s.bet=0;s.acted=false;}
      after=button;
    }
    function snapshot(f){
      check(f.button===button&&f.sb===sb&&f.bb===bb&&f.ante===ante&&f.street===streets[round]);
      if(assumedRake)check(!Object.hasOwn(f,'rake_bps')&&!Object.hasOwn(f,'rake_cap'));
      else check(f.rake_bps===rake_bps&&f.rake_cap===rake_cap);
      check(Array.isArray(f.board)&&f.board.length===[0,3,4,5][round]&&
        board.every((c,i)=>c===f.board[i]));
      board=[...f.board];
      check(board.every(card)&&new Set([...hole,...board]).size===board.length+2);
      check(f.pot===total(seats,'paid')&&Array.isArray(f.seats)&&f.seats.length===n);
      seats.forEach((s,i)=>{
        const visible=f.seats[i];
        check(visible.roster_index===roster[i]&&visible.stack===s.stack&&visible.bet===s.bet&&
          visible.paid===s.paid&&visible.state===(s.folded?'folded':s.stack?'active':'all_in'));
      });
      const own=f.seats[viewer].cards;
      check(Array.isArray(own)&&own.length===2&&own[0]===hole[0]&&own[1]===hole[1]);
    }
    for(let j=0;j<=pos;j++){
      const f=frames[j];
      snapshot(f);
      // A short BB sets the nominal price only while side action remains.
      const side=seats.filter(active).length>=2;
      const price=Math.max(!round&&side?bb:0,...seats.map(s=>s.bet));
      let actor=null;
      for(let d=1;d<=n;d++){
        const i=(after+d)%n,s=seats[i];
        if(active(s)&&(s.bet<price||side&&!s.acted)){actor=i;break;}
      }
      check(actor===f.actor&&(j!==pos||actor===viewer));
      const events=frames[j+1].events;
      check(Array.isArray(events));
      if(actor===null){
        check(f.legal===null);
        reveal(events);
        continue;
      }
      if(j!==pos)check(events.length===1);
      const e=events[0],s=seats[actor],call=Math.min(price-s.bet,s.stack);
      if(actor===viewer){
        const legal=f.legal;
        check(legal?.call_add===call&&legal.check===(call===0));
        if(e.all_in)check(legal.all_in===true);
        if((e.kind==='bet'||e.kind==='raise')&&!e.all_in)
          check(chip(legal.min_raise_to,price+1)&&legal.max_raise_to===s.stack+s.bet&&
            e.to>=legal.min_raise_to&&e.to<=legal.max_raise_to);
      }else check(f.legal===null);
      let action;
      if(e.kind==='fold'){
        check(call>0&&e.amount===0);
        s.folded=true;
        action='fold';
      }else if(e.kind==='check'){
        check(call===0&&e.amount===0);
        action='check';
      }else if(e.kind==='call'){
        check(call>0&&e.amount===call);
        action='call';
      }else{
        check(side&&e.kind===(price?'raise':'bet')&&e.to>price);
        action='raise_to';
      }
      pay(e,actor,e.amount);
      const to=action==='raise_to'?e.to:0;
      if(j===pos)return {
        request:{stacks,button,sb,bb,ante,rake_bps,rake_cap,viewer,hole,board,history},
        original:{action,to},assumedRake
      };
      check(history.length<256);
      history.push({seat:actor,street:streets[round],action,to});
      s.acted=true;
      after=actor;
    }
    return null;
  }
  function prepare(history,pos,hero){
    try{return extract(history,pos,hero);}
    catch{return null;}
  }
  window.historyStudy={prepare};
})();
