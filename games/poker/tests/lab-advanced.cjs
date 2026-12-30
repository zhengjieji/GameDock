// Run from the repository root with the same environment as tests/browser.cjs.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,readFile}=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width:1360,height:930}});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:lab|(?:lab|range-view|practice)\.(?:css|js))$/,r=>{
        const f=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join(__dirname,'../apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    p.setDefaultTimeout(12000);
    const errors=[], submitted=[];
    p.on('pageerror',e=>errors.push(String(e)));
    p.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')submitted.push(r.postDataJSON());
    });
    await p.goto(url+'/lab');
    async function solve(){
      await p.click('#run');
      await p.waitForSelector('#browser:visible, #problem:visible');
      if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
    }
    async function upload(doc){
      await p.setInputFiles('#file',{name:'test.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
    }
    async function snapshot(){
      const saved=p.waitForEvent('download');
      await p.click('#save-all');
      return JSON.parse(await readFile(await (await saved).path(),'utf8'));
    }
    async function checkWidth(width){
      await p.setViewportSize({width,height:890});
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),width);
    }
    async function shot(name,selector){
      const dir=process.env.SHOTS;
      if(!dir)return;
      await mkdir(dir,{recursive:true});
      const settings={path:path.join(dir,name+'.png'),animations:'disabled'};
      if(selector)await p.locator(selector).screenshot(settings);
      else await p.screenshot(settings);
    }
    await p.click('[data-example=river]');
    await p.fill('#iterations','100');
    await solve();
    await p.click('#job-info');
    const privateId=await p.inputValue('#job-id');
    assert.match(privateId,/^[0-9a-f]{32}$/);
    const original=await snapshot();
    assert.equal(original.format,'pokerlab-snapshot-v1');
    assert.ok(!JSON.stringify(original).includes(privateId));
    assert.equal(original.result.algorithm,'cfr_plus');
    await p.click('#compare-add');
    const metrics=await p.innerText('#metrics');
    const invalid=structuredClone(original);
    invalid.request.pot=230;
    invalid.result.nodes[0].actions[0].label='<img id="bad" src=x onerror="window.pwned=1">';
    await upload(invalid);
    await p.waitForSelector('#problem:visible');
    assert.equal(await p.locator('#bad').count(),0);
    assert.equal(await p.innerText('#metrics'),metrics);
    assert.equal(await p.inputValue('#pot'),'100');
    assert.equal(await p.inputValue('#job-id'),privateId);
    await upload(original);
    await p.waitForSelector('#result-label:text("只读快照")');
    assert.equal(submitted.length,1);
    assert.ok(await p.isHidden('#job-info'));
    assert.equal(await p.inputValue('#job-id'),'');
    await p.click('[data-lock="0"]');
    await p.fill('#weight-0','10');
    await p.fill('#weight-1','0');
    await p.fill('#weight-2','0');
    assert.ok(await p.isDisabled('#apply-lock'));
    await p.click('[data-only="1"]');
    await shot('lab-lock');
    await p.click('#apply-lock');
    assert.equal(await p.locator('[data-remove-lock]').count(),1);
    await p.fill('#stack','142');
    await p.click('#run');
    await p.waitForSelector('#problem:visible');
    assert.equal(submitted.length,1);
    await p.fill('#stack','160');
    await p.click('#solver-options summary');
    await p.selectOption('#algorithm','dcfr');
    await p.fill('#threads','2');
    await solve();
    const locked=await snapshot();
    assert.equal(locked.result.algorithm,'dcfr');
    assert.equal(locked.result.lock_count,1);
    assert.equal(locked.result.threads,1);
    assert.equal(locked.result.nodes[0].combos[0].locked,true);
    assert.deepEqual(locked.result.nodes[0].combos[0].strategy,[0,1,0]);
    assert.deepEqual(original.request.locks||[],[]);
    await p.click('#compare-add');
    assert.equal(await p.locator('#compare-values tbody tr').count(),2);
    assert.match(await p.innerText('#compare-mix'),/100\.0%/);
    await p.click('[data-base="1"]');
    assert.match(await p.locator('#compare-values tbody tr').first().innerText(),/DCFR/);
    await p.selectOption('#compare-combo',{index:1});
    await checkWidth(390);
    await p.click('#edit');
    await p.click('#clear-locks');
    await p.click('#batch summary');
    await p.fill('#batch-sizes','33 66 90');
    await p.click('#run-batch');
    await p.waitForFunction(()=>document.querySelectorAll('#compare-values tbody tr').length===5||
      !document.getElementById('problem').hidden);
    if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
    assert.deepEqual(submitted.slice(-3).map(q=>q.bets),[[33],[66],[90]]);
    assert.ok(submitted.slice(-3).every(q=>q.root_only&&!q.locks?.length));
    await checkWidth(390);
    await checkWidth(1360);
    await shot('lab-comparison','#comparison');
    await p.click('[data-plan="3"]');
    assert.equal(await p.inputValue('#bets'),'66');
    await p.click('#results');
    assert.equal(await p.locator('[data-lock="0"]').getAttribute('aria-pressed'),'true');
    // Exercise a real multi-street checkpoint. The JSON export is our oracle,
    // independently following the chosen actions, never the comparison cache.
    await p.reload();
    await p.click('[data-example="flop"]');
    await p.fill('#iterations','20');
    await solve();
    const header=p.locator('#compare-values thead');
    const values=p.locator('#compare-values tbody tr');
    const mixes=p.locator('#compare-mix tbody tr');
    const fmt=n=>String(+n.toFixed(4));
    async function add(count,hand){
      await p.click('#compare-add');
      assert.equal(await values.count(),count);
      assert.equal(await p.inputValue('#compare-combo'),hand);
    }
    async function deal(card,replace){
      if(replace){
        await p.click('#choose-line');
        await p.click('[data-card="'+replace+'"]');
      }else await p.locator('#actions [data-deal]').first().click();
      await p.click('[data-card="'+card+'"]');
      await p.click('#board-apply');
      await p.waitForSelector('dialog[open]',{state:'hidden'});
      if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
    }
    function nodeAt(doc,steps){
      const nodes=doc.result.nodes;
      return steps.reduce((node,i)=>{
        const action=node.actions[i];
        return nodes[action.child??action.runouts[0].child];
      },nodes[0]);
    }
    async function verify(index,node,hand,paid){
      const c=node.combos.find(row=>row.combo===hand);
      assert.ok(c?.reach>0);
      const range=values.nth(index).locator('td'),mix=mixes.nth(index).locator('td');
      assert.ok((await range.first().innerText()).includes('· '+node.actor.toUpperCase()));
      assert.ok((await range.nth(1).innerText()).includes(node.board.join(' ')));
      const reach=node.combos.reduce((s,c)=>s+c.reach,0);
      const ev=node.combos.reduce((s,c)=>s+c.reach*c.ev,0)/reach;
      assert.equal(await range.nth(2).innerText(),fmt(ev+paid));
      assert.equal(await mix.nth(1).innerText(),fmt(c.ev+paid));
      assert.equal(await mix.nth(2).innerText(),'—');
      const headers=await p.locator('#compare-mix thead th').allInnerTexts();
      for(const [i,a] of node.actions.entries()){
        const title=a.label.replace('Check','过牌').replace('Call','跟注').replace('Fold','弃牌').replace('All-in','全压');
        const k=headers.findIndex(h=>h.split('\n')[0]===title);
        assert.ok(k>=3,title);
        const cell=mix.nth(k);
        assert.equal(await cell.locator('small').innerText(),fmt(c.action_ev[i]+paid));
        const freq=c.strategy[i];
        const percent=freq>0&&freq<.0005?'<0.05%':freq<1&&freq>.9995?'>99.95%':(freq*100).toFixed(1)+'%';
        assert.ok((await cell.innerText()).startsWith(percent));
      }
    }
    await p.click('[data-hand="AA"]');
    await p.click('[data-suit="AhAc"]');
    await add(1,'AhAc');
    assert.match(await header.innerText(),/IP EV/);
    await p.locator('#actions [data-child]').last().click();
    await p.click('[data-hand="KK"]');
    await add(2,'KK');
    await p.click('[data-suit="KsKc"]');
    await add(2,'KsKc');
    assert.match(await header.innerText(),/范围 EV/);
    assert.match(await values.nth(1).innerText(),/OOP 下注 50/);
    await verify(1,nodeAt(await snapshot(),[1]),'KsKc',0);
    await deal('6s');
    await add(3,'AhAc');
    const turn=nodeAt(await snapshot(),[1,1]);
    await verify(2,turn,'AhAc',50);
    await p.click('#compare-root');
    await verify(2,turn,'AhAc',0);
    assert.equal(await p.getAttribute('#ev-root','aria-pressed'),'true');
    await p.click('#ev-current');
    await verify(2,turn,'AhAc',50);
    await p.locator('#actions [data-child]').first().click();
    await deal('8d');
    await add(4,'AhAc');
    await verify(3,nodeAt(await snapshot(),[1,1,0,0]),'AhAc',50);
    await deal('Ah','8d');
    await add(5,'AhAc');
    assert.match(await values.nth(4).innerText(),/6s Ah/);
    assert.match(await mixes.nth(4).innerText(),/公共牌阻断/);
    assert.match(await values.nth(3).innerText(),/6s 8d/);
    await p.click('#compare-root');
    assert.equal(await p.inputValue('#compare-combo'),'AhAc');
    await p.click('#compare-current');
    await shot('lab-branch-comparison','#comparison');
    await checkWidth(390);
    await shot('lab-branch-comparison-mobile','#comparison');
    await deal('8d','Ah');
    await add(5,'AhAc');
    // IP has already matched 50 on the flop. Facing a turn shove, folding
    // is worth zero now and minus 50 when measured from the solve root.
    await p.click('[data-step="2"]');
    await p.locator('#actions [data-child]').last().click();
    await add(6,'KsKc');
    const facing=nodeAt(await snapshot(),[1,1,1]);
    assert.equal(facing.actions[0].label,'Fold');
    await verify(5,facing,'KsKc',50);
    await p.click('#compare-root');
    await verify(5,facing,'KsKc',0);
    await p.click('[data-step="0"]');
    await add(6,'AhAc');
    await p.click('#clear-compare');
    assert.ok(await p.isHidden('#comparison'));
    await p.goto(url+'/lab');
    await p.click('[data-example=river]');
    await p.fill('#iterations','50');
    await p.click('#rake-toggle');
    assert.ok(await p.isDisabled('#rake-cap'));
    await p.fill('#rake-rate','5.25');
    assert.equal(await p.locator('#rake-cap').evaluate(e=>e.validity.valueMissing),true);
    await p.fill('#rake-cap','7');
    await checkWidth(320);
    await shot('lab-rake-320','.config');
    await checkWidth(1360);
    await shot('lab-rake-1360','.config');
    await p.click('#rake-toggle');
    assert.match(await p.innerText('#rake-toggle'),/5\.25%.*7/);
    await solve();
    const priced=await snapshot();
    assert.equal(priced.request.rake_bps,525);
    assert.equal(priced.request.rake_cap,7);
    assert.equal(priced.result.backend,'cpu');
    assert.ok(priced.result.expected_rake>=5&&priced.result.expected_rake<=7);
    await upload({...priced,request:{...priced.request,rake_cap:9}});
    await p.waitForSelector('#problem:visible');
    await upload(priced);
    await p.waitForSelector('#result-label:text("只读快照")');
    assert.equal(await p.inputValue('#rake-rate'),'5.25');
    assert.equal(await p.inputValue('#rake-cap'),'7');
    assert.deepEqual(errors,[]);
    console.log('LAB OK · snapshots, invalid import, CFR+/DCFR, locks, comparison, batch, mobile, branch EVs and redeals');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
