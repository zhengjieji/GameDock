// Node 20+. End-to-end loopback time, including client scheduling & JSON parsing.
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const http=require('node:http');
const {performance}=require('node:perf_hooks');
const assert=require('node:assert/strict');
const server=spawn(process.env.POKERLAB_BIN||('target/release/pokerlab'+(process.platform==='win32'?'.exe':'')),['--bind','127.0.0.1:0'],{windowsHide:true});
const clients=16, perClient=Number(process.argv[2]||6250);
const pool=new http.Agent({keepAlive:true,maxSockets:clients});
let url;
function send(path,body,auth) {
  const data=body?JSON.stringify(body):null;
  const headers={'Content-Type':'application/json'};
  if(auth)Object.assign(headers,{'X-Room':auth.room,'X-Token':auth.token});
  if(data)headers['Content-Length']=Buffer.byteLength(data);
  return new Promise((resolve,reject)=>{
    const r=http.request(url+'/api/'+path,{agent:pool,method:data?'POST':'GET',headers,timeout:5000},res=>{
      let raw='';res.setEncoding('utf8');res.on('data',s=>raw+=s);
      res.on('end',()=>{try{if(res.statusCode>=300)throw Error(raw);resolve(JSON.parse(raw));}catch(e){reject(e);}});
    });
    r.on('timeout',()=>r.destroy(Error('timeout')));r.on('error',reject);r.end(data);
  });
}
(async()=>{
  try{
    url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    const list=Array.from({length:clients},(_,i)=>i);
    const room=await Promise.all(list.map(i=>send('create',{name:'user',capacity:9,sb:1,bb:2,bots:[1,2,5,8][i%4],min_buy_in:100,max_buy_in:400,buy_in:200})));
    const {id}=await send('jobs',{board:['2c','5d','8s','Jh','Kc'],oop:['AsAd','7h6h'],ip:['QcQd'],pot:100,stack:150,bets:[50,100],raises:[100],max_raises:1,iterations:1200});
    const job='jobs/'+id;
    for(let k=0;k<100;k++) {
      const r=await send(job+'?summary=true');if(r.status==='done')break;
      await new Promise(r=>setTimeout(r,10));
    }
    const policy=()=>send(job+'/strategy',{node:0,combo:'AsAd'});
    const stats=async(mode)=>{
      const measurements=[];
      const start=performance.now();
      await Promise.all(list.map(async i=>{
        for(let j=0;j<perClient;j++){
          const t=performance.now();
          if(mode==='lookup'||(mode==='mixed' && (i+j)%2===1)) {
            const result=await policy();assert.equal(result.row.combo,'AsAd');
          } else {
            const result=await send('state',null,room[i]);assert.equal(result.room,room[i].room);
          }
          measurements.push(performance.now()-t);
        }
      }));
      const duration=performance.now()-start;
      measurements.sort((a,b)=>a-b);
      const p=k=>+measurements[Math.ceil(k*measurements.length)-1].toFixed(3);
      const report={mode,clients,n:measurements.length,requests_s:Math.round(measurements.length*1000/duration),p50_ms:p(.50),p95_ms:p(.95),p99_ms:p(.99),max_ms:p(1)};
      console.log(JSON.stringify(report));
      if(report.p95_ms>20||report.p99_ms>50) process.exitCode=1;
    };
    await Promise.all(list.map(policy));
    for(const mode of ['lookup','mixed'])await stats(mode);
  }finally{pool.destroy();server.kill();}
})().catch(err=>{console.error(err);process.exitCode=1;});
