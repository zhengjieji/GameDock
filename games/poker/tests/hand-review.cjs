'use strict';
// Full-hand report, replay and blind retries, using completed local example hands.
// The cancellation case delays delivery of a real response without changing it.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,readFile}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

const pathFor=name=>path.join('docs','examples',name+'.json');
const face=c=>c[0].replace('T','10')+({c:'♣',d:'♦',h:'♥',s:'♠'})[c[1]];
const key=a=>a.action+'/'+a.to;
const frame=i=>'#hand-report [data-frame="'+i+'"]';
const sizes=[[320,720],[390,844],[570,840],[740,820],[768,900],[844,390],[1366,900]];
const widths=sizes.map(([width])=>width);
const fmt=v=>String(v).replaceAll(',','').replace('−','-').trim();

// Read the public event deltas independently of the web replay reader. The
// event after a frame gives the answer. It must never enter that frame's history.
async function example(name,indices){
  const {me,replay}=JSON.parse(await readFile(pathFor(name),'utf8'));
  const start=replay[0],viewer=start.seats.findIndex(s=>s.roster_index===me);
  const {button,sb,bb,ante,rake_bps=0,rake_cap=0}=start;
  const stacks=start.seats.map(s=>s.stack+s.paid);
  const history=[],spots=[];
  for(const [i,h] of replay.entries()){
    if(h.actor===null)continue;
    const e=replay[i+1].events[0];
    assert.equal(e.seat,h.actor);
    const raise=e.kind==='bet'||e.kind==='raise';
    const action=raise?'raise_to':e.kind,to=raise?e.to:0;
    if(h.actor===viewer){
      assert.ok(h.legal);
      const query={viewer,button,sb,bb,ante,rake_bps,rake_cap,stacks,board:h.board,hole:h.seats[viewer].cards,
        history:history.slice(),include_to:raise&&!e.all_in?[to]:[]};
      const original=raise&&e.all_in?{action:'all_in',to:0}:{action,to};
      spots.push({i,h,query,original,drill:h.street!=='preflop'&&stacks.length===2});
    }
    history.push({seat:e.seat,street:e.street,action,to});
  }
  assert.deepEqual(spots.map(s=>s.i),indices);
  return {name,spots,replay,viewer};
}

function validateQuery(req,spot){
  const q=req.postDataJSON(),{query}=spot;
  const mode=query.board.length?{response_check:true}:{adaptive:true,stress:true};
  assert.deepEqual(Object.keys(q).sort(),[...Object.keys(query),...Object.keys(mode),
    'max_samples','budget_ms','seed','explain'].sort());
  assert.equal(q.explain,true);
  for(const [k,v] of Object.entries(mode))assert.equal(q[k],v);
  for(const [k,v] of Object.entries(query))assert.deepEqual(q[k],v,'frame '+spot.i+' '+k);
  assert.ok(!req.headers()['x-token']&&!req.headers()['x-room']);
  return q;
}

function chips(text,number){
  const value=fmt(text);
  if(value==='<0.01'||value==='-<0.01'){
    assert.ok(number!==0&&Math.abs(number)<.01&&(number<0)===value.startsWith('-'),value+' vs '+number);
  }else assert.ok(value&&Math.abs(Number(value)-number)<=.0051,value+' vs '+number);
}

function label(a,h){
  const s=h.seats[h.actor];
  if(a.action==='raise_to')return (h.seats.some(t=>t.bet)?'加注到':'下注')+a.to;
  return {check:'过牌',fold:'弃牌',call:'跟注'+h.legal.call_add,all_in:'全压至'+(s.bet+s.stack)}[a.action];
}

