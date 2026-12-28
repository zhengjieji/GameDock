// Full range transfer and workstation transport. Use a small *separate*
// tree for solver/lock/resume checks so this also runs on CPU-only CI.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {mkdir,readFile}=require('node:fs/promises');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const errors=[];
async function test(browser,large,prior){
  const server=spawn(bin,['--bind','127.0.0.1:0',...(large?['--workstation']:[])],{windowsHide:true});
  const context=await browser.newContext({viewport:{width:1360,height:940}});
  context.setDefaultTimeout(15000);
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    if(process.env.POKERLAB_WEB_OVERLAY){
      await context.route(/\/(?:lab|practice|(?:lab|practice)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const jobs=[];
    context.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')jobs.push(r.postDataJSON());
    });
    context.on('page',p=>p.on('pageerror',e=>errors.push(String(e))));
    const source=await context.newPage(),page=await context.newPage();
    await source.goto(url+'/lab');
    await source.evaluate(()=>profileReady);
    assert.equal(await source.isVisible('#large_tree'),large);
    assert.equal(await source.isChecked('#large_tree'),false);
    assert.ok(await source.isHidden('#raw-range'));
    assert.equal(await source.getAttribute('#from-preflop','href'),'/practice#preflop');
    assert.ok(await source.isVisible('#from-preflop'));
    if(!large){
      const opened=context.waitForEvent('page');
      await source.click('#from-preflop');
      const route=await opened;
      await route.waitForSelector('#board-dialog[open] #line-editor:visible');
      assert.ok(await route.isVisible('#line-stack'));
      await route.click('#blind-settings summary');
      assert.ok(await route.isVisible('#line-sb'));
      assert.ok(await route.isVisible('#line-bb'));
      await route.close();
      // A parse failure keeps the current player and the last valid range,
      // reopens the editor and returns focus to the text for correction.
      const initial=await source.evaluate(()=>build().oop);
      await source.press('#range-entry summary','Enter');
      await source.fill('#raw-range','AhAh');
      await source.click('[data-player="ip"]');
      assert.equal(await source.getAttribute('[data-player="oop"]','aria-pressed'),'true');
      assert.equal(await source.getAttribute('#raw-range','aria-invalid'),'true');
      assert.match(await source.innerText('#range-error'),/无法识别/);
      assert.ok(await source.evaluate(()=>document.activeElement.id==='raw-range'));
      await source.click('#range-entry summary');
      await source.waitForSelector('#range-entry[open] #raw-range:focus');
      await source.fill('#raw-range','AsAd:0.25, AhAc');
      await source.click('#apply');
      assert.ok(await source.isHidden('#range-error'));
      assert.equal(await source.getAttribute('#raw-range','aria-invalid'),'false');
      const changed=await source.evaluate(()=>build().oop);
      assert.notDeepEqual(changed,initial);
      assert.deepEqual(changed,[{combo:'AsAd',weight:.25},'AhAc']);
      await source.fill('#raw-range','AA:0.5');
      await source.click('#range-entry summary');
      await source.waitForFunction(()=>!dirty);
      assert.ok(await source.isHidden('#raw-range'));
      assert.equal(await source.evaluate(()=>build().oop.length),6);
      assert.equal(jobs.length,0);
    }
    const q={players:6,sb:1,bb:2,buy_in:200,board:['Js','8h','4c'],
      history:['fold','fold','fold',5,'fold','call'].map(move=>typeof move==='number'?{action:'raise_to',to:move}:{action:move})};
    const response=await context.request.post(url+'/api/study/book_ranges',{data:q});
    assert.ok(response.ok(),await response.text().then(t=>t.slice(0,200)));
    const {oop,ip,pot,stack,min_bet,board}=await response.json();
    assert.deepEqual([oop.length,ip.length,pot,stack,min_bet],[1151,1176,11,195,2]);
    const request={board,pot,stack,min_bet,oop,ip,bets:[50],raises:[],max_raises:0,
      allow_all_in:false,threads:4,iterations:20,algorithm:'dcfr',backend:'auto',export_runout:[],save_checkpoint:false};
    async function transfer(payload){
      // Each handoff opens a fresh document. Navigating an already open
      // /lab to a second hash would only update the same tab's fragment.
      if(page.url()!=='about:blank')await page.goto('about:blank');
      const key=randomBytes(16).toString('hex');
      await source.evaluate(({payload,key})=>{
        const channel=new BroadcastChannel('pokerlab-practice-'+key);
        channel.onmessage=event=>{
          if(event.data==='ready'){channel.postMessage({preflop:payload});channel.close();}
        };
      },{payload,key});
      await page.goto(url+'/lab#practice-'+key);
      await page.waitForSelector('#reach-note:visible, #problem:visible');
      assert.equal(page.url(),url+'/lab');
    }
    async function width(n){
      await page.setViewportSize({width:n,height:940});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),n);
    }
    async function download(selector){
      const pending=page.waitForEvent('download');
      await page.click(selector);
      return readFile(await (await pending).path());
    }
    async function upload(data){
      await page.setInputFiles('#file',{name:'source.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
    }
    async function loadCheckpoint(buffer){
      await page.setInputFiles('#checkpoint-file',{name:'input.rrcp',mimeType:'application/octet-stream',buffer});
      await page.waitForSelector('#checkpoint-dialog[open], #problem:visible');
    }
    const title='6 人桌 · BTN 加至 5 · BB 跟注';
    const dual={street:'flop',bets:[33,75],raises:[70],max_raises:1,allow_all_in:false};
    const turn={street:'turn',bets:[25],raises:[],max_raises:0,allow_all_in:false};
    if(large){
      await transfer({request:{...request,oop:[oop[0],oop[0]]},title});
      assert.ok(await page.isVisible('#problem'));
      assert.ok(await page.isHidden('#reach-note'));
      await transfer({request:{...request,ip:[{combo:'JsAs',weight:.1}]},title});
      assert.ok(await page.isVisible('#problem'));
      assert.ok(await page.isHidden('#reach-note'));
      const threeBet=await context.request.post(url+'/api/study/book_ranges',{data:{...q,players:9,
        history:['fold','fold','fold','fold',5,'fold',13,'fold','fold','call']
          .map(move=>typeof move==='number'?{action:'raise_to',to:move}:{action:move})}});
      assert.ok(threeBet.ok());
      const hj=await threeBet.json();
      assert.deepEqual([hj.oop.length,hj.ip.length,hj.pot,hj.stack],[99,149,29,187]);
      const compact={...request,oop:hj.oop,ip:hj.ip,pot:hj.pot,stack:hj.stack};
      await transfer({request:compact,title:'9 人桌 · HJ 开池 · BTN 再加注 · HJ 跟注'});
      const original=await page.evaluate(()=>build());
      assert.ok(!('street_menus' in original));
      assert.ok(await page.isHidden('#menu-flop-on'));
      await page.click('#reach-dual');
      const configured={...original,street_menus:[dual]};
      assert.deepEqual(await page.evaluate(()=>build()),configured);
      assert.ok(await page.isVisible('#menu-flop-bets'));
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await page.screenshot({path:path.join(process.env.SHOTS,'lab-menu.png'),fullPage:true,animations:'disabled'});
      }
      for(const n of [390,320,1360])await width(n);
      // Advancing the initial board suspends earlier overrides and makes
      // them ineligible for export. Returning restores the exact draft.
      await page.click('#board-mode');
      await page.fill('#board',board.join(' ')+' 2s');
      assert.ok(await page.isVisible('#menu-paused'));
      assert.ok(await page.isHidden('#reach-dual'));
      assert.ok(!await page.evaluate(()=>build().street_menus));
      await page.fill('#board',board.join(' '));
      await page.click('#board-mode');
      assert.deepEqual(await page.evaluate(()=>build()),configured);
      await page.check('#menu-river-on');
      await page.fill('#menu-river-bets','');
      await page.check('#menu-river-all_in');
      const jam={street:'river',bets:[],raises:[],max_raises:0,allow_all_in:true};
      assert.deepEqual(await page.evaluate(()=>build().street_menus),[dual,jam]);
      await page.uncheck('#menu-river-on');
      await page.click('#file-menu summary');
      assert.deepEqual(JSON.parse(await download('#save')),configured);
      assert.equal(jobs.length,0,'Applying a preset must not submit a job');
      assert.deepEqual(await page.evaluate(({dual,original})=>
        [[dual,dual],[{...dual,max_raises:9}],[{...dual,bets:[0]}],[{...dual,raises:Array(9).fill(1)}],
        [{...dual,allow_all_in:'1'}],[{...dual,street:'preflop'}],[{...dual,other:1}],null,[dual]]
          .map((street_menus,i)=>{
            try{validateConfig({...original,street_menus,board:i===8?[...original.board,'2s']:original.board});return true;}
            catch{return false;}
          }),{dual,original}),Array(9).fill(false));
    }
    await transfer({request,title});
    assert.ok(await page.isVisible('#reach-note'),await page.innerText('#problem'));
    assert.ok(await page.isHidden('#from-preflop'));
    assert.ok(await page.isHidden('#raw-range'));
    assert.ok(await page.isHidden('#reach-dual'));
    assert.match(await page.innerText('#reach-counts'),/1151.+1176/);
    assert.ok((await page.innerText('#reach-title')).includes(title));
    assert.equal(await page.isVisible('#large_tree'),large);
    assert.equal(await page.isChecked('#large_tree'),large);
    assert.equal(await page.isChecked('#by-street'),true);
    assert.ok(await page.locator('#combos .chosen').count()>0);
    assert.ok(await page.isHidden('[data-example=study]'));
    const prepared=await page.evaluate(()=>build());
    assert.deepEqual(prepared.oop,oop);
    assert.deepEqual(prepared.ip,ip);
    assert.equal(!!prepared.large_tree,large);
    if(process.env.SHOTS&&large){
      await mkdir(process.env.SHOTS,{recursive:true});
      await page.screenshot({path:path.join(process.env.SHOTS,'lab-reach.png'),fullPage:true,animations:'disabled'});
    }
    for(const n of [390,320,1360])await width(n);
    await page.click('[data-player="ip"]');
    await page.click('#file-menu summary');
    const exported=JSON.parse(await download('#save'));
    assert.deepEqual(exported,prepared);
    assert.equal(jobs.length,0,'Handoff must never submit automatically');
    if(!large){
      await upload(prior.snapshot);
      await page.waitForSelector('#browser:visible');
      await page.click('#edit');
      assert.ok(await page.isVisible('#large-disabled'));
      assert.ok(await page.evaluate(()=>build().large_tree));
      assert.deepEqual(await page.evaluate(()=>build().street_menus),[turn,dual]);
      await page.click('#run');
      await page.waitForSelector('#problem:visible');
      assert.match(await page.innerText('#problem'),/workstation/);
      assert.equal(jobs.length,0);
      await page.click('#use-standard');
      assert.ok(!await page.evaluate(()=>build().large_tree));
      await page.reload();
      await loadCheckpoint(prior.checkpoint);
      assert.match(await page.innerText('#problem'),/workstation/);
      await page.reload();
      await page.click('[data-example=turn]');
      await page.fill('#iterations','2');
      await page.click('#street-menus summary');
      assert.ok(await page.isHidden('#menu-flop-on'));
      await page.check('#menu-river-on');
      await page.fill('#menu-river-bets','15');
      await page.fill('#menu-river-raises','');
      await page.fill('#menu-river-max_raises','0');
      await page.click('#batch summary');
      await page.fill('#batch-sizes','40, 75');
      await page.click('#run-batch');
      await page.waitForSelector('#compare-values [data-plan="1"], #problem:visible');
      assert.ok(await page.isHidden('#problem'),await page.innerText('#problem'));
      assert.equal(jobs.length,2);
      for(const [i,job] of jobs.entries()){
        assert.deepEqual(job.bets,[50]);
        assert.deepEqual(job.street_menus,[
          {street:'turn',bets:[i?75:40],raises:[100],max_raises:1,allow_all_in:false},
          {street:'river',bets:[15],raises:[],max_raises:0,allow_all_in:false}
        ]);
      }
      assert.match(await page.innerText('#compare-values'),/转牌 75% · 河牌 15%/);
      await page.click('[data-plan="1"]');
      assert.deepEqual(await page.evaluate(()=>build().street_menus),jobs[1].street_menus);
      await width(320);
      return;
    }
    await page.reload();
    await upload(exported);
    assert.ok(await page.isVisible('[data-example=study]'));
    await page.waitForSelector('#large_tree:checked');
    assert.deepEqual(await page.evaluate(()=>build()),prepared);
    // The small tree makes it practical to exercise a full roundtrip in CI.
    await page.click('[data-example=flop]');
    assert.ok(await page.isHidden('#reach-note'));
    assert.ok(!await page.isChecked('#large_tree'));
    await page.check('#large_tree');
    assert.match(await page.textContent('#checkpoint-note'),/3,456 MiB/);
    await page.fill('#iterations','3');
    const fixture=await page.evaluate(()=>build());
    fixture.oop=fixture.oop.slice(0,3);
    fixture.ip=fixture.ip.slice(0,3);
    fixture.street_menus=[turn,dual];
    await upload(fixture);
    await page.waitForSelector('#menu-flop-on:checked',{state:'attached'});
    assert.deepEqual(await page.evaluate(()=>build()),fixture);
    await page.click('#run');
    await page.waitForSelector('#browser:visible, #problem:visible');
    assert.ok(await page.isVisible('#browser'),await page.innerText('#problem'));
    assert.equal(jobs[0].large_tree,true);
    assert.deepEqual(jobs[0].street_menus,[turn,dual]);
    assert.deepEqual(await page.evaluate(()=>solved.result.nodes[0].actions.map(a=>a.to)),[0,33,75]);
    assert.deepEqual(jobs[0].export_runout,[]);
    assert.equal(jobs[0].save_checkpoint,true);
    const checkpoint=await download('#download-checkpoint');
    await page.click('#choose-line');
    await page.click('[data-card="6s"]');
    await page.click('#board-apply');
    await page.waitForFunction(()=>solved.request.export_runout.length===1&&solved.request.large_tree);
    const snapshot=JSON.parse(await download('#save-all'));
    assert.ok(snapshot.request.large_tree);
    assert.deepEqual(snapshot.request.street_menus,[turn,dual]);
    assert.deepEqual(snapshot.result.nodes.find(n=>n.board.length===4&&n.pot===100).actions.map(a=>a.to),[0,25]);
    await page.locator('[data-lock]').first().click();
    await page.click('[data-only="0"]');
    await page.click('#apply-lock');
    assert.ok(await page.isChecked('#large_tree'));
    const edited=await page.evaluate(()=>build());
    assert.deepEqual(edited.street_menus,[turn,dual]);
    assert.equal(edited.locks.length,1);
    assert.deepEqual(edited.export_runout,['6s']);
    await page.click('#street-menus summary');
    await page.fill('#menu-turn-bets','50');
    await page.click('#run');
    await page.waitForSelector('#problem:visible');
    assert.match(await page.innerText('#problem'),/解除节点锁定/);
    assert.equal(jobs.length,1);
    await page.fill('#menu-turn-bets','25');
    await page.click('#run');
    await page.waitForFunction(()=>!busy&&solved.result.lock_count===1);
    assert.equal(jobs[1].large_tree,true);
    assert.deepEqual(jobs[1].street_menus,[turn,dual]);
    assert.deepEqual(jobs[1].locks,edited.locks);
    await loadCheckpoint(checkpoint);
    assert.match(await page.innerText('#checkpoint-info'),/工作站/);
    await page.fill('#resume-iterations','5');
    await page.click('#resume-run');
    await page.waitForFunction(()=>!busy&&solved.result.iterations===5);
    assert.equal(await page.evaluate(()=>solved.request.large_tree&&build().large_tree),true);
    assert.deepEqual(await page.evaluate(()=>build().street_menus),[turn,dual]);
    assert.equal(await page.evaluate(()=>solved.result.lock_count),0);
    // Exhaustive validation of the changed upper id bound is independent
    // of memory size. The original snapshot is deliberately left intact.
    assert.deepEqual(await page.evaluate(()=>[109999,110000,299999,300000].map(node=>
      [false,true].map(large_tree=>{
        try{validateConfig({...solved.request,large_tree,locks:[{node,combo:'AhAc',strategy:[1,0]}]});return true;}
        catch{return false;}
      }))),[[true,true],[false,true],[false,true],[false,false]]);
    await page.close();
    return {snapshot,checkpoint};
  }finally{
    await context.close();
    server.kill();
  }
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined,
    args:['--disable-background-networking']});
  try{
    const saved=await test(browser,true);
    await test(browser,false,saved);
    assert.deepEqual(errors,[]);
    console.log('REACH OK · 1151/1176 and 99/149 weighted combos, optional street sizes, two profiles, views, locks, snapshots and resume');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
