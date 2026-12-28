'use strict';
// Run with the normal Playwright environment. QA_GPU=1 also creates a
// real CUDA archive and takes a CPU checkpoint back to that GPU server.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,readFile}=require('node:fs/promises');
const assert=require('node:assert/strict');
const path=require('node:path');

(async()=>{
  const servers=[],errors=[],shots=process.env.SHOTS;
  let browser;
  async function start(cpuOnly){
    const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{
      env:cpuOnly?{...process.env,CUDA_VISIBLE_DEVICES:'-1'}:process.env,windowsHide:true
    });
    servers.push(server);
    return String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
  }
  const cfg={board:['As','Kd','2h','7s'],pot:100,stack:155,oop:['AhAc','3c4c'],ip:['KsKh','QdQh'],
    bets:[50],raises:[],max_raises:0,min_bet:1,allow_all_in:false,threads:2,algorithm:'dcfr',
    export_runout:[],locks:[{node:0,combo:'AhAc',strategy:[.75,.25]}],collect_curve:true,iterations:12};
  async function checkpoint(url,id){
    const res=await fetch(url+'/api/jobs/'+id+'/checkpoint');
    assert.ok(res.ok);
    return Buffer.from(await res.arrayBuffer());
  }
  async function makeArchive(url,q){
    const api=url+'/api/jobs';
    const post=await fetch(api,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...q,save_checkpoint:true})});
    assert.equal(post.status,202);
    const {id}=await post.json();
    for(let i=0;i<300;i++){
      const state=await (await fetch(api+'/'+id)).json();
      assert.notEqual(state.status,'error',state.error);
      if(state.status==='done'){
        assert.ok(state.checkpoint_ready);
        assert.equal(state.result.backend,q.backend||'cpu');
        return checkpoint(url,id);
      }
      await new Promise(r=>setTimeout(r,100));
    }
    throw Error('archive timed out');
  }
  async function lab(url){
    const p=await browser.newPage({viewport:{width:1360,height:850},reducedMotion:'reduce'});
    p.setDefaultTimeout(20000);
    p.on('pageerror',err=>errors.push(err.message));
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/(?:lab|lab\.(?:css|js))$/,r=>{
        const f=path.basename(new URL(r.request().url()).pathname);
        return r.fulfill({path:path.join('apps/web',f==='lab'?'lab.html':f)});
      });
    const api=url+'/api/jobs',posts=[];
    p.on('request',r=>{
      if(r.method()==='POST'&&r.url().startsWith(api))posts.push(r);
    });
    await p.goto(url+'/lab');
    const at=s=>p.locator(s),wait=s=>at(s).waitFor(),click=s=>at(s).click();
    const shot=async (name,width=390)=>{
      await p.setViewportSize({width,height:width<390?660:844});
      const dialog=at('#checkpoint-dialog');
      if(await dialog.isVisible()){
        assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1&&
          d.getBoundingClientRect().left>=0&&d.getBoundingClientRect().right<=innerWidth+1&&
          Array.from(d.querySelectorAll('input,select,button')).every(b=>b.hidden||
            (b.getBoundingClientRect().right<=innerWidth+1&&
             b.getBoundingClientRect().bottom<=d.getBoundingClientRect().bottom))),name+' clipped '+width);
      }
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      if(shots)await p.screenshot({path:path.join(shots,'lab-device-'+name+'.png'),animations:'disabled'});
    };
    const open=async bytes=>{
      const incoming=p.waitForResponse(api+'/checkpoint-open');
      await p.setInputFiles('#checkpoint-file',{name:'saved.rrcp',mimeType:'application/octet-stream',buffer:bytes});
      const response=await incoming;
      assert.equal(response.status(),202);
      const data=await response.json();
      await wait('#checkpoint-dialog[open], #problem:visible');
      assert.ok(await at('#checkpoint-dialog').isVisible(),await at('#problem').textContent());
      assert.equal(await at('#resume-backend').inputValue(),'');
      assert.ok(await at('#open-saved').isVisible());
      return data;
    };
    const uploads=()=>posts.filter(r=>r.headers()['content-type']==='application/octet-stream').length;
    const resume=async (id,iterations,backend,fail=false)=>{
      const next=p.waitForResponse(api+'/'+id+'/resume');
      await click('#resume-run');
      const res=await next,accepted=await res.json();
      assert.equal(res.status(),202,JSON.stringify(accepted).slice(0,150));
      assert.deepEqual(res.request().postDataJSON(),{iterations,...(backend?{backend}:{})});
      assert.notEqual(accepted.id,id);
      await p.waitForFunction(()=>!busy);
      if(fail){
        const status=await (await fetch(api+'/'+accepted.id)).json();
        assert.equal(status.status,'error');
        assert.match(status.error,/CUDA/i);
        await wait('#checkpoint-dialog[open] #resume-error');
        assert.match(await at('#resume-error').innerText(),/CUDA.*CPU/);
        assert.equal(await at('#resume-iterations').inputValue(),String(iterations));
        assert.equal(await at('#resume-backend').inputValue(),backend||'');
        assert.ok(await at('#resume-run').isEnabled());
      }else{
        assert.ok(await at('#checkpoint-dialog').isHidden(),await at('#resume-error').textContent());
        assert.ok(await at('#problem').isHidden(),await at('#problem').textContent());
        assert.equal(await at('#job-id').inputValue(),accepted.id);
        const doc=await p.evaluate(()=>solved);
        assert.equal(doc.result.iterations,iterations);
        assert.equal(doc.result.lock_count,1);
        assert.equal(doc.request.backend,accepted.request.backend);
        const combo=doc.result.nodes[0].combos.find(c=>c.combo==='AhAc');
        assert.ok(combo.locked);
        assert.deepEqual(combo.strategy,cfg.locks[0].strategy);
      }
      return accepted;
    };
    const save=async()=>{
      const file=p.waitForEvent('download');await click('#download-checkpoint');
      return readFile(await (await file).path());
    };
    return {p,at,click,wait,open,resume,save,uploads,shot};
  }
  try{
    if(shots)await mkdir(shots,{recursive:true});
    const cpu=await start(true),gpu=process.env.QA_GPU==='1'?await start(false):null;
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const source=gpu?{...cfg,backend:'cuda'}:cfg;
    const bytes=await makeArchive(gpu||cpu,source);
    const {p,at,click,wait,open,resume,save,uploads,shot}=await lab(cpu);
    const original=await open(bytes);
    assert.equal(original.opened_at,12);
    assert.match(await at('#checkpoint-info').innerText(),/锁定 1 项/);
    assert.equal(await at('#resume-iterations').getAttribute('min'),'13');
    await p.fill('#resume-iterations','12');await click('#resume-run');
    assert.ok(await at('#checkpoint-dialog').isVisible());
    await p.fill('#resume-iterations','18');
    // On a CPU-only host both choosing CUDA and keeping an imported
    // CUDA-only backend fail in the real solver, not a mocked response.
    if(!gpu)await p.selectOption('#resume-backend','cuda');
    await shot('original',1360);
    await resume(original.id,18,gpu?null:'cuda',true);
    await shot('failure',390);await shot('failure-small',320);
    assert.ok(await at('#open-saved').isVisible());
    assert.deepEqual(await checkpoint(cpu,original.id),bytes);
    await p.selectOption('#resume-backend','cpu');
    assert.ok(await at('#resume-error').isHidden());
    await shot('override',320);
    const saved=await resume(original.id,18,'cpu');
    assert.equal(saved.resumed_from,12);
    assert.deepEqual(saved.request,{...cfg,iterations:18,backend:'cpu'});
    assert.equal(await at('#backend').inputValue(),'cpu');
    assert.equal(uploads(),1);
    const cpuFile=await save();
    assert.deepEqual(cpuFile,await checkpoint(cpu,saved.id));
    // Change runout, exact selection and then device. None of these
    // presentation choices may be sent back as new tree parameters.
    await p.setViewportSize({width:1360,height:850});
    await click('#choose-line');await click('[data-card="6s"]');await click('#board-apply');
    await at('dialog[open]').waitFor({state:'hidden'});
    await p.waitForFunction(()=>!busy&&!readingCheckpoint&&solved.request.export_runout[0]==='6s');
    assert.ok(await p.evaluate(()=>rangeView.select('AhAc')));
    await click('#continue-checkpoint');await wait('#checkpoint-dialog[open]');
    assert.equal(await at('#resume-backend').inputValue(),'');
    assert.ok(await at('#open-saved').isHidden());
    await p.fill('#resume-iterations','22');await p.selectOption('#resume-backend','cuda');
    await resume(saved.id,22,'cuda',true);
    assert.equal(await at('#job-id').inputValue(),saved.id);
    assert.equal(await at('#backend').inputValue(),'cpu');
    assert.deepEqual(await p.evaluate(()=>[solved.request.export_runout,rangeView.selection().exact]),[['6s'],'AhAc']);
    await p.selectOption('#resume-backend','auto');
    await shot('local',390);
    const automatic=await resume(saved.id,22,'auto');
    assert.equal(automatic.resumed_from,18);
    assert.deepEqual(automatic.request,{...cfg,iterations:22,backend:'auto'});
    assert.deepEqual(await p.evaluate(()=>[solved.request.export_runout,rangeView.selection().exact]),[['6s'],'AhAc']);
    assert.equal(await at('#backend').inputValue(),'auto');
    assert.match(await at('#solver-info').textContent(),/求解用 CPU.*CPU 读取/);
    assert.equal(uploads(),1);
    await click('#continue-checkpoint');await wait('#checkpoint-dialog[open]');
    await p.fill('#resume-iterations','28');
    const inherited=await resume(automatic.id,28);
    assert.deepEqual(inherited.request,{...cfg,iterations:28,backend:'auto'});
    assert.equal(uploads(),1);
    // A portable archive without an explicit backend must stay that way.
    const legacy=await open(gpu?await makeArchive(cpu,cfg):bytes);
    await p.fill('#resume-iterations','15');
    const kept=await resume(legacy.id,15);
    assert.deepEqual(kept.request,{...cfg,iterations:15});
    assert.equal(uploads(),2);
    if(gpu){
      const dest=await lab(gpu);
      const fresh=await dest.open(cpuFile);
      await dest.p.fill('#resume-iterations','32');
      await dest.p.selectOption('#resume-backend','cuda');
      const chosen=await dest.resume(fresh.id,32,'cuda');
      assert.deepEqual(chosen.request,{...cfg,iterations:32,backend:'cuda'});
      assert.equal(await dest.p.evaluate(()=>solved.result.backend),'cuda');
      assert.equal(dest.uploads(),1);
      await dest.click('#analysis-details > summary');
      await dest.wait('#solver-info');
      assert.match(await dest.at('#solver-info').innerText(),/CUDA/);
      await dest.at('#analysis-details').evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
      await dest.shot('cuda',1360);
    }
    assert.deepEqual(errors,[]);
    console.log('LAB DEVICE OK · one upload, real CUDA failure, CPU recovery, retained runout & lock, auto, omitted backend'+
      (gpu?', CUDA → CPU → CUDA':''));
  }finally{
    await browser?.close();
    for(const child of servers)child.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
