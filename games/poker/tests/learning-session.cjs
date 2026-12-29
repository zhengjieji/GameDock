// Run against an already started local PokerLab release with the standard
// 256-position library, or set POKERLAB_EXPECT_POSITIONS=2560 for the expansion.
// Requires Node, Playwright, sharp and Chrome. SHOTS selects the output directory.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const options=new URL(process.env.POKERLAB_LOCAL || 'http://127.0.0.1:8787');
assert.equal(options.protocol,'http:');
assert.equal(options.hostname,'127.0.0.1');
const out=process.env.SHOTS||'target/learning-session';
fs.mkdirSync(out,{recursive:true});
// Keep the expected version independent of the server being tested.
const manifest=fs.readFileSync(path.join(__dirname,'../apps/arena-server/Cargo.toml'),'utf8');
const version=manifest.match(/^version\s*=\s*"(\d+\.\d+\.\d+)"/m)?.[1];
assert.ok(version,'Missing arena-server package version');
const tag=version.replaceAll('.','');
const output=name=>path.join(out,name+'-'+tag+'.png');
(async()=>{
 const url=options.origin,browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
 try{
  const p=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  const click=s=>p.click(s),wait=s=>p.waitForSelector(s);
  const svc=async endpoint=>p.waitForResponse(r=>r.url().endsWith('/api/study/'+endpoint));
  const health=await (await p.request.get(url+'/api/health')).json();
  assert.equal(health.version,version);
  await p.goto(url+'/practice/preflop?mode=cash');await wait('#pf-deal');
  const menu=svc('preflop_library');
  await click('#pf-library');
  const n=(await(await menu).json()).count;assert.equal(n,Number(process.env.POKERLAB_EXPECT_POSITIONS||256));
  await wait('[data-play]');await p.selectOption('#pf-seats','3');
  await p.fill('#pf-search','three-sb-vs-btn-85');
  await click('[data-spot="three-sb-vs-btn-85"] [data-play]');
  await wait('[data-pf-act][data-to="85"]');
  await click('#pf-config');await wait('#pf-fixed');await p.fill('#pf-cards','AsKd');
  await click('#pf-form button[type=submit]');await p.locator('#pf-editor').waitFor({state:'hidden'});
  const button='[data-pf-act][data-to="85"]';await wait(button);
  assert.equal(await p.locator('[data-result]').count(),0);
  await p.screenshot({path:output('question')});
  const feedback=svc('preflop_drill');
  await click(button);const result=await(await feedback).json();
  await wait('#pf-range');await p.locator('#pf-stop').waitFor({state:'hidden'});
  if(await p.locator('[data-estimate=first]').count())await click('[data-estimate=first]');
  const row=result.adaptive.actions.find(a=>a.to===85);
  assert.equal(result.adaptive.policy_source,'library');
  assert.equal(result.answer.to,85);
  const val=await p.locator('[data-result=raise_to][data-to="85"].pf-mine b').innerText();
  assert.equal(Number(val.replaceAll(',','')),Number(row.ev.toFixed(3)));
  await p.locator('#pf-prompt').evaluate(x=>x.scrollIntoView({block:'start'}));
  await p.screenshot({path:output('answer')});
  const holdout=svc('preflop_drill');
  await click('#pf-precise');
  const details=await(await holdout).json();
  await wait('#pf-precision-back');
  const precise=details.precision;
  assert.deepEqual(details.choices,result.choices);
  assert.deepEqual(precise.table,result.adaptive.table);
  assert.equal(precise.samples,32768);
  const index=details.choices.findIndex(a=>a.to===85);
  const element=p.locator('[data-precise-row="'+index+'"]');
  assert.ok((await element.innerText()).includes('85'));
  const shown=Number((await element.locator('b').innerText()).replaceAll(',',''));
  assert.equal(shown,+((precise.actions[index].ev/10).toFixed(3)));
  await p.locator('#pf-prompt').evaluate(x=>x.scrollIntoView({block:'start'}));
  await p.screenshot({path:output('precision')});
  const extra=svc('preflop_drill');
  await click('#pf-precise-more');
  const large=(await(await extra).json()).precision;
  assert.equal(large.samples,131072);
  assert.deepEqual(large.table,precise.table);
  await p.locator('#pf-precise-more').waitFor({state:'detached'});
  const displayed=Number((await element.locator('b').innerText()).replaceAll(',',''));
  assert.equal(displayed,+((large.actions[index].ev/10).toFixed(3)));
  await p.locator('#pf-prompt').evaluate(x=>x.scrollIntoView({block:'start'}));
  await p.screenshot({path:output('refined')});
  const refit=svc('preflop_drill');
  await click('#pf-robust');
  const robust=(await(await refit).json()).robust;
  await wait('#pf-robust-title');
  assert.deepEqual(robust.profiles[0].ev,large.actions.map(a=>a.ev));
  assert.deepEqual(robust.profiles[0].selection_ev,precise.actions.map(a=>a.ev));
  assert.equal(await p.locator('[data-profile]').count(),3);
  await p.locator('#pf-prompt').evaluate(x=>x.scrollIntoView({block:'start'}));
  await p.screenshot({path:output('robust')});
  await click('#pf-precision-back');
  await click('#pf-range');await wait('#pf-grid [data-class=AKo]');
  assert.equal(await p.locator('#pf-grid [data-class]').count(),169);
  const estimate=svc('preflop_drill');
  await click('#pf-mode');const report=await(await estimate).json();await wait('#pf-left');
  assert.equal(report.range_eval.policy_source,'library');
  assert.equal(report.range_eval.table.length,169);
  assert.deepEqual(report.choices,details.choices);
  assert.deepEqual(report.range_eval.table.map(a=>a.frequencies),precise.table.map(a=>a.frequencies));
  assert.ok(await p.locator('#pf-chart').evaluate(x=>x.scrollWidth<=x.clientWidth+1));
  await p.screenshot({path:output('range')});
  assert.deepEqual(errors,[]);
  const sharp=require('sharp'),frames=[];
  for(const k of ['question','answer','precision','refined','robust','range']){
    const rgb=await sharp(output(k)).removeAlpha().raw().toBuffer();assert.equal(rgb.length,390*844*3);frames.push(rgb);
  }
  const file=path.join(out,'training-'+tag+'.gif');
  await sharp(Buffer.concat(frames),{raw:{width:390,height:844*6,pageHeight:844,channels:3}})
    .gif({loop:0,delay:[2600,4000,4200,4200,4300,4000],dither:0,effort:4}).toFile(file);
  assert.equal((await sharp(file,{animated:true}).metadata()).pages,6);
  const evidence={version:health.version,entries:n,id:'three-sb-vs-btn-85',hero:result.hero,choice:result.answer,
    actions:result.adaptive.actions.map(({action,to,frequency,ev,se})=>({action,to,frequency,ev,se})),
    seed:result.adaptive.seed,training_seed:result.adaptive.training_seed,source:result.adaptive.policy_source,samples:result.adaptive.samples,
    precision:{samples:precise.samples,ev_bb:precise.actions[index].ev/10,shown_bb:shown,mix_bb:precise.mix_ev/10,paired_se_bb:precise.vs_mix_se[index]/10},
    robust,shown_chips:val,refined:{samples:large.samples,shown_bb:displayed,ev_bb:large.actions[index].ev/10},
    range_classes:report.range_eval.table.length,errors};
  fs.writeFileSync(path.join(out,'drill-'+tag+'.json'),JSON.stringify(evidence,null,2));
  console.log('PASS live catalog and 390px blind practice',JSON.stringify(evidence).slice(0,1000));
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
