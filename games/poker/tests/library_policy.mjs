/** Independent accounting checks shared by live policy and library comparisons. */
import assert from 'node:assert/strict';
import {expectedMenu,replay} from '../scripts/build_preflop_library.mjs';

const eq=assert.deepEqual;
const ranks=[...'AKQJT98765432'];
const classes=new Set(ranks.flatMap((a,i)=>ranks.slice(i).flatMap(b=>a===b?[a+b]:[a+b+'s',a+b+'o'])));
const sum=values=>values.reduce((a,b)=>a+b,0);
const near=(a,b)=>assert(Math.abs(a-b)<=Math.max(1e-7,Math.abs(a)*1e-9,Math.abs(b)*1e-9),a+' != '+b);
function heroClass(hero){
  const [a,b]=[hero[0],hero[2]].sort((a,b)=>ranks.indexOf(a)-ranks.indexOf(b));
  return a+b+(a===b?'':hero[1]===hero[3]?'s':'o');
}

function checkBreakdown({breakdown,ev:mean,se,action,all_fold_frequency},n){
  const {outcomes,opponent_jams,decisions,untrained}=breakdown;
  eq(Object.keys(breakdown).sort(),['decisions','opponent_jams','outcomes','untrained']);
  eq(outcomes.map(o=>o.kind),['fold','uncontested','runout','postflop']);
  let between=0;
  for(const row of outcomes){
    eq(Object.keys(row).sort(),['contribution','count','ev','kind']);
    const {count,ev,contribution}=row;
    assert(Number.isInteger(count)&&count>=0&&count<=n && Number.isFinite(contribution));
    if(!count){
      assert(ev===null && contribution===0);
      continue;
    }
    assert(Number.isFinite(ev));
    near(contribution,count*ev/n);
    const chips=contribution*n;
    assert(Math.abs(chips-Math.round(chips))<=Math.max(1e-7,4*Number.EPSILON*Math.abs(chips)));
    between+=count*(ev-mean)**2;
  }
  eq(sum(outcomes.map(o=>o.count)),n);
  near(sum(outcomes.map(o=>o.contribution)),mean);
  const variance=n*(n-1)*se**2;
  assert(between<=variance+1e-7*Math.max(1,variance));
  const [{count:folded},{count:won}]=outcomes;
  near(won/n,all_fold_frequency);
  assert([opponent_jams,decisions,untrained].every(v=>Number.isInteger(v)&&v>=0));
  assert(untrained<=decisions && opponent_jams+won<=Math.min(n,decisions));
  if(action==='fold') assert(folded===n && outcomes[0].ev===0 && decisions===0);
  if(action==='all_in') eq(folded,0);
  if(folded) assert(outcomes[0].ev<=0);
}

export function checkSwitches({actions,representative_indices:reps,samples:n}){
  const width=actions.length;
  assert(Number.isInteger(n) && n>=2 && width>=2 && width<=32);
  assert(reps.length===width && reps.every(i=>Number.isInteger(i) && i>=0 && i<width && reps[i]===i));
  for(const [i,row] of actions.entries()){
    checkBreakdown(row,n);
    eq(row.switch_to.length,width);
    eq(row.switch_to,actions[reps[i]].switch_to);
    for(const [j,flows] of row.switch_to.entries()){
      assert(flows.length>=1 && flows.length<=16);
      const seen=new Set();
      const counts=[[0,0,0,0],[0,0,0,0]],chips=[[0,0,0,0],[0,0,0,0]];
      for(const cell of flows){
        const [x,y,count,a,b]=cell;
        assert(cell.length===5 && cell.every(Number.isInteger));
        assert(x>=0 && x<4 && y>=0 && y<4 && count>0 && count<=n);
        assert(!seen.has(4*x+y));
        seen.add(4*x+y);
        if(reps[i]===reps[j]) assert(x===y && a===b);
        counts[0][x]+=count;
        counts[1][y]+=count;
        chips[0][x]+=a;
        chips[1][y]+=b;
      }
      eq(flows.map(([x,y,c,a,b])=>[y,x,c,b,a]).sort(),[...actions[j].switch_to[i]].sort());
      for(const [axis,source] of [row,actions[j]].entries()){
        eq(sum(counts[axis]),n);
        for(const [k,o] of source.breakdown.outcomes.entries()){
          eq(counts[axis][k],o.count);
          assert(chips[axis][k]===Math.round(o.contribution*n) && chips[axis][k]===Math.round((o.ev||0)*o.count));
        }
        near(sum(chips[axis])/n,source.ev);
      }
    }
  }
}

