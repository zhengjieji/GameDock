'use strict';

// Exercise the real administrator and encrypted room storage with disposable data.
// --compose only renders configuration. --isolated requires Linux, iproute2,
// util-linux, bubblewrap and a statically linked PokerLab binary.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Server,admin,scopedDir,withServer,ROOT,BIN,TABLE} = require('./private-server.cjs');

function compose() {
  const tmp = scopedDir('pokerlab-compose-');
  try {
    const env = {...process.env,ROOM_PRIVATE_DIR:tmp.dir.replaceAll('\\','/'),ROOM_USER:'test',
      ROOM_PASSWORD_HASH:'placeholder',ROOM_BIND:'127.0.0.1',POKERLAB_HOST:'127.0.0.1',POKERLAB_PORT:'18787',
      ROOM_HTTP_PORT:'18080',ROOM_HTTPS_PORT:'18443',ROOM_DOMAIN:'localhost',ROOM_UID:'1000',ROOM_GID:'1000'};
    function config(...files){
      const args = ['compose','--env-file',os.devNull,'-p','rr-check',
        ...files.flatMap(file=>['-f',path.join(ROOT,file)]),'config','--format','json'];
      return JSON.parse(execFileSync('docker',args,{env,windowsHide:true}));
    }
    assert.equal(config('compose.yaml').services.pokerlab.ports[0].host_ip,'127.0.0.1');
    const result = config('deploy/compose.yaml','deploy/secured.yaml');
    const {pokerlab:server,caddy:proxy} = result.services;
    assert.ok(!server.ports?.length && result.networks.table.internal);
    assert.deepEqual(Object.keys(server.networks),['table']);
    assert.deepEqual(Object.keys(proxy.networks).sort(),['edge','table']);
    assert.ok(proxy.ports.every(p=>p.host_ip==='127.0.0.1'));
    assert.deepEqual(proxy.ports.map(p=>String(p.published)).sort(),['18080','18443']);
    assert.equal(server.user,'1000:1000');
    assert.ok(server.read_only && server.security_opt.includes('no-new-privileges:true'));
    assert.deepEqual(server.cap_drop,['ALL']);
    const mounts = Object.fromEntries(server.volumes.map(v=>[v.target,v]));
    assert.deepEqual(Object.keys(mounts).sort(),['/run/pokerlab','/state']);
    assert.ok(mounts['/run/pokerlab'].read_only && !mounts['/state'].read_only);
    for(const [target,folder] of [['/run/pokerlab','server'],['/state','state']]){
      assert.equal(path.resolve(mounts[target].source),path.join(tmp.dir,folder));
      assert.ok(!mounts[target].bind.create_host_path);
    }
    assert.ok(proxy.volumes.every(v=>!v.source.includes(path.basename(tmp.dir))));
    assert.deepEqual(server.environment,{
      POKERLAB_ACCOUNTS:'/run/pokerlab/accounts.json',
      POKERLAB_STATE_KEY_FILE:'/run/pokerlab/state.key',
      POKERLAB_STATE:'/state',
    });
    console.log('PASS Compose rendered offline, loopback ports, internal backend, scoped mounts');
  } finally { tmp.cleanup(); }
}

class IsolatedServer extends Server {
  async start(){
    assert.ok(process.platform==='linux' && process.getuid()>0,'Use an unprivileged user on Linux');
    const root = path.join(this.base,'root');
    if(!fs.existsSync(root)){
      fs.mkdirSync(path.join(root,'run/pokerlab'),{recursive:true});
      fs.mkdirSync(path.join(root,'state'));
      fs.copyFileSync(BIN,path.join(root,'pokerlab'));
      fs.chmodSync(path.join(root,'pokerlab'),0o755);
    }
    await super.start('bwrap',[
      '--unshare-user','--die-with-parent','--cap-drop','ALL',
      '--ro-bind',root,'/','--ro-bind',path.dirname(this.env.POKERLAB_ACCOUNTS),'/run/pokerlab',
      '--bind',this.env.POKERLAB_STATE,'/state','--chdir','/','--clearenv',
      '--setenv','POKERLAB_ACCOUNTS','/run/pokerlab/accounts.json',
      '--setenv','POKERLAB_STATE_KEY_FILE','/run/pokerlab/state.key',
      '--setenv','POKERLAB_STATE','/state','--','/pokerlab','--bind','127.0.0.1:0',
    ]);
    let pid = this.child.pid;
    for(let i=0;i<3;i++){
      const children = fs.readFileSync('/proc/'+pid+'/task/'+pid+'/children','utf8').trim();
      if(!children)break;
      assert.match(children,/^\d+$/);
      pid = Number(children);
    }
    const read = name=>fs.readFileSync('/proc/'+pid+'/'+name,'utf8');
    const status = read('status');
    assert.match(status,/^CapEff:\s*0+$/m);
    assert.match(status,/^NoNewPrivs:\s*1$/m);
    assert.equal(Number(status.match(/^Uid:\s*\d+\s+(\d+)/m)[1]),process.getuid());
    assert.deepEqual(read('net/dev').trim().split('\n').slice(2).map(x=>x.split(':')[0].trim()),['lo']);
    const mounts = Object.fromEntries(read('mountinfo').trim().split('\n').map(line=>{
      const fields=line.split(' ');
      return [fields[4],fields[5].split(',')[0]];
    }));
    assert.deepEqual(mounts,{'/':'ro','/run/pokerlab':'ro','/state':'rw'});
  }
}

