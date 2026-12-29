/** Build a local practice library and verify every saved exercise after restart. */
import assert from 'node:assert/strict';
import {existsSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {parseArgs,isDeepStrictEqual} from 'node:util';
import {withServer} from './build_preflop_library.mjs';
import {CATALOG} from './practice_catalog.mjs';
import {LIB,api,elapsed,exercise,job,scoring} from './practice.mjs';
import {digest,encode} from './curriculum.mjs';

const eq=assert.deepEqual;
async function views(url,{path,result,request},grade=false){
  const refs=[],times=[],scores={};
  for(const runout of [[],['Ac'],['Ac','Kd']]){
    let view=result;
    if(runout.length){
      const start=performance.now(),response=await api(url,path+'/view',{runout});
      times.push(elapsed(start));
      eq(response.request.export_runout,runout);
      view=response.result;
      eq(view.iterations,result.iterations);
    }
    const {nodes}=view, board=[...request.board,...runout];
    assert(nodes.some(n=>isDeepStrictEqual(n.board,board)));
    for(const n of nodes){
      assert(n.board.length>=3 && n.board.length<=board.length && n.combos.length);
      eq(n.board,board.slice(0,n.board.length));
      for(const h of n.combos) assert(h.action_ev.length===n.actions.length && h.strategy.length===n.actions.length);
    }
    refs.push({nodes:nodes.length,combos:nodes.reduce((a,n)=>a+n.combos.length,0),sha256:digest(encode(nodes))});
    if(grade) scores[['flop','turn','river'][runout.length]]=scoring(request,view,board);
  }
  return {refs,times,scores};
}

const {values:args}=parseArgs({options:{
  binary:{type:'string'},directory:{type:'string'},report:{type:'string'},only:{type:'string',multiple:true},
  'high-memory':{type:'boolean'},legacy:{type:'boolean'},verify:{type:'boolean'}
}});
const folder=resolve(args.directory);
if(args.verify) assert(existsSync(join(folder,'practice.rri')));
const flags=[args['high-memory']?'--high-memory':'--workstation','--practice-library',folder];
const reports=[];
for(const name of args.only??Object.keys(CATALOG).slice(0,args.legacy?7:undefined)){
  assert(Object.hasOwn(CATALOG,name));
  const report={case:name};
  if(!args.verify) await withServer(args.binary,flags,async url=>{
    const {line,request}=await exercise(url,name);
    if(!args.legacy && name==='wide') request.target_gap=request.pot*.001;
    assert(!(await api(url,LIB)).entries.some(x=>x.line===line),'Exercise already exists, use --verify');
    let plan=await api(url,'/api/jobs/estimate',request);
    if(plan.complete && isDeepStrictEqual(plan.reasons,['work']) && plan.max_iterations>0){
      request.iterations=Math.min(request.iterations,plan.max_iterations);
      plan=await api(url,'/api/jobs/estimate',request);
    }
    assert(plan.complete && plan.fits,name+' exceeds workstation budget');
    let current=await job(url,request);
    const batches=[current.result.iterations];
    let solve_s=current.seconds;
    while(!args.legacy && current.result.mean_gap_pct>request.target_gap*50/request.pot && request.iterations<650){
      assert(current.result.iterations===request.iterations && plan.max_iterations>0);
      request.iterations=Math.min(650,request.iterations+plan.max_iterations);
      current=await job(url,request,{previous:current});
      solve_s+=current.seconds;
      batches.push(current.result.iterations);
    }
    if(!args.legacy) assert(current.result.gap<=request.target_gap);
    const {refs:before}=await views(url,current);
    const start=performance.now(),entry=await api(url,current.path+'/practice',{line});
    Object.assign(report,{entry,solve_s,save_s:elapsed(start),backend:current.result.backend,before,batches});
  });
  await withServer(args.binary,flags,async url=>{
    const {line,request}=await exercise(url,name);
    const matches=(await api(url,LIB)).entries.filter(e=>e.line===line);
    eq(matches.length,1);
    const [entry]=matches;
    if(!args.verify) eq(entry,report.entry);
    const selector={entry:entry.entry,line,runout:[]};
    const start=performance.now(),fast=await api(url,LIB+'/flop',selector,[200],args.verify);
    report.flop_available=!!fast;
    report.flop_s=fast?elapsed(start):null;
    report.flop_sha256=null;
    const current=await job(url,request,{saved:selector});
    const {result,request:saved}=current;
    for(const k of ['board','oop','ip','pot','stack','min_bet','bets','raises','max_raises','allow_all_in','large_tree',
      'export_runout','save_checkpoint']) eq(saved[k],request[k],k);
    eq(saved.street_menus??[],request.street_menus??[]);
    if(fast){
      eq(fast.request,saved);
      for(const k of ['iterations','node_count','oop_ev','ip_ev','gap','mean_gap_pct','nodes']) eq(fast.result[k],result[k],k);
      report.flop_sha256=digest(encode(fast.result.nodes));
    }
    for(const k of ['iterations','mean_gap_pct']) eq(entry[k],result[k]);
    for(const k of ['oop','ip']) eq(entry[k],request[k].length);
    for(const k of ['board','pot','stack']) eq(entry[k],request[k]);
    assert(Math.abs(entry.mean_gap_pct-50*result.gap/request.pot)<Math.max(1e-12,entry.mean_gap_pct*1e-9));
    const {refs:after,times,scores}=await views(url,current,true);
    if(!args.verify) eq(report.before,after);
    for(const score of Object.values(scores)) assert(score.scoreable>0);
    assert(scores.flop.default_pool.scoreable>0);
    const settings=['algorithm','backend','threads','iterations','target_gap','collect_curve'];
    Object.assign(report,{entry,open_s:current.seconds,turn_river_s:times,nodes:result.node_count,after,
      reopened_gap_pct:result.mean_gap_pct,saved_settings:Object.fromEntries(settings.filter(k=>k in saved).map(k=>[k,saved[k]])),
      scoring:scores,scoring_definition:'Node-hand coverage uses positive reach, action EV and gap checks. Flop pool uses path mass above 0.5%. Later streets use Ac and Ac Kd.'});
  });
  if(!args.legacy) assert(report.reopened_gap_pct<=(name==='wide'?.05:.1));
  reports.push(report);
  if(args.report) writeFileSync(args.report,JSON.stringify(reports,null,2)+'\n');
  console.log(name,report.entry.bytes,report.reopened_gap_pct);
}
