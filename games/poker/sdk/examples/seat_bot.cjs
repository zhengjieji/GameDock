'use strict';
const {Client}=require('../client.cjs');
function policy({hand:{legal},bb}){
  if(legal.check)return 'check';
  return legal.call_add<=bb?'call':'fold';
}
async function play(client){
  await client.create(require('./table.json'));
  await client.command((await client.state()).seq,'start');
  let last=-1;
  for await(const view of client.snapshots({signal:AbortSignal.timeout(30000)})){
    if(view.seq<=last)continue;
    last=view.seq;
    if(view.hand.street==='finished'){
      await client.command(view.seq,'leave');
      return view.hand.payouts;
    }
    if(view.hand.actor===view.me)await client.command(view.seq,policy(view));
  }
  throw Error('Connection closed before settlement');
}
if(require.main===module)play(new Client()).then(p=>console.log('Payouts',p));
module.exports={play};