async function trial(s) {
  const archive = path.join(path.dirname(s.base),'cold');
  const backup = (action,dir,expect=0)=>admin(['backup','--dir',dir,action,archive],expect);
  const {version} = await s.api('health');
  const {alice,bob,a,b,state} = await s.game();
  const other = await s.api('create',TABLE,alice);
  const otherView = await s.api('state',null,alice,other);
  const command = {seq:state.seq,action:'raise_to',to:20};
  const raised = await s.api('command',command,alice,a);
  const guest = await s.api('state',null,bob,b);
  assert.match(backup('create',s.base,2).stderr,/in use/);
  assert.ok(!fs.existsSync(archive));
  await s.stop();
  // Actual authenticated bytes at the post-commit, pre-rename boundary.
  const saved = path.join(s.state,a.room+'.rr1');
  fs.renameSync(saved,saved+'.pending');
  backup('create',s.base);
  backup('create',s.base,2);
  backup('verify',s.base);
  const files = fs.readdirSync(archive);
  assert.deepEqual(files.sort(),['manifest.json',...fs.readdirSync(s.state).filter(f=>f.includes('.rr1'))].sort());
  const prior = s.keys.alice;
  s.provision('rotate','alice');
  const fresh = path.join(s.base,'new-private');
  fs.mkdirSync(fresh,{mode:0o700});
  fs.cpSync(path.join(s.base,'server'),path.join(fresh,'server'),{recursive:true});
  const key = path.join(fresh,'server/state.key');
  const restored = path.join(fresh,'state');
  fs.writeFileSync(key,'1'.repeat(64));
  backup('restore',fresh,2);
  assert.ok(!fs.existsSync(restored));
  fs.copyFileSync(s.keyfile,key);
  for(const name of files) {
    const file = path.join(archive,name);
    const data = fs.readFileSync(file);
    const altered = Buffer.from(data);
    altered[altered.length-1] ^= 1;
    fs.writeFileSync(file,altered);
    backup('restore',fresh,2);
    assert.ok(!fs.existsSync(restored));
    fs.writeFileSync(file,data);
  }
  const head = files.find(f=>f.endsWith('.head'));
  const removed = path.join(archive,head), missing = path.join(s.base,'missing');
  fs.renameSync(removed,missing);
  backup('verify',fresh,2);
  fs.renameSync(missing,removed);
  const damaged = path.join(s.base,'missing-key');
  fs.mkdirSync(path.join(damaged,'state'),{recursive:true,mode:0o700});
  fs.copyFileSync(removed,path.join(damaged,'state',head));
  const rejected = admin(['accounts','--dir',damaged,'add','test'],2);
  assert.match(rejected.stderr,/Missing state.key/);
  assert.ok(!fs.existsSync(path.join(damaged,'server/state.key')));
  backup('restore',fresh);
  backup('restore',fresh,2);
  assert.ok(!fs.existsSync(path.join(fresh,'admin')));
  s.use(fresh);
  await s.start();
  await s.api('state',null,alice,a,401);
  await s.api('auth/session',{username:'alice',key:prior},null,null,401);
  const first = await s.login('alice'), second = await s.login('bob');
  assert.deepEqual(await s.api('state',null,first,a),raised);
  assert.deepEqual(await s.api('state',null,first,other),otherView);
  assert.deepEqual(await s.api('state',null,second,b),guest);
  await s.api('state',null,second,a,401);
  await s.api('command',command,first,a,409);
  const flop = await s.api('command',{seq:raised.seq,action:'call'},second,b);
  assert.equal(raised.hand.pot,22);
  assert.equal(flop.hand.pot,40);
  assert.equal(flop.hand.street,'flop');
  await s.restart();
  assert.deepEqual(await s.api('state',null,await s.login('bob'),b),flop);
  backup('verify',fresh);
  console.log(JSON.stringify({version,binary:createHash('sha256').update(fs.readFileSync(BIN)).digest('hex'),
    isolated:s instanceof IsolatedServer,rooms:2,account_rotated:true,old_session:401,old_key:401,replay:409,
    restored_pot:raised.hand.pot,continued_pot:flop.hand.pot,second_restart:true}));
}

async function main() {
  const [mode,...rest]=process.argv.slice(2);
  if(rest.length || ![undefined,'--compose','--isolated','--inside'].includes(mode)) {
    throw Error('Usage: node deploy_recovery.cjs [--compose | --isolated]');
  }
  if(mode==='--compose')return compose();
  // Put both peers in the same loopback-only network. The server gets its
  // own read-only root and restricted capabilities inside that network.
  if(mode==='--isolated') {
    assert.ok(process.platform==='linux' && process.getuid()>0,'Use an unprivileged user on Linux');
    return execFileSync('unshare',['--user','--map-current-user','--keep-caps','--net','--mount','--fork',
      '--','sh','-ec','ip link set lo up; exec "$@"','pokerlab-isolated',process.execPath,__filename,'--inside'],
      {stdio:'inherit'});
  }
  if(mode==='--inside') {
    const uid=process.getuid();
    assert.ok(uid>0);
    assert.deepEqual(fs.readFileSync('/proc/self/uid_map','utf8').trim().split(/\s+/).map(Number),[uid,uid,1]);
    assert.deepEqual(Object.keys(os.networkInterfaces()),['lo']);
  }
  await withServer(trial,mode==='--inside'?IsolatedServer:Server);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
