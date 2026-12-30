'use strict';
// node tests/room_upgrade.cjs OUTPUT.json OLD [NEXT ...] CURRENT
// Only synthetic loopback accounts. Keep all table data out of the report.
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const {isDeepStrictEqual} = require('node:util');
const {Server,withServer,TABLE} = require('./private-server.cjs');

const users=['alice','bob'];
const stakes=['sb','bb','ante'],rake=['rake_bps','rake_cap'];
const tables=[
  ['preflop',1,2,0,80,115,0,0],
  ['flop',2,5,1,325,210,375,2],
  ['turn',5,10,0,1000,875,425,5],
  ['river',7,13,2,1560,1190,550,8],
  ['finished',3,7,2,180,140,725,9],
].map(([street,sb,bb,ante,a,b,rake_bps,rake_cap])=>({street,sb,bb,ante,buy_ins:[a,b],rake_bps,rake_cap}));
function same(a,b,message) {
  // A generic assertion diff would reveal temporary seat tokens or hole cards.
  assert.ok(isDeepStrictEqual(a,b),message);
}

class Upgrade extends Server {
  prepare() {
    for(const name of users) this.provision('add',name);
    this.cleanEnv=Object.fromEntries(Object.entries(this.env).filter(([k])=>!k.startsWith('POKERLAB_')));
  }
  async start(program=this.binary) {
    this.binary=program;
    const usage=spawnSync(program,['--help'],{env:this.cleanEnv,encoding:'utf8',windowsHide:true,timeout:8000});
    if(usage.error) throw usage.error;
    const prefix=/Usage: (pokerlab|riverroom)\b/i.exec(usage.stdout+usage.stderr)?.[1].toUpperCase();
    assert.ok(prefix,'Unknown server binary');
    this.env={...this.cleanEnv,[prefix+'_ACCOUNTS']:this.accounts,
      [prefix+'_STATE']:this.state,[prefix+'_STATE_KEY_FILE']:this.keyfile};
    await super.start(program,undefined,prefix);
    const health=await this.api('health');
    assert.equal(health.status,'ok');
    this.version=health.version;
    const [major,minor]=this.version.split('.').map(Number);
    this.frameRake=major>0 || minor>=13;
  }
  async signIn() {
    this.sessions=await Promise.all(users.map(name=>this.login(name)));
  }
  async verifyLogout() {
    for(const [i,session] of this.sessions.entries()) {
      await this.api('state',null,session,this.open[0].tickets[i],401);
    }
  }
  seat(tickets,i,path='state',body=null,want=200) {
    return this.api(path,body,this.sessions[i],tickets[i],want);
  }
  async pair(tickets) {
    const states=await Promise.all(tickets.map((_,i)=>this.seat(tickets,i)));
    const hands=states.map(s=>s.hand);
    same(states[0].seq,states[1].seq,'Sequence mismatch');
    for(const k of ['board','actor','log']) same(hands[0][k],hands[1][k],'Public hand mismatch');
    const cards=[...hands[0].board];
    for(const [i,s] of states.entries()) {
      const hand=s.hand,own=hand.seats[i].cards;
      assert.ok(s.me===i && s.host===(i===0) && s.room===tickets[i].room);
      assert.equal(own.length,2);
      cards.push(...own);
      for(const frame of [hand,...s.replay]) {
        for(const k of stakes) same(frame[k],s[k],'Stakes changed');
        for(const k of rake) {
          if(this.frameRake) assert.ok(Number.isInteger(frame[k]) && frame[k]===s[k]);
          else assert.ok(!(k in frame));
        }
        if(frame.street!=='finished') assert.equal(frame.rake,0);
        if(frame.street!=='finished' || frame.seats.some(p=>p.state==='folded')) {
          same(frame.seats[1-i].cards,[],'Private hand leaked');
        }
        assert.equal(frame.seats[i].roster_index,i);
        same(frame.seats[i].cards,own,'Replay changed private cards');
      }
      assert.equal(hand.legal!==null,hand.actor===i);
      await this.api('state',null,this.sessions[1-i],tickets[i],401);
    }
    assert.equal(new Set(cards).size,cards.length,'Duplicate cards');
    return states;
  }
  expected(previous) {
    // Rake configuration was added in 0.13. Derive the fields from original
    // settings. Live decision deadlines and fee amounts must match exactly.
    if(!this.frameRake) return previous;
    return previous.map(s=>{
      const frame=f=>({rake_bps:s.rake_bps,rake_cap:s.rake_cap,...f});
      return {...s,hand:frame(s.hand),replay:s.replay.map(frame)};
    });
  }
  async restoreIntermission(table) {
    const expected=this.expected(table.views);
    if(expected[0].hand.street!=='finished')return;
    // These tables have two human seats. The first authenticated read must
    // show the saved result with no live countdown, even if one ran before
    // restart. The other seat's return arms a single fresh ten-second timer.
    const first=await this.seat(table.tickets,0);
    if(!('next_hand' in first)) {
      same(first,expected[0],'Settled replay changed on a legacy server');
      return;
    }
    const idle={deadline_ms:null,paused:false,can_pause:false};
    same(first,{...expected[0],next_hand:idle},'A restored table started before both seats returned');
    const funded=expected[0].players.every(p=>p.stack>0);
    const before=Date.now();
    const second=await this.seat(table.tickets,1);
    const deadline=second.next_hand?.deadline_ms;
    if(funded) {
      // Both clocks are local. Allow for coarse OS clock granularity.
      assert.ok(Number.isSafeInteger(deadline)&&deadline>=before+9950&&deadline<=Date.now()+10050,
        'A restored table needs a fresh ten-second deadline');
    } else {
      assert.equal(deadline,null);
    }
    const resumed=expected.map(s=>({...s,seq:s.seq+Number(funded),next_hand:{...idle,deadline_ms:deadline}}));
    same(second,resumed[1],'Second seat changed more than the intermission and sequence');
    same(await this.pair(table.tickets),resumed,'Restored seats did not converge on the same intermission');
    table.views=resumed;
  }
  async deal({street,buy_ins,...config},actions) {
    const settings={...TABLE,...config,capacity:2,buy_in:buy_ins[0],
      min_buy_in:config.bb*5,max_buy_in:config.bb*200};
    const host=await this.api('create',settings,this.sessions[0]);
    const guest=await this.api('join',{room:host.room,name:'Guest',buy_in:buy_ins[1]},this.sessions[1]);
    const tickets=[host,guest];
    const initial=await this.seat(tickets,0);
    let state=await this.seat(tickets,0,'command',{action:'start',seq:initial.seq});
    for(const k of [...stakes,...rake]) assert.equal(state[k],settings[k]);
    same(state.hand.seats.map(p=>p.stack+p.paid),buy_ins,'Opening stacks changed');
    for(const [action,to=0] of actions) {
      state=await this.seat(tickets,state.hand.actor,'command',{action,to,seq:state.seq});
    }
    const views=await this.pair(tickets);
    for(const {hand} of views) {
      assert.equal(hand.street,street);
      for(const k of stakes) assert.equal(hand[k],settings[k]);
    }
    return {tickets,views};
  }
  async settled() {
    const table=await this.deal(tables.at(-1),[
      ['raise_to',23],['call'],['raise_to',17],['raise_to',56],['call'],
      ['check'],['check'],['check'],['check'],
    ]);
    for(const {hand,replay} of table.views) {
      assert.equal(hand.pot,162);
      assert.equal(hand.rake,9);
      assert.equal(hand.payouts.reduce((n,p)=>n+p,0),153);
      same(new Set(replay.map(f=>f.street)),new Set(tables.map(t=>t.street)),'Missing street');
      assert.equal(replay.at(-1).rake,9);
      same(replay.at(-1).payouts,hand.payouts,'Payout mismatch');
    }
    return table;
  }
  async pending(index) {
    const actions=[['call'],...Array(5).fill(['check'])].slice(0,index*2);
    const {tickets,views}=await this.deal(tables[index],actions);
    const {seq,hand}=views[0],actor=hand.actor;
    assert.equal(hand.board.length,[0,3,4,5][index]);
    same(hand.seats.map(p=>p.stack+p.paid),tables[index].buy_ins,'Stacks changed');
    assert.equal(actor,index===0?0:1);
    const apply={seq,decision_id:'upgrade_'+index};
    const query={...apply,max_samples:16,budget_ms:1500,use_book:index%2===0};
    const advice=await this.seat(tickets,actor,'decisions',query);
    assert.ok(advice.source==='rollout' && advice.samples===16 && advice.version===this.version);
    assert.ok(advice.seq===seq && advice.decision_id===query.decision_id);
    const selected=advice.actions[advice.selected];
    for(const k of ['action','to']) assert.equal(advice[k],selected[k]);
    return {tickets,views,apply,query,advice,actor};
  }
  async verifyPending({tickets,actor,views,query,advice}) {
    same(await this.pair(tickets),this.expected(views),'Seat view changed before applying');
    await this.api('decisions',query,this.sessions[1-actor],tickets[actor],401);
    await this.seat(tickets,1-actor,'decisions',query,409);
    await this.seat(tickets,actor,'decisions',{...query,max_samples:17},409);
    same(await this.seat(tickets,actor,'decisions',query),advice,'Cached advice changed');
  }
  async rejectReplay({tickets,actor,apply,query,views}) {
    await this.seat(tickets,actor,'decisions/apply',apply,409);
    await this.seat(tickets,actor,'decisions',query,409);
    same(await this.pair(tickets),views,'Replay changed the table');
  }
  async applyOnce(table) {
    const {tickets,apply,advice,actor}=table;
    const before=table.views[actor],{hand}=before;
    const player=hand.seats[actor],move=advice.action;
    let text;
    if(['check','fold'].includes(move)) text=move+'s';
    else if(move==='call') text='calls '+hand.legal.call_add;
    else {
      assert.ok(['all_in','raise_to'].includes(move));
      const maximum=player.stack+player.bet;
      const total=move==='all_in'?maximum:advice.to;
      text=(hand.street==='preflop'?'raises to ':'bets ')+total+(total===maximum?' (all-in)':'');
    }
    await this.seat(tickets,1-actor,'decisions/apply',apply,409);
    const after=await this.seat(tickets,actor,'decisions/apply',apply);
    assert.equal(after.seq,before.seq+1);
    same(after.hand.log[hand.log.length],'Seat '+(actor+1)+' '+text,'Action differed from cached selection');
    table.views=await this.pair(tickets);
    same(table.views[actor],after,'Action response differs from table');
    await this.rejectReplay(table);
  }
  async waiting(added=false) {
    const state=await this.api('state',null,this.sessions[0],this.lobby);
    const expected=['human',...Array(7).fill('book')];
    if(added) expected.push('hybrid');
    assert.ok(state.hand===null && state.capacity===9);
    same(state.players.map(p=>p.kind),expected,'Waiting roster changed');
    await this.api('state',null,this.sessions[1],this.lobby,401);
    return state;
  }
  async stage() {
    assert.equal(fs.readdirSync(this.state).filter(f=>f.endsWith('.rr1')).length,6);
    same(await this.pair(this.finished.tickets),this.expected(this.finished.views),'Settled replay changed');
    for(const table of this.open) await this.verifyPending(table);
    return {
      version:this.version,sha256:createHash('sha256').update(fs.readFileSync(this.binary)).digest('hex'),
      preserved_seat_views:10,identical_cached_decisions:4,waiting_book_bots:7,
      replay_frames_per_seat:this.finished.views[0].replay.length,frame_rake_metadata:this.frameRake,
    };
  }
  async trial(next) {
    await this.signIn();
    this.open=[];
    for(let i=0;i<4;i++) this.open.push(await this.pending(i));
    this.finished=await this.settled();
    this.lobby=await this.api('create',{...TABLE,capacity:9,bots:7,bot_kind:'book'},this.sessions[0]);
    const roster=await this.waiting();
    const stages=[await this.stage()];
    for(const program of next) {
      await this.stop();
      await this.start(program);
      await this.verifyLogout();
      await this.signIn();
      same(await this.waiting(),roster,'Waiting room changed');
      await this.restoreIntermission(this.finished);
      stages.push({...await this.stage(),invalidated_sessions:2});
    }
    for(const table of this.open) await this.applyOnce(table);
    const finished=await this.pair(this.finished.tickets);
    assert.ok(finished.every(s=>s.next_hand?.deadline_ms),'Current server omitted the intermission');
    same(finished,this.expected(this.finished.views),'Other room changed after apply');
    const joined=await this.api('command',{seq:roster.seq,action:'add_bot',kind:'hybrid'},this.sessions[0],this.lobby);
    assert.equal(joined.seq,roster.seq+1);
    same(await this.waiting(true),joined,'Eighth bot missing');
    await this.stop();
    const old={...this.keys};
    for(const user of users) this.provision('rotate',user);
    await this.start();
    await this.verifyLogout();
    for(const username of users) await this.api('auth/session',{username,key:old[username]},null,null,401);
    await this.signIn();
    for(const table of this.open) {
      await this.restoreIntermission(table);
      await this.rejectReplay(table);
    }
    await this.restoreIntermission(this.finished);
    same(await this.pair(this.finished.tickets),this.finished.views,'Settled replay changed after rotation');
    const views=[this.finished,...this.open].flatMap(t=>t.views);
    const rearmed=views.filter(s=>s.next_hand?.deadline_ms!=null).length;
    same(await this.waiting(true),joined,'Hybrid roster changed');
    assert.equal(this.version,stages.at(-1).version);
    return {
      passed:true,platform:os.type()==='Windows_NT'?'Windows':os.type(),stages,forced_restarts:stages.length,
      rooms:6,seat_isolation:true,tables,settlement:{pot:162,rake:9,awarded:153},
      after_upgrade:{applied_once:4,rejected_immediate_replays:4,waiting_book_bots:7,waiting_hybrid_bots:1},
      after_rotation:{invalidated_sessions:2,rejected_old_login_keys:2,accepted_new_login_keys:2,
        rejected_replays:4,unchanged_seat_views:views.length-rearmed,
        rearmed_seat_views:rearmed,preserved_bot_roster:true},
    };
  }
}

(async()=>{
  const [out,...programs]=process.argv.slice(2);
  assert.ok(out && programs.length>=2,'Usage: node tests/room_upgrade.cjs OUTPUT.json OLD [NEXT ...] CURRENT');
  assert.ok(!fs.existsSync(out),'Use a new output path');
  const [first,...next]=programs.map(p=>fs.realpathSync(p));
  let report;
  await withServer(async s=>{report=await s.trial(next);},class extends Upgrade {binary=first;});
  fs.writeFileSync(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log('PASS room upgrades',report.stages.map(s=>s.version).join(' -> '));
})();
