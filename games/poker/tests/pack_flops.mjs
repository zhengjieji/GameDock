/** Independent reconstruction of the 120 bundled exercises and their HTTP views. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {withServer} from '../scripts/build_preflop_library.mjs';
import {asset,catalog,decodeQuality,digest,encode,encodeQuality,index,rawNumbers,PAIRED_SHA,INDEX_SHA} from '../scripts/curriculum.mjs';
import {BENCHMARKS,BOOK,BOARDS,PACK,bookQuery,definition} from '../scripts/practice_catalog.mjs';
import {api,LIB,scoring} from '../scripts/practice.mjs';

const endpoint='/api/study/practice-pack';
const eq=assert.deepEqual;
const sideNames=['oop','ip'];
const worst={};
const sum=values=>values.reduce((a,b)=>a+b,0);
function near(key,a,b){
  const d=Math.abs(a-b);
  assert(Number.isFinite(a) && Number.isFinite(b) && d<1e-8,key+' difference '+d);
  worst[key]=Math.max(worst[key]??0,d);
}
function card(c){
  assert(/^[2-9TJQKA][cdhs]$/.test(c));
  return 1n<<BigInt(4*'23456789TJQKA'.indexOf(c[0])+'cdhs'.indexOf(c[1]));
}
function mask(h){
  assert(h.length===4 && h.slice(0,2)!==h.slice(2));
  return card(h.slice(0,2))|card(h.slice(2));
}

function verify(ref,quality){
  const {request:q,result,paired,row:{info,spots}}=ref;
  eq(q.export_runout,[]);eq(result.export_runout,[]);
  assert(!result.root_only && !('river_quality' in result));
  for(const k of ['board','pot','stack']) eq(info[k],q[k]);
  for(const k of ['iterations','mean_gap_pct']) eq(info[k],result[k]);
  const {nodes}=result;
  assert(nodes.length===result.exported_nodes && nodes.length===spots.length && nodes.length<result.node_count);
  near('pot',result.oop_ev+result.ip_ev,q.pot);
  near('gap',result.mean_gap_pct,50*result.gap/q.pot);
  assert(q.board.length===3 && new Set(q.board).size===3);
  const dead=q.board.map(card).reduce((a,b)=>a|b);
  const mass={};
  for(const side of sideNames){
    const values=q[side].map(h=>[mask(h.combo),h.weight]);
    assert(info[side]===values.length && new Set(values.map(r=>r[0])).size===values.length);
    assert(values.every(([m,w])=>!(m&dead) && Number.isFinite(w) && w>0));
    mass[side]=values;
  }
  const pending=new Map([[0,{side:'oop',path:[],weights:mass,paid:{oop:0,ip:0},ev:result.oop_ev,rare:false}]]);
  const totals={bytes:info.bytes,nodes:nodes.length,hands:0,actions:0,edges:0,rare:0,eligible:0,scoreable:0,
    path_veto:0,unscored_nodes:0,graded:0,comparison:0,unreachable:0};
  let root;
  for(const [i,n] of nodes.entries()){
    const {side,path,weights,paid,ev,rare}=pending.get(i);
    pending.delete(i);
    const opp=side==='oop'?'ip':'oop';
    assert(n.id===i && n.actor===side && n.pot===q.pot+paid.oop+paid.ip);
    eq(n.board,q.board);
    let pairs=0;
    const legal=weights[side].map(([m,w])=>{
      let v=0;
      for(const [other,weight] of weights[opp]) if(!(m&other)){pairs++;v+=weight;}
      return w*v;
    });
    const z=sum(legal);
    if(!i){root=z;eq(pairs,result.pairs);}
    const rows=n.combos,labels=n.actions.map(a=>a.label);
    assert(z>0 && rows.length===legal.length && labels.length>=2 && labels.length===new Set(labels).size);
    let live=0,scoreable=0,gain=0;
    for(const [k,h] of rows.entries()){
      eq(h.combo,q[side][k].combo);
      const {strategy:p,action_ev:values,reach}=h,w=legal[k],response=quality[i].rows[k];
      assert(!h.locked && p.length===values.length && p.length===labels.length);
      assert(p.every(x=>Number.isFinite(x)&&x>=0&&x<=1+1e-12));
      near('strategy',sum(p),1);near('reach',reach,w/z);
      if(!w&&paired){
        assert(reach===0 && h.ev===null && values.every(v=>v===null) && response===null);
        totals.unreachable++;
        continue;
      }
      assert(w>0 && reach>0 && values.every(v=>Number.isFinite(v)&&v>=-q.stack-1e-8&&v<=q.pot+q.stack+1e-8));
      near('hand',h.ev,sum(p.map((f,j)=>f*values[j])));
      if(labels.includes('Fold')) near('fold',values[labels.indexOf('Fold')],-paid[side]);
      const [label,own,...br]=response;
      eq(label,h.combo);
      assert(Math.abs(own-weights[side][k][1]/mass[side][k][1])<1e-11);
      assert(br.length===values.length && br.every((x,j)=>x>=values[j]-1e-8 && x<=q.pot+q.stack+1e-8));
      gain+=reach*(Math.max(...br)-h.ev);
      live++;totals.hands++;totals.actions+=p.length;
      if(reach<=1e-8) totals.rare++;
      if(w/z<=1e-8) continue;
      totals.eligible++;
      const best=Math.max(...values),winner=values.indexOf(best);
      const conflict=p.some((f,j)=>f>=.01&&(best-values[j])/n.pot>.005);
      const good=!rare && !conflict && result.mean_gap_pct<=.5;
      if(good){
        if(own<1e-4) totals.path_veto++;
        else{scoreable++;totals.scoreable++;}
      }
      const chips=(.005+1e-12)*n.pot;
      const boundary=values.some((v,j)=>{
        const lo=Math.max(0,Math.max(...values.filter((_,l)=>l!==j))-br[j]);
        const hi=Math.max(0,Math.max(...br.filter((_,l)=>l!==j))-v);
        return lo<=chips && chips<hi;
      });
      const changed=br.some((v,j)=>v-values[j]>chips);
      const certified=br.every((v,j)=>j===winner || best>v+chips);
      const local=quality[i].oop_gain+quality[i].ip_gain;
      if(good && own>=1e-4 && local<=2*chips && !boundary && (!changed||certified)) totals.graded++;
      else totals.comparison++;
    }
    assert(Math.abs(gain-quality[i][side+'_gain'])<1e-7);
    if(!scoreable) totals.unscored_nodes++;
    eq(spots[i],{id:i,actor:side,path,combos:live});
    near('node reach',sum(rows.map(h=>h.reach)),1);
    near(i?'edge':'root',sum(legal.map((w,j)=>w*rows[j].ev))/z,ev);
    for(const [j,a] of n.actions.entries()){
      eq(a.runouts,[]);
      const {child}=a;
      if(child===null) continue;
      assert(child>i && child<nodes.length && !pending.has(child));
      const edge=legal.map((w,k)=>w*rows[k].strategy[j]),total=sum(edge);
      assert(total>0);
      const utility=sum(edge.map((w,k)=>w*rows[k].action_ev[j]))/total;
      const next=weights[side].map(([m,w],k)=>[m,w*rows[k].strategy[j]]);
      pending.set(child,{side:opp,path:[...path,a.label],weights:{...weights,[side]:next},
        paid:{...paid,[side]:a.to},ev:q.pot-utility,rare:rare||total/z<1e-6});
      totals.edges++;
    }
    assert(z<=root+1e-7);
  }
  assert(!pending.size);
  eq(totals.eligible,totals.comparison+totals.graded);
  return totals;
}

const select=({entry,line})=>({entry,line,runout:[]});
function shape({request,result}){
  const {board,oop,ip,...settings}=request;
  return [settings,result.nodes.map(({board,combos,...node})=>node),result.node_count];
}
async function invalidRequests(url,entries){
  const bad=(data,status=422)=>api(url,endpoint+'/flop',data,[status]);
  const chosen=select(entries[0]);
  await bad({...chosen,entry:'0'.repeat(32)},404);
  await bad({...chosen,line:entries[1].line},409);
  await bad({...chosen,line:'x'.repeat(8192)},413);
  for(const patch of [{runout:['As']},{runout:null},{entry:1},{line:false},{source:'pack'},{request:{}}]) await bad({...chosen,...patch});
  for(const k of Object.keys(chosen)){
    const temp={...chosen};delete temp[k];await bad(temp);
  }
  await bad({entry:chosen.entry,request:{}});
  await api(url,LIB+'/flop',chosen,[403]);
  for(const item of [entries[0],entries.at(-1)]){
    const runout=[['Ac','Ad','Ah','As'].find(c=>!item.board.includes(c))];
    await api(url,endpoint+'/view',{...select(item),runout},[404]);
    await api(url,endpoint+'/view',select(item),[422]);
    await api(url,endpoint+'/view',{...select(item),runout,path:'other.zip'},[422]);
  }
  for(const [i,j] of [[0,40],[40,80],[80,40],[119,0]]){
    await bad({...select(entries[i]),line:entries[j].line},409);
    await bad({...select(entries[i]),runout:['4c']});
  }
}

function checkBlockers(requests){
  eq(requests.length,43);
  for(const side of sideNames){
    const weights=new Map();
    for(const q of requests) for(const {combo,weight} of q[side]){
      if(weights.has(combo)) eq(weights.get(combo),weight);
      weights.set(combo,weight);
    }
    const sorted=[...weights.keys()].sort((a,b)=>Number(mask(b)-mask(a)));
    for(const q of requests) eq(q[side].map(h=>h.combo),sorted.filter(h=>![h.slice(0,2),h.slice(2)].some(c=>q.board.includes(c))));
  }
}

async function pair(ref,report,reference,url){
  const {row:{info},name,raw,key,request:q,result:r}=ref;
  const {values,board,settings}=definition(name);
  const [n,a,b,sb,bb,buy,ante,,last]=values;
  eq(key,digest(info.line).slice(0,32));eq(q.board,board);eq(q.street_menus,settings);
  eq([q.pot,q.stack,q.min_bet],[n*ante+sb+bb+2*last,buy-ante-last,bb]);
  eq(shape(ref),reference);
  assert(r.algorithm==='dcfr' && ['cuda','cpu'].includes(r.backend) && r.lock_count===0 && r.stop_reason==='target');
  assert(r.iterations>0 && r.iterations<=650 && r.mean_gap_pct>=0 && r.mean_gap_pct<=.1);
  assert(r.gap>=0 && r.gap<=q.target_gap && q.target_gap===.002*q.pot);
  const {iterations,gap,mean_gap_pct}=r;
  eq(r.curve.at(-1),{iterations,gap,mean_gap_pct});
  for(const [i,s] of r.curve.entries()){
    eq(s.iterations,(i+1)*25);
    assert(s.gap>=0 && Math.abs(s.mean_gap_pct-50*s.gap/q.pot)<1e-9);
    eq(s.gap<=q.target_gap,i===r.curve.length-1);
  }
  if(r.backend==='cuda') assert(r.gpu.iterations===iterations && r.gpu.precision==='f64');
  if(url){
    const book=await api(url,'/api/study/book_ranges',bookQuery(values,board));
    eq([book.version,book.oop_seat,book.ip_seat],[BOOK,a,b]);
    for(const k of ['board','oop','ip','pot','stack','min_bet']) eq(q[k],book[k]);
  }
  eq(report.case,name);eq(report.sha256,digest(raw));
  for(const k of ['backend','iterations','mean_gap_pct']) eq(r[k],report[k]);
  eq(scoring(q,r,q.board),report.scoring);
}

const {values:args}=parseArgs({options:{offline:{type:'boolean'},directory:{type:'string'},
  'paired-directory':{type:'string'},report:{type:'string'},binary:{type:'string'}}});
const binary=args.binary??process.env.POKERLAB_BIN??'target/release/pokerlab';
const refs=[...catalog()];
const entries=refs.map(({row})=>({...row.info,source:'pack',spots:row.spots}));
const expected={enabled:true,entries};
const old=JSON.parse(readFileSync(new URL('practice-build-0380.json',BENCHMARKS)));
const report=JSON.parse(readFileSync(new URL('paired-flops-0480.json',BENCHMARKS)));
eq(report.book,BOOK);eq(report.boards,BOARDS);eq(report.count,80);eq(report.entries.length,80);
eq(report.sha256,PAIRED_SHA);eq(report.index_sha256,INDEX_SHA);
eq(report.bytes,asset('pairs.bin').length);
eq(report.max_mean_gap_pct,Math.max(...report.entries.map(r=>r.mean_gap_pct)));
assert(report.entries.every(r=>r.version===report.solver && r.binary_sha256===report.binary_sha256));
const byBoard=b=>[...b].sort().join('');
const newBoards=new Set(BOARDS.map(s=>byBoard(s.match(/../g))));
eq(newBoards.size,40);
assert(old.every(r=>!newBoards.has(byBoard(r.entry.board))));
const ranges={six:[],short:[]},shapes={};
const rows=[];
const normalized=createHash('sha256');
const previous=args.directory && index(args.directory);
const totals=(arr)=>Object.fromEntries(Object.keys(arr[0]).map(k=>[k,sum(arr.map(r=>r[k]))]));
function readFlop(url,i){
  return api(url,endpoint+'/flop',select(entries[i]),[200]);
}

async function audit(url){
  if(url){
    assert(!(await api(url,'/api/health')).workstation);
    eq(await api(url,LIB),{enabled:false,entries:[]});
    const books=await api(url,'/api/study/preflop_library',{});
    assert(!books.count && !books.entries.length);
    eq(await api(url,endpoint),expected);
    await invalidRequests(url,entries);
  }
  for(const [i,ref] of refs.entries()){
    const {key,request,result,row,raw,name}=ref;
    const quality=decodeQuality(result,ref.vectors);
    assert(encodeQuality(result,quality).equals(ref.vectors));
    if(url){
      const reply=await readFlop(url,i);
      eq(reply,{request:{...request,save_checkpoint:false},result:{...result,flop_quality:quality}},name);
    }
    rows.push(verify(ref,quality));
    const numbers=rawNumbers(raw);
    const nodesHash=digest(encode(numbers[2].nodes));
    const canonical=encode(numbers);
    if(i<40){
      const source=old[i];
      eq(source.case,name);
      eq(row.info,{...source.entry,bytes:raw.length});
      assert(raw.length>0 && raw.length<source.entry.bytes);
      eq(nodesHash,source.flop_sha256);
      eq(nodesHash,source.after[0].sha256);
      for(const [k,v] of Object.entries(source.saved_settings)) eq(request[k],v);
      normalized.update(canonical);
      if(previous){
        const record=previous.get(row.info.line);
        eq(record.info,source.entry);
        eq(record.flop.bytes,raw.length);
        eq(Buffer.from(record.flop.sha256).toString('hex'),row.sha256);
        assert(readFileSync(join(args.directory,key+'.flop')).equals(raw));
      }
      for(const group of Object.keys(ranges)){
        const sample=refs.find(r=>r.name.startsWith(group+'_'));
        if(row.info.line.replace(request.board.join(''),'*')===sample.row.info.line.replace(sample.request.board.join(''),'*')){
          shapes[group]??=shape(ref);
          ranges[group].push(request);
        }
      }
    }else{
      const meta=report.entries[i-40];
      const group=name.split('_')[0];
      eq(nodesHash,meta.nodes_sha256);
      await pair(ref,meta,shapes[group],url);
      ranges[group].push(request);
      assert(canonical.equals(raw),name);
      const folder=args['paired-directory'];
      if(folder){
        assert(readFileSync(join(folder,name+'.flop')).equals(raw));
        eq(JSON.parse(readFileSync(join(folder,name+'.json'))),meta);
      }
    }
  }
  if(url) eq(await api(url,endpoint),expected);
}
if(args.offline) await audit(null);
else{
  await withServer(binary,['--no-preflop-library'],audit);
  await withServer(binary,['--workstation','--practice-library','empty-library'],async url=>{
    const empty={enabled:true,entries:[]};
    eq(await api(url,LIB),empty);
    eq(await api(url,endpoint),expected);
    for(const i of [39,40,119]){
      await api(url,LIB+'/flop',select(entries[i]),[404]);
      const {request,result,vectors}=refs[i];
      eq(await readFlop(url,i),{request:{...request,save_checkpoint:false},result:{...result,flop_quality:decodeQuality(result,vectors)}});
    }
    eq(await api(url,LIB),empty);
  });
}
eq(normalized.digest('hex'),'a50b50e3eb8ea66be17cc5c35d5a77b5aeb4fa587cefdba1b79ad73f2088440b');
Object.values(ranges).forEach(checkBlockers);
const legacy=totals(rows.slice(0,40)),paired=totals(rows.slice(40));
for(const [field,v] of Object.entries({bytes:8295215,nodes:238,hands:39686,edges:198,actions:91394,
  rare:13,eligible:39673,scoreable:31898,path_veto:130,unscored_nodes:4})) eq(legacy[field],v,field);
assert(paired.nodes===560 && paired.edges===480);
const summary={cases:rows.length,http_cases:args.offline?0:rows.length,totals:totals(rows),legacy,paired,worst};
if(args.report){
  for(const input of [args.directory,args['paired-directory'],fileURLToPath(PACK)].filter(Boolean))
    assert(!resolve(args.report).startsWith(resolve(input)+sep));
  writeFileSync(args.report,JSON.stringify({...summary,entries:rows},null,2)+'\n',{flag:'wx'});
}
console.log(JSON.stringify(summary));
