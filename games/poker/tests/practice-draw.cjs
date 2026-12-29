'use strict';
// Play two genuine hands in sibling practice tabs. Comparing the first hand
// must disclose the second one even if the dealer gave it a different turn.
// Use POKERLAB_BIN + POKERLAB_STREET_PACK (T98 or full), or LIVEPORT.
// Optional --mobile checks a 390px viewport. SHOTS writes screenshots and JSON.
// No intercepted responses, preset draws, application state edits or AI overrides.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,writeFile}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

const pack='/api/study/practice-pack',hero='JsJc',shots=process.env.SHOTS;
const mobile=process.argv.includes('--mobile');
const viewed='pokerlab.practice.views.v1.local';
const question='#feedback:not([inert]) [data-answer]';
const suit=c=>c[0]+({s:'♠',c:'♣',d:'♦',h:'♥'})[c[1]];
const label=a=>a.label.replace(/^Check$/,'过牌').replace(/^Bet /,'下注 ')
  .replace(/^Fold$/,'弃牌').replace(/^Call /,'跟注 ').replace(/^Raise to /,'加注到 ');
function near(text,expected,eps=.000051){
  assert.ok(text.trim()&&Math.abs(Number(text)-expected)<=eps,text+' vs '+expected);
}
const snapshot=page=>page.evaluate(()=>['v2','frequency.v1'].map(
  v=>localStorage.getItem('pokerlab.practice.'+v+'.local')));
const exposures=page=>page.evaluate(k=>JSON.parse(localStorage.getItem(k)||'[]'),viewed);
async function shot(page,key){
  if(shots)await page.screenshot({path:path.join(shots,'practice-draw-'+key+'.png'),animations:'disabled'});
}

// Rebuild the path using only the public /view response from practice. Pot
// changes give each player's payments independently of the report's action.to.
function trace(doc,n){
  const parent=new Map(),moves=[],paid={oop:0,ip:0};
  for(const node of doc.result.nodes)for(const [i,a] of node.actions.entries()){
    const edges=a.child==null?a.runouts.map(r=>r.child):[a.child];
    for(const child of edges){
      assert.ok(child>node.id&&!parent.has(child));
      parent.set(child,{node,i});
    }
  }
  for(let child=n;child.id!==0;){
    const {node,i}=parent.get(child.id);
    paid[node.actor]+=child.pot-node.pot;
    moves.unshift(i);
    child=node;
  }
  assert.equal(n.pot,doc.request.pot+paid.oop+paid.ip);
  return {moves,paid:paid[n.actor]};
}

