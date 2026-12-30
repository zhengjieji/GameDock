'use strict';
// Compare the public OpenAPI document with Axum routes, serde inputs and live examples.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {run}=require('./service.cjs');
const {near,sum}=require('./equity-oracles.cjs');
const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const arena='apps/arena-server/';
function parse(text) {
  // JSON.parse alone silently overwrites duplicate fields.
  const keys=[];
  for(const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if(token==='{')keys.push(new Set());
    else if(token==='}')keys.pop();
    else if(token.endsWith(':')) {
      const name=JSON.parse(token.slice(0,-1));
      assert(!keys.at(-1).has(name),'Duplicate OpenAPI field '+name);
      keys.at(-1).add(name);
    }
  }
  return JSON.parse(text);
}
const spec=parse(read(arena+'openapi.json')),paths=spec.paths,schemas=spec.components.schemas;
const json='application/json',binary='application/octet-stream';
const props=name=>schemas[name].properties;
const resolve=node=>{
  assert(node.$ref.startsWith('#/components/'));
  return node.$ref.slice(2).split('/').reduce((s,k)=>s[k],spec);
};
const eq=assert.deepEqual;
const same=(actual,expected)=>eq([...actual].sort(),[...expected].sort());
const contains=(list,fields)=>fields.split(' ').forEach(k=>assert(list.includes(k),'Missing '+k));
const within=(s,min,max)=>eq([s.minItems,s.maxItems],[min,max]);
const full=(s,optional=[])=>{
  assert.equal(s.additionalProperties,false);
  same([...s.required,...optional],Object.keys(s.properties));
};
const request=route=>paths[route].post.requestBody.content[json];
const response=(route,status=200,method='post')=>paths[route][method].responses[status].content[json].schema;
const study=paths['/study/{kind}'].post,examples=request('/study/{kind}').examples;

