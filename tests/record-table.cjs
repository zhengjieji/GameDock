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
const width=1200,height=880,scale=.8;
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
    await p.goto(url);
    await p.click('[data-mode=host]');
    await p.selectOption('#capacity','3');
    await p.fill('#nickname','Alex');
    await p.click('#enter');
    const room=(await p.locator('.copy-button').innerText()).trim();
    const sam=await api('join',{room,name:'Sam',buy_in:1500});
    const lee=await api('join',{room,name:'Lee',buy_in:1000});
    await p.waitForSelector('.roster-item:nth-child(3)');
    async function other(who,action,to){
      const {seq}=await api('state',null,who);
      const next=await api('command',{seq,action,to},who);
      await p.waitForFunction(n=>state.seq===n,next.seq);
    }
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
      await delay(500);
      await p.click('[data-cmd=start]');
      await p.waitForSelector('[data-cmd=raise_to]');
      await delay(750);
      await p.fill('#raise','60');
      await delay(520);
      await p.click('[data-cmd=raise_to]');
      await delay(480);
      await other(sam,'call');
      await delay(480);
      await other(lee,'call');
      await delay(1200);
      await other(sam,'raise_to',120);
      await delay(600);
      await other(lee,'call');
      await delay(840);
      await p.click('[data-cmd=all_in]');
      await delay(600);
      await p.click('#confirm-all-in');
      await delay(650);
      await other(sam,'all_in');
      await delay(600);
      await other(lee,'call');
      await p.waitForSelector('.split-awards');
      await delay(2200);
      await p.click('.split-awards summary');
      await delay(350);
      const results=await p.innerText('.split-awards');
      assert.ok(results.includes('主池') && results.includes('边池 1'));
      const events=(await api('state',null,sam)).hand.events;
      const payouts=events.filter(e=>e.kind==='payout');
      assert.equal(events.find(e=>e.kind==='return').amount,500);
      assert.equal(payouts.filter(e=>e.pot_index===0).reduce((n,e)=>n+e.amount,0),3000);
      assert.equal(payouts.filter(e=>e.pot_index===1).reduce((n,e)=>n+e.amount,0),1000);
      assert.deepEqual(errors,[]);
      console.log(results);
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