async function decision(page,doc){
  await page.waitForSelector(question);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  const table=await page.locator('.pr-table').evaluate(el=>{
    const cards=s=>Array.from(el.querySelectorAll(s+' .pr-card:not(.pr-slot)'),card=>
      card.classList.contains('pr-back')?'??':card.querySelector('b').textContent.replace('10','T')+
        ({'♣':'c','♠':'s','♦':'d','♥':'h'})[card.querySelector('span').textContent]);
    return {id:Number(el.dataset.node),board:cards('.pr-board'),hand:cards('.pr-hero').join(''),
      villain:cards('.pr-opponent'),actor:el.querySelector('.pr-hero').dataset.seat};
  });
  const n=doc.result.nodes[table.id],c=n.combos.find(h=>h.combo===hero);
  assert.deepEqual(table,{id:n.id,board:n.board,hand:hero,villain:['??','??'],actor:'oop'});
  assert.equal(n.actor,'oop');
  assert.ok(c?.reach>0);
  assert.equal(await page.locator('#compare-draw,[data-result]').count(),0);
  const actions=await page.locator('[data-answer]').evaluateAll(xs=>xs.map(x=>x.firstChild.textContent));
  assert.deepEqual(actions,n.actions.map(label));
  const index=n.actions.findIndex(a=>a.label==='Check'||a.label.startsWith('Call '));
  assert.ok(index>=0);
  return {n,c,index,...trace(doc,n)};
}
async function answer(page,q){
  await page.click('[data-answer="'+q.index+'"]');
  await page.waitForSelector('[data-result]');
  if(q.n.board.length===3)assert.equal(await page.locator('#compare-draw').count(),0);
  else assert.ok(await page.isVisible('#compare-draw'));
}
async function advance(player){
  const {p,views}=player,count=views.length;
  await p.click('#advance');
  await p.waitForSelector(question+',#pr-finish:not(:empty),#pr-alert:not(:empty)');
  assert.ok(await p.isVisible(question),await p.innerText('#feedback'));
  if(views.length!==count){
    assert.equal(views.length,count+1);
    const reply=views.at(-1);
    assert.equal(reply.status(),200);
    player.doc=await reply.json();
    assert.equal(player.doc.result.export_runout.length,views.length);
  }
  return decision(p,player.doc);
}
async function dealt(context,base,row){
  const p=await context.newPage(),views=[];
  p.on('response',r=>{if(r.url()===base+pack+'/view')views.push(r);});
  const query=new URLSearchParams({players:6,position:'HJ',scene:'face',hand:hero,ranks:'T98',through:1,mode:'action'});
  await p.goto(base+'/practice?'+query+'#flops');
  const single='[data-pack-single="'+row.entry+'"]';
  await p.waitForSelector(single);
  assert.ok(await p.isChecked('#pack-through'));
  const [flop]=await Promise.all([p.waitForResponse(base+pack+'/flop'),p.click(single)]);
  assert.equal(flop.status(),200);
  const player={p,views,doc:await flop.json()};
  const first=await decision(p,player.doc);
  assert.deepEqual(first.moves,[0,1]);
  assert.equal(first.n.actions[first.index].label,'Call 60');
  assert.equal(views.length,0);
  await answer(p,first);
  player.turn=await advance(player);
  assert.deepEqual(player.turn.moves,[0,1,1]);
  assert.equal(player.turn.n.board.length,4);
  assert.equal(player.turn.paid,60);
  assert.equal(await p.locator('.pr-open-study').count(),0);
  return player;
}

