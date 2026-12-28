'use strict';
// Real multi-client cash tables. All hands, clocks and public events come
// from the server. Only the viewports and the player's unit setting change.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const assert=require('node:assert/strict');
const path=require('node:path');

(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const errors=[];
    async function api(endpoint,body,ticket){
      const response=await fetch(url+'/api/'+endpoint,{
        method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})}
      });
      const data=await response.json();
      assert.equal(response.status,200,endpoint+' '+(data.error||response.status));
      return data;
    }
    async function view(ticket,reducedMotion="no-preference"){
      const page=await browser.newPage({reducedMotion,viewport:{width:1360,height:850}});
      page.setDefaultTimeout(6000);
      page.on('pageerror',e=>errors.push(e.message));
      if(process.env.POKERLAB_WEB_OVERLAY){
        await page.route(/\/(?:table\.css|(?:chips|table|app)\.js)$/,r=>
          r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
      }
      await page.addInitScript(({room,token})=>{
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
      },ticket);
      await page.goto(url);
      await page.waitForSelector('#stage.playing');
      return page;
    }
    const names=['Alex','Nora','Lucas','Chen','Mina','Theo','Ines','Noel','Kaya'];
    async function deal(count){
      const owner=await api('create',{name:names[0],capacity:9,bots:0,sb:10,bb:20,
        min_buy_in:500,buy_in:2000,max_buy_in:4500});
      const seats=[owner];
      for(let i=1;i<count;i++)seats.push(await api('join',{room:owner.room,name:names[i],buy_in:2000}));
      let state=await api('state',null,owner);
      async function act(action,to){
        const seat=action==='start'?owner:seats[state.hand.actor];
        state=await api('command',{seq:state.seq,action,to},seat);
      }
      async function wait(page){
        await page.waitForFunction(seq=>state?.seq===seq&&!tableMotion,state.seq);
      }
      await act('start');
      return {owner,act,wait,current:()=>state.hand};
    }
    async function shot(p,name){
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true});
    }
    async function leading(p,i,to){
      const current=await p.evaluate(()=>({
        seat:Array.from(document.querySelectorAll('#stage .seat.price-setter'),s=>+s.dataset.player),
        bet:Array.from(document.querySelectorAll('#stage .wager.price-setter'),w=>[+w.dataset.bet,+w.dataset.value]),
      }));
      assert.deepEqual(current,i==null?{seat:[],bet:[]}:{seat:[i],bet:[[i,to]]});
    }
    async function geometry(p,width,height,phase=null){
      await p.setViewportSize({width,height});
      const issues=await p.evaluate(phase=>{
        const results=[];
        const rect=el=>el.getBoundingClientRect();
        const cross=(a,b)=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&
          Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1;
        const stage=document.getElementById('stage');
        const all=sel=>[...stage.querySelectorAll(sel)];
        const bounds=rect(stage);
        for(const part of all('.hole .card,.board .card,.seat,.seat-flag,.dealer,.blind,.rank,.stack .chip-pile i,.wager b')){
          const r=rect(part);
          if(!r.width||!r.height)continue;
          const clearance=Math.min(r.left-bounds.left,bounds.right-r.right,r.top-bounds.top,bounds.bottom-r.bottom);
          if(clearance<0)results.push(part.className+' outside table by '+(-clearance)+'px');
        }
        for(const card of all('.hole .card')){
          for(const label of all('.seat-flag,.wager b,.pot,.board .face,.pot-pile>span:last-child')){
            if(cross(rect(card),rect(label)))results.push('covered '+label.className+' '+label.innerText+' by seat '+card.closest('.seat').dataset.player);
          }
        }
        const obstacles=all('.seat,.wager b,.pot,.board .face,.hole .card,.seat-flag,.blind,.dealer');
        for(const part of all('.wager b,.wager .chip-pile i')){
          const wager=part.closest('.wager');
          for(const other of obstacles){
            if(!wager.contains(other)&&cross(rect(part),rect(other)))
              results.push('bet '+wager.dataset.slot+' on '+other.className+' '+other.innerText);
          }
        }
        const moves=document.querySelector('.moves');
        if(!phase&&!moves)results.push('missing action buttons');
        if(moves&&rect(moves).bottom>innerHeight+1)results.push('buttons below viewport by '+(rect(moves).bottom-innerHeight));
        if(document.documentElement.scrollWidth>innerWidth)results.push('horizontal overflow');
        for(const seat of all('.seat')){
          const value=Number(seat.querySelector('.stack').title.split(' ')[0].replaceAll(',',''));
          const disks=[...seat.querySelectorAll('.chip-pile i')];
          const shown=disks.reduce((acc,d)=>acc+Number(d.parentNode.dataset.denom),0);
          if(shown!==value||!phase&&disks.length<=2)results.push('wrong chip representation '+shown+'/'+value);
        }
        return results;
      },phase);
      if(issues.length)await shot(p,'collision-'+(phase||'raise')+'-'+width);
      assert.deepEqual(issues,[],(phase||'raise')+' '+width+'px '+issues.join(', '));
    }
    for(const count of [6,9]){
      const {owner,act,wait}=await deal(count);
      await act('raise_to',90);
      for(let i=4;i<count;i++)await act('call');
      const p=await view(owner);
      await wait(p);
      await leading(p,3,90);
      await act('call');
      await act('raise_to',240);
      for(let i=2;i<count;i++)await act('call');
      await wait(p);
      await leading(p,1,240);
      assert.equal(await p.locator('#stage .wager.my-wager').getAttribute('data-value'),'90');
      assert.equal(await p.locator('#stage .wager.my-wager').getAttribute('data-bet'),
        await p.locator('#stage .seat.mine').getAttribute('data-player'));
      assert.equal(await p.innerText('#stage .seat.price-setter .seat-flag'),'加注');
      assert.equal(await p.innerText('[data-cmd=call] b'),'150');
      assert.equal(await p.innerText('#raise-label'),'390');
      assert.equal(await p.innerText('#raise-extra'),'再投入 300');
      await p.fill('#raise','380');
      assert.equal(await p.innerText('#raise-extra'),'再投入 —');
      assert.ok(await p.isDisabled('[data-cmd=raise_to]'));
      await p.fill('#raise','515');
      assert.equal(await p.innerText('#raise-extra'),'再投入 425');
      await p.click('[data-ui=bb]');
      assert.equal(await p.innerText('#raise-label'),'25.75 BB');
      assert.equal(await p.innerText('#raise-extra'),'再投入 21.25 BB');
      await p.click('[data-ui=bb]');
      await p.locator('[data-target]').first().click();
      assert.equal((await p.innerText('#raise-extra')).replaceAll(',',''),'再投入 '+(+await p.inputValue('#raise')-90));
      await p.locator('#slider').evaluate(e=>{e.value=e.min;e.dispatchEvent(new Event('input',{bubbles:true}));});
      assert.equal(await p.innerText('#raise-extra'),'再投入 300');
      for(const [width,height] of [[1360,850],[768,844],[590,860],[390,844],[375,667],[320,690]]){
        await geometry(p,width,height);
        await shot(p,'cash-'+count+'-'+width);
        await p.click('[data-ui=bb]');
        await geometry(p,width,height);
        await leading(p,1,240);
        assert.equal(await p.innerText('#raise-extra'),'再投入 15 BB');
        await p.click('[data-ui=bb]');
      }
      await act('call');
      await wait(p);
      await leading(p,null);
      assert.equal(await p.locator('#stage .board .face').count(),3);
      await act('raise_to',250);
      for(let i=2;i<count;i++)await act('fold');
      await wait(p);
      await leading(p,1,250);
      await act('fold');
      await wait(p);
      await leading(p,null);
      if(count===6){
        const join=await api('join',{room:owner.room,name:'June',buy_in:1500});
        const guest=await view(join);
        assert.match(await guest.innerText('.waiting-seats'),/你已入座.*下一手参与.*June.*1,500/s);
        assert.equal(await guest.locator('#stage .seat').count(),6);
        assert.equal(await guest.locator('#stage .mine').count(),0);
        await p.waitForSelector('.waiting-seats');
        assert.match(await p.innerText('.waiting-seats'),/下一手加入.*June/s);
        await shot(guest,'between-hands');
        await p.click('[data-cmd=start]');
        await guest.waitForSelector('#stage .seat.mine');
        assert.match(await guest.innerText('#stage .seat.mine .seat-name'),/我 · June/);
        assert.equal(await guest.locator('.waiting-seats').count(),0);
        await guest.close();
      }
      await p.close();
    }
    // Compare the same real game at ten widths. On each street all but
    // the final caller have bet, so even the interior lanes are occupied.
    for(let n=2;n<=9;n++){
      const {owner,act,wait,current}=await deal(n);
      const p=await view(owner,'reduce');
      async function checkStreet(label){
        await wait(p);
        for(const [width,height] of [[1440,900],[1366,696],[1280,720],[1024,768],[900,790],[768,844],
                                     [700,800],[600,680],[590,850],[576,720],[550,710],[414,896],[390,844],[375,667],[320,690]]){
          await geometry(p,width,height,n+'-'+label);
        }
      }
      await checkStreet('blinds');
      await act('raise_to',80);
      for(let i=1;i<n;i++)await act('call');
      for(const street of ['flop','turn','river']){
        assert.equal(current().street,street);
        await act('raise_to',100);
        for(let i=0;i<n-2;i++)await act('call');
        await checkStreet(street);
        await act('call');
      }
      assert.equal(current().street,'finished');
      await checkStreet('showdown');
      await p.close();
    }
    assert.deepEqual(errors,[]);
    console.log('TABLE CLARITY OK · 600 layouts, 2–9 seats, re-raises and calls, chip/BB geometry, new seat between hands');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
