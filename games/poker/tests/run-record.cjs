'use strict';

const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {BIN,TABLE}=require('./private-server.cjs');

const hash=()=>createHash('sha256').update(fs.readFileSync(BIN)).digest('hex');
const now=()=>performance.now()/1000;
const round=(value,places=3)=>Number(value.toFixed(places));

function bytes(s){
  let total=0;
  for(const item of fs.readdirSync(s.state)){
    if(item.endsWith('.rr1'))total+=fs.statSync(path.join(s.state,item),{throwIfNoEntry:false})?.size||0;
  }
  return total;
}

function quantiles(values){
  const ordered=[...values].sort((a,b)=>a-b);
  return Object.fromEntries([50,95,99,100].map(percent=>[
    'p'+percent,round(ordered[Math.ceil(ordered.length*percent/100)-1]),
  ]));
}

function record(output,meta){
  const partial=path.join(path.dirname(output),'.'+path.basename(output)+'.'+process.pid+'.partial');
  fs.writeFileSync(partial,JSON.stringify(meta,null,2)+'\n',{flag:'wx'});
  fs.renameSync(partial,output);
}

async function setup(s,sessions){
  const host=await s.api('create',{...TABLE,capacity:2},sessions[0]);
  const guest=await s.api('join',{room:host.room,name:'Guest',buy_in:200},sessions[1]);
  return [host,guest];
}

function check(update){
  assert.equal(update.me,0);
  const h=update.hand;
  if(!h)return;
  const shown=h.street==='finished' && h.seats.every(p=>p.state!=='folded');
  for(const player of h.seats){
    if(player.roster_index!==0)assert.equal(player.cards.length,shown?2:0);
  }
}

async function play(s,view,seats,sessions,ws,meta,times,prefix){
  if(!view.hand || view.hand.street==='finished'){
    for(const [i,p] of view.players.entries()){
      if(p.stack<40)view=await s.api('command',{action:'rebuy',buy_in:200,seq:view.seq},sessions[i],seats[i]);
    }
    view=await s.api('command',{action:'start',seq:view.seq},sessions[0],seats[0]);
    meta.hands++;
  }
  const i=view.hand.seats[view.hand.actor].roster_index;
  const key={seq:view.seq,decision_id:prefix+view.seq};
  const query={...key,use_book:true,budget_ms:250,max_samples:96};
  const began=performance.now();
  const r=await s.api('decisions',query,sessions[i],seats[i]);
  times.push(performance.now()-began);
  assert.deepEqual(r,await s.api('decisions',query,sessions[i],seats[i]));
  meta.fallbacks+=Number(r.fallback);
  view=await s.api('decisions/apply',key,sessions[i],seats[i]);
  assert.equal(view.seq,key.seq+1);
  let next;
  do {
    next=await ws.recv(6000);
    check(next);
    meta.frames++;
  } while(next.seq<view.seq);
  assert.equal(next.seq,view.seq);
  meta.moves++;
  return view;
}

function verify(before,after){
  for(const key of ['players','seq','hand','room','me'])assert.deepEqual(before[key],after[key]);
}

module.exports={hash,now,round,bytes,quantiles,record,setup,check,play,verify};
