'use strict';
// Keep the actual opener, replay parser and report listeners. Use local
// documents in the study tabs to control only the handshake and replies.
// No server, HTTP solver or GPU is required for these ordering checks.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {readFile}=require('node:fs/promises');
const path=require('node:path');
const vm=require('node:vm');
const web=file=>path.join('apps/web',file);
const frame=i=>'#hand-report [data-frame="'+i+'"]';
const origin='http://127.0.0.1:47519';

async function checkChannels(){
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
  try{
    const context=await browser.newContext({reducedMotion:'reduce'});
    context.setDefaultTimeout(5000);
    const errors=[],unexpected=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
    await context.route('**/*',r=>{
      const u=new URL(r.request().url()),file=u.pathname.slice(1);
      if(u.origin===origin&&r.request().method()==='GET'){
        if(!file||/^[\w-]+\.(?:js|css)$/.test(file))
          return r.fulfill({path:web(file||'index.html')});
        if(file==='api/auth/session')return r.fulfill({json:{required:false}});
        if(file==='lab')return r.fulfill({contentType:'text/html',body:'<!doctype html><title>Study channel</title>'});
      }
      unexpected.push(r.request().method()+' '+u.pathname);
      return r.abort();
    });
    const home=await context.newPage();
    await home.goto(origin+'/#replay');
    await home.setInputFiles('#history-file','docs/examples/BB-replay.json');
    await home.click('#hand-report-open');
    async function open(i){
      const tab=context.waitForEvent('page');
      await home.click(frame(i)+' [data-hand-drill]');
      const child=await tab;
      await child.waitForURL(/\/lab#retrain-[a-f0-9]{32}$/);
      const key=await child.evaluate(()=>{
        if(window.opener)throw Error('The study tab retained its opener');
        const id=location.hash.slice('#retrain-'.length);
        const review=window.reviewChannel=new BroadcastChannel('pokerlab-review-'+id);
        review.onmessage=({data})=>{window.spot=data;};
        window.returnChannel=new BroadcastChannel('pokerlab-solved-'+id);
        return id;
      });
      return {child,key};
    }
    // The watcher is installed on the receiving page after its real
    // listener. Await delivery even when a superseded tab gets no reply.
    async function post({child,key},channel,data){
      await home.evaluate(name=>{
        const witness=new BroadcastChannel(name);
        window.observed=new Promise(resolve=>{
          witness.onmessage=()=>{witness.close();resolve(true);};
          setTimeout(()=>resolve(false),3000);
        });
      },'pokerlab-'+channel+'-'+key);
      await child.evaluate(({channel,data})=>{
        (channel==='review'?window.reviewChannel:window.returnChannel).postMessage(data);
      },{channel,data});
      assert.ok(await home.evaluate(()=>window.observed),'broadcast was not delivered');
    }
    async function ready(tab,expected){
      await post(tab,'review','ready');
      if(!expected)return;
      await tab.child.waitForFunction(()=>!!window.spot);
      const data=await tab.child.evaluate(()=>window.spot);
      assert.equal(data.report,true);
      assert.equal(data.hero,'7d5h');
      assert.deepEqual(data.board,['2d','5d','6d']);
      assert.deepEqual(data.path,expected);
    }
    async function reply(tab,ev,second=false){
      const action=(label,to,value)=>({label,to,ev:value,frequency:.5,verdict:'仅供比较'});
      const common={board:['2d','5d','6d'],paid:0,uncertain:true,reason:'ordering fixture'};
      const spots=[{...common,index:0,pot:10,actions:[action('Check',0,ev),action('Bet 5',5,1)]}];
      if(second)spots.push({...common,index:1,pot:15,actions:[action('Fold',0,0),action('Call 5',5,ev+1)]});
      await post(tab,'solved',{side:'oop',combo:'7d5h',iterations:100,spots});
    }
    async function displayed(i,expected){
      const ev=await home.locator(frame(i)+' [data-hand-policy][data-original=true]')
        .evaluateAll(rows=>rows.map(row=>Number(row.dataset.ev)));
      assert.deepEqual(ev,[expected],'wrong solve on frame '+i);
    }
    // Same frame: A was requested first, B becomes ready first. The late
    // A handshake must not close B's receiver or overwrite its answer.
    const a=await open(3),b=await open(3);
    assert.notEqual(a.key,b.key);
    await ready(b,[]);await ready(a,null);
    await reply(b,7);await displayed(3,7);
    await reply(a,2);await displayed(3,7);
    // Different source decisions can both supply the earlier spot.
    // Use click order for that overlap as well, not handshake order.
    const c=await open(3),d=await open(5);
    await ready(d,[0,5]);await ready(c,null);
    await reply(d,6,true);await displayed(3,6);await displayed(5,7);
    await reply(c,3);await displayed(3,6);await displayed(5,7);
    assert.equal(await home.locator('[data-hand-solved][open]').count(),2);
    assert.ok(await home.isHidden('#hr-focus'));
    // A higher point estimate on an uncertain branch is not a mistake.
    // The later decision's practice grade controls the direct redo.
    for(const missed of [false,true]){
      const e=await open(5);
      await ready(e,[0,5]);
      const action=(label,to,ev,verdict)=>({label,to,ev,verdict,frequency:ev<0?0:1});
      const common={board:['2d','5d','6d'],paid:0,reason:''};
      const callEV=missed?-3:-.01;
      const spots=[
        {...common,index:0,pot:10,uncertain:true,missed:false,
          actions:[action('Check',0,-7,'仅供比较'),action('Bet 5',5,1,'仅供比较')]},
        {...common,index:1,pot:15,uncertain:false,missed,
          actions:[action('Fold',0,0,'正确'),action('Call 5',5,callEV,missed?'需要复练':'接近最高 EV')]}
      ];
      await post(e,'solved',{side:'oop',combo:'7d5h',iterations:300,spots});
      await displayed(5,callEV);
      const choice=home.locator(frame(5)+' [data-hand-policy][data-original=true]');
      assert.ok(await choice.isVisible());
      assert.equal(await choice.getAttribute('data-frequency'),'0');
      assert.equal(await choice.getAttribute('data-loss'),String(-callEV));
      assert.equal(await choice.locator('td').last().innerText(),(-callEV).toFixed(2));
      assert.equal(await home.isVisible('#hr-focus'),missed);
    }
    assert.equal(await home.getAttribute('#hr-focus','data-pick'),'5');
    assert.match(await home.innerText('#hr-view'),/求解 EV 差 3\.00/);
    await home.click('#hr-filter');
    assert.equal(await home.locator('#hand-report [data-frame]:visible').count(),1);
    await home.click('#hr-focus');
    await home.click('[data-policy-answer="0"]');
    await home.waitForSelector('[data-policy-result]');
    assert.equal(await home.getAttribute('[data-policy-result]','data-loss'),'0');
    assert.equal(await home.locator('[data-policy-row]').count(),2);
    await home.click('#hand-report-open');
    await displayed(5,-3);
    assert.deepEqual(errors,[]);
    assert.deepEqual(unexpected,[]);
    console.log('PASS report channels · overlap, confidence, solved-action EV gaps and direct redo');
  }finally{await browser.close();}
}

async function checkPrices(){
  const context=vm.createContext({window:{addEventListener(){}},el:()=>({addEventListener(){}}),fmt:String});
  // Give this test access to the internal conversion, without replacing it
  // or adding public methods to the web client.
  for(const file of ['review.js','hand-review.js']){
    const code=await readFile(web(file),'utf8');
    vm.runInContext(code.replace('window.handReview={','window.policyMove=policyMove; window.solution=solution; window.handReview={'),
      context,{filename:file});
  }
  const {policyMove,riverReview,solution}=context.window;
  assert.equal(typeof policyMove,'function');
  let count=0;
  function spot({stack=10,cap=100,path=[],min=20,cover,canJam=true}={}){
    const bet=path.at(-2)||0,price=path.at(-1)||0;
    const call=Math.min(cap,price)-bet;
    const facing=price===stack&&!!cover;
    const other=facing?cover:price;
    const h={actor:1,street:'flop',seats:[
      {bet:other,paid:100+other,stack:facing?0:stack-other},
      {bet,paid:100+bet,stack:cap-bet}],
      legal:{check:!call,call_add:call,min_raise_to:min,max_raise_to:min==null?null:cap,all_in:canJam}};
    const drill={path,stack,original:cover&&!facing?{kind:price?'raise':'bet',to:stack}:
      price?{kind:'call',to:price}:{kind:'check'}};
    if(cover)drill.cover={to:cover,amount:cover-(facing?0:bet),all_in:facing||cover===cap};
    return {h,drill};
  }
  function verify(row,label,effective,action,nominal){
    const pick=policyMove(row,{label,to:effective});
    count++;
    if(!action)return assert.equal(pick,null,label);
    assert.equal(pick.action,action,label);
    assert.equal(pick.to,action==='raise_to'?nominal:0,label);
    const seat=row.h.seats[1],before={...seat};
    let display;
    riverReview.showChoice(row.h,pick,(event,after)=>{display={event,after};});
    assert.equal(display.event.to,nominal,label);
    assert.equal(display.event.amount,nominal-before.bet,label);
    assert.equal(display.after.stack,before.stack-display.event.amount,label);
    assert.equal(display.after.paid,before.paid+display.event.amount,label);
    assert.equal(display.event.all_in,display.after.stack===0,label);
    assert.deepEqual(seat,before,'preview mutated the replay');
  }
  // At 10/20 both players committed 100 preflop. The opponent has 10
  // left, the bettor has 100. The smallest legal bet is still 20.
  verify(spot(),'All-in 10',10,'raise_to',20);
  verify(spot({cover:65}),'All-in 10',10,'raise_to',65);
  verify(spot({cover:100}),'All-in 10',10,'all_in',100);
  verify(spot({cap:15,min:null}),'All-in 10',10,'all_in',15);
  verify(spot({stack:60}),'All-in 60',60,'raise_to',60);
  verify(spot({stack:60}),'Bet 10',10,null);
  // Already paid 20 and facing 40. The rival has 7 left. A full raise
  // is to 60, unless the bettor has to commit their last chips instead.
  const facing={stack:47,path:[20,40],min:60};
  verify(spot(facing),'All-in 47',47,'raise_to',60);
  verify(spot({...facing,cover:90}),'All-in 47',47,'raise_to',90);
  verify(spot({...facing,cap:50,min:null}),'All-in 47',47,'all_in',50);
  verify(spot({...facing,min:null,canJam:false}),'All-in 47',47,null);
  verify(spot({stack:95,path:[20,40],min:60}),'Raise to 68',68,'raise_to',68);
  // Facing someone else's cover never converts a call to their full bet.
  const short=spot({stack:60,cap:60,path:[20,60],min:null,cover:90});
  verify(short,'Call 40',60,'call',60);
  verify(short,'Fold',0,'fold',20);
  verify(short,'Call 70',90,null);
  // A prior investment of 20 belongs to the pot at this decision. The
  // solver's values start at the flop root. Folding costs nothing further.
  const covered=spot({...facing,cover:90});
  const solved=solution({index:2,paid:20,uncertain:false,missed:true,actions:[
    {label:'Fold',ev:-20,frequency:0},
    {label:'Call 20',ev:-16,frequency:1},
    {label:'All-in 47',ev:-19,frequency:0,verdict:'需要复练'}
  ]},100,{n:3},covered.drill);
  assert.deepEqual(Array.from(solved.rows,r=>r.ev),[0,4,1]);
  assert.equal(solved.rows[2].label,'加注到 90（有效 47）');
  assert.equal(solved.gap,3);
  assert.equal(solved.best,1);
  console.log('PASS report prices · '+count+' nominal bets, covers, minimum raises, short stacks and previews');
}

(async()=>{await checkPrices();await checkChannels();})().catch(e=>{console.error(e);process.exitCode=1;});
