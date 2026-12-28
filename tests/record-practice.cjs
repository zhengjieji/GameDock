'use strict';
// Run with the shipping binary, a fresh local Chromium profile and a new .gif
// path. Capture the actual page at wall-clock speed, including its chip flights.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const {chromium}=require('playwright');
const sharp=require('sharp');
const file=process.argv[2];
assert.ok(file&&file.endsWith('.gif')&&!fs.existsSync(file),'Choose a new .gif path');
// Frame the decision panel without re-centering when a four-action prompt
// becomes a shorter, two-action response.
const width=1180,height=700;
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');

// Choose a reproducible, nonzero interval in a real probability distribution.
function ticket(weights,i){
  assert.ok(weights[i]>0);
  const sum=(x,y)=>x+y;
  return (weights.slice(0,i).reduce(sum,0)+weights[i]/2)/weights.reduce(sum,0);
}

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  const frames=[],errors=[];
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    assert.equal(new URL(url).hostname,'127.0.0.1');
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width,height},reducedMotion:'no-preference'});
    p.setDefaultTimeout(10000);
    p.on('pageerror',e=>errors.push(e.message));
    const requests=[],reports=[];
    p.on('request',r=>{
      if(r.method()==='POST'&&r.url()===url+'/api/jobs')requests.push(r.postDataJSON());
    });
    p.on('response',r=>{
      if(r.url().startsWith(url+'/api/jobs/')&&r.request().method()==='GET')reports.push(r.json());
    });
    await p.addInitScript(()=>{Math.random=()=>0;});
    await p.goto(url+'/practice');
    await p.waitForSelector('[data-answer]');
    await p.click('#practice-settings');
    await p.selectOption('#difficulty','advanced');
    await p.waitForSelector('[data-answer="3"]');
    assert.ok(requests.length&&requests.every(q=>q.backend==='cpu'&&q.board.length===5));
    const request=requests.at(-1);
    const {nodes}=(await Promise.all(reports)).findLast(r=>r.status==='done').result;
    const root=nodes[0];
    const hero=await p.getAttribute('.pr-table','data-hand');
    assert.equal(hero,'AsKh');
    const bet=root.actions.findIndex(a=>a.to===125);
    assert.ok(root.combos.find(c=>c.combo===hero).strategy[bet]>.01);
    const facing=nodes[root.actions[bet].child];
    const raise=facing.actions.findIndex(a=>a.label==='All-in 180');
    const next=nodes[facing.actions[raise].child];
    const row=next.combos.find(c=>c.combo===hero);
    assert.ok(row.reach>0&&row.action_ev[0]>row.action_ev[1]);
    const hands=request.ip.filter(h=>!h.match(/../g).some(c=>hero.includes(c)));
    const villain=hands.indexOf('TsTh');
    const strategies=hands.map(h=>facing.combos.find(c=>c.combo===h).strategy);
    // The retry starts at the facing-a-raise decision, so its hidden hand
    // comes from a posterior weighted by the opponent's earlier raise.
    const draws=[ticket(hands.map(()=>1),villain),ticket(strategies[villain],raise),
      ticket(strategies.map(strategy=>strategy[raise]),villain)];
    await p.evaluate(seq=>{Math.random=()=>seq.shift()??0;},draws);
    await p.locator('#session-board').evaluate(e=>window.scrollBy(0,e.getBoundingClientRect().top-15));
    const delay=ms=>p.waitForTimeout(ms);
    const click=async selector=>{
      const item=p.locator(selector);
      await item.hover();
      await delay(175);
      await item.click();
    };
    async function balance(hero,opponent,pot){
      assert.equal(+await p.innerText('.pr-hero .pr-player>div:last-of-type>b'),hero);
      assert.equal(+await p.innerText('.pr-opponent .pr-player>div:last-of-type>b'),opponent);
      assert.equal(+await p.innerText('.pr-pot b'),pot);
      assert.ok(await p.evaluate(()=>{
        const rect=document.getElementById('question').getBoundingClientRect();
        const actions=document.querySelector('.pr-controls,.pr-options').getBoundingClientRect();
        return rect.top>=0&&rect.bottom<=innerHeight&&actions.bottom<=innerHeight;
      }),'The table and actions should both be visible');
    }
    await balance(180,180,100);
    let running=true;
    const capture=(async()=>{
      while(running){
        const started=performance.now();
        const bytes=await p.screenshot({type:'jpeg',quality:95});
        frames.push({bytes,time:performance.now()});
        if(frames.length>=260)throw Error('Recording exceeded frame budget');
        const remaining=50-(performance.now()-started);
        if(remaining>0)await delay(remaining);
      }
    })();
    try{
      await delay(735);
      await click('[data-answer="'+bet+'"]');
      await balance(55,180,225);
      await delay(1150);
      await click('#advance');
      await p.waitForSelector('.pr-table[data-node="'+next.id+'"] [data-seat="oop"]');
      await balance(55,0,405);
      await delay(780);
      await click('[data-answer="0"]');
      await balance(55,405,350);
      assert.match(await p.innerText('#pr-finish'),/55 已退回/);
      assert.equal(await p.innerText('[data-result="0"] b'),'0');
      await delay(1270);
      await click('#pr-ev-origin');
      assert.equal(+await p.innerText('[data-result="0"] b'),-root.actions[bet].to);
      await delay(1030);
      await click('#retry');
      await balance(55,0,405);
      await delay(680);
      await click('[data-answer="1"]');
      await balance(0,0,460);
      await delay(780);
      await click('#advance');
      await p.waitForSelector('#pr-finish:not(:empty)');
      await balance(0,460,460);
      assert.match(await p.innerText('#pr-finish'),/摊牌/);
      assert.equal((await p.innerText('.pr-opponent .pr-pocket')).replace(/\s/g,''),'10♠10♥');
      await delay(180);
      assert.deepEqual(errors,[]);
    }finally{
      running=false;
      await capture;
    }
  }finally{
    await browser?.close();
    server.kill();
  }
  assert.ok(frames.length>=60,'Too few captured frames');
  const size=width*height*3,raw=Buffer.alloc(size*frames.length),delays=[];
  for(const [i,f] of frames.entries()){
    const rgb=await sharp(f.bytes).removeAlpha().raw().toBuffer();
    assert.equal(rgb.length,size);
    rgb.copy(raw,i*size);
    const tick=t=>Math.round((t-frames[0].time)/10);
    delays.push(i+1<frames.length?10*(tick(frames[i+1].time)-tick(f.time)):950);
  }
  const bytes=await sharp(raw,{raw:{width,height:height*frames.length,pageHeight:height,channels:3}})
    .gif({loop:0,delay:delays,dither:0,effort:3,interFrameMaxError:8}).toBuffer();
  const meta=await sharp(bytes,{animated:true}).metadata();
  assert.equal(meta.pageHeight,height);
  assert.ok(meta.pages>35,'Missing action frames');
  fs.writeFileSync(file,bytes,{flag:'wx'});
  console.log({captured:frames.length,pages:meta.pages,bytes:bytes.length,ms:meta.delay.reduce((a,b)=>a+b,0)});
})().catch(e=>{console.error(e);process.exitCode=1;});
