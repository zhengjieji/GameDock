'use strict';
// Shared by the practice page and the decision dialog in the range browser.
(() => {
  const $=id=>document.getElementById(id);
  const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const glyph={s:'♠',d:'♦',h:'♥',c:'♣'};
  const streets={3:'翻牌',4:'转牌',5:'河牌'};
  const other=p=>p==='oop'?'ip':'oop';
  const parts=c=>[c.slice(0,2),c.slice(2)];
  const pick=a=>a[Math.floor(Math.random()*a.length)];
  const number=(v,places=4)=>Math.abs(v)<1e-11?'0':
    Math.abs(v)<10**-places?String(+v.toPrecision(3)):String(+v.toFixed(places));
  const pct=v=>v>0&&v<.0001?'&lt;0.01%':v<1&&v>.9999?'&gt;99.99%':number(v*100,2)+'%';
  const actionName=a=>a.label.replace(/^Raise to/,'加注到').replace(/^All-in/,'全压至')
    .replace(/^Check/,'过牌').replace(/^Bet/,'下注').replace(/^Fold/,'弃牌').replace(/^Call/,'跟注');
  const action=a=>esc(actionName(a));
  const check=a=>a.label==='Check';
  const fold=a=>a.label==='Fold';
  const streetPack=row=>row?.source==='pack'&&Number.isSafeInteger(row.street_bytes)&&row.street_bytes>0;
  const flopLimited=origin=>!!origin?.packRow&&!origin.entry&&!origin.streetPack;
  const call=a=>a.label.startsWith('Call ');
  const tone=a=>fold(a)?'fold':check(a)||call(a)?'passive':'pressure';
  const fraction=(v,pot)=>number(100*v/pot,1)+'%';
  const eligible=c=>!c.locked&&Number.isFinite(c.reach)&&c.reach>1e-8&&Number.isFinite(c.ev)&&
    Array.isArray(c.action_ev)&&c.action_ev.length>1&&c.action_ev.every(Number.isFinite)&&
    Array.isArray(c.strategy)&&c.strategy.length===c.action_ev.length&&c.strategy.every(p=>Number.isFinite(p)&&p>=0&&p<=1+1e-8)&&
    Math.abs(c.strategy.reduce((x,y)=>x+y,0)-1)<1e-7;
  const source=n=>n.source_id??n.id;
  const key=({n,c,deck})=>{
    const tail=deck?n.board.slice(Number(deck[0])).join(''):'';
    return [deck,source(n),c.combo,...(tail?[tail]:[])].join('/');
  };

  // A street's 'to' is the player's total on that street, never the increment.
  function trace(doc,node,links){
    const route=[];
    let child=node;
    while(child.id!==0){
      const p=doc.result.nodes[links.get(child.id)?.id];
      if(!p||p.id>=child.id)throw Error('练习局面的行动路径不完整。');
      const index=p.actions.findIndex(a=>a.child===child.id||a.runouts.some(step=>step.child===child.id));
      if(index<0)throw Error('无法还原行动。');
      route.unshift({p,index,child});
      child=p;
    }
    const left={oop:doc.request.stack,ip:doc.request.stack},bets={oop:0,ip:0},line=[];
    for(const {p,index,child} of route){
      const a=p.actions[index];
      left[p.actor]-=a.to-bets[p.actor];
      bets[p.actor]=a.to;
      line.push({actor:p.actor,move:action(a)});
      if(p.board.length!==child.board.length){
        bets.oop=bets.ip=0;
        line.push({street:child.board.length,draw:child.board.at(-1)});
      }
    }
    return {left,bets,line,route};
  }

  // The player's own decisions are separate from initial hand weight, blockers,
  // chance cards and the opponent's play. Conditional reach includes all four.
  const handIndices=new WeakMap();
  function handIndex(n,combo){
    let indices=handIndices.get(n);
    if(!indices){
      indices=new Map(n.combos.map((c,i)=>[canonical(c.combo),i]));
      handIndices.set(n,indices);
    }
    return indices.get(canonical(combo));
  }
  function pathProbability(n,c,route){
    let probability=1;
    for(const {p,index} of route){
      if(p.actor!==n.actor)continue;
      const prior=p.combos[handIndex(p,c.combo)];
      if(!prior)return 0;
      probability*=prior.strategy[index];
    }
    return probability;
  }
  const responseFields={3:'flop_quality',4:'turn_quality',5:'river_quality'};
  const responseFor=(result,n)=>result[responseFields[n.board.length]]?.[n.id];
  function validateResponse(n,info,route=null,rootOnly=false){
    const invalid=()=>{throw Error(streets[n.board.length]+'评估与节点、行动或手牌不匹配，请重新导出。');};
    if(!info||info.source_id!==source(n)||info.actor!==n.actor||
      !Array.isArray(info.board)||info.board.length!==n.board.length||!info.board.every((v,i)=>v===n.board[i])||
      !Array.isArray(info.rows)||info.rows.length!==n.combos.length)invalid();
    const live=n.combos.some(c=>c.reach>0);
    for(const gain of [info.oop_gain,info.ip_gain])
      if(live?(!Number.isFinite(gain)||gain<0):gain!==null)invalid();
    let gain=0,complete=live;
    for(let i=0;i<info.rows.length;i++){
      const c=n.combos[i],row=info.rows[i];
      if(!c.reach){
        if(row!==null)invalid();
        continue;
      }
      if(!Array.isArray(row)||row.length!==2+n.actions.length||row[0]!==c.combo||
         !Number.isFinite(row[1])||row[1]<0||row[1]>1+1e-8||
         (route&&Math.abs(row[1]-pathProbability(n,c,route))>1e-8*Math.max(row[1],1e-12)))invalid();
      let optimal=c.locked?0:-Infinity;
      for(let j=0;j<n.actions.length;j++){
        const a=n.actions[j],v=row[j+2],base=c.action_ev[j],eps=1e-7*Math.max(1,n.pot,Math.abs(base));
        if(!Number.isFinite(v))invalid();
        // A turn check or call can lead to a chance node, including an
        // unexpanded river. An absent direct child need not be terminal.
        const terminal=fold(a)||(route&&!rootOnly&&a.child==null&&!a.needs_card&&!a.runouts?.length);
        if(base===null){complete=false;continue;}
        if(!Number.isFinite(base)||v<base-eps||(terminal&&v>base+eps))invalid();
        optimal=c.locked?optimal+v*c.strategy[j]:Math.max(optimal,v);
      }
      if(!Number.isFinite(c.ev))complete=false;
      gain+=c.reach*(optimal-c.ev);
    }
    if(complete&&(!Number.isFinite(gain)||Math.abs(gain-info[n.actor+'_gain'])>1e-7*Math.max(n.pot,Math.abs(gain))))invalid();
  }
  function validateRiver(result,links){
    for(const length of [3,4,5]){
      const key=responseFields[length];
      if(!Object.hasOwn(result,key))continue; // Legacy snapshots.
      const data=result[key];
      const invalid=()=>{throw Error(streets[length]+'评估与节点、行动或手牌不匹配，请重新导出。');};
      if(!data||typeof data!=='object'||Array.isArray(data))invalid();
      let count=0;
      for(const n of result.nodes){
        if(n.board.length!==length)continue;
        count++;
        const route=[];
        for(let id=n.id;id!==0;){
          const p=result.nodes[links.get(id)?.id];
          if(!p||p.id>=id)invalid();
          const index=p.actions.findIndex(a=>a.child===id||a.runouts.some(r=>r.child===id));
          if(index<0)invalid();
          if(p.actor===n.actor)route.unshift({p,index});
          id=p.id;
        }
        validateResponse(n,data[n.id],route,result.root_only);
      }
      if(Object.keys(data).length!==count)invalid();
    }
  }
  // Ignore roundoff from summing chance outcomes at the 0.5% boundary.
  const tolerance=.005+1e-12;
  // Compare choices against the same opponent before seeing the answer.
  // Keeping the original policy after an action is feasible. Optimal
  // continuation after another action is bounded by its best response.
  function compareContinuation(ev,br,pot){
    if(!br)return {changed:false,crosses:false,margin:null};
    const best=ev.indexOf(Math.max(...ev));
    const others=(v,i)=>Math.max(...v.filter((_,j)=>j!==i));
    const changed=br.some((v,i)=>(v-ev[i])/pot>tolerance);
    const index=ev.findIndex((v,i)=>(others(ev,i)-br[i])/pot<=tolerance&&
      (others(br,i)-v)/pot>tolerance);
    const crosses=index>=0;
    const boundary=crosses?{index,low:Math.max(0,others(ev,index)-br[index]),
      high:others(br,index)-ev[index],limit:.005*pot}:null;
    const lead=ev[best]-others(br,best);
    const margin=changed&&Number.isFinite(lead)&&lead/pot>tolerance?lead:null;
    return {changed,crosses,margin,boundary};
  }
  function boundaryNote(actions,{index,low,high,limit}){
    return '只调整自己的后续打法，「'+action(actions[index])+'」距最高 EV 可差 '+number(low)+' 到 '+
      number(high)+' 筹码，跨过了 '+number(limit)+' 筹码的判分线。';
  }
  function marginNote(actions,ev,margin){
    if(margin==null)return '';
    const best=actions[ev.indexOf(Math.max(...ev))];
    const other=actions.length===2?action(actions[1-actions.indexOf(best)]):'其他行动';
    return '即使'+other+'后每一步都选最优，原策略下的'+action(best)+'仍至少领先 <b data-br-margin>'+number(margin)+'</b> 筹码。';
  }
  function reversal(actions,base,optimized,pot){
    const before=base.indexOf(Math.max(...base)),after=optimized.indexOf(Math.max(...optimized));
    const oldLead=base[before]-base[after],newLead=optimized[after]-optimized[before];
    if(Math.min(oldLead,newLead)<=pot*1e-8)return '';
    return '按原策略，「'+action(actions[before])+'」比「'+action(actions[after])+'」多 '+number(oldLead)+
      ' 筹码。若后续改用最佳回应，「'+action(actions[after])+'」反而多 '+number(newLead)+' 筹码。';
  }
  function assessment(q){
    const {n,c,doc,context}=q;
    if(!eligible(c)||n.actions.length!==c.strategy.length)throw Error('没有可评估的行动 EV。');
    const top=Math.max(...c.action_ev);
    const best=n.actions.map((_,i)=>i).filter(i=>c.action_ev[i]===top);
    const significant=c.strategy.map((_,i)=>i).filter(i=>c.strategy[i]>=.01);
    // Also catches an apparently pure action that trails a zero-frequency
    // alternative. No choice can make an unreliable hand count as a hit.
    // Retain the largest material shortfall for the range inspector. The
    // blind exercise uses only the yes/no verdict until the first answer.
    const conflictIndex=significant.filter(i=>(top-c.action_ev[i])/n.pot>tolerance)
      .sort((i,j)=>c.action_ev[i]-c.action_ev[j])[0];
    const conflict=conflictIndex!==undefined;
    const poor=!(Number.isFinite(doc.result.gap)&&doc.result.gap>=0&&.5*doc.result.gap/doc.request.pot<=tolerance&&doc.result.iterations>0);
    const rare=context.route.some(({p,index})=>p.combos.reduce((sum,hand)=>sum+hand.reach*hand.strategy[index],0)<1e-6);
    const info=responseFor(doc.result,n);
    const row=info?.rows[handIndex(n,c.combo)];
    const ownPath=row?.[1]??pathProbability(n,c,context.route);
    // An earlier almost-abandoned line can stop contributing to the average
    // strategy of every later public card, even when the hand is still live.
    const beforeDraw=pathProbability(n,c,context.route.filter(({p})=>p.board.length<n.board.length));
    const rareDraw=beforeDraw<.01;
    const rareOwn=ownPath<1e-4||rareDraw;
    const unchecked=!row?streets[n.board.length]:null;
    const localRatio=info?(info.oop_gain+info.ip_gain)/(2*n.pot):null;
    const local=localRatio>tolerance;
    const continuation=row?.slice(2);
    const {changed,crosses,margin,boundary}=compareContinuation(c.action_ev,continuation,n.pot);
    const flip=continuation?reversal(n.actions,c.action_ev,continuation,n.pot):'';
    // A terminal two-way chop may show different policy EVs when a strategy
    // folds to a nearly unreached bet. Do not call a free check a mistake.
    const riverHands=n.board.length===5&&n.actions.some(check)?opponentRange(q):null;
    const heroScore=riverHands?.length?bestFive([...n.board,...parts(c.combo)]).score:null;
    const chop=heroScore!==null&&riverHands.every(({hand})=>bestFive([...n.board,...parts(hand)]).score===heroScore);
    const unstable=poor||conflict||local||crosses||(changed&&margin===null);
    const example=changed?riverExample(q,continuation):null;
    return {best,top,significant,poor,rare,chop,conflict,conflictIndex,rareOwn,ownPath,rareDraw,beforeDraw,unchecked,example,flip,
      local,localRatio,continuation,changed,crosses,margin,
      boundaryNote:boundary?boundaryNote(n.actions,boundary):'',locked:!!doc.request.locks?.length,
      uncertain:unchecked||unstable||rare||rareOwn||chop,refinable:!unchecked&&!chop&&!rare&&!rareOwn&&unstable};
  }
  // Explain one actual decision on this street. Isolate the
  // improvement at that decision by using the same optimized continuation
  // after every action. A locked, unreachable or missing row teaches nothing.
  function riverExample({doc,n,c},continuation){
    const {nodes}=doc.result;
    let example=null;
    for(const [i,first] of n.actions.entries()){
      if(continuation[i]-c.action_ev[i]<=n.pot*tolerance||first.child==null)continue;
      const otherNode=nodes[first.child];
      if(!otherNode||otherNode.actor===n.actor)continue;
      for(const reply of otherNode.actions){
        if(reply.child==null)continue;
        const next=nodes[reply.child];
        if(!next||next.actor!==n.actor)continue;
        const h=handIndex(next,c.combo),hand=next.combos[h],entry=responseFor(doc.result,next)?.rows[h];
        if(!entry||!eligible(hand))continue;
        const ev=entry.slice(2),highest=Math.max(...ev);
        const gain=highest-ev.reduce((sum,v,j)=>sum+v*hand.strategy[j],0);
        if(gain<=Math.max(1e-7*next.pot,example?.gain??0))continue;
        const j=ev.indexOf(highest);
        example={first,reply,choice:next.actions[j],frequency:hand.strategy[j],gain};
      }
    }
    return example;
  }
  function qualityReason(g){
    if(g?.ownPath<1e-4)return '按当前策略，持这手牌时，之前这些选择同时出现的概率低于 0.01%。';
    if(g?.rareDraw)return '按当前策略，持这手牌在前一街采取这组行动的频率为 '+pct(g.beforeDraw)+'，低于 1%。该局面的策略可能尚未充分训练。';
    if(g?.unchecked)return '旧存档没有'+g.unchecked+'后续收益对照，请重新求解或从检查点读取。';
    if(g?.changed&&g.margin===null)return '如果改变后续打法，有行动的 EV 会提高超过底池的 0.5%。';
    if(g?.crosses)return g.boundaryNote;
    if(g?.local)return '在这个局面，双方各自能提高的 EV 平均超过底池的 0.5%。';
    return '';
  }
  function riverDetails(n,c,g,value=v=>v){
    if(!g?.continuation)return '';
    const context=g.locked?'后续已锁定的行动仍按锁定频率执行。':'';
    const e=g.example;
    const line=e?'<p data-river-example>例如，你'+action(e.first)+'，对手'+action(e.reply)+
      '。这时 <b>'+action(e.choice)+'</b> 的 EV 最高，原策略选它的频率为 '+pct(e.frequency)+
      '。后续都按最佳回应打时，这一步改为总选它，平均收益多 '+number(e.gain)+' 筹码。</p>':'';
    const margin=g.margin==null?'':'<p class="pr-margin">'+marginNote(n.actions,c.action_ev,g.margin)+'</p>';
    const show=n.board.length<5&&g.flip;
    const cards=n.board.length===3?'转牌和河牌逐张发出。':'';
    return '<details class="pr-river pr-response"'+(show?' open':'')+'><summary>如果改变后续打法</summary>'+
      (g.flip?'<p data-br-reversal>'+g.flip+'</p>':'')+
      '<p>对手保持原策略。'+cards+'后续每步都选当时 EV 最高的行动，不能保证双方达到均衡。'+context+'</p>'+
      '<div class="pr-river-table"><small>行动</small><small>原策略 EV</small><small>后续最佳 EV</small>'+
      n.actions.map((a,i)=>'<div data-br-action="'+i+'"><span>'+action(a)+'</span><span data-river-original="'+i+'">'+number(value(c.action_ev[i],a))+
        '</span><b data-br-ev data-river-best="'+i+'">'+number(value(g.continuation[i],a))+'</b></div>').join('')+
      '</div>'+margin+line+'<p>双方各自改进策略，整个范围的平均 EV 增幅占底池的 '+pct(g.localRatio)+'。</p></details>';
  }
  function grade(q,chosen){
    const {n,c,quality}=q;
    if(!n.actions[chosen])throw Error('没有可评估的行动 EV。');
    const {top,significant,uncertain}=quality;
    const loss=top-c.action_ev[chosen];
    const mixed=significant.length>1&&significant.includes(chosen);
    const missed=!uncertain&&loss/n.pot>tolerance;
    const title=uncertain?'仅供比较':missed?'需要复练':!loss?'正确':mixed?'合理 · 混合策略':'接近最高 EV';
    return {...quality,loss,ratio:loss/n.pot,chosen,title,missed};
  }

  function inlineCard(code){
    return `<span class="pr-ink-${esc(code[1])}">${esc(code[0])}${glyph[code[1]]}</span>`;
  }
  function card(code){
    if(!code)return '<i class="pr-card pr-slot"></i>';
    return `<i class="pr-card pr-${esc(code[1])}"><b>${code[0]==='T'?'10':esc(code[0])}</b><span>${glyph[code[1]]}</span></i>`;
  }
  function seat(actor,ctx,c,reveal,pre){
    const hero=!!c,amount=ctx.bets[actor];
    const position=pre?.positions[actor];
    const button=position?position.startsWith('BTN'):actor==='ip';
    const cards=hero||reveal?parts(hero?c.combo:reveal).map(card).join(''):'<i class="pr-card pr-back"></i><i class="pr-card pr-back"></i>';
    return `<div class="pr-seat ${hero?'pr-hero':'pr-opponent'} ${ctx.folded===actor?'pr-folded':''}" data-seat="${actor}">
      <div class="pr-player"><div class="pr-pocket">${cards}</div>
        <div><small>${hero?'你':'对手'} · ${position||actor.toUpperCase()}</small><b>${ctx.left[actor]}</b></div>
        <span class="pr-stack" aria-label="身后筹码 ${ctx.left[actor]}">${chips(ctx.left[actor],2)}</span>
        ${button?'<span class="pr-button" title="庄家">D</span>':''}
      </div>
      ${amount?`<div class="pr-out" aria-label="本街已投入 ${amount}">${chips(amount)}${amount}</div>`:''}
    </div>`;
  }
  function handLine(q){
    const {n,doc,context:{line}}=q;
    const who=a=>a.actor===n.actor?'你':'对手';
    const move=a=>who(a)+' '+a.move;
    if(!line.length)return '';
    const start=streets[doc.request.board.length]+'起始 · 底池 '+doc.request.pot;
    const summary=streets[n.board.length];
    return '<details class="pr-history"><summary><span>本手行动 · '+summary+'</span></summary><div><span>'+start+'</span>'+
      line.map(a=>a.actor?'<span>'+move(a)+'</span>':'<b>'+streets[a.street]+' '+inlineCard(a.draw)+'</b>').join('')+
      '</div></details>';
  }
  function scene(q,idx,status,reveal){
    const {n,c,doc}=q,{bets}=q.context;
    const pre=q.origin?.pre||q.table;
    const middle=n.pot-bets.oop-bets.ip;
    const extra=bets[other(n.actor)]-bets[n.actor];
    return `<div class="pr-caption">
        <strong>${streets[n.board.length]}${idx?' <span>· '+idx+'</span>':''}</strong>
        <small>${pre?pre.stakes:'双人无限注 · 筹码'}${doc.request.rake_bps?' · 抽水 '+number(doc.request.rake_bps/100)+'% · 封顶 '+number(doc.request.rake_cap):''}</small></div>
      ${pre?`<div class="pr-line-context">${pre.title}</div>`:''}
      <div class="pr-table" data-node="${n.id}" data-hand="${esc(c.combo)}">
        <div class="pr-felt"></div>
        ${seat(other(n.actor),q.context,null,reveal,pre)}
        <div class="pr-middle">
          <div class="pr-pot" title="${q.settled?'底池已分给双方':'已收拢 '+middle+' 筹码，加上本街所有投入'}">${q.settled?'已分配':chips(middle)+'总底池'} <b>${n.pot}</b></div>
          <div class="pr-board">${Array.from({length:5},(_,i)=>card(n.board[i])).join('')}</div>
          <span class="pr-price">${status||(extra?'跟注需 '+extra:'可以过牌')}</span>
        </div>
        ${seat(n.actor,q.context,c,null,pre)}
      </div>
      ${handLine(q)}
      ${q.origin?.pre?.reduced?lineSource(pre,doc.request):''}`;
  }
  function rangeCount({doc},side){
    const {request}=doc,rows=request[side];
    if(rows.every(r=>/^([2-9TJQKA][cdhs]){2}$/.test(typeof r==='string'?r:r.combo)))return rows.length;
    // An imported expression such as AKs can represent several combinations.
    return doc.result.nodes.find(n=>n.actor===side&&n.board.length===request.board.length)?.combos.length;
  }
  function ranges(q,question=false){
    const {request}=q.doc;
    const pre=q.origin?.pre;
    const list=p=>request[p].map(r=>{
      const hand=typeof r==='string'?r:r.combo;
      const text=/^([2-9TJQKA][cdhs]){2}$/.test(hand)?parts(hand).map(inlineCard).join(''):esc(hand);
      if(pre)return `<span>${text} <small>${pct(pre.weights[p].get(hand))}${pre.reduced?' · ×'+number(r.weight):''}</small></span>`;
      const weight=typeof r==='string'||(r.weight===1&&!q.doc.sample)?'':' ×'+number(r.weight);
      return `<span>${text}${weight}</span>`;
    }).join(' ');
    const profile=q.deck?.split('/')[2];
    const description=profile?.startsWith('g1')?profiles[profile[2]]:null;
    const oop=rangeCount(q,'oop'),ip=rangeCount(q,'ip');
    const full=pre&&!pre.reduced;
    const compact=question&&q.deck&&!pre;
    const title=(full?'完整翻前范围与下注设置':'双方起始范围')+(oop&&ip?' · '+oop+' / '+ip:'');
    return `<details class="pr-ranges"><summary>${compact?assumptions(q):title}</summary>
      ${full?`<p class="pr-structure">${menuSummary(pre.menus)}</p>${lineSource(pre,request)}`:''}
      ${description?`<div>${description.title} · ${description.note}每个组合的权重相同。</div>`:''}
      ${pre?`<div>百分比表示该位置持这手牌时采取上述翻前行动的概率。计算时不假设已知其他玩家的弃牌。</div>`:''}
      ${pre?.reduced||q.doc.sample?'<div>× 表示抽中组合所代表的范围权重，可以大于 1。</div>':''}
      ${['oop','ip'].map(p=>`<b>${p.toUpperCase()} · ${p===q.n.actor?'你':'对手'}${pre?' · '+pre.positions[p]+' · '+pre.full[p].length+' 个原始组合':''}</b><div class="${pre?'pr-line-weights':''}">${list(p)}</div>`).join('')}
      <small>实际范围随行动和阻断牌变化。按给定范围和下注树求解，${request.rake_bps?'抽水 '+number(request.rake_bps/100)+'%，封顶 '+number(request.rake_cap)+' 筹码':'无抽水'}。</small></details>`;
  }
  // Use the exported tree, including capped and merged all-in amounts. Never
  // infer a legal price from the nominal percentages or from strategy mass.
  function assumptions(q){
    const {n,doc}=q;
    const pre=q.origin?.pre;
    const preset=q.deck?.split('/')[2];
    const kind=pre?.reduced||doc.sample?'翻前范围抽样':pre?'完整翻前范围':
      !q.deck?'自选范围':preset?.startsWith('g1')?'自选教学范围':'教学小范围';
    const oop=rangeCount(q,'oop'),ip=rangeCount(q,'ip');
    const sizes=oop&&ip?(oop===ip?'起始各 '+oop+' 个组合':'起始先手 '+oop+' / 后手 '+ip+' 个组合'):'查看起始范围';
    const facing=n.actions.some(fold),pressure=a=>!fold(a)&&!call(a)&&!check(a);
    const bets=n.actions.filter(pressure);
    function raises(node){
      if(!node?.actions.some(fold)||node.board.length!==n.board.length)return 0;
      return Math.max(0,...node.actions.filter(pressure).map(a=>1+raises(doc.result.nodes[a.child])));
    }
    const depth=facing?raises(n):Math.max(0,...bets.map(a=>raises(doc.result.nodes[a.child])));
    const canJam=bets.some(a=>a.to===q.context.left[n.actor]);
    const amounts=bets.map(a=>a.to===q.context.left[n.actor]?'全压':fraction(a.to,n.pot)+(canJam?' 底池':''));
    const menu=facing?(depth?'可加到 '+bets.map(a=>a.to).join(' / '):'只能弃牌或跟注'):
      bets.length?'下注 '+amounts.join(' / ')+(canJam?'':' 底池'):'只能过牌';
    // A root-only export drops the response nodes, not the opponent's
    // options in the solved game. Missing links cannot prove a raise cap.
    const rootOnly=doc.result.root_only===true||doc.request.root_only===true;
    const limit=rootOnly?'仅导出起点，后续行动已计入 EV':
      depth?'本街'+(facing?'还':'')+'最多加注 '+depth+' 次':facing?'':'不可加注';
    if(pre&&!pre.reduced){
      const cost=q.context.bets[other(n.actor)]-q.context.bets[n.actor];
      const price=facing?'跟注后底池 '+(n.pot+cost):menu;
      return `<div class="pr-scope pr-scope-full"><strong>${price}</strong>${limit?' · '+limit:''}
        ${q.origin?.packRow?'<span>'+(q.followUp?'继续本手 · 不计入首答和错题':flopLimited(q.origin)?'练至翻牌结束':'含后续牌街 · 可继续至河牌')+'</span>':''}
        ${pre.note?'<span>翻前范围按库内相近档位估算</span>':''}</div>`;
    }
    return `<span class="pr-scope"><span><strong>${kind}</strong> · ${sizes}</span>
      <span>${menu}${limit?' · '+limit:''}</span></span>`;
  }
  function routeLink(q){
    return q.deck&&!q.origin?.pre?'<button type="button" id="pr-use-line" aria-haspopup="dialog">练习加权范围</button>':'';
  }
  function reviewedRanges(q){
    const link=routeLink(q);
    return link?`<div class="pr-range-tools">${ranges(q)}${link}</div>`:ranges(q);
  }
  function prompt(q){
    const {n,doc}=q;
    const pos=n.actor==='oop'?'先手 OOP':'后手 IP';
    const lock=doc.result.lock_count||doc.request.locks?.length;
    const notice=q.quality.uncertain?'<span class="pr-compare"> · 本题不计分</span>':'';
    return `<div class="pr-summary pr-prompt"><span class="eyebrow">${pos}${notice}</span><h2>${handLabel(n.board,q.c.combo)}</h2></div>
      <div class="pr-options" role="group" aria-label="选择行动">${n.actions.map((a,i)=>{
        const ratio=a.to&&!call(a)?fraction(a.to-Math.max(...Object.values(q.context.bets)),n.pot+Math.abs(q.context.bets.ip-q.context.bets.oop)):'';
        return `<button class="pr-${tone(a)}" data-answer="${i}">${action(a)}${ratio?`<span>${ratio}${n.actions.some(fold)?' 跟注后底池':' 底池'}</span>`:''}</button>`;
      }).join('')}</div>
      ${q.deck&&!q.origin?.pre?'':assumptions(q)}
      <div class="pr-decision-hint">${routeLink(q)}</div>
      ${sampleNote(q)}
      ${lock?'<small class="pr-warning">本题含策略锁定，比较结果受锁定约束。</small>':''}
      ${ranges(q,true)}`;
  }

  // A node's aggregate reach includes all hero combinations. For a specific
  // hero hand, reweight villain's initial combos by their own earlier actions.
  // Only explicit inputs can be reconstructed here (lab also accepts "AKs").
  const canonical=s=>parts(s).sort().join('');
  function opponentRange({doc,n,c,context}){
    const side=other(n.actor),blocked=new Set([...n.board,...parts(c.combo)]),range=new Map();
    for(const r of doc.request[side]){
      const hand=typeof r==='string'?r:r.combo;
      if(!/^([2-9TJQKA][cdhs]){2}$/.test(hand))return null;
      if(parts(hand).some(k=>blocked.has(k)))continue;
      const id=canonical(hand);
      if(range.has(id))return null;
      range.set(id,{hand,weight:typeof r==='string'?1:r.weight});
    }
    for(const {p,index} of context.route){
      if(p.actor!==side)continue;
      const policy=new Map(p.combos.map(r=>[canonical(r.combo),r.strategy[index]]));
      for(const [id,combo] of range)combo.weight*=policy.get(id)||0;
    }
    return [...range.values()].filter(r=>r.weight>0);
  }
  function replyFrequencies(q,index){
    const response=q.doc.result.nodes[q.n.actions[index].child];
    if(!response?.actions.some(fold))return null;
    const weights=opponentRange(q);
    if(!weights?.length)return null;
    const rows=new Map(response.combos.map(r=>[canonical(r.combo),r]));
    let mass=0;
    const totals=response.actions.map(()=>0);
    for(const {hand,weight} of weights){
      const row=rows.get(canonical(hand));
      if(!row||row.reach<=1e-8)return null;
      mass+=weight;
      for(let i=0;i<totals.length;i++)totals[i]+=weight*row.strategy[i];
    }
    return mass?response.actions.map((a,i)=>({a,rate:totals[i]/mass})):null;
  }
  function foldFrequency(q,index){
    return replyFrequencies(q,index)?.find(row=>fold(row.a))?.rate??null;
  }
  function responseComparison(q){
    if(q.n.actions.length<3)return '';
    const lines=q.n.actions.map((a,i)=>{
      if(fold(a)||check(a)||call(a))return '';
      const choices=replyFrequencies(q,i);
      if(!choices)return '';
      return `<div class="pr-response" data-aggression="${i}"><b>你${action(a)}</b>${choices.map(({a,rate})=>
        `<div><span>${action(a)}</span><span>${pct(rate)}</span></div>`).join('')}</div>`;
    }).join('');
    return lines?`<details class="pr-note pr-responses"><summary>对手回应</summary>
      <p>按当前对手范围和求解策略计算，已考虑你手牌的阻断。只列出能估算应对频率的分支。</p>${lines}</details>`:'';
  }
  function conditionalRange(q){
    if(!q.deck)return '';
    const hands=opponentRange(q);
    if(!hands?.length)return '';
    const total=hands.reduce((sum,r)=>sum+r.weight,0);
    const rows=hands.sort((a,b)=>b.weight-a.weight).map(({hand,weight})=>
      `<div data-holding="${hand}"><b>${parts(hand).map(inlineCard).join('')}</b>
        <i style="--fill:${100*weight/total}%"></i><span>${pct(weight/total)}</span></div>`).join('');
    return `<details class="pr-note pr-posterior"><summary>对手范围 · ${hands.length}</summary>
      <p>已排除公共牌和你手牌阻挡的组合，再按对手先前各步的行动频率加权。</p>${rows}</details>`;
  }
  // All training pots are in integer chips. Gross is at most 3e9,
  // so basis-point multiplication stays below Number.MAX_SAFE_INTEGER.
  function rake(q,gross){
    const {rake_bps=0,rake_cap=0}=q.doc.request;
    return Math.min(rake_cap,Math.floor(gross*rake_bps/10000));
  }
  function explanation(q,g){
    const {n,c}=q,ev=c.action_ev;
    const f=n.actions.findIndex(fold),k=n.actions.findIndex(call);
    const sentences=[];
    if(k>=0&&f>=0&&g.chosen!==k&&g.chosen!==f){
      const raise=n.actions[g.chosen],folds=foldFrequency(q,g.chosen);
      const extra=raise.to-q.context.bets[n.actor];
      sentences.push(`${action(raise)} 需再投入 ${extra} 筹码。`);
      if(folds!==null)sentences.push(`对手会用 ${pct(folds)} 的范围弃牌。`);
    }else if(k>=0&&f>=0){
      const due=n.actions[k].to-q.context.bets[n.actor],finalPot=n.pot+due;
      const edge=ev[k]-ev[f];
      if(n.board.length===5||q.context.left[n.actor]===due){
        // Fold includes any sunk chips from earlier actions at the same root.
        const fee=rake(q,finalPot),net=finalPot-fee;
        if(net<due)sentences.push('扣除抽水后，赢下整个底池也无法收回跟注。');
        else{
          const equity=(edge+due)/net;
          sentences.push((fee?'扣除 '+fee+' 筹码抽水后，':'')+`跟注保本需要 ${pct(due/net)} 的权益，你有 ${pct(Math.min(1,Math.max(0,equity)))}。`);
        }
      }else{
        sentences.push(`跟注 ${due} 后，底池增至 ${finalPot}。`);
      }
      if(n.board.length<5&&q.context.left[n.actor]!==due)sentences.push(edge?`跟注的 EV 比弃牌${edge>0?'高':'低'} ${number(Math.abs(edge))} 筹码。`:'跟注和弃牌的收益相同。');
      const raise=g.best.find(i=>i!==k&&i!==f);
      if(raise!=null){
        const folds=foldFrequency(q,raise);
        if(folds!==null)sentences.push(`${action(n.actions[raise])} 后，对手弃牌率为 ${pct(folds)}。`);
      }
    }else{
      const checkIndex=n.actions.findIndex(check);
      const betIndex=ev.reduce((i,v,j)=>j!==checkIndex&&(i<0||v>ev[i])?j:i,-1);
      if(checkIndex>=0&&betIndex>=0){
        const focus=g.chosen===checkIndex?betIndex:g.chosen;
        const gain=ev[focus]-ev[checkIndex],bet=n.actions[focus];
        const folds=foldFrequency(q,focus);
        if(folds!==null){
          sentences.push(`${action(bet)} 后，对手弃牌率为 ${pct(folds)}。`);
          if(n.board.length===5&&n.actor==='ip'&&Math.abs(ev[checkIndex]+q.doc.request.stack-q.context.left[n.actor])<.0001){
            const net=n.pot-rake(q,n.pot);
            if(net>0)sentences.push(`纯诈唬需要对手弃牌 ${pct(bet.to/(bet.to+net))} 才能保本。`);
          }
        }
        if(n.board.length<5){
          const size=bet.to;
          if(n.actor==='ip'&&gain<0)sentences.push(`过牌可以免费看${n.board.length===3?'转牌':'河牌'}。`);
          else if(size===q.context.left[n.actor])sentences.push(`对手跟注全压后，底池为 ${n.pot+2*size}。`);
          else sentences.push(`若对手跟注 ${size}，下街底池为 ${n.pot+2*size}，双方各剩 ${q.context.left[n.actor]-size} 筹码。`);
        }
        const comparison=gain?`${action(bet)} 的 EV 比过牌${gain>0?'高':'低'} ${number(Math.abs(gain))} 筹码。`:`${action(bet)} 和过牌的 EV 相同。`;
        if(!sentences.length)sentences.push(comparison);
      }
    }
    if(g.chop)sentences.unshift('无论对手持有什么牌，摊牌时都会平分底池。此题不计分。');
    else if(qualityReason(g))sentences.unshift(qualityReason(g)+'本题所有选项均不计分。');
    else if(g.poor)sentences.unshift('求解精度有限，仅展示当前策略的比较，不计分。');
    else if(g.rare)sentences.unshift('这组行动极少出现，策略频率不够可靠，本题不计分。');
    else if(g.conflict)sentences.unshift('至少一项使用频率达到 1% 的行动，其 EV 损失仍超过底池的 0.5%。本题所有选项均不计分。'+
      (q.origin?.checkpoint&&q.doc.result.stop_reason!=='target'?'可在「范围分析」中续算后复核。':'建议增加求解轮数后复核。'));
    return sentences.join('');
  }

  // A solve reports net chips since its root. Only the acting seat's own
  // earlier contributions are sunk. Keep the raw solver values for grading
  // and comparisons, and rebase both exercises from the pre-answer state.
  function bindEV(q,g,panel){
    const {n,c,context,doc:{request}}=q;
    const paid=request.stack-context.left[n.actor];
    const opponent=request.stack-context.left[other(n.actor)];
    const known=Number.isSafeInteger(paid)&&paid>=0&&opponent>=paid&&opponent<=request.stack&&
      request.pot+paid+opponent===n.pot&&opponent-paid===Math.abs(context.bets.ip-context.bets.oop);
    const scale=panel.querySelector('.pr-ev-scale');
    const caption=document.createElement('span');
    caption.id='pr-base';
    scale.append(caption);
    const toggle=known&&paid?document.createElement('button'):null;
    if(toggle){
      toggle.id='pr-ev-origin';
      toggle.onclick=()=>{q.rootEV=!q.rootEV;update();};
      scale.append(toggle);
    }
    function update(){
      const current=known&&!q.rootEV;
      const offset=current?paid:0;
      const basis=!known?'起点 EV · 无法核对已投入的筹码':
        !paid?'此刻 EV':
        current?'此刻 EV · 不计已投 '+paid:'起点 EV · 扣除已投 '+paid;
      caption.textContent='决策前底池 '+n.pot+' 筹码 · '+basis;
      if(toggle){
        toggle.setAttribute('aria-pressed',String(current));
        toggle.textContent=current?'切到起点 EV':'切到此刻 EV';
      }
      const values=c.action_ev.map((ev,i)=>current&&fold(n.actions[i])?0:ev+offset);
      panel.querySelectorAll('[data-result] b,[data-mix-result] b').forEach((b,i)=>{
        b.textContent=number(values[i]);
      });
      panel.querySelectorAll('[data-river-original]').forEach((el,i)=>{
        el.textContent=number(values[i]);
      });
      panel.querySelectorAll('[data-river-best]').forEach((el,i)=>{
        el.textContent=number(current&&fold(n.actions[i])?0:g.continuation[i]+offset);
      });
      if(g.weights){
        const f=n.actions.findIndex(fold);
        const mean=(weights,ev)=>number(current&&weights[f]===1?0:ev+offset);
        panel.querySelector('[data-mine-ev]').textContent=mean(g.weights,g.mine);
        panel.querySelector('[data-policy-ev]').textContent=mean(c.strategy,g.solver);
        panel.querySelector('[data-top-ev]').textContent=number(Math.max(...values));
      }
    }
    update();
  }

  function feedback(q,g,session,repeatedInSet){
    const {n,c,doc}=q,{result,request}=doc;
    const top=g.best.map(i=>action(n.actions[i])).join(' / ');
    const freq=c.strategy[g.chosen],main=c.strategy.indexOf(Math.max(...c.strategy));
    const uncommon=!g.uncertain&&!g.missed&&freq<.01;
    const title=q.openStudy&&!g.uncertain?'行动对比':uncommon?'EV 可接受 · '+(freq?'极少使用':'策略未采用'):g.title;
    // Policy frequency describes how often to play an action. The loss
    // and the action named in the verdict use the very same EV maximum.
    const mixed=g.significant.length>1;
    const policy=[];
    if(!g.uncertain){
      if(mixed&&!title.includes('混合策略'))policy.push('混合策略');
      if(!g.best.includes(main)||uncommon&&g.best.length>1)policy.push('常用打法 · '+action(n.actions[main]));
    }
    const bestLabel=g.uncertain?'当前最高 EV':g.best.length>1?'并列最高 EV':
      uncommon&&g.best.includes(main)?'最高 EV · 常用打法':'最高 EV';
    const choice=action(n.actions[g.chosen]);
    const prior=q.original;
    const delta=prior==null?0:c.action_ev[g.chosen]-c.action_ev[prior];
    const record=q.originalNote?esc(q.originalNote):'牌谱中你选择了';
    const comparison=prior==null?'':`<p id="pr-original">${record} <b>${action(n.actions[prior])}</b>。${prior===g.chosen?'本次选择相同。':delta===0?'两项 EV 相同。':'本次选择的 EV 比原行动'+(delta>0?'高 ':'低 ')+number(Math.abs(delta))+' 筹码。'}</p>`;
    const rows=n.actions.map((a,i)=>{
      const v=c.action_ev[i],best=g.best.includes(i),selected=i===g.chosen;
      return `<div class="pr-result ${best?'is-best':''} ${selected?'is-choice':''}" data-result="${i}">
        <span>${action(a)}${selected?'<small>你选的</small>':''}${best?'<small>最高</small>':''}${prior===i?'<small>牌谱原行动</small>':''}</span>
        <span${selected?' data-choice-share':''}${i===main?' data-policy-main':''}>${pct(c.strategy[i])}<i style="--fill:${Math.min(1,c.strategy[i])*100}%"></i></span>
        <b></b><span>${number(g.top-v)}</span>
      </div>`;
    }).join('');
    const packedEnd=flopLimited(q.origin)&&n.actions[g.chosen].needs_card;
    const proceed=q.deck&&!fold(n.actions[g.chosen])&&!packedEnd;
    return `<div class="pr-summary ${g.uncertain?'pr-warning':g.missed?'pr-miss':uncommon?'pr-uncommon':'pr-hit'}">
      <div class="pr-recap"><span>你的手牌 ${parts(c.combo).map(inlineCard).join(' ')}</span><span>${streets[n.board.length]} ${n.board.map(inlineCard).join(' ')}</span></div>
      <div class="pr-verdict">
        <div><strong>${title}</strong>
          <h2><span data-best-action>${top}</span> <small>${bestLabel}</small></h2>
          ${g.loss>0?`<p class="pr-chosen">你选了 <b>${choice}</b></p>`:''}
        </div>
        <div class="pr-loss">
          <span>${g.uncertain?'距当前最高 EV':'EV 损失'}</span>
          <div><b data-loss>${number(g.loss)}</b> 筹码</div>
          <span>底池的 <span data-ratio>${pct(g.ratio)}</span></span>
        </div>
      </div>
      ${policy.length?`<p class="pr-policy">${policy.join(' · ')}</p>`:''}
      ${g.flip?'<p class="pr-compare">后续打法会改变最优选择</p>':''}
      ${q.followUp?'<small>继续本手 · 不计入首答和错题</small>':''}
      ${repeatedInSet?'<small>本组首答 · 不重复计入个人首答记录</small>':''}
      ${retryComparison(q,g)}
      ${comparison}
    </div>
    <div class="pr-results">
      <div class="pr-ev-scale"></div>
      <div class="pr-result pr-head"><span>行动</span><span>策略频率</span><span>EV</span><span>${g.uncertain?'差值':'损失'}</span></div>
      ${rows}
    </div>
    <p class="pr-reason">${explanation(q,g)}</p>
    <div id="pr-finish" role="status">${packedEnd?'翻牌结束。EV 已计入后续行动。':''}</div>
    <div class="pr-controls"><button id="retry">重试</button><button id="study-spot">范围分析</button>
      ${proceed?`<button id="advance" class="primary">${isShowdown(n.actions[g.chosen])?'查看摊牌':flopLimited(q.origin)?'继续翻牌':'继续本手'}</button>`:''}
      <button id="next" class="${proceed?'':'primary'}">下一题</button></div>
    <small role="alert" id="pr-alert"></small>
    ${riverDetails(n,c,g)}
    ${sampleNote(q)}
    ${session}
    ${responseComparison(q)}
    ${conditionalRange(q)}
    <details class="pr-note pr-grading"><summary>判分规则</summary>
      ${uncommon?`<p class="pr-tolerance">${action(n.actions[g.chosen])}的策略频率低于 1%，但 EV 损失只占底池的 ${pct(g.ratio)}，在 0.5% 容差内。</p>`:''}
      <p>选择该行动后，双方沿用求解策略。起点 EV 包含求解开始后的投入。此刻 EV 只算当前决策起的新增收益。两种算法的损失相同，均为最高 EV 减去所选 EV。百分比以作答前的总底池为准。</p>
      ${q.openStudy||q.followUp?'':'<p>首答损失在当前底池的 0.5% 以内计为可接受。若任一策略频率至少 1% 的行动超出容差，某步频率低于百万分之一，或整体平均可利用度超过起始底池的 0.5%，本题所有答案都不计分。复练只更新错题队列。</p>'}
      <p>${result.iterations} 轮 · 平均可利用度为起始底池的 ${pct(.5*result.gap/request.pot)}，不能代表单手牌的误差上界。${result.lock_count||request.locks?.length?'解受锁定频率约束。':''}</p>
    </details>
    ${reviewedRanges(q)}`;
  }

  // Frequencies entered as hundredths of a percent. Validate with integers
  // so a real 33.33 + 33.33 + 33.34 is accepted without auto-normalization.
  const fullShare=10000;
  function mixPrompt(q){
    const {n,context}=q;
    const raised=n.actions.some(fold);
    const price=Math.max(context.bets.ip,context.bets.oop);
    const pot=n.pot+Math.abs(context.bets.ip-context.bets.oop);
    return `<div class="pr-summary"><span class="eyebrow">${n.actor==='oop'?'先手 OOP':'后手 IP'}</span>
      <h2>分配行动频率</h2><p>合计 100%，留空按 0% 计算。</p>
      ${q.quality.uncertain?'<span class="pr-compare">本题不计分</span>':''}</div>
      <form class="pr-mix-form" novalidate>
      ${n.actions.map((a,i)=>{
        const size=a.to&&!call(a)?fraction(a.to-price,pot)+(raised?' 跟注后底池':' 底池'):'';
        const title=action(a);
        return `<div class="pr-mix-field pr-mix-${tone(a)}">
          <label for="pr-share-${i}">${title}${size?`<small>${size}</small>`:''}</label>
          <input type="range" data-fraction="${i}" min="0" max="100" step="0.01" value="0" aria-label="${title} 频率滑杆">
          <div><input type="number" id="pr-share-${i}" data-frequency="${i}" inputmode="decimal" placeholder="0" min="0" max="100" step="0.01" autocomplete="off" aria-label="${title} 百分比">%</div>
          <button type="button" data-remaining="${i}" aria-label="${title} 补齐至总计 100%">补齐</button>
        </div>`;
      }).join('')}
      <div class="pr-mix-meter"><span role="status" id="mix-total"></span>
        <button type="button" id="mix-even">均分</button><button type="button" id="mix-clear">清零</button>
      </div><button type="submit" class="primary" id="mix-submit" disabled>提交分配</button>
      </form>${q.deck&&!q.origin?.pre?'':assumptions(q)}<div class="pr-decision-hint">${routeLink(q)}</div>${sampleNote(q)}${ranges(q,true)}`;
  }

  function bindDistribution(panel,onSubmit){
    const form=panel.querySelector('.pr-mix-form');
    const entries=[...form.querySelectorAll('[data-frequency]')];
    const sliders=form.querySelectorAll('[data-fraction]');
    const fill=form.querySelectorAll('[data-remaining]');
    const total=$('mix-total'),submit=$('mix-submit');
    function read(input){
      if(input.validity.badInput||!input.validity.valid)return null;
      if(input.value==='')return 0;
      const points=input.valueAsNumber*100;
      return Number.isFinite(points)&&Math.abs(points-Math.round(points))<1e-7?Math.round(points):null;
    }
    function update(){
      const shares=entries.map(read);
      const sum=shares.reduce((acc,v)=>acc+(v??0),0),valid=!shares.includes(null);
      entries.forEach((entry,i)=>{
        const value=shares[i];
        entry.setAttribute('aria-invalid',value===null);
        sliders[i].value=(value??0)/100;
        sliders[i].setAttribute('aria-valuetext',sliders[i].value+'%');
        fill[i].disabled=shares.some((v,k)=>k!==i&&v===null)||sum-(value??0)>fullShare;
      });
      submit.disabled=!valid||sum!==fullShare;
      total.classList.toggle('pr-warning',!valid||sum>fullShare);
      total.textContent=!valid?'请输入 0 到 100，最多两位小数':sum===fullShare?'已分配 100%':
        sum>fullShare?'超出 '+(sum-fullShare)/100+'%':'还差 '+(fullShare-sum)/100+'%';
      return submit.disabled?null:shares.map(v=>v/fullShare);
    }
    entries.forEach((entry,i)=>{
      entry.oninput=update;
      sliders[i].oninput=()=>{entry.value=sliders[i].value;update();};
      fill[i].onclick=()=>{
        const rest=entries.reduce((sum,input,k)=>k===i?sum:sum+read(input),0);
        entry.value=(fullShare-rest)/100;
        update();
      };
    });
    $('mix-even').onclick=()=>{
      const n=entries.length;
      entries.forEach((input,i)=>input.value=(Math.floor(fullShare/n)+Number(i<fullShare%n))/100);
      update();
    };
    $('mix-clear').onclick=()=>{entries.forEach(input=>input.value='');update();};
    form.onsubmit=e=>{
      e.preventDefault();
      const weights=update();
      if(weights)onSubmit(weights);
    };
    update();
  }
  function distribution(q,weights){
    const {n,c,quality}=q;
    const value=p=>p.reduce((sum,w,i)=>sum+w*c.action_ev[i],0);
    const mine=value(weights),solver=value(c.strategy);
    const loss=Math.max(0,quality.top-mine);
    const deltas=weights.map((w,i)=>w-c.strategy[i]);
    const deviation=deltas.reduce((sum,v)=>sum+Math.abs(v),0)/2;
    // A large frequency deviation can be EV-neutral. Queue only a reliably
    // costly distribution on a flop that can be reopened from the built-in pack.
    const packed=!!q.origin?.packRow&&n.board.length===3&&!q.followUp;
    const missed=packed&&!quality.uncertain&&loss/n.pot>tolerance;
    return {...quality,weights,mine,solver,loss,ratio:loss/n.pot,deltas,deviation,packed,missed};
  }
  const points=v=>number(100*v,2)+' 个百分点';
  function mixFeedback(q,g,first,repeatedInSet){
    const {n,c,doc}=q;
    const flopOnly=flopLimited(q.origin);
    const selected=n.actions.filter((a,i)=>g.weights[i]>0);
    const finished=flopOnly&&selected.every(a=>fold(a)||a.needs_card);
    const finish=finished?(selected.every(fold)?'弃牌，本手结束。':'翻牌结束。EV 已计入后续行动。'):'';
    const from=g.deltas.indexOf(Math.max(...g.deltas)),to=g.deltas.indexOf(Math.min(...g.deltas));
    const adjust=Math.min(g.deltas[from],-g.deltas[to]);
    let guidance=adjust>.00005?`要更接近求解策略，可从「${action(n.actions[from])}」挪 ${points(adjust)} 给「${action(n.actions[to])}」。`:'按当前输入精度，你的频率分配已接近求解策略。';
    if(g.uncertain){
      const caution=g.chop?'所有对手组合都会与你平分底池。':qualityReason(g)||
        (g.poor?'整体求解精度不足。':g.rare?'这条路径几乎不会出现。':'求解器常用的行动仍有明显 EV 差距。');
      guidance=caution+'只对照本次估值，不计分。';
    }else if(g.deviation>.05&&g.ratio<=tolerance)guidance+='虽然频率不同，但你的 EV 损失不超过底池的 0.5%。';
    return `<div class="pr-summary">
      <div class="pr-recap"><span>你的手牌 ${parts(c.combo).map(inlineCard).join(' ')}</span><span>${streets[n.board.length]} ${n.board.map(inlineCard).join(' ')}</span></div>
      <span class="${g.uncertain?'pr-warning':'eyebrow'}">${q.openStudy?'明牌复习 · 未计分':g.uncertain?'仅供比较 · 未计分':q.followUp?'继续本手 · 未计分':first?'频率首答':repeatedInSet?'本组首答 · 不重复计入个人首答记录':'重复练习 · 不重复计分'}</span>
      <h2>频率偏差 <span data-deviation>${points(g.deviation)}</span></h2>
      <p>${g.uncertain?'距当前最高 EV':'EV 损失'} <b data-loss>${number(g.loss)}</b> 筹码，占底池 <b data-ratio>${pct(g.ratio)}</b></p>
      ${retryComparison(q,g)}
    </div>
    <div class="pr-mix-values"><span>你的 EV<b data-mine-ev></b></span><span>求解策略 EV<b data-policy-ev></b></span><span>最高 EV<b data-top-ev></b></span></div>
    <div class="pr-results">
      <div class="pr-ev-scale"></div>
      <div class="pr-result pr-head"><span>行动</span><span>你</span><span>求解器</span><span>EV</span></div>
      ${n.actions.map((a,i)=>`<div class="pr-result pr-mix-result" data-mix-result="${i}">
        <span>${action(a)}${g.best.includes(i)?'<small>最高 EV</small>':''}</span>
        <span>${pct(g.weights[i])}<i style="--fill:${g.weights[i]*100}%"></i></span>
        <span>${pct(c.strategy[i])}<i style="--fill:${c.strategy[i]*100}%"></i></span>
        <b></b></div>`).join('')}
    </div>
    <p class="pr-reason">${guidance}</p>
    <div class="pr-controls"><button id="retry">重试</button><button id="study-spot">范围分析</button><button id="next" class="primary">下一题</button></div>
    ${finished?'':'<button id="advance">按你的比例抽取行动 →</button>'}
    <div id="pr-finish" role="status">${finish}</div><small role="alert" id="pr-alert"></small>
    ${riverDetails(n,c,g)}
    ${sampleNote(q)}
    <details class="pr-note"><summary>频率与 EV</summary>
      <p>频率偏差（总变差距离，TV）是各行动频率差的绝对值之和的一半，也就是匹配参考策略至少要重新分配的比例。不同的混合策略可能收益相近，频率差本身不记作错题。${g.packed?'翻牌专项中，可计分的分配损失超过决策前底池的 0.5% 时，加入频率复练。':''}</p>
      <p>两个策略的 EV 都按各自频率加权。损失是最高单项 EV 减去你的加权 EV。起点 EV 计入本题求解开始后的投入，此刻 EV 只算新增收益。后续默认双方沿用求解策略，抽取行动继续玩不会更改本题成绩。</p>
      <p>只计可评分局面的频率首答。${doc.result.iterations} 轮 · 平均可利用度为起始底池的 ${pct(.5*doc.result.gap/doc.request.pot)}，不能代表单手牌的误差上界。</p>
    </details>${responseComparison(q)}${conditionalRange(q)}${reviewedRanges(q)}`;
  }

  function createSession(frequency=false){
    const missed=new Map(),attempted=new Set(),references=new Map(),packRefs=new Map();
    // Only retain the latest graded loss as a fraction of that decision's pot.
    // Older records can still be reviewed without assigning them a made-up loss.
    const reviewLosses=new Map();
    // First answers belong to the decision. Remember the solve quality
    // separately so replacing a file cannot silently retire a mistake.
    const reference=q=>q.origin?.pre?.exact?
      q.doc.result.iterations+'@'+q.doc.result.gap.toPrecision(12):null;
    const changed=q=>references.has(key(q))&&(references.get(key(q))!==reference(q)||
      frequency&&packRefs.get(key(q))!==q.origin?.packRow?.entry);
    let scored=0,hits=0,total=0,ratios=0,deviation=0;
    // Only the preset trainer calls these methods. Lab documents, cards from
    // imported hands, job ids, credentials and answer keys never enter storage.
    function snapshot(){
      return {attempted:[...attempted],missed:[...missed.keys()],hits,total,ratios,...(frequency?{deviation}:{}),
        ...(reviewLosses.size?{reviewLosses:Object.fromEntries(reviewLosses)}:{}),
        ...(packRefs.size?{packRefs:Object.fromEntries(packRefs)}:{}),
        ...(references.size?{references:Object.fromEntries(references)}:{})};
    }
    function restore(data,carried=[]){
      const valid=id=>typeof id==='string'&&/^[345]\/(basic|deep|advanced)\/(?:[0-4]|g1[btw](?:[2-9TJQKA][shdc]){3,5}|b[12](?:-\d{1,10}){9}-(?:[2-9TJQKA][shdc]){3}-[A-Za-z0-9_-]{1,64}(?:~m1[0-9.,!]{7,330})?)\/(0|[1-9]\d{0,5})\/(?:[2-9TJQKA][shdc]){2}(?:\/(?:[2-9TJQKA][shdc]){1,2})?$/.test(id);
      if(data&&(!Array.isArray(data.attempted)||!Array.isArray(data.missed)||
        data.missed.length>data.attempted.length+carried.length||!data.attempted.every(valid)||
        !Number.isInteger(data.hits)||data.hits<0||data.hits>data.attempted.length||
        ![data.total,data.ratios].every(v=>Number.isFinite(v)&&v>=0)))throw Error('练习记录格式不符。');
      if(data&&frequency&&(!Number.isFinite(data.deviation)||data.deviation<0||
         data.deviation>data.attempted.length*(1+1e-7)))throw Error('频率记录格式不符。');
      const ids=new Set(data?.attempted);
      const legacy=new Set(carried);
      if(data&&(ids.size!==data.attempted.length||!data.missed.every(id=>ids.has(id)||legacy.has(id))))throw Error('错题记录格式不符。');
      attempted.clear();missed.clear();references.clear();packRefs.clear();reviewLosses.clear();
      for(const id of ids)attempted.add(id);
      for(const id of data?.missed||legacy)missed.set(id,null);
      let invalid=false;
      for(const id of missed.keys()){
        const fromPack=data?.packRefs?.[id];
        if(id.includes('/b2-')&&typeof fromPack==='string'&&/^[a-f0-9]{32}$/.test(fromPack))packRefs.set(id,fromPack);
        const value=data?.references?.[id];
        if(id.includes('/b2-')&&typeof value==='string'&&/^\d{1,5}@[.\de+-]{1,32}$/.test(value))references.set(id,value);
        // Never turn a damaged pack reference into a new solve. Keep valid
        // first-answer totals even if a local review record is incomplete.
        if(frequency&&(!id.startsWith('3/deep/b2-')||id.split('/').length!==5||
          !packRefs.has(id)||!references.has(id))){
          missed.delete(id);packRefs.delete(id);references.delete(id);invalid=true;
          continue;
        }
        const ratio=data?.reviewLosses?.[id];
        if(Number.isFinite(ratio)&&ratio>tolerance)reviewLosses.set(id,ratio);
      }
      scored=attempted.size;hits=data?.hits||0;total=data?.total||0;ratios=data?.ratios||0;
      deviation=frequency?data?.deviation||0:0;
      if(invalid)throw Error('频率复练记录不完整。');
    }
    function record(q,g){
      const id=key(q);
      // Only a reliable independent answer can retire a saved mistake.
      if(g.uncertain)return;
      if(!attempted.has(id)&&!q.review){
        attempted.add(id);
        scored++;total+=g.loss;ratios+=g.ratio;
        if(frequency)deviation+=g.deviation;
        else if(!g.missed)hits++;
      }
      if(frequency&&(!g.packed||!attempted.has(id)))return;
      if((frequency||!q.review)&&changed(q))return;
      if(g.missed&&q.origin?.packRow)packRefs.set(id,q.origin.packRow.entry);
      else packRefs.delete(id);
      if(g.missed&&reference(q))references.set(id,reference(q));
      else references.delete(id);
      // The generated board key fully describes a review. Do not retain
      // unbounded copies of large solution trees as the user plays new boards.
      if(g.missed){
        missed.set(id,q.deck?.match(/\/(?:g1|b[12]-)/)?null:q.deck?{...q,villain:undefined}:q);
        reviewLosses.set(id,g.ratio);
      }else{
        missed.delete(id);reviewLosses.delete(id);
      }
    }
    function report(){
      return `<div class="pr-stats">
        <span>${frequency?'频率首答':'首答题数'} <b>${scored}</b></span>
        ${frequency?'<span>平均偏差 <b>'+(scored?points(deviation/scored):'—')+'</b></span>':
          '<span>可接受 <b>'+(scored?pct(hits/scored):'—')+'</b></span>'}
        <span title="每题先用 EV 损失除以决策前底池，再对首答取平均">平均 EV 损失（占底池） <b data-average-loss>${scored?pct(ratios/scored):'—'}</b></span>
      </div>`;
    }
    return {record,report,missed,attempted,snapshot,restore,changed,packRefs,reviewLosses};
  }

  function retryComparison(q,g){
    const first=g.retryBaseline;
    if(!first)return '';
    const change=(value,places,unit)=>{
      const amount=number(Math.abs(value),places);
      return amount==='0'?'不变':(value>0?'+':'−')+amount+unit;
    };
    const ev=change(first.loss-g.loss,4,' 筹码');
    const context=g.weights?'较首次':first.chosen===g.chosen?'与首次选择相同':
      '与首次<b>'+action(q.n.actions[first.chosen])+'</b>相比';
    const mix=g.weights?'<span>频率偏差 <b data-retry-deviation>'+change((g.deviation-first.deviation)*100,2,' 个百分点')+'</b></span>':'';
    return '<p class="pr-retry-compare" data-retry-compare><span>'+context+'</span> <span>EV <b data-retry-ev>'+ev+'</b></span> '+mix+'</p>';
  }

  function present(q,session,options,retryBaseline=null){
    const immediateRetry=retryBaseline!==null;
    q.context=trace(q.doc,q.n,q.links);
    q.quality=assessment(q);
    const question=$('question'),panel=$('feedback');
    question.innerHTML=scene(q,options.title);
    const showDisclosure=()=>{
      if(q.openStudy&&!panel.querySelector('.pr-open-study'))panel.insertAdjacentHTML('afterbegin',
        '<div class="pr-open-study"><strong>明牌复习</strong>范围分析已展示这手牌的答案。本题不计入首答，也不增减错题。</div>');
    };
    const render=(html,answered)=>{
      panel.innerHTML=html;
      showDisclosure();
      if(answered&&q.deck){
        const notes=panel.querySelectorAll(':scope > details.pr-note');
        if(notes.length>1){
          const group=document.createElement('div');
          group.className='pr-insights';
          notes[0].before(group);
          for(const detail of notes){
            detail.name='practice-insight';
            group.append(detail);
          }
        }
      }
      const line=panel.querySelector('#pr-use-line');
      if(line)line.onclick=()=>options.useLine(q.n.board.slice(0,3));
      if(!options.switchMode)return;
      if(!answered&&!immediateRetry&&!q.review&&!q.pastSteps?.length&&!q.followUp){
        const skip=document.createElement('button');
        skip.id='pr-skip';
        skip.type='button';
        skip.className='plain';
        skip.textContent='换一手';
        skip.title='跳过本题，不计入成绩';
        skip.onclick=()=>options.next(q);
        panel.querySelector('.pr-decision-hint').append(skip);
      }
      panel.prepend($('practice-mode').content.cloneNode(true));
      for(const button of panel.querySelectorAll('[data-exercise]')){
        const mix=button.dataset.exercise==='frequency';
        button.setAttribute('aria-pressed',mix===options.frequency);
        button.onclick=()=>{if(mix!==options.frequency)options.switchMode(mix,answered);};
      }
    };
    render(options.frequency?mixPrompt(q):prompt(q),false);
    const choices=[...panel.querySelectorAll('[data-answer]')];
    choices.forEach((button,i)=>{
      button.onkeydown=e=>{
        if(e.altKey||e.metaKey||e.ctrlKey||e.shiftKey)return;
        const step={ArrowUp:-1,ArrowLeft:-1,ArrowDown:1,ArrowRight:1}[e.key];
        if(!step)return;
        e.preventDefault();
        choices[(i+step+choices.length)%choices.length].focus();
      };
    });
    const next=()=>options.next(q);
    let answered=false;
    // A comparison in another tab may reveal an already dealt hand. Keep
    // partially entered weights intact and recheck before recording either mode.
    options.watchViews?.(q,showDisclosure);
    function beginAnswer(){
      if(answered)return false;
      options.checkViews?.(q);
      answered=true;
      return true;
    }
    function controls(g){
      $('next').onclick=next;
      // Keep the first submission only for this chain of retries, separate
      // from the imported hand and the player's scored answer history.
      const baseline=retryBaseline??{chosen:g.chosen,loss:g.loss,deviation:g.deviation};
      $('retry').onclick=()=>present({...q,villain:undefined},session,{...options,title:'本题重试 · 不计分'},baseline);
      $('study-spot').onclick=()=>options.review(q);
      if(q.n.board.length>q.doc.request.board.length&&options.compareStreet){
        const more=document.createElement('button');
        more.id='compare-draw';
        more.className='plain';
        more.textContent='换张'+streets[q.n.board.length]+'还这样打吗？';
        more.onclick=()=>options.compareStreet(q);
        $('study-spot').parentElement.after(more);
      }
      options.changed?.();
      const recap=panel.querySelector('.pr-recap');
      const bounds=recap?.getBoundingClientRect();
      const end=panel.querySelector('.pr-results')?.getBoundingClientRect().bottom;
      if(panel.querySelector('#pr-hand-review'))return;
      if(bounds?.height&&(bounds.top<0||end>innerHeight)){
        // Long forms can leave the hand offscreen above the submit button.
        // Keep the cards next to the result even after the inputs disappear.
        const top=panel.getBoundingClientRect().top;
        const anchor=end-top<=innerHeight?panel:recap;
        anchor.scrollIntoView({block:'start',behavior:'instant'});
      }else if(panel.getBoundingClientRect().top>innerHeight*.45)panel.scrollIntoView({block:'start'});
    }
    // A distribution has no single committed action. Leave the original
    // state intact unless the player explicitly samples their submitted mix.
    panel.onclick=null;
    if(options.frequency)bindDistribution(panel,weights=>{
      if(!beginAnswer())return;
      const g=distribution(q,weights);
      if(!immediateRetry&&!q.replaying)options.answered?.(q,g);
      const first=!q.review&&!immediateRetry&&!session.attempted.has(key(q));
      const pending=session.missed.has(key(q));
      if(!immediateRetry&&!q.followUp){
        if(!q.openStudy)session.record(q,g);
        options.graded?.(q,g);
      }
      render(mixFeedback(q,{...g,retryBaseline},first,!immediateRetry&&options.graded&&!first),true);
      if(g.packed&&!q.openStudy){
        if(q.review)$('next').textContent='回专项训练';
        const queued=session.missed.has(key(q));
        const message=immediateRetry?'重试只供对照，首答和复练记录保持不变。':
          queued&&(g.uncertain||session.changed(q))?'原频率错题已保留。':
          queued?'损失超过底池的 0.5%，'+(pending?'保留在频率复练中。':'已加入频率复练。'):
          pending?'本次损失不超过底池的 0.5%，已移出频率复练。':'';
        if(message){
          const note=document.createElement('p');
          note.className='pr-caution';
          note.dataset.mixReview='';
          note.textContent=message;
          panel.querySelector('.pr-summary').append(note);
        }
      }
      bindEV(q,g,panel);
      let state;
      if($('advance'))$('advance').onclick=()=>{
        if(!state){
          const index=weighted(weights);
          state=commit(q,index,g);
          $('pr-finish').innerHTML='本次抽到 '+action(q.n.actions[index])+'。';
          if(state.end){
            $('pr-finish').append(state.end);
            handReview(state,options.replayStep);
            $('advance').remove();
            return;
          }
        }
        options.advance(q,state);
      };
      controls(g);
    });
    else panel.onclick=e=>{
      const btn=e.target.closest('[data-answer]');
      if(!btn||!beginAnswer())return;
      const g=grade(q,Number(btn.dataset.answer));
      if(!immediateRetry&&!q.replaying)options.answered?.(q,g);
      const repeatedInSet=!q.openStudy&&!immediateRetry&&options.graded&&!g.uncertain&&session.attempted.has(key(q));
      if(!immediateRetry&&!q.followUp){
        if(!q.openStudy)session.record(q,g);
        options.graded?.(q,g);
      }
      const state=commit(q,g.chosen,g);
      render(feedback(q,{...g,retryBaseline},options.embedStats?session.report():'',repeatedInSet),true);
      if(immediateRetry&&!q.followUp&&session.missed.has(key(q))){
        const note=document.createElement('p');
        note.className='pr-caution';
        note.dataset.retryNote='';
        note.textContent='重试只用于比较打法。原错题已保留，可通过「错题复练」再独立作答。';
        panel.querySelector('.pr-summary').append(note);
      }else if(g.uncertain&&q.review&&session.missed.has(key(q))){
        const note=document.createElement('p');
        note.className='pr-caution';
        note.textContent='这次结果不足以判分，原错题已保留。可重新计算后再练。';
        panel.querySelector('.pr-summary').append(note);
      }
      if($('advance'))$('advance').onclick=()=>options.advance(q,state);
      if(state.end){
        $('pr-finish').textContent=state.end;
        handReview(state,options.replayStep);
      }
      bindEV(q,g,panel);
      controls(g);
    };
    if($('drill')?.open)$('drill').scrollTop=0;
    else if(options.scroll){
      const top=question.getBoundingClientRect().top;
      const bottom=panel.querySelector('.pr-options,.pr-mix-form').getBoundingClientRect().bottom;
      if(!options.frequency&&matchMedia('(max-width:740px)').matches){
        // Keep both the cards and all choices in view even when a long
        // preflop route or a second row of sizes pushes the choices down.
        const hero=question.querySelector('.pr-hero').getBoundingClientRect().top;
        window.scrollBy(0,Math.min(hero-8,Math.max(Math.min(0,top-10),bottom-innerHeight+12)));
      }else if(top<0)question.scrollIntoView({block:'start'});
      else if(bottom>innerHeight)window.scrollBy(0,Math.max(0,Math.min(top-10,bottom-innerHeight+12)));
    }
  }

  function closeDrill(){
    for(const id of ['drill-import','drill-plan','drill-settings','question','feedback'])$(id).hidden=true;
    for(const id of ['drill-plan','drill-resume','drill-start','drill-suits','drill-crumbs','feedback'])$(id).onclick=null;
    $('drill-step').onchange=$('drill-hand').onchange=$('drill-entry').onchange=null;
    for(const id of ['drill-entry','drill-board','drill-suits','drill-hand','drill-pool','drill-crumbs','drill-step','drill-actor','question','feedback'])$(id).replaceChildren();
    $('drill-title').textContent='快照练习';
  }

  function inLab({doc,links,nodes,current,initial,review,refine,imported,classes,answered,compareStreet}){
    const session=createSession();
    const seen=(n,c)=>rangeView.wasRevealed(c,n,doc);
    const entry=$('drill-entry'),hand=$('drill-hand'),suits=$('drill-suits');
    const types=new Map(),groupOf=new Map();
    for(const [name,keys] of classes)for(const key of keys){
      types.set(key,key);
      types.set(key.slice(2)+key.slice(0,2),key);
      groupOf.set(key,name);
    }
    const currentOnly=current&&current!==doc.result.nodes[current.id];
    const origin=currentOnly?'当前筛选':imported?'起始决策 · 先手 OOP':'当前决策';
    const entries=[...(current?[['current',origin]]:[]),['all','任意决策'],['oop','先手 OOP'],['ip','后手 IP'],['facing','面对下注']];
    const all=doc.result.nodes;
    if(all.length>1)entries.push(['line','按行动路线']);
    let routeId=current?.id??0;
    const scope=mode=>mode==='current'?[current]:mode==='line'?[all[routeId]]:mode==='all'?nodes:
      nodes.filter(n=>mode==='facing'?n.actions.some(fold):n.actor===mode);
    let target={mode:current?'current':'all',group:initial?.group||'',exact:types.get(initial?.exact)||''};
    let pool=[],chosen='',available,blindHands,shown=false;
    const options=(select,items)=>select.replaceChildren(...items.map(([value,text])=>new Option(text,value)));
    const setUp=on=>{
      $('drill-settings').hidden=!on;
      $('question').hidden=$('feedback').hidden=$('drill-plan').hidden=on;
      $('drill-resume').hidden=!shown;
      $('drill-title').textContent=on?'选择练习目标':'决策训练';
      $('drill').scrollTop=0;
    };
    function choose(){
      setUp(true);
      entry.value=target.mode;
      chosen=target.exact;
      routeId=target.routeId??current?.id??0;
      update(target.group);
    }
    // Walk only the current branch. A full snapshot can contain many
    // thousands of nodes, while a given turn exposes at most 48 rivers.
    function displayRoute(n){
      const {route,bets}=trace(doc,n,links);
      const levels=[{id:0,label:'起点'}];
      for(const {p,index,child} of route){
        const draw=child.board.length===p.board.length?'':' · '+inlineCard(child.board.at(-1));
        levels.push({id:child.id,label:p.actor.toUpperCase()+' '+action(p.actions[index])+draw});
      }
      $('drill-crumbs').innerHTML=levels.map(({id,label})=>'<button data-branch="'+id+'" '+(id===n.id?'disabled':'')+'>'+label+'</button>').join('');
      const steps=[['','继续选择后续行动…']];
      for(const a of n.actions){
        const title=n.actor.toUpperCase()+' '+action(a);
        if(a.child!=null)steps.push([a.child,title]);
        for(const {card,child} of a.runouts)steps.push([child,title+' · '+card[0]+glyph[card[1]]]);
      }
      options($('drill-step'),steps);
      $('drill-step').hidden=steps.length<2;
      const cost=bets[other(n.actor)]-bets[n.actor];
      $('drill-actor').textContent='本题轮到 '+n.actor.toUpperCase()+(cost?'，跟注还需 '+cost:'，可以过牌');
    }
    function update(group){
      // Restrict to reachable, unlocked rows before offering a holding. The
      // selector shows availability only, never frequencies or an EV ranking.
      available=new Set();
      blindHands=new Set();
      const names=new Set();
      for(const n of scope(entry.value))for(const c of n.combos){
        const key=types.get(c.combo);
        if(!blindHands.has(key)&&eligible(c)){
          available.add(key);
          names.add(groupOf.get(key));
          if(!seen(n,c))blindHands.add(key);
        }
      }
      const rows=[['','全部起手牌']];
      for(const label of classes.keys())if(names.has(label)||label===group)rows.push([label,label+(names.has(label)?'':' · 不可用')]);
      options(hand,rows);
      hand.value=group;
      const exactNode=entry.value==='current'?current:entry.value==='line'?all[routeId]:null;
      $('drill-route').hidden=entry.value!=='line';
      if(entry.value==='line')displayRoute(exactNode);
      const board=exactNode?.board||doc.request.board;
      $('drill-board').innerHTML=`<span>${streets[board.length]} · ${exactNode?'底池 '+exactNode.pot:'起始牌面'}</span>
        <div>${board.map(card).join('')}</div>`;
      paint();
    }
    function paint(){
      const group=hand.value;
      suits.hidden=!group;
      const cards=classes.get(group)||[];
      suits.innerHTML=`<button data-pocket="" aria-pressed="${!chosen}">整组</button>`+
        cards.map(combo=>`<button data-pocket="${combo}" aria-pressed="${chosen===combo}" ${available.has(combo)?'':'disabled'}>
          ${parts(combo).map(inlineCard).join(' ')}</button>`).join('');
      const count=chosen?Number(available.has(chosen)):group?cards.filter(c=>available.has(c)).length:available.size;
      const openOnly=count&&!(chosen?blindHands.has(chosen):group?cards.some(c=>blindHands.has(c)):blindHands.size);
      $('drill-start').disabled=!count;
      $('drill-start').textContent=openOnly?'明牌复习 →':'开始练习 →';
      const info=$('drill-pool');
      info.classList.toggle('pr-unavailable',!count);
      info.textContent=openOnly?'所选手牌的答案已在分析中展示。明牌复习不计分。':
        count?count+' 种手牌可练。只抽取有完整行动 EV 的未锁定组合。':
        '所选决策没有匹配的可练手牌。请检查范围、公共牌阻断或策略锁定，或改选整组。';
      if(currentOnly&&entry.value!=='current')info.textContent+=' 其他位置使用未筛选的范围。';
    }
    function activate(){
      const {mode,group,exact}=target;
      // Keep references to the actual strategy rows. No range normalization
      // or factor from the selection is applied to either player's policy.
      pool=[];
      for(const n of scope(mode)){
        const rows=n.combos.filter(c=>(!group||(exact?types.get(c.combo)===exact:groupOf.get(types.get(c.combo))===group))&&eligible(c));
        if(rows.length)pool.push({n:doc.result.nodes[n.id],rows});
      }
      if(pool.length)next();
      else choose();
    }
    function show(q,title){
      setUp(false);
      shown=true;
      present(q,session,{title,next,review,compareStreet,embedStats:!q.openStudy,changed:()=>{
        if(answered&&q.original!=null&&q.n===current&&!q.openStudy){
          const notify=answered;
          answered=null;
          notify();
        }
        if(refine&&q.quality.refinable){
          const more=document.createElement('button');
          more.id='refine-spot';
          more.textContent='查看续算选项';
          more.onclick=()=>refine(q);
          $('feedback').querySelector('.pr-reason').after(more);
        }
        if(pool.length===1&&pool[0].rows.length===1){
          $('next').textContent='换手牌';
          $('next').onclick=choose;
        }
        if(q.openStudy)return;
        const mistakes=[...session.missed.values()].filter(m=>pool.some(item=>item.n===m.n&&item.rows.includes(m.c)));
        if(!mistakes.length)return;
        const button=document.createElement('button');
        button.className='plain';
        button.textContent='错题复练 · '+mistakes.length;
        button.onclick=()=>show(pick(mistakes),'错题复练');
        $('feedback').querySelector('.pr-stats').after(button);
      }});
    }
    function next(previous){
      const blind=pool.filter(item=>item.rows.some(row=>!seen(item.n,row)));
      const candidates=blind.length?blind:pool;
      const preferred=candidates.filter(item=>item.n!==previous?.n);
      const {n,rows}=pick(preferred.length?preferred:candidates);
      const choices=rows.filter(c=>c!==previous?.c);
      const closed=choices.filter(c=>!seen(n,c));
      const unseen=closed.filter(c=>!session.attempted.has(key({n,c})));
      const c=pick(unseen.length?unseen:closed.length?closed:choices.length?choices:rows);
      const title=target.exact?'指定手牌':target.group?target.group+' 练习':imported?'快照练习':currentOnly&&target.mode==='current'?'筛选范围':'决策练习';
      const record=initial?.record;
      const original=record&&record.node===n.id&&record.combo===c.combo?record.index:null;
      show({doc,links,n,c,table:initial?.table,original,originalNote:original==null?null:record.note,
        openStudy:seen(n,c)},original==null?title:'牌谱重练');
    }
    $('drill-import').hidden=true;
    $('drill-plan').onclick=choose;
    $('drill-resume').onclick=()=>setUp(false);
    options(entry,entries);
    entry.onchange=()=>update(hand.value);
    $('drill-step').onchange=e=>{
      if(!e.target.value)return;
      routeId=Number(e.target.value);
      update(hand.value);
    };
    $('drill-crumbs').onclick=e=>{
      const step=e.target.closest('[data-branch]');
      if(!step)return;
      routeId=Number(step.dataset.branch);
      update(hand.value);
    };
    hand.onchange=()=>{chosen='';paint();};
    suits.onclick=e=>{
      const b=e.target.closest('[data-pocket]');
      if(!b||b.disabled)return;
      chosen=b.dataset.pocket;
      paint();
      suits.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
    };
    $('drill-start').onclick=()=>{
      target={mode:entry.value,group:hand.value,exact:chosen,routeId};
      activate();
    };
    if(imported&&!initial?.exact)choose();
    else activate();
  }

  function inspect(q,compareDraw=false){
    // Transfer the selected projection and just a reference to its archive.
    // The hidden opponent cards, review history and checkpoint stay put.
    const row=q.origin?.packRow||q.origin?.entry;
    const ref=row?{practiceEntry:{entry:row.entry,line:row.line,...(row.source==='pack'?{source:'pack'}:{})}}:{checkpoint:q.origin?.checkpoint};
    const pre=q.origin?.pre;
    const doc=pre?.reduced?{...q.doc,sample:{oop:pre.full.oop.length,ip:pre.full.ip.length}}:q.doc;
    return sendStudy({doc,id:q.n.id,combo:q.c.combo,rootEV:!!q.rootEV,compareDraw,
      studyDeck:q.deck,studyUser:window.riverAccount.username,...ref},$('pr-alert'));
  }
  function sendStudy(payload,alert){
    if(!window.BroadcastChannel)return alert.textContent='请使用支持跨标签页通信的浏览器。';
    const key=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
    const channel=new BroadcastChannel('pokerlab-practice-'+key);
    const timer=setTimeout(()=>{channel.close();alert.textContent='未连接分析页。请允许打开新标签页后重试。';},15000);
    channel.onmessage=event=>{
      if(event.data!=='ready')return;
      clearTimeout(timer);
      channel.postMessage(payload);
      channel.close();
    };
    if(!window.riverAccount.openLab('practice-'+key)){
      clearTimeout(timer);channel.close();
      alert.textContent=window.riverAccount.canStudy?'浏览器阻止了新标签页，请允许后重试。':'当前账号没有研究权限。';
    }
  }
  function receive(key,apply,fail){
    const channel=new BroadcastChannel('pokerlab-practice-'+key);
    const done=()=>{channel.close();$('builder').inert=false;};
    $('builder').inert=true;
    history.replaceState(null,'','/lab');
    const timer=setTimeout(()=>{done();fail(Error('未收到练习局面，请回到练习页重试。'));},15000);
    channel.onmessage=async({data})=>{
      clearTimeout(timer);channel.close();
      try{
        if(data?.flopReport===true){
          // A report sends only the catalog reference. Do not accept a
          // strategy supplied by the sender or open a full checkpoint.
          const {id,practiceEntry,combo}=data;
          const account=window.riverAccount;
          const fromPack=practiceEntry?.source==='pack';
          if(!await account.ready||(!fromPack&&account.username!==null)||!account.canStudy||
             !Number.isSafeInteger(id)||id<0||!practiceEntry)throw Error('无法打开本机翻牌报告。');
          const shelf=fromPack?await bundled():await library();
          const row=shelf.enabled&&shelf.entries.find(r=>r.entry===practiceEntry.entry&&r.line===practiceEntry.line&&
            (r.source==='pack')===fromPack);
          if(!row)throw Error('所选翻牌已不在本机题库中。');
          entryDetails(row);
          const doc=await readFlop(row);
          const nodes=doc.result.nodes,node=nodes[id];
          const path=new Map([[0,{actor:'oop',labels:[]}]]);
          for(const [index,parent] of nodes.entries()){
            const step=path.get(index);
            if(parent.id!==index||parent.actor!==step?.actor)throw Error('翻牌决策顺序无效。');
            for(const a of parent.actions){
              if(a.child==null)continue;
              if(!Number.isSafeInteger(a.child)||a.child<=index||!nodes[a.child]||path.has(a.child))
                throw Error('翻牌行动路线无效。');
              path.set(a.child,{actor:step.actor==='oop'?'ip':'oop',labels:[...step.labels,a.label]});
            }
          }
          if(!node||node.id!==id||node.board.join('')!==row.board.join('')||
            fromPack&&!row.spots.some(s=>s.id===id&&s.actor===node.actor&&
              JSON.stringify(s.path)===JSON.stringify(path.get(id).labels)))
            throw Error('翻牌行动位置不匹配，请从题库重新打开。');
          if(combo!=null&&(typeof combo!=='string'||!node.combos.some(c=>c.combo===combo&&eligible(c))))
            throw Error('翻牌报告中的手牌在此决策不可用。');
          await apply({doc,id,combo,practiceEntry,flopReport:true});
        }else await apply(data);
      }catch(err){fail(err);}
      finally{$('builder').inert=false;}
    };
    channel.postMessage('ready');
  }

  // Presets describe only public assumptions and candidate hands. No saved
  // frequencies, decisions, EVs or opponent cards are part of the question bank.
  const boards=[
    ['2c 5d 8s Jh Kc','AsAd KdQd 8h8d 7h6h AhTs KsJs QcQd AdJs Ac8c Th9h AsTc Ah5h','JsTs AcAd QsQd AsKs KdJd Ac5c 6s4s 8c8h 9d9h Kh8h AdQc ThTs'],
    ['Qs 9s 4h 2s Td','AsKh QcJh 9h9d JsTs 5h5d Qd9d KsJs AcQh KcTc Ah8h 8h7h QhTh','AhQh KdJd 4c4s Js9h AcAd KdQc AsJs 9c9d TsTh AsQd 7d6d 6s5s'],
    ['Kh 7c 2d 2h 6s','KcTc 7h7d QsJs Ac2c Th9h 9c9s Kd7d 4d5d AsKd JcJh Ah7s Qh5h','7s6h AhAd AsKs QcQh 9d8d 2s3s AdTd 8h8c 7d7h TcTs KsQs AhQh'],
    ['As Td 6s Qc 3h','KhJh Ac8c TsTh Js9s KdQd AdQs 7s5s 6d6h QsTs 5d5c JhTh AhKc','AdKs QdQh 9h8h KsJs 6h6c Tc8c Jc9c 7d7s AhQd 5s4s AcTs KdKh'],
    ['Jd 8d 5s 9c 4d','AdKd JcTc 5h5c 7s6s QsKh 8s8c Jc9s QdTd Ts7s 6h6c AcJs JhJc','KdTd JcQh AhAs Tc7c 8h8c Ad2d AcJc 6s6d 9d9h TsQs 7c6c Jc8c']
  ];
  // g1 is part of the persisted spot id. Keep this generator frozen if a
  // later range family is added so an old review always solves the same game.
  // H = TT+, P = 22–99, B = two distinct broadways, S = suited A/K,
  // C = suited one- or two-rank gaps below K. Each six slots is one block.
  const profiles={
    b:{title:'均衡搭配',oop:'HPBSCCPBBSCC',ip:'HHBBSCHPBBSC',note:'先手多留中小对子和同花连张，后手增加大对子和两张高牌。'},
    t:{title:'高牌与对子',oop:'HHPBBSHHPBBS',ip:'HHBBBSHHBBBS',note:'双方以大对子和两张高牌为主，先手保留部分中小对子。'},
    w:{title:'同花与连张',oop:'PSSCCCPSSCCC',ip:'HBSSCCPBSSCC',note:'先手以同花连张和同花 A、K 为主，后手还保留部分对子和高牌。'}
  };
  function randomBoard(length,known=[]){
    const result=known.slice();
    while(result.length<length)result.push(pick(pack.filter(c=>!result.includes(c))));
    return result;
  }
  function generatedRanges(board,profile,count){
    const live=pack.filter(c=>!board.includes(c)),groups={H:[],P:[],B:[],S:[],C:[]};
    for(let i=0;i<live.length;i++)for(let j=0;j<i;j++){
      const a=live[i],b=live[j],high=ranks.indexOf(a[0]),low=ranks.indexOf(b[0]);
      const combo=a+b;
      if(high===low)groups[high>=8?'H':'P'].push(combo);
      else{
        if(low>=8)groups.B.push(combo);
        if(a[1]===b[1]){
          if(high>=11)groups.S.push(combo);
          else if(high-low<=2)groups.C.push(combo);
        }
      }
    }
    function select(side){
      const range=[],used=new Map();
      const load=c=>used.get(c)||0;
      // Two opposing blockers can remove at most count - 2 holdings, even
      // on paired or monotone boards. Prefer fresh cards and rank pairs.
      const limit=count/2-1;
      let seed=2166136261;
      for(const c of board.join('')+profile+side)seed=Math.imul(seed^c.charCodeAt(0),16777619);
      for(const slot of profiles[profile][side].slice(0,count)){
        let cost=Infinity;
        const options=[];
        for(const hand of groups[slot]){
          const [a,b]=parts(hand);
          if(range.includes(hand)||Math.max(load(a),load(b))>=limit)continue;
          const score=load(a)+load(b)+3*Number(range.some(r=>r[0]===a[0]&&r[2]===b[0]));
          if(score<cost){options.length=0;cost=score;}
          if(score===cost)options.push(hand);
        }
        if(!options.length)throw Error('这个牌面暂时无法构造所选范围。');
        seed=(Math.imul(seed,1664525)+1013904223)>>>0;
        const hand=options[seed%options.length];
        for(const c of parts(hand))used.set(c,load(c)+1);
        range.push(hand);
      }
      return range;
    }
    return {oop:select('oop'),ip:select('ip')};
  }
  function request(street,advanced,index){
    const flop=street===3,turn=street===4,count=flop?6:12;
    const generated=index.startsWith('g1');
    const preset=generated?0:Number(index);
    const board=generated?index.slice(3).match(/../g):boards[preset][0].split(' ').slice(0,street);
    if(board.length!==street||new Set(board).size!==street||!board.every(c=>pack.includes(c)))
      throw Error('公共牌格式错误或存在重复牌。');
    const hands=generated?generatedRanges(board,index[2],count):{
      oop:boards[preset][1].split(' ').slice(0,count),ip:boards[preset][2].split(' ').slice(0,count)
    };
    const size=flop?70:[50,75,66,100,50][preset];
    const stack=flop?(advanced?110:140):[160,180,135,200,125][preset];
    return {
      board,...hands,
      pot:100,stack,algorithm:'dcfr',backend:'cpu',threads:flop?4:1,
      bets:advanced?(flop?[50,110]:turn?[50,100]:[33,75,125]):[size],
      raises:advanced&&!flop?[100]:[],max_raises:advanced&&!flop?1:0,
      ...(street<5?{export_runout:[]}:{}),iterations:flop?(advanced?130:220):turn?700:3000,collect_curve:true
    };
  }
  // Numbered seats follow preflop action order (HU begins with BTN/SB).
  function seats(players){
    if(players===2)return ['BTN/SB','BB'];
    const late=['LJ','HJ','CO','BTN','SB','BB'];
    return players>6?['UTG','UTG+1'].slice(0,players-6).concat(players===9?['UTG+2']:[],late):
      players===6?['UTG',...late.slice(1)]:late.slice(-players);
  }
  const lineFields=['players','opener','defender','sb','bb','stack','ante','open','three'];
  function preflop(values){
    const [players,opener,defender,sb,bb,buy_in,ante,open,three]=values;
    if(values.length!==9||!values.every(x=>Number.isSafeInteger(x)&&x>=0&&x<=1e9))throw Error('请使用 0 到 10 亿之间的整数筹码。');
    if(players<2||players>9||opener>=defender||defender>=players)throw Error('请选择首加注后仍能行动的对手。');
    if(!sb||sb>bb)throw Error('小盲至少 1，且不能高于大盲。');
    if(open<bb*2)throw Error('首加注至少要加到 '+bb*2+'。');
    if(three&&three<2*open-bb)throw Error('再加注至少要加到 '+(2*open-bb)+'。');
    if((three||open)+ante>=buy_in)throw Error('翻牌后还需有筹码，请提高买入或降低加注金额。');
    if(2*(three||open)+players*ante>1e9)throw Error('底池过大，请缩小筹码单位。');
    const names=seats(players),a=names[opener],b=names[defender];
    const title=a+' 加到 '+open+' → '+b+(three?' 再加到 '+three+' → '+a+' 跟注':' 跟注');
    const stakes=players+' 人桌 · '+sb+' / '+bb+(ante?' / '+ante:'')+' · '+number(buy_in/bb,2)+' BB';
    const history=names.map((_,i)=>i===opener?{action:'raise_to',to:open}:
      i===defender?(three?{action:'raise_to',to:three}:{action:'call'}):{action:'fold'});
    if(three)history.push({action:'call'});
    const paid=three||open;
    const dead=seat=>seat!==opener&&seat!==defender;
    const pot=2*paid+players*ante+(dead(players-2)?sb:0)+(dead(players-1)?bb:0);
    const estimate={pot,stack:buy_in-ante-paid,min_bet:bb};
    return {title,stakes,names,values,estimate,target:{players,sb,bb,buy_in,ante,history}};
  }
  const postflop=['flop','turn','river'];
  const streetName=s=>streets[postflop.indexOf(s)+3];
  const half={bets:[50],raises:[],max_raises:0,allow_all_in:false};
  const dual=[{street:'flop',bets:[33,75],raises:[70],max_raises:1,allow_all_in:false}];
  function menuAt(menus,street){
    return menus.find(m=>m.street===street)||half;
  }
  function readMenu(street,bets,raises,max_raises,allow_all_in){
    const label=streetName(street);
    const parse=value=>{
      const terms=value.trim()?value.trim().split(/[\s,，]+/):[];
      if(terms.length>8||terms.some(t=>!/^\d+$/.test(t)||+t<1||+t>10000))
        throw Error(label+'下注和加注各限 8 个整数百分比，范围 1–10000。');
      const sizes=terms.map(Number);
      if(sizes.length!==new Set(sizes).size)throw Error(label+'的比例不能重复。');
      return sizes.sort((a,b)=>a-b);
    };
    bets=parse(bets);raises=parse(raises);
    if(!Number.isInteger(max_raises)||max_raises<0||max_raises>8)
      throw Error(label+'加注次数为 0–8 的整数。');
    if(!bets.length&&!allow_all_in)throw Error(label+'至少要有一种下注尺度或勾选全压。');
    if(raises.length&&!max_raises)throw Error(label+'已填加注比例，请将次数设为 1 或更高。');
    if(!raises.length&&max_raises&&!allow_all_in)throw Error(label+'请填写加注比例，或把次数设为 0。');
    return {street,bets,raises,max_raises,allow_all_in};
  }
  // An absent suffix means the original three half-pot streets. Preserve its
  // persistent keys and sampling seed. A different tree gets its own node ids.
  function menuKey(menus){
    if(!menus.length)return '';
    return '~m1'+menus.map(m=>[postflop.indexOf(m.street)+3,m.bets.join(','),m.raises.join(','),
      m.max_raises,Number(m.allow_all_in)].join('.')).join('!');
  }
  function storedMenus(token){
    if(!token)return [];
    const rows=token.slice(3).split('!').map(row=>{
      const [i,bets,raises,limit,jam]=row.split('.');
      if(!/^[345]$/.test(i)||!/^[01]$/.test(jam))throw Error('原题分街设置损坏。');
      return readMenu(postflop[i-3],bets,raises,+limit,jam==='1');
    });
    if(menuKey(rows)!==token||rows.some((m,i)=>i>0&&postflop.indexOf(m.street)<=postflop.indexOf(rows[i-1].street)))
      throw Error('原题分街设置损坏。');
    return rows;
  }
  function menuSummary(menus,compact=false){
    if(!menus.length)return compact?'三街半池 · 不可加注':'三街按半池设置，筹码不足则全压，不可再加注。';
    return postflop.map(street=>{
      const m=menuAt(menus,street);
      const sizes=arr=>arr.map(n=>n+'%').join(' / ');
      return streetName(street)+' '+(sizes(m.bets)||'只可全压')+(m.allow_all_in&&m.bets.length?' 或全压':'')+
        (m.max_raises?'，可加注 '+(sizes(m.raises)||(m.allow_all_in?'全压':''))+' × '+m.max_raises:'');
    }).join(' · ')+(compact?'':'。未列加注的街不能再加注。');
  }
  // Count distinct betting sequences just once. Every legal turn/river has
  // identical pot geometry. 49 and 48 are upper bounds with dead cards.
  function treeBudget({pot,stack,min_bet},menus,large){
    const limit=large?300000:110000;
    const cells=[0,0],scale=[1,49,49*48];
    let nodes=0,show=0;
    function visit(i,base,actor=0,price=0,last=min_bet,raises=0){
      if(nodes>limit)return;
      const step=scale[i];
      nodes+=step;
      const menu=menuAt(menus,postflop[i]),cap=stack-base;
      const targets=new Set();
      if(!price||raises<menu.max_raises){
        const potAfterCall=pot+2*(base+price);
        for(const pct of price?menu.raises:menu.bets){
          const total=price+Math.max(last,Math.round(potAfterCall*pct/100));
          if(price<cap)targets.add(Math.min(cap,total));
        }
        if(menu.allow_all_in&&price<cap)targets.add(cap);
      }
      cells[actor]+=step*(targets.size+(price?2:1));
      if(!price&&!actor)visit(i,base,1);
      else if(i===2||price===cap)show+=step*[1+49+49*48,1+48,1][i];
      else visit(i+1,base+price);
      for(const to of targets)visit(i,base,1-actor,to,to-price,raises+Number(price>0));
    }
    visit(0,0);
    return {nodes,limit,cells,show};
  }
  function trainingBudget(full,menus,large){
    const {nodes,limit,cells,show}=treeBudget(full,menus,large);
    const area=cells[0]+cells[1],fixed=256*nodes+144*area;
    const widthLimit=Math.max(full.oop.length,full.ip.length);
    if(large){
      // Exact mode does not sample. The authoritative sizing check uses
      // the full ranges on the server, including all blocker effects.
      return {width:widthLimit,iterations:widthLimit>400?100:200,nodes};
    }
    const advice='请减少下注尺度或加注次数，也可以在本机用 --workstation 选择完整范围。';
    if(nodes>limit)throw Error('按全部转河牌估算，决策节点超过普通练习的 '+limit/10000+' 万上限。'+advice);
    const cost=2*(area+show);
    const width=Math.min(widthLimit,Math.floor((96000000-fixed)/area/16),Math.floor(500000000/cost/87));
    if(width<1)throw Error('当前行动树预计超过普通练习的内存或计算量上限。'+advice);
    const iterations=Math.min(160,Math.floor(500000000/cost/width)-2);
    return {width,iterations,nodes};
  }
  // Systematic probability-proportional-to-size sampling without replacement.
  // A heavy hand has inclusion probability 1. Each remaining hand has w/step,
  // so the inverse-inclusion weight of every selected light hand is step.
  function sampleRange(rows,limit,salt){
    if(rows.length<=limit)return rows;
    const certain=[],remaining=rows.slice().sort((a,b)=>a.weight-b.weight);
    let total=remaining.reduce((m,r)=>m+r.weight,0);
    while(remaining.at(-1).weight>=total/(limit-certain.length)){
      const hand=remaining.pop();
      certain.push(hand);total-=hand.weight;
    }
    const n=limit-certain.length,step=total/n;
    let seed=2166136261;
    for(const char of salt)seed=Math.imul(seed^char.charCodeAt(0),16777619);
    // Lay out suit variants together and sort ranks independently of API order.
    const order=c=>ranks.indexOf(c[0])*13+ranks.indexOf(c[2]);
    remaining.sort((a,b)=>order(a.combo)-order(b.combo)||(a.combo<b.combo?-1:1));
    const offset=step*((seed>>>0)+.5)/4294967296;
    let i=0,acc=remaining[0].weight;
    for(let k=0;k<n;k++){
      while(acc<=offset+step*k)acc+=remaining[++i].weight;
      certain.push({combo:remaining[i].combo,weight:step});
    }
    if(new Set(certain.map(h=>h.combo)).size!==limit)throw Error('无法生成无重复的翻前样本。');
    return certain;
  }
  function lineSource(pre,request){
    const {full}=pre;
    const counts=p=>pre.positions[p]+' '+full[p].length+(request[p].length<full[p].length?' → '+request[p].length:'');
    return `<div class="pr-line-source"><div>
      <b>${pre.reduced?'翻前组合 → 练习样本':'全部翻前组合'}　${counts('oop')}　${counts('ip')}</b>
      <small>${pre.note||(pre.target.players===2?'已移除公共牌阻断。':'已移除公共牌阻断，其他位置均弃牌。')}</small></div>
      ${fullLink()}</div>`;
  }
  function fullLink(){
    return '<button id="study-full">完整范围配置 ↗</button><small role="alert" id="full-alert"></small>';
  }
  function sampleSummary({sample,request}){
    return '翻前范围加权抽样 · 先手 '+sample.oop+' → '+request.oop.length+' 组合 · 后手 '+sample.ip+' → '+request.ip.length+' 组合。完整范围可能改变答案。';
  }
  function sampleNote(q){
    const pre=q.origin?.pre;
    if(q.doc.sample)return `<p class="pr-sample">${esc(sampleSummary(q.doc))}</p>`;
    if(!pre||!pre.reduced)return '';
    return `<p class="pr-sample">仅按本题加权抽样范围评估，换成完整范围可能改变答案。${menuSummary(pre.menus)}</p>`;
  }
  async function deriveLine(index){
    const [base,token,...extra]=index.split('~');
    if(extra.length)throw Error('原题分街设置损坏。');
    const menus=storedMenus(token===undefined?'':'~'+token);
    const [, ...fields]=base.split('-');
    const pre=preflop(fields.slice(0,9).map(Number));
    const board=fields[9]?.match(/../g),version=fields.slice(10).join('-');
    if(board?.length!==3||new Set(board).size!==3||!board.every(c=>pack.includes(c)))throw Error('请选择三张不同的翻牌。');
    const response=await fetch('/api/study/book_ranges',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...pre.target,board}),cache:'no-store'});
    const full=await response.json();
    if(!response.ok)throw Error('翻前路线不可用，请调整位置或加注额。'+(full.error||''));
    if(version&&version!==full.version)throw Error('原题的翻前策略库版本已变更，无法重放。');
    if(!/^[\w-]{1,64}$/.test(full.version)||full.board?.join('')!==board.join('')||
       !['oop','ip'].every(side=>Array.isArray(full[side])&&full[side].length&&pre.names[full[side+'_seat']]))
      throw Error('翻前范围不完整，已停止本题。');
    pre.full=full;
    pre.exact=index.startsWith('b2-');
    pre.menus=menus;
    pre.sampleKey=(pre.exact?'b2-':'b1-')+pre.values.join('-')+'-'+board.join('')+'-'+full.version;
    pre.index=pre.sampleKey+menuKey(menus);
    pre.positions={oop:pre.names[full.oop_seat],ip:pre.names[full.ip_seat]};
    pre.weights={};
    const notes=full.projections.map(p=>pre.names[p.seat]+' '+p.to+' 按库内 '+p.projected_to+' 估计范围');
    if(full.projection?.exact===false)notes.push('翻前参数按库内相近档位估计');
    pre.note=notes.length?esc(notes.join('。')+'。底池按实际金额计算。'):'';
    const {pot,stack,min_bet,oop,ip}=full;
    pre.request={board,pot,stack,min_bet,oop,ip,...half,...(menus.length?{street_menus:menus}:{}),
      allow_all_in:false,threads:4,iterations:20,algorithm:'dcfr',backend:'auto',export_runout:[],save_checkpoint:false};
    return pre;
  }
  function trainingRequest(pre){
    const {full}=pre;
    const {width,iterations,nodes}=trainingBudget(full,pre.menus,pre.exact);
    const config={...pre.request,iterations,collect_curve:true,backend:'cpu',save_checkpoint:true,
      ...(pre.exact?{large_tree:true,threads:8,backend:width>400||nodes>110000?'auto':'cpu',target_gap:full.pot*.002}:{})};
    pre.reduced=false;
    for(const side of ['oop','ip']){
      const list=full[side];
      pre.weights[side]=new Map(list.map(h=>[h.combo,h.weight]));
      config[side]=sampleRange(list,width,side+pre.sampleKey);
      if(config[side].length<list.length)pre.reduced=true;
    }
    return config;
  }
  async function job(path,body){
    const settings=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
    const response=await fetch('/api/jobs'+path,{cache:'no-store',...settings});
    const data=await response.json();
    if(!response.ok)throw Object.assign(Error(data?.error||'求解任务请求失败。'),{status:response.status});
    return data;
  }
  async function library(path='',body,method=body?'POST':'GET',signal){
    const settings=body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
    const response=await fetch('/api/study/practice-library'+path,{cache:'no-store',method,signal,...settings});
    const data=await response.json().catch(()=>null);
    if(!response.ok||!data){
      const why=['/open','/flop','/view'].includes(path)&&response.status===409?'题库记录和当前求解设置不一致。':
        response.status===422&&(path==='/view'||path==='/flop')?'无法核验这个牌面的策略。请检查存档是否完整，或换一张牌重试。':
        response.status===404?'未找到这条题库记录。':data?.error||'暂时无法读取完整范围题库。';
      throw Object.assign(Error(why),{status:response.status});
    }
    return data;
  }
  async function bundled(path='',body,signal){
    const params=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
    const response=await fetch('/api/study/practice-pack'+path,{...params,cache:'no-store',signal});
    if(!response.ok){
      const reason={401:'请先登录。',403:'当前账号没有研究权限。',404:'内置局面已失效。',409:'题目和原行动路线不匹配。',429:'服务繁忙，请稍后再试。'};
      throw Object.assign(Error(reason[response.status]||'读取内置翻牌策略失败。'),{status:response.status});
    }
    return response.json();
  }
  // Do not infer weights from a newer preflop library. The pack carries the
  // actual inputs of its original solve and the seat map used to prepare it.
  function packLine(row,request){
    const pre=entryDetails(row);
    const v=row.line.split('~')[0].split('-').slice(11).join('-');
    const path=pre.values.join('-')+'-'+v;
    const spec=window.riverFlopOrigins?.[path];
    if(!spec||!pre.names[spec.oop]||!pre.names[spec.ip]||spec.oop===spec.ip||
      !['pot','stack','min_bet'].every(k=>request[k]===pre.estimate[k])||
      menuKey(request.street_menus||[])!==menuKey(pre.menus))
      throw Error('未能核对原始路线和下注树。');
    const notes=spec.adjustments.map(p=>pre.names[p.seat]+' '+p.to+' 按库内 '+p.projected_to+' 估计范围');
    if(!spec.exact)notes.push('翻前参数按库内相近档位估计');
    const weights={};
    for(const side of ['oop','ip']){
      if(!request[side].every(r=>Number.isFinite(r.weight)&&r.weight>0&&r.weight<=1))
        throw Error('手牌范围权重无效。');
      weights[side]=new Map(request[side].map(r=>[r.combo,r.weight]));
    }
    return {...pre,index:row.line,full:request,exact:true,request,weights,reduced:false,
      positions:{oop:pre.names[spec.oop],ip:pre.names[spec.ip]},
      note:notes.length?esc(notes.join('。')+'。底池按实际金额计算。'):''};
  }
  async function packedRecord(entry,line){
    const catalog=await bundled();
    const row=catalog.entries?.find(r=>r.entry===entry&&r.line===line&&r.source==='pack');
    if(!row)throw Error('题库版本已变更，无法恢复原题。');
    entryDetails(row);
    return row;
  }
  async function readFlop(row,signal){
    const payload={entry:row.entry,line:row.line,runout:[]};
    const fromPack=row.source==='pack';
    const doc=fromPack?await bundled('/flop',payload,signal):await library('/flop',payload,'POST',signal);
    validateResult(doc.result,row);
    const q=doc.request,r=doc.result;
    if(!q?.large_tree||q.save_checkpoint!==!fromPack||q.board?.join('')!==row.board.join('')||
      q.pot!==row.pot||q.stack!==row.stack||q.oop?.length!==row.oop||q.ip?.length!==row.ip||
      q.export_runout?.length!==0||r.export_runout?.length!==0||r.nodes.some(n=>n.board.join('')!==row.board.join('')))
      throw Error('翻牌策略与题库记录不一致。');
    return {request:q,result:r};
  }
  function entryDetails(row){
    if(!/^[a-f0-9]{32}$/.test(row?.entry)||typeof row.line!=='string'||row.line.length>550||
       !/^b2-(?:\d{1,10}-){9}(?:[2-9TJQKA][cdhs]){3}-[\w-]{1,64}(?:~m1[0-9.,!]{7,330})?$/.test(row.line)||
       !Array.isArray(row.board)||row.board.length!==3||row.board.some(c=>!pack.includes(c))||
       ![row.oop,row.ip,row.pot,row.stack,row.iterations,row.bytes].every(n=>Number.isSafeInteger(n)&&n>0))
      throw Error('未能验证题库条目，请检查本机存档。');
    const [base,token]=row.line.split('~'),fields=base.split('-');
    const pre=preflop(fields.slice(1,10).map(Number));
    if(fields[10]!==row.board.join(''))throw Error('题库牌面与路线不一致。');
    return {...pre,menus:storedMenus(token?'~'+token:'')};
  }
  async function checkPlan(config,highMemory){
    const plan=await job('/estimate',config);
    if(plan.complete&&plan.fits)return plan;
    const limits=plan.limits,mb=n=>number(n/1e6,1)+' MB';
    const lower=plan.complete?'':'至少 ';
    const reasons={
      node_count:'决策节点'+lower+plan.node_count.toLocaleString('en-US')+' 个，上限 '+limits.node_count/10000+' 万',
      tree_bytes:'策略树'+lower+mb(plan.tree_bytes)+'，上限 '+mb(limits.tree_bytes),
      export_bytes:'分街导出'+lower+mb(plan.export_bytes)+'，上限 '+mb(limits.export_bytes),
      workstation:'请用本机 --workstation 模式打开完整范围',
      work:plan.complete?'当前预算最多可算 '+plan.max_iterations+' 轮':'计算量已超出预算'
    };
    const upgrade=config.large_tree&&!highMemory&&plan.reasons.includes('tree_bytes')&&plan.reasons.every(k=>k==='tree_bytes'||k==='work')?
      '若有 48 GiB 可用内存，可用 --high-memory 启动本机服务后再检查。':'';
    throw Error('当前设置无法求解。'+plan.reasons.map(k=>reasons[k]||k).join('。')+'。请减少尺度或加注次数。'+upgrade);
  }
  // An SDK-saved solution may use a different iteration target, algorithm
  // or backend. Keep its exact request and compare only the public geometry.
  function validateSavedRequest(actual,expected,entry,readOnly=false){
    if(actual?.save_checkpoint!==!readOnly||actual.board?.join('')!==entry.board.join('')||
       actual.export_runout?.join('')!==expected.export_runout.join('')||
       ['pot','stack','min_bet'].some(k=>actual[k]!==expected[k])||
       ['oop','ip'].some(k=>actual[k]?.length!==expected[k].length||
         actual[k].some((h,i)=>h.combo!==expected[k][i].combo||h.weight!==expected[k][i].weight)))
      throw Error('题库存档与所选的范围、筹码或牌面不一致。');
  }
  function validateResult(result,entry){
    if(!result?.nodes?.length||!Number.isFinite(result.gap)||result.gap<0||!result.iterations)
      throw Error('未收到完整的求解结果。');
    const root=result.nodes[0];
    if(entry&&(result.iterations!==entry.iterations||root.board.join('')!==entry.board.join('')||root.pot!==entry.pot))
      throw Error('读取的策略与题库记录不一致，已停止练习。');
  }
  const readMessage=state=>state.slice?'正在按需读取'+streets[3+state.runout.length]+'策略':
    state.reading?'正在读取完整策略':'恢复 '+state.current+' / '+state.total+' 轮';
  async function solve(request,progress,onStart,entry,requireFull=false,existing=null){
    let id;
    if(entry){
      const payload={entry:entry.entry,line:entry.line,runout:request.export_runout};
      if(!requireFull){
        // The flop and later streets are independent projections. Only
        // a 410 identifies a legacy archive without the required index.
        progress({slice:true,runout:payload.runout});
        let quick;
        try{quick=await library(payload.runout.length?'/view':'/flop',payload);}
        catch(e){if(e.status!==410)throw e;}
        if(quick){
          validateSavedRequest(quick.request,request,entry);
          validateResult(quick.result,entry);
          if(quick.result.export_runout?.join('')!==payload.runout.join(''))
            throw Error('题库返回了不同的公共牌，已停止读取。');
          return {doc:{request:quick.request,result:quick.result},
            origin:{entry,fromLibrary:true,rootOnly:!payload.runout.length}};
        }
        if(existing?.id){
          try{
            const doc=await job('/'+encodeURIComponent(existing.id)+'/view',{runout:payload.runout});
            validateResult(doc.result,entry);
            return {doc,origin:existing};
          }catch(e){if(e.status!==404&&e.status!==410)throw e;}
        }
      }
      progress({reading:true});
      const loaded=await library('/open',payload);
      validateSavedRequest(loaded.request,request,entry);
      if(loaded.opened_at!==entry.iterations)throw Error('题库保存的迭代轮数不一致。');
      request=loaded.request;
      id=loaded.id;
    }else{
      id=(await job('',{...request,save_checkpoint:!!request.export_runout})).id;
    }
    onStart?.(id);
    while(true){
      const state=await job('/'+encodeURIComponent(id));
      if(state.status==='done'){
        const r=state.result;
        validateResult(r,entry);
        if(request.export_runout&&(!state.checkpoint_ready||state.checkpoint_iteration!==r.iterations))
          throw Error('跨街策略尚未保存，请重新求解。');
        const checkpoint=state.checkpoint_ready?{id,size:state.checkpoint_bytes}:null;
        return {doc:{request,result:r},origin:{id,checkpoint,entry,fromLibrary:!!entry,rootOnly:!request.export_runout?.length}};
      }
      if(state.status==='error'||state.status==='cancelled')throw Error(state.error||'求解已取消。');
      progress(entry?{reading:true}:state);
      await new Promise(resolve=>setTimeout(resolve,request.large_tree?400:140));
    }
  }
  function buildDeck({doc,origin},deck){
    const links=new Map(),weight=[1],pool=[],rare=[];
    const game={doc,origin,links,deck};
    for(const n of doc.result.nodes){
      if(n.board.length===doc.request.board.length&&n.actions.length>1&&weight[n.id]>0){
        for(const c of n.combos){
          if(eligible(c)&&c.strategy.length===n.actions.length){
            // A single combination in a full book range may naturally have
            // <0.1% conditional reach. Weight it instead of dropping it.
            const group=weight[n.id]>.005&&(origin.pre||c.reach>.001)?pool:rare;
            group.push({...game,n,c});
          }
        }
      }
      n.actions.forEach((a,i)=>{
        if(a.child!=null){
          const mass=n.combos.reduce((sum,c)=>sum+c.reach*c.strategy[i],0);
          weight[a.child]=weight[n.id]*mass;
          links.set(a.child,{id:n.id});
        }
        for(const step of a.runouts)links.set(step.child,{id:n.id});
      });
    }
    validateRiver(doc.result,links);
    if(!pool.length&&!rare.length)throw Error('该求解没有可达且可比较的行动。');
    return {game,pool,rare};
  }

  // A cached root can serve many saved mistakes, including turn and river
  // decisions. Never identify a decision by a projection's dense node id.
  function checkProjection(original,view,runout){
    const a=original.result.nodes[0],b=view?.result?.nodes?.[0];
    if(!b||view.request?.export_runout?.join('')!==runout.join('')||
       view.result.iterations!==original.result.iterations||view.result.node_count!==original.result.node_count||
       view.result.oop_ev!==original.result.oop_ev||view.result.ip_ev!==original.result.ip_ev||
       b.board.join('')!==a.board.join('')||b.actor!==a.actor||b.pot!==a.pot||source(b)!==source(a)||
       b.actions.length!==a.actions.length||!b.actions.every((x,i)=>x.label===a.actions[i].label&&x.to===a.actions[i].to)||
       JSON.stringify(b.combos)!==JSON.stringify(a.combos))
      throw Error('无法核对原题的起始策略和发牌路径，已保留错题。');
  }

  // The embedded copy and full checkpoint have different byte sizes. Match
  // the actual archive revision and solve metadata, never just a public line.
  const matchingArchive=(entries,row)=>entries.find(r=>row.source==='pack'&&
    r.board.join('')===row.board.join('')&&Number.isFinite(row.mean_gap_pct)&&
    ['entry','line','oop','ip','pot','stack','iterations','mean_gap_pct'].every(k=>r[k]===row[k]));

  // A runout projection renumbers nodes. A new river must not change a
  // single earlier action value, including the opponent's prior responses.
  function checkPackedStreets(original,view){
    const prior=original.result,next=view.result;
    const fail=()=>{throw Error('多街存档和本题的行动、策略或 EV 不一致，请检查题库。');};
    if(next.algorithm!==prior.algorithm||next.gap!==prior.gap||
      menuKey(original.request.street_menus||[])!==menuKey(view.request.street_menus||[]))fail();
    const board=view.request.board.concat(view.request.export_runout);
    const shared=b=>b.length<=board.length&&b.every((c,i)=>c===board[i]);
    const index=new Map(next.nodes.map(n=>[source(n),n]));
    if(index.size!==next.nodes.length)fail();
    for(const a of prior.nodes){
      if(!shared(a.board))continue;
      const b=index.get(source(a));
      if(!b||b.pot!==a.pot||b.actor!==a.actor||!shared(b.board)||b.board.length!==a.board.length||
        a.actions.length!==b.actions.length||JSON.stringify(a.combos)!==JSON.stringify(b.combos))fail();
      const first=responseFor(prior,a),later=responseFor(next,b);
      if(first&&(!later||!['actor','source_id','board','rows','ip_gain','oop_gain'].every(
        k=>JSON.stringify(first[k])===JSON.stringify(later[k]))))fail();
      for(const [i,edge] of a.actions.entries()){
        const alt=b.actions[i];
        if(edge.label!==alt.label||edge.to!==alt.to||(edge.child==null)!==(alt.child==null)||
          edge.child!=null&&source(prior.nodes[edge.child])!==source(next.nodes[alt.child]))fail();
        for(const step of edge.runouts){
          if(!shared(prior.nodes[step.child].board))continue;
          const match=alt.runouts.find(s=>s.card===step.card);
          if(!match||source(prior.nodes[step.child])!==source(next.nodes[match.child]))fail();
        }
      }
    }
  }

  // Street packs contain read-only branches. They never become solver jobs
  // or fall through to a workstation library, even on an interrupted read.
  async function readStreetPack(doc,origin,runout,progress){
    const row=origin.packRow;
    const allowed=()=>window.riverAccount.canStudy&&window.riverAccount.username===origin.username;
    if(!allowed()||!streetPack(row))throw Error('此账号的多街策略不可用，请重新打开专项训练。');
    progress?.({slice:true,runout});
    const view=runout.length?await bundled('/view',{entry:row.entry,line:row.line,runout}):await readFlop(row);
    if(!allowed())throw Error('账号已变更，请重新打开专项训练。');
    const {request,result,io}=view;
    validateResult(result,row);
    validateSavedRequest(request,{...doc.request,export_runout:runout},row,true);
    if(!request.large_tree||result.export_runout?.join('')!==runout.join('')||
       result.mean_gap_pct!==row.mean_gap_pct||runout.length&&(
         io?.archive_bytes!==row.street_bytes||!Number.isSafeInteger(io.read_bytes)||io.read_bytes<=0||
         !Number.isSafeInteger(io.spans)||io.spans<=0))
      throw Error('未能核对所选公共牌和原题的多街策略。请重新读取。');
    checkProjection(doc,view,runout);
    checkPackedStreets(doc,view);
    return {request,result};
  }

  // Always read a saved question by archive identity, including a newly
  // saved solve which may still have a transient job in this process.
  async function projection({doc,origin},runout,progress){
    if(origin.streetPack)return readStreetPack(doc,origin,runout,progress);
    if(origin.entry){
      const read=await solve({...doc.request,export_runout:runout},progress,null,origin.entry,false,origin);
      checkProjection(doc,read.doc,runout);
      if(origin.packRow)checkPackedStreets(doc,read.doc);
      Object.assign(origin,read.origin);
      return read.doc;
    }
    if(origin.id){
      try{
        const view=await job('/'+encodeURIComponent(origin.id)+'/view',{runout});
        checkProjection(doc,view,runout);
        return view;
      }catch(e){
        if(e.status!==404&&e.status!==410)throw e;
      }
    }
    if(origin.packRow)throw Error('本机缺少对应的多街存档，无法读取这条路线。');
    if(origin.libraryEnabled)throw Error('原求解任务已清除，题库中没有本手的存档。请重新计算后再练。');
    return null;
  }

  // A study tab receives only a row identity and the visible projection.
  // Obtain metadata independently. Never accept a path, size or live job
  // supplied by the message as authority for reading a library record.
  async function bindEntry(ref,doc,workstation){
    const account=window.riverAccount,username=account.username;
    if(!account.canStudy||typeof ref?.entry!=='string'||
       !/^[a-f0-9]{32}$/.test(ref.entry)||typeof ref.line!=='string')return null;
    const row=ref.source==='pack'?await packedRecord(ref.entry,ref.line):null;
    if(streetPack(row)){
      const q=doc.request;
      if(!account.canStudy||account.username!==username||!q?.large_tree||q.save_checkpoint!==false||
         q.board?.join('')!==row.board.join('')||doc.result.mean_gap_pct!==row.mean_gap_pct||
         ['pot','stack'].some(k=>q[k]!==row[k])||['oop','ip'].some(k=>q[k]?.length!==row[k]))return null;
      validateResult(doc.result,row);
      return {packRow:row,streetPack:true,username};
    }
    if(!workstation||username!==null||account.username!==username)return null;
    const shelf=await library();
    const entry=shelf.enabled&&(row?matchingArchive(shelf.entries,row):
      shelf.entries.find(item=>item.entry===ref.entry&&item.line===ref.line));
    if(!entry)return null;
    entryDetails(entry);
    validateResult(doc.result,entry);
    const q=doc.request;
    if(!q?.large_tree||(!q.save_checkpoint&&ref.source!=='pack')||q.board?.join('')!==entry.board.join('')||
       q.pot!==entry.pot||q.stack!==entry.stack||q.oop?.length!==entry.oop||q.ip?.length!==entry.ip)
      throw Error('题库与本次练习局面不一致。');
    if(row&&doc.result.mean_gap_pct!==entry.mean_gap_pct)return null;
    return {entry,libraryEnabled:true,...(row?{packRow:row}:{})};
  }
  async function openSaved(doc,origin){
    if(!origin?.entry||origin.streetPack)throw Error('练习存档不可用。');
    const loaded=await solve(doc.request,()=>{},null,origin.entry,true);
    checkProjection(doc,loaded.doc,doc.request.export_runout);
    if(origin.packRow)checkPackedStreets(doc,loaded.doc);
    if(loaded.origin.checkpoint?.size!==origin.entry.bytes||!/^[a-f0-9]{32}$/.test(loaded.origin.id))
      throw Error('无法核实练习存档的检查点。');
    Object.assign(origin,loaded.origin);
    return loaded.doc.request;
  }

  // A new public card only changes the projection of this same game. Keep
  // selecting by the full-tree id as dense ids shift when a street is added.
  async function deal(game,n,index,draw,progress){
    const {doc,origin,deck}=game;
    const runout=n.board.slice(doc.request.board.length).concat(draw);
    let view=await projection(game,runout,progress);
    if(!view){
      const fresh=await solve({...doc.request,export_runout:runout},progress);
      Object.assign(origin,fresh.origin);
      view=fresh.doc;
    }
    const current=view.result?.nodes?.find(m=>source(m)===source(n));
    const step=current?.actions[index]?.runouts.find(a=>a.card===draw);
    const child=view.result?.nodes?.[step?.child];
    if(!child||child.board.join('')!==n.board.concat(draw).join('')||view.result.iterations!==doc.result.iterations||
       view.result.node_count!==doc.result.node_count||current.pot!==n.pot||current.actor!==n.actor||
       current.actions[index].label!==n.actions[index].label||JSON.stringify(current.combos)!==JSON.stringify(n.combos))
      throw Error('未能核对原始策略和发牌路径，已停止本手。');
    return {game:buildDeck({doc:view,origin},deck).game,node:child};
  }

  const isShowdown=a=>!fold(a)&&a.child==null&&!a.needs_card&&!a.runouts.length;
  function weighted(values){
    let at=Math.random()*values.reduce((a,b)=>a+b,0);
    for(let i=0;i<values.length;i++){
      at-=values[i];
      if(at<0)return i;
    }
    return values.findLastIndex(v=>v>0);
  }
  const ranks='23456789TJQKA';
  const pack=[...ranks].flatMap(r=>[...'cdhs'].map(s=>r+s));
  function drawCard(board,hero,villain){
    const used=new Set([...board,...parts(hero),...parts(villain)]);
    return pick(pack.filter(c=>!used.has(c)));
  }
  // Only the cards visible in the current question enter the hand label.
  // The same five-card ordering resolves showdowns, independently of solver EV.
  function bestFive(cards){
    const rank=hand=>{
      const values=hand.map(c=>ranks.indexOf(c[0])+2).sort((a,b)=>b-a);
      const flush=hand.every(c=>c[1]===hand[0][1]);
      const unique=[...new Set(values)];
      const wheel=unique.join(',')==='14,5,4,3,2';
      const straight=unique.length===5&&(wheel||values[0]-values[4]===4);
      const groups=unique.map(v=>[values.filter(k=>v===k).length,v]).sort(([a,x],[b,y])=>b-a||y-x);
      const group=groups.map(([n])=>n).join('');
      const type=straight&&flush?8:group==='41'?7:group==='32'?6:flush?5:straight?4:
        group==='311'?3:group==='221'?2:group==='2111'?1:0;
      const order=straight?[wheel?5:values[0]]:groups.map(([,v])=>v);
      return {type,order,score:order.concat(0,0,0,0).slice(0,5).reduce((s,n)=>s*15+n,type)};
    };
    if(cards.length===5)return rank(cards);
    let best;
    for(let i=0;i<cards.length;i++){
      const omit=cards.length===6?[i]:Array.from({length:cards.length-i-1},(_,k)=>i+k+1);
      for(const j of omit){
        const value=rank(cards.filter((_,k)=>k!==i&&k!==j));
        if(!best||value.score>best.score)best=value;
      }
    }
    return best;
  }
  function handLabel(board,combo){
    const {type,order}=bestFive(board.concat(parts(combo)));
    const [a,b]=order.map(v=>v===10?'10':ranks[v-2]);
    return [a+' 高牌','一对 '+a,'两对 '+a+' 和 '+b,'三条 '+a,a+' 高顺子',a+' 高同花',
      a+' 葫芦 '+b,'四条 '+a,a==='A'?'皇家同花顺':a+' 高同花顺'][type];
  }
  function showdown(board,hero,villain,pot){
    const names=['高牌','一对','两对','三条','顺子','同花','葫芦','四条','同花顺'];
    const you=bestFive(board.concat(parts(hero))),them=bestFive(board.concat(parts(villain)));
    const outcome=you.score===them.score?'平分底池':you.score>them.score?'你赢得 '+pot:'对手赢得 '+pot;
    const share=you.score===them.score?.5:you.score>them.score?1:0;
    return {outcome,share,reason:`你的${names[you.type]} · 对手的${names[them.type]}。`};
  }
  function speed(){
    try{return localStorage.getItem('pokerlab.table.speed')==='2'?2:1;}
    catch{return 1;}
  }
  function motion(){
    if(document.hidden||matchMedia('(prefers-reduced-motion: reduce)').matches)return false;
    try{return localStorage.getItem('pokerlab.table.motion')!=='0';}
    catch{return true;}
  }

  // Keep flight coordinates relative to the table. Replacing the answer
  // panel and scrolling the page must not move the destination mid-flight.
  function markers(){
    const table=$('question').querySelector('.pr-table');
    const area=table.getBoundingClientRect();
    const point=selector=>{
      const item=table.querySelector(selector);
      if(!item)return null;
      const rect=item.getBoundingClientRect();
      return [rect.left+rect.width/2-area.left,rect.top+rect.height/2-area.top];
    };
    const row=seat=>'[data-seat="'+seat+'"] ';
    return {table,pot:point('.pr-pot'),oop:point(row('oop')+'.pr-stack'),ip:point(row('ip')+'.pr-stack'),
      wager:{oop:point(row('oop')+'.pr-out'),ip:point(row('ip')+'.pr-out')}};
  }
  function fly(table,from,to,amount,delay=0){
    if(!motion()||!amount||!from||!to||!table.animate)return;
    const pile=document.createElement('span');
    pile.className='pr-flight';
    pile.setAttribute('aria-hidden','true');
    pile.innerHTML=chips(amount);
    table.append(pile);
    // Keep both anchors proportional when a phone rotates mid-flight.
    const box=table.getBoundingClientRect();
    if(!box.width||!box.height){pile.remove();return;}
    const at=([x,y])=>({left:x/box.width*100+'%',top:y/box.height*100+'%'});
    const flight=pile.animate([{...at(from),opacity:.25},
      {...at(from),opacity:1,offset:.08},{...at(to),opacity:1,offset:.87},
      {...at(to),opacity:0}],{duration:320/speed(),delay:delay/speed(),easing:'ease-in-out'});
    flight.finished.then(()=>pile.remove(),()=>pile.remove());
  }
  function drawState(q,s,label,reveal,settled=false){
    const table=$('question');
    table.style.setProperty('--pr-speed',speed());
    table.innerHTML=scene({...q,context:s.context,n:{...q.n,board:s.board,pot:s.pot},settled},
      '',label,reveal);
    return markers();
  }
  function pauseMotion(ms=410){
    return motion()?new Promise(resolve=>setTimeout(resolve,ms/speed())):Promise.resolve();
  }

  // Only this function changes the chips for an action. Never mutate q:
  // EV, grading, review and retry must all refer to the pre-action decision.
  function applyChoice(q,s){
    const {n,index,context}=s,{left,bets}=context;
    const a=n.actions[index],actor=n.actor,hero=q.n.actor;
    const label=(hero===actor?'你':'对手')+' '+action(a);
    const before=markers();
    if(fold(a)){
      const winner=other(actor);
      const refund=bets[winner]-bets[actor];
      if(refund<0)throw Error('未跟注金额无效。');
      const matched=bets[actor];
      s.pot-=refund;
      const fee=rake(q,s.pot);
      s.pot-=fee;
      left[winner]+=refund+s.pot;
      bets.oop=bets.ip=0;
      context.folded=actor;
      context.line.push({actor,move:action(a)});
      const message=actor===hero?'你已弃牌，对手赢得底池 ':'对手弃牌，你赢得底池 ';
      s.end=message+s.pot+'。'+(fee?'抽水 '+fee+'。':'')+(refund?'未跟注的 '+refund+' 已退回。':'');
      const m=drawState(q,s,actor===hero?'你已弃牌':'对手弃牌',null,true);
      fly(m.table,before.wager[winner],m[winner],refund);
      for(const p of ['oop','ip'])fly(m.table,before.wager[p],m.pot,matched);
      fly(m.table,m.pot,m[winner],s.pot,330);
      return;
    }
    const paid=a.to-bets[actor];
    if(paid<0||paid>left[actor])throw Error('下注与有效筹码不匹配。');
    s.pot+=paid;
    left[actor]-=paid;
    bets[actor]=a.to;
    context.line.push({actor,move:action(a)});
    const m=drawState(q,s,label);
    if(paid){
      fly(m.table,before[actor],m.wager[actor],paid);
      if(motion())m.table.querySelector('[data-seat="'+actor+'"] .pr-out').classList.add('pr-arrival');
    }
  }
  // Translate root-relative payoffs once, before chips move. A fold
  // always has zero value from the current decision forward.
  function decision(q,g){
    const {n,c,context,doc}=q;
    const paid=doc.request.stack-context.left[n.actor];
    const position=p=>q.origin?.pre?.positions?.[p]||p.toUpperCase();
    const line=n.actions.map((a,i)=>({
      label:actionName(a),played:g.weights?g.weights[i]:Number(g.chosen===i),
      frequency:c.strategy[i],ev:fold(a)?0:c.action_ev[i]+paid,loss:g.top-c.action_ev[i]
    }));
    const route=context.route.map(({p,index,child})=>position(p.actor)+' '+actionName(p.actions[index])+
      (p.board.length!==child.board.length?' · '+streets[child.board.length]:'')).join(' → ');
    const stacks=['oop','ip'].map(p=>position(p)+' 剩 '+context.left[p]).join(' · ');
    const locked=doc.result.lock_count||doc.request.locks?.length;
    const pre=q.origin?.pre;
    const opening=pre?.title?pre.title+' · ':'';
    return {id:key(q),hand:parts(c.combo),board:n.board.slice(),actor:position(n.actor),pot:n.pot,line,
      stack:context.left[n.actor],price:context.bets[other(n.actor)]-context.bets[n.actor],
      path:[pre?.title,route].filter(Boolean).join(' · '),opponent:context.left[other(n.actor)],
      source:streets[n.board.length]+(locked?' · 锁定策略':' · 求解策略'),context:opening+stacks+(route?' · '+route:''),
      uncertain:!!(q.openStudy||g.uncertain),mix:!!g.weights,
      note:q.openStudy?'明牌复习':g.uncertain?(qualityReason(g)||'当前解不足以判分。'):''};
  }

  // Keep a trail only for this attempt. The decision-time snapshot contains
  // neither future cards nor the sampled opponent. A replay starts a fresh
  // continuation and can never replace the player's original first score.
  function handReview(state,replay){
    const steps=state.steps;
    if(!steps?.length||!replay||$('pr-hand-review'))return;
    // For one isolated answer the full action table is already in view.
    if(steps.length===1&&(!steps[0].spot.origin?.packRow||flopLimited(steps[0].spot.origin)))return;
    const block=document.createElement('section');
    block.id='pr-hand-review';
    const worst=steps.filter(s=>!s.uncertain&&s.ratio>tolerance).sort((a,b)=>b.ratio-a.ratio)[0];
    const heading=worst?'先看'+streets[worst.n.board.length]+' · 损失占底池 '+pct(worst.ratio):
      steps.some(s=>s.uncertain)?'部分决策仅供比较':'全部在容差内';
    block.innerHTML='<div class="pr-hand-title"><b>本手复盘</b><small>'+heading+'</small></div>'+
      steps.map((s,i)=>{
        const {n,c,paid,weights,index,loss,uncertain}=s;
        const chosen=weights?'配频抽到 '+action(n.actions[index]):action(n.actions[index]);
        const best=Math.max(...c.action_ev);
        const table=n.actions.map((a,j)=>'<div><span>'+action(a)+(best===c.action_ev[j]?' <span class="pr-step-best">· 最高</span>':'')+
          '</span><span>'+pct(weights?weights[j]:Number(j===index))+'</span><span>'+pct(c.strategy[j])+
          '</span><b>'+number(c.action_ev[j]+paid)+'</b></div>').join('');
        return '<details data-hand-step="'+i+'"'+(s===worst?' class="costly"':'')+'><summary><b>'+
          streets[n.board.length]+'</b> <span>'+(weights?chosen:'底池 '+n.pot)+'</span><strong>'+
          (uncertain?'仅比较':loss>1e-11?'损失 '+number(loss):'最高 EV')+'</strong>'+window.PokerDecisions.pair(s.answer)+'</summary>'+
          '<p>'+n.board.map(inlineCard).join(' ')+' · 决策前底池 '+n.pot+' · 已投 '+paid+'</p>'+
          '<div class="pr-hand-values"><div><span>行动</span><span>你的</span><span>策略</span><span>此刻 EV</span></div>'+
          table+'</div><div class="dv-policy">策略 EV <b>'+number(window.PokerDecisions.policy(s.answer.line))+'</b></div>'+(weights?'<p>你的混合 EV '+number(s.mine+paid)+'，按提交的比例计算。</p>':'')+
          '<button class="plain" data-redo-step="'+i+'">从这里重练 · 不计分</button></details>';
      }).join('');
    block.onclick=e=>{
      const redo=e.target.closest('[data-redo-step]');
      if(!redo)return;
      const i=Number(redo.dataset.redoStep);
      replay({...steps[i].spot,pastSteps:steps.slice(0,i),replaying:true});
    };
    const panel=$('feedback');
    // Keep the earlier decisions and the next action together. The original
    // detailed result (including the EV basis switch) remains available.
    const last=document.createElement('details');
    last.className='pr-analysis pr-last';
    last.innerHTML='<summary>'+streets[steps.at(-1).n.board.length]+' · 最后一步分析</summary>';
    for(const child of [...panel.children]){
      if(!child.matches('#pr-finish,#pr-alert,.pr-controls,.pr-exercise,#advance,#compare-draw'))last.append(child);
    }
    panel.prepend(block);
    panel.append(last);
    if(block.getBoundingClientRect().top<0||block.getBoundingClientRect().bottom>innerHeight)
      block.scrollIntoView({block:'start',behavior:'instant'});
  }
  function commit(q,index,grade){
    const context={left:{...q.context.left},bets:{...q.context.bets},line:q.context.line.slice()};
    const state={context,index,n:q.n,game:q,board:q.n.board.slice(),pot:q.n.pot};
    if(q.deck){
      const {n,c,doc,deck,origin,links,rootEV}=q;
      const {weights,mine,loss,ratio}=grade,answer=decision(q,grade);
      state.steps=[...(q.pastSteps||[]),{n,c,paid:doc.request.stack-q.context.left[n.actor],
        index,weights,mine,loss,ratio,uncertain:answer.uncertain,answer,spot:{n,c,doc,deck,origin,links,rootEV}}];
    }
    applyChoice(q,state);
    return state;
  }
  async function gather(q,s){
    const {bets}=s.context;
    if(bets.oop!==bets.ip)throw Error('后续行动缺失，不能收池。');
    const each=bets.oop;
    if(!each)return;
    const m=markers();
    for(const seat of ['oop','ip'])fly(m.table,m.wager[seat],m.pot,each);
    m.table.querySelectorAll('.pr-out').forEach(e=>e.style.visibility='hidden');
    bets.oop=bets.ip=0;
    await pauseMotion(320);
    drawState(q,s,'收池');
  }
  async function revealCard(q,s,hand,villain){
    const draw=drawCard(s.board,hand,villain);
    s.board.push(draw);
    const m=drawState(q,s,streets[s.board.length]);
    if(motion())m.table.querySelectorAll('.pr-board .pr-card')[s.board.length-1].classList.add('pr-deal');
    s.context.line.push({street:s.board.length,draw});
    await pauseMotion();
    return draw;
  }
  async function settleShowdown(q,s,hero,hand,villain){
    const {board,context}=s;
    const fee=rake(q,s.pot),pot=s.pot-fee;
    const {outcome,reason,share}=showdown(board,hand,villain,pot);
    // Match the arena's clockwise odd-chip rule. The solver's EV continues
    // to use a half-pot tie in expectation and never uses this sampled result.
    const oop=share===.5?Math.ceil(pot/2):pot*(hero==='oop'?share:1-share);
    const awards={oop,ip:pot-oop};
    const m=drawState(q,s,outcome,villain);
    await pauseMotion();
    m.table.querySelector('.pr-pot .chips')?.style.setProperty('visibility','hidden');
    for(const seat of ['oop','ip']){
      context.left[seat]+=awards[seat];
      fly(m.table,m.pot,m[seat],awards[seat]);
    }
    await pauseMotion(335);
    s.pot=pot;
    drawState(q,s,outcome,villain,true);
    const split=share===.5?'，你分得 '+awards[hero]+'，对手分得 '+awards[other(hero)]:'';
    return {end:'摊牌 · '+outcome+split+(fee?' · 抽水 '+fee:'')+' · '+reason};
  }

  async function play(q,s,progress){
    const hero=q.n.actor,hand=q.c.combo,opponent=other(hero);
    if(!s.villain){
      const range=opponentRange(q);
      if(!range?.length)throw Error('当前路径缺少有效对手组合。');
      s.villain=q.villain||range[weighted(range.map(r=>r.weight))].hand;
    }
    const {villain,context,board}=s;
    while(true){
      const a=s.n.actions[s.index];
      let next;
      if(a.child!=null){
        next=s.game.doc.result.nodes[a.child];
      }else{
        if(!s.pending){
          await gather(q,s);
          if(isShowdown(a)){
            if(board.length<5&&context.left[hero]!==0)throw Error('缺少下一街，无法继续本手。');
            while(board.length<5)await revealCard(q,s,hand,villain);
            return settleShowdown(q,s,hero,hand,villain);
          }
          if(a.needs_card&&flopLimited(q.origin)){
            drawState(q,s,'翻牌结束');
            return {end:'翻牌行动已结束。内置题包含本街的所有决策，EV 已计入后续行动。继续转牌需要同一局面的多街存档。'};
          }
          // Keep the already shown card and the committed action on a
          // network failure. Retrying only requests the same projection.
          s.pending=await revealCard(q,s,hand,villain);
        }
        if(a.needs_card){
          const result=await deal(s.game,s.n,s.index,s.pending,progress);
          s.game=result.game;
          next=result.node;
        }else{
          const step=a.runouts.find(k=>k.card===s.pending);
          next=s.game.doc.result.nodes[step?.child];
        }
      }
      if(!next||next.pot!==s.pot||next.board.join('')!==board.join(''))throw Error('找不到这条行动对应的后续节点。');
      s.pending=null;
      const combo=next.actor===opponent?villain:hand;
      const c=next.combos.find(r=>r.combo===combo);
      if(!c||!eligible(c)){
        drawState(q,s,'暂无有效策略');
        return {end:'该组合在当前分支缺少可靠的策略和 EV，本手到此为止。'};
      }
      if(next.actor===hero)return {spot:{...s.game,n:next,c,villain,rootEV:q.rootEV}};
      s.n=next;
      s.index=weighted(c.strategy);
      applyChoice(q,s);
      if(s.end)return {end:s.end};
      await pauseMotion();
    }
  }
  async function trainer(){
    if(!await window.riverAccount.ready)return;
    if(!window.riverAccount.canStudy){
      $('trainer').hidden=true;
      $('no-study').hidden=false;
      return;
    }
    const username=window.riverAccount.username;
    // Change this revision when preset ranges, tree ordering or scoring changes.
    const identity=username===null?'local':'account.'+username;
    const previousSlot='pokerlab.practice.v1.'+identity,slot='pokerlab.practice.v2.'+identity;
    const frequencySlot='pokerlab.practice.frequency.v1.'+identity;
    const routeSlot='pokerlab.practice.routes.v1.'+identity;
    // A report can reveal many individual answers at once. Keep exposed
    // spots separate from first attempts and mistakes, even across reloads.
    const exposureSlot='pokerlab.practice.views.v1.'+identity;
    const viewed=new Set();
    let pendingView=null;
    const recent=window.PokerDecisions.attach('postflop',id=>pendingView&&key(pendingView.q)===id);
    function loadViews(){
      try{
        const data=JSON.parse(localStorage.getItem(exposureSlot));
        if(Array.isArray(data))for(const id of data)if(typeof id==='string')viewed.add(id);
      }catch{}
    }
    loadViews();
    function syncViews(){
      if(pendingView&&viewed.has(key(pendingView.q))){
        pendingView.q.openStudy=true;
        pendingView.notify();
      }
    }
    function watchViews(q,notify){
      pendingView={q,notify};
      recent.refresh();
      syncViews();
    }
    function checkViews(q){
      // A storage event can still be queued when the player submits.
      loadViews();
      q.openStudy ||= viewed.has(key(q));
      pendingView=null;
      recent.refresh();
    }
    window.addEventListener('storage',e=>{
      if((e.key!==exposureSlot&&e.key!==null)||window.riverAccount.username!==username)return;
      if(e.newValue===null){viewed.clear();recent.clear();}
      loadViews();
      syncViews();
    });
    function expose(hands){
      const size=viewed.size;
      for(const {line,source,combo} of hands)viewed.add(['3/deep',line,source,combo].join('/'));
      if(viewed.size===size)return;
      syncViews();
      try{
        loadViews();
        localStorage.setItem(exposureSlot,JSON.stringify([...viewed]));
      }catch{status('已查看的手牌只能在本页标记为明牌复习');}
    }
    const session=createSession(),mixSession=createSession(true);
    let frequency=new URLSearchParams(location.search).get('mode')==='frequency';
    const active=()=>frequency?mixSession:session;
    const startStreet=Number(new URLSearchParams(location.search).get('street'));
    let street=[3,4,5].includes(startStreet)?startStreet:5,last=-1,advanced=false,busy=false;
    function highlightStreet(value){
      for(const button of document.querySelectorAll('[data-street]')){
        button.setAttribute('aria-pressed',String(+button.dataset.street===value));
      }
    }
    highlightStreet(street);
    const cache=new Map();
    const toolbar=document.querySelector('.pr-toolbar'),summary=$('session-summary');
    let mode='preset',profile='b',fixed=[],current=[],target=street,draft;
    let route=[6,3,5,1,2,200,0,5,0],menus=[],activeLine,fullRoute=false,workstation=false,highMemory=false;
    const shelf=$('library-dialog'),libraryList=$('library-list'),libraryState=$('library-state');
    let libraryEnabled=false,entries=[],currentOrigin,libraryGeneration=0,libraryFailure='',displayed;
    let awaitingLibrary=location.hash==='#library';
    const matching=line=>entries.find(row=>row.line===line);
    const volume=bytes=>bytes>=1024**3?number(bytes/1024**3,2)+' GiB':number(bytes/1024**2,1)+' MiB';
    function showOrigin(){
      const origin=currentOrigin;
      const visible=libraryEnabled&&origin?.pre?.exact&&!origin.packRow;
      $('library-current').hidden=!visible;
      if(!visible)return;
      const label=$('library-origin');
      label.className='';
      label.textContent=origin.deleted?(origin.id?'存档已删除 · 本次已载入完整策略':'存档已删除 · 仅能练本街，切街前请重新计算。'):
        origin.fromLibrary?'来自本机题库 · '+origin.entry.iterations+' 轮 · 按需读取':
        origin.entry?'已保存到本机题库 · 检查点 '+volume(origin.entry.bytes):'本次求解 · 完整范围';
      $('library-save').hidden=!!origin.entry||!origin.rootOnly||origin.deleted===true;
      $('library-recompute').hidden=!origin.entry&&!origin.deleted&&origin.rootOnly;
    }
    async function refreshLibrary(){
      const generation=++libraryGeneration;
      const result=await library();
      if(generation!==libraryGeneration)return;
      const available=result.enabled===true;
      const rows=available?result.entries:[];
      if(!Array.isArray(rows))throw Error('题库目录格式不正确。');
      for(const row of rows)entryDetails(row);
      libraryEnabled=available;
      libraryFailure='';
      entries=rows;
      $('library-open').hidden=!available;
      showOrigin();
    }
    function askLibrary(title,warning,action){
      const box=$('library-confirm');
      box.returnValue='';
      $('library-prompt').textContent=title;
      $('library-warning').textContent=warning;
      $('library-yes').textContent=action;
      box.showModal();
      return new Promise(resolve=>box.addEventListener('close',()=>resolve(box.returnValue==='yes'),{once:true}));
    }
    function selectLine(pre,board){
      mode='line';street=3;advanced=false;fullRoute=true;
      route=pre.values;fixed=board.slice();menus=pre.menus;
      updatePicker();
    }
    function savedLine(row){
      selectLine(entryDetails(row),row.board);
      awaitingLibrary=false;
      shelf.close();
      next(null,row.line,{entry:row});
    }
    const filters=['players','stakes','buyin','suits','pair','line','menu'];
    const filter=k=>$('filter-'+k);
    const omitted=new Set();
    let catalog=[],filtered=[],practiceSet=null;
    const checkedRows=()=>filtered.filter(({row})=>!omitted.has(row.entry)).map(({row})=>row);
    function describe(row){
      const pre=entryDetails(row);
      const {players,sb,bb,buy_in,ante}=pre.target;
      const suits=new Set(row.board.map(c=>c[1])).size;
      const ranks=new Set(row.board.map(c=>c[0])).size;
      return {row,pre,players:players+' 人桌',stakes:sb+' / '+bb+(ante?' · 前注 '+ante:''),
        buyin:buy_in+' 筹码 · '+number(buy_in/bb,2)+' BB',line:pre.title,
        suits:['','同花','双色','彩虹'][suits],pair:['','三条','有对子','无对子'][ranks],
        menu:menuSummary(pre.menus,true)};
    }
    let awaitingPack=location.hash==='#flops';
    const trainerPack=window.riverFlopTrainer.create({
      describe,read:readFlop,expose,
      installed:async()=>{
        await capabilities;
        return row=>streetPack(row)||username===null&&libraryEnabled&&!!matchingArchive(entries,row);
      },
      mixQueue:()=>[...mixSession.missed.keys()].map(id=>{
        const [,,line,,combo]=id.split('/');
        return {id,line,combo,entry:mixSession.packRefs.get(id)};
      }),
      repeatMix:id=>{
        if(busy||practiceSet||!mixSession.missed.has(id))return false;
        awaitingPack=false;
        setExercise(true);
        next(id);
        return true;
      },
      analyze:(row,id,alert,combo)=>sendStudy({flopReport:true,id,combo,
        practiceEntry:{source:'pack',entry:row.entry,line:row.line}},alert),
      start:(rows,mix,count,settings)=>{
        if(busy||practiceSet||!rows.length)return;
        awaitingPack=false;
        startSet(rows,mix,count,settings);
      },
      close:()=>{
        if(location.hash==='#flops')history.replaceState(history.state,'',location.pathname+location.search);
        if(!awaitingPack)return;
        awaitingPack=false;
        if(!displayed&&!busy&&!practiceSet)next();
      }
    });
    function openPack(){
      if(busy||practiceSet)return;
      const blind=displayed&&$('feedback').querySelector('[data-answer],.pr-mix-form')?displayed.current.slice(0,3):[];
      trainerPack.open({blind});
    }
    $('pack-open').onclick=openPack;
    // Opening a saved exercise from the same tab only changes the fragment.
    // Keep an in-flight solve and an active set intact.
    window.addEventListener('hashchange',event=>{
      const pack=$('pack-dialog');
      if(new URL(event.oldURL).hash==='#flops'&&pack?.open)pack.close();
      if(busy||practiceSet||document.querySelector('dialog[open]'))return;
      if(location.hash==='#flops')openPack();
      if(location.hash==='#library')libraryEnabled?showLibrary():openPack();
      if(location.hash==='#preflop')choose(3,true);
    });
    const settings=$('practice-settings'),config=$('practice-config');
    function displaySettings(open){
      settings.setAttribute('aria-expanded',String(open));
      config.hidden=!open;
    }
    settings.onclick=()=>displaySettings(config.hidden);
    toolbar.addEventListener('keydown',event=>{
      if(event.key==='Escape'&&!config.hidden&&!event.isComposing){
        displaySettings(false);
        settings.focus();
      }
    });
    // The pack is independent of workstation permissions. A matched full
    // archive is optional and may be used only for later public streets.
    async function preparePack(row,repeat,runout,loading){
      await capabilities;
      entryDetails(row);
      const deck='3/deep/'+row.line;
      const readOnly=streetPack(row);
      const full=!readOnly&&username===null&&libraryEnabled&&matchingArchive(entries,row);
      loading.textContent='正在读取翻牌策略…';
      const doc=await readFlop(row);
      const pre=packLine(row,doc.request);
      if(doc.result.mean_gap_pct!==row.mean_gap_pct)throw Error('专项题的求解精度和目录不一致。请重新打开题库。');
      const origin={packRow:row,pre,rootOnly:true,fromLibrary:true,entry:full||null,libraryEnabled:!!full,
        streetPack:readOnly,username};
      const initial=buildDeck({doc,origin},deck);
      if(repeat){
        if(!repeat.startsWith(deck+'/'))throw Error('原题路线不一致。');
        const game=runout.length?
          buildDeck({doc:await projection(initial.game,runout,state=>{loading.textContent=readMessage(state)+'…';}),origin},deck).game:
          initial.game;
        const [, , ,nodeId,combo]=repeat.split('/');
        const n=game.doc.result.nodes.find(n=>source(n)===+nodeId);
        const c=n?.combos.find(c=>c.combo===combo&&eligible(c));
        const q={...game,n,c};
        if(!c||key(q)!==repeat)throw Error('未找到原题决策和手牌。');
        if(frequency&&mixSession.changed(q))throw Error('原题的求解版本已变更，不能作为同一道频率错题复练。');
        return show(q,true);
      }
      const questions=initial.pool.concat(initial.rare);
      for(const q of questions){
        q.fresh=!viewed.has(key(q))&&!session.attempted.has(key(q))&&!mixSession.attempted.has(key(q));
        q.scoreable=!assessment({...q,context:trace(q.doc,q.n,q.links)}).uncertain;
      }
      const chosen=trainerPack.choose(questions,practiceSet.settings);
      if(!chosen||!questions.includes(chosen))throw Error('这张翻牌没有符合条件的决策。');
      show(chosen);
    }
    function prepareFilters(){
      catalog=entries.map(describe);
      const collator=new Intl.Collator('zh',{numeric:true});
      for(const k of filters){
        const select=filter(k),value=select.value;
        const options=[...new Set(catalog.map(item=>item[k]))].sort(collator.compare);
        select.replaceChildren(new Option('不限',''),...options.map(label=>new Option(label,label)));
        if(options.includes(value))select.value=value;
      }
      $('library-tools').hidden=!entries.length;
      $('set-mode').value=frequency?'frequency':'action';
      renderEntries();
    }
    function countSet(){
      const total=checkedRows().length,all=$('set-check'),size=$('set-size');
      all.checked=!!total&&total===filtered.length;
      all.indeterminate=!!total&&!all.checked;
      all.disabled=!filtered.length;
      const selected=size.value;
      size.replaceChildren(new Option('全部 '+total+' 题',''),
        ...[5,10,20].filter(n=>n<total).map(n=>new Option('随机 '+n+' 题',String(n))));
      if(+selected&&+selected<total)size.value=selected;
      size.disabled=size.length===1;
      $('set-start').textContent='盲练 '+(+size.value||total)+' 题 →';
      $('set-start').disabled=!total;
      $('flop-open').hidden=!window.riverFlopReport||!window.riverAccount.canStudy||
        window.riverAccount.username!==null||!!practiceSet;
      $('flop-open').disabled=total<2;
      $('flop-open').textContent=total<2?'至少勾选两张翻牌才能对比':'对比所选翻牌';
      libraryState.textContent=!entries.length?'还没有保存的局面。完整范围求解后，点「保存到题库」，下次可以直接练习。':
        !filtered.length?'没有匹配的局面，请放宽筛选。':
        '已选 '+total+' / '+filtered.length+' 个局面 · 每局一题，随机不重复。';
    }
    for(const k of filters)filter(k).onchange=()=>{
      omitted.clear();
      renderEntries();
    };
    $('filter-reset').onclick=()=>{
      for(const k of filters)filter(k).value='';
      omitted.clear();
      renderEntries();
    };
    $('set-size').onchange=countSet;
    $('set-check').onchange=()=>{
      const select=$('set-check').checked;
      omitted.clear();
      if(!select)for(const {row} of filtered)omitted.add(row.entry);
      for(const field of libraryList.querySelectorAll('[data-set-include]'))field.checked=select;
      countSet();
    };
    function renderEntries(){
      libraryList.replaceChildren();
      libraryState.className='';
      const active=filters.filter(k=>filter(k).value);
      filtered=catalog.filter(item=>active.every(k=>filter(k).value===item[k]));
      $('filter-count').textContent=active.length?active.length+' 项 · '+filtered.length+' / '+entries.length+' 个局面':entries.length+' 个局面';
      countSet();
      for(const {row,pre,menu} of filtered){
        const block=document.createElement('article');
        const title=pre.title;
        const cardLabel=row.board.map(c=>c[0]+glyph[c[1]]).join(' ');
        block.innerHTML=`<label class="pr-archive-cards"><input type="checkbox" data-set-include>
          <b>${row.board.map(inlineCard).join('')}</b>
          <strong>${esc(title)}</strong></label><p>${esc(pre.stakes)} · 底池 ${row.pot}</p>
          <p class="pr-archive-menu">${esc(menu)}</p>
          <details><summary>范围与检查点</summary>
            <small>先手 / 后手 ${row.oop} / ${row.ip} 组合 · 有效筹码 ${row.stack}<br>
              ${row.iterations} 轮${Number.isFinite(row.mean_gap_pct)?' · 平均可利用度 '+number(row.mean_gap_pct,4)+'%':''} · 检查点 ${volume(row.bytes)}</small>
          </details>
          <div class="row"><button data-library-open>盲练此局面 →</button>
            <button data-library-delete class="plain danger">删除</button></div>`;
        const include=block.querySelector('[data-set-include]');
        include.setAttribute('aria-label','选入题组 '+cardLabel+' '+title+' '+menu);
        include.checked=!omitted.has(row.entry);
        include.onchange=()=>{
          if(include.checked)omitted.delete(row.entry);
          else omitted.add(row.entry);
          countSet();
        };
        const start=block.querySelector('[data-library-open]'),remove=block.querySelector('[data-library-delete]');
        start.setAttribute('aria-label','盲练 '+cardLabel+' '+title);
        remove.setAttribute('aria-label','删除 '+cardLabel+' '+title);
        start.onclick=()=>savedLine(row);
        remove.onclick=async()=>{
          const impact=currentOrigin?.entry?.entry===row.entry&&!currentOrigin.id?
            '删除后只能练习已加载的牌街。继续下一街前需要重新计算。':'下次练习可能需要重新计算。';
          if(!await askLibrary('删除这个局面？',cardLabel+' · '+title+'。将删除本机求解存档，保留练习成绩和错题。'+impact,'确认删除'))return;
          shelf.inert=true;
          try{
            const result=await library('/'+row.entry,null,'DELETE');
            if(!result.deleted)throw Error('删除未完成。');
            entries=entries.filter(e=>e.entry!==row.entry);
            for(const [id,item] of cache){
              if(item.game.origin.entry?.entry===row.entry)cache.delete(id);
            }
            if(currentOrigin?.entry?.entry===row.entry){
              currentOrigin.deleted=true;
              currentOrigin.entry=null;
              showOrigin();
            }
            omitted.delete(row.entry);
            prepareFilters();
          }catch(e){
            libraryState.textContent=e.message;
            libraryState.className='pr-library-error';
          }finally{shelf.inert=false;shelf.scrollTop=0;}
        };
        libraryList.append(block);
      }
    }
    async function showLibrary(refresh=true){
      if(busy||!libraryEnabled)return;
      shelf.showModal();shelf.scrollTop=0;
      libraryList.replaceChildren();
      $('library-tools').hidden=true;
      libraryState.className='';
      libraryState.textContent='正在读取本机题库…';
      try{
        if(refresh)await refreshLibrary();
        if(!libraryEnabled)throw Error('本机服务未启用题库。');
        prepareFilters();
      }catch(e){
        libraryState.textContent=e.message;
        libraryState.className='pr-library-error';
      }
    }
    $('library-open').onclick=()=>showLibrary();
    $('flop-open').onclick=()=>{
      if(!libraryEnabled||busy||practiceSet||!shelf.open)return;
      const blind=displayed&&$('feedback').querySelector('[data-answer],.pr-mix-form')?displayed.current.slice(0,3):[];
      window.riverFlopReport.open({
        items:checkedRows().map(describe),blind,read:readFlop,expose,
        analyze:(row,id,alert,combo)=>sendStudy({flopReport:true,id,combo,practiceEntry:{entry:row.entry,line:row.line}},alert)
      });
    };
    $('library-close').onclick=()=>shelf.close();
    shelf.onclose=()=>{
      if(awaitingLibrary){
        awaitingLibrary=false;
        next();
      }
    };
    $('library-build').onclick=()=>{
      awaitingLine=awaitingLibrary;awaitingLibrary=false;
      shelf.close();
      choose(3,true);
      field('full').checked=true;
      paint();
    };
    $('library-save').onclick=async()=>{
      const origin=currentOrigin;
      if(busy||!libraryEnabled||!origin?.pre?.exact||!origin.rootOnly||origin.entry||origin.deleted)return;
      const line=origin.pre.index,label=$('library-origin');
      busy=toolbar.inert=summary.inert=$('feedback').inert=$('question').inert=true;
      $('library-save').disabled=true;
      try{
        await refreshLibrary();
        if(!libraryEnabled)throw Error('题库服务未启用。');
        if(matching(line)&&!await askLibrary('替换已有存档？','相同路线、牌面和下注设置已保存在题库中。确认后将保留这次计算的结果。','确认替换'))return;
        label.textContent='正在写入本机题库…';
        const row=await job('/'+encodeURIComponent(origin.id)+'/practice',{line});
        entryDetails(row);
        if(row.line!==line)throw Error('保存结果的路线不一致，请检查题库。');
        origin.entry=row;
        entries=[row,...entries.filter(e=>e.line!==line)];
        showOrigin();
      }catch(e){
        label.textContent='保存失败。'+e.message;
        label.className='pr-library-error';
        $('library-recompute').hidden=false;
      }finally{
        busy=toolbar.inert=summary.inert=$('feedback').inert=$('question').inert=false;
        $('library-save').disabled=false;
      }
    };
    async function rebuild(pre,repeat=null){
      if(busy||!await askLibrary('重新计算完整范围？','将按当前练习设置重新求解，可能需要几分钟。只有主动保存才会替换已有存档。','重新计算'))return;
      selectLine(pre,pre.request.board);
      next(repeat,pre.index,{force:true});
    }
    $('library-recompute').onclick=()=>rebuild(currentOrigin.pre);
    const dialog=$('board-dialog'),input=$('board-input');
    let awaitingLine=location.hash==='#preflop';
    const field=name=>$('line-'+name);
    const menuInput=(street,key)=>$('plan-'+street+'-'+key);
    $('menu-fields').innerHTML=postflop.map(s=>`
      <div class="pr-street-row">
        <span>${streetName(s)}</span>
        <input id="plan-${s}-bets" aria-label="${streetName(s)}下注比例" maxlength="64" placeholder="33, 75">
        <input id="plan-${s}-raises" aria-label="${streetName(s)}加注比例" maxlength="64" placeholder="无">
        <input id="plan-${s}-max" aria-label="${streetName(s)}加注上限" type="number" min="0" max="8" inputmode="numeric">
        <label><input id="plan-${s}-jam" aria-label="${streetName(s)}加入全压" type="checkbox"></label>
      </div>`).join('');
    function fillMenus(rows){
      for(const s of postflop){
        const m=menuAt(rows,s);
        menuInput(s,'bets').value=m.bets.join(', ');
        menuInput(s,'raises').value=m.raises.join(', ');
        menuInput(s,'max').value=m.max_raises;
        menuInput(s,'jam').checked=m.allow_all_in;
      }
    }
    function draftMenus(){
      if(field('menu').value!=='custom')return field('menu').value==='dual'?dual:[];
      return postflop.map(s=>readMenu(s,menuInput(s,'bets').value,menuInput(s,'raises').value,
        menuInput(s,'max').valueAsNumber,menuInput(s,'jam').checked))
        .filter(m=>m.bets.length!==1||m.bets[0]!==50||m.raises.length||m.max_raises||m.allow_all_in);
    }
    function paintMenus(entire){
      $('menu-custom').hidden=field('menu').value!=='custom';
      const text=$('menu-note'),badge=$('menu-budget');
      text.textContent=badge.textContent='';
      try{
        const rows=draftMenus();
        const {estimate}=lineInputs();
        const {nodes,limit}=treeBudget(estimate,rows,entire);
        const over=nodes>limit;
        badge.classList.toggle('pr-limit',over);
        badge.textContent=over?'超出 '+limit/10000+' 万节点':'约 '+nodes.toLocaleString('en-US')+' 节点';
        text.textContent=over?'该菜单预估超出当前模式预算。可修改尺度或只载入完整范围到分析页。':
          field('menu').value==='custom'?'':menuSummary(rows);
      }catch(e){return e.message;}
    }
    field('menu').onchange=()=>{
      if(field('menu').value!=='custom')fillMenus(draftMenus());
      paint();
      if(field('menu').value==='custom')$('menu-custom').scrollIntoView({block:'nearest'});
    };
    $('menu-fields').oninput=paint;
    field('players').innerHTML=Array.from({length:8},(_,i)=>`<option value="${i+2}">${i+2} 人桌</option>`).join('');
    function positions(players,opener,defender){
      const options=seats(players).map((label,i)=>`<option value="${i}">${label}</option>`);
      field('opener').innerHTML=options.slice(0,players-1).join('');
      field('opener').value=opener;
      field('defender').innerHTML=options.slice(opener+1).join('');
      field('defender').value=defender>opener?defender:players-1;
    }
    function fillLine(values=route,rows=menus){
      positions(...values);
      field('kind').value=values[8]?'three':'flat';
      lineFields.forEach((name,i)=>field(name).value=name==='three'&&!values[i]?Math.ceil(2.5*values[7]):values[i]);
      field('menu').value=!rows.length?'half':menuKey(rows)===menuKey(dual)?'dual':'custom';
      fillMenus(rows);
    }
    // Save the public assumptions only. Reloading a route always requests
    // current book weights. A wrong-answer key also binds the original book.
    function savedRoutes(){
      const rows=JSON.parse(localStorage.getItem(routeSlot)||'[]');
      if(!Array.isArray(rows))throw Error('无法读取已保存路线。');
      for(const row of rows){
        if(!Array.isArray(row.board)||![0,3].includes(row.board.length)||new Set(row.board).size!==row.board.length||
           !row.board.every(c=>pack.includes(c))||typeof row.full!=='boolean'||typeof row.menu!=='string'||row.menu.length>331)
          throw Error('已保存路线的格式不正确。');
        preflop(row.values);storedMenus(row.menu);
      }
      return rows;
    }
    function showRoutes(status='保存在此浏览器，按当前身份区分。'){
      const list=$('route-list'),notice=$('route-status');
      list.replaceChildren();
      try{
        const rows=savedRoutes();
        $('saved-routes').querySelector('summary').textContent='保存或载入路线'+(rows.length?' · '+rows.length:'');
        rows.forEach((row,i)=>{
          const {title,stakes}=preflop(row.values);
          const block=document.createElement('div'),load=document.createElement('button'),remove=document.createElement('button');
          block.className='pr-save';
          const mode=row.menu===menuKey(dual)?'翻牌双尺寸':row.menu?'分街自定':'半池';
          load.textContent=[stakes,title,row.board.join(' ')||'随机翻牌',mode,row.full?'完整':'抽样'].join(' · ');
          load.onclick=()=>{
            fillLine(row.values,storedMenus(row.menu));
            field('full').checked=row.full;
            setCards(row.board);
            $('saved-routes').open=false;
          };
          remove.className='plain';
          remove.textContent='移除';
          remove.setAttribute('aria-label','移除第 '+(i+1)+' 条已保存路线');
          remove.onclick=()=>{
            try{
              const kept=savedRoutes().filter(item=>JSON.stringify(item)!==JSON.stringify(row));
              localStorage.setItem(routeSlot,JSON.stringify(kept));
              showRoutes('已移除。');
            }catch{notice.textContent='移除失败，请检查浏览器存储权限。';}
          };
          block.append(load,remove);list.append(block);
        });
        notice.textContent=status;
      }catch{notice.textContent='无法读取已保存路线，请检查本地记录或浏览器存储权限。';}
    }
    $('route-save').onclick=()=>{
      try{
        const {values}=lineInputs(),board=readCards().cards;
        const entry={values,board,menu:menuKey(draftMenus()),full:field('full').checked};
        const existing=savedRoutes().filter(row=>JSON.stringify(row)!==JSON.stringify(entry));
        localStorage.setItem(routeSlot,JSON.stringify([entry,...existing]));
        showRoutes('已保存路线、牌面和分街设置。');
      }catch{$('route-status').textContent='保存失败，请检查设置和浏览器存储权限。';}
    };
    function lineInputs(){
      const values=lineFields.map(name=>name==='three'&&field('kind').value==='flat'?0:Number(field(name).value));
      if(lineFields.some(name=>!(name==='three'&&field('kind').value==='flat')&&!field(name).value))
        throw Error('请填完筹码金额。');
      if(field('kind').value==='three'&&!values[8])throw Error('请填写再加注总额。');
      return preflop(values);
    }
    function paintLine(){
      $('reraise-wrap').hidden=field('kind').value!=='three';
      const stake=name=>field(name).value;
      $('blind-settings').querySelector('summary').textContent='盲注 '+stake('sb')+' / '+stake('bb')+(+stake('ante')?' / '+stake('ante'):'');
      const preview=$('line-preview');
      try{
        const {title,target}=lineInputs();
        preview.textContent=title+' · '+number(target.buy_in/target.bb,2)+' BB'+(target.players===2?'':' · 其余弃牌');
      }catch(e){preview.textContent='';return e.message;}
    }
    $('line-editor').oninput=e=>{
      const n=+field('players').value;
      if(e.target===field('players'))positions(n,Math.max(0,n-3),n-1);
      if(e.target===field('opener'))positions(n,+field('opener').value,+field('defender').value);
      paint();
    };
    $('line-editor').onchange=paint;
    document.addEventListener('click',e=>{
      if(!activeLine||!e.target.closest('#study-full'))return;
      const {request,title,stakes}=activeLine;
      sendStudy({preflop:{request,title:stakes+' · '+title}},$('full-alert'));
    });
    $('board-cards').innerHTML=[...'shdc'].map(suit=>[...ranks].reverse().map(rank=>{
      const card=rank+suit;
      return `<button class="pr-ink-${suit}" data-card="${card}" aria-label="${card}">${rank}<span>${glyph[suit]}</span></button>`;
    }).join('')).join('');
    function updatePicker(){
      const line=mode==='line';
      $('pick-board').textContent=mode==='preset'?'选择牌面':mode==='fixed'||(line&&fixed.length)?'自选牌面':'随机发牌';
      $('pick-board').title=line?'更换牌面和范围':mode==='preset'?'切换自选牌面或随机发牌':profiles[profile].title+' · 点击更换';
      $('pick-line').setAttribute('aria-pressed',line);
      $('pick-line').textContent=line?'翻前路线 ⌄':'翻前路线';
      $('difficulty').hidden=line;
    }
    function readCards(){
      const raw=input.value.replace(/[\s,，]+/g,'').replace(/10/g,'T');
      if(!/^(?:[2-9tjqka][shdc])*$/i.test(raw))return {error:'请用 As、Kd 或 2h 这样的牌码。'};
      const cards=(raw.match(/../g)||[]).map(c=>c[0].toUpperCase()+c[1].toLowerCase());
      if(new Set(cards).size!==cards.length)return {error:'公共牌不能重复。'};
      if(cards.length>5)return {error:'最多选择五张公共牌。'};
      return {cards};
    }
    function paint(){
      const line=draft==='line',selected=draft==='fixed',preset=draft==='preset';
      for(const b of dialog.querySelectorAll('[data-source]'))b.setAttribute('aria-pressed',b.dataset.source===draft);
      $('board-editor').hidden=!selected&&!line;
      $('range-choice').hidden=preset||line;
      $('line-editor').hidden=$('line-note').hidden=!line;
      $('line-study').hidden=!line;
      const entire=field('full').checked;
      $('full-setting').hidden=!workstation&&!entire;
      $('line-note').textContent=entire?
        highMemory?'高内存模式会保留全部合法组合和权重。大树建议预留 48 GiB 内存，求解与存档可能需要几分钟。':
        '保留全部合法组合和权重。宽范围可能占用数 GB 内存并耗时几分钟。':
        '按翻前行动概率加权抽样，求解三街。可将完整范围和相同下注菜单送往分析页。';
      $('board-title').textContent=line?'从翻前行动推导范围':'练习牌面';
      const {cards=[],error}=readCards();
      $('board-help').textContent=line?'选 3 张翻牌，或留空让每题随机发牌。':preset?'使用精选的五组公共牌和对应范围。':
        selected?'按发牌顺序选 3 至 5 张牌，或直接输入牌码。再次点选可移除。':
        '从'+streets[target]+'开始，每道新题重新发牌。继续本手时保留已发公共牌。';
      for(const b of dialog.querySelectorAll('[data-card]')){
        const held=cards.includes(b.dataset.card);
        b.setAttribute('aria-pressed',held);
        b.disabled=cards.length>=(line?3:5)&&!held;
      }
      $('board-fill').disabled=!!error||cards.length>=(line?3:5);
      const count=selected&&cards.length>=3?cards.length:target;
      $('profile-note').textContent=profiles[$('profile').value].note+' 排除公共牌后双方各取 '+(count===3?6:12)+' 个同权组合。';
      const menuError=line&&paintMenus(entire);
      const unsupported=entire&&!workstation?'完整范围需要本机工作站。请使用 --workstation 启动，或取消勾选以改用抽样范围。':'';
      const problem=line?(paintLine()||menuError||error||unsupported||(cards.length>3?'翻前路线只需 3 张翻牌。':'')):selected&&error?error:'';
      $('board-error').textContent=problem;
      const insufficient=(selected||line&&cards.length>0)&&cards.length<3;
      $('board-apply').disabled=!!problem||insufficient;
      $('route-save').disabled=$('board-apply').disabled;
      $('board-apply').textContent=insufficient?'还需 '+(3-cards.length)+' 张':line?($('menu-budget').classList.contains('pr-limit')?'查看范围与预算':entire?'求解完整范围':'推导范围并练习'):'开始'+streets[count]+'练习';
    }
    function setCards(cards){input.value=cards.join(' ');paint();}
    function choose(length=street,fromLine=false){
      target=length;
      draft=fromLine?'line':mode==='preset'||mode==='line'?'fixed':mode;
      $('saved-routes').open=false;
      showRoutes();
      fillLine();
      field('full').checked=mode==='line'&&fullRoute;
      $('profile').value=profile;
      setCards(mode==='fixed'||mode==='line'?fixed.slice(0,length):[]);
      dialog.showModal();
    }
    input.oninput=paint;
    input.onkeydown=e=>{if(e.key==='Enter')$('board-apply').click();};
    $('profile').onchange=paint;
    field('full').onchange=paint;
    for(const b of dialog.querySelectorAll('[data-source]'))b.onclick=()=>{
      draft=b.dataset.source;
      if(draft==='line'&&readCards().cards?.length>3)return setCards(readCards().cards.slice(0,3));
      paint();
    };
    $('pick-board').onclick=()=>mode==='line'?choose(3,true):choose();
    $('pick-line').onclick=()=>choose(3,true);
    $('board-cards').onclick=e=>{
      const card=e.target.closest('[data-card]')?.dataset.card;
      if(!card)return;
      const {cards=[]}=readCards();
      setCards(cards.includes(card)?cards.filter(c=>c!==card):cards.concat(card));
    };
    $('board-fill').onclick=()=>{
      const {cards=[]}=readCards();
      setCards(randomBoard(draft==='line'?3:Math.max(target,cards.length+1),cards));
    };
    $('board-clear').onclick=()=>setCards([]);
    $('board-cancel').onclick=()=>dialog.close();
    dialog.addEventListener('close',()=>{
      if(awaitingLine){
        awaitingLine=false;
        next();
      }
    });
    $('board-apply').onclick=()=>{
      const {cards}=readCards();
      if(draft==='fixed'&&(!cards||cards.length<3))return;
      mode=draft;profile=$('profile').value;
      if(mode==='fixed'||mode==='line')fixed=cards;
      if(mode==='line'){
        route=lineInputs().values;menus=draftMenus();
        fullRoute=workstation&&field('full').checked;advanced=false;
      }
      street=mode==='line'?3:mode==='fixed'?cards.length:target;
      awaitingLine=false;
      dialog.close();
      updatePicker();
      next(null,null,{route:mode==='line'&&fullRoute});
    };
    function deckIndex(){
      if(mode==='preset')return String(pick(boards.map((_,i)=>i).filter(i=>i!==last)));
      const selected=mode==='fixed'||mode==='line'&&fixed.length;
      const board=selected?fixed:randomBoard(street);
      if(!selected&&board.join('')===current.join('')){
        // Do not immediately repeat a board, even under a fixed test RNG.
        board[street-1]=pick(pack.filter(c=>!current.includes(c)));
      }
      if(mode==='line')return (fullRoute?'b2-':'b1-')+route.join('-')+'-'+board.join('')+menuKey(menus);
      return 'g1'+profile+board.join('');
    }
    function status(message){
      $('persistence').textContent=message||(username===null?'保存在此浏览器':'按账号保存在此浏览器');
    }
    function save(){
      try{localStorage.setItem(frequency?frequencySlot:slot,JSON.stringify(active().snapshot()));status();}
      catch{status('保存失败，仅保留当前页面的记录');}
      stats();
    }
    function load(){
      const old=$('previous-stats');
      old.hidden=true;
      try{
        // Historic aggregate totals cannot be regraded from question IDs.
        // Preserve a separate, read-only report and carry over its review queue.
        const previous=JSON.parse(localStorage.getItem(previousSlot));
        if(previous){
          const legacy=createSession();
          legacy.restore(previous);
          old.hidden=false;
          old.querySelector('div').innerHTML=legacy.report();
        }
        session.restore(JSON.parse(localStorage.getItem(slot)),previous?.missed);
        status();
      }
      catch{status('无法读取本地记录');}
      try{mixSession.restore(JSON.parse(localStorage.getItem(frequencySlot)));}
      catch{status('无法读取本地频率记录');}
      stats();
    }
    window.addEventListener('storage',event=>{
      if(event.key===slot||event.key===previousSlot||event.key===frequencySlot||event.key===null)load();
    });
    function stats(){
      $('session-stats').innerHTML=active().report();
      const queue=frequency&&mixSession.missed.size?mixSession:session;
      $('mistakes').textContent=(queue===mixSession?'频率复练':frequency?'行动错题':'错题复练')+' · '+queue.missed.size;
      $('mistakes').disabled=!queue.missed.size;
      $('review-order').hidden=queue.missed.size<2||!queue.reviewLosses.size;
      trainerPack.refreshReviews();
      summary.hidden=false;
    }
    function setExercise(mix){
      frequency=mix;
      const url=new URL(location.href);
      if(mix)url.searchParams.set('mode','frequency');
      else url.searchParams.delete('mode');
      history.replaceState(null,'',url);
      stats();
    }
    // Hold only catalog rows and first-answer measurements. In particular,
    // a long rotation must not pin every solution in the projection cache.
    function setProgress(){
      const {rows,answers,index}=practiceSet;
      const done=answers.length;
      $('set-counter').textContent=(frequency?'分配频率':'选择行动')+' · '+(index+1)+' / '+rows.length;
      $('set-meter').max=rows.length;
      $('set-meter').value=done;
      $('set-report').textContent=done===rows.length?'本组成绩':'成绩与退出';
    }
    function startSet(selection,mix,count=0,settings=null){
      if(!selection.length||busy)return;
      const rows=selection.slice();
      for(let i=rows.length-1;i>0;i--){
        const j=Math.floor(Math.random()*(i+1));
        [rows[i],rows[j]]=[rows[j],rows[i]];
      }
      if(count>0&&count<rows.length)rows.length=count;
      practiceSet={rows,answers:[],index:0,settings};
      awaitingLibrary=false;
      shelf.close();
      $('set-dialog').close();
      $('set-progress').hidden=false;
      $('trainer').classList.add('in-set');
      setExercise(mix);
      loadSetRow();
    }
    function loadSetRow(){
      if(!practiceSet||busy)return;
      const {rows,index}=practiceSet;
      const row=rows[index];
      selectLine(entryDetails(row),row.board);
      setProgress();
      next(null,row.line,{entry:row,inSet:true});
    }
    function gradeSet(q,g){
      const {answers,index}=practiceSet;
      if(answers.length!==index)return;
      // Store only the first response at the original node. Retries and later
      // streets may redraw the table, but must not replace the initial EVs.
      const {n,c,context,doc:{request}}=q;
      const paid=request.stack-context.left[n.actor],otherPaid=request.stack-context.left[other(n.actor)];
      if(paid<0||otherPaid<paid||paid+otherPaid+request.pot!==n.pot)throw Error('无法核对首答的底池。');
      const original=decision(q,g),{line}=original;
      const path=context.route.map(({p,index})=>p.actor+':'+p.actions[index].label);
      const tree=practiceSet.rows[index].line.replace('-'+n.board.join('')+'-','-*-');
      const compare=JSON.stringify([tree,c.combo,n.actor,n.pot,path,n.actions.map(a=>a.label)]);
      answers.push({id:key(q),compare,original,steps:[],uncertain:q.openStudy||g.uncertain,missed:!q.openStudy&&g.missed,ratio:g.ratio,deviation:g.deviation,
        hand:c.combo,actor:q.origin.pre.positions[n.actor],pot:n.pot,loss:g.loss,choice:g.chosen,line,
        reason:q.openStudy?'已在翻牌对比中看过本题答案，仅作明牌复习。':g.uncertain?(qualityReason(g)||'此处策略不够稳定，仅对比当前解中的行动价值。'):'',
        mine:line.reduce((v,r)=>v+r.ev*r.played,0)});
      setProgress();
    }
    // Only compare hands the player has finished. In particular, don't
    // hint at the answer on another board in a partially completed set.
    function compareFirst(list,rows,answers){
      if(answers.length!==rows.length||answers.length<2||answers.some(a=>a.skipped))return;
      const first=answers[0];
      if(first.line[0].label!=='过牌'||!answers.every(a=>a.compare===first.compare))return;
      const card=document.createElement('section');
      card.className='pr-flop-change';
      const title=document.createElement('strong'),choice=document.createElement('select');
      title.innerHTML=parts(first.hand).map(inlineCard).join(' ')+'　换个翻牌呢？';
      choice.setAttribute('aria-label','与过牌比较的行动');
      first.line.forEach(({label},i)=>{if(i)choice.add(new Option(label,i));});
      const body=document.createElement('div');
      const render=()=>{
        const ix=Number(choice.value);
        const lines=answers.map((a,i)=>({board:rows[i].board,delta:a.line[ix].ev-a.line[0].ev,
          share:a.line[ix].frequency,uncertain:a.uncertain}));
        lines.sort((a,b)=>b.delta-a.delta);
        body.innerHTML='<div><span>翻牌</span><span>'+esc(first.line[ix].label)+'</span><span>比过牌多赚</span></div>'+
          lines.map(({board,delta,share,uncertain})=>
            '<div data-flop-change="'+board.join('')+'"><span>'+board.map(inlineCard).join(' ')+'</span><span>'+
            pct(share)+'</span><b class="'+(delta<0?'negative':'')+'">'+(delta>=.00005?'+':'')+number(delta)+
            (uncertain?' *':'')+'</b></div>').join('');
        const note=document.createElement('small');
        note.textContent='显示求解器的下注频率和 EV 差（筹码）。负值表示过牌收益更高。'+
          (lines.some(x=>x.uncertain)?' * 仅供比较。':'');
        body.append(note);
      };
      choice.onchange=render;
      card.append(title);
      if(choice.length>1)card.append(choice);
      render();
      card.append(body);
      list.append(card);
    }
    function recapSet(rows,answers){
      const list=$('set-hands');
      list.replaceChildren();
      const ready=answers.map((a,i)=>({...a,i})).filter(a=>!a.skipped);
      if(!ready.length)return;
      compareFirst(list,rows,answers);
      const byLoss=ready.filter(a=>!a.uncertain).sort((a,b)=>b.ratio-a.ratio);
      const greatest=byLoss[0];
      const head=document.createElement('div');
      head.className='pr-first-title';
      head.innerHTML='<strong>逐步复盘</strong><small>此刻 EV · 筹码</small>';
      list.append(head);
      // Do not rank ungraded spots as mistakes. Bring the most costly
      // measured decision to the player's attention, in units of its own pot.
      for(const first of ready){
        const row=rows[first.i];
        for(const [step,decision] of [first.original,...first.steps].entries()){
          const {line,hand,actor,pot,uncertain,mix,note,board}=decision;
          const mine=line.reduce((sum,r)=>sum+r.played*r.ev,0);
          const loss=Math.max(0,Math.max(...line.map(r=>r.ev))-mine);
          const queued=!step&&first.missed&&active().missed.has(first.id)&&
            (!frequency||mixSession.packRefs.get(first.id)===row.entry);
          const verdict=uncertain?'仅供比较':loss<1e-8?'最高 EV':'损失 '+number(loss)+' · '+pct(loss/pot);
          const details=document.createElement('details');
          const prefix=step?streets[board.length]+' · 续练':(first.i+1)+'. '+actor;
          const summary='<summary><span><b>'+prefix+'　'+hand.map(inlineCard).join(' ')+'</b>'+
            '<span>'+board.map(inlineCard).join(' ')+'</span></span><span><b>'+verdict+'</b></span>'+
            window.PokerDecisions.pair(decision)+'</summary>';
          const cells=line.map(item=>
            '<div class="pr-first-row'+(item.played?' played':'')+(item.loss<1e-8?' best':'')+'"><span>'+esc(item.label)+
            '</span><span>'+(mix?pct(item.played):item.played?'✓':'')+'</span><span>'+pct(item.frequency)+
            '</span><b>'+number(item.ev)+'</b></div>').join('');
          if(step)details.dataset.setContinuation=first.i+'-'+step;
          else details.dataset.setAnswer=first.i;
          details.className='pr-first-answer'+(!uncertain&&loss/pot>tolerance?' costly':'');
          details.innerHTML=summary+'<div class="pr-first-row heading"><span>行动</span><span>你的</span><span>策略</span><span>EV</span></div>'+
            cells+'<small>底池 '+pot+' · 策略 EV '+number(window.PokerDecisions.policy(line))+(mix?' · 频率偏差 '+points(line.reduce((x,r)=>x+Math.abs(r.played-r.frequency),0)/2):'')+'</small>'+
            (note?'<small>'+esc(note)+'</small>':'');
          if(!step&&(ready.length===1||first===greatest&&first.ratio>tolerance))details.open=true;
          const redo=document.createElement('button');
          if(queued){
            redo.dataset.queue=first.i;
            redo.textContent=frequency?'重新分配频率':'错题复练';
            redo.onclick=()=>{
              if(!active().missed.has(first.id))return;
              exitSet();
              selectLine(entryDetails(row),row.board);
              next(first.id,row.line,{entry:row});
            };
          }else{
            redo.dataset.setRepeat=step;
            redo.textContent='重练这一步';
            redo.onclick=()=>recent.drill(decision);
          }
          details.append(redo);
          list.append(details);
        }
      }
    }
    function nextSetRow(){
      if(!practiceSet||busy)return;
      const {answers,rows,index}=practiceSet;
      if(answers.length!==index+1)return;
      if(index+1===rows.length)return setReport();
      practiceSet.index++;
      loadSetRow();
    }
    function exitSet(){
      $('set-dialog').close();
      $('set-progress').hidden=true;
      $('trainer').classList.remove('in-set');
      practiceSet=null;
      $('set-hands').replaceChildren();
      displayed=activeLine=currentOrigin=null;
      $('session-board').hidden=$('preparing').hidden=true;
      $('question').replaceChildren();
      $('feedback').replaceChildren();
      $('feedback').onclick=null;
      mode='preset';advanced=false;street=3;
      updatePicker();
    }
    function setReport(){
      if(!practiceSet||busy)return;
      const {rows,answers}=practiceSet;
      const answered=answers.filter(a=>!a.skipped);
      const scored=answered.filter(a=>!a.uncertain);
      const skipped=answers.length-answered.length;
      const complete=answers.length===rows.length;
      const mean=field=>scored.reduce((total,a)=>total+a[field],0)/scored.length;
      const hits=scored.filter(a=>!a.missed).length;
      $('set-title').textContent=complete?'本组结束':'本组进度';
      $('set-tally').textContent='已答 '+answered.length+' / '+rows.length+' 题 · 计分 '+scored.length+' 题'+
        (answered.length>scored.length?' · 仅供比较 '+(answered.length-scored.length)+' 题':'')+
        (skipped?' · 跳过 '+skipped+' 题':'');
      $('set-metrics').innerHTML=`<div>${frequency?'平均频率偏差':'可接受首答'}
        <b data-set-score>${!scored.length?'—':frequency?number(100*mean('deviation'),2)+' <span>个百分点</span>':hits+' / '+scored.length}</b></div>
        <div>平均损失占底池<b data-set-loss>${scored.length?pct(mean('ratio')):'—'}</b></div>`;
      recapSet(rows,answers);
      $('set-again').textContent=complete?(frequency&&practiceSet.settings?'重新抽题':'再练一轮'):'继续本组';
      $('set-again').onclick=()=>complete?startSet(rows,frequency,0,practiceSet.settings):$('set-dialog').close();
      $('set-leave').textContent=practiceSet.settings?'回专项训练':'结束并回题库';
      $('set-dialog').showModal();
      $('set-dialog').scrollTop=0;
    }
    $('set-start').onclick=()=>startSet(checkedRows(),$('set-mode').value==='frequency',+$('set-size').value);
    $('set-close').onclick=()=>$('set-dialog').close();
    $('set-report').onclick=setReport;
    $('set-leave').onclick=()=>{
      const fromPack=!!practiceSet.settings;
      exitSet();
      if(fromPack){awaitingPack=true;return openPack();}
      awaitingLibrary=true;
      showLibrary();
    };
    function show(q,review=false,continued=false){
      $('session-board').hidden=false;
      $('preparing').hidden=true;
      $('preparing').replaceChildren();
      const [s,difficulty,index]=q.deck.split('/');
      street=+s;advanced=difficulty==='advanced';
      activeLine=q.origin?.pre;
      currentOrigin=q.origin;
      showOrigin();
      last=index.startsWith('g1')||activeLine?-1:+index;
      current=q.doc.request.board.slice();
      if(review){
        mode=activeLine?'line':last<0?'fixed':'preset';
        if(activeLine){
          fixed=current.slice();route=activeLine.values.slice();
          fullRoute=activeLine.exact;menus=activeLine.menus;
        }
        else if(last<0){fixed=current.slice();profile=index[2];}
        $('entry').value='any';
      }
      updatePicker();
      highlightStreet(street);
      $('difficulty').value=advanced?'advanced':'basic';
      displayed={mode,route,menus,fullRoute,fixed,activeLine,currentOrigin,street,advanced,current};
      const title=q.replaying?'本手重练 · 不计分':continued?'同一手 · 继续决策':practiceSet?(practiceSet.settings?'专项 ':'题组 ')+(practiceSet.index+1)+' / '+practiceSet.rows.length:
        review?(frequency?'频率复练 · 不重复计分':session.changed(q)?'错题复练 · 求解已更新':'错题复练'):activeLine?'翻前路线':advanced?'进阶':'基础';
      const switchMode=(mix,answered)=>{
        if(busy)return;
        const fresh=!answered&&!review&&!continued&&!session.attempted.has(key(q))&&!mixSession.attempted.has(key(q));
        setExercise(mix);
        // A mode change may reuse a still-blind question, never an answer.
        if(fresh)show(q);
        else next();
      };
      const useLine=cards=>{
        if(busy)return;
        choose(3,true);
        setCards(cards);
      };
      const setOptions=practiceSet?{
        graded:continued?null:gradeSet,next:nextSetRow,switchMode:null,
        changed:()=>{
          if(!continued||!q.origin?.packRow)save();
          const finished=practiceSet.answers.length===practiceSet.rows.length;
          $('next').toggleAttribute('data-finish',finished);
          $('next').textContent=finished?'本组成绩':'下一题';
        }
      }:{};
      const fromPack=!!q.origin?.packRow;
      present({...q,review,followUp:!!q.replaying||fromPack&&continued,openStudy:viewed.has(key(q))},active(),{title,watchViews,checkViews,changed:save,next:fromPack?openPack:()=>next(),advance,
        review:inspect,scroll:true,frequency,switchMode:fromPack||q.replaying?null:switchMode,useLine,replayStep,
        answered:(spot,g)=>{
          const answer=decision(spot,g);
          answer.sample=!spot.review&&!spot.followUp&&!active().attempted.has(answer.id);
          answer.group=spot.doc.result.lock_count||spot.doc.request.locks?.length?'locked':
            answer.price>0?'facing':'free';
          recent.remember(answer);
          if(practiceSet&&continued)practiceSet.answers[practiceSet.index]?.steps?.push(answer);
        },
        compareStreet:q.origin?.entry||q.origin?.streetPack||q.origin?.checkpoint?spot=>inspect(spot,true):null,...setOptions});
      stats();
    }
    function needsRebuild(q){
      if(!q.origin?.deleted||q.origin.id)return false;
      const button=document.createElement('button');
      button.className='plain';
      button.textContent='重新计算';
      button.onclick=()=>rebuild(q.origin.pre);
      $('pr-alert').replaceChildren('本题存档已删除，继续到下一街前需要重新计算。',button);
      return true;
    }
    function replayStep(spot){
      if(!busy)show(spot,false,true);
    }
    async function advance(q,state){
      if(busy||needsRebuild(q))return;
      busy=true;
      toolbar.inert=summary.inert=$('feedback').inert=true;
      $('question').inert=true;
      const btn=$('advance'),original=btn.textContent;
      btn.textContent='进行中…';
      $('pr-alert').textContent='';
      $('question').classList.add('pr-playing');
      if($('question').getBoundingClientRect().top<0)$('question').scrollIntoView({block:'start'});
      try{
        const result=await play(q,state,step=>{btn.textContent=readMessage(step)+'…';});
        if(result.spot)show({...result.spot,pastSteps:state.steps,replaying:!!q.replaying},false,true);
        else{
          $('pr-finish').textContent=result.end;
          handReview(state,replayStep);
          btn.remove();
          $('next').classList.add('primary');
        }
      }catch(e){
        $('pr-alert').textContent=e.message;
        btn.textContent=state.pending?'重试读取'+streets[state.board.length]:original;
      }finally{
        $('question').classList.remove('pr-playing');
        toolbar.inert=summary.inert=$('feedback').inert=$('question').inert=busy=false;
      }
    }
    async function next(repeat=null,reuse=null,options={}){
      if(busy)return;
      busy=true;
      toolbar.inert=true;summary.inert=true;
      const loading=$('preparing');
      const previous=!$('session-board').hidden&&displayed;
      activeLine=null;
      currentOrigin=null;
      let restoring=!!options.entry;
      $('session-board').hidden=true;
      loading.hidden=false;
      try{

        // Preserve the original 70-chip flop presets when reopening older misses.
        const parts=repeat?repeat.split('/').slice(0,3):[street,advanced?'advanced':street===3?'deep':'basic',reuse??deckIndex()];
        // Keep the requested starting street selected while deriving ranges
        // or waiting for a job, including retries and saved exercises.
        highlightStreet(+parts[0]);
        reuse=parts[2];
        const [, , ,nodeId,combo,extra]=repeat?.split('/')||[];
        const runout=extra?.match(/../g)||[];
        const ref=repeat&&!options.force&&active().packRefs.get(repeat);
        if(repeat&&frequency&&(!ref||runout.length||options.entry&&options.entry.entry!==ref))
          throw Error('无法核对原频率题的存档。');
        if(options.entry?.source==='pack'||ref){
          restoring=true;
          const row=options.entry?.source==='pack'?options.entry:await packedRecord(ref,reuse);
          return await preparePack(row,repeat,runout,loading);
        }
        // A review id includes the exact board, book release, stack, blind
        // and street menus. Only an exact hit can skip deriving the ranges.
        const remembered=repeat&&!options.force&&cache.get(parts.join('/'));
        if(remembered)activeLine=remembered.game.origin.pre;
        else if(/^b[12]-/.test(reuse)){
          loading.textContent='正在按翻前行动推导双方范围…';
          activeLine=await deriveLine(reuse);
          parts[2]=activeLine.index;
          if(activeLine.exact)await capabilities;
          if(activeLine.exact&&!workstation)throw Error('原题使用完整范围，请用本机工作站模式打开练习。');
        }
        const id=parts.join('/');
        let selected=options.force?null:cache.get(id);
        if(options.entry&&selected?.game.origin.entry?.entry!==options.entry.entry)selected=null;
        if(options.route&&libraryEnabled&&selected&&!selected.game.origin.entry&&matching(activeLine.index))
          selected=null;
        let entryToOpen=options.entry||selected?.game.origin.entry;
        const original=selected?.game.doc;
        if(selected&&(original.request.export_runout||[]).join('')!==runout.join('')){
          const {origin}=selected.game;
          loading.textContent='正在读取原题的发牌路径…';
          restoring=!!origin.libraryEnabled;
          const doc=await projection(selected.game,runout,step=>{loading.textContent=readMessage(step)+'…';});
          if(doc){
            selected=buildDeck({doc,origin},id);
            // Keep only one projection per cached game. Prefer the root
            // for subsequent hands, never deal from a review's future board.
            if(!extra)cache.set(id,selected);
          }else selected=null;
        }
        if(!selected){
          if(activeLine?.exact&&!options.force&&(libraryEnabled||libraryFailure)){
            restoring=true;
            loading.textContent='正在查找匹配的完整范围题目…';
            if(!entryToOpen){
              await refreshLibrary();
              entryToOpen=matching(activeLine.index);
            }
            if(entryToOpen&&entryToOpen.line!==activeLine.index)
              throw Error('原题路线与当前策略库不一致。');
            if(!entryToOpen&&(repeat||original||previous?.currentOrigin?.deleted&&
               previous.activeLine?.index===activeLine.index&&!options.route))
              throw Error('没有找到这道题的完整范围存档。');
            restoring=!!entryToOpen;
          }
          // A retired server handle is recoverable. Restore the original
          // game, not a new subgame starting on the later public board.
          const config=original&&!entryToOpen?{...original.request,export_runout:runout}:
            activeLine?trainingRequest(activeLine):request(+parts[0],parts[1]==='advanced',parts[2]);
          if(+parts[0]===3&&parts[1]==='basic')config.stack=70;
          if(extra)config.export_runout=runout;
          $('session-board').hidden=true;
          loading.hidden=false;
          let message=activeLine?'按翻前范围求解三街 · '+config.oop.length+' / '+config.ip.length+' 个组合':'正在求解'+streets[parts[0]]+'局面';
          if(entryToOpen)message='正在从本机题库读取 '+entryToOpen.iterations+' 轮策略';
          else if(activeLine?.menus.length){
            loading.textContent='正在核对分街下注树和计算预算…';
            const plan=await checkPlan(config,highMemory);
            message+=' · '+plan.node_count.toLocaleString('en-US')+' 节点';
          }
          loading.textContent=message+'…';
          const info=document.createElement('div');
          const bar=document.createElement('progress');
          bar.setAttribute('aria-label','求解进度');
          const stop=document.createElement('button');
          stop.id='stop-solve';
          stop.textContent=entryToOpen?'取消读取':'取消计算';
          const issue=document.createElement('small');
          const solved=await solve(config,state=>{
            if(state.reading||state.slice){
              message=readMessage(state);
              if(!info.isConnected)loading.textContent=message+'…';
            }else{
              info.textContent=message+' · '+state.current+' / '+state.total+' 轮';
              bar.value=state.current/(state.total||1);
            }
          },id=>{
            info.textContent=message+'…';
            if(activeLine)loading.replaceChildren(info,bar,stop,issue);
            else loading.replaceChildren(info,bar);
            stop.onclick=async()=>{
              stop.disabled=true;
              try{
                const result=await fetch('/api/jobs/'+encodeURIComponent(id),{method:'DELETE'});
                if(!result.ok)throw Error('取消失败，请重试。');
              }catch(e){stop.disabled=false;issue.textContent=e.message;}
            };
          },entryToOpen);
          const {doc}=solved;
          if(activeLine)solved.origin.pre=activeLine;
          solved.origin.libraryEnabled=libraryEnabled&&activeLine?.exact;
          if(original)checkProjection(original,doc,runout);
          if(doc.result.nodes[0].board.join('')!==config.board.join('')||doc.result.nodes[0].pot!==config.pot)
            throw Error('求解结果与预设局面不符。');
          selected=buildDeck(solved,id);
          cache.set(id,selected);
          if(cache.size>10)cache.delete(cache.keys().next().value);
        }
        const {game}=selected;
        if(repeat){
          const n=game.doc.result.nodes.find(n=>source(n)===+nodeId);
          const c=n?.combos.find(c=>c.combo===combo&&eligible(c));
          const spot={...game,n,c};
          if(!c||key(spot)!==repeat){
            if(game.origin.libraryEnabled){
              restoring=true;
              throw Error('无法根据题库中的求解结果核对原手牌或决策节点。');
            }
            session.missed.delete(repeat);session.reviewLosses.delete(repeat);save();
            loading.textContent='原题的节点或手牌已不可用，已从错题列表移除。';
            const button=document.createElement('button');
            button.textContent='继续练习';
            button.onclick=()=>next();
            loading.append(button);
            return;
          }
          show(spot,true);
          return;
        }
        const entry=options.inSet?'any':$('entry').value;
        const match=({n})=>entry==='any'||(entry==='first'?n.id===0:entry==='last'?n.actor==='ip':n.actions.some(fold));
        let pool=selected.pool.filter(match);
        if(!pool.length)pool=selected.rare.filter(match);
        if(!pool.length)throw Error('当前局面没有足够常见的对应决策，请切换起始条件。');
        // Prefer scoreable decisions, independent of their best action. Never
        // substitute another spot when resuming, drilling a lab node or playing
        // the same hand. If all are unsuitable, still teach with actual EVs.
        const scoreable=pool.filter(q=>{
          q.scoreable??=!assessment({...q,context:trace(q.doc,q.n,q.links)}).uncertain;
          return q.scoreable;
        });
        if(scoreable.length)pool=scoreable;
        const fresh=pool.filter(q=>!viewed.has(key(q))&&!active().attempted.has(key(q)));
        let available=fresh.length?fresh:pool;
        if(frequency){
          const blind=available.filter(q=>!session.attempted.has(key(q)));
          if(blind.length)available=blind;
          // Include both near-pure and mixed solutions without announcing
          // which type the current hand is. Never hide an action or size.
          const multi=available.filter(q=>q.n.actions.length>=3);
          if(multi.length)available=multi;
          const mixes=available.filter(q=>q.c.strategy.filter(v=>v>=.01).length>1);
          if(mixes.length&&Math.random()<.65)available=mixes;
        }
        // For book sessions sample by action path mass and conditional reach,
        // accounting for available combinations left in the current rotation.
        if(game.origin.pre){
          const mass=new Map();
          const reaches=n=>{
            if(n.id===0)return 1;
            if(!mass.has(n.id)){
              const parent=game.doc.result.nodes[game.links.get(n.id).id];
              const index=parent.actions.findIndex(a=>a.child===n.id);
              mass.set(n.id,reaches(parent)*parent.combos.reduce((m,c)=>m+c.reach*c.strategy[index],0));
            }
            return mass.get(n.id);
          };
          show(available[weighted(available.map(({n,c})=>reaches(n)*c.reach))]);
        }else{
          // Sample the position first so deep raise branches do not dominate.
          const node=pick([...new Set(available.map(q=>q.n.id))]);
          show(pick(available.filter(q=>q.n.id===node)));
        }
      }catch(e){
        $('session-board').hidden=true;
        loading.hidden=false;
        const failedLine=activeLine;
        const why=document.createElement('div');
        why.className='pr-failure';
        why.textContent=e.message+(restoring?(repeat?' 错题已保留，未重新计算。':' 未重新计算。'):'');
        loading.replaceChildren(why);
        if(options.inSet){
          const retry=document.createElement('button'),skip=document.createElement('button');
          retry.textContent='重试读取';retry.onclick=loadSetRow;
          skip.textContent='跳过本题';skip.onclick=()=>{
            if(practiceSet.answers.length===practiceSet.index)practiceSet.answers.push({skipped:true});
            loading.replaceChildren('已跳过本题。请查看本组成绩。');
            setProgress();
            nextSetRow();
          };
          loading.append(retry,skip);
          return;
        }
        if(options.entry?.source==='pack'||(repeat&&(frequency||active().packRefs.has(repeat)))){
          const retry=document.createElement('button');
          retry.textContent='重试读取';
          retry.onclick=()=>next(repeat,reuse,options);
          const select=document.createElement('button');
          select.textContent='回专项训练';
          select.onclick=()=>{awaitingPack=true;openPack();};
          loading.append(retry,select);
          return;
        }
        if(activeLine||mode==='line'){
          const edit=document.createElement('button');
          edit.id='edit-line';edit.className='primary';
          edit.textContent='修改路线和下注';
          edit.onclick=()=>{
            if(failedLine){
              route=failedLine.values.slice();menus=failedLine.menus;
              mode='line';fullRoute=failedLine.exact;fixed=failedLine.request.board.slice();
            }
            choose(3,true);
          };
          loading.append(edit);
        }
        const button=document.createElement('button');
        button.textContent=restoring?'重试读取':'重新求解';
        button.onclick=()=>options.entry&&!repeat?savedLine(options.entry):next(repeat,reuse,options);
        loading.append(button);
        if(restoring&&activeLine?.exact){
          const calculate=document.createElement('button');
          calculate.id='library-build-again';calculate.textContent='重新计算';
          calculate.onclick=()=>rebuild(failedLine,repeat);
          loading.append(calculate);
        }
        if(restoring&&previous){
          ({mode,route,menus,fullRoute,fixed,activeLine,currentOrigin,street,advanced,current}=previous);
          $('session-board').hidden=false;
          $('difficulty').value=advanced?'advanced':'basic';
          updatePicker();highlightStreet(street);showOrigin();
        }else if(activeLine)loading.insertAdjacentHTML('beforeend',fullLink());
      }finally{
        toolbar.inert=false;summary.inert=false;busy=false;
      }
    }
    for(const b of document.querySelectorAll('[data-street]'))b.onclick=()=>{
      if(+b.dataset.street===street&&b.getAttribute('aria-pressed')==='true')return;
      if(mode==='fixed'||mode==='line')return choose(+b.dataset.street);
      street=+b.dataset.street;
      next();
    };
    $('entry').onchange=()=>next();
    $('difficulty').onchange=e=>{advanced=e.target.value==='advanced';next();};
    $('mistakes').onclick=()=>{
      const queue=frequency&&mixSession.missed.size?mixSession:session;
      const ids=[...queue.missed.keys()];
      if(!ids.length)return;
      // A lab disclosure may arrive in another tab after the menu was rendered.
      // Prefer blind, gradable repeats, preserving ordinary access to all reviews.
      loadViews();
      const priority=$('review-order').value==='loss';
      const blind=priority?ids.filter(id=>!viewed.has(id)):[];
      const candidates=blind.length?blind:ids;
      const loss=id=>queue.reviewLosses.get(id)??0;
      const id=priority?candidates.reduce((a,b)=>loss(b)>loss(a)?b:a):
        queue===mixSession?candidates[0]:pick(candidates);
      if(queue===mixSession)return next(id);
      const q=session.missed.get(id);
      if(frequency)setExercise(false);
      if(q)show(q,true);
      else if(id)next(id);
    };
    const confirm=$('restart-dialog');
    $('restart').onclick=()=>{confirm.returnValue='';confirm.showModal();};
    confirm.onclose=()=>{
      if(confirm.returnValue!=='clear')return;
      viewed.clear();recent.clear();
      try{localStorage.removeItem(slot);localStorage.removeItem(previousSlot);localStorage.removeItem(frequencySlot);localStorage.removeItem(routeSlot);localStorage.removeItem(exposureSlot);status();}
      catch{status('本地记录清空失败');}
      $('previous-stats').hidden=true;
      session.restore(null);mixSession.restore(null);stats();next();
    };
    const capabilities=fetch('/api/health',{cache:'no-store'}).then(response=>response.json()).then(async data=>{
      workstation=data.workstation===true;
      highMemory=workstation&&data.high_memory===true;
      $('full-setting').hidden=!workstation;
      if(dialog.open)paint();
      if(workstation){
        try{await refreshLibrary();}
        catch(e){if(e.status!==404)libraryFailure=e.message;}
      }
    }).catch(()=>{});
    load();
    if(awaitingLibrary){
      await capabilities;
      if(libraryEnabled){
        $('preparing').hidden=true;
        return showLibrary(false);
      }
      awaitingLibrary=false;
      awaitingPack=true;
    }
    if(awaitingPack){
      $('preparing').hidden=true;
      return openPack();
    }
    if(awaitingLine){
      history.replaceState(null,'','/practice');
      $('preparing').hidden=true;
      choose(3,true);
    }else next();
  }

  function recordStreetViews(deck,user,rows){
    if(!rows.length)return true;
    if(window.riverAccount.username!==user)return false;
    const slot='pokerlab.practice.views.v1.'+(user===null?'local':'account.'+user);
    try{
      const previous=JSON.parse(localStorage.getItem(slot)||'[]');
      const viewed=new Set(previous);
      for(const {n,exposed} of rows)viewed.add(key({deck,n,c:exposed}));
      if(previous.length!==viewed.size)localStorage.setItem(slot,JSON.stringify([...viewed]));
      return true;
    }catch{return false;}
  }
  window.riverPractice={eligible,assessment,grade,qualityReason,riverDetails,validateRiver,validateResponse,responseFor,tolerance,reversal,compareContinuation,marginNote,boundaryNote,inLab,closeDrill,receive,trace,seats,sampleSummary,recordStreetViews,
    archive:{bindEntry,projection,openSaved,readMessage,bundled,streetPack,readFlop}};
  if($('trainer'))trainer();
})();
