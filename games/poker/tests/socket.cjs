'use strict';

// Node 24. Preserve frames emitted between asynchronous HTTP checks.
const assert = require('node:assert/strict');
async function connect(origin,headers={},ticket=null) {
  const ws=new WebSocket(origin.replace(/^http/,'ws')+'/api/ws',{headers});
  const queue=[];
  let pending;
  function push(data){
    if(!pending)return queue.push(data);
    const done=pending;
    pending=null;
    done(data);
  }
  ws.onmessage=event=>push(JSON.parse(event.data));
  ws.onclose=()=>push(null);
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{ws.close();reject(Error('Socket connection timeout'));},5000);
    ws.onopen=()=>{clearTimeout(timer);resolve();};
    ws.onerror=()=>{clearTimeout(timer);reject(Error('Socket connection rejected'));};
  });
  if(ticket)ws.send(JSON.stringify(ticket));
  return {
    close(){ws.close();},
    async recv(timeout=3000) {
      if(queue.length)return queue.shift();
      assert.ok(!pending,'Only one outstanding socket read is supported');
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{pending=null;reject(Error('Socket read timeout'));},timeout);
        pending=data=>{clearTimeout(timer);resolve(data);};
      });
    },
  };
}
module.exports={connect};
