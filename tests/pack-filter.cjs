'use strict';
// Offline browser regression using the actual bundled projections. With
// --require-pairs, require the two 40-board expansions to be present too.
const assert=require('node:assert/strict');
const {existsSync,readFileSync}=require('node:fs');
const {chromium}=require('playwright');
const base='http://127.0.0.1:47519';
const pack='apps/arena-server/src/jobs/practice/pack/';
const rows=[],docs=new Map();
function load(index,data){
  const bin=readFileSync(pack+data);
  let offset=0;
  for(const {info,spots} of JSON.parse(readFileSync(pack+index))){
    const raw=bin.subarray(offset,offset+info.bytes);
    offset+=info.bytes;
    rows.push({...info,source:'pack',spots});
    docs.set(info.entry,raw);
  }
  assert.equal(offset,bin.length);
}
load('manifest.json','flops.bin');
const paired=existsSync(pack+'pairs.json')||process.argv.includes('--require-pairs');
if(paired)load('pairs.json','pairs.bin');
assert.equal(docs.size,paired?120:40);
const byRanks=s=>rows.filter(row=>row.board.map(c=>c[0]).sort().join('')===[...s].sort().join(''));
const target=byRanks('J84').find(row=>row.line.startsWith('b2-6-1-3-5-10-1000-0-25-83-'));
const route=row=>row.line.split('-').filter((_,i)=>i!==10).join('-');
const family=rows.filter(row=>route(row)===route(target)&&row.pot===target.pot&&row.stack===target.stack);
assert.equal(family.length,paired?43:3);
const attr=(name,row=target)=>'[data-pack-'+name+'="'+row.entry+'"]';

