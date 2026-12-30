'use strict';
// Reconstruct both seats' EV and unilateral improvements from the full deal matrix.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {run}=require('./service.cjs');
const {deck,deals,choose,indices,sum}=require('./equity-oracles.cjs');
const ranks=[...'AKQJT98765432'];
const labels=ranks.flatMap((a,i)=>ranks.map((b,j)=>i===j?a+b:i<j?a+b+'s':b+a+'o'));
const boards=choose(48,5),total=choose(52,2)*choose(50,2)*boards;
function label(a,b) {
  if(a[0]===b[0])return a[0]+b[0];
  if(ranks.indexOf(a[0])>ranks.indexOf(b[0]))return label(b,a);
  return a[0]+b[0]+(a[1]===b[1]?'s':'o');
}
function joint() {
  const combos=Array(169).fill(0),ways=indices(169).map(()=>Array(169).fill(0));
  const holes=Array.from(deals(deck,2),([a,b])=>{
    const id=labels.indexOf(label(a,b));
    combos[id]++;
    return {id,a,b};
  });
  assert.equal(holes.length,1326);
  for(const l of holes)for(const r of holes) {
    if(l.a!==r.a&&l.a!==r.b&&l.b!==r.a&&l.b!==r.b)ways[l.id][r.id]++;
  }
  assert.deepEqual([ways[0][14],ways[0][0],ways[13][13],ways[1][13]],[36,6,84,24]);
  const data=fs.readFileSync(path.join(__dirname,'../crates/strategy-engine/models/hu169-v1.bin'));
  assert.equal(data.toString('ascii',0,8),'RRHU169A');
  assert.equal(data.length,8+169**2*16);
  const read=(i,j,tie=0)=>Number(data.readBigUInt64LE(8+(i*169+j)*16+tie*8));
  let wins=0,ties=0;
  const matrix=ways.map((row,i)=>{
    assert.equal(sum(row),combos[i]*1225);
    return row.map((count,j)=>{
      const win=read(i,j),tie=read(i,j,1),loss=read(j,i),n=count*boards;
      assert.equal(count,ways[j][i]);
      assert.equal(win+loss+tie,n);
      assert.equal(tie,read(j,i,1));
      wins+=win;ties+=tie;
      return {n,win,tie,loss};
    });
  });
  assert.equal(2*wins+ties,total);
  return {combos,matrix};
}
function near(actual,expected,scale=1) {
  if(expected==null)return assert.equal(actual,null);
  assert(Number.isFinite(actual)&&Math.abs(actual-expected)<=2e-11*scale,actual+' vs '+expected);
}
function verify(q,r,{combos,matrix}) {
  const {sb,bb,ante=0,iterations=1500}=q,stacks=q.stacks??[q.buy_in,q.buy_in],depth=Math.min(...stacks);
  const small=sb+ante,big=bb+ante;
  assert.equal(r.method,'hu_jam_cfr_plus');assert.equal(r.counts_version,'RRHU169A');
  assert.deepEqual([r.sb,r.bb,r.ante,r.stacks,r.effective_stack,r.iterations],[sb,bb,ante,stacks,depth,iterations]);
  assert.equal(r.class,q.hero?label(q.hero.slice(0,2),q.hero.slice(2)):undefined);
  for(const rows of [r.shove,r.call]) {
    assert.deepEqual(rows.map(x=>x.class),labels);
    assert.deepEqual(rows.map(x=>x.combos),combos);
    assert(rows.every(x=>x.frequency>=0&&x.frequency<=1&&(iterations!==1||x.frequency===.5)));
  }
  const x=r.shove.map(a=>a.frequency),y=r.call.map(a=>a.frequency);
  const nets=[0,0],best=[0,0];
  let jams=0,called=0;
  for(const [i,row] of matrix.entries()) {
    const mass=sum(row.map(c=>c.n));
    const defend=sum(row.map((c,j)=>c.n*y[j])),face=sum(row.map((c,j)=>c.n*x[j]));
    const jam=sum(row.map((c,j)=>c.n*(1-y[j])*big+(c.win-c.loss)*depth*y[j]));
    const call=sum(row.map((c,j)=>(c.win-c.loss)*depth*x[j]));
    for(const [a,strategy,reach,ev] of [[r.shove[i],y,defend,jam/mass+small],[r.call[i],x,face,face?call/face+big:null]]) {
      const equity=sum(row.map((c,j)=>(c.win+c.tie/2)*strategy[j]));
      near(a.opponent_frequency,reach/mass);
      near(a.showdown_equity,reach?equity/reach:null);
      near(a.ev,ev,depth);
    }
    const foldSB=-small*mass,foldBB=-big*face,walk=small*(mass-face);
    nets[0]+=x[i]*jam+(1-x[i])*foldSB;
    nets[1]+=walk+y[i]*call+(1-y[i])*foldBB;
    best[0]+=Math.max(jam,foldSB);
    best[1]+=walk+Math.max(call,foldBB);
    jams+=x[i]*mass;called+=x[i]*defend;
  }
  const profile=nets.map(v=>v/total/bb),gains=best.map((v,i)=>v/total/bb-profile[i]),gap=sum(gains);
  const scale=Math.max(1,depth/bb);
  near(sum(profile),0,scale);
  assert(Math.min(...gains)>=-2e-11*scale);
  assert.equal(r.ev_bb.length,2);
  profile.forEach((v,i)=>near(r.ev_bb[i],v,scale));
  near(r.nash_conv_bb,gap,scale);
  near(r.exploitability_bb,gap/2,scale);
  near(r.shove_frequency,jams/total);
  near(r.call_frequency,called/jams);
  return gap;
}
async function validate({api}) {
  const model=joint(),post=(q,status)=>api('study/hu_jam',q,null,status);
  const base={sb:2,bb:5,ante:1,stacks:[51,64],hero:'KdAs'};
  const queries=[{...base,iterations:1},base,{...base,iterations:10000},
    {...base,stacks:[1082,51],hero:'KsAs',iterations:1500},
    {sb:4,bb:10,ante:2,buy_in:102,hero:'AsKs',iterations:1500},
    {sb:1,bb:2,buy_in:3,iterations:1500,hero:'AsAc'},
    {sb:3,bb:3,ante:2,stacks:[12,20],iterations:1500},
    {sb:7,bb:13,ante:2,stacks:[3250,5901],iterations:10000,hero:'7c2d'},
    {sb:5000000,bb:10000000,buy_in:1000000000,iterations:1500}];
  const results=[],gaps=[];
  for(const q of queries) {
    const r=await post(q);
    results.push(r);gaps.push(verify(q,r,model));
  }
  assert(gaps[0]>gaps[1]&&gaps[1]>gaps[2]&&gaps[2]>=0);
  let improved=0;
  for(const [i,input] of queries.entries()){
    if(input.iterations===1)continue;
    const q={...input,refine:true},r=await post(q),gap=verify(q,r,model);
    assert.equal(typeof r.refined,'boolean');
    if(r.refined){
      assert(Math.abs(gap)<1e-9&&gap<gaps[i]);
      improved++;
    }else{
      assert.deepEqual(r,{...results[i],refined:false});
    }
  }
  assert(improved>=3,'expected verified support solutions');
  for(const side of ['shove','call']) {
    assert.deepEqual(results[1][side],results[3][side]);
    results[1][side].forEach((x,i)=>{
      assert.equal(x.frequency,results[4][side][i].frequency);
      assert.equal(x.ev*2,results[4][side][i].ev);
    });
  }
  const bad=[{sb:0},{sb:3},{bb:0},{bb:-1},{ante:-1},{ante:18},{buy_in:null},{buy_in:1000000001},{buy_in:2},
    {buy_in:3.5},{stacks:[18,20]},{iterations:0},{iterations:10001},{iterations:true},{hero:null},
    {hero:'AsAs'},{hero:'Ks'},{hero:'1s9d'},{hero:'AsQx'},{players:3},{rake_bps:100},{seed:11},{board:['As','Ks','Qs']}]
    .map(change=>({sb:1,bb:2,buy_in:20,...change}));
  bad.push({sb:1,bb:2},...[null,[50],[100,50,40],[2,30],[30,2]].map(stacks=>({sb:1,bb:2,stacks})));
  for(const q of bad)assert((await post(q,422)).error);
  for(const i of [1,2])for(let n=0;n<5;n++)assert.deepEqual(await post(queries[i]),results[i]);
  console.log('PASS HU 169×169 model counts, 3042 strategy rows, 29 invalid requests and best-response gaps',gaps.slice(0,3));
}
module.exports={validate};
if(require.main===module)run(validate);