async function compare(player,q,base,row,root){
  const {p}=player,{moves,n,c,paid}=q,draw=n.board.at(-1);
  const stage=root?'river':'turn',prefix=n.board.slice(3,-1),offset=root?0:paid;
  const before=await snapshot(p),already=await exposures(p);
  if(root)await p.click('#pr-ev-origin');
  assert.equal(await p.getAttribute('#pr-ev-origin','aria-pressed'),String(!root));
  const feedback=await p.locator('[data-result] b').allTextContents();
  const ev=c.action_ev.map(v=>v+offset);
  assert.equal(feedback.length,ev.length);
  feedback.forEach((v,i)=>near(v,ev[i]));
  await shot(p,stage+'-answer');
  const ctx=p.context();
  // Install the response listener before the new tab exists. A cached archive
  // can otherwise answer before Playwright delivers the page event.
  const [lab,response]=await Promise.all([ctx.waitForEvent('page'),
    ctx.waitForEvent('response',r=>r.url()===base+pack+'/sweep'),p.click('#compare-draw')]);
  try{
    assert.equal(response.status(),200);
    assert.equal(response.request().frame().page(),lab);
    assert.deepEqual(response.request().postDataJSON(),{entry:row.entry,line:row.line,runout:prefix,path:moves});
    const {result}=await response.json();
    assert.deepEqual(result.path,moves);
    assert.deepEqual(result.export_runout,prefix);
    const target=result.nodes.find(x=>x.board.at(-1)===draw);
    assert.equal(target.source_id,n.source_id);
    assert.deepEqual(target.board,n.board);
    assert.deepEqual(target.combos.find(h=>h.combo===hero),c);
    await lab.waitForSelector('#sr-detail:visible,#sr-status.bad,#problem:visible');
    assert.equal(lab.url(),base+'/lab');
    assert.ok(await lab.isVisible('#sr-detail'),await lab.innerText('#sr-status'));
    assert.equal(await lab.inputValue('#sr-holding'),hero);
    assert.deepEqual(await lab.locator('.sr-board .sr-card').allTextContents(),n.board.slice(0,-1).map(suit));
    assert.equal(await lab.getAttribute('#sr-grid [aria-pressed=true]','data-draw'),draw);
    assert.match(await lab.innerText('#sr-context'),new RegExp('底池 '+n.pot+'.*'+(root?'起点':'此刻')+' EV'));
    const details=await lab.locator('#sr-detail [data-index]').evaluateAll(xs=>xs.map(el=>({
      action:el.firstElementChild.textContent.trim(),ev:el.querySelector('b').textContent})));
    assert.deepEqual(details.map(r=>r.action),n.actions.map(label));
    details.forEach((r,i)=>near(r.ev,ev[i]));
    const active=result.nodes.filter(x=>x.weight>0&&x.combos.some(h=>h.combo===hero&&h.reach>0));
    const expected=active.map(x=>['3/deep',row.line,x.source_id,hero,x.board.slice(3).join('')].join('/'));
    assert.equal(active.length,await lab.locator('#sr-grid [data-draw]:enabled').count());
    assert.ok(active.length>1);
    const mass=x=>x.weight*x.combos.find(h=>h.combo===hero).reach;
    const total=active.reduce((sum,x)=>sum+mass(x),0);
    const [chance,policy]=await lab.locator('#sr-detail .sr-info > span > b').allTextContents();
    assert.ok(chance.endsWith('%'));
    near(chance.slice(0,-1),100*mass(target)/total);
    near(policy,c.strategy.reduce((sum,v,i)=>sum+v*ev[i],0));
    for(const blocked of [...n.board.slice(0,-1),...hero.match(/../g)]){
      assert.ok(await lab.isDisabled('#sr-grid [data-draw="'+blocked+'"]'));
    }
    const marked=[...new Set([...already,...expected])].sort();
    assert.deepEqual((await exposures(p)).sort(),marked);
    assert.deepEqual((await exposures(lab)).sort(),marked);
    assert.equal(await lab.innerText('#sr-train'),'明牌复习');
    assert.ok(await lab.locator('#street-report').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    await shot(lab,stage+'-comparison');
    if(mobile){
      await lab.locator('#sr-detail').scrollIntoViewIfNeeded();
      await shot(lab,stage+'-detail');
    }
    await lab.click('#sr-close');
    assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed=true]','data-suit'),hero);
    const values=await lab.locator('#range-hand .rv-grid > span:nth-child(4n+3)').allTextContents();
    assert.equal(values.length,ev.length);
    values.forEach((v,i)=>near(v,ev[i],.00056));
    return {board:n.board,hero,path:moves,source:n.source_id,paid,root,ev,policy,chance,exposed:expected.length};
  }finally{
    await lab.close();
    await p.bringToFront();
    assert.deepEqual(await snapshot(p),before);
    assert.deepEqual(await p.locator('[data-result] b').allTextContents(),feedback);
    assert.equal(await p.getAttribute('.pr-table','data-node'),String(n.id));
    assert.ok(await p.isVisible('#advance'));
  }
}

