// Run with the same Playwright environment as tests/browser.cjs.
'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir,readFile}=require('node:fs/promises');

(async()=>{
  const binary=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(binary,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const context=await browser.newContext({viewport:{width:1360,height:900}});
    const p=await context.newPage();
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.context().route(/\/(?:lab|(?:lab|range-view|practice)\.(?:css|js))$/,r=>{
        const file=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',file.includes('.')?file:file+'.html')});
      });
    }
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.setDefaultTimeout(12000);
    const on=selector=>p.locator(selector);
    const cell=name=>on('#range-grid [data-hand="'+name+'"]');
    const mode=name=>p.click('#range-modes [data-mode="'+name+'"]');
    const current=()=>p.evaluate(()=>rangeView.selection());
    const suit=combo=>on('#range-hand [data-suit="'+combo+'"]');
    const suitValue=combo=>suit(combo).locator('.rv-value');
    const rounded=v=>String(+v.toFixed(4));
    const reason=on('#range-hand .rv-quality');
    const summary=()=>p.evaluate(()=>['range-summary','actions'].map(id=>document.getElementById(id).innerText));
    async function pick({group,combo}){
      const before=await summary();
      await cell(group).click();
      await suit(combo).click();
      assert.equal((await current()).exact,combo);
      assert.deepEqual(await summary(),before);
    }
    const shot=async name=>{
      const dir=process.env.SHOTS;
      if(!dir)return;
      await mkdir(dir,{recursive:true});
      await p.screenshot({path:path.join(dir,'range-'+name+'.png'),animations:'disabled',fullPage:true});
    };
    async function solve(){
      await p.click('#run');
      await p.waitForSelector('#browser:visible,#problem:visible');
      if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
    }
    async function upload(doc){
      await p.setInputFiles('#file',{name:'study.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
    }
    async function fit(width){
      await p.setViewportSize({width,height:width<=500?844:900});
      const size=await p.evaluate(()=>{
        const cells=[...document.querySelectorAll('#range-grid button')].map(x=>x.getBoundingClientRect());
        return {width:document.documentElement.scrollWidth,
          overlap:cells.some((rect,i)=>i%13>0&&cells[i-1].right>rect.left+.1)};
      });
      assert.deepEqual(size,{width,overlap:false});
    }
    await p.goto(url+'/lab');
    await p.click('#file-menu summary');
    assert.ok(await p.isVisible('#open-checkpoint'));
    await p.keyboard.press('Escape');
    assert.ok(await p.isHidden('#open-checkpoint'));
    await p.click('#cards');
    await p.click('#board-clear');
    await p.click('#board-deck [data-card="As"]');
    await p.click('#board-deck [data-card="Kd"]');
    assert.ok(await p.isDisabled('#board-apply'));
    await p.click('#board-deck [data-card="2h"]');
    await p.click('#board-apply');
    assert.equal(await p.inputValue('#board'),'As Kd 2h');
    await p.click('[data-example=study]');
    const before=await p.inputValue('#raw-range');
    assert.match(before,/^AA:0.25 KK:0.25/);
    await p.click('#matrix [data-class="KJo"]',{modifiers:['Shift']});
    assert.equal(await p.inputValue('#raw-range'),before);
    await solve();
    const root=await p.evaluate(()=>solved.result.nodes[0]);
    assert.equal(await on('#range-grid button').count(),169);
    assert.ok(root.combos.length>350);
    assert.equal(await on('#range-grid .live').count(),82);
    assert.equal(await on('#combo-report').getAttribute('open'),null);
    assert.equal(await on('#analysis-details').getAttribute('open'),null);
    const ev=root.combos.reduce((s,c)=>s+c.ev*c.reach,0);
    assert.equal(await p.innerText('#range-summary strong'),String(+ev.toFixed(4)));
    await shot('overview');
    await cell('KJs').hover();
    assert.equal(await p.innerText('#range-hand h2'),'KJs');
    await p.mouse.move(0,0);
    assert.equal(await on('#range-hand [data-lock="0"]').count(),1);
    await cell('KJs').click();
    const suits=await on('#range-hand [data-suit]').evaluateAll(items=>items.map(x=>x.dataset.suit));
    assert.deepEqual(suits,['','KdJd','KcJc']);
    const suitBars=on('#range-hand [data-suit] .range-mix');
    assert.equal(await suitBars.count(),0,'a group should not reveal individual frequencies');
    assert.ok(await p.isVisible('#reveal-suits'));
    await mode('ev');
    assert.equal(await suitValue('KdJd').count(),0);
    assert.equal(await suitValue('KcJc').count(),0);
    await mode('strategy');
    await p.click('#range-hand details summary');
    assert.match(await p.innerText('#range-hand details'),/K♠ J♠.*K♥ J♥/);
    await p.click('[data-suit="KdJd"]');
    assert.equal(await suitBars.count(),1);
    assert.equal(await suit('KcJc').locator('.range-mix').count(),0);
    const kd=root.combos.find(x=>x.combo==='KdJd');
    await mode('compare');
    assert.equal(await suitValue('KdJd').innerText(),rounded(kd.action_ev[1]-kd.action_ev[0]));
    assert.equal(await suitValue('KcJc').count(),0,'changing the metric must not disclose other suits');
    await mode('strategy');
    assert.match(await p.innerText('.rv-heading'),/两对/);
    assert.equal(await p.innerText('.rv-grid span:nth-child(7)'),String(+kd.action_ev[0].toFixed(4)));
    // The global gap is small but this suit's material bet trails checking.
    const kdGap=kd.action_ev[0]-kd.action_ev[1];
    assert.ok(kd.strategy[1]>=.01&&kdGap>.005*root.pot);
    assert.equal(await p.innerText('#train-selected'),'明牌复习');
    assert.match(await reason.innerText(),/练习不计分/);
    assert.ok((await reason.innerText()).includes('「下注 33」占 '+(kd.strategy[1]*100).toFixed(1)+
      '%，但 EV 比「过牌」低 '+String(+kdGap.toFixed(4))+' 筹码'));
    assert.equal(await on('#refine-selected').count(),0);
    await p.click('#train-selected');
    assert.equal(await p.getAttribute('#drill .pr-table','data-hand'),'KdJd');
    assert.ok(await p.isVisible('#drill .pr-compare'));
    assert.doesNotMatch(await p.innerText('#drill'),/EV 比|占 \d+\.\d%|查看续算选项/);
    await p.click('#drill [data-answer="1"]');
    assert.match(await p.innerText('#drill .pr-summary'),/仅供比较/);
    assert.equal(await on('#drill .pr-stats').count(),0);
    assert.ok(await p.isVisible('#drill .pr-open-study'));
    assert.equal(await on('#refine-spot').count(),0);
    await p.click('#close');
    await p.click('#range-hand [data-lock]');
    assert.match(await p.innerText('#lock-caption'),/KdJd/);
    await p.click('#lock-close');
    // A suit that has never been inspected is still a blind target. The
    // explicit side-by-side comparison turns the whole group into review.
    await suit('').click();
    await p.click('#train-selected');
    assert.equal(await p.getAttribute('#drill .pr-table','data-hand'),'KcJc');
    assert.equal(await on('#drill .pr-open-study').count(),0);
    await p.click('#close');
    await mode('ev');
    assert.equal(await suitValue('KcJc').count(),0);
    await p.click('#reveal-suits');
    assert.equal(await p.innerText('#train-selected'),'明牌复习');
    for(const combo of suits.slice(1)){
      const c=root.combos.find(x=>x.combo===combo);
      assert.equal(await suitValue(combo).innerText(),rounded(c.ev));
    }
    await p.selectOption('#range-ev','1');
    assert.match(await p.innerText('.rv-caption'),/下注 33 EV/);
    for(const combo of suits.slice(1)){
      const c=root.combos.find(x=>x.combo===combo);
      assert.equal(await suitValue(combo).innerText(),rounded(c.action_ev[1]));
    }
    await mode('strategy');
    assert.equal(await suitBars.count(),2);
    for(const combo of suits.slice(1)){
      const displayed=await suit(combo).locator('.range-mix i').evaluateAll(xs=>xs.map(x=>Number(x.style.flexGrow)));
      const actual=root.combos.find(x=>x.combo===combo).strategy.filter(v=>v>0);
      assert.equal(displayed.length,actual.length);
      assert.ok(displayed.every((x,i)=>Math.abs(x-actual[i])<1e-6));
    }
    assert.equal(await p.innerText('#train-selected'),'明牌复习');
    await p.click('#train-selected');
    assert.ok(await p.isVisible('#drill .pr-open-study'));
    await p.click('#drill [data-answer="0"]');
    assert.equal(await on('#drill .pr-stats').count(),0);
    await p.click('#close');
    await suit('KdJd').click();
    await p.click('#range-filter-button');
    await p.selectOption('#range-category','2');
    await p.selectOption('#range-suit','d');
    assert.equal(await on('#range-hand [data-suit]').count(),2);
    assert.equal(await on('#range-hand .rv-combos').count(),0);
    assert.equal(await on('.rv-scope [data-suit="KdJd"]').getAttribute('aria-pressed'),'true');
    await suit('').click();
    assert.equal(await on('#range-hand [data-lock]').count(),0);
    await suit('KdJd').click();
    assert.equal(await on('#range-hand [data-lock]').count(),1);
    assert.match(await p.innerText('#range-summary'),/占节点/);
    assert.ok(await on('#range-grid .live').count()<10);
    await p.selectOption('#range-suit','c');
    assert.equal((await current()).exact,'KdJd');
    assert.equal(await reason.count(),0);
    assert.ok(await p.isDisabled('#train-selected'));
    assert.equal(await on('#range-hand .rv-ev,#range-hand .rv-grid,#range-hand [data-lock]').count(),0);
    assert.match(await p.innerText('#range-hand .rv-empty'),/筛除/);
    await p.selectOption('#range-suit','d');
    assert.match(await reason.innerText(),/练习不计分/);
    assert.equal(await suit('KdJd').getAttribute('aria-pressed'),'true');
    assert.ok(await p.isEnabled('#train-selected'));
    await p.click('#range-train');
    const hand=await on('#drill .pr-table').getAttribute('data-hand');
    assert.ok(hand.includes('d')&&'J842K'.includes(hand[0])&&'J842K'.includes(hand[2]));
    await on('#drill [data-answer]').first().click();
    assert.match(await p.innerText('#feedback'),/EV/);
    await p.click('#close');
    await p.click('#range-clear');
    await p.click('#range-filter-button');
    await p.click('#actions [data-focus="1"]');
    assert.match(await p.innerText('#range-title'),/下注 33/);
    assert.ok(await cell('KJs').locator('small').isVisible());
    await p.click('#range-reset');
    await mode('compare');
    await p.selectOption('#range-a','0');
    assert.equal(await p.inputValue('#range-b'),'1');
    assert.equal(await suitValue('KdJd').innerText(),'+'+rounded(kdGap));
    assert.ok(await reason.isVisible());
    await shot('ev-comparison');
    for(const width of [960,820,580,390,320])await fit(width);
    assert.ok(await reason.isVisible());
    await shot('mobile');
    await p.click('#range-zoom');
    assert.ok(await on('#range-scroll').evaluate(el=>el.scrollWidth>el.clientWidth));
    await fit(320);
    await p.click('#range-zoom');
    await fit(1360);
    await mode('ev');
    await p.selectOption('#range-ev','1');
    assert.equal(await p.innerText('#range-summary strong'),
      String(+root.combos.reduce((s,c)=>s+c.reach*c.action_ev[1],0).toFixed(4)));
    await mode('reach');
    // Follow a live OOP holding across an IP response. Inspecting either
    // player's hand must leave both ranges and strategy summaries alone.
    const watch=await p.evaluate(()=>{
      const root=nodes.get(0),ip=nodes.get(root.actions[1].child);
      const raised=nodes.get(ip.actions.find(a=>a.child!=null&&a.to>33).child);
      const after=raised.combos.find(c=>canTest(c)&&root.combos.some(x=>x.combo===c.combo&&canTest(x)));
      const other=ip.combos.find(c=>canTest(c)&&sortHand(c.combo)!==sortHand(after.combo));
      const target=({combo})=>({combo,group:[...classMap].find(([,keys])=>keys.includes(sortHand(combo)))[0]});
      return {oop:target(after),ip:target(other)};
    });
    await pick(watch.oop);
    const rootSummary=await summary();
    await on('#actions [data-child]').nth(1).click();
    assert.match(await p.innerText('#node'),/IP 行动/);
    assert.match(await p.innerText('#trail'),/下注 33/);
    assert.equal((await current()).exact,null);
    assert.match(await p.innerText('.rv-heading'),/IP/);
    await pick(watch.ip);
    const ipSummary=await summary();
    // OOP bets 33 and faces a raise. Only OOP's original 33 are sunk,
    // even though the increase in pot size includes both players' bets.
    const raised=await p.evaluate(()=>nodes.get(route.at(-1).id).actions.find(a=>a.child!=null&&a.to>33).child);
    await p.click('#actions [data-child="'+raised+'"]');
    assert.match(await p.innerText('.rv-heading'),/OOP/);
    assert.equal(await suit(watch.oop.combo).getAttribute('aria-pressed'),'true');
    await p.click('#train-selected');
    assert.equal(await p.getAttribute('#drill .pr-table','data-hand'),watch.oop.combo);
    assert.equal(+await p.getAttribute('#drill .pr-table','data-node'),raised);
    await on('#drill [data-answer]').first().click();
    await p.click('#study-spot');
    assert.equal((await current()).exact,watch.oop.combo);
    await p.click('#trail [data-step="1"]');
    assert.equal((await current()).exact,watch.ip.combo);
    assert.deepEqual(await summary(),ipSummary);
    await p.click('#trail [data-step="0"]');
    assert.equal((await current()).exact,watch.oop.combo);
    assert.deepEqual(await summary(),rootSummary);
    await on('#actions [data-child]').nth(1).click();
    await p.click('#actions [data-child="'+raised+'"]');
    const state=await p.evaluate(()=>{
      const n=nodes.get(route.at(-1).id);
      const index=n.combos.findIndex(c=>c.reach>0&&c.action_ev.every(Number.isFinite));
      const c=n.combos[index];
      const group=[...classMap].find(([,keys])=>keys.includes(sortHand(c.combo)))[0];
      const mass=n.combos.reduce((s,c)=>s+c.reach,0);
      return {c,index,group,fold:n.actions.findIndex(a=>a.label==='Fold'),
        raw:n.combos.reduce((s,c)=>s+c.reach*c.ev,0)/mass};
    });
    assert.equal(state.c.action_ev[state.fold].toFixed(4),'-33.0000');
    assert.equal(await p.getAttribute('#ev-current','aria-pressed'),'true');
    assert.equal(await p.innerText('#ev-paid'),'OOP 已投 33');
    await mode('ev');
    await cell(state.group).click();
    await p.click('#range-hand [data-suit="'+state.c.combo+'"]');
    await p.click('#combo-report summary');
    const details=async offset=>{
      assert.equal(await p.innerText('#range-summary strong'),rounded(state.raw+offset));
      assert.equal(await suitValue(state.c.combo).innerText(),rounded(state.c.ev+offset));
      assert.ok((await p.innerText('.rv-ev strong')).includes('EV　'+rounded(state.c.ev+offset)));
      const row=on('#strategy tbody tr').nth(state.index);
      assert.equal(await row.locator('td').nth(3).innerText(),rounded(state.c.ev+offset));
      for(const [j,v] of state.c.action_ev.entries()){
        assert.equal(await p.innerText('.rv-grid > :nth-child('+(7+j*4)+')'),rounded(v+offset));
        assert.equal(await row.locator('td').nth(4+j).locator('small').innerText(),rounded(v+offset));
      }
    };
    await details(33);
    const baseline=await on('.rv-grid > :nth-child(4n)').allTextContents();
    await p.click('#ev-root');
    await details(0);
    assert.deepEqual(await on('.rv-grid > :nth-child(4n)').allTextContents(),baseline);
    await mode('compare');
    const comparison=await p.innerText('#range-summary strong');
    const selection=await p.evaluate(()=>rangeView.selection());
    await p.click('#ev-current');
    assert.equal(await p.innerText('#range-summary strong'),comparison);
    assert.deepEqual(await p.evaluate(()=>rangeView.selection()),selection);
    await mode('ev');
    await p.selectOption('#range-ev',String(state.fold));
    assert.equal(await p.innerText('#range-summary strong'),'0');
    assert.equal(await cell(state.group).locator('small').innerText(),'0');
    assert.equal(await suitValue(state.c.combo).innerText(),'0');
    const saved=p.waitForEvent('download');
    await p.click('#save-all');
    const snapshot=JSON.parse(await readFile(await (await saved).path(),'utf8'));
    assert.deepEqual(snapshot.result.nodes[raised].combos[state.index],state.c);
    await p.click('#combo-report summary');
    await p.click('[data-step="0"]');
    await p.click('#combo-report summary');
    await p.waitForSelector('#strategy tbody tr');
    assert.equal(await on('#strategy tbody tr').count(),root.combos.length);
    const exposed=i=>p.evaluate(j=>rangeView.wasRevealed(solved.result.nodes[0].combos[j]),i);
    assert.equal(await exposed(180),false);
    await on('#strategy tbody tr').nth(180).locator('td').nth(4).scrollIntoViewIfNeeded();
    await p.waitForFunction(()=>rangeView.wasRevealed(solved.result.nodes[0].combos[180]));
    assert.equal(await exposed(350),false,'offscreen hands remain eligible for a blind exercise');
    await p.click('#combo-report summary');
    await mode('ev');
    await cell('AQo').click();
    await p.click('#reveal-suits');
    const offsuit=on('.rv-suits [data-suit]');
    assert.equal(await offsuit.count(),12);
    for(const width of [1360,1024,820,390,320]){
      await fit(width);
      const rows=await offsuit.evaluateAll(buttons=>{
        const counts={};
        for(const btn of buttons){
          const v=btn.querySelector('.rv-value');
          if(!v||v.scrollWidth>v.clientWidth+1)throw Error('missing or clipped suit EV');
          counts[btn.offsetTop]=(counts[btn.offsetTop]||0)+1;
        }
        return Object.values(counts);
      });
      assert.ok(rows[0]>=3&&rows.every(n=>n===rows[0]),width+'px: '+rows);
    }
    await fit(1360);
    await shot('suit-ev');

    // Real turn tree. Both players check and the selected river removes AsAd.
    const request={board:['2c','5d','8s','Jh'],oop:['AsAd','7h6h'],ip:['QcQd','8h8d','AhTs'],
      pot:100,stack:160,bets:[50],raises:[],max_raises:0,iterations:20};
    await upload({...request,ip:[...request.ip,'AsAd']});
    await p.waitForSelector('#builder:visible');
    await solve();
    assert.deepEqual((await current()).targets,[]);
    await cell('AA').click();
    const aces=await on('#range-hand [data-suit]').nth(1).getAttribute('data-suit');
    await suit(aces).click();
    await on('#actions [data-child]').first().click();
    // Even if IP also has this combo, there is no implicit IP pin.
    assert.equal((await current()).exact,null);
    assert.ok(await p.evaluate(hand=>nodes.get(route.at(-1).id).combos.some(c=>sortHand(c.combo)===sortHand(hand)),aces));
    const river=await on('#actions select option').evaluateAll(options=>
      options.find(option=>option.textContent.startsWith('As ')).value);
    await p.selectOption('#actions select',river);
    assert.match(await p.innerText('#trail'),/As/);
    assert.equal(await on('#node .board .card').count(),5);
    assert.equal(await on('#range-grid .live').count(),1);
    assert.equal(await cell('AA').evaluate(x=>x.classList.contains('live')),false);
    assert.equal((await current()).exact,aces);
    assert.ok(await p.isDisabled('#train-selected'));
    assert.match(await p.innerText('#range-hand .rv-empty'),/被公共牌阻断/);
    assert.equal(await on('#range-hand .rv-grid,#range-hand .rv-ev,#range-hand [data-lock]').count(),0);
    await p.click('#range-hand details summary');
    assert.match(await p.innerText('#range-hand details'),/A♠ A♦/);
    await p.click('#trail [data-step="0"]');
    assert.equal(await suit(aces).getAttribute('aria-pressed'),'true');
    assert.ok(await p.isEnabled('#train-selected'));

    // Verify wheel, flush and straight flush classification on a solved board.
    await upload({...request,board:['2h','3h','4h','5h','7s'],
      oop:['AhAd','6hAc','6s6d','ThJh','7d7c'],ip:['KdQd']});
    await p.waitForSelector('#builder:visible');
    await solve();
    await p.click('#range-filter-button');
    assert.deepEqual(await on('#range-category option').allTextContents(),
      ['全部成牌','同花顺 · 2','同花 · 1','顺子 · 1','三条 · 1']);
    await p.selectOption('#range-category','3');
    await p.selectOption('#range-suit','h');
    assert.match(await p.innerText('#range-summary'),/没有组合符合筛选条件/);
    assert.ok(await p.isDisabled('#range-train'));
    await p.click('#range-clear');
    await p.click('#range-filter-button');

    // Solve a real river against known AsKs. AsAd conflicts with that hand.
    // AcAh is a legal winner but never checks under the root lock. Both
    // aces have zero reach after check/bet, only AcAh can be locked there.
    await upload({...request,board:[...request.board,'Kc'],stack:100,bets:[100],
      oop:['AsAd','AcAh','6s6d'],ip:[{combo:'AsKs',weight:0.75}],locks:[
        {node:0,combo:'AcAh',strategy:[0,1]},{node:0,combo:'6s6d',strategy:[1,0]},
        {node:1,combo:'AsKs',strategy:[0,1]},{node:3,combo:'AsKs',strategy:[0,1]}
      ]});
    await p.waitForSelector('#builder:visible');
    await solve();
    const acesAt=()=>p.evaluate(()=>{
      const combos=nodes.get(route.at(-1).id).combos;
      return ['AsAd','AcAh'].map(hand=>{
        const i=combos.findIndex(c=>c.combo===hand);
        return {...combos[i],i};
      });
    });
    const [impossible,winning]=await acesAt();
    assert.equal(impossible.reach,0);
    assert.equal(impossible.ev,null);
    assert.deepEqual(impossible.action_ev,[null,null]);
    assert.equal(winning.reach,0.5);
    assert.equal(winning.ev,200);
    assert.deepEqual(winning.action_ev,[100,200]);
    await cell('AA').click();
    await suit('AsAd').click();
    assert.equal((await current()).exact,'AsAd');
    assert.match(await p.innerText('#range-hand .rv-empty'),/对手范围/);
    assert.equal(await on('#range-hand [data-lock]').count(),0);
    assert.ok(await p.isDisabled('#train-selected'));
    await p.evaluate(i=>editLock(i),impossible.i);
    assert.ok(await p.isHidden('#lock-dialog'));
    await p.click('#combo-report summary');
    assert.equal(await on('#strategy [data-row-lock="'+impossible.i+'"]').count(),0);
    assert.match(await on('#strategy tbody tr').nth(impossible.i).innerText(),/无合法配对/);
    await p.click('#combo-report summary');
    await p.click('#actions [data-child="1"]');
    await p.click('#actions [data-child="2"]');
    assert.equal((await current()).exact,'AsAd');
    const [,offPath]=await acesAt();
    assert.equal(offPath.reach,0);
    assert.deepEqual(offPath.action_ev,[null,null]);
    await suit('AcAh').click();
    assert.match(await p.innerText('#range-hand .rv-empty'),/权重为零/);
    await p.click('#combo-report summary');
    await p.click('#strategy [data-row-lock="'+offPath.i+'"]');
    assert.match(await p.innerText('#lock-caption'),/AcAh/);
    await p.click('#lock-close');
    await p.click('#combo-report summary');
    await p.click('#range-hand [data-lock]');
    await p.click('#lock-inputs [data-only="1"]');
    await p.click('#apply-lock');
    await solve();
    assert.deepEqual((await acesAt())[1].action_ev,[200,200]);

    // Deliberately unequal reaches and mixed card ordering. Fixed expectations
    // distinguish a weighted mean from raw hand counts or duplicate blockers.
    const q={...request,board:[...request.board,'Kc'],oop:['AsAd','AhAs','AcAs']};
    const row=(combo,reach,strategy,ev,action_ev)=>({combo,reach,strategy,ev,action_ev});
    const fixture={format:'pokerlab-snapshot-v1',request:q,result:{
      oop_ev:13,ip_ev:87,gap:0,iterations:10,nodes:[{
        id:0,actor:'oop',pot:100,board:q.board,actions:[{label:'Check',to:0,runouts:[]},{label:'Bet 50',to:50,runouts:[]}],
        combos:[row('AsAd',.25,[1,0],4,[4,10]),row('AhAs',.75,[0,1],16,[6,16]),row('AcAs',0,[1,0],null,[null,null])]
      }]
    }};
    await upload(fixture);
    await p.waitForSelector('#result-label:text("只读快照")');
    await mode('strategy');
    await cell('AA').click();
    assert.match(await p.innerText('#range-hand'),/整组 EV\s+13 筹码/);
    assert.equal(await p.innerText('.rv-grid span:nth-child(6)'),'25.0%');
    assert.equal(await p.innerText('.rv-grid span:nth-child(7)'),'5.5');
    assert.equal(await p.innerText('.rv-grid span:nth-child(11)'),'14.5');
    await mode('compare');
    assert.equal(await cell('AA').locator('small').innerText(),'9');
    assert.equal(await suitValue('').innerText(),'+9');
    assert.equal(await reason.count(),0);
    await suit('AsAd').click();
    assert.equal(await p.innerText('#train-selected'),'明牌复习');
    assert.equal(await on('#refine-selected').count(),0);
    await suit('AhAs').click();
    assert.equal(await suitValue('AsAd').innerText(),'+6');
    assert.equal(await suitValue('AhAs').innerText(),'+10');
    assert.equal(await suitValue('AcAs').count(),0);
    assert.match(await suit('AcAs').innerText(),/未到达/);
    assert.match(await reason.innerText(),/旧存档.*河牌/);
    assert.equal(await p.innerText('#train-selected'),'明牌复习');
    await p.click('[data-suit="AcAs"]');
    assert.equal(await reason.count(),0);
    await mode('ev');
    assert.equal((await current()).exact,'AcAs');
    assert.ok(await p.isDisabled('#train-selected'));
    assert.match(await p.innerText('#range-hand'),/权重为零/);
    assert.equal(await on('.rv-grid').count(),0);
    fixture.result.nodes[0].combos[0].action_ev[0]=null;
    await upload(fixture);
    await p.waitForSelector('#range-grid [data-hand="AA"] .range-mix i');
    await mode('compare');
    assert.equal(await cell('AA').locator('small').innerText(),'—');
    await suit('AsAd').click();
    assert.equal(await suitValue('AsAd').innerText(),'—');
    fixture.result.nodes[0].combos.splice(0,2);
    await upload(fixture);
    await p.waitForSelector('#range-summary .unreachable');
    assert.ok(await p.isDisabled('#test-here'));
    assert.equal(await on('#range-grid .live').count(),0);
    assert.doesNotMatch(await p.innerText('#browser'),/NaN|Infinity/);

    // A missing EV on a live hand stays missing at a nonzero offset.
    // In particular, conversion must not manufacture a zero for a missing fold.
    const partial=snapshot.result.nodes[raised].combos[state.index];
    partial.ev=null;
    partial.action_ev[state.fold]=null;
    await upload(snapshot);
    await p.waitForSelector('#actions [data-child="'+root.actions[1].child+'"]');
    await p.click('#actions [data-child="'+root.actions[1].child+'"]');
    await p.click('#actions [data-child="'+raised+'"]');
    await mode('ev');
    await cell(state.group).click();
    await p.click('#range-hand [data-suit="'+state.c.combo+'"]');
    assert.match(await p.innerText('.rv-ev strong'),/—/);
    assert.equal(await p.innerText('#range-summary strong'),'—');
    await p.selectOption('#range-ev',String(state.fold));
    assert.equal(await p.innerText('#range-summary strong'),'—');
    assert.equal(await cell(state.group).locator('small').innerText(),'—');
    assert.equal(await p.innerText('.rv-grid > :nth-child('+(7+4*state.fold)+')'),'—');
    await fit(320);
    // Inconsistent public accounting cannot be used to invent a correction.
    const damaged=snapshot.result.nodes[raised];
    damaged.combos[state.index]=state.c;
    damaged.pot++;
    await upload(snapshot);
    await p.waitForFunction(({id,pot})=>solved.result.nodes[id].pot===pot,{id:raised,pot:damaged.pot});
    await p.click('#actions [data-child="'+root.actions[1].child+'"]');
    await p.click('#actions [data-child="'+raised+'"]');
    assert.equal(await p.innerText('#ev-paid'),'投入无法核对');
    assert.equal(await p.innerText('#range-summary strong'),'—');
    await p.click('#ev-root');
    assert.equal(await p.innerText('#range-summary strong'),rounded(state.raw));
    await cell(state.group).click();
    await suit(state.c.combo).click();
    await p.reload();
    await p.waitForSelector('#builder:visible');
    await upload(snapshot);
    await p.waitForSelector('#range-grid button');
    assert.deepEqual((await current()).targets,[]);

    // Same real DCFR bluff as practice.cjs. Check both entry points before
    // resuming, then verify that the pinned hand survives but the verdict does not.
    const model={board:['Ac','Ah','Kc','Kd','2d'],oop:['AsAd','3c4c'],ip:['KsKh'],
      pot:100,stack:100,bets:[100],raises:[],max_raises:0,algorithm:'dcfr',iterations:200,save_checkpoint:true};
    async function bluffTask(request){
      await upload(request);
      await p.waitForSelector('#builder:visible');
      await solve();
      const combo=await p.evaluate(()=>solved.result.nodes[0].combos.find(c=>sortHand(c.combo)===sortHand('3c4c')).combo);
      await pick({group:'43s',combo});
      return combo;
    }
    await fit(1360);
    const bluff=await bluffTask(model);
    assert.match(await reason.innerText(),/练习不计分/);
    assert.ok(await p.isVisible('#refine-selected'));
    await shot('quality');
    await fit(390);
    await shot('quality-mobile');
    await p.click('#train-selected');
    assert.ok(await p.isVisible('#drill .pr-compare'));
    assert.equal(await on('#refine-spot').count(),0);
    await p.click('#drill [data-answer="0"]');
    assert.ok(await p.isVisible('#refine-spot'));
    await p.click('#close');
    await p.click('#refine-selected');
    await p.waitForSelector('#checkpoint-dialog[open]');
    await p.fill('#resume-iterations','2000');
    await p.click('#resume-run');
    await p.waitForFunction(()=>solved?.result.iterations===2000&&!busy);
    assert.equal((await current()).exact,bluff);
    assert.equal(await reason.count(),0);
    assert.equal(await p.innerText('#train-selected'),'明牌复习');
    await shot('refined');
    await p.click('#train-selected');
    assert.equal(await on('#drill .pr-compare').count(),0);
    assert.match(await p.innerText('#drill .pr-open-study'),/明牌复习.*不计入首答/);
    await shot('open-review-mobile');
    await p.click('#drill [data-answer="0"]');
    assert.equal(await on('#drill .pr-stats').count(),0);
    assert.equal(await on('#drill [data-result]').count(),2);
    assert.ok(await p.isVisible('#drill .pr-open-study'));
    await shot('open-answer-mobile');
    await p.click('#close');
    await bluffTask({...model,iterations:1,save_checkpoint:false});
    assert.match(await reason.innerText(),/整体求解精度不足/);
    assert.equal(await on('#refine-selected').count(),0);
    await bluffTask({...model,board:['As','Ks','Qs','Js','Ts'],oop:['3c4c'],ip:['8h8d']});
    assert.match(await reason.innerText(),/摊牌一定平分底池/);
    assert.equal(await on('#refine-selected').count(),0);
    // Redealing a checkpoint replaces every array and reuses dense node ids.
    // Remember disclosed hands on the same decision, without leaking marks
    // into other boards, unopened suits, or a newly solved document.
    await fit(1360);
    await p.click('#edit');
    await p.click('[data-example="flop"]');
    await p.fill('#iterations','20');
    await solve();
    const disclose=async()=>{
      await cell('43s').click();
      assert.equal(await p.innerText('#train-selected'),'明牌复习');
      await cell('AA').click();
    };
    const changeTurn=async(card,old)=>{
      if(old){
        await p.click('#choose-line');
        await p.click('[data-card="'+old+'"]');
      }else{
        await p.locator('#actions [data-child]').first().click();
        await p.locator('#actions [data-deal]').first().click();
      }
      await p.click('[data-card="'+card+'"]');
      await p.click('#board-apply');
      await p.waitForSelector('dialog[open]',{state:'hidden'});
      if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
      const n=await p.evaluate(()=>nodes.get(route.at(-1).id));
      assert.deepEqual(n.board,['As','Kd','2h',card]);
      return n;
    };
    async function exercise(root,shown){
      await p.click('#test-here');
      await p.click('#drill-plan');
      if(root){
        await p.selectOption('#drill-entry','line');
        await p.click('[data-branch="0"]');
      }
      await p.selectOption('#drill-hand','88');
      assert.match(await p.innerText('#drill-start'),/开始练习/);
      await p.selectOption('#drill-hand','43s');
      assert.match(await p.innerText('#drill-start'),shown?/明牌复习/:/开始练习/);
      await p.click('#drill-start');
      const h=await p.getAttribute('#drill .pr-table','data-hand');
      assert.ok(['3c4c','4c3c'].includes(h));
      assert.equal(await p.isVisible('#drill .pr-open-study'),shown);
      await p.click('#drill [data-answer="0"]');
      assert.equal(await p.isVisible('#drill .pr-stats'),!shown);
      await p.click('#close');
    }
    await disclose();
    const six=await changeTurn('6s');
    await exercise(true,true);
    await exercise(false,false);
    await disclose();
    const seven=await changeTurn('7d','6s');
    assert.equal(six.id,seven.id);
    assert.notEqual(six.source_id,seven.source_id);
    await exercise(false,false);
    await changeTurn('6s','7d');
    await exercise(false,true);
    await p.click('#edit');
    await solve();
    await exercise(false,false);
    assert.deepEqual(errors,[]);

    // Use an actual practice solve and its checkpoint handoff. Inspecting
    // one other holding in the lab must reach the original practice tab.
    const slot='pokerlab.practice.views.v1.local';
    const trainer=await p.context().newPage();
    await trainer.goto(url+'/practice?street=4');
    await trainer.click('#feedback [data-answer="0"]');
    const dealt=await trainer.getAttribute('.pr-table','data-hand');
    const [study]=await Promise.all([p.context().waitForEvent('page'),trainer.click('#study-spot')]);
    await study.waitForSelector('#range-hand [data-suit][aria-pressed=true]');
    const spot=await study.evaluate(()=>{
      const n=nodes.get(route.at(-1).id),{exact,pinned}=rangeView.selection();
      const another=n.combos.find(c=>c.reach>0&&!classMap.get(pinned).includes(sortHand(c.combo)));
      const group=[...classMap].find(([,keys])=>keys.includes(sortHand(another.combo)))[0];
      return {id:n.source_id??n.id,deck:downloadable.studyDeck,exact,group,combo:another.combo};
    });
    assert.equal(spot.exact,dealt);
    assert.match(spot.deck,/^4\/basic\/[0-4]$/);
    const seen=()=>trainer.evaluate(k=>JSON.parse(localStorage.getItem(k)||'[]'),slot);
    const prefix=spot.deck+'/'+spot.id+'/';
    assert.deepEqual(await seen(),[prefix+dealt]);
    await study.click('#range-grid [data-hand="'+spot.group+'"]');
    await study.click('#range-hand [data-suit="'+spot.combo+'"]');
    assert.deepEqual(await seen(),[prefix+dealt,prefix+spot.combo]);
    await study.close();
    await trainer.close();
    console.log('RANGE OK · suit disclosure, cross-tab review, drill scoring, refinement, filters, blockers, weighted EV, zero reach, mobile');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
