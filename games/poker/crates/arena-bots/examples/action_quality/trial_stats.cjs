'use strict';
// Arithmetic shared by the offline sizing reports. No server or RNG is used.
const fs=require('node:fs');
const path=require('node:path');
const {isDeepStrictEqual:equal,parseArgs}=require('node:util');
const {createHash}=require('node:crypto');

function check(ok,label) {
  if(!ok) throw Error('Inconsistent trial data in '+label);
}
function near(x,y,label,rel=1e-10,abs=1e-8) {
  check(Number.isFinite(x) && Number.isFinite(y)
    && Math.abs(x-y)<=Math.max(abs,rel*Math.max(Math.abs(x),Math.abs(y))),label+' ('+x+' vs '+y+')');
}
// Neumaier compensation keeps a small paired difference after cancellation.
function sum(rows,value=x=>x) {
  let total=0,error=0;
  for(const r of rows) {
    const x=Number(value(r)),next=total+x;
    error+=Math.abs(total)>=Math.abs(x)?(total-next)+x:(x-next)+total;
    total=next;
  }
  return total+error;
}
function read(dir,name) {
  const text=fs.readFileSync(path.join(dir,name+'.json'),'utf8').replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
  const data=JSON.parse(text,(k,v,context)=>
    k==='seed'||k==='training_seed'?BigInt(context.source):v);
  return {data,hash:createHash('sha256').update(text).digest('hex')};
}
function seed(seen,actual,expected) {
  check(actual===expected && !seen.has(actual),'repeated or incorrect seed');
  seen.add(actual);
}
const trials=196608;
function estimate(delta,paired_se) {
  check(Number.isFinite(delta) && Number.isFinite(paired_se),'invalid estimate');
  return {delta,paired_se,ci95:[delta-1.96*paired_se,delta+1.96*paired_se]};
}
// Independent replicates, including variation between replicates.
function pooled(parts,metrics) {
  const spots=sum(parts,p=>p.spots),out={spots};
  check(spots>1,'insufficient replicates');
  for(const key of metrics) {
    const mean=sum(parts,p=>p.spots*p[key].delta)/spots;
    const ss=sum(parts,p=>p.spots*((p.spots-1)*(p[key].paired_se??0)**2+(p[key].delta-mean)**2));
    out[key]=estimate(mean,Math.sqrt(ss/(spots*(spots-1))));
  }
  return out;
}
// For a ratio of sums the influence on each deal equals trigger ×
// (paired gain − pooled mean). Unchanged hands contribute zero.
function stratified(parts,metrics,perHand=false) {
  const spots=sum(parts,([p,n])=>perHand?n:p.spots),out={spots};
  check(spots>0 && parts.every(([p,n])=>n>1 && p.spots>=0 && p.spots<=n),'stratum size');
  for(const key of metrics) {
    const mean=sum(parts,([p])=>p.spots*p[key].delta)/spots;
    const variance=sum(parts,([p,n])=>{
      const r=p.spots,d=p[key].delta-(perHand?0:mean);
      return r*((r-1)*(p[key].paired_se??0)**2+(1-r/n)*d**2)*n/(n-1);
    });
    out[key]=estimate(mean,Math.sqrt(variance)/spots);
  }
  return out;
}
function main(collect,archived=false) {
  const {positionals,values}=parseArgs({options:{output:{type:'string'},version:{type:'string',default:'0150'}},
    allowPositionals:true});
  const {output,version}=values;
  check(positionals.length===1 || (archived && !positionals.length),'input directory');
  check(['0150','0151'].includes(version),'version');
  const dir=positionals[0]??path.resolve(__dirname,'../../../../docs/benchmarks');
  const report=collect(dir,version);
  const json=JSON.stringify(report,(k,v)=>{
    check((typeof v!=='number' || Number.isFinite(v)) && v!==undefined,k);
    return v;
  },2)+'\n';
  if(!output) return process.stdout.write(json);
  const basename=path.basename(output).toLowerCase();
  check(!/^(price|odds)-(holdout|replica)-/.test(basename),'protected input');
  check(!/^(price|odds)-summary-/.test(basename)||basename.endsWith('-'+version+'.json'),'different release');
  fs.writeFileSync(output,json,{flag:'wx'});
}
module.exports={check,near,equal,sum,read,seed,trials,pooled,stratified,main};
