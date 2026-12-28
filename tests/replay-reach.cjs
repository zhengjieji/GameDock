// A four-player hand from the real API, then Chromium replay of the two
// participating players' own redacted histories. No precomputed solution.
'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {readFile,mkdir}=require('node:fs/promises');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0','--workstation'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data'),url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined,
      args:['--disable-background-networking']});
    const context=await browser.newContext({viewport:{width:1360,height:930},reducedMotion:'reduce'});
    context.setDefaultTimeout(20000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:lab|(?:lab|replay|practice|range-view|styles)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const jobs=[],books=[],errors=[],answers=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    context.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')jobs.push(r.postDataJSON());
      if(r.url()===url+'/api/study/book_ranges')books.push(r.postDataJSON());
    });
    context.on('response',r=>{
      if(r.url()===url+'/api/study/book_ranges')answers.push(r.json());
    });
    async function api(route,data,session){
      const headers=session?{'X-Room':session.room,'X-Token':session.token}:{};
      const r=await context.request.fetch(url+'/api/'+route,{headers,data,method:data?'POST':'GET'});
      assert.ok(r.ok(),await r.text().then(t=>r.ok()?'':t.slice(0,180)));
      return r.json();
    }
    const host=await api('create',{name:'PrivateA',capacity:4,bots:0,sb:20,bb:50,ante:2,
      min_buy_in:1000,max_buy_in:10000,buy_in:5000});
    const people=[host];
    for(const [i,buy_in] of [4000,4500,4700].entries()){
      people.push(await api('join',{name:'Private'+i,buy_in,room:host.room}));
    }
    async function state(i){return api('state',undefined,people[i]);}
    async function act(i,action,to){
      const before=await state(i);
      if(action!=='start')assert.equal(before.hand.actor,i);
      await api('command',{action,seq:before.seq,...(to?{to}:{})},people[i]);
    }
    await act(0,'start');
    await act(3,'fold');await act(0,'raise_to',127);await act(1,'fold');await act(2,'call');
    await act(2,'check');await act(0,'raise_to',97);await act(2,'raise_to',211);await act(0,'call');
    await act(2,'check');await act(0,'check');
    await act(2,'raise_to',331);await act(0,'fold');
    const bb=await state(2),btn=await state(0);
    assert.equal(btn.hand.street,'finished');
    const origin=await context.newPage();
    await origin.goto(url+'/#replay');
    async function shot(p,name){
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true,animations:'disabled'});
    }
    async function enter(view,street,move){
      const {me,replay}=view;
      const index=replay.findIndex((h,i)=>h.street===street&&h.actor===me&&replay[i+1]?.events[0]?.kind===move);
      assert.ok(index>0);
      await origin.setInputFiles('#history-file',{name:'record.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({me,replay}))});
      await origin.waitForFunction(()=>document.getElementById('seek')?.value==='0');
      await origin.locator('#seek').evaluate((e,i)=>{e.value=i;e.dispatchEvent(new Event('input'));},index);
      assert.ok(await origin.isVisible('[data-replay=study]'),await origin.innerText('#study-unavailable'));
      const popup=context.waitForEvent('page');
      await origin.click('[data-replay=study]');
      const p=await popup;
      await p.waitForSelector('#review-origin:visible,#problem:visible');
      assert.ok(await p.isHidden('#problem'),await p.innerText('#problem'));
      assert.equal(p.url(),url+'/lab');
      assert.equal(await p.inputValue('#raw-range'),'');
      return p;
    }
    async function save(p,selector){
      const wait=p.waitForEvent('download');
      await p.click(selector);
      return readFile(await (await wait).path());
    }
    async function solveManual(p,paid=0){
      // Deliberately small, edited ranges. The full book ranges are checked
      // for exact transfer below, never replaced to fake a full-range solve.
      const known=await p.evaluate(()=>[...fromReplay.board,...comboParts(fromReplay.hero)]);
      const deck=[...'23456789TJQKA'].flatMap(r=>[...'shdc'].map(s=>r+s)).filter(c=>!known.includes(c));
      await p.click('#range-entry summary');
      await p.fill('#raw-range',deck.slice(0,2).join('')+' '+deck.slice(2,4).join(''));
      await p.click('#apply');
      await p.fill('#iterations','3');
      if(known.length===5){
        await p.check('#large_tree');
        await p.click('#street-menus summary');
        await p.check('#menu-turn-on');
        await p.fill('#menu-turn-bets','');
        await p.check('#menu-turn-all_in');
      }
      await p.click('#run');
      await p.waitForSelector('#review-answer:visible,#problem:visible');
      assert.ok(await p.isHidden('#problem'),await p.innerText('#problem'));
      const answer=await p.innerText('#review-answer');
      assert.match(answer,/原行动.*EV.*相差/);
      const checked=await p.evaluate(()=>{
        const n=nodes.get(route.at(-1).id),hero=sortHand(fromReplay.hero);
        const row=n.combos.find(c=>sortHand(c.combo)===hero);
        return {actions:n.actions.map(a=>a.label),ev:row.action_ev,actor:n.actor,
          selected:sortHand(document.querySelector('#range-hand [data-suit][aria-pressed=true]').dataset.suit)===hero,
          path:route.slice(1).map(x=>x.desc)};
      });
      assert.equal(checked.selected,true);
      const displayed=await p.locator('#review-values span').allTextContents();
      assert.equal(displayed.length,checked.ev.length);
      displayed.forEach((s,i)=>assert.equal(s.split('EV ')[1].split(' ')[0],String(+(checked.ev[i]+paid).toFixed(4))));
      if(paid){
        assert.ok((await p.innerText('#ev-paid')).includes(String(paid)));
        await p.click('#ev-root');
        const original=await p.locator('#review-values span').allTextContents();
        original.forEach((s,i)=>assert.equal(s.split('EV ')[1].split(' ')[0],String(+checked.ev[i].toFixed(4))));
        await p.click('#ev-current');
        assert.deepEqual(await p.locator('#review-values span').allTextContents(),displayed);
      }
      return {checked,answer};
    }
    let page=await enter(bb,'flop','raise');
    assert.equal(books.length,0);
    assert.equal(jobs.length,0);
    assert.equal(await page.inputValue('#pot'),'282');
    assert.equal(await page.inputValue('#stack'),'4371');
    assert.ok(await page.isVisible('#review-book'));
    await page.click('#review-book');
    await page.waitForSelector('#review-manual:visible,#review-error:visible');
    assert.ok(await page.isHidden('#review-error'),await page.innerText('#review-error'));
    assert.equal(jobs.length,0);
    const flop=bb.replay.find(f=>f.street==='flop');
    assert.deepEqual(books,[{players:4,sb:20,bb:50,ante:2,stacks:[4700,5000,4000,4500],board:flop.board,
      history:[{action:'fold'},{action:'raise_to',to:127},{action:'fold'},{action:'call'}]}]);
    const book=await answers[0],full=await page.evaluate(()=>build());
    assert.deepEqual(full.oop,book.oop);
    assert.deepEqual(full.ip,book.ip);
    assert.deepEqual(full.exact_actions,[{path:[0],to:[97]},{path:[0,97],to:[211]}]);
    assert.match(await page.innerText('#review-help'),/127/);
    await shot(page,'review-book');
    for(const width of [390,320,1360]){
      await page.setViewportSize({width,height:930});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
      await page.click('#run',{trial:true});
      if(width===390)await shot(page,'review-mobile');
    }
    await page.click('#review-manual');
    assert.equal(await page.inputValue('#raw-range'),'');
    const {checked,answer}=await solveManual(page);
    assert.match(answer,/加注到 211/);
    assert.deepEqual(checked.path,['OOP 过牌','IP 下注 97']);
    assert.ok(checked.actions.includes('Raise to 211'));
    await shot(page,'review-raise');
    const snapshot=JSON.parse(await save(page,'#save-all'));
    const checkpoint=await save(page,'#download-checkpoint');
    assert.deepEqual(snapshot.request.exact_actions,full.exact_actions);
    await page.click('#edit');
    await page.click('#exact-actions summary');
    await page.fill('#exact-to-1','212');
    assert.deepEqual((await page.evaluate(()=>build())).exact_actions[1].to,[212]);
    await page.click('#exact-reset');
    await page.click('#file-menu summary');
    assert.deepEqual(JSON.parse(await save(page,'#save')).exact_actions,full.exact_actions);
    await page.reload();
    await page.setInputFiles('#file',{name:'snapshot.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(snapshot))});
    await page.waitForSelector('#browser:visible');
    assert.deepEqual(await page.evaluate(()=>build().exact_actions),full.exact_actions);
    await page.setInputFiles('#checkpoint-file',{name:'from-replay.rrcp',mimeType:'application/octet-stream',buffer:checkpoint});
    await page.waitForSelector('#checkpoint-dialog[open]');
    await page.fill('#resume-iterations','4');
    await page.click('#resume-run');
    await page.waitForFunction(()=>!busy&&solved.result.iterations===4);
    assert.deepEqual(await page.evaluate(()=>solved.request.exact_actions),full.exact_actions);
    await page.close();
    for(const [view,street,kind,pattern,steps] of [
      [bb,'flop','check',/原行动 · 过牌/,0],
      [btn,'flop','bet',/原行动 · 下注 97/,1],
      [btn,'flop','call',/原行动 · 跟注 114/,3],
      [btn,'river','fold',/原行动 · 弃牌/,1]
    ]){
      page=await enter(view,street,kind);
      assert.ok(await page.isVisible('#review-book'));
      assert.equal(await page.isVisible('#review-flop'),street!=='flop');
      const result=await solveManual(page,kind==='call'?97:0);
      assert.match(result.answer,pattern);
      assert.equal(result.checked.path.length,steps);
      if(['call','fold'].includes(kind))assert.equal(result.checked.actions.length,3);
      await page.close();
    }
    assert.equal(books.length,1);
    // The current street is still usable if an earlier transfer cannot
    // be reconstructed, but never suggest ranges from the broken history.
    const incomplete=structuredClone(btn);
    incomplete.replay.find(h=>h.street==='turn').events[0].amount++;
    page=await enter(incomplete,'river','fold');
    assert.ok(await page.isHidden('#review-book'));
    assert.ok(await page.isHidden('#review-flop'));
    assert.deepEqual(await page.evaluate(()=>[fromReplay.book,fromReplay.prior]),[undefined,undefined]);
    assert.equal(await page.inputValue('#pot'),'704');
    assert.equal(books.length,1);
    await page.close();
    // A second real hand with one big blind remaining on the flop.
    // The small remaining stack keeps the FULL, unfiltered two ranges
    // practical in CI. A shove must also be a traversable prior action.
    const dealer=await api('create',{name:'Button',capacity:2,bots:0,sb:1,bb:2,
      min_buy_in:102,max_buy_in:102,buy_in:102});
    const big=await api('join',{name:'Blind',buy_in:102,room:dealer.room});
    people.splice(0,people.length,dealer,big);
    await act(0,'start');
    await act(0,'raise_to',100);await act(1,'call');
    await act(1,'all_in');await act(0,'call');
    const headsUp=await state(0);
    page=await enter(headsUp,'flop','call');
    await page.setViewportSize({width:390,height:850});
    await page.click('#review-book');
    await page.waitForSelector('#review-manual:visible,#review-error:visible');
    assert.ok(await page.isHidden('#review-error'),await page.innerText('#review-error'));
    assert.equal(books[1].buy_in,102);
    assert.equal(books[1].stacks,undefined);
    const huBook=await answers[1];
    await page.fill('#iterations','2');
    await page.click('#run');
    await page.waitForSelector('#review-answer:visible,#problem:visible',{timeout:45000});
    assert.ok(await page.isHidden('#problem'),await page.innerText('#problem'));
    assert.deepEqual(jobs.at(-1).oop,huBook.oop);
    assert.deepEqual(jobs.at(-1).ip,huBook.ip);
    assert.deepEqual(jobs.at(-1).exact_actions,[{path:[],to:[2]}]);
    assert.equal(huBook.ip.length,1176);
    assert.match(await page.innerText('#review-answer'),/原行动 · 跟注 2.*EV.*相差/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
    assert.equal(await page.locator('#review-values span').count(),2);
    await shot(page,'review-full');
    console.log('FULL REPLAY OK · '+huBook.oop.length+' / '+huBook.ip.length+' weighted hands, all-in to call');
    await page.close();
    const before=jobs.length;
    assert.ok(await origin.isHidden('[data-replay=choose]'));
    async function retrain(){
      const next=context.waitForEvent('page');
      await origin.click('[data-replay=drill]');
      const quick=await next;
      await quick.waitForSelector('#quick-edit:enabled');
      assert.ok(await quick.isEnabled('#quick-start'),await quick.innerText('#quick-state'));
      assert.ok(await quick.isHidden('#builder'));
      assert.ok(await quick.isHidden('#browser'));
      assert.equal(await quick.locator('#quick-board .card').count(),3);
      assert.equal(await quick.locator('#quick-hand .card').count(),2);
      assert.match(await quick.innerText('#quick-pot'),/底池 202 .*跟注需 2/);
      assert.equal(jobs.length,before);
      return quick;
    }
    page=await retrain();
    await page.click('#quick-edit');
    assert.ok(await page.isVisible('#review-manual'));
    assert.deepEqual(await page.evaluate(()=>build().ip),huBook.ip);
    await page.close();
    page=await retrain();
    for(const width of [320,1360,390]){
      await page.setViewportSize({width,height:850});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
      await shot(page,'retrain-'+width);
    }
    await page.click('#quick-start');
    await page.waitForSelector('#drill[open] [data-answer],#problem:visible',{timeout:75000});
    assert.ok(await page.isHidden('#problem'),await page.innerText('#problem'));
    assert.equal(jobs.length,before+1);
    assert.deepEqual(jobs.at(-1).ip,huBook.ip);
    assert.deepEqual(jobs.at(-1).oop,huBook.oop);
    assert.equal(jobs.at(-1).iterations,100);
    assert.equal(await page.locator('#pr-original,[data-result]').count(),0);
    assert.ok(await page.isHidden('#review-answer'));
    await page.click('[data-answer="0"]');
    assert.match(await page.innerText('#pr-original'),/跟注 2/);
    assert.equal(await page.locator('[data-result]').count(),2);
    await page.click('#close');
    await page.waitForSelector('#review-answer:visible');
    assert.match(await page.innerText('#review-answer'),/原行动 · 跟注 2.*EV.*相差/);
    assert.deepEqual(errors,[]);
    console.log('REPLAY OK · four dealt, uneven stacks, antes, exact amounts, weighted transfer, check/bet/raise/call/fold EV, archive and resume');
  }finally{if(browser)await browser.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
