const {chromium}=require('playwright');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const path=require('node:path');
const assert=require('node:assert/strict');
const {mkdir}=require('node:fs/promises');
(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':''),['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width:1360,height:920},reducedMotion:'reduce'});
    p.setDefaultTimeout(25000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      const root=process.env.POKERLAB_WEB_OVERLAY==='1'?'apps/web':process.env.POKERLAB_WEB_OVERLAY;
      await p.route(/\/practice(?:\.(?:js|css))?$/,route=>{
        const name=new URL(route.request().url()).pathname.slice(1);
        return route.fulfill({path:path.join(root,name.includes('.')?name:'practice.html')});
      });
    }
    const errors=[];
    p.on('pageerror',e=>errors.push(String(e)));
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true,animations:'disabled'});
    };
    await p.addInitScript(()=>{Math.random=()=>0;});
    const requests=[],jobs=[],responses=[];
    p.on('request',r=>{
      if(r.url()===url+'/api/jobs'&&r.method()==='POST')requests.push(r.postDataJSON());
    });
    p.on('response',r=>{
      if(r.request().method()!=='GET'||!r.url().includes('/api/jobs/'))return;
      responses.push(r.json().then(data=>{if(data.status==='done')jobs.push(data.result);}).catch(err=>errors.push(String(err))));
    });
    const read=sel=>p.locator(sel).innerText();
    async function blind(){
      await p.waitForSelector('[data-answer],#preparing button:not(#stop-solve):visible');
      if(await p.isVisible('#preparing button'))throw Error(await read('#preparing'));
      await Promise.all(responses);
      assert.equal(await p.locator('[data-result],[data-loss],.pr-reason,[data-policy-main],.pr-caution,[data-choice-share],[data-retry-compare]').count(),0);
      assert.doesNotMatch(await read('#feedback'),/极少使用|常用打法|EV 损失|混合策略|最高 EV/);
      const node=jobs.at(-1).nodes[+await p.getAttribute('.pr-table','data-node')];
      const hand=await p.getAttribute('.pr-table','data-hand');
      return {node,row:node.combos.find(c=>c.combo===hand)};
    }
    async function width(w){
      await p.setViewportSize({width:w,height:844});
      assert.deepEqual(await p.evaluate(()=>[document.documentElement,...document.querySelectorAll('#question,#feedback,.pr-scope,.pr-summary,.pr-result,.pr-controls')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.className||e.id||e.tagName)),[]);
    }
    await p.goto(url+'/practice');
    const {node,row}=await blind();
    assert.equal(row.combo,'AsAd');
    assert.ok(row.strategy[0]>0&&row.strategy[0]<.0001);
    const loss=Math.max(...row.action_ev)-row.action_ev[0];
    assert.ok(loss>0&&loss/node.pot<=.005);
    assert.match(await read('.pr-scope'),/教学小范围.*各 12 个组合.*50%.*不可加注/s);
    assert.equal(await p.locator('.pr-ranges[open]').count(),0);
    await p.click('[data-exercise="frequency"]');
    assert.match(await read('.pr-scope'),/教学小范围/);
    assert.equal(await p.locator('[data-mix-result],[data-loss],[data-policy-main]').count(),0);
    await p.click('[data-exercise="action"]');
    assert.deepEqual((await blind()).row,row);
    await shot('practice35-question');
    await p.click('[data-answer="0"]');
    assert.equal(await p.locator('[data-retry-compare]').count(),0);
    const recap=await read('.pr-summary');
    assert.match(recap,/EV 可接受.*极少使用.*下注 50.*最高 EV · 常用打法/s);
    assert.equal(recap.split('下注 50').length,2,'name the common and best action once');
    assert.equal(await read('[data-choice-share]'),'<0.01%');
    assert.equal(await read('[data-policy-main]'),'>99.99%');
    assert.equal(await p.locator('.pr-caution').count(),0);
    assert.ok(await p.isHidden('.pr-tolerance'));
    await p.click('.pr-grading summary');
    assert.ok(await p.isVisible('.pr-tolerance'));
    assert.match(await read('.pr-tolerance'),/过牌.*低于 1%.*0\.5%/);
    assert.match(await read('.pr-grading'),/最高 EV 减去所选 EV.*首答损失/s);
    await p.click('.pr-grading summary');
    assert.ok(Math.abs(+await read('[data-loss]')-loss)<.000051);
    assert.match(await read('#session-stats'),/可接受\s*100%/);
    assert.ok(await p.isDisabled('#mistakes'));
    await shot('practice35-rare');
    await width(320);
    await width(390);
    await shot('practice35-mobile');
    await p.click('#retry');await blind();
    await p.click('[data-answer="1"]');
    assert.equal(await p.locator('.pr-caution').count(),0);
    assert.equal(await p.locator('.pr-tolerance').count(),0);
    assert.equal(+await read('[data-loss]'),0);
    assert.match(await read('[data-retry-compare]'),/首次.*过牌.*EV.*\+/s);
    assert.ok(Math.abs(parseFloat(await read('[data-retry-ev]'))-loss)<.000051);
    assert.equal(await p.locator('[data-retry-deviation]').count(),0);
    await width(320);await shot('retry-action');await width(390);
    // A second retry must still compare with the first answer, not the last.
    await p.click('#retry');await blind();
    await p.click('[data-answer="0"]');
    assert.match(await read('[data-retry-compare]'),/首次选择相同.*EV.*不变/s);
    assert.match(await read('#session-stats'),/首答题数\s*1/);
    await p.click('#pr-use-line');
    assert.equal(await p.inputValue('#board-input'),node.board.slice(0,3).join(' '));
    // At six chips the five-chip open leaves just one behind. The tree
    // only offers an all-in, irrespective of the configured 50% sizing.
    await p.fill('#line-stack','6');
    const book=p.waitForResponse(r=>r.url().endsWith('/api/study/book_ranges'));
    await p.click('#board-apply');
    const ranges=await (await book).json();
    assert.deepEqual(ranges.board,node.board.slice(0,3));
    const next=await blind();
    assert.deepEqual(next.node.board,ranges.board);
    const config=requests.at(-1);
    assert.equal(config.stack,1);
    assert.equal(await p.locator('#pr-use-line').count(),0);
    assert.ok(config.oop.length<=ranges.oop.length&&config.ip.length<=ranges.ip.length);
    assert.match(await read('.pr-scope'),/翻前范围.*全下.*不可加注/s);
    assert.ok(await p.evaluate(()=>{
      const rect=sel=>document.querySelector(sel).getBoundingClientRect();
      return rect('.pr-hero').top>=0&&rect('.pr-options').bottom<=innerHeight;
    }),'hero and available actions should fit on a phone');
    await width(390);await shot('practice35-line');
    await p.click('#practice-settings');
    await p.click('#pick-line');
    await p.click('[data-source="fixed"]');
    await p.fill('#board-input','As Kd 2h 4d 9c');
    await p.selectOption('#profile','t');
    await p.click('#board-apply');await blind();
    assert.match(await read('.pr-scope'),/自选教学小范围.*各 12 个组合/s);
    await p.selectOption('#difficulty','advanced');
    const advanced=await blind();
    assert.ok(advanced.node.actions.length>2);
    assert.match(await read('.pr-scope'),/本街最多加注 1 次/);
    await width(320);
    await p.click('#pr-use-line');
    assert.equal(await p.inputValue('#board-input'),'As Kd 2h');
    await p.click('#board-cancel');
    assert.deepEqual((await blind()).row,advanced.row);
    await p.click('[data-answer="0"]');
    assert.equal(await p.locator('[data-retry-compare]').count(),0);
    await p.click('#retry');await blind();
    await p.click('[data-answer="1"]');
    assert.equal(await p.locator('[data-retry-compare]').count(),1);
    await p.click('#next');await blind();
    await p.click('[data-answer="0"]');
    assert.equal(await p.locator('[data-retry-compare]').count(),0);
    console.log('Verified blind scope, EV tolerance, tiny frequencies, retry, sizing caps and book-derived exercise.');
    assert.deepEqual(errors,[]);
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
