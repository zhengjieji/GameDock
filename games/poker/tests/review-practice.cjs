// One real three-handed game. Compare the same clicks on the live table,
// the completed replay and the independent review API, without controlling cards.
'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');

(async()=>{
  const service=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',
    ['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [banner]=await once(service.stdout,'data');
    const url=String(banner).trim().split(/\s+/)[1];
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    const errors=[],reviews=[];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined,
      args:['--disable-background-networking']});
    async function api(endpoint,body,seat){
      const r=await fetch(url+'/api/'+endpoint,{
        method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
        headers:{'Content-Type':'application/json',...(seat?{'X-Room':seat.room,'X-Token':seat.token}:{})}
      });
      const data=await r.json();
      assert.equal(r.status,200,endpoint+' '+(data.error||''));
      return data;
    }
    const host=await api('create',{name:'Button',capacity:3,bots:0,sb:5,bb:10,ante:1,
      buy_in:2491,min_buy_in:2000,max_buy_in:2600});
    const seats=[host,await api('join',{name:'Small',room:host.room,buy_in:2377}),
      await api('join',{name:'Big',room:host.room,buy_in:2237})];
    const get=i=>api('state',null,seats[i]);
    const command=async(i,action,to)=>api('command',{seq:(await get(i)).seq,action,to},seats[i]);
    async function newPage(){
      const p=await browser.newPage({viewport:{width:1360,height:880},reducedMotion:'reduce'});
      p.setDefaultTimeout(15000);
      if(process.env.POKERLAB_WEB_OVERLAY){
        await p.route(/\/(app\.js|review\.(js|css))$/,route=>route.fulfill({
          path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1))}));
      }
      p.on('pageerror',e=>errors.push(e.message));
      p.on('request',r=>{if(r.url()===url+'/api/study/review')reviews.push(r.postDataJSON());});
      return p;
    }
    const pages=[];
    for(const {room,token} of seats){
      const p=await newPage();
      await p.addInitScript(seat=>sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify(seat)),{room,token});
      await p.goto(url);
      pages.push(p);
    }
    const live=async(i,action,to)=>{
      const p=pages[i];
      const reply=p.waitForResponse(r=>r.url()===url+'/api/command');
      await p.click('[data-cmd="'+action+'"]:enabled');
      const r=await reply;
      const data=await r.json(),sent=r.request().postDataJSON();
      assert.equal(r.status(),200,JSON.stringify(data.error));
      assert.equal(sent.action,action);
      if(to!=null)assert.equal(sent.to,to);
    };
    async function size(i,full,half,replay=false){
      const p=pages[i],group=p.locator(replay?'.rr-presets':'.quick');
      const field=replay?'#rr-amount':'#raise',slider=replay?'#rr-slider':'#slider';
      await group.waitFor();
      for(const [name,total] of [['半池',half],['满池',full]]){
        const b=group.getByRole('button',{name,exact:true});
        if(total===null){assert.equal(await b.count(),0);continue;}
        assert.equal(await b.getAttribute(replay?'data-size':'data-target'),String(total));
        await b.click();
        assert.equal(await p.inputValue(field),String(total));
        assert.equal(await p.inputValue(slider),String(total));
        assert.equal(await b.getAttribute('aria-pressed'),'true');
        const label=(await p.innerText(replay?'#rr-to':'#raise-label')).replaceAll(',','');
        assert.equal(label,String(total));
      }
    }
    await command(0,'start');
    await command(0,'raise_to',24);
    await size(1,85,55); // Already posted 5, cost 19. Pot 42 becomes 61.
    await live(1,'call');
    await live(2,'call');
    await size(1,75,38); // No wager yet, pot 3 x (24 + 1 ante).
    await live(1,'raise_to',75);
    await size(2,300,188); // 75 + (150 + 75).
    await live(2,'raise_to',300);
    await live(0,'fold');
    await size(1,975,638); // Already paid 75. Price 300, cost 225, pot 450.
    await live(1,'raise_to',975);
    await size(2,null,1988); // Full 3000 exceeds the 2212 total. Half rounds up.
    await live(2,'raise_to',1988);
    await live(1,'fold');
    const snapshots=await Promise.all(seats.map((_,i)=>get(i)));
    await Promise.all(pages.map(async(p,i)=>{
      await p.click('[data-ui="replay"]');
      assert.equal(Number(await p.getAttribute('#seek','max')),snapshots[i].replay.length-1);
    }));
    // A live multiplayer table deals again in ten seconds, closing any
    // in-flight review. Keep the real three viewpoints for offline study
    // while the host waits for opponents. No clock or engine overrides.
    await Promise.all(pages.map(p=>p.close()));
    await command(2,'leave');
    await command(1,'leave');
    const waiting=await get(0);
    const writes=[];
    await Promise.all(snapshots.map(async({hand_no,sb,bb,ante,me,hand,replay},i)=>{
      const p=pages[i]=await newPage();
      p.on('request',r=>{
        if(r.url()===url+'/api/command')writes.push(r.postDataJSON().action);
      });
      await p.goto(url+'/#replay');
      await p.setInputFiles('#history-file',{name:'hand.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({hand_no,sb,bb,ante,me,hand,replay}))});
      await p.waitForFunction(len=>Number(document.querySelector('#seek')?.max)===len-1,replay.length);
    }));
    async function decision(i,street,pot){
      const p=pages[i],frames=snapshots[i].replay;
      const index=frames.findIndex(f=>f.street===street&&f.pot===pot&&f.legal&&f.actor===i);
      assert.ok(index>=0,'missing public decision '+[i,street,pot]);
      const seek=p.locator('#seek');
      await seek.press('Home');
      for(let j=0;j<index;j++)await seek.press('ArrowRight');
      assert.equal(await seek.inputValue(),String(index));
      await p.waitForSelector('#rr-amount');
      assert.equal(await p.locator('.rr-answer').count(),0);
      assert.equal(await p.locator('[data-rr-range],#rr-range').count(),0);
      return p;
    }
    async function review(i,to,totals){
      const p=pages[i];
      const [r]=await Promise.all([
        p.waitForResponse(r=>r.url()===url+'/api/study/review',{timeout:45000}),
        p.click('[data-move=raise_to]')
      ]);
      const data=await r.json();
      assert.equal(r.status(),200,data.error);
      const q=r.request().postDataJSON();
      assert.deepEqual(q.include_to,totals);
      const rows=(data.adaptive||data).actions;
      const action=rows.find(a=>a.action==='raise_to'&&a.to===to);
      assert.ok(action,'selected total missing from evaluation');
      const target=p.locator('.rr-row.selected[data-eval=raise_to][data-total="'+to+'"]');
      const text=await target.locator('strong').innerText();
      assert.ok(Math.abs(Number(text.replaceAll(',',''))-action.ev)<.00051);
      assert.equal((await get(0)).seq,waiting.seq,'offline study changed the live room');
      assert.deepEqual(writes,[],'offline study sent a live command');
      return {data,q};
    }
    for(const [i,pot,full,half] of [[1,75,75,38],[2,150,300,188],[1,450,975,638],[2,1350,null,1988]]){
      const p=await decision(i,'flop',pot);
      await size(i,full,half,true);
      const to=full??half;
      const {data}=await review(i,to,[to]);
      assert.equal(data.position.pot,pot);
      assert.match(await p.innerText('.rr-row.selected'),/原行动/);
      assert.equal(await p.locator('[data-rr-range]').count(),0);
    }
    const p=await decision(1,'preflop',42);
    await size(1,85,55,true);
    const {data,q}=await review(1,85,[85]);
    assert.deepEqual(q.history,[{seat:0,action:'raise_to',to:24,street:'preflop'}]);
    assert.deepEqual(q.board,[]);
    assert.deepEqual(q.stacks,[2491,2377,2237]);
    assert.ok(data.adaptive);
    const {actions,table}=data.adaptive;
    const sent=reviews.length;
    const amount=v=>Number(v.replaceAll(',',''));
    const fmt=p=>p>0&&p<.0001?'<0.01%':p<1&&p>.9999?'>99.99%':Number((100*p).toFixed(2))+'%';
    const ranks='AKQJT98765432';
    const [a,b]=[...q.hole].sort((x,y)=>ranks.indexOf(x[0])-ranks.indexOf(y[0]));
    const own=a[0]+b[0]+(a[0]===b[0]?'':a[1]===b[1]?'s':'o');
    await p.click('[data-rr-range]');
    const modal=p.locator('#rr-range');
    await modal.waitFor();
    assert.match(await modal.innerText(),/自我对弈/);
    const expected=table.map(r=>r.class).sort();
    const observed=await modal.locator('[data-rr-class]').evaluateAll(nodes=>nodes.map(n=>n.dataset.rrClass));
    assert.deepEqual([...observed].sort(),expected);
    assert.deepEqual(observed.slice(0,2),['AA','AKs']);
    assert.equal(observed[13],'AKo');
    const details=async k=>{
      assert.equal(await modal.locator('[data-rr-class][aria-pressed=true]').innerText(),k);
      assert.deepEqual(await modal.locator('[data-rr-class]').evaluateAll(nodes=>
        nodes.filter(n=>n.tabIndex>=0).map(n=>n.textContent)),[k]);
      const item=table.find(t=>t.class===k);
      const rows=await modal.locator('[data-rr-index]').evaluateAll(nodes=>nodes.sort((a,b)=>+a.dataset.rrIndex - +b.dataset.rrIndex).map(e=>({
        action:e.dataset.action,to:+e.dataset.total,rate:e.querySelector('b').textContent,
        ev:e.querySelector('strong')?.textContent,labels:e.querySelector('small')?.textContent
      })));
      if(!item.visits){
        assert.match(await modal.innerText(),/训练未抽到/);
        assert.deepEqual(rows,[]);
        return;
      }
      assert.equal(rows.length,actions.length);
      rows.forEach((row,i)=>{
        assert.equal(row.action,actions[i].action);
        assert.equal(row.to,actions[i].to);
        assert.equal(row.rate,fmt(item.frequencies[i]));
        if(k===own){
          assert.ok(Math.abs(amount(row.ev)-actions[i].ev)<.00051);
          if(row.to===85)assert.equal(row.labels,'你选的');
          if(row.action==='call')assert.equal(row.labels,'原行动');
        }else{
          assert.equal(row.ev,undefined,'other classes must not display the actual cards’ EV');
          assert.equal(row.labels,undefined);
        }
      });
    };
    await details(own);
    const fits=async width=>{
      await p.setViewportSize({width,height:width<=390?844:880});
      const errors=await modal.evaluate(box=>{
        const elements=Array.from(box.querySelectorAll('[data-rr-class]'));
        const issues=[];
        if(box.scrollWidth>box.clientWidth+1||box.getBoundingClientRect().right>innerWidth+1)issues.push('overflow');
        const rects=elements.map(e=>e.getBoundingClientRect());
        for(let i=0;i<rects.length;i++){
          const r=rects[i],el=elements[i];
          if(r.width<18||r.left<0||r.right>innerWidth+1||el.scrollWidth>el.clientWidth+1)issues.push(el.textContent);
          if(i%13&&rects[i-1].right>r.left+.5)issues.push('horizontal overlap');
          if(i>=13&&rects[i-13].bottom>r.top+.5)issues.push('vertical overlap');
        }
        return issues;
      });
      assert.deepEqual(errors,[],width+'px '+errors.join(','));
      if(process.env.SHOTS&&[390,1360].includes(width)){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,'review-own-'+width+'.png'),animations:'disabled'});
      }
    };
    for(const width of [1360,820,390,320])await fits(width);
    const selected=actions.findIndex(x=>x.to===85);
    await modal.locator('[data-rr-filter="'+selected+'"]').click();
    const labels=await modal.locator('[data-rr-class]').evaluateAll(nodes=>nodes.map(n=>[n.textContent,n.title]));
    for(const [k,label] of labels){
      const entry=table.find(t=>t.class===k);
      if(entry.visits)assert.ok(label.endsWith('加注到 85 '+fmt(entry.frequencies[selected])),label);
      else assert.match(label,/未训练/);
    }
    const other=own==='AKs'?'AA':'AKs';
    await modal.locator('[data-rr-class="'+other+'"]').click();
    await details(other);
    await p.keyboard.press('ArrowDown');
    const below=observed[observed.indexOf(other)+13];
    await details(below);
    if(below!==own)await modal.locator('[data-rr-home]').click();
    await details(own);
    await p.keyboard.press('Escape');
    await modal.waitFor({state:'detached'});
    assert.equal(reviews.length,sent,'the frequency grid must reuse the original fit');
    await p.click('[data-rr-range]');
    await modal.waitFor();
    await modal.locator('[data-rr-class="'+other+'"]').click();
    const values=p.waitForResponse(r=>r.url().endsWith('/study/review')&&r.request().postDataJSON().range_samples===1024);
    await modal.locator('[data-rr-eval]').click();
    const reply=await values,body=reply.request().postDataJSON(),full=await reply.json();
    assert.equal(reply.status(),200,JSON.stringify(full).slice(0,150));
    for(const field of ['seed','history','include_to','hole','viewer','button','stacks','sb','bb','ante','rake_bps','rake_cap']){
      assert.deepEqual(body[field],q[field],field);
    }
    await modal.locator('[data-rr-estimate]').waitFor();
    assert.equal(full.range_eval.samples_per_class,1024);
    assert.equal(full.range_eval.table.length,169);
    const heat=async i=>{
      await modal.locator('[data-rr-filter="'+i+'"]').click();
      const cells=await modal.locator('[data-rr-class]').evaluateAll(nodes=>nodes.map(el=>[el.textContent,+el.dataset.ev]));
      assert.equal(cells.length,169);
      for(const [klass,value] of cells){
        const row=full.range_eval.table.find(r=>r.class===klass);
        assert.equal(value,i<0?row.mix_ev:row.ev[i]);
      }
    };
    await heat(selected);await heat(-1);
    for(const k of [other,own]){
      await modal.locator('[data-rr-class="'+k+'"]').click();
      const detail=modal.locator('.rr-range-detail');
      assert.match(await detail.innerText(),/配对标准误/);
      const metrics=full.range_eval.table.find(t=>t.class===k);
      const actual=await detail.locator('[data-rr-index]').evaluateAll(nodes=>nodes.sort((a,b)=>+a.dataset.rrIndex - +b.dataset.rrIndex).map(node=>[
        node.dataset.action,+node.dataset.total,node.querySelector('b').textContent,node.querySelector('strong').textContent
      ]));
      assert.equal(actual.length,actions.length);
      actual.forEach(([action,to,freq,ev],i)=>{
        assert.equal(action,actions[i].action);
        assert.equal(to,actions[i].to);
        assert.equal(freq,fmt(metrics.frequencies[i]));
        assert.ok(Math.abs(amount(ev)-metrics.ev[i])<.00051);
      });
      if(k===other){
        for(const width of [1360,390,320]){
          await p.setViewportSize({width,height:width>=900?900:844});
          assert.ok(await modal.evaluate(el=>el.clientWidth+1>=el.scrollWidth&&
            Array.from(el.querySelectorAll('[data-rr-class]')).every(b=>b.clientWidth+1>=b.scrollWidth)));
          await modal.evaluate(el=>el.scrollTop=0);
          if(process.env.SHOTS&&width!==320)await p.screenshot({path:path.join(process.env.SHOTS,'review-ev-'+width+'.png'),animations:'disabled'});
        }
      }
    }
    await modal.locator('[data-rr-eval]').click();await details(own);
    await modal.locator('[data-rr-eval]').click();await modal.locator('[data-rr-estimate]').waitFor();
    await p.keyboard.press('Escape');
    await modal.waitFor({state:'detached'});
    assert.equal(reviews.length,sent+1,'switching estimates should reuse the same draw');

    await p.click('.rr-base summary');
    await p.click('[data-insight]');
    await p.waitForSelector('#review-insight[open]');
    await p.click('[data-ri-close]');
    await p.click('[data-replay=retry]');
    await p.waitForSelector('#rr-amount');
    assert.equal(await p.locator('[data-rr-range],#rr-range').count(),0);
    const btn=await decision(0,'preflop',18);
    await btn.fill('#rr-amount','35');
    const open=await review(0,35,[24,35]);
    assert.deepEqual(open.q.history,[]);
    await btn.click('[data-rr-range]');
    for(const [total,tag] of [[24,'原行动'],[35,'你选的']]){
      const row=btn.locator('#rr-range [data-action=raise_to][data-total="'+total+'"]');
      assert.equal(await row.locator('small').innerText(),tag);
      const value=open.data.adaptive.actions.find(a=>a.action==='raise_to'&&a.to===total);
      assert.ok(Math.abs(amount(await row.locator('strong').innerText())-value.ev)<.00051);
    }
    await btn.click('[data-rr-close]');
    await btn.locator('#rr-range').waitFor({state:'detached'});
    assert.deepEqual(errors,[]);
    console.log('Live and replay pot sizes, exact EVs, 169-class strategy and opponent views passed.');
  }finally{
    await browser?.close();
    service.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
