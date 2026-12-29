'use strict';
// Optional local recording. The browser runs the shipping page at its normal speed.
// Frames are sampled from Chrome's compositor. No user profile or outside service.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const {chromium}=require('playwright');
const sharp=require('sharp');
const file=process.argv[2];
assert.ok(file && file.endsWith('.gif') && !fs.existsSync(file),'Choose a new .gif path');
const width=1200,height=880,scale=.85;
const w=width*scale,h=height*scale;
(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  const frames=[],errors=[];
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const p=await browser.newPage({viewport:{width,height},deviceScaleFactor:scale,reducedMotion:'no-preference'});
    p.on('pageerror',e=>errors.push(e.message));
    p.setDefaultTimeout(6000);
    const delay=ms=>p.waitForTimeout(ms);
    async function api(route,params,who){
      const res=await fetch(url+'/api/'+route,{method:params?'POST':'GET',
        headers:{'Content-Type':'application/json',...(who?{'X-Room':who.room,'X-Token':who.token}:{})},
        body:params?JSON.stringify(params):undefined});
      assert.ok(res.ok,route+' '+res.status);
      return res.json();
    }
    // Five staggered stacks, an ante, a folded contributor and an uncalled
    // excess. Play through the service without supplying cards or outcomes.
    const host=await api('create',{name:'Nora',capacity:5,bots:0,sb:10,bb:20,ante:3,
      buy_in:2000,min_buy_in:500,max_buy_in:5000,rake_bps:500,rake_cap:10});
    const players=[host];
    for(const [name,buy_in] of [['Sam',1500],['Lee',1000],['Kai',500],['Theo',2000]]){
      players.push(await api('join',{room:host.room,name,buy_in}));
    }
    let game=await api('state',null,host);
    async function act(action){
      const ticket=action==='start'?host:players[game.hand.seats[game.hand.actor].roster_index];
      game=await api('command',{seq:game.seq,action},ticket);
      await p.waitForFunction(n=>state.seq===n,game.seq);
    }
    await p.addInitScript(({room,token})=>{
      sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
    },players[3]);
    game=await api('command',{seq:game.seq,action:'start'},host);
    assert.equal(game.hand.actor,3);
    await p.goto(url);
    await p.waitForSelector('#stage.playing');
    await p.evaluate(()=>{
      window.paidPots=[];
      const note=()=>{
        const spot=document.querySelector('.pot-share.distributing');
        if(spot&&!window.paidPots.includes(spot.dataset.potIndex))window.paidPots.push(spot.dataset.potIndex);
      };
      new MutationObserver(note).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});
    });
    let running=true;
    const capture=(async()=>{
      while(running){
        const now=performance.now();
        const bytes=await p.screenshot({type:'jpeg',quality:94});
        frames.push({bytes,time:performance.now()});
        if(frames.length>=360)throw Error('Recording exceeded frame budget');
        if(performance.now()-now<48)await delay(48-(performance.now()-now));
      }
    })();
    try{
      await delay(800);
      await act('all_in');await delay(870);
      await act('all_in');await delay(870);
      await act('fold');await delay(650);
      await act('call');await delay(1450);
      assert.equal(game.hand.actor,2);
      await act('call');
      assert.deepEqual(game.hand.events.filter(e=>e.kind==='return').map(e=>e.amount),[500]);
      assert.equal(game.hand.pot,4503);
      await p.waitForSelector('.split-awards',{timeout:18000});
      await delay(450);
      assert.deepEqual(await p.evaluate(()=>window.paidPots),['0','1','2']);
      assert.deepEqual(await p.locator('.pot-tray .pot-share').evaluateAll(list=>list.map(x=>+x.dataset.gross)),[2003,1500,1000]);
      assert.equal(game.hand.payouts.reduce((a,b)=>a+b),4493);
      await delay(550);
      assert.deepEqual(errors,[]);
    }finally{running=false;await capture;}
  }finally{await browser?.close();server.kill();}
  assert.ok(frames.length>60,'Too few captured frames');
  const output=Buffer.alloc(w*h*3*frames.length);
  const delays=[];
  for(const [i,f] of frames.entries()){
    const rgb=await sharp(f.bytes).removeAlpha().raw().toBuffer();
    assert.equal(rgb.length,w*h*3);
    rgb.copy(output,w*h*3*i);
    delays.push(i+1<frames.length?Math.round((frames[i+1].time-f.time)/10)*10:2200);
  }
  const bytes=await sharp(output,{raw:{width:w,height:h*frames.length,pageHeight:h,channels:3}})
    .gif({loop:0,delay:delays,dither:0,effort:3,interFrameMaxError:8}).toBuffer();
  const meta=await sharp(bytes,{animated:true}).metadata();
  assert.equal(meta.pageHeight,h);
  assert.ok(meta.pages>50);
  fs.writeFileSync(file,bytes,{flag:'wx'});
  console.log({frames:frames.length,pages:meta.pages,bytes:bytes.length,ms:meta.delay.reduce((a,b)=>a+b,0)});
})().catch(e=>{console.error(e);process.exitCode=1;});
