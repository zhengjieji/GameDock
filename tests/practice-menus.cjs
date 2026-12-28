// Real Chromium + the local solver. Enable the 255,790-node job explicitly
// with POKERLAB_TEST_WORKSTATION=1. No API responses are stubbed.
'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
const large=process.env.POKERLAB_TEST_WORKSTATION==='1';
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const dual={street:'flop',bets:[33,75],raises:[70],max_raises:1,allow_all_in:false};
const custom=[dual,...['turn','river'].map((street,i)=>({street,bets:[i?33:75],raises:[],max_raises:0,allow_all_in:false}))];
const slot='pokerlab.practice.v2.local';

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0',...(large?['--workstation']:[])],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const context=await browser.newContext({viewport:{width:1360,height:960},reducedMotion:'reduce'});
    context.setDefaultTimeout(large?150000:35000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:practice|lab|(?:practice|lab|styles|session|range-view)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],requests=[],books=[],solves=[],views=[],plans=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
    const p=await context.newPage();
    p.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')requests.push(r.postDataJSON());
    });
    p.on('response',async r=>{
      if(!r.ok())return;
      if(r.url()===url+'/api/jobs/estimate')plans.push({plan:await r.json(),config:r.request().postDataJSON()});
      if(r.url()===url+'/api/study/book_ranges')books.push(await r.json());
      if(!r.url().startsWith(url+'/api/jobs/'))return;
      if(r.url().endsWith('/view'))views.push((await r.json()).result);
      else if(r.request().method()==='GET'){
        const data=await r.json();
        if(data.status==='done')solves.push(data.result);
      }
    });
    await p.addInitScript(()=>{Math.random=()=>0;});
    const record=()=>p.evaluate(k=>JSON.parse(localStorage.getItem(k)),slot);
    const shot=async(name,fullPage=true)=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),animations:'disabled',fullPage});
    };
    const wait=async()=>{
      await p.waitForSelector('[data-answer]:visible,#preparing .pr-failure:visible,#pr-alert:not(:empty):visible,#pr-finish:not(:empty):visible');
      for(const s of ['#preparing','#pr-alert','#pr-finish'])if(await p.isVisible(s))throw Error(await p.innerText(s));
      assert.equal(await p.locator('.pr-back').count(),2);
    };
    const read=async(result=solves.at(-1))=>{
      const hand=await p.getAttribute('.pr-table','data-hand');
      const node=result.nodes[+await p.getAttribute('.pr-table','data-node')];
      const row=node.combos.find(c=>c.combo===hand);
      assert.ok(row?.reach>0&&row.action_ev.every(Number.isFinite));
      assert.equal(await p.locator('[data-answer]').count(),node.actions.length);
      return {node,row};
    };
    const answer=async({node,row},index,paid=0)=>{
      await p.click('[data-answer="'+index+'"]');
      const best=Math.max(...row.action_ev);
      assert.equal(await p.locator('[data-result]').count(),node.actions.length);
      for(const [i,ev] of row.action_ev.entries()){
        const item=p.locator('[data-result="'+i+'"]');
        assert.ok(Math.abs(+await item.locator('b').innerText()-(ev+paid))<.000051);
        assert.equal(await item.evaluate(e=>e.classList.contains('is-best')),ev===best);
      }
      assert.ok(Math.abs(+await p.innerText('[data-loss]')-(best-row.action_ev[index]))<.000051);
    };
    const handoff=async(menus)=>{
      if(!await p.isVisible('#study-full'))await p.click('.pr-ranges summary');
      const opened=context.waitForEvent('page');
      await p.click('#study-full');
      const lab=await opened;
      await lab.waitForSelector('#reach-note:visible,#problem:visible');
      if(await lab.isVisible('#problem'))throw Error(await lab.innerText('#problem'));
      const model=await lab.evaluate(()=>build());
      assert.deepEqual(model.street_menus,menus);
      const book=books.at(-1);
      for(const key of ['pot','stack','board','min_bet'])assert.deepEqual(model[key],book[key]);
      for(const seat of ['oop','ip']){
        const exact=rows=>rows.map(r=>[r.combo.match(/../g).sort().join(''),r.weight]).sort();
        assert.deepEqual(exact(model[seat]),exact(book[seat]));
      }
      await lab.close();await p.bringToFront();
    };
    async function setup(){
      await p.goto(url+'/practice#preflop');
      await p.waitForSelector('#line-editor:visible');
      await p.selectOption('#line-players','9');
      await p.selectOption('#line-opener','4');
      await p.selectOption('#line-defender','6');
      await p.selectOption('#line-kind','three');
      await p.fill('#line-three','13');
      await p.fill('#board-input','Js 8h 4c');
      assert.equal(await p.inputValue('#line-menu'),'half');
      await p.selectOption('#line-menu','dual');
    }
    async function fit(){
      for(const w of [320,390,720,1360]){
        await p.setViewportSize({width:w,height:w<740?844:960});
        assert.ok(await p.evaluate(()=>['board-dialog','menu-fields','line-study'].every(id=>{
          const e=document.getElementById(id);return e.scrollWidth<=e.clientWidth+1;
        })),'menu overflow at '+w);
        if(w===390){
          await p.locator('#menu-fields').evaluate(e=>e.scrollIntoView({block:'center'}));
          await shot('practice-menu-mobile',false);
        }
      }
    }
    if(!large){
      await setup();
      assert.match(await p.innerText('#menu-budget'),/11 万/);
      await p.click('#board-apply');
      await p.waitForSelector('#edit-line');
      assert.match(await p.innerText('#preparing'),/11 万/);
      assert.equal(requests.length,0,'over-budget tree cannot be replaced and submitted');
      await handoff([dual]);
      await p.click('#edit-line');
      assert.equal(await p.inputValue('#line-menu'),'dual');
      assert.equal(await p.inputValue('#board-input'),'Js 8h 4c');
      await p.fill('#line-stack','40');
      await p.selectOption('#line-menu','custom');
      assert.equal(await p.inputValue('#plan-flop-bets'),'33, 75');
      for(const t of ['0','10001','0.5','33,33','1,2,3,4,5,6,7,8,9','fifty','']){
        await p.fill('#plan-turn-bets',t);
        assert.ok(await p.isDisabled('#board-apply'),t);
      }
      await p.check('#plan-turn-jam');
      assert.ok(await p.isEnabled('#board-apply'));
      await p.uncheck('#plan-turn-jam');
      await p.fill('#plan-turn-bets','75');
      await p.fill('#plan-river-bets','33');
      for(const n of ['9','0','-1','']){
        await p.fill('#plan-flop-max',n);
        assert.ok(await p.isDisabled('#board-apply'));
      }
      await p.fill('#plan-flop-max','1');
      await fit();
      // Save before solving. No solved cards, opponent choices or answers
      // should be needed to recover an editable route on a fresh page.
      await p.click('#saved-routes summary');
      await p.click('#route-save');await p.click('#route-save');
      assert.equal(await p.locator('#route-list>div').count(),1);
      assert.equal(requests.length,0);
      const saved=await p.evaluate(()=>JSON.parse(localStorage.getItem('pokerlab.practice.routes.v1.local')));
      assert.deepEqual(Object.keys(saved[0]).sort(),['board','full','menu','values']);
      await p.reload();await wait();
      await p.click('#practice-settings');
      await p.click('#pick-line');
      assert.equal(await p.inputValue('#line-menu'),'half');
      await p.click('#saved-routes summary');await p.click('#route-list button:first-child');
      assert.equal(await p.inputValue('#line-menu'),'custom');
      assert.equal(await p.inputValue('#board-input'),'Js 8h 4c');
      assert.equal(await p.inputValue('#line-stack'),'40');
      await p.setViewportSize({width:390,height:844});
      await p.click('#board-apply');await wait();
      assert.ok(await p.evaluate(()=>{
        const rect=q=>document.querySelector(q).getBoundingClientRect();
        return rect('.pr-hero').top>0&&rect('.pr-options').bottom<=innerHeight&&
          rect('.pr-options').top>rect('.pr-hero').bottom;
      }),'all three choices plus hero hand should be visible in portrait mode');
      await shot('practice-menu-choices',false);
      const config=requests.at(-1),result=solves.at(-1);
      assert.deepEqual(config.street_menus,custom);
      assert.deepEqual(plans.at(-1).config,config);
      assert.equal(plans.at(-1).plan.node_count,result.node_count);
      assert.equal(result.node_count,66846);
      assert.equal(config.oop.length,13);
      assert.equal(config.stack,27);
      await handoff(custom);
      let spot=await read();
      assert.deepEqual(spot.node.actions.map(a=>a.to),[0,10,22]);
      assert.match(await p.innerText(config.oop.length===books.at(-1).oop.length&&config.ip.length===books.at(-1).ip.length?
        '.pr-structure':'.pr-sample'),/33%.*75%.*70%.*转牌 75%.*河牌 33%/);
      let miss;
      for(let i=0;i<20;i++){
        const worst=spot.row.action_ev.indexOf(Math.min(...spot.row.action_ev));
        await answer(spot,worst);
        if((await record()).missed.length){miss=spot;break;}
        await p.click('#next');await wait();spot=await read();
      }
      assert.ok(miss,'need a scoreable decision with a clear EV difference');
      const before=requests.length,progress=await record();
      await p.click('#mistakes');await wait();
      assert.deepEqual(await read(),miss);
      assert.equal(requests.length,before);
      await answer(miss,miss.row.action_ev.indexOf(Math.min(...miss.row.action_ev)));
      assert.deepEqual(await record(),progress);
      assert.match((await record()).missed[0],/~m13\.33,75\.70\.1\.0!4\.75\.\.0\.0!5\.33\.\.0\.0/);
      await p.reload();await wait();
      await p.click('#mistakes');await wait();
      assert.deepEqual(requests.at(-1),config);
      assert.deepEqual(await read(),miss);
      await answer(miss,miss.row.action_ev.indexOf(Math.max(...miss.row.action_ev)));
      assert.equal((await record()).missed.length,0);
      await p.click('#practice-settings');
      await p.click('#pick-line');
      assert.equal(await p.inputValue('#line-menu'),'custom');
      assert.equal(await p.inputValue('#plan-river-bets'),'33');
      await p.click('#saved-routes summary');await p.click('#route-list button:last-child');
      assert.equal(await p.locator('#route-list>div').count(),0);
      console.log('Custom sizing, exact full-range transfer, narrow viewports, over-budget rejection, scoring and persisted retry passed.');
    }else{
      await setup();
      await p.check('#line-full');
      await p.selectOption('#line-players','6');
      await p.selectOption('#line-kind','flat');
      await p.click('#board-apply');
      await p.waitForSelector('#edit-line');
      assert.match(await p.innerText('#preparing'),/策略树.*3.?300 MB/);
      assert.equal(requests.length,0);
      assert.ok(plans.at(-1).plan.reasons.includes('tree_bytes'));
      await p.click('#edit-line');
      assert.equal(await p.inputValue('#line-menu'),'dual');
      await p.selectOption('#line-players','9');
      await p.selectOption('#line-opener','4');
      await p.selectOption('#line-defender','6');
      await p.selectOption('#line-kind','three');
      await p.fill('#line-three','13');
      assert.match(await p.innerText('#menu-budget'),/255,790/);
      await shot('practice-dual-menu',false);
      await p.click('#board-apply');await wait();
      const config=requests.at(-1),result=solves.at(-1);
      assert.deepEqual(plans.at(-1).config,config);
      assert.equal(plans.at(-1).plan.node_count,result.node_count);
      assert.deepEqual(config.street_menus,[dual]);
      assert.deepEqual([config.oop.length,config.ip.length,config.pot,config.stack],[99,149,29,187]);
      assert.deepEqual(config.oop,books.at(-1).oop);
      assert.deepEqual(config.ip,books.at(-1).ip);
      assert.equal(result.node_count,255790);
      assert.ok(result.mean_gap_pct<=.5);
      const root=await read();
      assert.equal(root.node.id,0);
      assert.deepEqual(root.node.actions.map(a=>a.to),[0,10,22]);
      const reply=result.nodes[root.node.actions[1].child];
      assert.deepEqual(reply.actions.map(a=>a.label),['Fold','Call 10','Raise to 44']);
      await shot('practice-dual-question');
      await handoff([dual]);
      await answer(root,2);
      assert.equal(await p.locator('.pr-summary.pr-warning').count(),0);
      await shot('practice-dual-answer');
      await p.click('.pr-responses summary');
      for(const i of [1,2]){
        // Independently recompute the opponent's fold/call/raise mix with
        // hero's two blockers, not the reach of the aggregate betting range.
        const blocked=root.row.combo.match(/../g);
        const response=result.nodes[root.node.actions[i].child];
        const live=config.ip.filter(r=>!blocked.some(c=>r.combo.includes(c)));
        const total=live.reduce((s,r)=>s+r.weight,0);
        for(const j of [0,1,2]){
          const prob=live.reduce((s,r)=>s+r.weight*response.combos.find(c=>c.combo===r.combo).strategy[j],0)/total;
          const rendered=await p.locator('[data-aggression="'+i+'"]>div span:last-child').nth(j).innerText({timeout:3000});
          assert.ok(Math.abs(+rendered.replace(/[<>%]/g,'')-100*prob)<.011);
        }
      }
      await shot('practice-dual-responses');
      const count=root.node.combos.filter(c=>c.reach>1e-8&&c.strategy.every((v,i)=>v<.01||Math.max(...c.action_ev)-c.action_ev[i]<=.005*root.node.pot)).length;
      console.log(JSON.stringify({combo:root.row.combo,ev:root.row.action_ev,strategy:root.row.strategy,scorable:count,iterations:result.iterations,gap:result.mean_gap_pct,backend:result.backend}));
      assert.ok(count>root.node.combos.length/2);
      await p.click('#retry');await wait();await answer(root,0);
      await p.click('#advance');await wait();
      if(!views.length){
        const facing=await read();
        await answer(facing,facing.node.actions.findIndex(a=>a.label.startsWith('Call ')));
        await p.click('#advance');await wait();
      }
      assert.equal(views.length,1);
      const turn=await read(views[0]);
      assert.equal(turn.row.combo,root.row.combo);
      assert.equal(turn.node.board.length,4);
      assert.equal(turn.node.actions[1].to,Math.round(turn.node.pot/2));
      await p.setViewportSize({width:390,height:844});
      await shot('practice-dual-turn-mobile');
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      assert.ok(await p.evaluate(()=>document.querySelector('.pr-options').getBoundingClientRect().bottom<=innerHeight));
      await answer(turn,0,(turn.node.pot-root.node.pot)/2);
      console.log('Full 99 × 149 dual tree, exact raise targets, all EVs, transfer and same-hand checkpoint passed.');
    }
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
