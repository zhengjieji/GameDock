'use strict';
const {setTimeout:sleep} = require('node:timers/promises');
const {once,on}=require('node:events');
const {open}=require('node:fs/promises');

class ApiError extends Error {
  constructor(status,body){
    super(body?.error||'PokerLab HTTP '+status);
    this.status=status;
  }
}
function id(value){
  if(typeof value!=='string'||!/^[a-f0-9]{32}$/.test(value))throw TypeError('Invalid identifier');
  return value;
}
function runout(cards){
  if(!Array.isArray(cards)||cards.length>2||cards.length!==new Set(cards).size||
    !cards.every(c=>typeof c==='string'&&/^[2-9TJQKA][cdhs]$/.test(c)))throw TypeError('Invalid runout');
  return cards;
}
function resume(iterations,backend){
  if(!Number.isInteger(iterations)||iterations<1||iterations>20000)throw RangeError('Expected total iterations in 1..20000');
  if(backend===undefined)return {iterations};
  if(!['cpu','cuda','auto'].includes(backend))throw TypeError('Unknown backend');
  return {iterations,backend};
}
class Client {
  #session;
  #seat;
  #gateway;
  #origin;
  #limit;
  constructor(origin='http://127.0.0.1:8787',{timeout=120000,authorization,session,seat,checkpointLimit=64*1024**2}={}){
    const u=new URL(origin);
    const local=['localhost','127.0.0.1','[::1]'].includes(u.hostname);
    if((u.protocol!=='https:' && !(local && u.protocol==='http:')) ||
      u.username || u.password || u.pathname!=='/' || u.search || u.hash)throw TypeError('Expected HTTPS or a loopback origin');
    this.#origin=u.origin;
    this.timeout=timeout;
    if(!Number.isSafeInteger(checkpointLimit)||checkpointLimit<1||checkpointLimit>10*1024**3)throw RangeError('Invalid checkpoint limit');
    this.#limit=checkpointLimit;
    this.#session=session;
    this.#gateway=authorization;
    this.#seat=seat&&{room:seat.room,token:seat.token};
  }
  ticket(){
    if(!this.#seat?.room || !this.#seat.token)throw Error('No active seat');
    return {...this.#seat};
  }
  async #call(method,path,payload,{seat=false,binary=false,destination,bytesToSend}={}){
    const headers={Accept:binary?'application/octet-stream':'application/json'};
    if(this.#session)headers['X-Session']=this.#session;
    if(this.#gateway)headers.Authorization=this.#gateway;
    if(seat){
      const {room,token}=this.ticket();
      Object.assign(headers,{'X-Room':room,'X-Token':token});
    }
    const streaming=bytesToSend!==undefined;
    const bytes=streaming||Buffer.isBuffer(payload);
    if(bytes){
      const length=bytesToSend??payload.length;
      if(length<1 || length>this.#limit)throw RangeError('Checkpoint size out of bounds');
      headers['Content-Length']=String(length);
    }
    if(payload!==undefined) headers['Content-Type']=bytes?'application/octet-stream':'application/json';
    const r=await fetch(this.#origin+'/api/'+path,{headers,method,redirect:'error',...(streaming?{duplex:'half'}:{}),
      signal:AbortSignal.timeout(this.timeout),body:bytes?payload:JSON.stringify(payload)});
    if(!r.ok)throw new ApiError(r.status,await r.json().catch(()=>null));
    if(binary){
      const declared=Number(r.headers.get('content-length')??-1);
      if(declared>this.#limit){await r.body.cancel();throw RangeError('Checkpoint too large');}
      const blocks=[];
      let length=0;
      for await(const block of r.body){
        length+=block.length;
        if(length>this.#limit)throw RangeError('Checkpoint too large');
        if(destination)await destination.writeFile(block);
        else blocks.push(block);
      }
      if(!length||(declared!==-1&&declared!==length))throw Error('Incomplete checkpoint');
      return destination?length:Buffer.concat(blocks);
    }
    return r.status===204?null:r.json();
  }
  async login(username,key){
    if(!/^[a-f0-9]{64}$/.test(key))throw TypeError('Invalid key');
    const {session,...user}=await this.#call('POST','auth/session',{username,key});
    if(!/^[a-f0-9]{64}$/.test(session))throw Error('Invalid session');
    this.#session=session;
    this.#seat=undefined;
    return user;
  }
  whoami(){return this.#call('GET','auth/session');}
  accountTicket(){
    if(!this.#session)throw Error('Sign in first');
    return {session:this.#session};
  }
  async logout(){await this.#call('DELETE','auth/session');this.#session=this.#seat=undefined;}
  async #enter(action,config){
    const {room,token}=await this.#call('POST',action,config);
    this.#seat={room,token};
    return this.ticket();
  }
  create(config){return this.#enter('create',config);}
  join(room,name,buy_in,listing){
    if(listing!==undefined)id(listing);
    return this.#enter('join',{room,name,buy_in,listing});
  }
  checkBuyIn(config){return this.#call('POST','buy-ins/check',config);}
  state(){return this.#call('GET','state',undefined,{seat:true});}
  async command(seq,action,fields={}){
    const result=await this.#call('POST','command',{...fields,seq,action},{seat:true});
    if(action==='leave')this.#seat=undefined;
    return result;
  }
  suggest(seq,decision_id,options={}){return this.#call('POST','decisions',{...options,seq,decision_id},{seat:true});}
  apply(seq,decision_id){return this.#call('POST','decisions/apply',{seq,decision_id},{seat:true});}
  studies(seq,jobs=[]){return this.#call('POST','decisions/studies',{seq,jobs},{seat:true});}
  async *snapshots({signal}={}){
    const ticket=this.ticket();
    if(this.#session)ticket.session=this.#session;
    const ws=new WebSocket(this.#origin.replace(/^http/,'ws')+'/api/ws',
      {headers:this.#gateway?{Authorization:this.#gateway}:{}});
    try{
      const opened=AbortSignal.timeout(this.timeout);
      await once(ws,'open',{signal:signal?AbortSignal.any([signal,opened]):opened});
      const queue=on(ws,'message',{signal,close:['close']});
      ws.send(JSON.stringify(ticket));
      for await(const [event] of queue){
        const view=JSON.parse(event.data);
        if(view.room!==ticket.room||!Number.isSafeInteger(view.seq))throw Error('Unexpected seat projection');
        yield view;
      }
    }finally{ws.close();}
  }
  solveRiver(q){return this.#call('POST','solve/river',q);}
  study(kind,config={}){
    if(!/^[a-z0-9_-]+$/.test(kind))throw TypeError('Invalid study type');
    return this.#call('POST','study/'+kind,config);
  }
  review(q){return this.study('review',q);}
  preflop(q){return this.study('preflop_drill',q);}
  estimate(q){return this.#call('POST','jobs/estimate',q);}
  async submit(q){return id((await this.#call('POST','jobs',q)).id);}
  poll(job,summary=false){return this.#call('GET','jobs/'+id(job)+(summary?'?summary=true':''));}
  async wait(job,{timeout=this.timeout,interval=100}={}){
    const deadline=Date.now()+timeout;
    do{
      const result=await this.poll(job);
      if(['done','error','cancelled'].includes(result.status))return result;
      await sleep(interval);
    }while(Date.now()<deadline);
    throw Error('Study still pending');
  }
  cancel(job){return this.#call('DELETE','jobs/'+id(job));}
  pause(job,pause=true){return this.#call('PATCH','jobs/'+id(job),{pause});}
  node(job,index){
    if(!Number.isSafeInteger(index)||index<0)throw RangeError('Invalid node');
    return this.#call('GET','jobs/'+id(job)+'/nodes/'+index);
  }
  strategy(job,node,combo,board){return this.#call('POST','jobs/'+id(job)+'/strategy',{node,combo,board});}
  checkpoint(job){return this.#call('GET','jobs/'+id(job)+'/checkpoint',undefined,{binary:true});}
  async checkpointTo(job,file){
    const route='jobs/'+id(job)+'/checkpoint';
    const out=await open(file,'wx',0o600);
    try {
      const size=await this.#call('GET',route,undefined,{binary:true,destination:out});
      await out.sync();
      return size;
    }catch(err){
      await out.close();
      await require('node:fs/promises').unlink(file);
      throw err;
    }finally{await out.close();}
  }
  async resumeFile(file,n,backend){
    const input=await open(file,'r');
    try {
      const stat=await input.stat();
      if(!stat.isFile() || !stat.size || stat.size>this.#limit)throw RangeError('Expected a bounded checkpoint file');
      const route='jobs/resume?'+new URLSearchParams(resume(n,backend));
      return await this.#call('POST',route,input.createReadStream({autoClose:false}),{bytesToSend:stat.size});
    }finally{await input.close();}
  }
  checkpointInfo(bytes){return this.#call('POST','jobs/checkpoint-info',Buffer.from(bytes));}
  viewCheckpoint(bytes,cards=[]){return this.#call('POST','jobs/checkpoint-view?runout='+runout(cards).join(','),Buffer.from(bytes));}
  openCheckpoint(bytes,cards){return this.#call('POST','jobs/checkpoint-open'+(cards?'?runout='+runout(cards).join(','):''),Buffer.from(bytes));}
  resumeCheckpoint(bytes,n,backend){return this.#call('POST','jobs/resume?'+new URLSearchParams(resume(n,backend)),Buffer.from(bytes));}
  resumeJob(job,n,{backend,target_gap}={}){return this.#call('POST','jobs/'+id(job)+'/resume',{...resume(n,backend),target_gap});}
  viewJob(job,cards=[]){return this.#call('POST','jobs/'+id(job)+'/view',{runout:runout(cards)});}
  sweep(job,path,cards=[]){return this.#call('POST','jobs/'+id(job)+'/sweep',{path,runout:runout(cards)});}
  practice(source='pack',action='',payload){
    if(!['pack','library'].includes(source)||!['','flop','open','view','sweep'].includes(action))throw TypeError('Invalid practice request');
    return this.#call(action?'POST':'GET','study/practice-'+source+(action?'/'+action:''),payload);
  }
  savePractice(job,line){return this.#call('POST','jobs/'+id(job)+'/practice',{line});}
  deletePractice(entry){return this.#call('DELETE','study/practice-library/'+id(entry));}
}
module.exports={Client,ApiError};
