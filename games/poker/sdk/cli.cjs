#!/usr/bin/env node
'use strict';
const {parseArgs}=require('node:util');
const {readFileSync,writeFileSync,existsSync}=require('node:fs');
const {Client}=require('./client.cjs');
const {prepareReplay}=require('./replay.cjs');

const usage='node sdk/cli.cjs [--url ORIGIN] [--account FILE] [--seat FILE] OPERATION [FILE.json | ID]';
const actions=['login','logout','whoami','create','join','state','command','suggest','apply','decision-studies',
  'check-buy-in','review-replay','estimate','submit','wait','poll','cancel','pause','resume-job','checkpoint',
  'resume-checkpoint','view-job','sweep-job','practice-pack','practice-library','save-practice','delete-practice',
  'book-meta','preflop-library','solve-river','study','review','preflop-drill','hu-jam','range-equity','call-equity',
  'showdown','book','book-ranges','equity'];
const load=file=>JSON.parse(readFileSync(file,'utf8'));
const save=(file,data)=>writeFileSync(file,JSON.stringify(data)+'\n',{flag:'wx',mode:0o600});
async function execute(args){
  const {values:v,positionals:[op,a,b]}=parseArgs({args,allowPositionals:true,options:{
    url:{type:'string'},seat:{type:'string'},account:{type:'string'},help:{type:'boolean'},
    workstation:{type:'boolean'},'high-memory':{type:'boolean'}
  }});
  if(v.help||!op){console.log(usage+'\n'+actions.join(', '));return;}
  if(!actions.includes(op))throw Error(usage);
  const origin=new URL(v.url||'http://127.0.0.1:8787').origin;
  const reading=(file,create)=>{
    if(!file)return {};
    if(create){
      if(existsSync(file))throw Error('Choose a new credential file');
      return {};
    }
    const saved=load(file);
    if(saved.origin!==origin)throw Error('Credential belongs to another server');
    return saved;
  };
  const entering=['create','join'].includes(op);
  const account=reading(v.account,op==='login'),seat=reading(v.seat,entering);
  const client=new Client(v.url,{session:account.session,seat:seat.ticket,
    checkpointLimit:(v['high-memory']?10240:v.workstation?3456:64)*1024**2,timeout:v['high-memory']?420000:120000});
  if(op==='login'){
    if(!v.account||!process.env.POKERLAB_KEY_FILE)throw Error('Set POKERLAB_KEY_FILE and choose a new --account file');
    const reply=await client.login(a,readFileSync(process.env.POKERLAB_KEY_FILE,'utf8').trim());
    save(v.account,{origin,...client.accountTicket()});
    return reply;
  }
  if(entering){
    if(!v.seat)throw Error('Choose a new --seat file');
    const q=load(a);
    const ticket=op==='create'?await client.create(q):await client.join(q.room,q.name,q.buy_in,q.listing);
    save(v.seat,{origin,ticket});
    return {room:ticket.room};
  }
  switch(op){
    case 'whoami':return client.whoami();
    case 'logout':return client.logout();
    case 'state':return client.state();
    case 'command':{const {seq,action,...rest}=load(a);return client.command(seq,action,rest);}
    case 'suggest':{const {seq,decision_id,...rest}=load(a);return client.suggest(seq,decision_id,rest);}
    case 'apply':{const q=load(a);return client.apply(q.seq,q.decision_id);}
    case 'decision-studies':{const q=load(a);return client.studies(q.seq,q.jobs);}
    case 'check-buy-in':return client.checkBuyIn(load(a));
    case 'review-replay':return client.review(prepareReplay(load(a),Number(b)).request);
    case 'estimate':return client.estimate(load(a));
    case 'submit':return {id:await client.submit(load(a))};
    case 'checkpoint':return {bytes:await client.checkpointTo(a,b)};
    case 'resume-checkpoint':return client.resumeFile(a,Number(b));
    case 'resume-job':return client.resumeJob(a,Number(b));
    case 'poll':case 'wait':case 'cancel':case 'pause':return client[op](a);
    case 'view-job':return client.viewJob(a,b?b.split(','):[]);
    case 'sweep-job':{const q=load(b);return client.sweep(a,q.path,q.runout);}
    case 'practice-pack':case 'practice-library':return client.practice(op.slice(9),a,b?load(b):undefined);
    case 'save-practice':return client.savePractice(a,b);
    case 'delete-practice':return client.deletePractice(a);
    case 'solve-river':return client.solveRiver(load(a));
    case 'study':return client.study(a,load(b));
    default:{
      const kind=['range-equity','call-equity'].includes(op)?op:op.replaceAll('-','_');
      return client.study(kind,a?load(a):{});
    }
  }
}
if(require.main===module)execute(process.argv.slice(2)).then(result=>{
  if(result!==undefined)process.stdout.write(JSON.stringify(result,null,2)+'\n');
}).catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={execute};