(async()=>{
  const heads=await example('BB-replay',[1,3,5,7,9,11]);
  const multi=await example('multiway',[0,7,12,16]);
  const extra=await example('river-response',[0,4,7,10]);
  const shots=process.env.SHOTS;
  if(shots)await mkdir(shots,{recursive:true});
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const env={...process.env};
  for(const k of Object.keys(env))if(k.toUpperCase().startsWith('POKERLAB_'))delete env[k];
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true,env,stdio:['ignore','pipe','inherit']});
  let browser;
  try{
    await once(server,'spawn');
    const [banner]=await once(server.stdout,'data',{signal:AbortSignal.timeout(10000)});
    const base=String(banner).trim().split(/\s+/)[1],url=base+'/api/study/review';
    assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const context=await browser.newContext({viewport:{width:1366,height:900},reducedMotion:'reduce'});
    context.setDefaultTimeout(15000);
    if(process.env.POKERLAB_WEB_OVERLAY==='1'){
      await context.route(u=>u.origin===base&&/^\/(?:[\w-]+\.(?:js|css)|index\.html)?$/.test(u.pathname),
        route=>route.fulfill({path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1)||'index.html')}));
    }
    const p=await context.newPage(),errors=[],posts=[],responses=[],evidence=[];
    context.on('page',page=>page.on('pageerror',e=>errors.push(e.message)));
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(r.method()==='POST')posts.push(r)});
    p.on('response',r=>{if(r.url()===url)responses.push(r)});
    const shot=async name=>{
      if(shots)await p.screenshot({path:path.join(shots,'hand-review-'+name+'.png'),animations:'disabled'});
    };
    async function load(doc){
      const sent=posts.length;
      await p.setInputFiles('#history-file',pathFor(doc.name));
      await p.waitForFunction(n=>document.querySelector('#seek')?.max===String(n)&&document.querySelector('#seek').value==='0',doc.replay.length-1);
      await open(doc);
      assert.equal(posts.length,sent);
    }
    async function open(doc){
      const sent=posts.length;
      await p.click('#hand-report-open');
      await p.waitForSelector('#hand-report [data-frame]');
      const ids=await p.locator('#hand-report [data-frame]').evaluateAll(rows=>rows.map(r=>Number(r.dataset.frame)));
      assert.deepEqual(ids,doc.spots.map(s=>s.i));
      for(const spot of doc.spots){
        const item=p.locator(frame(spot.i));
        assert.ok(await item.locator('[data-hand-jump]').isVisible());
        assert.ok(await item.locator('[data-hand-retry]').isVisible());
        assert.equal(await item.locator('[data-hand-drill]').isVisible(),spot.drill);
      }
      assert.equal(posts.length,sent);
    }
    async function blind(doc){
      const panel=p.locator('#hand-report');
      assert.equal(await panel.locator('[data-hand-more],[data-hand-row],[data-original],[data-ev]').count(),0);
      const text=(await panel.innerText()).replace(/\s/g,'');
      const end=doc.replay.at(-1);
      for(const card of [...end.board,...end.seats.filter((_,i)=>i!==doc.viewer).flatMap(s=>s.cards)]){
        assert.ok(!text.includes(face(card))&&!text.includes(card),'revealed '+card);
      }
      for(const {i,original,h} of doc.spots){
        const line=(await p.innerText(frame(i))).replace(/\s/g,'').replace('可过牌','');
        assert.ok(!line.includes(label(original,h)),'original action visible at '+i+' '+line);
      }
      assert.ok(await p.isVisible('#hand-report-run:enabled'));
    }
    async function fit(){
      const result=await p.locator('#hand-report').evaluate(panel=>{
        const rect=panel.getBoundingClientRect();
        return [rect.left,rect.right,innerWidth,panel.scrollWidth,panel.clientWidth,
          ...[...panel.querySelectorAll('[data-frame], table, button, summary')].filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+1).map(el=>el.className||el.tagName)];
      });
      const [left,right,width,scroll,client,...over]=result;
      assert.ok(left>=-1&&right<=width+1&&scroll<=client+1&&!over.length,'report width '+JSON.stringify(result));
    }
    async function verifyRows(spot,response){
      const query=validateQuery(response.request(),spot);
      assert.equal(response.status(),200);
      const result=await response.json();
      assert.equal(result.review_ready,true);
      assert.equal(result.position.pot,spot.h.pot);
      assert.equal(result.position.actor,spot.h.actor);
      assert.equal(result.position.street,spot.h.street);
      const model=result.adaptive??result;
      if(result.adaptive)assert.equal(result.adaptive.method,'preflop_mccfr');
      const {actions}=model;
      const original=actions.find(a=>key(a)===key(spot.original));
      assert.ok(original,'missing original '+key(spot.original));
      const best=actions.reduce((a,b)=>b.ev>a.ev?b:a,original);
      const spotPanel=p.locator(frame(spot.i));
      assert.deepEqual(await spotPanel.locator('.hr-board .face').allTextContents(),query.board.map(face));
      const detail=p.locator(frame(spot.i)+' details[data-hand-more]');
      assert.ok(await detail.evaluate(e=>e.open));
      const expectation=detail.locator('[data-hand-expectation]');
      if(result.adaptive)chips(await expectation.locator('b').innerText(),actions.reduce((sum,a)=>sum+a.frequency*a.ev,0));
      else assert.equal(await expectation.count(),0);
      const left=spot.h.seats.filter(s=>s.state!=='folded').length;
      if(left>2)assert.match(await detail.locator('.hr-model').innerText(),new RegExp(left+' 人在池'));
      if(!result.adaptive&&spot.h.seats.filter(s=>s.state==='active').length>=3&&
        [original,best].some(a=>a.action!=='fold')){
        const multi=await detail.locator('.hr-multi').innerText();
        assert.match(multi,/至少两家/);
        const pct=a=>result.explanation.responses[actions.indexOf(a)].responder_counts.slice(2)
          .reduce((total,g)=>total+g.count,0)/result.samples*100;
        const expected=[...new Set([original,best])].filter(a=>a.action!=='fold').map(pct);
        const rates=[...multi.matchAll(/([\d.]+)%/g)].map(m=>+m[1]);
        assert.equal(rates.length,expected.length);
        rates.forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<=.011));
      }
      assert.ok(await detail.locator('[data-original=true]').isVisible());
      assert.ok(await detail.locator('[data-best=true]').isVisible());
      const gap=best.ev-original.ev,flag=await spotPanel.locator('.hr-flag b').innerText();
      const confirmed=await detail.evaluate(el=>!el.classList.contains('uncertain'));
      if(!Object.hasOwn(spot.h,'rake_bps')||result.samples<query.max_samples)assert.ok(!confirmed);
      if(!confirmed)assert.equal(flag,'仅供比较');
      if(confirmed){
        assert.equal(flag,gap?'建议重练':'原行动领先');
        // A confident comparison must survive the actual paired differences.
        // Check the three postflop profiles separately, with the same pair.
        const models=query.board.length?result.response_check.profiles:[model];
        const i=actions.indexOf(best);
        for(const other of models){
          const winner=other.actions[i];
          for(const [j,candidate] of other.actions.entries()){
            assert.ok(winner.ev>=candidate.ev);
            if(i===j||gap&&j!==actions.indexOf(original))continue;
            assert.ok(winner.ev-candidate.ev>3*winner.difference_se[j]);
            assert.ok(winner.difference_loo[j][0]>0);
          }
        }
      }
      if(gap){
        chips((await spotPanel.locator('.hr-flag').innerText()).split('EV 差 ').at(-1),gap);
        const note=await detail.locator('p').innerText();
        chips(note.match(/配对标准误 ([^。]+)/)?.[1],best.difference_se[actions.indexOf(original)]);
      }
      const rows=await detail.locator('[data-hand-row]').evaluateAll(rows=>rows.map(row=>({
        ...row.dataset,cells:[...row.children].map(c=>c.innerText)
      })));
      assert.equal(rows.length,actions.length);
      for(const a of actions){
        const row=rows.find(r=>r.action===a.action&&r.to===String(a.to));
        assert.ok(row,key(a));
        assert.equal(row.original,String(a===original));
        assert.equal(row.best,String(a===best));
        assert.ok(row.ev?.trim());
        assert.equal(Number(row.ev),a.ev);
        const [name,stat,value,loss]=row.cells.map(fmt);
        assert.equal(name.includes('原行动'),a===original);
        assert.ok(name.replace(/\s/g,'').includes(label(a,spot.h)),JSON.stringify(row));
        assert.equal(name.includes('最高'),a.ev===best.ev);
        chips(value,a.ev);
        chips(loss,best.ev-a.ev);
        assert.equal(Number(row.loss),best.ev-a.ev);
        if(result.adaptive){
          const i=actions.indexOf(a),rep=model.representative_indices?.[i]??i;
          if(i!==rep){
            assert.equal(row.frequency,undefined);
            assert.ok(stat.replace(/\s/g,'').includes(label(actions[rep],spot.h)));
          }else{
            assert.equal(Number(row.frequency),a.frequency);
            assert.ok(stat.endsWith('%'));
            if(stat.startsWith('>'))assert.ok(a.frequency>.99995);
            else chips(stat.slice(0,-1),a.frequency*100);
          }
        }else{
          assert.equal(row.frequency,undefined);
          chips(stat,a.se);
        }
      }
      await fit();
      await detail.locator('summary').click();
      const compared=spotPanel.locator('.hr-comparison>span');
      const summary=async (line,action)=>{
        assert.ok(await line.isVisible());
        assert.ok((await line.innerText()).replace(/\s/g,'').includes(label(action,spot.h)));
        chips((await line.locator('b').innerText()).replace('EV ',''),action.ev);
      };
      await summary(compared.first(),original);
      if(gap)await summary(compared.nth(1),best);
      await detail.locator('summary').click();
      return {frame:spot.i,street:spot.h.street,actions:rows.length,original:key(original),ev:original.ev,
        highest:key(best),gap,confirmed,samples:model.samples,adaptive:!!result.adaptive,seed:query.seed};
    }
    async function run(doc,pause=false){
      const sent=posts.length,received=responses.length;
      let interrupted;
      if(pause){
        // Pause while the second request is still in the browser. The first
        // result must stay put, with no duplicate request when we resume.
        let release;
        const gate=new Promise(resolve=>{release=resolve});
        await p.route(url,async r=>{
          if(!r.request().postDataJSON().history.length)return r.continue();
          interrupted=r.request();
          await gate;
          await r.abort('aborted');
        },{times:2});
        try{
          await Promise.all([p.waitForRequest(r=>r.url()===url&&r.postDataJSON().history.length>0),
            p.click('#hand-report-run')]);
          await p.click('#hand-report-stop');
          await p.waitForSelector('#hand-report-run:enabled');
          assert.equal(posts.length,sent+2);
          assert.equal(interrupted,posts[sent+1]);
          validateQuery(interrupted,doc.spots[1]);
          assert.equal(await p.locator('#hand-report [data-hand-more]').count(),1);
          assert.ok(await p.isVisible(frame(doc.spots[0].i)+' [data-hand-more]'));
        }finally{release()}
        await p.unrouteAll({behavior:'wait'});
      }
      await p.click('#hand-report-run');
      await p.waitForFunction(()=>document.querySelector('#hand-report-stop')?.hidden&&
        document.querySelector('#hand-report-status')?.textContent.includes('已分析'),undefined,{timeout:60000});
      const status=await p.innerText('#hand-report-status');
      assert.ok(status.includes(doc.spots.length+' / '+doc.spots.length),status);
      assert.equal(await p.isVisible('#hand-report .hr-assumption'),!Object.hasOwn(doc.replay[0],'rake_bps'));
      const replies=responses.slice(received);
      assert.equal(replies.length,doc.spots.length);
      const checked=[];
      for(const spot of doc.spots){
        const matching=replies.filter(r=>r.request().postDataJSON().history.length===spot.query.history.length);
        assert.equal(matching.length,1,'response count at frame '+spot.i);
        checked.push(await verifyRows(spot,matching[0]));
      }
      assert.deepEqual(posts.slice(sent).filter(r=>r!==interrupted).map(r=>r.url()),doc.spots.map(()=>url));
      const lead=checked.filter(r=>r.confirmed&&r.gap>0).sort((a,b)=>b.gap-a.gap)[0];
      assert.equal(await p.isVisible('#hr-focus'),!!lead);
      assert.equal(await p.isVisible('#hr-view'),!!lead);
      if(lead){
        assert.equal(await p.getAttribute('#hr-focus','data-pick'),String(lead.frame));
        const focus=checked.filter(r=>r.confirmed&&r.gap>0);
        if(focus.length<checked.length){
          await p.click('#hr-filter');
          const visible=await p.locator('#hand-report [data-frame]:visible').evaluateAll(rows=>rows.map(r=>Number(r.dataset.frame)));
          assert.deepEqual(visible,focus.map(r=>r.frame));
          await p.click('#hr-filter');
        }
        await p.click('#hr-expand');
        assert.equal(await p.locator('#hand-report table:visible').count(),0);
        await p.click('#hr-view');
        assert.ok(await p.locator(frame(lead.frame)+' [data-primary] summary').evaluate(s=>s===document.activeElement));
        assert.equal(await p.locator('#hand-report table:visible').count(),1);
        await p.click('#hr-expand');
      }
      assert.equal(await p.locator('#hand-report table:visible').count(),doc.spots.length);
      evidence.push({hand:doc.name,decisions:checked});
      for(const [width,height] of sizes){
        await p.setViewportSize({width,height});
        const panel=p.locator('#history');
        await panel.evaluate(el=>{el.scrollTop=0});
        await fit();
        await shot(doc.name+'-'+width);
        const mid=doc.spots.at(1);
        await p.selectOption('#hr-jump',String(mid.i));
        await p.waitForFunction(selector=>{
          const target=document.querySelector(selector);
          const header=document.querySelector('#hand-report .hr-controls');
          return target.contains(document.activeElement)&&
            target.getBoundingClientRect().top>=header.getBoundingClientRect().bottom-1&&
            target.getBoundingClientRect().top<innerHeight/2;
        },frame(mid.i));
        assert.equal(await p.inputValue('#hr-jump'),'');
        if(width===390)await shot(doc.name+'-jump-'+width);
        const detail=p.locator(frame(doc.spots.at(-1).i)+' details[data-hand-more]');
        if(width===390){
          await detail.evaluate(d=>d.scrollIntoView({block:'center'}));
          await shot(doc.name+'-actions-'+width);
        }
        await detail.locator('summary').click();
        await fit();
        await detail.locator('summary').click();
      }
      assert.equal(posts.length,sent+doc.spots.length+Number(pause));
    }
    async function position(spot){
      await p.waitForSelector('#hand-report',{state:'hidden'});
      assert.equal(await p.inputValue('#seek'),String(spot.i));
      const visible=await p.locator('#history .stage .card.face').allTextContents();
      assert.deepEqual(visible.sort(),[...spot.query.board,...spot.query.hole].map(face).sort());
      assert.equal(await p.locator('#review [data-eval],#review .rr-answer').count(),0);
    }
    async function navigate(doc){
      const sent=posts.length;
      for(const spot of doc.spots){
        await p.click(frame(spot.i)+' [data-hand-jump]');
        await position(spot);
        await open(doc);
        assert.equal(await p.locator('#hand-report [data-hand-more]').count(),doc.spots.length);
        await p.click(frame(spot.i)+' [data-hand-retry]');
        await position(spot);
        await p.waitForSelector('#review .rr-question');
        assert.ok(await p.isVisible('#review [data-move="'+spot.original.action+'"]'));
        assert.doesNotMatch(await p.innerText('#review'),/原行动|你选了|EV 低/);
        await open(doc);
      }
      assert.equal(posts.length,sent);
    }
    async function tryDifferentMove(){
      // At the BB's last decision the recorded bet is 20. Actually choose
      // check, so the retry must show two different labels and quote both EVs.
      const spot=heads.spots.at(-1),sent=posts.length;
      const prior=evidence.find(d=>d.hand===heads.name).decisions.at(-1);
      await p.click(frame(spot.i)+' [data-hand-retry]');
      await position(spot);
      const [response]=await Promise.all([p.waitForResponse(url),p.click('#review [data-move=check]')]);
      const query=validateQuery(response.request(),spot);
      assert.equal(query.seed,prior.seed);
      assert.equal(response.status(),200);
      const result=await response.json();
      assert.ok(result.review_ready);
      await p.waitForSelector('#review .rr-answer');
      const old=p.locator('#review [data-eval=raise_to][data-total="20"]');
      const chosen=p.locator('#review .selected[data-eval=check]');
      assert.match(await old.innerText(),/原行动/);
      assert.match(await chosen.innerText(),/你选的/);
      chips(await old.locator('strong').innerText(),result.actions.find(a=>key(a)===prior.original).ev);
      chips(await chosen.locator('strong').innerText(),result.actions.find(a=>a.action==='check').ev);
      await open(heads);
      const previous=p.locator(frame(spot.i)+' [data-original=true]');
      assert.equal(await previous.getAttribute('data-to'),'20');
      assert.equal(Number(await previous.getAttribute('data-ev')),prior.ev);
      assert.equal(posts.length,sent+1);
    }
    // Exercise the real study-page sender on a small tree as well as
    // the replay receiver's independent ordering tests in report-edge.
    async function verifyReturn(lab){
      const weighted=hands=>hands.map(combo=>({combo,weight:1}));
      const request={board:['As','Kd','2h','7s','9d'],pot:100,stack:155,
        oop:weighted(['AhAc','3c4c','8c8d']),ip:weighted(['KsKh','QdQh','Th4h']),
        bets:[50],raises:[],max_raises:0,min_bet:1,allow_all_in:false,threads:2,
        algorithm:'dcfr',locks:[],collect_curve:true,iterations:1200};
      const api=base+'/api/jobs';
      const post=await context.request.post(api,{data:request});
      assert.equal(post.status(),202);
      const {id}=await post.json();
      let result;
      for(let attempt=0;attempt<120;attempt++){
        const state=await (await context.request.get(api+'/'+id)).json();
        assert.notEqual(state.status,'error',state.error);
        if(state.status==='done'){result=state.result;break;}
        await new Promise(r=>setTimeout(r,100));
      }
      assert.ok(result,'river solve timed out');
      const counts=await lab.evaluate(async doc=>{
        const {links}=validateResult(doc),key=crypto.randomUUID();
        const channel=new BroadcastChannel('pokerlab-solved-'+key);
        let checked=0,missed=0;
        try{
          for(const n of doc.result.nodes)for(const c of n.combos.filter(canTest)){
            for(const index of n.actions.keys()){
              const answer=new Promise((resolve,reject)=>{
                const timer=setTimeout(()=>reject(Error('missing solver reply')),3000);
                channel.onmessage=({data})=>{clearTimeout(timer);resolve(data.spots.at(-1));};
              });
              returnReplay(key,doc,links,n,c.combo,index);
              const spot=await answer;
              const loss=Math.max(...c.action_ev)-c.action_ev[index];
              if(!spot||spot.index!==index||spot.missed!==(!spot.uncertain&&loss/n.pot>.005+1e-12)||
                spot.actions.length!==n.actions.length||spot.actions.some((a,i)=>a.ev!==c.action_ev[i]||a.frequency!==c.strategy[i]))
                throw Error('solver policy, EV or grade changed in transit');
              checked++;
              if(spot.missed)missed++;
            }
          }
        }finally{channel.close();}
        return {checked,missed};
      },{request,result});
      assert.ok(counts.checked>counts.missed&&counts.missed>0);
      console.log('Solved river actions',counts);
    }
    async function drill(spot){
      const jobs=[];
      context.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/api/jobs')jobs.push(r)});
      const [lab]=await Promise.all([context.waitForEvent('page'),p.click(frame(spot.i)+' [data-hand-drill]')]);
      try{
        await lab.waitForSelector('#quick-edit:enabled,#problem:visible');
        assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
        assert.equal(lab.url(),base+'/lab');
        assert.equal(await lab.innerText('#quick-title'),'重练河牌决策');
        assert.deepEqual(await lab.locator('#quick-board .face').allTextContents(),spot.query.board.map(face));
        assert.deepEqual((await lab.locator('#quick-hand .face').allTextContents()).sort(),spot.query.hole.map(face).sort());
        assert.ok((await lab.innerText('#quick-pot')).includes('底池 '+spot.h.pot));
        assert.ok(await lab.isHidden('#review-answer'));
        assert.equal(jobs.length,0);
        await verifyReturn(lab);
      }finally{await lab.close()}
    }

    async function cancelAndSwap(){
      await load(extra);
      await blind(extra);
      assert.equal(posts.length,0);
      // Hold the actual server reply until after closing, loading a different
      // hand and opening its report. The old request must not repaint either.
      let release,ready;
      const gate=new Promise(resolve=>{release=resolve});
      const held=new Promise(resolve=>{ready=resolve});
      await p.route(url,async route=>{
        const response=await route.fetch();
        ready(response);
        await gate;
        await route.fulfill({response});
      },{times:1});
      try{
        await Promise.all([p.waitForRequest(url),p.click('#hand-report-run')]);
        const response=await held;
        assert.equal(response.status(),200);
        assert.equal((await response.json()).review_ready,true);
        assert.equal(posts.length,1);
        validateQuery(posts[0],extra.spots[0]);
        await p.click('#hand-report-stop');
        await p.waitForSelector('#hand-report-run:enabled');
        await p.click('#hand-report-close');
        await position(extra.spots[0]);
        await load(multi);
      }finally{release()}
      await p.unrouteAll({behavior:'wait'});
      await blind(multi);
      assert.equal(posts.length,1);
    }
    await p.goto(base+'/#replay');
    await cancelAndSwap();
    await run(multi,true);
    await navigate(multi);
    await p.click('#hand-report-close');
    await load(heads);
    await blind(heads);
    await shot('ready');
    await run(heads);
    await navigate(heads);
    await tryDifferentMove();
    await drill(heads.spots.at(-1));
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({widths,cancelledAndSwapped:1,pausedAndResumed:1,riverRetry:'check',verified:evidence}));
  }finally{
    if(server.pid&&server.kill())await once(server,'exit');
    await browser?.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
