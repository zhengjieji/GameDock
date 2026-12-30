'use strict';

(()=>{
  const $=id=>document.getElementById('cd-'+id);
  const shuffle=values=>{
    const copy=values.slice();
    for(let i=copy.length-1;i>0;i--){
      const j=Math.floor(Math.random()*(i+1));
      [copy[i],copy[j]]=[copy[j],copy[i]];
    }
    return copy;
  };
  const pick=xs=>xs[Math.floor(Math.random()*xs.length)];
  const pretty=n=>n.toLocaleString('en-US',{maximumFractionDigits:2});
  const signed=n=>n>0?'+'+pretty(n):n<0?'−'+pretty(-n):'0';
  const pct=n=>pretty(100*n)+'%';
  const action={call:'跟注',fold:'弃牌',tie:'两者等价'};
  const street={3:'翻牌',4:'转牌',5:'河牌'};
  const sum=seats=>seats.reduce((x,s)=>x+s.paid,0);

  // All ranges are suit-invariant classes. Permute the entire deal together.
  // Seat zero always closes the action, either all in or covering every bet.
  function hand(hole,board,paid,add,opponents,dead=0,fee=0){
    const perm=shuffle([...'shdc']);
    const cards=str=>str.match(/../g).map(c=>c[0]+perm['shdc'.indexOf(c[1])]);
    const seats=[paid,...opponents.map(([v])=>v)].map(v=>({paid:v,folded:false}));
    const ranges=[null,...opponents.map(([,range])=>range)];
    if(dead){seats.push({paid:dead,folded:true});ranges.push(null);}
    return {model:'uniform',ranges,scenario:{
      viewer:0,button:0,hole:cards(hole),board:cards(board),seats,call_add:add,
      rake_bps:fee,rake_cap:fee?6:0
    }};
  }
  function river(){
    const w=pick(['0.25','0.5','0.75','1']);
    const a=pick([36,60,90]),b=pick([50,80,115]);
    return [
      hand('AcKd','Kh8s3c6d2h',50,50,[[100,'KK 88 66 33 QJs:0.5 JTs:'+w]]),
      hand('AdJh','As9h8d4h2c',60,a,[[60+a,'99 88 A9s A8s T7s:0.5 JTs QTs:'+w]],0,300),
      hand('QdQs','Th7c6c3s2d',70,b,[[70+b,'TT 77 66 98s AKs AQs:'+w]],15),
      hand('TsTc','Jh9s4h9d3c',40,a,[[40+a,'JJ 99 44 A9s K9s JTs KQs:'+w+' QTs:0.5']]),
      hand('9c8c','Qc8h4c3d2s',80,b,[[80+b,'QQ 88 44 AQ KQ JT:'+w+' T9s']]),
      hand('KhQh','Ks7h5d5s2d',60,a,[[60+a,'AA AK 77 55 KJs QJs:'+w+' JTs T9s']],10)
    ];
  }
  function multi(){
    const a=pick([65,85,100]),b=pick([24,36,45]);
    return [
      hand('Ts9s','Js8h4c',50,a,[[40,'QQ+'],[50+a,'JJ 88 44 AJ']],10),
      hand('AcQd','Ad8s6h2c',24,b,[[130,'ATs+ 88 66'],[130,'TT+ AJ AQ AK']]),
      hand('KcKd','Jd9s7h4h2s',70,a,[[44,'JJ 99 77 T8s'],[70+a,'QQ+ AJ KJs QJs']],20,400),
      hand('AhJh','KhTh6s3c',60,a,[[50,'KT KQ 66'],[60+a,'KK TT AK KJs']],0,300),
      hand('QcJs','QsJc8h7c4s',35,b,[[100,'QQ JJ 88 T9s KQ'],[100,'AQ QJ 87s 77']],12),
      hand('9h9s','8h6h2d',50,a,[[32,'66 22 88 86s'],[50+a,'TT+ A8s 98s 87s 76s']])
    ];
  }
  function deal(mode){
    if(mode==='river')return shuffle(river());
    if(mode==='multi')return shuffle(multi());
    const a=pick([38,50,64]),b=pick([40,70,90]);
    const m=multi();
    return shuffle([
      river()[0],
      hand('AsQs','Ks7s2d',60,a,[[60+a,'KK AK KQ KJs 77 22']],10),
      hand('AcQc','Kd7s2c3h',40,b,[[40+b,'QQ+ AK KQs 77']]),
      pick(m.slice(0,2)),pick(m.slice(2,4)),pick(m.slice(4,6))
    ]);
  }
  function card(c){
    if(!c)return '<span class="card blank"></span>';
    return '<span class="card face cd-'+c[1]+'" aria-label="'+c+'"><b>'+
      (c[0]==='T'?'10':c[0])+'</b><span>'+({s:'♠',h:'♥',d:'♦',c:'♣'})[c[1]]+'</span></span>';
  }
  const name=i=>'对手 '+String.fromCharCode(64+i);
  function layout({scenario:s,ranges}){
    const opp=s.seats.slice(1).filter(p=>!p.folded);
    const dead=s.seats.find(p=>p.folded);
    const total=sum(s.seats);
    const bet=s.call_add;
    const seat=(p,k)=>'<div class="cd-seat"><span class="cd-backs" aria-hidden="true"><i class="card back"></i><i class="card back"></i></span>'+
      '<b>'+name(k+1)+'</b><span>全压 '+p.paid+'</span></div>';
    $('felt').innerHTML='<div class="cd-oval"></div><div class="cd-seats">'+opp.map(seat).join('')+'</div>'+
      '<div class="cd-center"><div class="cd-pot">'+chips(total)+'底池 '+total+'</div>'+
      '<div class="cd-board">'+Array.from({length:5},(_,i)=>card(s.board[i])).join('')+'</div>'+
      '<div class="cd-dead">'+(dead?'含弃牌玩家已投的 '+dead.paid:'')+'</div></div>'+
      '<div class="cd-hero"><div class="cd-cards">'+s.hole.map(card).join('')+'</div>'+
      '<div><i title="庄位">D</i>你 · 已投 '+s.seats[0].paid+'</div></div>';
    $('assume').innerHTML='<div class="cd-meta">'+street[s.board.length]+' · '+(opp.length+1)+' 人争池'+
      (s.rake_bps?' · 抽水 '+s.rake_bps/100+'% 上限 '+s.rake_cap:' · 无抽水')+'</div>'+
      opp.map((p,k)=>'<div class="cd-range"><span>'+name(k+1)+'</span><b>'+ranges[k+1].replaceAll(':','&nbsp;×')+'</b></div>').join('');
    $('price').textContent='要跟注 '+bet+' 吗？';
    $('call').textContent='跟注 '+bet;
  }
  let set=[],saved=[],batch=[],at=0,revisiting=false,controller=null;
  const misses=()=>saved.filter(r=>r.miss);
  function counters(){
    for(const [key,n] of [['count',saved.length],['wrong',misses().length]]){
      $(key).dataset.count=n;$(key).textContent=n;
    }
    $('progress').innerHTML=set.map((q,i)=>{
      const record=saved[i];
      return '<i class="'+(record?(record.miss?'bad':'good'):q===batch[at]?'here':'')+'"></i>';
    }).join('');
  }
  function scroll(el){
    if(el.getBoundingClientRect().bottom>innerHeight||el.getBoundingClientRect().top<0)
      el.scrollIntoView({block:'nearest'});
  }
  function show(){
    controller?.abort();
    controller=new AbortController();
    $('finish').hidden=$('feedback').hidden=$('alert').hidden=true;
    $('decision').hidden=$('hand').hidden=false;
    $('fold').disabled=$('call').disabled=false;
    $('result').replaceChildren();
    const q=batch[at];
    $('index').textContent=(revisiting?'错题复练':!saved[at]?'第':'本手重练')+' '+(at+1)+' / '+batch.length;
    layout(q);
    counters();
  }
  function start(){
    set=deal($('mode').value);saved=[];batch=set;at=0;revisiting=false;
    show();
  }
  function next(){
    if(++at<batch.length)show();
    else finish();
    $('session').scrollIntoView({block:'start'});
  }
  function finish(){
    controller?.abort();
    $('hand').hidden=true;$('finish').hidden=false;
    $('index').textContent='本组成绩';
    $('score').textContent='答对 '+(saved.length-misses().length)+' / '+saved.length+' 题';
    $('cost').textContent='首次作答合计损失 '+pretty(saved.reduce((v,r)=>v+r.loss,0))+' 筹码';
    $('list').innerHTML=saved.map(({q,choice,r,loss,miss},i)=>
      '<div class="cd-line"><div class="cd-mini">'+q.scenario.hole.map(card).join('')+'</div>'+
      '<div><b>你选'+action[choice]+' · '+(r.verdict==='tie'?action.tie:'应'+action[r.verdict])+'</b>'+
      '<small>'+q.scenario.board.map(c=>c[0]+({s:'♠',h:'♥',c:'♣',d:'♦'})[c[1]]).join(' ')+' · 底池 '+sum(q.scenario.seats)+'</small>'+
      '<small>跟注 '+r.call_add+' EV '+signed(r.call_ev)+'　弃牌 EV 0</small></div>'+
      '<div><b class="'+(miss?'bad':'good')+'">'+(miss?'损失 '+pretty(loss):'✓ 正确')+'</b>'+
      '<button data-cd-repeat="'+i+'">重练</button></div></div>').join('');
    $('list').onclick=e=>{
      const redo=e.target.closest('[data-cd-repeat]');
      if(!redo)return;
      revisiting=true;batch=[saved[+redo.dataset.cdRepeat].q];at=0;show();window.scrollTo(0,0);
    };
    $('misses').disabled=!misses().length;
  }
  function grade(choice,q,r){
    if(r.method!=='exact'||!(r.verdict in action)){
      $('alert').textContent='这一题未能精确计算，未计分。请换一组。';
      $('alert').hidden=false;return;
    }
    const miss=r.verdict!=='tie'&&choice!==r.verdict;
    const loss=miss?Math.abs(r.call_ev):0;
    if(!revisiting&&!saved[at])saved.push({q,r,choice,miss,loss});
    counters();
    $('verdict').className=miss?'bad':'good';
    $('verdict').dataset.verdict=r.verdict;
    $('verdict').textContent='你选了'+action[choice]+' · '+(r.verdict==='tie'?action.tie:miss?'应'+action[r.verdict]:'正确');
    $('ev').dataset.value=r.call_ev;$('ev').textContent=signed(r.call_ev);
    $('loss').dataset.value=loss;$('loss').textContent=pretty(loss);
    const excluded=r.pots.filter(p=>!p.eligible.includes(0)).reduce((v,p)=>v+p.gross-p.rake,0);
    const reason=excluded?'有 '+excluded+' 筹码在你无法争夺的边池中。':r.pots.length>1?
      '你从主池和边池平均分得的筹码分别为 '+r.pots.map(p=>pretty(p.payout)).join(' 和 ')+'。':
      '平均分得 '+pretty(r.payout)+'，本次跟注需再投入 '+r.call_add+'。';
    $('share').textContent=pct(r.received_share);
    $('required').textContent=pct(r.required_share);
    const meter=$('feedback').querySelector('.cd-meter');
    meter.style.setProperty('--share',100*r.received_share+'%');
    meter.style.setProperty('--price',100*r.required_share+'%');
    $('why').textContent=reason+'你可以争夺的底池为 '+pretty(r.contestable)+' 筹码。';
    $('next').textContent=at+1<batch.length?'下一题 →':'查看成绩';
    $('feedback').hidden=false;
    const details=document.createElement('details'),label=document.createElement('summary');
    label.textContent='查看计算与底池分配';
    details.append(label,...$('result').childNodes);
    $('result').append(details);
    scroll($('feedback'));
  }
  function decide(choice){
    if($('decision').hidden||controller.signal.aborted)return;
    $('decision').hidden=true;
    const q=batch[at],signal=controller.signal;
    let animate=!document.hidden&&!matchMedia('(prefers-reduced-motion: reduce)').matches,speed=1;
    try{
      animate&&=localStorage.getItem('pokerlab.table.motion')!=='0';
      if(localStorage.getItem('pokerlab.table.speed')==='2')speed=2;
    }catch{}
    $('felt').style.setProperty('--cd-speed',speed);
    $('felt').querySelector('.cd-hero').classList.add('cd-'+choice);
    $('felt').classList.toggle('cd-static',!animate);
    if(animate&&choice==='call'){
      const bet=document.createElement('div');
      bet.className='cd-bet';bet.innerHTML=chips(q.scenario.call_add);
      $('felt').append(bet);
    }
    window.callEquity.mount($('result'),{...q,signal,labels:q.scenario.seats.map((_,i)=>name(i)),auto:true,
      onResult:r=>{if(!signal.aborted)grade(choice,q,r);}});
  }
  function reset(){
    controller?.abort();
    set=[];batch=[];saved=[];
    $('session').hidden=$('start').disabled=true;
  }
  window.addEventListener('pokerlab-account-reset',reset);
  window.addEventListener('pagehide',reset);
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
  window.riverAccount.ready.then(ok=>{
    if(!ok)return;
    if(!window.riverAccount.canStudy){
      $('alert').textContent='当前账号没有研究权限。';$('alert').hidden=false;return;
    }
    $('session').hidden=$('start').disabled=false;
    $('fold').onclick=()=>decide('fold');$('call').onclick=()=>decide('call');
    $('retry').onclick=()=>{show();scroll($('decision'));};
    $('next').onclick=next;
    $('start').onclick=$('more').onclick=()=>{start();window.scrollTo(0,0);};
    $('misses').onclick=()=>{
      if(!misses().length)return;
      revisiting=true;batch=misses().map(x=>x.q);at=0;show();window.scrollTo(0,0);
    };
    $('study').onclick=()=>{
      if(!window.riverAccount.openCallTool(batch[at])){
        $('alert').textContent='无法打开工具。请允许此站点打开新标签页并暂存题目。';
        $('alert').hidden=false;
        scroll($('alert'));
      }else $('alert').hidden=true;
    };
    start();
  });
})();
