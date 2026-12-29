'use strict';
// Two live seats. The browser owns the small blind and the other player
// acts over HTTP. No hand, legal-action or pricing response is mocked.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');

(async()=>{
  const env={...process.env};
  for(const k of ['POKERLAB_ACCOUNTS','POKERLAB_STATE','POKERLAB_STATE_KEY_FILE','POKERLAB_CACHE'])delete env[k];
  const server=spawn(bin,['--bind','127.0.0.1:0'],{env,windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    async function api(endpoint,body,ticket){
      const response=await fetch(url+'/api/'+endpoint,{
        method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})},
      });
      const data=await response.json();
      assert.equal(response.status,200,endpoint+' '+(data.error||response.status));
      return data;
    }
    let hero=await api('create',{name:'Nora',capacity:2,bots:0,sb:10,bb:20,ante:4,
      min_buy_in:500,buy_in:1984,max_buy_in:5000});
    const villain=await api('join',{name:'Alex',room:hero.room,buy_in:2000});
    const snapshot=()=>api('state',null,hero);
    let game=await snapshot();
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:900},reducedMotion:'reduce'});
    const errors=[],commands=[];
    p.setDefaultTimeout(7000);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(r.url()===url+'/api/command')commands.push(r.postDataJSON().action);});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:styles\.css|table\.css|(?:app|chips|table)\.js)$/,r=>
        r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
    }
    await p.addInitScript(({room,token})=>{
      if(!sessionStorage.getItem('pokerlab.seat.v1'))
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
    },hero);
    async function wait(){
      await p.waitForFunction(seq=>state?.seq===seq&&!tableMotion&&!working,game.seq);
    }
    async function mine(action,to,confirm=false){
      const response=p.waitForResponse(r=>r.url()===url+'/api/command');
      await p.click('[data-cmd="'+action+'"]');
      if(confirm){
        await unchanged();
        await p.click('#confirm-all-in');
      }
      const r=await response;
      assert.equal(r.status(),200);
      const body=r.request().postDataJSON();
      assert.deepEqual([body.action,body.to,body.seq],[action,to,game.seq]);
      game=await r.json();
      await wait();
    }
    async function other(action,to){
      assert.equal(game.hand.seats[game.hand.actor].roster_index,1);
      game=await api('command',{seq:game.seq,action,to},villain);
      await wait();
      game=await snapshot();
    }
    async function unchanged(){
      assert.equal((await snapshot()).seq,game.seq,'A settings change submitted a table action');
    }
    async function shot(name){
      const issues=await p.evaluate(()=>{
        const list=[],dialog=document.querySelector('dialog[open]');
        if(document.documentElement.scrollWidth>innerWidth)list.push('page overflow');
        const elements=document.querySelectorAll(dialog?
          'dialog[open],#size-presets,#size-presets input,#size-presets button':
          '.table-tools,.table-tools button,.action-dock,.quick,.quick button,.moves button');
        for(const el of elements){
          const r=el.getBoundingClientRect();
          if(!r.width)continue;
          if(r.left < -1 || r.right > innerWidth+1 || el.scrollWidth>el.clientWidth+1)
            list.push((el.id||el.innerText)+' overflow');
          if(!dialog&&el.matches('.moves button')&&r.bottom>innerHeight+1)list.push('actions below viewport');
        }
        if(!dialog&&innerWidth===320){
          const units=[...document.querySelectorAll('.quick .preset-unit')].map(s=>s.getBoundingClientRect().top);
          if(units.length>=3&&Math.max(...units)-Math.min(...units)>1)list.push('misaligned preset units');
          for(const amount of document.querySelectorAll('.moves button small span')){
            if(!amount.getBoundingClientRect().width)continue;
            const range=document.createRange();
            range.selectNodeContents(amount);
            if(range.getClientRects().length>1)list.push('wrapped extra amount '+amount.innerText);
          }
        }
        return list;
      });
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,'table-sizing-'+name+'.png'),animations:'disabled'});
      }
      assert.deepEqual(issues,[],name+' '+issues.join(', '));
    }
    const defaults=['2','2.5','3','4','1/3','50','75','100'];
    const custom=['2','2.25','3.5','','1/3','45','2/3','100'];
    const fields=['open','pot'].flatMap(name=>[0,1,2,3].map(i=>'#'+name+'-'+i));
    const read=()=>p.evaluate(fields=>fields.map(id=>document.querySelector(id).value),fields);
    const sizes=()=>p.locator('.quick [data-target]').evaluateAll(nodes=>nodes.map(n=>Number(n.dataset.target)));
    async function edit(values){
      await p.click('[data-ui=sizing]');
      await p.waitForSelector('#size-presets');
      assert.deepEqual(await read(),values);
    }
    async function save(){
      await p.click('#size-save');
      await p.waitForSelector('#size-presets',{state:'hidden'});
      await unchanged();
    }
    async function set(values){
      for(const [i,v] of values.entries())await p.fill(fields[i],v);
    }
    async function expectInvalid(change){
      const candidate=defaults.slice();
      for(const [i,v] of Object.entries(change))candidate[i]=v;
      await set(candidate);
      if(await p.isEnabled('#size-save'))await p.click('#size-save');
      assert.ok(await p.isVisible('#size-presets'),'accepted '+JSON.stringify(change));
      assert.ok((await p.innerText('#size-issue')).trim(),'no explanation for '+JSON.stringify(change));
    }
    async function target(to){
      const selector='.quick [data-target="'+to+'"]';
      await p.click(selector);
      assert.equal(await p.getAttribute(selector,'aria-pressed'),'true');
      assert.equal(await p.inputValue('#raise'),String(to));
      assert.equal(await p.inputValue('#slider'),String(to));
      assert.equal(await p.innerText('#raise-label'),String(to));
      await unchanged();
    }

    await p.goto(url);await wait();
    await edit(defaults);
    for(const changes of [
      {0:'1.99'},{0:'99.01'},{0:'2.125'},{1:'2.00'},
      {4:'0'},{4:'1000'},{4:'45.5'},{4:'1/0'},{4:'2/3',5:'2/3'},{5:'75'},
      {0:'',1:'',2:'',3:''},{4:'',5:'',6:'',7:''}
    ])await expectInvalid(changes);
    await set(custom);
    await shot('settings');
    await save();
    assert.deepEqual(commands,[]);
    await p.reload();await wait();
    await edit(custom);
    await p.click('#size-defaults');
    assert.deepEqual(await read(),defaults);
    await p.click('#dismiss');
    await edit(custom);await p.click('#dismiss');
    await mine('start');
    assert.equal(game.hand.pot,38);
    assert.equal(game.hand.legal.call_add,10);
    assert.deepEqual(await sizes(),[40,45,70]);
    assert.match(await p.innerText('[data-target="45"]'),/2\.25\s*BB/);
    await target(45);
    assert.equal(await p.innerText('#raise-extra'),'再投入 35');
    const toggleUnit=()=>p.click('[data-ui=bb]');
    await toggleUnit();
    assert.equal(await p.innerText('.sizing .target span'),'BB');
    assert.equal(await p.inputValue('#raise'),'2.25');
    assert.equal(await p.innerText('#raise-bb'),'加至 45 筹码');
    await p.fill('#raise','2.85');
    assert.equal(await p.inputValue('#slider'),'57');
    assert.equal(await p.innerText('#raise-extra'),'再投入 2.35 BB');
    await toggleUnit();
    assert.equal(await p.inputValue('#raise'),'57');
    await p.fill('#raise','57');
    await p.setViewportSize({width:320,height:844});
    await edit(custom);
    await p.fill('#open-3','4');
    await shot('settings-320');
    await save();
    assert.deepEqual(await sizes(),[40,45,70,80]);
    assert.equal(await p.inputValue('#raise'),'57');
    assert.equal(await p.inputValue('#slider'),'57');
    assert.equal(await p.innerText('#raise-extra'),'再投入 47');
    await target(45);
    await shot('open-320');
    const limits=['2.01','2.02','2.44','99','1','999','',''];
    await edit(['2','2.25','3.5','4','1/3','45','2/3','100']);
    await set(limits);
    await save();
    // The first two presets round to the same legal wager. Keep one,
    // retain an exact 99 BB all-in, and preserve the existing 45-chip draft.
    assert.deepEqual(await sizes(),[40,49,1980]);
    assert.equal(await p.inputValue('#raise'),'45');
    const openJam=async(selector)=>{
      await p.click(selector);
      assert.equal(await p.innerText('#confirm-all-in'),'确认全压');
      assert.equal(await p.evaluate(()=>document.activeElement.id),'cancel-all-in');
      assert.match(await p.innerText('#all-in-cost'),/1,970 筹码.*98\.5 BB.*本街已投 10.*合计 1,980 筹码/s);
      assert.match(await p.innerText('#all-in-clock'),/剩余 \d+ 秒/);
      await unchanged();
    };
    // A separate shove cannot replace a prepared non-all-in raise on cancel.
    await openJam('[data-cmd=all_in]');
    await p.keyboard.press('Enter');
    assert.equal(await p.inputValue('#raise'),'45');
    const callBounds=()=>p.locator('[data-cmd=call]').boundingBox();
    const beforeJam=await callBounds();
    await p.click('[data-target="1980"]');
    assert.equal(await p.innerText('#raise-verb'),'全压至');
    assert.ok(await p.isHidden('[data-cmd=all_in]'));
    assert.deepEqual(await callBounds(),beforeJam,'selecting all-in moved Call');
    await shot('selected-jam-320');
    await openJam('[data-cmd=raise_to]');
    await shot('confirm-320');
    await p.keyboard.press('Escape');
    await p.fill('#raise','1980');
    await openJam('[data-cmd=raise_to]');
    await p.click('#cancel-all-in');
    await p.press('#slider','Home');await p.press('#slider','End');
    assert.equal(await p.inputValue('#raise'),'1980');
    await openJam('[data-cmd=raise_to]');
    await p.click('#cancel-all-in');
    await p.fill('#raise','45');
    assert.ok(await p.isVisible('[data-cmd=all_in]'));
    assert.equal(await p.innerText('#raise-verb'),'加注到');
    assert.equal(await p.getAttribute('[data-cmd=raise_to]','aria-haspopup'),null);
    assert.deepEqual(commands,['start']);
    await mine('raise_to',45);
    assert.equal(game.hand.seats[0].paid,49);
    await other('raise_to',110);
    // 45 + 110 + two antes. The 65 owed is included exactly once
    // before computing the extra raise. 110 + round(228 * .45) = 213.
    assert.equal(game.hand.pot,163);
    assert.equal(game.hand.legal.call_add,65);
    // Both 1% and 999% are outside the legal raise range for this spot.
    assert.deepEqual(await sizes(),[175]);
    assert.equal(await p.innerText('[data-target="175"]'),'最小');
    await edit(limits);
    await set(['2','2.25','3.5','4','1/3','45','2/3','100']);
    await save();
    assert.deepEqual(await sizes(),[186,213,262,338]);
    assert.match(await p.innerText('[data-target="213"]'),/45\s*%/);
    await target(213);
    assert.equal(await p.innerText('#raise-extra'),'再投入 168');
    await shot('reraise-320');
    await p.setViewportSize({width:1360,height:900});
    await shot('reraise');
    await mine('raise_to',213);
    await other('call');
    await other('check');
    assert.equal(game.hand.street,'flop');
    assert.equal(game.hand.pot,434);
    assert.deepEqual(await sizes(),[145,195,289,434]);
    await target(195);
    await edit(['2','2.25','3.5','4','1/3','45','2/3','100']);
    await set(['2','','','','','45','','']);
    await save();
    assert.deepEqual(await sizes(),[195]);
    assert.equal(await p.inputValue('#raise'),'195');
    // Empty slots are removed, keeping the order of retained buttons.
    await edit(['2','','','','45','','','']);
    await p.click('#size-defaults');
    await save();
    assert.deepEqual(await sizes(),[145,217,326,434]);
    assert.equal(await p.inputValue('#raise'),'195');
    await p.reload();await wait();
    await edit(defaults);await p.click('#dismiss');
    assert.deepEqual(await sizes(),[145,217,326,434]);
    await target(145);
    await mine('raise_to',145);
    assert.equal(game.hand.seats[0].bet,145);
    assert.deepEqual(commands,['start','raise_to','raise_to','raise_to']);
    await other('raise_to',400);
    await toggleUnit();
    await p.fill('#raise','88.35');
    assert.equal(await p.innerText('#raise-bb'),'加至 1,767 筹码');
    assert.ok(await p.isHidden('[data-cmd=all_in]'));
    await mine('raise_to',1767,true);
    assert.equal(game.hand.seats[0].stack,0);
    assert.equal(game.hand.events.at(-1).all_in,true);
    assert.equal(game.hand.events.at(-1).amount,1622);
    assert.equal(commands.length,5);
    // Start new hands with blinds that require actual chip rounding.
    async function freshHand(sb,bb,buy_in){
      hero=await api('create',{name:'Nora',capacity:2,bots:0,sb,bb,ante:0,
        min_buy_in:buy_in,buy_in,max_buy_in:buy_in});
      await api('join',{name:'Alex',room:hero.room,buy_in});
      game=await snapshot();
      await p.evaluate(({room,token})=>sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token})),hero);
      await p.reload();await wait();
      await mine('start');
      assert.equal(await p.innerText('.sizing .target span'),'BB');
    }
    await freshHand(7,13,1300);
    await edit(defaults);
    await set(custom);
    await save();
    await p.click('[data-target="29"]');
    assert.equal(await p.innerText('[data-target="29"]'),'≈2.23 BB');
    assert.equal(await p.inputValue('#raise'),'2.23');
    assert.equal(await p.innerText('#raise-bb'),'加至 29 筹码');
    await p.setViewportSize({width:320,height:740});
    await shot('odd-bb-320');
    for(const invalid of ['','1','101','3.0000000001']){
      await p.fill('#raise',invalid);
      assert.ok(await p.isDisabled('[data-cmd=raise_to]'));
      await toggleUnit();
      assert.equal(await p.inputValue('#raise'),'');
      assert.ok(await p.isDisabled('[data-cmd=raise_to]'));
      await toggleUnit();
      assert.equal(await p.inputValue('#raise'),invalid);
    }
    await p.fill('#raise','2.25');
    assert.equal(await p.innerText('#raise-label'),'≈2.23 BB');
    assert.equal(await p.innerText('#raise-bb'),'加至 29 筹码');
    assert.equal(await p.getAttribute('[data-target="29"]','aria-pressed'),'true');
    await toggleUnit();
    assert.equal(await p.inputValue('#raise'),'29');
    await toggleUnit();
    assert.equal(await p.inputValue('#raise'),'2.25');
    await mine('raise_to',29);
    await freshHand(5,10,1000);
    await p.fill('#raise','2.05');
    assert.equal(await p.innerText('#raise-bb'),'加至 21 筹码');
    await mine('raise_to',21);
    await freshHand(1000,2500,250000);
    await toggleUnit();
    await p.fill('#raise','5101');
    await toggleUnit();
    assert.equal(await p.inputValue('#raise'),'2.0404');
    assert.equal(await p.innerText('#raise-bb'),'加至 5,101 筹码');
    await mine('raise_to',5101);
    assert.deepEqual(errors,[]);
    console.log('PASS heads-up 10/20 ante 4, BB entry, 7/13 and half-chip rounding, deep stacks, all-in, 45% after call, exact thirds, draft, 320/1360');
  }finally{
    await browser?.close();server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