function references(obj) {
  if(!obj||typeof obj!=='object')return;
  if(obj.$ref)assert(resolve(obj));
  if(obj.type==='object'&&obj.required)assert(obj.required.every(k=>Object.hasOwn(obj.properties,k)));
  if(obj.pattern)new RegExp(obj.pattern);
  Object.values(obj).forEach(references);
}
function routes() {
  eq(spec.info.version,/^version = "([^"]+)"/m.exec(read(arena+'Cargo.toml'))[1]);
  eq(spec.openapi,'3.1.0');
  const actual={};
  for(const route of read(arena+'src/main.rs').split(/\.route\(\s*"/).slice(1)) {
    const name=route.slice(0,route.indexOf('"'));
    if(!name.startsWith('/api/'))continue;
    const segment=route.slice(name.length+1).split('.layer(middleware::')[0];
    const methods=[...segment.matchAll(/(?:^,\s*|\.)(?:axum::routing::)?(get|post|patch|delete|put|options|head)\(/g)].map(x=>x[1]);
    assert(methods.length&&!actual[name]);
    actual[name]=methods.sort();
  }
  eq(actual,Object.fromEntries(Object.entries(paths).map(([route,ops])=>[spec.servers[0].url+route,Object.keys(ops).sort()])));
  for(const k of ['Session','Room','Token']) {
    const s=spec.components.securitySchemes[k];
    eq([s.type,s.in,s.name],['apiKey','header','X-'+k]);
  }
  const ids=new Set();
  for(const [route,ops] of Object.entries(paths))for(const [method,op] of Object.entries(ops)) {
    assert(op.operationId&&!ids.has(op.operationId));
    ids.add(op.operationId);
    const params=(op.parameters??[]).filter(x=>x.in==='path');
    same(params.map(p=>p.name),[...route.matchAll(/{(\w+)}/g)].map(x=>x[1]));
    assert(params.every(x=>x.required));
    eq('requestBody' in op,['post','patch'].includes(method));
    const codes=Object.keys(op.responses);
    contains(codes,'403');
    if(op.requestBody) {
      assert(op.requestBody.required);
      const large=['/jobs','/jobs/estimate','/study/practice-library/open','/study/practice-library/flop','/study/practice-library/view'];
      const kib=binary in op.requestBody.content?102400:large.includes(route)?192:
        ['/study/call-equity','/study/range-equity'].includes(route)?256:route==='/study/review'?32:8;
      eq(op['x-max-body-bytes'],kib*1024);contains(codes,'413 422 429');
    }
    if(['/health','/openapi.json'].includes(route)||route==='/auth/session'&&method==='post') {
      eq(op.security,[]);continue;
    }
    const seat=['/state','/command','/decisions','/decisions/apply','/decisions/studies'].includes(route);
    const extra=seat?{Room:[],Token:[]}:{};
    eq(op.security.toSorted((a,b)=>Object.keys(b).length-Object.keys(a).length),[{Session:[],...extra},extra]);
    if(route!=='/auth/session') {
      same(op['x-roles'],['member',/^\/(?:jobs|study\/|solve\/)/.test(route)?'analyst':'player']);
      contains(codes,'401 403 429');
    }
    if(seat)contains(codes,'404 409 410');
  }
  assert(paths['/decisions'].post.responses[408]);
  const auth=resolve(paths['/ws'].get['x-first-message']);
  same(auth.required,['room','token']);
  assert(auth.properties.session&&schemas.LoginResult.required.includes('session')&&!props('Session').session);
  console.log('PASS OpenAPI '+spec.info.version+', '+ids.size+' routes with request limits, references and permission checks');
}
function rustFields(file,name) {
  const body=new RegExp('\\bstruct '+name+'\\s*\\{([^}]*)\\}').exec(read(file))[1];
  const fields=[],required=[];
  let skipped=false,optional=false;
  for(const line of body.split('\n')) {
    if(line.includes('#[serde(skip)]'))skipped=true;
    if(line.includes('#[serde(default'))optional=true;
    const match=/^\s*(?:pub )?(\w+):\s*(.+),/.exec(line);
    if(!match)continue;
    if(!skipped) {
      fields.push(match[1]);
      if(!optional&&!match[2].startsWith('Option<'))required.push(match[1]);
    }
    skipped=false;optional=false;
  }
  return {fields,required};
}
function serde() {
  const files={
    room:'Create:NewTable Command Level Join',auth:'Login','jobs/sweep':'Sweep PracticeSweep',
    review:'Review Move:ReviewMove',decisions:'Query:Suggest Apply BuyIn','decisions/study':'Candidates:StudyCandidates',
    'postflop-solver/equity':'Request:RangeEquity','postflop-solver/lib':'Config:Solve StreetMenu ExactAction',
    'strategy-engine/lib':'Match Inputs:Icm Spot:Equity','strategy-engine/call_equity':'Request:CallEquity Scenario:CallScenario Seat:CallSeat Position:CallPosition Move:ReviewMove',
    'strategy-engine/book':'Request:Book Move:BookMove','strategy-engine/book/ranges':'RangeRequest:BookRanges',
    'strategy-engine/preflop':'Request:Preflop','strategy-engine/hu_jam':'Request:HuJam',
  };
  for(const [source,mapping] of Object.entries(files))for(const entry of mapping.split(' ')) {
    const file=(source.includes('-')?'crates/'+source.replace('/','/src/'):arena+'src/'+source)+'.rs';
    const [rust,name=rust]=entry.split(':'),{fields,required}=rustFields(file,rust);
    if(name==='Solve')fields.push('save_checkpoint');
    same(fields,Object.keys(props(name)));same(required,schemas[name].required);
  }
  const {fields,required}=rustFields('crates/strategy-engine/src/book/drill.rs','Drill');
  eq(required,['book']);
  const d=schemas.PreflopDrill;
  same(Object.keys(d.properties),[...Object.keys(props('Book')),...fields.filter(k=>k!=='book')]);
  same(d.required,schemas.Book.required.filter(k=>k!=='hero'));
  same(d.allOf[0].oneOf.flatMap(x=>x.required),['hero','deal_seed']);
  eq(d.dependentSchemas.deal_seed.properties,{answer:false,inspect:{const:false}});
  eq(d.properties.stress.default,false);
}
function policy() {
  const d=schemas.PreflopDrill,r=schemas.PreflopDrillResult,dp=d.properties,rp=r.properties;
  const jam=resolve(rp.jam_check);
  eq(jam,schemas.DrillJamCheck);
  assert(!r.required.includes('jam_check'));
  same(jam.oneOf.flatMap(x=>x.required),['fold_ev','check_ev']);
  contains(jam.required,'training train_samples train_iterations base_all_fold_frequency');
  same(jam.properties.training.enum,['full_hu_cfr_plus','sampled']);
  eq(jam.if.properties.training.const,'full_hu_cfr_plus');
  eq(jam.then.properties,{train_samples:{const:0},train_iterations:{const:1500}});
  eq(jam.else.properties,{train_samples:{minimum:1},train_iterations:{const:0}});
  eq([dp.inspect.type,dp.inspect.default],['boolean',false]);
  same(d.not.required,['answer','inspect']);assert(d.not.properties.inspect.const);
  eq([dp.include_to.type,dp.include_to.minimum],['integer',1]);
  eq(d.dependentRequired.second_to,['include_to']);
  for(const k of ['type','minimum','maximum'])eq(dp.second_to[k],dp.include_to[k]);
  eq(props('Review').include_to.type,'array');
  assert(!props('Review').second_to&&!props('Review').precision_samples);
  for(const p of [rp.choices,rp.range_eval.properties.ev,props('PreflopPrecision').actions,schemas.PreflopPrecisionErrors,
    props('PreflopPrecisionHalf').ev,props('PreflopPrecisionHalf').difference_se])eq(p.maxItems,7);
  assert(!r.required.includes('inspected')&&rp.inspected.const);
  same(r.dependentRequired.answer,['book','evaluation']);
  for(const k of ['range_eval','precision','robust'])eq(r.dependentRequired[k],['inspected']);
  for(const [key,fields] of [['inspected',['evaluation','range_eval','precision','robust']],['evaluation',['answer','inspected']]]) {
    const rule=r.allOf.find(x=>x.if.required?.[0]===key);
    same(rule.then.oneOf.flatMap(x=>x.required),fields);
  }
  eq(dp.range_samples.enum,[256,1024,4096]);
  eq(dp.precision_samples.enum,[32768,131072]);
  for(const def of [r.then,r.dependentSchemas.jam_check]) {
    eq(def.required,['evaluation']);assert(def.properties.evaluation.properties.review_ready.const);
  }
  for(const rule of [d.dependentSchemas.precision_samples,d.dependentSchemas.robust.then]) {
    same(rule.required,['inspect','adaptive','hero']);
    for(const k of ['inspect','adaptive','table','stress'])eq(rule.properties[k].const,['inspect','adaptive'].includes(k));
    for(const k of ['answer','deal_seed','range_samples','budget_ms','max_samples'])eq(rule.properties[k],false);
  }
  eq(d.dependentSchemas.robust.then.properties.precision_samples,false);
  const adaptive=schemas.AdaptivePreflop,prec=resolve(rp.precision),p=prec.properties;
  full(prec,['policy_source']);
  same(prec.required,[...adaptive.required,'mix_ev','mix_se','vs_mix_se','halves']);
  eq(resolve(p.samples),dp.precision_samples);
  for(const k of Object.keys(adaptive.properties))if(!['actions','samples'].includes(k))eq(resolve(p[k]),adaptive.properties[k]);
  within(p.halves,2,2);
  const half=resolve(p.halves.items),errors=resolve(p.vs_mix_se);
  same(half.required,['ev','se','difference_se','mix_ev']);
  eq(errors.items,{type:'number',minimum:0});
  eq(resolve(half.properties.se),errors);eq(resolve(half.properties.difference_se.items),errors);
  eq(dp.max_samples.maximum,10000);eq(adaptive.properties.samples.maximum,10000);
  const robust=resolve(rp.robust),model=robust.properties,profile=resolve(model.profiles.items);
  eq(robust,schemas.PreflopRobust);
  full(robust);full(profile);
  eq(model.method.const,'preflop_minimax_regret');
  eq([model.selection_samples.const,model.validation_samples.const],[32768,131072]);
  within(model.profiles,3,3);within(model.model_weights,3,3);
  eq(resolve(model.strategy).items,{type:'number',minimum:0,maximum:1});
  eq(resolve(profile.properties.frequencies),resolve(model.strategy));
  for(const k of ['se','selection_se','vs_strategy_se'])eq(resolve(profile.properties[k]),schemas.PreflopRobustErrors);
  for(const k of ['strategy','representative_indices'])eq(resolve(model[k]).maxItems,32);
  for(const k of ['selection_ev','selection_se','ev','se','vs_strategy_se','frequencies'])eq(resolve(profile.properties[k]).maxItems,32);
  eq(rp.robust.properties.strategy.maxItems,7);
  const rule=schemas.Review.dependentSchemas.robust.then;
  eq(rule.required,['adaptive']);eq(rule.properties.board.maxItems,0);
  assert(rule.properties.adaptive.const&&!rule.properties.range_samples&&!rule.properties.stress.const&&!rule.properties.optimize_sizes.const);
  eq(schemas.ReviewResult.dependentRequired.robust,['adaptive']);
  const branch=schemas.PreflopBranchCheck,b=branch.properties;
  full(branch);
  same(branch.required,[...robust.required,'baseline_max_regret','baseline_validated_max_regret']);
  eq(b.method.const,'preflop_branch_minimax');
  for(const k of ['profiles','model_weights'])within(b[k],6,6);
  eq(resolve(b.profiles.items),profile);
  for(const k of ['selection_samples','validation_samples'])eq(resolve(b[k]),model[k]);
  for(const name of ['Review','PreflopDrill']) {
    const q=schemas[name],s=schemas[name+'Result'];
    for(const k of ['adaptive','branch_check','robust'])eq([q.properties[k].type,q.properties[k].default],['boolean',false]);
    const dep=q.dependentSchemas.branch_check;
    assert(dep.if.properties.branch_check.const&&dep.then.properties.robust.const);
    eq(dep.then.required,['robust']);eq(dep.then.properties.stacks.minItems,3);
    eq(s.dependentRequired.branch_check,['robust']);eq(resolve(s.properties.branch_check),branch);
    eq(q.dependentSchemas.training_seed.required,['adaptive']);
    assert(q.dependentSchemas.training_seed.properties.adaptive.const);
    eq(resolve(s.properties.adaptive),adaptive);eq(s.properties.adaptive_error.type,'string');
    assert(!s.required.includes('adaptive')&&!s.required.includes('adaptive_error'));
  }
  for(const name of ['Review','PreflopDrill','AdaptivePreflop']) {
    const seed=props(name).training_seed;
    eq([seed.type,seed.minimum,seed.maximum,seed.default],['integer',0,Number.MAX_SAFE_INTEGER,undefined]);
  }
  full(adaptive,['policy_source']);full(schemas.PreflopRangeEvaluation,['policy_source']);
  const a=adaptive.properties,action=schemas.AdaptiveAction;
  full(action);full(schemas.AdaptiveClass);
  eq(a.method.const,'preflop_mccfr');eq(a.policy_source.const,'library');
  within(a.table,169,169);within(a.representative_indices,2,32);
  eq(resolve(props('PreflopRangeEvaluation').representative_indices),a.representative_indices);
  eq(resolve(a.table.items),schemas.AdaptiveClass);eq(resolve(a.actions.items),action);
  same(action.required,[...schemas.ReviewEstimate.required,'frequency','all_fold_frequency','breakdown','switch_to']);
  const trace=action.properties.breakdown,out=trace.properties.outcomes;
  full(trace);full(out.items);within(out,4,4);
  const kinds=['fold','uncontested','runout','postflop'];
  eq(out.items.properties.kind.enum,kinds);eq(out.allOf[0].prefixItems.map(x=>x.properties.kind.const),kinds);
  eq(out.items.then.properties.ev,{type:'null'});eq(out.items.else.properties.ev,{type:'number'});
  for(const field of ['opponent_jams','decisions','untrained']) {
    eq(trace.properties[field].minimum,0);
    eq(action.then.properties.breakdown.properties[field].const,0);
  }
}
function dispatch() {
  const engine=read('crates/strategy-engine/src/lib.rs').split('#[cfg(test)]')[0];
  const kinds=[...engine.matchAll(/^\s*"(\w+)"\s*=>/gm)].map(m=>m[1]);
  const mapping=study['x-study-schemas'];
  same(kinds,Object.keys(mapping));same(kinds,study.parameters[0].schema.enum);same(kinds,Object.keys(examples));
  same(request('/study/{kind}').schema.anyOf.map(x=>x.$ref),Object.values(mapping).map(x=>x.request.$ref));
  same(response('/study/{kind}').oneOf.map(x=>x.$ref),Object.values(mapping).map(x=>x.response.$ref));
  for(const [kind,name] of [['preflop_drill','PreflopDrill'],['hu_jam','HuJam']]) {
    eq(resolve(mapping[kind].request),schemas[name]);eq(resolve(mapping[kind].response),schemas[name+'Result']);
    same(schemas[name].oneOf.flatMap(x=>x.required),['buy_in','stacks']);
    eq(examples[kind].value,JSON.parse(read('sdk/examples/'+kind.replace('_','-')+'.json')));
  }
  for(const k of ['shove','call']) {
    const rows=props('HuJamResult')[k];
    within(rows,169,169);eq(resolve(rows.items),schemas.HuJamRow);
  }
  eq(examples.book_meta.value,{});
  within(schemas.BookFlop,3,3);eq(schemas.BookReach.maxItems,1176);eq(props('BookResult').table.minItems,169);
  contains(schemas.BookResult.required,'projection actors actions legal');
  eq(props('Suggest').use_book.default,false);eq(props('Suggest').conditioned.default,false);
  same(schemas.Suggest.not.required,['use_book','job']);
  contains(Object.keys(props('Advice')),'book_version book_action');
  const bots=JSON.parse(/const KINDS: .*? = (\[.*?\]);/.exec(read(arena+'src/room.rs'))[1]);
  assert(bots.includes('hybrid'));same(props('NewTable').bot_kind.enum,bots);
  same(props('Command').kind.enum,[...bots,null]);
  for(const name of ['Player','HandSeat'])same(props(name).kind.enum,['human',...bots]);
  for(const k of ['kind','baseline'])same(props('Match')[k].enum,bots.filter(x=>x!=='search'));
  const fields=props('Command');
  assert(fields.action.enum.includes('replace_bots')&&!('default' in fields.kind));
  for(const k of ['seat','kind','to'])assert(fields[k].type.includes('null'));
  const rules=Object.fromEntries(schemas.Command.allOf.map(x=>[x.if.properties.action.const,x.then]));
  eq(rules.add_bot.properties.kind.default,'steady');eq(rules.replace_bots.required,['buy_in']);
  eq(rules.replace_bots.properties.review.const,false);same(rules.replace_bots.properties.to.enum,[0,null]);
}
function tableContracts() {
  eq(resolve(request('/command').schema),schemas.Command);
  eq(resolve(response('/state',200,'get')),schemas.State);
  eq(resolve(paths['/ws'].get['x-server-message']),schemas.State);
  eq(resolve(props('State').top_up),schemas.TopUp);
  eq(resolve(props('State').next_hand),schemas.NextHand);
  same(schemas.NextHand.required,['deadline_ms','paused','can_pause']);
  contains(props('Command').action.enum,'pause_next resume_next');
  const setup=props('NewTable'),listing=props('Join').listing;
  eq(setup.solo.type,'boolean');
  eq([setup.listed.type,setup.listed.default],['boolean',false]);
  eq([listing.type,listing.pattern],['string','^[0-9a-f]{32}$']);
  eq(props('State').listed.type,'boolean');
  assert(!schemas.State.required.includes('listed'));
  eq(schemas.State.if.properties.mode.const,'cash');
  eq(schemas.State.then.required,['top_up']);
  eq(schemas.State.else.properties.top_up,false);
  full(schemas.TopUp);
  same(schemas.TopUp.required,['min','max','pending','after_hand','revision']);
  const top=props('TopUp'),cmd=props('Command');
  for(const k of ['min','pending'])same(top[k].type,['integer','null']);
  for(const k of ['min','max','pending'])eq([top[k].minimum,top[k].maximum],[1,1000000000]);
  eq(top.after_hand.type,'boolean');
  eq(schemas.TopUp.then.properties.pending.type,'null');
  for(const field of [cmd.rebuy_revision,top.revision])eq([field.type,field.minimum],['integer',0]);
  contains(cmd.action.enum,'reserve_rebuy rebuy');
  const rule=action=>schemas.Command.allOf.find(x=>x.if.properties.action.const===action);
  contains(cmd.action.enum,'set_listing');
  eq(cmd.listed.type,'boolean');
  eq(rule('set_listing').then.required,['listed']);
  eq(rule('rebuy').then.required,['buy_in']);
  const reserve=rule('reserve_rebuy');
  same(reserve.then.required,['buy_in','rebuy_revision']);
  eq([cmd.buy_in.minimum,reserve.else.properties.buy_in.minimum],[0,1]);
  eq(reserve.then.properties.review.const,false);
  eq(resolve(props('Hand').pre_action),schemas.PreAction);
  full(schemas.PreAction);
  same(schemas.PreAction.required,['check','call_add']);
  eq(props('PreAction').check.type,'boolean');
  const price=props('PreAction').call_add;
  eq([price.type,price.minimum],['integer',0]);
  eq(schemas.PreAction.if.properties.check.const,true);
  eq(schemas.PreAction.then.properties.call_add.const,0);
  eq(schemas.Hand.dependentSchemas.pre_action.properties.legal.type,'null');
}
function solver() {
  const s=props('Solve'),lib='/study/practice-library';
  same(s.backend.enum,['cpu','cuda','auto']);eq(s.backend.default,'cpu');
  eq(s.save_checkpoint.default,false);eq(s.large_tree.default,false);assert(!('high_memory' in s));
  eq(props('Job').checkpoint_bytes.maximum,10*1024**3);
  const health=response('/health',200,'get');
  assert(health.properties.high_memory.const);eq(health.dependentRequired.high_memory,['workstation']);
  contains(schemas.SolveResult.required,'gpu backend nodes gap');
  contains(schemas.Job.required,'checkpoint_ready checkpoint_bytes checkpoint_iteration resumed_from opened_at indexed_view view_index_bytes');
  for(const route of ['/jobs/resume','/jobs/checkpoint-info','/jobs/checkpoint-view','/jobs/checkpoint-open']) {
    const op=paths[route].post;
    eq(op['x-workstation-max-body-bytes'],3456*1024**2);eq(op['x-high-memory-max-body-bytes'],10*1024**3);
    eq(Object.keys(op.requestBody.content),[binary]);
    contains(Object.keys(op.responses),'400 408 413 422 429');
    for(const code of [400,408])eq(resolve(op.responses[code]).content[json].schema.$ref,'#/components/schemas/Error');
  }
  const opened=paths['/jobs/checkpoint-open'].post;
  eq(opened['x-roles'],paths['/jobs/checkpoint-view'].post['x-roles']);assert(opened.parameters[0].allowEmptyValue);
  same(resolve(response('/jobs/checkpoint-open',202)).required,['id','request','opened_at','goal_met']);
  eq(response('/jobs/resume',202),response('/jobs/{id}/resume',202));
  const [iters,backend]=paths['/jobs/resume'].post.parameters,body=request('/jobs/{id}/resume').schema;
  eq(body.required,['iterations']);eq(body.properties.backend,backend.schema);
  eq(resolve(backend.schema).enum,['cpu','cuda','auto']);
  eq([iters.name,iters.in,iters.required,iters.schema.maximum],['iterations','query',true,20000]);
  eq([backend.name,backend.in,Boolean(backend.required)],['backend','query',false]);
  eq(Object.keys(paths['/jobs/{id}/checkpoint'].get.responses[200].content),[binary]);
  for(const [route,req,res,code=200] of [['/jobs/{id}/practice','PracticeSave','PracticeEntry'],
    [lib+'/open','PracticeOpen','PracticeOpened',202],[lib+'/flop','PracticeFlop','PracticeFlopResult'],
    [lib+'/view','PracticeView','PracticeViewResult'],['/jobs/{id}/practice-index','PracticeIndex','PracticeIndexed']]) {
    eq(resolve(request(route).schema),schemas[req]);eq(resolve(response(route,code)),schemas[res]);
    contains(Object.keys(paths[route].post.responses),'403 404 422');
  }
  eq(resolve(response(lib,200,'get')),schemas.PracticeLibrary);
  eq(resolve(props('PracticeLibrary').entries.items),schemas.PracticeEntry);
  eq(schemas.PracticeLibrary.then.properties.entries.maxItems,0);
  for(const name of ['PracticeLibrary','PracticeEntry','PracticeSave','PracticeFlopResult','PracticeOpened','PracticeViewResult',
    'PracticeViewIO','PracticeIndex','PracticeIndexed','Sweep','PracticeSweep','SweepResult','SweepNode','SweepAction'])full(schemas[name]);
  same(schemas.PracticeEntry.required,'entry line board oop ip pot stack iterations bytes mean_gap_pct'.split(' '));
  const selector=schemas.PracticeOpen;
  eq(selector.required,['entry']);
  eq(selector.oneOf,[{required:['request'],properties:{line:false,runout:false}},{required:['line','runout'],properties:{request:false}}]);
  const cfg=resolve(selector.properties.request);
  eq(resolve(cfg),schemas.Solve);
  same(cfg.required,'export_runout large_tree save_checkpoint min_bet raises max_raises allow_all_in'.split(' '));
  for(const [field,x] of Object.entries({large_tree:true,save_checkpoint:true,bets:[50],raises:[],max_raises:0,allow_all_in:false}))
    eq(cfg.properties[field].const,x);
  eq(schemas.PracticeId.pattern,'^[0-9a-f]{32}$');
  const pattern=new RegExp(schemas.PracticeLine.pattern),line='b2-9-4-6-1-2-200-0-5-13-Js8h4c-rrbook-1-a';
  for(const suffix of ['','~m13.33,75.70.1.0','~m13...0.1!4...0.1!5...0.1'])assert(pattern.test(line+suffix));
  for(const bad of [line.replace('b2-','b1-'),line+'/path',line.replace('4c-','4x-')])assert(!pattern.test(bad));
  const view=props('PracticeView');
  for(const field of [view.runout,view.request.properties.export_runout,props('PracticeViewResult').request.properties.export_runout])within(field,1,2);
  for(const field of Object.values(props('PracticeViewIO')))eq([field.type,field.minimum],['integer',1]);
  for(const [source,req,res] of [['/study/practice-pack','PracticeSweep','PracticePackSweepResult'],
    [lib,'PracticeSweep','PracticeSweepResult'],['/jobs/{id}','Sweep','JobSweepResult']]) {
    const route=source+'/sweep',op=paths[route].post;
    eq(op['x-roles'],paths[source+'/view'].post['x-roles']);
    eq(resolve(request(route).schema),schemas[req]);eq(resolve(response(route)),schemas[res]);
    contains(Object.keys(op.responses),'404 409 422 429 500');assert(!op.responses[202]);
    eq(410 in op.responses,source!=='/study/practice-pack');
    eq(schemas[res].required.includes('io'),req==='PracticeSweep');eq(resolve(props(res).result),schemas.SweepResult);
  }
  eq(props('Sweep').runout.maxItems,1);within(props('Sweep').path,2,32);
  eq([props('Sweep').path.items.minimum,props('Sweep').path.items.maximum],[0,10]);
  eq(resolve(props('SweepNode').combos),props('Node').combos);
}
function offline() {
  references(spec);routes();serde();policy();dispatch();tableContracts();solver();
  console.log('PASS serde inputs, preflop policies, review, bot menus, checkpoint transport and practice contracts');
}
module.exports={offline};
async function liveTable({api,state,send}) {
  const config={name:'Dealer',capacity:3,bots:0,sb:2,bb:5,min_buy_in:100,max_buy_in:1500,buy_in:500};
  const dealer=await api('create',config);
  assert(!('listed' in await state(dealer)));
  await send(dealer,'set_listing',409,{listed:true});
  await api('join',{name:'Visitor',room:dealer.room,buy_in:500,listing:'0'.repeat(32)},null,403);
  const join=name=>api('join',{name,room:dealer.room,buy_in:500});
  const small=await join('Small'),big=await join('Big');
  const example=(seat,k,seq,status=200,args={})=>
    api('command',{...request('/command').examples[k].value,seq,...args},seat,status);
  const quote=(v,call_add,check)=>{
    eq(v.hand.legal,null);
    eq(v.hand.pre_action,{call_add,check});
    assert(v.replay.every(frame=>!('pre_action' in frame)));
  };
  const start=await send(dealer,'start');
  const {seq}=start;
  assert(start.hand.legal&&!('pre_action' in start.hand));
  eq(start.top_up,{min:501,max:1500,pending:null,after_hand:true,revision:0});
  quote(await state(small),3,false);
  quote(await state(big),0,true);
  await send(dealer,'reserve_rebuy',409,{seq,buy_in:800});
  await send(dealer,'reserve_rebuy',409,{seq,rebuy_revision:0});
  for(const buy_in of [0,500,1501])await example(dealer,'reserve',seq,409,{buy_in});
  await example(dealer,'rebuy',seq,409);
  for(const [k,pending,revision] of [['reserve',800,1],['change_reservation',900,2],['cancel_reservation',null,3]]) {
    const v=await example(dealer,k,seq);
    eq(v,{...start,top_up:{...start.top_up,pending,revision}});
    await example(dealer,k,seq,409);
    eq(await state(dealer),v);
  }
  const called=await send(dealer,'call');
  quote(called,0,false);
  await example(dealer,'reserve',seq,409,{rebuy_revision:3});
  const booked=await example(dealer,'reserve',called.seq,200,{rebuy_revision:3});
  eq(booked.top_up.pending,800);
  eq(booked.hand,called.hand);
  const own=await state(small);
  eq([own.top_up.pending,own.top_up.revision],[null,0]);
  assert(own.players.every(p=>!('top_up' in p)&&!('pending_rebuy' in p)&&!('rebuy_revision' in p)));
  await example(small,'reserve',called.seq,200,{buy_in:500});
  await send(small,'call');
  const flop=await send(big,'check');
  eq(flop.hand.street,'flop');
  quote(flop,0,true);
  await send(small,'raise_to',200,{to:20});
  quote(await state(dealer),20,false);
  await send(big,'fold');
  const end=await send(dealer,'fold');
  eq(end.hand.street,'finished');
  eq(end.next_hand.paused,false);
  eq(end.next_hand.can_pause,false);
  assert(Number.isSafeInteger(end.next_hand.deadline_ms));
  assert(!('pre_action' in end.hand));
  eq(end.hand.seats.map(s=>s.stack),[495,510,495]);
  eq(end.players.map(s=>s.stack),[800,510,495]);
  eq(end.top_up,{min:801,max:1500,pending:null,after_hand:false,revision:4});
  await example(dealer,'reserve',end.seq,409,{rebuy_revision:4,buy_in:900});
  const funded=await example(dealer,'rebuy',end.seq);
  eq(funded.hand,end.hand);
  eq(funded.next_hand,end.next_hand);
  eq([funded.seq,funded.players[0].stack,funded.top_up.min],[end.seq+1,1000,1001]);
  await send(dealer,'start');
  await send(small,'call');
  await send(big,'call');
  await send(dealer,'all_in');
  const short=await state(big);
  quote(short,490,false);
  eq(short.hand.pre_action.call_add,short.players[short.me].stack);
  await send(small,'fold');
  await send(big,'fold');
  const tournament=await api('create',{...config,mode:'tournament',min_buy_in:500,max_buy_in:500});
  await api('join',{name:'Opponent',room:tournament.room,buy_in:500});
  const opened=await send(tournament,'start');
  assert(!('top_up' in opened));
  await example(tournament,'reserve',opened.seq,409,{buy_in:500});
  console.log('PASS live per-seat action prices, cash reservations, cancellation, revisions and settlement');
}
async function live({api,state,send}) {
  eq(await api('openapi.json'),spec);
  await liveTable({api,state,send});
  for(const [kind,binding] of Object.entries(study['x-study-schemas'])) {
    const r=await api('study/'+kind,examples[kind].value),schema=resolve(binding.response);
    assert(schema.required.every(k=>k in r)&&Object.keys(r).every(k=>k in schema.properties));
    if(kind==='book') {
      eq(r.table.length,169);eq(r.actors,[0,1]);eq(r.position,2);eq(r.class,'AKo');
      same(Object.keys(r.projection),schemas.BookProjection.required);
      for(const row of r.table)near(sum(row.actions.map(x=>x.frequency)),1,1e-7);
    } else if(kind==='preflop_drill')same(Object.keys(r),['actors','position','choices','hero']);
    else if(kind==='hu_jam')assert(r.shove.length===169&&r.call.length===169);
  }
  await api('study/book_meta',{unknown:true},null,422);
  const input=examples.book_ranges.value,route='study/book_ranges',r=await api(route,input);
  eq(r.board,input.board);eq(r.version,(await api('study/book_meta',{})).version);
  eq(r.actors,[0,1,2,3,4,5,3]);eq([r.oop_seat,r.ip_seat,r.pot,r.stack,r.min_bet],[5,3,25,188,2]);
  assert(r.projection.exact&&!r.projections.length);
  for(const [hands,count,mass] of [[r.oop,593,61.5625],[r.ip,156,28.4306640625]]) {
    eq(hands.length,count);eq(sum(hands.map(x=>x.weight)),mass);
    const unique=new Set();
    for(const h of hands) {
      same(Object.keys(h),['combo','weight']);
      assert(h.weight>0&&h.weight<=1);
      assert.match(h.combo,new RegExp(schemas.Combo.pattern));
      const pair=[h.combo.slice(0,2),h.combo.slice(2)].sort();
      assert(pair[0]!==pair[1]&&!pair.some(c=>input.board.includes(c)));
      unique.add(pair.join(''));
    }
    eq(unique.size,count);
  }
  const custom={...input,players:2,history:[{action:'raise_to',to:6},{action:'raise_to',to:18},{action:'call'}]};
  const proj=await api(route,custom);
  eq(proj.projections,[{step:1,seat:0,to:6,projected_to:5},{step:2,seat:1,to:18,projected_to:19}]);
  eq([proj.pot,proj.stack],[36,182]);
  for(const bad of [{board:['As','As','8h']},{history:input.history.slice(0,-1)},{hero:'AdJc'},{...custom,buy_in:20}])
    await api(route,{...input,...bad},null,422);
  const seat=await api('create',{name:'Host',capacity:4,bots:3,sb:1,bb:2,ante:20,buy_in:20,
    min_buy_in:20,max_buy_in:400,rake_bps:10000,rake_cap:80});
  const start=await send(seat,'start');
  eq(start.players.map(x=>x.stack),[0,0,0,0]);
  const replace=(k,seq,status=200,overrides={})=>api('command',{...request('/command').examples[k].value,seq,...overrides},seat,status);
  const first=await replace('replace_one',start.seq);
  eq(first.seq,start.seq+1);eq(first.players.map(x=>x.stack),[0,0,150,0]);
  eq(first.players[2].kind,'hybrid');eq(first.hand,null);eq(first.replay,[]);
  await replace('replace_all',start.seq,409);
  for(const change of [{seat:2},{seat:0},{buy_in:0},{kind:'human'},{review:true},{to:1}])
    await replace('replace_all',first.seq,409,change);
  await send(seat,'replace_bots',409,{seq:first.seq});
  eq(await state(seat),first);
  const both=await replace('replace_all',first.seq);
  eq(both.seq,first.seq+1);
  eq(both.players,first.players.map((p,i)=>({...p,stack:[0,200,150,200][i]})));
  await replace('replace_all',both.seq,409,{seat:null,kind:null,to:null});
  eq(await state(seat),both);
  const cfg={name:'Host',capacity:9,bots:5,sb:2,bb:5,min_buy_in:100,buy_in:500,max_buy_in:1500};
  const hybrid=await api('create',{...cfg,bot_kind:'hybrid'}),added=await send(hybrid,'add_bot',200,{kind:'hybrid'});
  eq(added.players.slice(1).map(p=>p.kind),Array(6).fill('hybrid'));
  eq((await send(hybrid,'start')).hand.seats.slice(1).map(p=>p.kind),Array(6).fill('hybrid'));
  const automatic=await send(await api('create',cfg),'add_bot');
  eq(automatic.players.slice(1).map(p=>p.kind),['steady','tight','loose','steady','tight','steady']);
  const match=(players,kind,baseline)=>api('study/match',{players,kind,baseline,rounds:3,sb:2,bb:5,buy_in:500,seed:78});
  for(const baseline of ['steady','hybrid'])eq(await match(6,'hybrid',baseline),await match(6,'book',baseline));
  for(const n of [7,8,9]) {
    const m=await match(n,'book','hybrid');
    eq(m.positions.length,n);eq(m.hands,n*3);
  }
  console.log('PASS live API examples, book reach, bot replacement and hybrid match semantics');
}
async function main() {
  offline();
  if(process.argv.includes('--offline'))return;
  await run(live);
  if(!process.env.POKERLAB_URL)await require('./practice-validation.cjs').validate();
}
if(require.main===module)main();