export function checkPolicy(q,model){
  const {actions,table,samples:n}=model;
  const {position:p}=replay(q);
  assert(model.method==='preflop_mccfr' && n===q.max_samples && model.seed===q.seed);
  eq(actions.map(({action,to})=>({action,to})),expectedMenu(q,p));
  eq(table.length,169);
  eq(new Set(table.map(r=>r.class)),classes);
  eq(sum(table.map(r=>r.visits)),model.train_samples);
  for(const {visits,frequencies} of table){
    assert(Number.isInteger(visits) && visits>=0);
    if(visits){
      assert(frequencies.length===actions.length && frequencies.every(v=>v>=0 && v<=1));
      near(sum(frequencies),1);
    }else eq(frequencies,[]);
  }
  const hero=table.find(r=>r.class===heroClass(q.hero));
  assert(hero.visits);
  eq(hero.frequencies,actions.map(r=>r.frequency));
  const stack=p.seats[p.actor].stack;
  const maxWin=sum(q.stacks??Array(q.players).fill(q.buy_in))-stack;
  const jam=p.seats.some(s=>s.state==='all_in');
  for(const [i,a] of actions.entries()){
    const {ev,se,all_fold_frequency:f}=a;
    assert(Number.isFinite(ev) && Number.isFinite(se) && se>=0 && ev>=-stack-1e-8 && ev<=maxWin+1e-8);
    assert(f>=0 && f<=1);
    near(n*f,Math.round(n*f));
    if(jam || a.action==='fold') assert(f===0);
    if(a.action==='fold') assert(ev===0 && se===0);
    for(const o of a.breakdown.outcomes) if(o.count) assert(o.ev>=-stack && o.ev<=maxWin);
    if(['all_in','raise_to'].includes(a.action) && f===1){near(ev,p.pot);near(se,0);}
    eq(a.difference_se.length,actions.length);
    eq(a.difference_loo.length,actions.length);
    for(const [j,b] of actions.entries()){
      const sigma=a.difference_se[j],[lo,hi]=a.difference_loo[j];
      assert(sigma===b.difference_se[i] && -hi===b.difference_loo[i][0] && -lo===b.difference_loo[i][1]);
      assert(sigma>=Math.abs(se-b.se)-1e-7 && sigma<=se+b.se+1e-7);
      assert(lo-1e-7<=ev-b.ev && ev-b.ev<=hi+1e-7);
      if(i===j) assert(sigma===0 && lo===0 && hi===0);
    }
  }
  checkSwitches(model);
}

export function checkRange(q,model,trained){
  const {table}=model;
  assert(model.method==='preflop_range' && model.samples_per_class===q.range_samples);
  eq(table.length,169);
  eq(new Set(table.map(r=>r.class)),classes);
  const lookup=new Map(trained.map(r=>[r.class,r]));
  near(sum(table.map(r=>r.reach)),1);
  const count=expectedMenu(q,replay(q).position).length;
  for(const r of table){
    const orig=lookup.get(r.class);
    eq(r.frequencies,orig.frequencies);
    eq(r.before_adjustment,orig.before_adjustment);
    assert([r.ev,r.se,r.difference_se,...r.difference_se].every(axis=>axis.length===count));
    near(r.mix_ev,sum(r.frequencies.map((p,i)=>p*r.ev[i])));
  }
  for(const k of ['ev','frequencies']) for(let i=0;i<count;i++)
    near(model[k][i],sum(table.map(r=>r.reach*r[k][i])));
  near(model.mix_ev,sum(table.map(r=>r.reach*r.mix_ev)));
}
