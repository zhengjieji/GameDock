'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const path=require('node:path');
(async()=>{
 const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
 let browser;
 try{
   const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
   browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
   const errors=[];
   async function game(){
     const p=await browser.newPage({viewport:{width:1360,height:850}});
     p.setDefaultTimeout(6000);
     if(process.env.POKERLAB_WEB_OVERLAY){
       await p.route(/\/(?:(?:styles|table)\.css|(?:chips|table|app|transport|hint|replay)\.js)$/,r=>
         r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
     }
     p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
     await p.addInitScript(()=>{
       window.moves=[];
       const animate=Element.prototype.animate;
       Element.prototype.animate=function(...args) {
         const motion=animate.apply(this,args);
         if(this.dataset.kind)window.moves.push({kind:this.dataset.kind,frames:motion.effect.getKeyframes().map(k=>k.transform)});
         if(window.heldSettlementMotions&&this.closest('#stage')){
           motion.pause();
           window.heldSettlementMotions.push(motion);
         }
         if(window.holdRaise&&this.dataset.kind==='raise'){
           window.pendingRaise=motion;
           motion.pause();
         }
         if(window.holdBoard&&this.matches('.board .card')&&!window.pendingBoard){
           window.pendingBoard=motion;
           motion.pause();
         }
         return motion;
       };
     });
     await p.goto(url);
     return p;
   }
   async function shot(p,name){
     await p.waitForTimeout(180);
     if(process.env.SHOTS)await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true});
     assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' horizontal overflow');
   }
   // Pause the browser's real flights, then advance them in timeline order.
   // No edits to the server response or its client-side copy.
   async function advance(p,kind,part=1,captureNext=false){
     await p.evaluate(({kind,part,captureNext})=>{
       const moves=window.heldSettlementMotions;
       if(captureNext)window.heldSettlementMotions=[];
       const end=a=>a.effect.getComputedTiming().endTime;
       const flight=moves.find(a=>a.effect.target.dataset.kind===kind&&
         a.effect.getKeyframes().some(k=>k.transform));
       if(!flight&&kind!=='end')throw Error('missing '+kind+' flight');
       const time=flight?end(flight)-flight.effect.getTiming().duration*(1-part):Infinity;
       for(const a of moves){
         if(a.playState==='finished'||a.playState==='idle')continue;
         if(end(a)<=time)a.finish();
         else a.currentTime=time;
       }
     },{kind,part,captureNext});
   }
   async function tableAmounts(p,root='#stage'){
     return p.locator(root).evaluate(stage=>{
       const number=node=>Number(node.textContent.replace(/,/g,''));
       const checked=(node,value)=>{
         if(node.title!==value.toLocaleString('en-US')+' 筹码')throw Error('stale title '+node.title);
         if(!!node.querySelector('.chips')!==!!value)throw Error('wrong chips '+node.className);
         return value;
       };
       const stacks=Array.from(stage.querySelectorAll('.seat'),seat=>{
         const amount=seat.querySelector('.seat-money'),pile=seat.querySelector('.stack');
         if(pile.title!==amount.title)throw Error('stack label disagrees');
         return checked(pile,number(amount));
       });
       const bets=Array.from(stage.querySelectorAll('.wager'),front=>{
         if(number(front)!==Number(front.dataset.value))throw Error('wager disagrees');
         return checked(front,number(front));
       });
       const pot=number(stage.querySelector('.pot b'));
       if(stage.querySelector('.pot').title!==pot.toLocaleString('en-US')+' 筹码')throw Error('pot title disagrees');
       const bank=stage.querySelector('.bank');
       const collected=Number(bank.title.replace('已计入底池 ','').replace(/,/g,''));
       if(!!bank.querySelector('.chips')!==!!collected)throw Error('bank disagrees');
       return {stacks,bets,pot,collected};
     });
   }
   async function api(endpoint,body,seat) {
     const r=await fetch(url+'/api/'+endpoint,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(seat?{'X-Room':seat.room,'X-Token':seat.token}:{})},body:JSON.stringify(body)});
     assert.equal(r.status,200,endpoint);
     return r.json();
   }
   // Seek real browser keyframes; compare the moving chips, not the
   // floating caption, with the pile and the two visible private cards.
   async function ownPath(p,kind) {
     const geom=await p.evaluate(kind=>{
       const stage=document.getElementById('stage');
       const a=window.heldSettlementMotions.find(a=>a.effect.target.dataset.kind===kind&&
         a.effect.getKeyframes().some(k=>k.transform));
       const flight=a.effect.target,{duration,delay}=a.effect.getTiming(),was=a.currentTime;
       const rect=n=>n.getBoundingClientRect();
       const pile=rect(stage.querySelector('.mine .stack'));
       const cards=Array.from(stage.querySelectorAll('.mine .hole .face'),rect);
       const labels=Array.from(stage.querySelectorAll('.my-wager b,.mine .seat-name,.mine .seat-money,.mine .seat-flag:not([hidden])'),rect);
       const collide=(x,y)=>Math.min(x.right,y.right)>Math.max(x.left,y.left)&&
         Math.min(x.bottom,y.bottom)>Math.max(x.top,y.top);
       const incoming=kind==='return'||kind==='payout',overlap=[];
       let distance;
       for(let i=0;i<=20;i++){
         a.currentTime=delay+duration*(i===20?.999:i/20);
         const stack=rect(flight.querySelector('.chips'));
         if(i===(incoming?20:0))
           distance=Math.hypot(pile.x+pile.width/2-stack.x-stack.width/2,pile.y+pile.height/2-stack.y-stack.height/2);
         for(const node of flight.querySelectorAll('b,.chip-pile i')){
           const r=rect(node);
           if(cards.some(c=>collide(c,r)))overlap.push([i,node.tagName,'card']);
           if(node.tagName==='B'&&labels.some(c=>collide(c,r)))overlap.push([i,'text']);
           if(r.left<0||r.right>innerWidth)overlap.push([i,'off screen']);
         }
       }
       a.currentTime=was;
       return {width:innerWidth,distance,overlap,cards:cards.length};
     },kind);
     assert.equal(geom.cards,2);
     assert.deepEqual(geom.overlap,[],kind+' covered cards or numbers on '+geom.width+'px');
     assert.ok(geom.distance<5,kind+' missed the stack '+JSON.stringify(geom));
   }
   async function heldGap(p,kind){
     const ms=await p.evaluate(kind=>{
       const move=k=>window.heldSettlementMotions.find(a=>a.effect.target.dataset.kind===k&&
         a.effect.getKeyframes().some(f=>f.transform));
       const post=move(kind),collect=move('collect');
       return collect.effect.getTiming().delay/collect.playbackRate-
         post.effect.getComputedTiming().endTime/post.playbackRate;
     },kind);
     assert.ok(ms>=180&&ms<=250,'final wager dwell '+ms+' ms');
   }
   // A three-way live fold should slide the original cards away exactly
   // once. The owner's private replay can still show what was folded.
   for(const width of [320,390,1360]){
     const owner=await game();
     await owner.setViewportSize({width,height:width===390?844:850});
     await owner.click('[data-mode=host]');await owner.selectOption('#capacity','3');
     await owner.click('#enter');
     const room=(await owner.innerText('.copy-button')).trim();
     const first=await api('join',{room,name:'Mia',buy_in:1500}),second=await api('join',{room,name:'Isa',buy_in:1000});
     const act=async (who,action,to)=>{
       const {seq}=await api('state',undefined,who);
       const next=await api('command',{seq,action,to},who);
       await owner.waitForFunction(n=>state.seq===n,next.seq);
     };
     const still=()=>owner.waitForFunction(()=>!tableMotion&&!working);
     const hold=()=>owner.evaluate(()=>window.heldSettlementMotions=[]);
     const release=async()=>{
       await advance(owner,'end');await still();
       await owner.evaluate(()=>window.heldSettlementMotions=null);
     };
     const waitMove=kind=>owner.waitForFunction(kind=>window.heldSettlementMotions.some(
       a=>a.effect.target.dataset.kind===kind&&a.effect.getKeyframes().some(k=>k.transform)),kind);
     await owner.waitForSelector('.roster-item:nth-child(3)');
     await owner.click('[data-cmd=start]');await owner.waitForSelector('[data-cmd=fold]:enabled');
     const pocket=await owner.locator('#stage .mine .hole').boundingBox();
     const original=await owner.locator('#stage .mine .face').allTextContents();
     await hold();await owner.click('[data-cmd=fold]');await waitMove('fold');
     assert.equal(await owner.locator('#stage .mine .face:visible').count(),2);
     assert.equal(await owner.locator('#stage [data-kind=fold] .back:visible').count(),0);
     await advance(owner,'fold',0);
     const moving=owner.locator('#stage [data-kind=fold]');
     const origin=await moving.boundingBox();
     assert.ok(Math.hypot(origin.x+origin.width/2-pocket.x-pocket.width/2,
       origin.y+origin.height/2-pocket.y-pocket.height/2)<3,'fold trajectory must begin on private cards');
     await advance(owner,'fold',.4);
     assert.equal(await owner.locator('#stage .mine .face:visible').count(),0);
     assert.equal(await moving.locator('.back:visible').count(),2);
     await shot(owner,'muck-'+width);
     await release();await act(first,'call');await act(second,'check');await still();
     assert.equal(await owner.locator('#stage .board .face').count(),3);
     assert.equal(await owner.locator('#stage .mine .hole').count(),0);
     await act(first,'raise_to',40);await act(second,'fold');
     await owner.waitForSelector('[data-ui=replay]:enabled');
     await owner.click('[data-ui=replay]');await owner.click('#forward');
     await owner.locator('#history .flights').waitFor({state:'detached'});
     assert.deepEqual(await owner.locator('#history .mine .face').allTextContents(),original);
     await owner.keyboard.press('Escape');
     // Next hand: the owner is BB. Exercise posting extra chips, getting
     // an uncalled bet back and winning a real pot without a showdown.
     await owner.click('[data-cmd=start]');await owner.waitForSelector('[data-ui=log]:enabled');
     await act(first,'call');await act(second,'call');
     await owner.waitForSelector('[data-cmd=all_in]:enabled');
     await hold();await owner.click('[data-cmd=all_in]');
     assert.ok(await owner.isVisible('#all-in-preview'));
     await owner.click('#confirm-all-in');await waitMove('raise');
     await ownPath(owner,'raise');await advance(owner,'raise',.45);await shot(owner,'own-bet-'+width);
     await release();await act(first,'fold');await still();
     await hold();await act(second,'fold');await waitMove('payout');
     await advance(owner,'return',0);await ownPath(owner,'return');
     await advance(owner,'payout',0);await ownPath(owner,'payout');
     await heldGap(owner,'return');
     await advance(owner,'payout',.42);await shot(owner,'own-award-'+width);
     await release();await owner.waitForSelector('.results');await owner.close();
   }
   const p=await game();
   await shot(p,'main-lobby');
   await p.click('[data-mode=host]');
   await p.fill('#nickname','Alex');
   await p.click('#enter');
   const room=(await p.locator('.copy-button').innerText()).trim();
   const seats=[null];
   for(const name of ['Nina','Louis','Jade','Marco','Kai'])seats.push(await api('join',{room,name,buy_in:2000}));
   await p.waitForSelector('.roster-item:nth-child(6)');
   await p.click('[data-cmd=start]');
   await p.waitForSelector('[data-ui=log]:enabled');
   assert.equal(await p.locator('.events').count(),0);
   // The action label is covered while the blinds travel. Check the
   // visible countdown on the acting seat, not a hidden animation frame.
   await p.waitForSelector('#stage:not([aria-busy]) .seat.turn #turn-clock:visible');
   assert.match(await p.innerText('#turn-clock'),/^\d+s$/);
   assert.equal(await p.locator('.stack .chips').count(),6);
   assert.equal(await p.locator('.wager .chips').count(),2);
   assert.equal(await p.locator('[data-ui=coach]').count(),0);
   const waitFor=async count=>p.waitForFunction(n=>state.hand.events.length===n,count);
   async function play(i,action,to){
     const {seq,hand}=await api('state',undefined,seats[i]);
     assert.equal(hand.actor,i);
     const next=await api('command',{seq,action,to},seats[i]);
     await waitFor(next.hand.events.length);
   }
   await play(3,'fold');await play(4,'raise_to',60);await play(5,'call');
   await p.waitForSelector('[data-cmd=call]');
   await p.fill('#raise','187');
   assert.equal(await p.innerText('#raise-label'),'187');
   await p.click('[data-cmd=call]');
   await waitFor(6);
   await play(1,'call');
   await p.waitForFunction(()=>!tableMotion&&document.querySelector('[data-player="2"].turn'));
   await p.evaluate(()=>{window.holdBoard=true;window.heldSettlementMotions=[];});
   await play(2,'call');
   await p.waitForFunction(()=>window.pendingBoard?.playState==='paused');
   await heldGap(p,'call');
   const stacks=[1940,1940,1940,2000,1940,1940],none=stacks.map(()=>0);
   await advance(p,'call',.5);
   assert.deepEqual(await tableAmounts(p),{stacks,bets:[60,60,20,0,60,60],pot:260,collected:0});
   await advance(p,'call');
   assert.deepEqual(await tableAmounts(p),{stacks,bets:[60,60,60,0,60,60],pot:300,collected:0});
   await advance(p,'collect',.5);
   assert.equal(await p.locator('.flight[data-kind=collect] b').count(),0);
   assert.deepEqual(await tableAmounts(p),{stacks,bets:none,pot:300,collected:0});
   assert.equal(await p.locator('#stage .board .card:visible').count(),0);
   await shot(p,'table-collect');
   await advance(p,'collect');
   assert.deepEqual(await tableAmounts(p),{stacks,bets:none,pot:300,collected:300});
   // Rapid public updates arrive while the flop is still turning. The
   // server sequence must advance, but this client cannot yet act.
   await play(1,'check');await play(2,'check');await play(4,'raise_to',125);await play(5,'call');
   await p.waitForTimeout(470);
   assert.equal(await p.evaluate(()=>state.hand.actor),0);
   assert.equal(await p.evaluate(()=>window.pendingBoard.effect.target.isConnected),true);
   assert.equal(await p.locator('#below [data-cmd]:enabled').count(),0);
   assert.equal(await p.getAttribute('#stage','aria-busy'),'true');
   await advance(p,'end',1,true);
   await p.waitForFunction(()=>window.heldSettlementMotions.some(a=>a.effect.target.dataset.kind==='bet'));
   await advance(p,'bet',.5);
   assert.deepEqual(await tableAmounts(p),{stacks:[1940,1940,1940,2000,1815,1940],bets:none,pot:300,collected:300});
   assert.equal(await p.locator('#stage [data-player="5"] .seat-flag:visible').count(),0);
   assert.equal(await p.isVisible('.your-turn'),false);
   await shot(p,'table-bet-flight');
   await advance(p,'bet');
   assert.deepEqual(await tableAmounts(p),{stacks:[1940,1940,1940,2000,1815,1940],bets:[0,0,0,0,125,0],pot:425,collected:300});
   await advance(p,'call',.5);
   assert.deepEqual(await tableAmounts(p),{stacks:[1940,1940,1940,2000,1815,1815],bets:[0,0,0,0,125,0],pot:425,collected:300});
   assert.equal(await p.locator('#below [data-cmd]:enabled').count(),0);
   await shot(p,'table-call-flight');
   await advance(p,'end');
   await p.evaluate(()=>window.heldSettlementMotions=null);
   await p.waitForSelector('[data-cmd=call]:enabled');
   assert.deepEqual(await tableAmounts(p),{stacks:[1940,1940,1940,2000,1815,1815],bets:[0,0,0,0,125,125],pot:550,collected:300});
   assert.equal(await p.locator('.board .face').count(),3);
   assert.equal(await p.locator('.bank .chips').count(),1);
   assert.match(await p.locator('.pot').innerText(),/550/);
   assert.equal(await p.locator('[data-bet="4"]').getAttribute('data-value'),'125');
   assert.equal(await p.innerText('#raise-bb'),'加至 12.5 BB');
   assert.match(await p.innerText('.your-turn'),/跟注需 125/);
   assert.equal(await p.locator('.call-pool').count(),0);
   await shot(p,'table-flop');
   await p.setViewportSize({width:390,height:844});
   await shot(p,'table-flop-phone');
   await p.setViewportSize({width:1360,height:850});
   await p.fill('#raise','375');
   await p.click('[data-ui=bb]');
   assert.match(await p.locator('.pot').innerText(),/27.5 BB/);
   assert.match(await p.innerText('.your-turn'),/跟注需 6.25 BB/);
   assert.equal(await p.innerText('#raise-bb'),'加至 375 筹码');
   assert.equal(await p.innerText('#raise-label'),'18.75 BB');
   await p.click('[data-ui=bb]');
   assert.equal(await p.inputValue('#raise'),'375');
   assert.equal(await p.innerText('#raise-bb'),'加至 18.75 BB');
   await p.click('[data-ui=log]');await p.waitForSelector('.events li');
   await p.click('#dismiss');
   const animations=await p.evaluate(()=>window.moves);
   for(const kind of ['deal','small_blind','big_blind','raise','fold','call','collect','bet']){
     assert.ok(animations.some(a=>a.kind===kind&&new Set(a.frames).size>=2),kind+' did not move');
   }
   await p.click('[data-cmd=call]');await p.waitForFunction(()=>state.hand.actor===1);
   await play(1,'fold');await play(2,'fold');
   for(let i=0;i<2;i++){
     await play(4,'check');await play(5,'check');
     await p.click('[data-cmd=check]');
     await p.waitForFunction(()=>state.hand.actor!==0);
   }
   await p.waitForSelector('[data-ui=export]');
   await p.waitForSelector('.showdown-inspect');
   await shot(p,'table-showdown');
   assert.equal(await p.locator('.seat .rank').count(),3);
   assert.equal(await p.locator('#stage .best-five').count(),5);
   await p.click('#stage .seat.mine');
   assert.equal(await p.getAttribute('#stage .seat.mine','aria-pressed'),'true');
   assert.match(await p.innerText('.showdown-inspect'),/Alex/);
   assert.equal(await p.locator('#stage .best-five').count(),5);
   assert.ok(await p.evaluate(()=>window.moves.some(a=>a.kind==='payout')));
   await p.click('[data-ui=replay]');
   await p.click('#autoplay');
   await p.waitForFunction(()=>document.querySelector('#seek').valueAsNumber===1);
   await p.click('#autoplay');
   assert.equal(await p.innerText('#autoplay'),'播放');
   await p.click('#rewind');
   await p.click('#forward');
   assert.equal(await p.locator('.replay-seats .blind').count(),2);
   const beforeReplayRaise={stacks:[2000,1990,1980,2000,2000,2000],bets:[0,10,20,0,0,0],pot:30,collected:0};
   await p.evaluate(()=>window.holdRaise=true);
   await p.click('#forward');
   await p.waitForFunction(()=>window.pendingRaise?.playState==='paused');
   assert.deepEqual(await tableAmounts(p,'#history .stage'),{...beforeReplayRaise,stacks:[2000,1990,1980,2000,1940,2000]});
   await p.click('#rewind');
   assert.deepEqual(await tableAmounts(p,'#history .stage'),beforeReplayRaise);
   assert.equal(await p.evaluate(()=>window.pendingRaise.effect.target.isConnected),false);
   await p.evaluate(()=>window.pendingRaise=null);
   await p.click('#forward');
   await p.waitForFunction(()=>window.pendingRaise?.playState==='paused');
   await p.emulateMedia({reducedMotion:'reduce'});
   await p.waitForSelector('#history .flights',{state:'detached'});
   assert.deepEqual(await tableAmounts(p,'#history .stage'),{stacks:[2000,1990,1980,2000,1940,2000],bets:[0,10,20,0,60,0],pot:90,collected:0});
   await p.click('#close-history');
   await p.close();
   const short=await game();
   await short.click('[data-mode=host]');
   await short.selectOption('#capacity','2');
   await short.locator('#limits').evaluate(d=>d.open=true);
   await short.fill('#min-buy','100');
   await short.fill('#buyin','100');
   await short.click('#enter');
   const shortRoom=(await short.innerText('.copy-button')).trim();
   const deep=await api('join',{room:shortRoom,name:'Deep',buy_in:2000});
   await short.waitForSelector('.roster-item:nth-child(2)');
   await short.click('[data-cmd=start]');
   // A second tab uses the same seat while a shove is awaiting confirmation.
   // A late click from the superseded dialog cannot act on the new decision.
   await short.click('[data-cmd=all_in]');
   const oldConfirm=await short.waitForSelector('#confirm-all-in');
   const ownerSeat=await short.evaluate(()=>ticket);
   const oldSeq=(await api('state',undefined,ownerSeat)).seq;
   await api('command',{seq:oldSeq,action:'call'},ownerSeat);
   await short.waitForFunction(()=>state.hand.actor===1&&!tableMotion);
   assert.equal(await short.locator('#all-in-preview').count(),0);
   await short.evaluate(()=>window.holdRaise=true);
   const beforeRaise=await api('state',undefined,deep);
   await api('command',{seq:beforeRaise.seq,action:'raise_to',to:60},deep);
   await short.waitForFunction(()=>window.pendingRaise?.playState==='paused');
   assert.deepEqual(await tableAmounts(short),{stacks:[80,1940],bets:[20,20],pot:40,collected:0});
   await short.emulateMedia({reducedMotion:'reduce'});
   await short.waitForSelector('[data-cmd=all_in]:enabled');
   assert.deepEqual(await tableAmounts(short),{stacks:[80,1940],bets:[20,60],pot:80,collected:0});
   await short.evaluate(()=>window.holdRaise=false);
   await short.emulateMedia({reducedMotion:'no-preference'});
   assert.equal(await short.evaluate(()=>state.hand.legal.min_raise_to),100);
   await oldConfirm.evaluate(button=>button.click());
   assert.equal((await api('state',undefined,ownerSeat)).seq,oldSeq+2);
   assert.equal(await short.evaluate(()=>state.hand.legal.max_raise_to),100);
   assert.equal(await short.locator('#slider,#raise,[data-cmd=raise_to]').count(),0);
   assert.deepEqual(await short.locator('.moves button').evaluateAll(nodes=>nodes.map(n=>n.dataset.cmd)),['fold','call','all_in']);
   assert.match(await short.innerText('.moves .jam'),/全压至\s*100\s*再投入 80/);
   await shot(short,'table-short');
   await short.setViewportSize({width:390,height:844});
   await short.click('[data-ui=bb]');
   assert.match(await short.innerText('.moves .jam'),/全压至\s*5 BB\s*再投入 4 BB/);
   await shot(short,'table-short-phone');
   await short.click('[data-ui=bb]');
   await short.setViewportSize({width:1360,height:850});
   await short.click('[data-cmd=all_in]');
   assert.match(await short.innerText('#all-in-cost'),/80 筹码.*4 BB.*本街已投 20.*合计 100 筹码/s);
   await short.click('#confirm-all-in');
   await short.waitForFunction(()=>state.hand.actor===1);
   const beforeCall=await api('state',undefined,deep);
   await api('command',{seq:beforeCall.seq,action:'call'},deep);
   await short.waitForSelector('[data-ui=replay]');
   await short.emulateMedia({reducedMotion:'reduce'});
   await short.click('[data-ui=replay]');
   await short.click('#forward');
   await short.click('#forward');
   assert.equal(await short.locator('[data-replay=choose]').count(),3);
   assert.doesNotMatch(await short.innerText('#review'),/加注到/);
   await short.locator('#seek').evaluate(slider=>{
     slider.value=slider.max;slider.dispatchEvent(new Event('input'));
   });
   assert.equal(await short.locator('#history .best-five').count(),5);
   await short.click('#rewind');
   assert.equal(await short.locator('#history .showdown-inspect,#history .best-five').count(),0);
   await short.close();

   // The folded BB's 23 chips remain live money. The SB's uncalled
   // 1,300 cannot be won by the short caller. Verify this on a real hand.
   const capped=await game();
   await capped.emulateMedia({reducedMotion:'reduce'});
   await capped.click('[data-mode=host]');
   await capped.selectOption('#capacity','3');
   await capped.locator('#limits').evaluate(d=>d.open=true);
   await capped.fill('#ante','3');
   await capped.fill('#min-buy','500');
   await capped.fill('#buyin','500');
   await capped.fill('#rake','5');
   await capped.fill('#rake-cap','10');
   await capped.click('#enter');
   const cappedRoom=(await capped.innerText('.copy-button')).trim();
   const sb=await api('join',{room:cappedRoom,name:'Sam',buy_in:1800});
   const bb=await api('join',{room:cappedRoom,name:'Lee',buy_in:1000});
   await capped.waitForSelector('.roster-item:nth-child(3)');
   await capped.click('[data-cmd=start]');
   await capped.click('[data-cmd=call]');
   await capped.waitForFunction(()=>state.hand.actor===1);
   const jam=await api('command',{seq:(await api('state',undefined,sb)).seq,action:'all_in'},sb);
   await api('command',{seq:jam.seq,action:'fold'},bb);
   await capped.waitForSelector('.call-pool');
   assert.equal(await capped.innerText('.pot b'),'1,846');
   assert.equal(await capped.innerText('.call-pool b'),'1,023');
   assert.match(await capped.innerText('.call-pool'),/抽水前/);
   assert.match(await capped.innerText('[data-cmd=call]'),/全压跟注\s*477/);
   assert.equal(await capped.locator('[data-cmd=all_in]').count(),0);
   await shot(capped,'table-contestable');
   await capped.setViewportSize({width:390,height:844});
   await shot(capped,'table-contestable-phone');
   await capped.setViewportSize({width:320,height:690});
   await capped.click('[data-ui=bb]');
   assert.equal(await capped.innerText('.call-pool b'),'51.15 BB');
   await shot(capped,'table-contestable-small');
   await capped.click('[data-cmd=call]');
   assert.equal(await capped.innerText('#confirm-all-in'),'确认全压跟注');
   assert.match(await capped.innerText('#all-in-cost'),/477 筹码.*23\.85 BB.*本街已投 20.*合计 497 筹码.*1,023 筹码.*抽水前/s);
   assert.equal(await capped.innerText('#all-in-cost [data-closing-price]'),'跟注后净可争 1,013 · 回本需分得 47.09%');
   await shot(capped,'table-call-confirm-small');
   await capped.click('#cancel-all-in');
   assert.equal((await api('state',undefined,bb)).seq,jam.seq+1);
   await capped.click('[data-cmd=call]');await capped.click('#confirm-all-in');
   await capped.waitForSelector('.results');
   assert.deepEqual(await capped.evaluate(()=>[state.hand.pot,state.hand.rake,
     state.hand.payouts.reduce((x,y)=>x+y),window.moves.length]),[1023,10,1013,0]);
   await capped.close();
   const solo=await game();
   await solo.selectOption('#capacity','2');
   await solo.click('#enter');
   await solo.click('[data-ui=coach]');
   await solo.click('[data-cmd=start]');
   await solo.click('[data-ui=hint]');
   await solo.selectOption('#hint-range','conditioned_v2');
   await solo.selectOption('#hint-ms','1000');
   const requested=solo.waitForResponse(url+'/api/decisions');
   await solo.click('#suggest-form button');
   const suggestion=await requested;
   assert.equal(suggestion.request().postDataJSON().range_model,'conditioned_v2');
   assert.equal((await suggestion.json()).range_model,'conditioned_v2');
   await solo.waitForSelector('#apply-hint');
   assert.match(await solo.innerText('#hint-result'),/本手范围推断 V2/);
   await solo.selectOption('#hint-range','conditioned_v3');
   const third=solo.waitForResponse(url+'/api/decisions');
   await solo.click('#suggest-form button');
   assert.equal((await (await third).json()).range_model,'conditioned_v3');
   await solo.waitForFunction(()=>document.querySelector('#hint-result')?.textContent.includes('本手范围推断 V3'));
   await solo.click('#dismiss');
   await solo.fill('#raise','53');
   await solo.evaluate(()=>window.holdRaise=true);
   const seat=await solo.evaluate(()=>ticket);
   const grade=solo.waitForResponse(url+'/api/decisions');
   await solo.click('[data-cmd=raise_to]');
   const response=await grade;
   const result=await response.json();
   assert.equal(response.request().postDataJSON().include_to,53);
   assert.equal(response.status(),200,JSON.stringify(result));
   // Stall the actual chips in flight beyond the bot's normal delay.
   await solo.waitForFunction(()=>window.pendingRaise?.playState==='paused');
   const paused=await api('state',undefined,seat);
   assert.equal(paused.hand.review_paused,true);
   assert.equal(paused.hand.actor,1);
   await solo.waitForTimeout(700);
   assert.deepEqual(await api('state',undefined,seat),paused);
   assert.equal(await solo.locator('#coach-panel, dialog[open], #turn-clock, .seat.turn').count(),0);
   assert.deepEqual(await tableAmounts(solo),{stacks:[1947,1980],bets:[10,20],pot:30,collected:0});
   await solo.evaluate(()=>window.pendingRaise.play());
   await solo.waitForSelector('#continue-play');
   assert.deepEqual(await tableAmounts(solo),{stacks:[1947,1980],bets:[53,20],pot:73,collected:0});
   assert.equal(await solo.locator('dialog[open], #turn-clock, .seat.turn').count(),0);
   const layout=await solo.evaluate(()=>[el('stage').getBoundingClientRect().right,el('coach-panel').getBoundingClientRect().left]);
   assert.ok(layout[0]<=layout[1]);
   const picked=solo.locator('.choice-ev .picked');
   assert.equal(await picked.getAttribute('data-amount'),'53');
   assert.equal(await solo.locator('.choice-ev tbody tr').count(),result.actions.length);
   const best=Math.max(...result.actions.map(a=>a.ev));
   const bestIndex=result.actions.findIndex(a=>a.ev===best);
   const mine=result.actions.find(a=>a.action==='raise_to'&&a.to===53);
   if(mine!==result.actions[bestIndex]){
     assert.ok(Math.abs(Number(await solo.textContent('#paired-error'))-mine.difference_se[bestIndex])<=.0051);
   }
   const errorsByEv=await solo.locator('.choice-errors dd').allTextContents();
   assert.equal(errorsByEv.length,result.actions.length);
   for(const [rank,a] of result.actions.slice().sort((a,b)=>b.ev-a.ev).entries()){
     const cells=await solo.locator('[data-choice="'+a.action+'"][data-amount="'+a.to+'"] td').allTextContents();
     for(const [i,v] of [a.ev,best-a.ev].entries())assert.ok(Math.abs(Number(cells[i])-v)<=.0051);
     assert.ok(Math.abs(Number(errorsByEv[rank].replace('标准误 ',''))-a.se)<=.0051);
   }
   await shot(solo,'table-answer');
   await solo.setViewportSize({width:390,height:844});
   await shot(solo,'table-answer-phone');
   await solo.setViewportSize({width:320,height:720});
   await shot(solo,'table-answer-small');
   await solo.setViewportSize({width:1360,height:850});
   const tableBeforeReload=await solo.innerText('.choice-ev');
   await solo.reload();
   await solo.waitForSelector('#continue-play');
   assert.equal(await solo.innerText('.choice-ev'),tableBeforeReload);
   assert.deepEqual(await api('state',undefined,seat),paused);
   await solo.click('.coach-review summary');
   await solo.check('#fit-next');
   assert.equal(await solo.evaluate(()=>tableSettings.conditioned),true);
   const resume=solo.waitForResponse(url+'/api/command');
   await solo.click('#continue-play');
   const resumed=await resume;
   assert.equal(resumed.request().postDataJSON().action,'resume_review');
   assert.equal((await resumed.json()).seq,paused.seq+1);
   await solo.waitForFunction(n=>state.seq>n+1,paused.seq);
   assert.equal(await solo.locator('#coach-panel').count(),0);
   assert.ok(await solo.evaluate(()=>state.hand.events.some(e=>e.kind==='raise'&&e.seat===0&&e.to===53)));
   await solo.close();

   // Losing the local answer must not strand a paused server-side hand.
   const recover=await game();
   await recover.selectOption('#capacity','2');
   await recover.click('#enter');
   await recover.click('[data-ui=coach]');
   await recover.emulateMedia({reducedMotion:'reduce'});
   await recover.click('[data-cmd=start]');
   await recover.click('[data-cmd=call]');
   await recover.waitForSelector('#continue-play');
   await recover.evaluate(()=>sessionStorage.setItem(keepKey,JSON.stringify(ticket)));
   await recover.reload();
   await recover.click('[data-cmd=resume_review]');
   await recover.waitForFunction(()=>state&&!state.hand.review_paused);
   await recover.close();

   const dropped=await game();
   await dropped.selectOption('#capacity','2');
   await dropped.click('#enter');
   await dropped.click('[data-ui=coach]');
   await dropped.click('[data-cmd=start]');
   await dropped.waitForSelector('[data-cmd=call]');
   // Lose the HTTP acknowledgment after the server has committed the action.
   await dropped.route('**/api/command',async route=>{
     await route.fetch();
     await route.abort();
   },{times:1});
   await dropped.click('[data-cmd=call]');
   await dropped.waitForSelector('[data-cmd=resume_review]');
   assert.equal(await dropped.evaluate(()=>state.hand.events.filter(e=>e.kind==='call'&&e.seat===0).length),1);
   await dropped.click('[data-cmd=resume_review]');
   await dropped.waitForFunction(()=>state&&!state.hand.review_paused);
   await dropped.close();

   const finish=await game();
   await finish.selectOption('#capacity','2');
   await finish.click('#enter');
   await finish.click('[data-ui=coach]');
   await finish.click('[data-cmd=start]');
   await finish.click('[data-cmd=fold]');
   await finish.waitForSelector('#continue-play');
   assert.ok(await finish.evaluate(()=>state.hand.street==='finished'&&!state.hand.review_paused));
   assert.equal(await finish.isVisible('[data-cmd=start]'),false);
   await finish.click('#continue-play');
   await finish.waitForSelector('[data-cmd=start]');
   await finish.close();

   const nine=await game();
   await nine.click('[data-mode=host]');
   await nine.selectOption('#capacity','9');
   await nine.click('#enter');
   const big=(await nine.locator('.copy-button').innerText()).trim();
   const others=[null];
   for(let i=1;i<=8;i++)others.push(await api('join',{room:big,name:'Seat '+(i+1),buy_in:2000}));
   await nine.waitForSelector('.roster-item:nth-child(9)');
   await nine.emulateMedia({reducedMotion:'reduce'});
   await nine.click('[data-cmd=start]');
   await nine.waitForSelector('[data-ui=log]');
   assert.equal(await nine.evaluate(()=>window.moves.length),0);
   async function playNine(i,action,to){
     const {seq}=await api('state',undefined,others[i]);
     const next=await api('command',{seq,action,to},others[i]);
     await nine.waitForFunction(n=>state.seq===n,next.seq);
   }
   for(let i=3;i<9;i++)await playNine(i,i===3?'raise_to':'call',i===3?80:undefined);
   await nine.click('[data-cmd=call]');
   await nine.waitForFunction(()=>state.hand.actor===1);
   await playNine(1,'call');await playNine(2,'call');
   for(let i=1;i<9;i++)await playNine(i,'check');
   await nine.click('[data-cmd=check]');
   await nine.waitForFunction(()=>state.hand.street==='turn');
   assert.equal(await nine.locator('.seat-flag').count(),1);
   for(let i=1;i<9;i++)await playNine(i,i===1?'raise_to':'call',i===1?180:undefined);
   for(const width of [1360,768,390,320]){
     await nine.setViewportSize({width,height:width===320?690:844});
     await shot(nine,'nine-'+width);
   }
   await nine.close();

   const allin=await game();
   await allin.click('[data-mode=host]');
   await allin.selectOption('#capacity','3');
   await allin.click('#limits summary');
   await allin.fill('#ante','3');
   await allin.fill('#rake','5');
   await allin.fill('#rake-cap','10');
   await allin.click('#enter');
   const code=(await allin.locator('.copy-button').innerText()).trim();
   const b=await api('join',{room:code,name:'Sam',buy_in:1500});
   const c=await api('join',{room:code,name:'Lee',buy_in:1000});
   await allin.waitForSelector('.roster-item:nth-child(3)');
   await allin.evaluate(()=>window.heldSettlementMotions=[]);
   await allin.click('[data-cmd=start]');
   await allin.waitForFunction(()=>window.heldSettlementMotions.some(a=>a.effect.target.dataset.kind==='ante'));
   await advance(allin,'ante');
   assert.deepEqual(await tableAmounts(allin),{stacks:[1997,1497,997],bets:[0,0,0],pot:9,collected:9});
   await advance(allin,'small_blind');
   assert.deepEqual(await tableAmounts(allin),{stacks:[1997,1487,997],bets:[0,10,0],pot:19,collected:9});
   await advance(allin,'big_blind');
   assert.deepEqual(await tableAmounts(allin),{stacks:[1997,1487,977],bets:[0,10,20],pot:39,collected:9});
   await advance(allin,'end');
   await allin.evaluate(()=>window.heldSettlementMotions=null);
   await allin.click('[data-cmd=all_in]');
   assert.match(await allin.innerText('#all-in-cost'),/1,997 筹码/);
   await allin.click('#confirm-all-in');
   await allin.waitForFunction(()=>state.hand.actor===1);
   const stateB=await api('state',undefined,b);
   const next=await api('command',{seq:stateB.seq,action:'all_in'},b);
   await allin.waitForFunction(n=>state.seq===n&&!tableMotion,next.seq);
   await allin.evaluate(()=>window.heldSettlementMotions=[]);
   await api('command',{seq:next.seq,action:'call'},c);
   await allin.waitForFunction(()=>window.heldSettlementMotions.some(a=>a.effect.target.dataset.kind==='payout'));
   const balances=()=>allin.locator('#stage .seat-money').evaluateAll(nodes=>nodes.map(n=>{
     if(n.title!==n.textContent+' 筹码'||n.parentNode.parentNode.querySelector('.stack').title!==n.title)
       throw Error('stack tooltip disagrees with displayed chips');
     return +n.textContent.replace(/,/g,'');
   }));
   const advanceTo=phase=>allin.evaluate(phase=>{
     const end=a=>a.effect.getComputedTiming().endTime;
     const runout=window.heldSettlementMotions.filter(a=>a.effect.target.matches('.board .card'));
     const awards=window.heldSettlementMotions.filter(a=>a.effect.target.dataset.kind==='payout'&&
       a.effect.getKeyframes().some(k=>k.transform));
     const time=phase==='exposed'?runout[0].effect.getTiming().delay-150:
       phase==='flop'?end(runout[2]):phase==='turn'?end(runout[3]):phase==='river'?end(runout[4]):
       phase==='five'?awards[0].effect.getTiming().delay-125:phase==='first-pot'?end(awards[0]):Infinity;
     for(const a of window.heldSettlementMotions){
       if(a.playState==='finished'||a.playState==='idle')continue;
       if(end(a)<=time)a.finish();
       else a.currentTime=time;
     }
   },phase);
   assert.deepEqual(await balances(),[0,0,0]);
   await advance(allin,'call');
   assert.deepEqual(await tableAmounts(allin),{stacks:[0,0,0],bets:[1997,1497,997],pot:4500,collected:9});
   await advance(allin,'return',.5);
   assert.deepEqual(await tableAmounts(allin),{stacks:[0,0,0],bets:[1497,1497,997],pot:4000,collected:9});
   await advance(allin,'return');
   assert.deepEqual(await tableAmounts(allin),{stacks:[500,0,0],bets:[1497,1497,997],pot:4000,collected:9});
   assert.equal(await allin.locator('#stage .seat:not(.mine) .back').count(),4);
   assert.equal(await allin.evaluate(()=>state.hand.locked_board),0);
   const boardCount=()=>allin.evaluate(()=>[...document.querySelectorAll('#stage .board .card')].filter(
     x=>getComputedStyle(x).opacity==='1').length);
   await advanceTo('exposed');
   assert.equal(await boardCount(),0);
   assert.equal(await allin.locator('#stage .seat:not(.mine) .face').count(),4);
   assert.equal(await allin.locator('#stage .best-five,#stage .rank:visible,#stage .seat.won').count(),0);
   await advanceTo('flop');
   assert.deepEqual(await tableAmounts(allin),{stacks:[500,0,0],bets:[0,0,0],pot:4000,collected:4000});
   assert.equal(await allin.locator('#stage .seat.won,#stage .win,.results,.showdown-inspect').count(),0);
   assert.equal(await allin.isVisible('#room-panel'),false);
   assert.equal(await allin.locator('#stage .rank:visible').count(),0);
   assert.equal(await allin.locator('#stage .seat:not(.mine) .back').count(),0);
   assert.equal(await allin.locator('#stage .seat:not(.mine) .face').count(),4);
   assert.equal(await boardCount(),3);
   await shot(allin,'table-runout');
   await advanceTo('turn');
   assert.equal(await boardCount(),4);
   assert.equal(await allin.locator('#stage .best-five,#stage .rank:visible,#stage .seat.won').count(),0);
   await advanceTo('river');
   assert.equal(await boardCount(),5);
   assert.equal(await allin.locator('#stage .best-five,#stage .rank:visible,#stage .seat.won').count(),0);
   await advanceTo('five');
   assert.equal(await allin.locator('#stage .best-five').count(),5);
   assert.equal(await allin.locator('#stage .seat.won,.results').count(),0);
   await shot(allin,'table-five');
   await advanceTo('first-pot');
   const awarded=await allin.evaluate(()=>state.hand.events.find(e=>e.kind==='payout'));
   const intermediate=[500,0,0];
   intermediate[awarded.seat]+=awarded.amount;
   assert.deepEqual(await tableAmounts(allin),{stacks:intermediate,bets:[0,0,0],pot:4000,collected:3990-awarded.amount});
   assert.equal(await allin.locator('#stage .seat:not(.mine) .face').count(),4);
   assert.equal(await allin.locator('#stage .won').count(),1);
   assert.equal(await allin.locator('.results').count(),0);
   await advanceTo('end');
   await allin.waitForSelector('.split-awards');
   assert.deepEqual(await balances(),await allin.evaluate(()=>state.hand.seats.map(s=>s.stack)));
   await allin.click('.split-awards summary');
   const prizes=await allin.innerText('.split-awards');
   assert.ok(prizes.includes('主池')&&prizes.includes('边池 1'));
   const kinds=await allin.evaluate(()=>window.moves.map(m=>m.kind));
   assert.ok(kinds.includes('return')&&kinds.filter(k=>k==='payout').length>=2);
   await shot(allin,'table-pots');
   await allin.setViewportSize({width:320,height:700});
   await shot(allin,'table-pots-small');
   await allin.click('[aria-label="下一位摊牌玩家"]');
   assert.equal(await allin.locator('#stage .best-five').count(),5);
   // The main-pot winner has no claim to this deeper side pot. Both
   // eligible seats pair the aces, with the second kicker deciding it.
   const explanation=await allin.evaluate(()=>{
     const board=['Ac','4h','Ah','Js','2c'];
     const rows=[
       {i:0,seat:{name:'Player',cards:['9d','8c'],rank:[1,14,11,9,8,0],paid:1500}},
       {i:1,seat:{name:'Sam',cards:['7d','5h'],rank:[1,14,11,7,5,0],paid:1500}},
       {i:2,seat:{name:'Lee',cards:['Qh','Jh'],rank:[2,14,11,12,0,0],paid:1000}}
     ];
     const payout=[{seat:2,pot_index:0},{seat:0,pot_index:1}];
     return [showdownComparison(rows[0],rows,payout),showdownFive(board,rows[0].seat),
       showdownFive(['As','2s','3s','4s','Kd'],{cards:['5d','5s'],rank:[8,5,0,0,0,0]})];
   });
   assert.deepEqual(explanation,[{rank:9,text:'边池 1 · 踢脚牌 9 胜过 Sam 的 7'},
     ['Ac','Ah','Js','9d','8c'],['5s','4s','3s','2s','As']]);
   await allin.close();
   assert.deepEqual(errors,[]);
   console.log('Play, live wagers, card animation, settlement and table controls passed');
 } finally {if(browser)await browser.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
