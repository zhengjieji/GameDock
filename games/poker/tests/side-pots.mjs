import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {five} from '../scripts/practice.mjs';

function report(test,label) {
  const output=execFileSync('cargo',['test','--release','--locked','--offline','-p','arena-bots','--lib',test,'--','--ignored','--nocapture'],
    {encoding:'utf8',windowsHide:true,maxBuffer:64<<20});
  return output.split(/\r?\n/).filter(s=>s.startsWith(label+' ')).map(s=>JSON.parse(s.slice(label.length+1)));
}
const load=name=>JSON.parse(readFileSync('docs/benchmarks/'+name+'.json','utf8'));
const near=(x,y,e=1e-10)=>assert(Math.abs(x-y)<e,'Share mismatch '+x+' vs '+y);
const deck=[...'23456789TJQKA'].flatMap(r=>[...'cdhs'].map(s=>r+s));
function ranking(board){
  const table=[];
  for(let a=0;a<52;a++)for(let b=a+1;b<52;b++){
    if(board.includes(a)||board.includes(b))continue;
    const cards=[...board,a,b].map(x=>deck[x]);
    let best=0;
    for(let i=0;i<7;i++)for(let j=i+1;j<7;j++)best=Math.max(best,five(cards.filter((_,k)=>k!==i&&k!==j)));
    table.push({a,b,best});
  }
  assert.equal(table.length,1081);
  return table;
}
function pairShare(hand,table,direct){
  const wins=Array(52).fill(0),ties=[...wins],rivals=[];
  for(const q of table){
    if(q.a===hand.a||q.a===hand.b||q.b===hand.a||q.b===hand.b)continue;
    if(direct)rivals.push(q);
    if(q.best>hand.best)continue;
    const count=q.best===hand.best?ties:wins;
    count[q.a]++; count[q.b]++;
  }
  const dot=(x,y)=>x.reduce((n,v,i)=>n+v*y[i],0);
  const w=wins.reduce((n,v)=>n+v,0)/2,t=ties.reduce((n,v)=>n+v,0)/2;
  const ww=w*(w+1)-dot(wins,wins),tt=t*(t+1)-dot(ties,ties),wt=w*t-dot(wins,ties);
  const main=(3*(ww+wt)+tt)/(3*990*903),side=(2*w+t)/(2*990);
  const ev=60*main+360*side-160;
  if(direct){
    let n=0,pay=0;
    for(const x of rivals)for(const y of rivals){
      if(x.a===y.a||x.a===y.b||x.b===y.a||x.b===y.b)continue;
      n++;pay+=x.best<hand.best?360:x.best===hand.best?180:0;
      if(x.best<=hand.best&&y.best<=hand.best)pay+=60/(1+(x.best===hand.best)+(y.best===hand.best));
    }
    assert.equal(n,990*903);near(pay/n-160,ev);
  }
  return {ev,main,side};
}
// Count disjoint rival hands independently by grouping interchangeable cards.
// Fractional shares and actual odd-chip awards differ when callers tie.
function many(hand,table) {
  const colors=Array.from({length:52},()=>[]),cards=new Set();
  for(const {a,b,best} of table)if(![a,b].includes(hand.a)&&![a,b].includes(hand.b)){
    cards.add(a);cards.add(b);colors[a][b]=colors[b][a]=Math.sign(hand.best-best);
  }
  const groups=[];
  for(const a of cards){
    const g=groups.find(([b])=>[...cards].every(c=>c===a||c===b||colors[a][c]===colors[b][c]));
    if(g)g.push(a);else groups.push([a]);
  }
  assert(groups.length<=5);
  const pairs=[];
  for(const [i,x] of groups.entries())for(const [j,y] of groups.entries()){
    if(j>i)break;
    const result=colors[x[0]][y[i===j?1:0]];
    if(result>=0)pairs.push([i,j,result===0?1:0]);
  }
  const memo=new Map(),choose2=n=>n*(n-1)/2;
  function count(left,k){
    if(k===0)return [1];
    const key=left.join(',');
    if(memo.has(key))return memo.get(key);
    const vector=Array(k+1).fill(0);
    for(const [i,j,t] of pairs){
      const n=i===j?choose2(left[i]):left[i]*left[j];
      if(!n)continue;
      const next=[...left]; next[i]--;next[j]--;
      count(next,k-1).forEach((v,l)=>vector[l+t]+=v*n);
    }
    memo.set(key,vector);return vector;
  }
  let total=1;
  const output=[null];
  for(let k=1;k<=8;k++){
    memo.clear();
    total*=choose2(47-2*k);
    const ways=count(groups.map(g=>g.length),k);
    const expected=calc=>ways.reduce((m,v,t)=>m+v*calc(t)/total,0);
    const chips=(pot,t,j)=>Math.floor(pot/(t+1))+(j<pot%(t+1)?1:0);
    output.push({share:expected(t=>1/(1+t)),side:expected(t=>chips((k+1)*60,t,t)),
      main:expected(t=>(chips((k+1)*20,t,t)*(k-t)+chips((k+1)*20,t,t-1)*t)/k)});
  }
  return output;
}
const multi=load('multi-layers-0410'),river=load('river-matching-0420');
const layers=report('report_multi_layers','MULTI_LAYERS');
const field=report('report_split_river_fields','RIVER_MATCH');
assert.equal(layers.length,3);assert.equal(field.length,36);
let comparisons=0,changed=0,actions=0;
for(const [i,c] of river.direct_ordered_deals.entries()){
  const board=c.board.split(' ').map(b=>deck.indexOf(b)),table=ranking(board);
  const listed=new Set(c.holes);
  const exact=table.map(h=>pairShare(h,table,deck[h.a]==='3h'&&deck[h.b]==='Ac'));
  if(i<3){
    const record=layers[i];
    assert.deepEqual(record.board,board);assert.equal(record.rows.length,1081);
    assert.equal(record.repeats,64);
    const totals=[0,0],sq=[0,0],regret=[0,0];
    record.rows.forEach(([hole,a,b,ev],j)=>{
      assert.deepEqual(hole,[table[j].a,table[j].b]);near(ev,exact[j].ev);
      [a,b].forEach(([s,r,calls],k)=>{
        assert(calls>=0&&calls<=64);
        totals[k]+=calls;
        sq[k]+=r/36-2*ev*s/6+64*ev*ev;
        regret[k]+=(ev>0?64-calls:calls)*Math.abs(ev);
      });
    });
    ['flat','layered'].forEach((kind,k)=>{
      const target=multi.cases[i][kind],n=1081*64;
      assert.equal(totals[k],target.policy_calls);
      near(Math.sqrt(sq[k]/n),target.probe_rmse_chips,5.1e-7);
      near(regret[k]/n,target.policy_regret_chips,5.1e-7);
    });
  }
  const last=exact.map(x=>x.main);
  const ordered=table.map(h=>listed.has(deck[h.a]+' '+deck[h.b])?many(h,table):null);
  for(let k=3;k<=8;k++){
    const rec=field[i*6+k-3];
    assert.deepEqual(rec.board,board);assert.equal(rec.opponents,k);
    assert.equal(rec.rows.length,1081);
    let total=0;
    rec.rows.forEach(([hole,old,updated,chips,call],j)=>{
      const h=table[j];assert.deepEqual(hole,[h.a,h.b]);
      if(ordered[j]){
        const v=ordered[j];
        near(v[2].share,exact[j].main);
        near(v[k].share,updated[0],1e-12);
        near(chips,v[k].main+v[k-1].side-60,1e-9);
        comparisons++;
      }
      total+=updated[0];
      near(updated[1],(k+1)*20*updated[0]+k*60*last[j]-60,1e-9);
      last[j]=updated[0];
      assert.equal(call,chips>=0);changed+=Number(old[2]!==call);actions++;
    });
    near(total/1081,1/(k+1),1e-12);
  }
}
assert.equal(actions,river.overall.decisions);
assert.equal(changed,river.overall.changed_final);
assert.equal(comparisons,river.direct_share_checks);
console.log('PASS layered pots, disjoint opponents and odd chips across',actions,'decisions');
