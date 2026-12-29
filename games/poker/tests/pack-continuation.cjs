'use strict';
// Read-only handoff from the built-in flop pack to the matching indexed
// archive. Allowlist HTTP operations, including those made by analysis tabs.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
const {spawn}=require('node:child_process');
const {once}=require('node:events');

const base='http://127.0.0.1:'+Number(process.env.LIVEPORT||8787);
const full='/api/study/practice-library',pack='/api/study/practice-pack';
const overlay=process.env.POKERLAB_WEB_OVERLAY==='1';
const shots=process.env.SHOTS;
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<.000051,actual+' vs '+expected);
const source=n=>n.source_id??n.id;
const sameBoard=(a,b)=>a.join('')===b.join('');
const cards=board=>board.map(c=>(c[0]==='T'?'10':c[0])+({c:'♣',h:'♥',d:'♦',s:'♠'})[c[1]]).join('');

(async()=>{
  let browser,aux;
  try{
    let embedded=base;
    if(overlay){
      // A development server supplies ONLY the two pack endpoints when
      // the read-only workstation still runs an earlier version.
      const env={...process.env};
      for(const key of ['POKERLAB_ACCOUNTS','POKERLAB_CACHE','POKERLAB_STATE','POKERLAB_STATE_KEY_FILE'])delete env[key];
      const binary=process.env.POKERLAB_PACK_BIN||process.env.POKERLAB_BIN||
        'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
      aux=spawn(binary,['--bind','127.0.0.1:0'],{env,windowsHide:true});
      embedded=String((await once(aux.stdout,'data',{signal:AbortSignal.timeout(10000)}))[0]).trim().split(/\s+/)[1];
    }
    const get=async url=>{
      const r=await fetch(url);assert.ok(r.ok,url+' '+r.status);return r.json();
    };
    const health=await get(base+'/api/health');
    assert.ok(health.workstation,'Use a loopback workstation with the indexed practice library');
    const catalog=await get(base+full),lessons=await get(embedded+pack);
    assert.ok(catalog.enabled&&lessons.enabled);
    assert.equal(lessons.entries.length,120);
    assert.equal(new Set(lessons.entries.map(r=>r.entry)).size,120);
    // Facing the c-bet as BB, a call closes the flop. On the turn BB
    // always acts first. Every live 98s combination has a real call branch.
    const row=lessons.entries.find(r=>r.oop===1148&&r.ip===1176&&sameBoard(r.board,['2c','5d','8s']));
    assert.ok(row&&row.source==='pack');
    const archive=catalog.entries.find(r=>r.entry===row.entry&&r.line===row.line);
    assert.ok(archive,'Install the original full-range archive with matching entry and line');
    assert.ok(archive.bytes>row.bytes);
    const reference={entry:row.entry,line:row.line};
    if(shots)await mkdir(shots,{recursive:true});
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    for(const variant of ['original','foreign-entry','foreign-line']){
      const matched=variant==='original';
      const ctx=await browser.newContext({viewport:{width:matched?1360:390,height:matched?980:850},reducedMotion:'reduce'});
      ctx.setDefaultTimeout(20000);
      const errors=[],views=[],flops=[];
      let catalogs=0;
      ctx.on('weberror',e=>errors.push(e.error().message));
      if(overlay){
        await ctx.route(u=>/^\/(?:practice|lab|range-view|range-equity|flop-(?:origins|trainer|report))(?:\.css|\.js)?$/.test(u.pathname),route=>{
          const name=new URL(route.request().url()).pathname.slice(1);
          return route.fulfill({path:path.resolve(__dirname,'../apps/web',name.includes('.')?name:name+'.html')});
        });
      }
      await ctx.route('**/api/**',async route=>{
        const req=route.request(),url=new URL(req.url()),endpoint=url.pathname;
        const read=req.method()==='GET',post=req.method()==='POST';
        const reject=()=>{errors.push('Unexpected request '+req.method()+' '+endpoint);return route.abort();};
        if(url.origin!==base)return reject();
        if(read&&['/api/auth/session','/api/health'].includes(endpoint))return route.continue();
        if(read&&endpoint===full){
          catalogs++;
          if(matched)return route.continue();
          // Fault-inject only the directory as seen by this browser context,
          // never an EV, a solver response, or an on-disk record.
          const response=await route.fetch(),list=await response.json();
          const target=list.entries.find(v=>v.entry===row.entry&&v.line===row.line);
          assert.ok(target);
          if(variant==='foreign-entry'){
            const absent='0'.repeat(32);
            assert.ok(!list.entries.some(v=>v.entry===absent));
            target.entry=absent;
          }else target.line=target.line.replace('rrbook-1-','rrbook-2-');
          assert.ok(!list.entries.some(v=>v.entry===row.entry&&v.line===row.line));
          return route.fulfill({response,json:list});
        }
        if(post&&endpoint===full+'/view'){
          if(!matched)return reject();
          const body=req.postDataJSON();
          if(body.entry!==row.entry||body.line!==row.line)return reject();
          views.push(body);
          return route.continue();
        }
        if(read&&endpoint===pack||post&&endpoint===pack+'/flop'){
          const data=post?req.postDataJSON():undefined;
          if(post)flops.push(data);
          if(!overlay)return route.continue();
          const response=await ctx.request.fetch(embedded+endpoint,{method:req.method(),data});
          return route.fulfill({response});
        }
        return reject();
      });
      try{
        const p=await ctx.newPage();
        const shot=async(page,name)=>{
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
          if(shots)await page.screenshot({path:path.join(shots,'pack-continuation-'+name+'.png'),animations:'disabled'});
        };
        await p.goto(base+'/practice#flops');
        await p.waitForSelector('[data-pack-single]');
        await p.click('[data-pack-scene=face]');
        await p.click('#pack-filters summary');
        await p.selectOption('#pack-players','6');
        await p.selectOption('#pack-position','BB');
        await p.selectOption('#pack-line','BTN 加到 5 → BB 跟注');
        assert.equal(await p.locator('[data-pack-single]').count(),1);
        await p.selectOption('#pack-hand','exact');
        await p.selectOption('#pack-pocket','98s');
        await p.waitForSelector('[data-pack-single]');
        const waiting=p.waitForResponse(base+pack+'/flop');
        await p.click('[data-pack-single="'+row.entry+'"]');
        const packed=await (await waiting).json();
        assert.deepEqual(packed.request.board,row.board);
        assert.deepEqual(packed.result.export_runout,[]);
        assert.equal(packed.request.save_checkpoint,false);
        assert.ok(packed.result.nodes.every(n=>sameBoard(n.board,row.board)));
        assert.equal(packed.result.iterations,archive.iterations);
        await p.waitForSelector('[data-answer]');
        assert.equal(views.length,0);
        assert.ok(catalogs>=1);
        assert.ok(flops.length&&flops.every(x=>x.entry===row.entry&&x.line===row.line&&!x.runout.length));
        const scope=await p.innerText('.pr-scope');
        assert.match(scope,matched?/含后续牌街/:/练至翻牌结束/);
        const hand=await p.getAttribute('.pr-table','data-hand');
        assert.match(hand,/^9([hcd])8\1$/);
        const root=packed.result.nodes[0],ip=packed.result.nodes[root.actions.find(a=>a.label==='Check').child];
        const flop=packed.result.nodes[ip.actions.find(a=>a.label==='Bet 6').child];
        const call=flop.actions.findIndex(a=>a.label==='Call 6');
        assert.ok(call>=0&&flop.actions[call].needs_card);
        assert.equal(flop.actor,'oop');
        assert.ok(flop.combos.find(c=>c.combo===hand).strategy[call]>0);
        const answer=async(n,index,paid)=>{
          assert.equal(await p.getAttribute('.pr-table','data-hand'),hand);
          assert.equal(+await p.getAttribute('.pr-table','data-node'),n.id);
          assert.equal((await p.innerText('.pr-board')).replaceAll(/\s/g,''),cards(n.board));
          assert.equal(await p.locator('[data-result],[data-loss]').count(),0);
          await p.click('[data-answer="'+index+'"]');
          await p.waitForSelector('[data-result]');
          const c=n.combos.find(c=>c.combo===hand);
          const values=await p.locator('[data-result] b').allInnerTexts();
          assert.equal(values.length,n.actions.length);
          values.forEach((v,i)=>near(+v,c.action_ev[i]+paid));
          near(+await p.innerText('[data-loss]'),Math.max(...c.action_ev)-c.action_ev[index]);
          assert.equal(+await p.getAttribute('#set-meter','value'),1);
        };
        const inspect=async(n,runout)=>{
          const popup=ctx.waitForEvent('page');
          await p.click('#study-spot');
          const lab=await popup;
          await lab.waitForSelector('#browser:visible,#problem:visible');
          assert.ok(await lab.isHidden('#problem'),await lab.innerText('#problem'));
          const live=await lab.evaluate(()=>{
            const n=nodes.get(route.at(-1).id);
            return {source:n.source_id??n.id,board:n.board,combo:rangeView.selection().exact,
              row:n.combos.find(c=>c.combo===rangeView.selection().exact),runout:solved.result.export_runout};
          });
          assert.deepEqual(live,{source:source(n),board:n.board,combo:hand,row:n.combos.find(c=>c.combo===hand),runout});
          const text=await lab.innerText('#result-label');
          assert.match(text,matched?/按需读取/:/内置翻牌策略.*未加载后续牌街/);
          assert.equal(await lab.isVisible('#choose-line'),matched);
          assert.equal(lab.url(),base+'/lab');
          return lab;
        };
        const verifyProjection=async(response,runout)=>{
          assert.equal(response.status(),200);
          assert.deepEqual(response.request().postDataJSON(),{...reference,runout});
          const {request,result,io}=await response.json();
          assert.deepEqual(request.export_runout,runout);
          assert.deepEqual(result.export_runout,runout);
          assert.ok(request.save_checkpoint);
          assert.equal(io.archive_bytes,archive.bytes);
          assert.ok(io.read_bytes>0&&io.read_bytes<archive.bytes/10);
          for(const field of ['node_count','iterations','oop_ev','ip_ev','gap'])
            assert.equal(result[field],packed.result[field],field);
          const path=packed.result.nodes.map(n=>result.nodes.find(r=>source(r)===source(n)));
          for(const [i,n] of path.entries()){
            const a=packed.result.nodes[i];
            assert.deepEqual(n.board,a.board);
            assert.deepEqual(n.combos,a.combos);
            assert.equal(n.pot,a.pot);
            assert.equal(n.actor,a.actor);
            assert.deepEqual(n.actions.map(a=>a.label),a.actions.map(a=>a.label));
          }
          return result;
        };
        await answer(flop,call,0);
        assert.equal(await p.isVisible('#advance'),matched);
        await shot(p,variant+'-flop');
        const lab=await inspect(flop,[]);
        if(!matched){
          assert.match(await p.innerText('#pr-finish'),/翻牌结束/);
          assert.equal(views.length,0);
        }else{
          // Confirm the original analysis can read a chosen turn without
          // rewriting the action values that were available on the flop.
          await lab.click('#choose-line');
          await lab.click('#board-clear');
          await lab.click('#board-deck [data-card="Ac"]');
          const chosen=lab.waitForResponse(base+full+'/view');
          await lab.click('#board-apply');
          await lab.waitForSelector('#board-picker',{state:'hidden'});
          const projected=await verifyProjection(await chosen,['Ac']);
          assert.ok(projected.nodes.some(n=>sameBoard(n.board,[...row.board,'Ac'])));
          assert.equal(await lab.innerText('#choose-line'),'换牌 · Ac');
          assert.equal(await lab.evaluate(()=>nodes.get(route.at(-1).id).source_id),source(flop));
          assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed="true"]','data-suit'),hand);
        }
        await lab.close();
        await p.bringToFront();
        if(matched){
          const view=p.waitForResponse(base+full+'/view');
          await p.click('#advance');
          const reply=await view;
          const {runout}=reply.request().postDataJSON();
          assert.equal(runout.length,1);
          assert.ok(!row.board.includes(runout[0])&&!hand.includes(runout[0]));
          const turnDoc=await verifyProjection(reply,runout);
          const parent=turnDoc.nodes.find(n=>source(n)===source(flop));
          const step=parent.actions[call].runouts.find(r=>r.card===runout[0]);
          assert.ok(step);
          const turn=turnDoc.nodes[step.child];
          assert.deepEqual(turn.board,[...row.board,...runout]);
          assert.equal(turn.actor,'oop');
          assert.equal(turn.pot,row.pot+12);
          await p.waitForSelector('[data-answer]:visible,#pr-alert:not(:empty):visible,#pr-finish:not(:empty):visible');
          assert.ok(await p.isVisible('[data-answer]'),await p.innerText('#feedback'));
          assert.match(await p.innerText('.pr-caption'),/继续决策/);
          await shot(p,'turn');
          await answer(turn,turn.actions.findIndex(a=>a.label==='Check'),6);
          const turnLab=await inspect(turn,runout);
          await shot(turnLab,'turn-lab');
          await turnLab.close();
          assert.equal(views.length,2);
        }
        assert.deepEqual(errors,[]);
        console.log('PACK CONTINUATION OK',variant,'·',hand,'·',views.length,'indexed views');
      }finally{await ctx.close();}
    }
  }finally{
    try{await browser?.close();}finally{aux?.kill();}
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