async function run(base,browser){
  const catalog=await (await fetch(base+pack)).json();
  const row=catalog.entries.find(r=>r.street_bytes>0&&r.pot===181&&r.board.join('')==='Ts9h8d');
  assert.ok(row,'mount a street pack containing six-player Ts9h8d');
  const viewport=mobile?{width:390,height:860}:{width:1360,height:970};
  const context=await browser.newContext({viewport,reducedMotion:'reduce'});
  context.setDefaultTimeout(20000);
  const errors=[],sweeps=[];
  context.on('weberror',e=>errors.push(e.error().message));
  context.on('request',req=>{
    const u=new URL(req.url());
    if(!u.pathname.startsWith('/api/')||req.method()==='GET')return;
    if(u.origin!==base||req.method()!=='POST'||!['/flop','/view','/sweep'].some(s=>u.pathname===pack+s))
      errors.push(req.method()+' '+u.pathname);
    if(u.pathname.endsWith('/sweep'))sweeps.push(req);
  });
  try{
    const main=await dealt(context,base,row),other=await dealt(context,base,row),p=main.p;
    await p.bringToFront();
    assert.equal(sweeps.length,0);
    assert.deepEqual(await exposures(p),[]);
    await answer(p,main.turn);
    const score=await snapshot(p);
    const turn=await compare(main,main.turn,base,row,false);
    // A second, independently dealt question is already open. Wait for the
    // browser's real cross-tab storage event, then answer it without reloading.
    await other.p.bringToFront();
    await other.p.waitForSelector('.pr-open-study');
    assert.match(await other.p.innerText('.pr-open-study'),/明牌复习/);
    await shot(other.p,'disclosed');
    await answer(other.p,other.turn);
    assert.match(await other.p.innerText('.pr-open-study'),/明牌复习.*不计入首答.*不增减错题/);
    assert.deepEqual(await snapshot(other.p),score);
    await other.p.close();
    await p.bringToFront();
    let river=await advance(main);
    if(river.n.board.length===4){
      // The AI bet after the check. Pay that actual bet before the river.
      assert.match(river.n.actions[river.index].label,/^Call /);
      await answer(p,river);
      river=await advance(main);
    }
    assert.equal(river.n.board.length,5);
    assert.deepEqual(river.n.board.slice(0,4),turn.board);
    assert.equal(await p.locator('.pr-open-study').count(),0);
    await answer(p,river);
    const last=await compare(main,river,base,row,true);
    await p.click('#advance');
    await p.waitForSelector('#pr-hand-review:visible,'+question);
    if(await p.isVisible(question)){
      await answer(p,await decision(p,main.doc));
      if(await p.isVisible('#advance'))await p.click('#advance');
    }
    await p.waitForSelector('#pr-hand-review');
    assert.deepEqual(await snapshot(p),score);
    assert.equal(main.views.length,2);
    assert.equal(sweeps.length,2);
    assert.deepEqual(errors,[]);
    return {entry:row.entry,viewport,turn,otherTurn:other.turn.n.board.at(-1),river:last};
  }catch(error){
    if(errors.length)console.error(errors);
    throw error;
  }finally{await context.close();}
}

(async()=>{
  let server,browser;
  try{
    let base;
    if(process.env.LIVEPORT){
      const port=Number(process.env.LIVEPORT);
      assert.ok(Number.isInteger(port)&&port>0&&port<=65535);
      base='http://127.0.0.1:'+port;
    }else{
      const {POKERLAB_BIN:bin,POKERLAB_STREET_PACK:archive}=process.env;
      assert.ok(bin&&archive,'Set POKERLAB_BIN and POKERLAB_STREET_PACK or LIVEPORT');
      const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('POKERLAB_')));
      server=spawn(bin,['--bind','127.0.0.1:0','--no-preflop-library','--street-pack',path.resolve(archive)],
        {windowsHide:true,env,stdio:['ignore','pipe','inherit']});
      const [line]=await once(server.stdout,'data',{signal:AbortSignal.timeout(30000)});
      base=String(line).trim().split(/\s+/)[1];
      assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
    }
    if(shots)await mkdir(shots,{recursive:true});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const result=await run(base,browser);
    console.log(JSON.stringify(result));
    if(shots)await writeFile(path.join(shots,'practice-draw.json'),JSON.stringify(result,null,2)+'\n');
  }finally{await browser?.close();server?.kill();}
})().catch(error=>{console.error(error);process.exitCode=1;});
