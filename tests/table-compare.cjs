'use strict';
// One real answer, compared across three viewports. No fixture or response rewrite.
const assert=require('node:assert/strict');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const {chromium}=require('playwright');

function chips(value,expected,name) {
  assert.ok(value?.trim()&&Math.abs(Number(value)-expected)<=.0051,
    name+' displayed '+JSON.stringify(value)+', expected '+expected);
}
const key=a=>a.action+'/'+a.to;
const row=a=>'#coach-panel .choice-ev tbody tr[data-choice="'+a.action+'"][data-amount="'+a.to+'"]';

(async()=>{
  const env={...process.env};
  for(const k of Object.keys(env))if(k.toUpperCase().startsWith('POKERLAB_'))delete env[k];
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true,env,stdio:['ignore','pipe','inherit']});
  let browser;
  try{
    await once(server,'spawn');
    const [line]=await once(server.stdout,'data',{signal:AbortSignal.timeout(10000)});
    const url=String(line).trim().split(/\s+/)[1];
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const p=await browser.newPage({viewport:{width:1360,height:850},reducedMotion:'reduce'});
    p.setDefaultTimeout(10000);
    const errors=[],posts=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(r.method()==='POST')posts.push(new URL(r.url()).pathname)});
    if(process.env.POKERLAB_WEB_OVERLAY==='1'){
      await p.route(u=>u.origin===url&&['/hint.js','/app.js','/table.js','/table.css'].includes(u.pathname),r=>
        r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
    }
    await p.goto(url);
    await p.selectOption('#capacity','2');
    await p.click('#enter');
    await p.click('[data-ui=coach]');
    await p.click('[data-cmd=start]');
    await p.fill('#raise','53');
    const [response]=await Promise.all([p.waitForResponse(url+'/api/decisions'),p.click('[data-cmd=raise_to]')]);
    assert.equal(response.status(),200);
    const request=response.request(),body=request.postDataJSON(),answer=await response.json();
    assert.equal(body.include_to,53);
    assert.equal(answer.decision_id,body.decision_id);
    assert.equal(answer.seq,body.seq);
    assert.equal(answer.source,'rollout');
    assert.ok(!answer.fallback&&answer.samples>=8);
    const {actions}=answer;
    const mine=actions.find(a=>a.action==='raise_to'&&a.to===53);
    assert.ok(mine&&mine.difference_se.length===actions.length);
    assert.equal(new Set(actions.map(key)).size,actions.length);
    const alternatives=actions.filter(a=>a!==mine);
    assert.ok(alternatives.length>=2);
    const best=Math.max(...actions.map(a=>a.ev));
    await p.waitForSelector('#choice-delta');
    const headers=request.headers();
    async function state(){
      const r=await p.request.get(url+'/api/state',{headers:{'X-Room':headers['x-room'],'X-Token':headers['x-token']}});
      assert.equal(r.status(),200);
      return r.json();
    }
    const paused=await state(),sent=posts.slice();
    assert.equal(sent.filter(s=>s==='/api/decisions').length,1);
    assert.equal(paused.seq,answer.seq+1);
    assert.equal(paused.hand.review_paused,true);
    assert.equal(paused.hand.seats.length,2);
    assert.equal(paused.hand.actor,1);
    assert.equal(paused.hand.seats[0].bet,53);
    assert.equal(await p.locator('#below .review-pause').count(),0,'the coach panel already resumes the game');
    assert.equal(await p.locator('[data-cmd=resume_review]').count(),1);
    assert.match(await p.innerText('.choice-context'),/翻牌前 · 行动前底池 30/);
    assert.equal(await p.locator('#coach-panel .choice-ev tbody tr').count(),actions.length);
    for(const a of actions){
      const tr=p.locator(row(a));
      assert.equal(await tr.count(),1,key(a));
      assert.equal(await tr.evaluate(el=>el.classList.contains('picked')),a===mine);
      const badges=(await tr.locator('small').allTextContents()).join(' ');
      assert.equal(badges.includes('你选'),a===mine);
      assert.equal(badges.includes('最高'),a.ev===best);
      assert.equal(await tr.locator('button').count(),a===mine?0:1);
      const cells=await tr.locator('td').allTextContents();
      chips(cells[0],a.ev,'EV '+key(a));
      chips(cells[1],best-a.ev,'gap '+key(a));
    }

    // The matrix is indexed by original response order, never by displayed EV rank.
    const checks=alternatives.map(a=>{
      const delta=a.ev-mine.ev,se=mine.difference_se[actions.indexOf(a)];
      assert.ok(Number.isFinite(se)&&se>=0);
      return {a,delta,se,verdict:Math.abs(delta)<=2*se?'close':delta>0?'ahead':'behind'};
    });
    async function check({a,delta,se,verdict}){
      const view=await p.locator('#coach-panel').evaluate(panel=>{
        const box=panel.querySelector('#choice-compare');
        const controls=[...panel.querySelectorAll('.choice-ev tbody tr button')];
        const rect=box.getBoundingClientRect();
        return {
          ...box.dataset,delta:box.querySelector('#choice-delta')?.textContent,
          bb:box.querySelector(':scope > span')?.textContent.replace(/ BB$/,''),
          picked:box.querySelector('.choice-actions span')?.textContent,
          compared:box.querySelector('.choice-actions b')?.textContent,
          active:controls.find(b=>b.getAttribute('aria-pressed')==='true')?.firstChild?.textContent,
          error:panel.querySelector('#paired-error')?.textContent,
          buttons:controls.map(b=>[b.closest('tr').dataset.choice+'/'+b.closest('tr').dataset.amount,b.getAttribute('aria-pressed')]),
          fits:document.documentElement.scrollWidth<=innerWidth+1&&rect.left>=-1&&rect.right<=innerWidth+1&&
            [panel,box,...controls].every(el=>el.scrollWidth<=el.clientWidth+1)
        };
      });
      assert.equal(view.action,a.action);
      assert.equal(view.amount,String(a.to));
      chips(view.delta,delta,'delta '+key(a));
      chips(view.bb,delta/paused.bb,'BB '+key(a));
      assert.equal(view.picked,'加注到 53');
      assert.equal(view.compared,'→ '+view.active);
      chips(view.error,se,'paired SE '+key(a));
      assert.equal(view.verdict,verdict);
      assert.equal(view.buttons.length,alternatives.length);
      for(const [id,pressed] of view.buttons)assert.equal(pressed,String(id===key(a)),id);
      assert.ok(view.fits,key(a)+' overflow at '+p.viewportSize().width);
      assert.equal(await p.isVisible('#choice-delta'),true);
      assert.equal(await p.isVisible('#paired-error'),false);
    }
    // Initial comparison uses the highest-EV *other* option, even if 53 happened to win.
    const first=checks.slice().sort((x,y)=>y.a.ev-x.a.ev)[0];
    await check(first);
    const widths=[];
    for(const [width,height] of [[320,720],[390,844],[1360,768]]){
      await p.setViewportSize({width,height});
      await p.reload();
      await p.waitForSelector('#choice-delta');
      await check(first);
      await p.waitForFunction(()=>{
        const box=document.querySelector('#coach-panel').getBoundingClientRect();
        return box.top>=-1&&box.bottom<=innerHeight+1;
      });
      const panel=await p.locator('#coach-panel').boundingBox();
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,'table-coach-'+width+'.png')});
      }
      if(width===1360){
        const felt=await p.locator('#stage').boundingBox();
        assert.ok(Math.abs(felt.y+felt.height-panel.y-panel.height)<=1,'align the comparison and the table');
        await p.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
        const button=await p.locator('#continue-play').boundingBox();
        assert.ok(button.y>=0&&button.y+button.height<=height,'resume below laptop viewport '+JSON.stringify(button));
      }
      for(const c of checks){
        await p.click(row(c.a)+' button');
        await check(c);
      }
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,'table-compare-'+width+'.png'),fullPage:true});
      }
      assert.deepEqual(await state(),paused);
      assert.deepEqual(posts,sent);
      widths.push(width);
    }
    await p.click('.coach-review summary');
    assert.ok(await p.isVisible('#paired-error'));
    await p.reload();
    await p.waitForSelector('#choice-delta');
    await check(first);
    assert.deepEqual(await state(),paused);
    assert.deepEqual(posts,sent);
    // A corrupt saved answer must not trap the seat behind a paused hand.
    // Only the local answer is changed. Never touch the actual server result.
    await p.evaluate(()=>{
      const key='pokerlab.seat.v1',saved=JSON.parse(sessionStorage.getItem(key));
      for(const a of saved.review.options)a.picked=true;
      sessionStorage.setItem(key,JSON.stringify(saved));
    });
    await p.reload();
    await p.waitForSelector('#continue-play');
    assert.match(await p.innerText('#coach-panel'),/未能恢复/);
    assert.equal(await p.locator('.choice-ev').count(),0);
    assert.deepEqual(await state(),paused);
    assert.deepEqual(posts,sent);
    const [resume]=await Promise.all([p.waitForResponse(url+'/api/command'),p.click('#continue-play')]);
    assert.equal(resume.request().postDataJSON().action,'resume_review');
    assert.equal(resume.status(),200);
    assert.ok(!(await resume.json()).hand.review_paused);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({widths,samples:answer.samples,decisionRequests:1,picked:key(mine),
      pickedHighestEV:mine.ev===best,comparisons:checks.map(({a,delta,se,verdict})=>({id:key(a),delta,se,verdict})),
      clicks:checks.length*widths.length,pausedAfterReload:true,resumedAfterCorruptAnswer:true}));
  }finally{
    if(server.pid&&server.kill())await once(server,'exit');
    await browser?.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
