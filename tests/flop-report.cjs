'use strict';
// Read-only. Use a running workstation with the complete library of examples.
// Never fall back to opening a whole checkpoint, even with a missing index.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const base='http://127.0.0.1:'+Number(process.env.LIVEPORT||8787);
const api='/api/study/practice-library';
const close=(a,b,epsilon=.000051)=>assert.ok(Math.abs(a-b)<epsilon,a+' vs '+b);
const pct=s=>Number(s.replace(/[<>%]/g,''))/100;
const boardKey=cards=>cards.slice().sort().join('');
const mean=(items,get)=>items.reduce((v,r)=>v+get(r),0)/items.length;
const line=row=>row.line.replace(row.board.join(''),'')+'/'+row.pot+'/'+row.stack;

(async()=>{
  const catalog=await (await fetch(base+api)).json();
  assert.ok(catalog.enabled,'Start a workstation with a practice library');
  const rows=catalog.entries,groups=new Map();
  for(const row of rows){
    const key=line(row);
    if(!groups.has(key))groups.set(key,new Set());
    groups.get(key).add(boardKey(row.board));
  }
  const sets=[...groups.entries()].filter(([,g])=>g.size>=2).sort((a,b)=>b[1].size-a[1].size);
  assert.ok(sets.length>0&&sets[0][1].size>=3,'Need a library containing multiple comparable flops');
  const shots=process.env.SHOTS;
  if(shots)await mkdir(shots,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
  try{
    const ctx=await browser.newContext({viewport:{width:1360,height:980},reducedMotion:'reduce'});
    const errors=[],reads=[];
    let drop=false,block;
    ctx.setDefaultTimeout(9000);
    ctx.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
    if(process.env.POKERLAB_WEB_OVERLAY)await ctx.route(u=>/^\/(?:practice|lab|flop-report|range-view|range-equity)(?:\.css|\.js)?$/.test(u.pathname),r=>{
      const file=new URL(r.request().url()).pathname.slice(1);
      return r.fulfill({path:path.join('apps/web',file.includes('.')?file:file+'.html')});
    });
    await ctx.route('**/api/**',async r=>{
      const req=r.request(),url=new URL(req.url()).pathname;
      if(req.method()==='GET'&&[api,'/api/auth/session','/api/health'].includes(url))return r.continue();
      if(req.method()==='POST'&&url==='/api/study/book_ranges')return r.continue();
      if(req.method()==='POST'&&url===api+'/flop'){
        const body=req.postDataJSON();
        assert.deepEqual(body.runout,[]);
        const item=rows.find(v=>v.entry===body.entry&&v.line===body.line);
        assert.ok(item);
        const read={item};
        reads.push(read);
        if(drop){drop=false;return r.abort('connectionreset');}
        if(block){
          const hold=block;block=null;
          await hold;
          return r.abort('aborted').catch(()=>{});
        }
        return r.continue();
      }
      errors.push('Unexpected full load or write '+req.method()+' '+url);
      await r.abort();
    });
    const p=await ctx.newPage();
    p.on('response',r=>{
      if(r.url()!==base+api+'/flop')return;
      const id=r.request().postDataJSON().entry;
      const data=reads.findLast(v=>v.item.entry===id);
      data.response=r.json();
    });
    const wait=async()=>{
      await p.waitForSelector('#flop-content:visible,#flop-retry:visible');
      assert.ok(await p.isVisible('#flop-content'),await p.innerText('#flop-status'));
    };
    const visible=()=>p.locator('#flop-rows article').evaluateAll(els=>els.map(el=>({
      board:el.dataset.board,ev:+el.querySelector('[data-fr-ev]').textContent,
      count:parseInt(el.querySelector('[data-fr-combos]').textContent),
      mix:[...el.querySelectorAll('[data-fr-freq]')].map(c=>c.textContent)
    })));
    const shot=async(name,width)=>{
      await p.setViewportSize({width,height:width<500?830:980});
      const fits=await p.locator('#flop-dialog').evaluate(d=>d.scrollWidth<=d.clientWidth+1&&
        [...d.querySelectorAll('article,.fr-distribution,.fr-key')].every(e=>e.scrollWidth<=e.clientWidth+1));
      assert.ok(fits,'overflow '+width);
      if(shots)await p.screenshot({path:path.join(shots,'flop-'+name+'-'+width+'.png'),animations:'disabled'});
    };
    function verifyNode(doc,ip){
      const root=doc.result.nodes[0];
      const n=ip?doc.result.nodes[root.actions.find(a=>a.label==='Check').child]:root;
      assert.equal(n.actor,ip?'ip':'oop');
      const live=n.combos.filter(c=>c.reach>0);
      const sum=live.reduce((total,c)=>total+c.reach,0);
      const weighted=pick=>live.reduce((total,c)=>total+c.reach*pick(c),0)/sum;
      const ev=weighted(c=>c.ev);
      if(!ip)close(ev,doc.result.oop_ev);
      return {ev,count:live.length,id:n.id,actions:n.actions.map(a=>a.label),
        mix:n.actions.map((_,i)=>weighted(c=>c.strategy[i])),values:n.actions.map((_,i)=>weighted(c=>c.action_ev[i]))};
    }
    async function verify(batch,ip){
      const metrics=new Map();
      for(const r of batch)metrics.set(r.item.board.join(''),verifyNode(await r.response,ip));
      const displayed=await visible();
      assert.ok(displayed.length);
      const scope=displayed.map(row=>metrics.get(row.board));
      for(const [i,row] of displayed.entries()){
        const m=scope[i];
        assert.deepEqual(m.actions,scope[0].actions);
        close(row.ev,m.ev);
        assert.equal(row.count,m.count);
        assert.equal(row.mix.length,m.mix.length);
        row.mix.forEach((v,j)=>close(pct(v),m.mix[j],.000101));
      }
      close(+await p.innerText('[data-fr-mean]'),mean(scope,r=>r.ev));
      (await p.locator('#flop-summary [data-fr-freq]').allTextContents()).forEach((v,j)=>
        close(pct(v),mean(scope,r=>r.mix[j]),.000101));
      return scope;
    }
    const openLab=async(pick,ip)=>{
      const board=(await visible())[0].board;
      const popup=ctx.waitForEvent('page');
      await p.locator('[data-fr-open]').first().click();
      const lab=await popup;
      await lab.waitForSelector('#browser:visible,#problem:visible');
      assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
      const actual=await lab.evaluate(()=>{
        const n=nodes.get(route.at(-1).id);
        return {id:n.id,actor:n.actor,board:n.board.join(''),depth:route.length,drill:document.getElementById('drill').open};
      });
      assert.deepEqual(actual,{id:pick.id,actor:ip?'ip':'oop',board,depth:ip?2:1,drill:false});
      assert.equal(lab.url(),base+'/lab');
      await lab.close();
      await p.bringToFront();
    };
    await p.goto(base+'/practice#library');
    await p.waitForSelector('[data-library-open]');
    assert.equal(reads.length,0,'Never expose a blind answer on library open');
    await p.click('#flop-open');
    await wait();
    assert.equal(await p.locator('#flop-group option').count(),sets.length);
    const initial=reads.slice();
    assert.equal(initial.length,sets[0][1].size);
    assert.ok(initial.every(v=>line(v.item)===sets[0][0]));
    assert.match(await p.innerText('#flop-method'),/不代表实际发牌分布/);
    const root=await verify(initial,false);
    await shot('oop',1360);
    await openLab(root[0],false);
    const count=reads.length;
    await p.selectOption('#flop-actor','ip');
    const checked=await verify(initial,true);
    assert.equal(reads.length,count,'Switching actors uses the same projection');
    await p.locator('#flop-rows details summary').first().click();
    const values=await p.locator('#flop-rows article').first().locator('[data-fr-action-ev]').allTextContents();
    values.forEach((v,j)=>close(+v,checked[0].values[j]));
    await shot('ip',1360);
    await shot('ip',390);
    await shot('ip',320);
    const row=p.locator('#flop-rows article').first();
    await row.evaluate(el=>el.scrollIntoView({block:'start'}));
    assert.ok(await row.locator('details[open] .fr-detail').evaluate(el=>{
      const rect=el.getBoundingClientRect(),view=el.closest('dialog').getBoundingClientRect();
      return rect.left>=view.left&&rect.right<=view.right&&rect.top>=view.top&&rect.bottom<=view.bottom;
    }),'Expanded action EVs must fit inside the mobile dialog');
    await shot('detail',320);
    await p.locator('#flop-rows details summary').first().click();
    await openLab(checked[0],true);
    await p.selectOption('#flop-sort','freq1');
    const desc=await verify(initial,true);
    assert.ok(desc.every((r,i)=>!i||r.mix[1]<=desc[i-1].mix[1]));
    await p.click('#flop-order');
    const asc=await verify(initial,true);
    assert.ok(asc.every((r,i)=>!i||r.mix[1]>=asc[i-1].mix[1]));
    const kinds=initial.map(({item})=>new Set(item.board.map(c=>c[1])).size);
    await p.selectOption('#flop-suits',['','同花','双色','彩虹'][kinds[0]]);
    assert.equal((await visible()).length,kinds.filter(k=>k===kinds[0]).length);
    await verify(initial,true);
    await p.selectOption('#flop-suits','');
    await p.setViewportSize({width:1360,height:980});
    for(let i=1;i<sets.length;i++){
      const start=reads.length;
      await p.selectOption('#flop-group',String(i));
      await wait();
      const batch=reads.slice(start);
      assert.equal(batch.length,sets[i][1].size);
      assert.ok(batch.every(v=>line(v.item)===sets[i][0]));
      await verify(batch,true);
    }
    // One interrupted read remains visible as a partial report; the retry
    // refreshes the whole set. Cancellation never schedules the next board.
    const before=reads.length;
    drop=true;
    await p.selectOption('#flop-group','0');
    await p.waitForSelector('#flop-retry:visible');
    assert.equal((await visible()).length,initial.length-1);
    await p.click('#flop-retry');
    await wait();
    assert.equal((await visible()).length,initial.length);
    assert.equal(reads.length-before,2*initial.length);
    await p.click('#flop-close');
    assert.equal(await p.locator('#flop-dialog article').count(),0);
    await p.uncheck('#set-check');
    assert.ok(await p.isDisabled('#flop-open'));
    await p.locator('[data-set-include]').nth(rows.indexOf(initial[0].item)).check();
    assert.ok(await p.isDisabled('#flop-open'));
    await p.locator('[data-set-include]').nth(rows.indexOf(initial[1].item)).check();
    const selectedStart=reads.length;
    await p.click('#flop-open');
    await wait();
    assert.equal((await visible()).length,2);
    assert.equal(reads.length-selectedStart,2);
    await verify(reads.slice(selectedStart),false);
    await p.click('#flop-close');
    await p.click('#set-check'); // indeterminate -> all
    assert.ok(await p.isChecked('#set-check'));
    let release;
    block=new Promise(resolve=>release=resolve);
    const pending=p.waitForRequest(base+api+'/flop');
    const start=reads.length;
    await p.click('#flop-open');
    await pending;
    await p.click('#flop-cancel');
    release();
    assert.equal(reads.length,start+1);
    assert.ok(await p.isHidden('#flop-content'));
    await p.click('#flop-close');
    const blind=initial[0].item;
    await p.locator('[data-library-open]').nth(rows.indexOf(blind)).click();
    await p.waitForSelector('[data-answer]');
    await p.click('#library-open');
    await p.waitForSelector('[data-library-open]');
    const next=reads.length;
    await p.click('#flop-open');
    await wait();
    assert.match(await p.innerText('#flop-policy'),/已隐藏当前盲题/);
    assert.ok(reads.slice(next).every(r=>boardKey(r.item.board)!==boardKey(blind.board)));
    await p.click('#flop-close');
    await p.click('#library-close');
    assert.ok(await p.isVisible('[data-answer]'));
    assert.equal(await p.locator('#feedback [data-result],#feedback [data-loss]').count(),0);
    assert.deepEqual(errors,[]);
    console.log('FLOP REPORT OK · '+sets.length+' matched groups, '+rows.length+' entries, OOP and IP, EV, analysis, filters, cancellation, blind isolation, mobile');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