(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
  try{
    const p=await browser.newPage({viewport:{width:1366,height:820},reducedMotion:'reduce'});
    p.setDefaultTimeout(12000);
    const errors=[],unexpected=[],reads=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.route('**/*',r=>{
      const req=r.request(),u=new URL(req.url()),file=u.pathname.slice(1);
      if(u.origin===base&&req.method()==='GET'){
        if(file==='practice'||/^[\w-]+\.(?:js|css)$/.test(file))
          return r.fulfill({path:'apps/web/'+(file==='practice'?'practice.html':file)});
        if(file==='api/auth/session')return r.fulfill({json:{required:false}});
        if(file==='api/health')return r.fulfill({json:{workstation:false}});
        if(file==='api/study/practice-pack')return r.fulfill({json:{enabled:true,entries:rows}});
      }
      if(u.origin===base&&req.method()==='POST'&&file==='api/study/practice-pack/flop'){
        const body=req.postDataJSON(),row=rows.find(v=>v.entry===body.entry);
        assert.deepEqual(body,{entry:row.entry,line:row.line,runout:[]});
        reads.push(row.entry);
        const [id,request,result]=JSON.parse(docs.get(row.entry));
        assert.equal(id,row.entry);
        // Same two cards and actual reach/EV. Exercise both the precheck
        // and sampler against an exporter that spells this hand in reverse.
        if(id===target.entry)for(const list of [request.oop,request.ip,...result.nodes.map(n=>n.combos)])
          for(const hand of list)if(hand.combo==='AcKc')hand.combo='KcAc';
        return r.fulfill({json:{request:{...request,save_checkpoint:false},result}});
      }
      unexpected.push(file);
      return r.abort();
    });
    const el=id=>p.locator('#pack-'+id);
    const show=()=>p.locator('[data-pack-single]').first().waitFor();
    const options=id=>el(id).locator('option').evaluateAll(list=>list.map(o=>o.value));
    async function check(list){
      await el('cancel').waitFor({state:'hidden'});
      assert.deepEqual(await p.locator('[data-pack-single]').evaluateAll(buttons=>buttons.map(b=>b.dataset.packSingle).sort()),
        list.map(row=>row.entry).sort());
    }
    async function fit(width){
      await p.setViewportSize({width,height:width<600?730:820});
      assert.deepEqual(await p.evaluate(()=>{
        const errors=[];
        for(const box of document.querySelectorAll('#pack-dialog,.pk-scroll,.pk-fields,#pack-list,article,#pack-group')){
          if(box.clientWidth&&box.scrollWidth>box.clientWidth+1)errors.push(box.id||box.className||box.tagName);
        }
        for(const a of document.querySelectorAll('#pack-list article')){
          const rect=s=>a.querySelector(s).getBoundingClientRect();
          const actions=rect('.pk-actions');
          // Desktop actions are beside the description, phone actions above it.
          const overlaps=r=>actions.left<r.right&&actions.right>r.left&&actions.top<r.bottom&&actions.bottom>r.top;
          if(overlaps(rect('.pk-cards')))errors.push('actions cover board');
          if(overlaps(rect('strong')))errors.push('actions cover title');
          if(overlaps(rect('summary')))errors.push('actions cover details');
        }
        return errors;
      }),[],'overlap at '+width+'px');
    }
    await p.goto(base+'/practice#flops');
    await show();await check(rows);
    for(const width of [1366,761,601,390,320])await fit(width);
    for(const [input,ranks] of [['7 k A','AK7'],['10-8-4','T84'],['A 7 2','A72'],['3AA','AA3'],['888','888']]){
      await el('ranks').fill(input);
      await check(byRanks(ranks));
    }
    if(paired)assert.equal(byRanks('AK7').length,8);
    for(const invalid of ['AK','--','Ax7','AAAA']){
      await el('ranks').fill(invalid);
      await check([]);
      assert.ok(await el('start').isDisabled());
      assert.match(await el('status').innerText(),/三个点数/);
    }
    // Keep the invalid board in place so the dropdown audit does not
    // trigger a single strategy request.
    await el('hand').selectOption('exact');
    const menus=await el('pocket').evaluate(pocket=>[...pocket.options].map(({value})=>{
      pocket.value=value;
      pocket.dispatchEvent(new Event('change'));
      return [value,[...document.querySelector('#pack-combo').options].slice(1).map(o=>o.value)];
    }));
    const deck=[...'AKQJT98765432'].flatMap(r=>[...'shdc'].map(s=>r+s));
    const all=new Set();
    assert.equal(menus.length,169);
    for(const [type,combos] of menus){
      assert.equal(combos.length,type.length===2?6:type[2]==='s'?4:12);
      for(const combo of combos){
        const [a,b]=combo.match(/../g);
        assert.ok(deck.includes(a)&&deck.indexOf(a)<deck.indexOf(b));
        assert.equal(type,a[0]+b[0]+(a[0]===b[0]?'':a[1]===b[1]?'s':'o'));
        all.add(combo);
      }
    }
    assert.equal(all.size,1326);
    await el('hand').selectOption('any');
    await el('ranks-clear').click();await check(rows);
    await el('mode').selectOption('frequency');
    await el('ranks').fill('J84');
    await p.click('#pack-filters summary');
    await el('suits').selectOption('彩虹');
    await p.uncheck(attr('include'));
    await p.click(attr('related'));
    await check(family);await fit(320);
    assert.equal(await el('suits').inputValue(),'any');
    assert.equal(await el('ranks').inputValue(),'');
    assert.equal(await p.isChecked(attr('include')),false);
    assert.ok(await el('all').evaluate(e=>e.indeterminate));
    assert.ok(await el('compare').isEnabled());
    await el('ranks').fill(paired?'AK7':'T84');
    await check(family.filter(row=>byRanks(paired?'AK7':'T84').includes(row)));
    await el('ungroup').click();
    assert.equal(await el('ranks').inputValue(),'J84');
    assert.equal(await el('suits').inputValue(),'彩虹');
    assert.equal(await p.isChecked(attr('include')),false);
    await el('reset').click();await check(rows);
    assert.ok(await p.isChecked(attr('include')));
    assert.equal(await el('mode').inputValue(),'frequency');
    assert.deepEqual(reads,[],'public filters require no private strategy documents');

    await el('ranks').fill('J84');
    await el('hand').selectOption('exact');
    await show();
    assert.deepEqual(await options('combo'),['any','AsKs','AhKh','AdKd','AcKc']);
    await el('pocket').selectOption('AA');
    assert.deepEqual(await options('combo'),['any','AsAh','AsAd','AsAc','AhAd','AhAc','AdAc']);
    await el('pocket').selectOption('AKo');
    assert.equal((await options('combo')).length,13);
    await el('pocket').selectOption('JJ');
    await el('combo').selectOption('JsJh');
    await check([]);
    assert.match(await el('status').innerText(),/重复/);
    await el('pocket').selectOption('AKs');
    assert.equal(await el('combo').inputValue(),'any');
    await el('combo').selectOption('AcKc');
    await p.locator(attr('single')).waitFor();
    for(const width of [1366,390,320])await fit(width);
    assert.equal(reads.length,byRanks('J84').length);
    await p.click(attr('single'));
    await p.waitForSelector('#mix-submit');
    assert.equal(await p.getAttribute('.pr-table','data-hand'),'KcAc');
    assert.equal(await p.locator('.pr-results,#feedback [data-loss],.pr-first-answer:visible').count(),0);
    await p.click('#set-report');
    assert.equal(await p.locator('[data-set-answer]').count(),0);
    await p.click('#set-leave');
    await p.locator(attr('single')).waitFor();
    assert.equal(await el('ranks').inputValue(),'J84');
    assert.equal(await el('combo').inputValue(),'AcKc');
    assert.equal(await el('mode').inputValue(),'frequency');
    await el('hand').selectOption('any');
    await p.click(attr('related'));await check(family);
    await el('all').uncheck();
    const [a,b]=family.filter(row=>row!==target);
    await p.check(attr('include',a));
    assert.ok(await el('compare').isDisabled(),'a single checked board cannot produce a comparison');
    await p.check(attr('include',b));
    assert.ok(await el('compare').isEnabled());
    await el('ranks').fill('J84');
    await el('mode').selectOption('action');
    await el('hand').selectOption('exact');
    await p.click(attr('single'));
    await p.waitForSelector('[data-answer]');
    assert.equal(await p.getAttribute('.pr-table','data-hand'),'KcAc');
    assert.equal(await p.locator('.pr-results,#feedback [data-loss]').count(),0);
    await p.click('#set-report');
    await p.click('#set-leave');await show();
    assert.ok(await el('group').isVisible());
    assert.equal(await el('ranks').inputValue(),'J84');
    assert.equal(await el('combo').inputValue(),'AcKc');
    assert.equal(await p.isChecked(attr('include')),false);
    await el('reset').click();await check(rows);
    assert.ok(await el('group').isHidden());
    assert.equal(await el('combo').inputValue(),'any');

    // A revealed exact hand is open study in a new drill at the same
    // node. This exercises the report callback, including reversed spelling.
    await el('ranks').fill('J84');
    await p.click(attr('related'));
    await el('all').uncheck();
    await p.check(attr('include'));
    await p.check(attr('include',a));
    await el('compare').click();
    await p.waitForSelector('#flop-rows article');
    await p.selectOption('#flop-actor','ip');
    await p.selectOption('#flop-hand','AKs');
    await p.selectOption('#flop-combo','AcKc');
    await p.waitForSelector('#flop-rows article');
    await p.click('#flop-close');
    await el('ranks').fill('J84');
    await p.click('[data-pack-scene="cbet"]');
    await el('hand').selectOption('exact');
    await el('combo').selectOption('AcKc');
    await p.click(attr('single'));
    await p.waitForSelector('[data-answer]');
    assert.equal(await p.getAttribute('.pr-table','data-hand'),'KcAc');
    assert.equal(await p.getAttribute('.pr-table','data-node'),'1');
    assert.ok(await p.isVisible('.pr-open-study'));
    await p.click('[data-answer="0"]');
    assert.ok(await p.isHidden('#set-report'));
    await p.click('#next[data-finish]');
    assert.match(await p.innerText('#set-tally'),/计分 0 题/);

    // An impossible direct link may not quietly fall back to a random
    // exercise or request any blocked projection. The reverse ordering
    // is deliberate in both the pair and distinct-rank links.
    const before=reads.length;
    await p.goto(base+'/practice?hand=JhJs&ranks=4J8#flops');
    await p.waitForFunction(()=>document.querySelector('#pack-status')?.innerText.includes('重复'));
    await check([]);
    assert.equal(await el('combo').inputValue(),'JsJh');
    assert.equal(reads.length,before);
    await el('reset').click();
    await check(rows);
    await p.goto(base+'/practice?players=6&scene=cbet&hand=KcAc&ranks=4J8#flops');
    await show();await check([target]);
    assert.equal(await el('combo').inputValue(),'AcKc');
    assert.deepEqual(reads.slice(before),[target.entry]);
    if(paired){
      // Both two-tone and monotone variants survive. The two other
      // boards contain Kh and must be excluded before reading a result.
      const subset=family.filter(row=>['AsKs7d','AsKs7s'].includes(row.board.join('')));
      assert.equal(subset.length,2);
      const at=reads.length;
      await p.goto(base+'/practice?players=6&scene=cbet&hand=AhKh&ranks=7kA#flops');
      await show();await check(subset);
      assert.deepEqual(reads.slice(at).sort(),subset.map(row=>row.entry).sort());
      assert.ok(await el('compare').isEnabled());
      await p.click(attr('single',subset[0]));
      await p.waitForSelector('[data-answer]');
      assert.equal(await p.getAttribute('.pr-table','data-hand'),'AhKh');
      assert.equal(await p.getAttribute('.pr-table','data-node'),'1');
      assert.equal(await p.locator('.pr-open-study,.pr-results,#feedback [data-loss]').count(),0);
    }
    assert.deepEqual(errors,[]);
    assert.deepEqual(unexpected,[]);
    console.log('Offline pack filters, grouping, exact suits, blockers and blind training passed for '+rows.length+' projections');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
