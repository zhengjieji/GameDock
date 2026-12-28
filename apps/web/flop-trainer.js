'use strict';
// Only the real exported flop nodes and unblocked live combinations are
// eligible. Catalog metadata never contains frequencies, EV or hole cards.
(() => {
  const scenes=[
    ['any','综合练习','随机练习不同位置和下注局面。'],
    ['cbet','持续下注','翻前最后加注的是你。翻牌还没人下注，过牌还是持续下注（C-bet）？'],
    ['face','面对持续下注','对手翻前最后加注，翻牌又率先下注。现在轮到你。'],
    ['raised','面对加注','对手刚刚加注，包括过牌加注。'],
    ['oop','先手 OOP','先手决策，包括应对下注和加注。'],
    ['ip','后手 IP','后手决策，包括对手过牌和下注后的选择。']
  ];
  const hands=[
    ['any','不限手牌'],['exact','指定起手牌'],['top','顶对'],['over','超对'],
    ['pair','一对（含公共对子）'],['strong','两对及以上'],['high','高牌'],
    ['draw','同花或顺子听牌'],['flush','同花听牌'],['straight','顺子听牌']
  ];
  const fields=[
    ['players','桌上人数'],['stakes','大小盲与前注'],['buyin','买入'],
    ['position','我的位置'],['suits','翻牌花色'],['pair','翻牌对子'],
    ['line','翻前行动'],['menu','下注尺度']
  ];
  const ranks='AKQJT98765432';
  const types=[...ranks].flatMap((a,i)=>[...ranks].map((b,j)=>i===j?a+b:i<j?a+b+'s':b+a+'o'));
  const glyph={s:'♠',h:'♥',d:'♦',c:'♣'};
  const suits=Object.keys(glyph);
  const canonical=new Map();
  const combinations=new Map(types.map(type=>{
    const [a,b,kind]=type,pairs=[];
    for(const [i,x] of suits.entries())for(const [j,y] of suits.entries()){
      if(a===b?i>=j:(kind==='s')!==(x===y))continue;
      const hand=a+x+b+y;
      pairs.push(hand);
      canonical.set(hand,hand);
      canonical.set(b+y+a+x,hand);
    }
    return [type,pairs];
  }));
  const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const code=cards=>cards.slice().sort().join('');
  // Same identity as the comparison report. Keep the book version and
  // every street's menu, even when two entries share a short display name.
  const family=row=>[row.line.replace('-'+row.board.join('')+'-','-*-'),row.pot,row.stack].join('/');
  const points=text=>text.normalize('NFKC').toUpperCase().replace(/10/g,'T').replace(/[\s,，-]/g,'');
  const rankKey=text=>[...text].sort().join('');
  const face=board=>board.map(([r,s])=>(r==='T'?'10':r)+glyph[s]).join(' ');
  const opening=s=>/^(Bet|All-in) \d+$/.test(s);
  const raise=s=>/^Raise to \d+$/.test(s);
  function positions(pre){
    const [players,opener,defender,,,,,,three]=pre.values;
    const order=i=>players===2?1-i:(i+2)%players;
    const oopFirst=order(opener)<order(defender);
    const labels=pre.names||window.riverPractice.seats(players);
    const oop=labels[oopFirst?opener:defender],ip=labels[oopFirst?defender:opener];
    if(pre.positions&&(pre.positions.oop!==oop||pre.positions.ip!==ip))
      throw Error('无法核对这份存档的翻牌位置。');
    return {oop,ip,raiser:labels[three?defender:opener]===oop?'oop':'ip'};
  }
  function sceneMatches({scene,position},seats,actor,path){
    if(position!=='any'&&position!==seats[actor])return false;
    if(scene==='any'||scene===actor)return true;
    if(scene==='raised')return raise(path.at(-1))||
      (path.length>1&&/^All-in /.test(path.at(-1))&&path.slice(0,-1).some(a=>opening(a)||raise(a)));
    const before=seats.raiser==='oop'?0:1;
    if(before&&path[0]!=='Check')return false;
    if(scene==='cbet')return actor===seats.raiser&&path.length===before;
    if(scene==='face')return actor!==seats.raiser&&path.length===before+1&&opening(path[before]);
    return false;
  }
  // With exactly three public cards, all five cards determine the made
  // hand. A draw is one card away; an ace can be high or part of A2345.
  function tags(board,combo){
    const first=combo.slice(0,2),second=combo.slice(2),pocket=[first,second];
    const a=ranks.indexOf(first[0]),b=ranks.indexOf(second[0]);
    const type=ranks[Math.min(a,b)]+ranks[Math.max(a,b)]+(a===b?'':first[1]===second[1]?'s':'o');
    const byRank=new Map(),bySuit=new Map();
    for(const card of [...board,...pocket]){
      const rank=ranks.indexOf(card[0]);
      byRank.set(rank,1+(byRank.get(rank)||0));
      bySuit.set(card[1],1+(bySuit.get(card[1])||0));
    }
    let connected=0;
    for(let start=0;start<=9;start++){
      let n=0;
      for(let k=start;k<start+5;k++)if(byRank.has(k%13))n++;
      connected=Math.max(n,connected);
    }
    const bestSuit=Math.max(...bySuit.values());
    const labels=[type];
    if(connected===4)labels.push('straight');
    if(bestSuit===4)labels.push('flush');
    if(bestSuit===4||connected===4)labels.push('draw');
    if(connected===5||bestSuit===5||byRank.size<=3)labels.push('strong');
    else if(byRank.size===4){
      labels.push('pair');
      const high=Math.min(...board.map(card=>ranks.indexOf(card[0])));
      if(a===b&&a<high)labels.push('over');
      if(a!==b&&(a===high||b===high))labels.push('top');
    }else labels.push('high');
    return labels;
  }
  const handKey=s=>s.hand==='exact'?s.combo&&s.combo!=='any'?s.combo:s.pocket:s.hand;
  const matchesHand=(key,n,c)=>canonical.has(key)?canonical.get(c.combo)===key:
    key==='any'||tags(n.board,c.combo).includes(key);
  function choose(questions,settings){
    if(settings?.v!==1||!scenes.some(([s])=>s===settings.scene)||!hands.some(([h])=>h===settings.hand)||
      settings.hand==='exact'&&(!combinations.has(settings.pocket)||
        settings.combo&&settings.combo!=='any'&&!combinations.get(settings.pocket).includes(settings.combo)))
      throw Error('专项设置已变，请重新选择练习。');
    const key=handKey(settings),nodes=new Map();
    let best=-1,total=0,chosen=null;
    for(const q of questions){
      const {doc,n,c,links}=q;
      if(n.board.length!==3||!window.riverPractice.eligible(c))continue;
      if(!nodes.has(n)){
        const seats=positions(q.origin.pre);
        const ctx=window.riverPractice.trace(doc,n,links);
        const path=ctx.route.map(({p,index})=>p.actions[index].label);
        const matches=sceneMatches(settings,seats,n.actor,path);
        let mass=matches?1:0;
        if(matches)for(const {p,index} of ctx.route){
          mass*=p.combos.reduce((sum,r)=>sum+r.reach*r.strategy[index],0);
        }
        nodes.set(n,mass);
      }
      const weight=nodes.get(n)*c.reach;
      if(!Number.isFinite(weight)||weight<=0||!matchesHand(key,n,c))continue;
      const priority=(q.scoreable===false?0:2)+(q.fresh===false?0:1);
      if(priority<best)continue;
      if(priority>best){best=priority;total=0;}
      // Weighted reservoir sampling avoids materializing a second full pool.
      total+=weight;
      if(Math.random()*total<weight)chosen=q;
    }
    if(!chosen)throw Error('这个牌面没有符合专项条件的可达手牌。请重新选题。');
    return chosen;
  }
  function availableHands(row,doc){
    if(doc.request?.board?.join('')!==row.board.join('')||!doc.result?.nodes?.length||
      doc.result.iterations!==row.iterations)throw Error('翻牌与所选记录不一致。');
    const index=new Map();
    for(const spot of row.spots){
      if(!spot.combos)continue;
      let n=doc.result.nodes[0];
      for(const action of spot.path){
        const edge=n?.actions.find(a=>a.label===action);
        n=doc.result.nodes[edge?.child];
      }
      if(!n||n.id!==spot.id||n.actor!==spot.actor||n.board.join('')!==row.board.join(''))
        throw Error('无法核对这张翻牌的行动路线。');
      const keys=new Set();
      for(const c of n.combos){
        if(!window.riverPractice.eligible(c))continue;
        keys.add(canonical.get(c.combo));
        for(const label of tags(n.board,c.combo))keys.add(label);
      }
      index.set(n.id,keys);
    }
    return index;
  }
  function create({describe,read,analyze,start,close,mixQueue,repeatMix,expose,installed}){
    const dialog=document.createElement('dialog');
    dialog.id='pack-dialog';
    dialog.setAttribute('aria-labelledby','pack-title');
    dialog.innerHTML=`
      <div class="pk-heading"><h2 id="pack-title">翻牌专项训练</h2><button class="circle" id="pack-close" aria-label="关闭专项训练">×</button></div>
      <div class="pk-scroll">
        <section class="pk-controls">
          <details id="pack-reviews" hidden>
            <summary id="pack-review-summary"></summary>
            <div class="pk-review-controls">
              <select id="pack-review-choice" aria-label="选择频率复练题目"></select>
              <button id="pack-review-start">重新配频率</button>
            </div>
            <small>原手牌、原决策。复练不改变首答成绩。</small>
          </details>
          <div class="pk-scenes" role="group" aria-label="练习场景">
            ${scenes.map(([id,label])=>'<button data-pack-scene="'+id+'">'+label+'</button>').join('')}
          </div>
          <div class="pk-description"><p id="pack-explain"></p>
            <button id="pack-example" hidden>拿 A♠ K♠ 练四种 10–9–8 翻牌 →</button>
          </div>
          <div class="pk-fields">
            <label>手牌条件<select id="pack-hand"></select></label>
            <label id="pack-exact" hidden>起手牌类型<select id="pack-pocket"></select></label>
            <label id="pack-specific" hidden>具体花色<select id="pack-combo"></select></label>
            <label>练习方式<select id="pack-mode"><option value="action">选行动</option><option value="frequency">配频率</option></select></label>
            <div class="pk-by-rank">
              <label for="pack-ranks">翻牌点数</label>
              <input id="pack-ranks" type="search" autocomplete="off" autocapitalize="characters" spellcheck="false"
                placeholder="例如 AK7" title="输入三个点数，顺序不限。10 也可写 T。" aria-controls="pack-list" aria-describedby="pack-status">
              <button class="plain" id="pack-ranks-clear" aria-label="清除翻牌点数" hidden>×</button>
            </div>
          </div>
          <details id="pack-filters"><summary>位置、盲注与牌面 <span id="pack-filter-count"></span></summary>
            <div class="pk-fields">${fields.map(([id,title])=>'<label>'+title+'<select id="pack-'+id+'"></select></label>').join('')}</div>
          </details>
          <label id="pack-through-control" hidden><input type="checkbox" id="pack-through">
            只练可打至河牌的局面 <small id="pack-through-count"></small></label>
        </section>
        <div id="pack-group" hidden>
          <div><b id="pack-group-title"></b><small>翻前、筹码及三街下注设置相同</small></div>
          <button id="pack-ungroup">返回筛选</button>
        </div>
        <div class="pk-line">
          <div class="pk-tools">
            <label><input id="pack-all" type="checkbox">全选</label>
            <button class="plain" id="pack-reset">重置条件</button>
            <button id="pack-compare">对比翻牌</button>
          </div>
          <div class="pk-progress"><span id="pack-status" role="status"></span>
            <button id="pack-cancel" hidden>取消</button><button id="pack-retry" hidden>重试</button>
          </div>
        </div>
        <small id="pack-reveal" hidden>对比会展示所选手牌的答案。看过的具体组合只供复习，不计分。</small>
        <div id="pack-list"></div>
      </div>
      <div class="pk-footer">
        <label><span>练习长度</span><select id="pack-count" aria-label="练习长度"></select></label>
        <button id="pack-start" class="primary" disabled>开始练习</button>
      </div>`;
    document.body.append(dialog);
    const $=id=>dialog.querySelector('#pack-'+id);
    const all=$('all'),list=$('list'),status=$('status'),go=$('start'),count=$('count');
    const option=(label,id)=>new Option(label,String(id));
    const buttons=[...dialog.querySelectorAll('[data-pack-scene]')];
    const scroll=dialog.querySelector('.pk-scroll');
    $('hand').replaceChildren(...hands.map(([id,label])=>option(label,id)));
    for(const r of ranks){
      const group=document.createElement('optgroup');
      group.label=(r==='T'?'10':r)+' 开头';
      group.append(...types.filter(t=>t[0]===r).map(t=>option(t,t)));
      $('pocket').append(group);
    }
    let catalog=[],visible=[],scene='any',selectedLength=5,blind=[],pending=null,started=false;
    let user,ready=false,epoch=0,previous=null,group=null;
    const query=$('ranks');
    const indexes=new Map(),omitted=new Set();
    function pockets(value='any'){
      const values=combinations.get($('pocket').value);
      $('combo').replaceChildren(option('不限花色','any'),
        ...values.map(hand=>option(face(hand.match(/../g)),hand)));
      $('combo').value=values.includes(value)?value:'any';
    }
    const settings=()=>({v:1,scene,position:$('position').value,hand:$('hand').value,
      pocket:$('hand').value==='exact'?$('pocket').value:'',
      ...($('hand').value==='exact'&&$('combo').value!=='any'?{combo:$('combo').value}:{})});
    const selected=()=>visible.filter(item=>!omitted.has(item.row.entry));
    const valid=()=>dialog.open&&window.riverAccount.canStudy&&window.riverAccount.username===user;
    function refreshReviews(){
      if(!ready||!valid())return;
      const queue=mixQueue(),choice=$('review-choice');
      $('reviews').hidden=!queue.length;
      $('review-summary').textContent='频率复练 · '+queue.length;
      const cards=text=>text.match(/../g).map(([r,s])=>r+glyph[s]).join(' ');
      choice.replaceChildren(...queue.map(({entry,line,combo},i)=>{
        const item=catalog.find(c=>c.row.entry===entry&&c.row.line===line);
        const name=item?cards(combo)+'  /  '+cards(item.row.board.join(''))+' · '+item.pre.title:'原题暂不可用';
        return option((i+1)+'. '+name,i);
      }));
      $('review-start').onclick=()=>{
        const saved=queue[choice.selectedIndex];
        if(!saved||!valid()||!repeatMix(saved.id))return;
        started=true;
        stop();
        dialog.close();
      };
    }
    const stop=()=>{
      pending?.abort();
      pending=null;
      $('cancel').hidden=true;
    };
    function clear(){
      stop();
      epoch++;
      indexes.clear();omitted.clear();list.replaceChildren();
      $('reviews').open=false;
      $('reviews').hidden=true;
      $('review-choice').replaceChildren();
      $('review-start').onclick=null;
      catalog=[];visible=[];ready=false;group=null;
      $('through-control').hidden=true;
      $('through').checked=false;
      $('through-count').textContent='';
      $('group').hidden=true;
      $('group-title').textContent='';
      query.value='';
      $('ranks-clear').hidden=true;
    }
    dialog.onclose=()=>{
      if(dialog.open)return;
      if(!started)remember();
      clear();
      if(!started&&window.riverAccount.canStudy&&window.riverAccount.username===user)close();
    };
    const exit=()=>{if(dialog.open){clear();dialog.close();}};
    $('close').onclick=()=>dialog.close();
    const dismiss=()=>{previous=null;started=true;exit();};
    window.addEventListener('pokerlab-account-reset',dismiss);
    window.addEventListener('pagehide',dismiss);
    function denied(statusCode){
      previous=null;
      clear();
      dialog.querySelector('.pk-controls').hidden=true;
      dialog.querySelector('.pk-tools').hidden=true;
      fail(statusCode===401?'登录已过期，请刷新并重新登录。':'当前账号没有研究权限。请切换账号后重试。');
    }
    function fail(message){
      stop();
      status.textContent=message;
      $('retry').hidden=false;
      visible=[];
      list.replaceChildren();
      controls(false);
    }
    function comparable(items){
      const signatures=new Map(),skip=code(blind);
      for(const {row,signature} of items){
        const board=code(row.board);
        if(board===skip)continue;
        if(signatures.has(signature)&&signatures.get(signature)!==board)return true;
        signatures.set(signature,board);
      }
      return false;
    }
    function controls(updated=true){
      const items=selected(),total=items.length;
      all.disabled=!visible.length;
      all.indeterminate=!!total&&total!==visible.length;
      all.checked=!!total&&total===visible.length;
      count.replaceChildren(...[1,5,10,20].filter(n=>n<total).map(n=>option('随机 '+n+' 题',n)),
        option('全部 '+total+' 题',0));
      count.value=selectedLength<total?String(selectedLength):'0';
      count.disabled=total<=1;
      go.disabled=!total;
      go.textContent=total?'开始 '+(+count.value||total)+' 题 →':'开始练习';
      const canCompare=comparable(items);
      $('compare').disabled=!canCompare;
      $('reveal').hidden=!canCompare||$('hand').value==='any';
      $('compare').title=canCompare?'按相同翻前设置和下注树分组':'请选择同一设置下至少两张不同翻牌。未作答牌面不参加对比。';
      if(updated)status.textContent=visible.length?'已选 '+total+' / '+visible.length+' 个局面 · 每手只计首次决策。':
        points(query.value)?'没有符合筛选的翻牌。可清除点数或放宽其他条件。':
        '暂无符合条件的局面。请放宽场景或手牌条件。';
    }
    function remember(){
      if(!ready||!window.riverAccount.canStudy||window.riverAccount.username!==user)return;
      previous={user,scene,selectedLength,omitted:[...omitted],group,ranks:query.value,combo:$('combo').value,through:$('through').checked,
        values:['mode','hand','pocket',...fields.map(([id])=>id)].map(id=>[id,$(id).value])};
    }
    function begin(items,amount){
      if(!valid()||pending||!items.length)return;
      const chosen=settings(),mix=$('mode').value==='frequency';
      remember();
      started=true;
      dialog.close();
      start(items.map(item=>item.row),mix,amount,chosen);
    }
    $('start').onclick=()=>begin(selected(),+count.value||selected().length);
    count.onchange=()=>{selectedLength=+count.value;controls();};
    all.onchange=()=>{
      for(const {row} of visible){
        if(all.checked)omitted.delete(row.entry);
        else omitted.add(row.entry);
      }
      for(const box of list.querySelectorAll('[data-pack-include]'))box.checked=all.checked;
      controls();
    };
    $('compare').onclick=()=>{
      const items=selected();
      if(!valid()||!comparable(items)||pending)return;
      const s=settings();
      const concept=!['any','exact'].includes(s.hand)?{
        id:s.hand,label:hands.find(([id])=>id===s.hand)[1],
        matches:(board,combo)=>tags(board,combo).includes(s.hand)
      }:null;
      const focus={hand:s.pocket,combo:s.combo,concept,
        matches:(item,actor,path)=>sceneMatches(s,item.seats,actor,path)};
      window.riverFlopReport.open({items,read,analyze,blind:blind.slice(),expose,focus});
    };
    // A group search temporarily widens only board filters. Keep the
    // practice scene, hand, selected length and individual omissions.
    function related(item){
      group={entry:item.row.entry,ranks:query.value,suits:$('suits').value,pair:$('pair').value};
      query.value='';
      $('suits').value=$('pair').value='any';
      filter();
      $('ungroup').focus({preventScroll:true});
      $('group').scrollIntoView({block:'start'});
    }
    $('ungroup').onclick=()=>{
      if(!group)return;
      query.value=group.ranks;
      $('suits').value=group.suits;
      $('pair').value=group.pair;
      group=null;
      filter();
      // Return without summoning the on-screen keyboard.
      $('reset').focus({preventScroll:true});
      query.scrollIntoView({block:'nearest'});
    };
    function render(items){
      stop();
      visible=items;
      const nodes=document.createDocumentFragment();
      // Show a way into the largest comparable sets near the top. Leave
      // the order passed to the existing report and drill sampler intact.
      const boards=$('through').checked?'streetBoards':'boards';
      const leads=new Map();
      if(!group)for(const item of visible){
        if(item[boards].size>1&&!leads.has(item.signature))leads.set(item.signature,item);
      }
      const featured=[...leads.values()].sort((a,b)=>b[boards].size-a[boards].size);
      for(const item of new Set([...featured,...visible])){
        const {row,pre,menu}=item;
        const groupSize=item[boards].size;
        const card=row.board.map(c=>'<b class="pk-'+c[1]+'">'+(c[0]==='T'?'10':c[0])+glyph[c[1]]+'</b>').join('');
        const title=face(row.board)+' '+pre.title;
        const panel=document.createElement('article');
        const flop=menu.split(' · ')[0];
        panel.innerHTML='<label><input type="checkbox" data-pack-include="'+row.entry+'">'+
          '<span class="pk-cards">'+card+'</span><span class="pk-kind">'+item.suits+' · '+item.pair+'</span>'+
          '<strong>'+esc(pre.title)+'</strong><small>'+esc(pre.stakes)+' · 底池 '+row.pot+'</small>'+
          '<small class="pk-menu" title="'+esc(menu)+'">'+esc(flop)+
          (item.through?' <span data-pack-through="'+row.entry+'">可打至河牌</span>':'')+'</small></label>'+
          '<div class="pk-actions">'+(!group&&groupSize>1?
            '<button class="plain" data-pack-related="'+row.entry+'">同组 '+groupSize+'</button>':'')+
          '<button data-pack-single="'+row.entry+'">单练</button></div>';
        const check=panel.querySelector('input'),single=panel.querySelector('[data-pack-single]');
        const peers=panel.querySelector('[data-pack-related]');
        if(peers){
          peers.title='找出翻前路线、筹码和三街下注设置相同的翻牌';
          peers.setAttribute('aria-label',title+' 的同组翻牌，共 '+groupSize+' 张');
          peers.onclick=()=>related(item);
        }
        check.checked=!omitted.has(row.entry);
        check.setAttribute('aria-label','选入 '+title);
        single.setAttribute('aria-label','单练 '+title);
        check.onchange=()=>{
          if(check.checked)omitted.delete(row.entry);
          else omitted.add(row.entry);
          controls();
        };
        single.onclick=()=>begin([item],1);
        nodes.append(panel);
      }
      list.replaceChildren(nodes);
      controls();
    }
    function publicMatch(item,params){
      return fields.every(([field])=>field==='position'||$(field).value==='any'||
        String(item[field])===$(field).value)&&item.row.spots.some(spot=>spot.combos>0&&
          sceneMatches(params,item.seats,spot.actor,spot.path));
    }
    function setScenario(next){
      scene=next;
      for(const b of buttons)b.setAttribute('aria-pressed',String(b.dataset.packScene===scene));
      $('explain').textContent=scenes.find(([id])=>id===scene)[2];
    }
    // Preflight only when a hand constraint needs actual cards. Keep sets
    // of available types, not the solution documents, once a row is checked.
    async function filter(){
      if(!ready||!valid())return;
      stop();
      $('retry').hidden=true;
      const params=settings(),key=handKey(params);
      $('exact').hidden=$('specific').hidden=params.hand!=='exact';
      const n=fields.filter(([field])=>$(field).value!=='any').length;
      $('filter-count').textContent=n?'已选 '+n+' 项':'更多筛选';
      const anchor=group&&catalog.find(item=>item.row.entry===group.entry);
      if(!anchor)group=null;
      $('group').hidden=!anchor;
      if(anchor)$('group-title').textContent='与 '+face(anchor.row.board)+' 同组';
      const text=points(query.value),invalid=!!query.value.trim()&&!/^[AKQJT2-9]{3}$/.test(text);
      const pool=$('through').checked?catalog.filter(item=>item.through):catalog;
      $('example').hidden=!!(text||n||anchor||params.hand!=='any'||scene!=='any')||
        pool.filter(r=>r.players===6&&r.rankKey===rankKey('T98')).length!==4;
      $('ranks-clear').hidden=!query.value;
      query.setAttribute('aria-invalid',String(invalid&&!/^[AKQJT2-9]{1,2}$/.test(text)));
      if(invalid){
        render([]);
        status.textContent='请输入三个点数，例如 AK7、AA2 或 10 9 8。';
        return;
      }
      const keyRanks=rankKey(text);
      const candidates=pool.filter(item=>(!anchor||item.signature===anchor.signature)&&
        (!text||item.rankKey===keyRanks)&&publicMatch(item,params));
      if(params.combo){
        // A visible blocker can exclude the exact hand without fetching
        // any projection. Still check actual eligible hands on every other board.
        const blocked=item=>item.row.board.some(c=>params.combo.includes(c));
        if(candidates.length&&candidates.every(blocked)){
          render([]);
          status.textContent='所选手牌与这些翻牌有重复的牌。请更换花色或清除点数。';
          return;
        }
        for(let i=candidates.length-1;i>=0;i--)if(blocked(candidates[i]))candidates.splice(i,1);
      }
      if(anchor){
        const i=candidates.indexOf(anchor);
        if(i>0)candidates.unshift(...candidates.splice(i,1));
      }
      if(key==='any'){render(candidates);return;}
      const todo=candidates.filter(({row})=>!indexes.has(row.entry));
      if(todo.length){
        const active=pending=new AbortController();
        const live=()=>valid()&&pending===active;
        $('cancel').hidden=false;
        list.replaceChildren();visible=[];controls(false);
        let i=0,done=0;
        status.textContent='正在核对手牌 0 / '+todo.length;
        async function worker(){
          while(live()&&i<todo.length){
            const {row}=todo[i++];
            const doc=await read(row,active.signal);
            if(!live())return;
            indexes.set(row.entry,availableHands(row,doc));
            status.textContent='正在核对手牌 '+(++done)+' / '+todo.length;
          }
        }
        try{await Promise.all([worker(),worker()]);}
        catch(error){
          if(!live())return;
          if([401,403].includes(error.status)){denied(error.status);return;}
          fail(error.status===429?'读取较多，请稍后重试。':'无法核对所选手牌，请重试或更换条件。');
          return;
        }
        if(!live())return;
      }
      render(candidates.filter(item=>item.row.spots.some(spot=>
        sceneMatches(params,item.seats,spot.actor,spot.path)&&indexes.get(item.row.entry)?.get(spot.id)?.has(key))));
    }
    for(const b of buttons)b.onclick=()=>{setScenario(b.dataset.packScene);filter();};
    for(const [id] of fields)$(id).onchange=()=>{
      // A change to the public route intentionally leaves that group.
      if(!['position','suits','pair'].includes(id))group=null;
      filter();
    };
    query.oninput=filter;
    $('through').onchange=filter;
    $('ranks-clear').onclick=()=>{query.value='';filter();query.focus();};
    $('pocket').onchange=()=>{pockets();filter();};
    $('hand').onchange=$('combo').onchange=filter;
    function reset(params=null){
      previous=null;
      group=null;
      $('through').checked=false;
      query.value='';
      omitted.clear();
      for(const [id] of fields)$(id).value='any';
      $('hand').value='any';
      $('pocket').value='AKs';
      pockets();
      setScenario('any');
      // Links name public filters only. They never carry strategy, user
      // data or scores. Always let the player check the set before starting.
      if(params){
        const wanted=params.get('hand'),spot=params.get('scene');
        const issue=()=>{
          fail('链接中的训练条件已不可用，请重置条件。');
          $('retry').hidden=true;
        };
        for(const field of ['players','position']){
          if(!params.has(field))continue;
          const value=params.get(field);
          if(![...$(field).options].some(o=>o.value===value))return issue();
          $(field).value=value;
        }
        if(spot){
          if(!scenes.some(([s])=>s===spot))return issue();
          setScenario(spot);
        }
        if(wanted){
          const exact=canonical.get(wanted);
          const type=exact?types.find(t=>combinations.get(t).includes(exact)):wanted;
          if(!types.includes(type))return issue();
          $('hand').value='exact';
          $('pocket').value=type;
          pockets(exact);
        }
        if(params.has('ranks'))query.value=params.get('ranks');
        if(params.get('through')==='1'){
          if($('through-control').hidden){
            fail('本机还没有与专项训练匹配的多街存档。重置后可以练习翻牌。');
            $('retry').hidden=true;
            return;
          }
          $('through').checked=true;
        }
      }
      filter();
    }
    $('reset').onclick=()=>reset();
    $('example').onclick=()=>{
      selectedLength=5;
      const example=new URLSearchParams('players=6&scene=cbet&hand=AsKs&ranks=T98');
      if($('through').checked)example.set('through','1');
      reset(example);
    };
    $('cancel').onclick=()=>fail('已取消读取。');
    $('retry').onclick=()=>ready?filter():load();
    async function load(){
      clear();
      const run=epoch;
      $('retry').hidden=true;
      dialog.querySelector('.pk-controls').hidden=true;
      dialog.querySelector('.pk-tools').hidden=true;
      controls(false);
      status.textContent='正在读取翻牌练习…';
      try{
        const account=window.riverAccount;
        if(!await account.ready||!account.canStudy||!dialog.open||epoch!==run){
          if(epoch===run)exit();
          return;
        }
        user=account.username;
        const active=pending=new AbortController();
        $('cancel').hidden=false;
        const response=await fetch('/api/study/practice-pack',{cache:'no-store',signal:active.signal});
        if(!valid()||pending!==active)return;
        if([401,403].includes(response.status)){denied(response.status);return;}
        if(!response.ok)throw Error();
        const [data,through]=await Promise.all([response.json(),installed()]);
        if(!valid()||pending!==active)return;
        if(!data?.enabled||!data.entries?.length){fail('当前服务没有提供内置翻牌题库。');return;}
        const groups=new Map();
        catalog=data.entries.map(row=>{
          const item=describe(row);
          if(row.source!=='pack'||!Array.isArray(row.spots)||!row.spots.every(s=>
            Number.isSafeInteger(s.id)&&s.id>=0&&['oop','ip'].includes(s.actor)&&Array.isArray(s.path)&&
            s.path.every(a=>typeof a==='string')&&Number.isSafeInteger(s.combos)&&s.combos>=0))throw Error();
          const signature=family(row);
          if(!groups.has(signature))groups.set(signature,{boards:new Set(),streetBoards:new Set()});
          const {boards,streetBoards}=groups.get(signature),playable=through(row);
          boards.add(code(row.board));
          if(playable)streetBoards.add(code(row.board));
          return {...item,players:item.pre.target.players,seats:positions(item.pre),signature,boards,streetBoards,through:playable,
            rankKey:rankKey(row.board.map(c=>c[0]).join(''))};
        });
        const count=catalog.filter(item=>item.through).length;
        $('through-control').hidden=count===0;
        $('through-count').textContent='已安装 '+count+' / '+catalog.length;
        const collator=new Intl.Collator('zh',{numeric:true});
        for(const [id] of fields){
          const choices=new Set(catalog.flatMap(item=>id==='position'?[item.seats.oop,item.seats.ip]:[item[id]]));
          $(id).replaceChildren(option('不限','any'),...[...choices].sort(collator.compare)
            .map(v=>option(id==='players'?v+' 人':v,v)));
        }
        ready=true;
        refreshReviews();
        dialog.querySelector('.pk-controls').hidden=false;
        dialog.querySelector('.pk-tools').hidden=false;
        if(previous&&previous.user===user&&previous.values.every(([id,v])=>[...$(id).options].some(o=>o.value===v))){
          for(const [id,v] of previous.values)$(id).value=v;
          pockets(previous.combo);
          for(const id of previous.omitted)omitted.add(id);
          group=previous.group;
          query.value=previous.ranks;
          $('through').checked=!!count&&previous.through;
          selectedLength=previous.selectedLength;
          setScenario(previous.scene);
          filter();
        }else reset(location.hash==='#flops'?new URLSearchParams(location.search):null);
      }catch(error){
        if(epoch===run&&dialog.open&&error.name!=='AbortError')fail('暂时无法读取专项题库。');
      }
    }
    function open({blind:current=[]}={}){
      if(dialog.open)return;
      started=false;selectedLength=5;
      blind=Array.isArray(current)?current.slice(0,3):[];
      $('mode').value=new URLSearchParams(location.search).get('mode')==='frequency'?'frequency':'action';
      $('filters').open=false;
      dialog.showModal();
      scroll.scrollTop=0;
      return load();
    }
    return {open,choose,refreshReviews};
  }
  window.riverFlopTrainer={create};
})();
