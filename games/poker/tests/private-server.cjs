'use strict';

// Standalone account-mode tests use real disposable credentials, generated
// outside the source tree by the same administrator binary used in deployment.
const assert = require('node:assert/strict');
const {spawn, spawnSync} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');

const ROOT = path.resolve(__dirname, '..');
const EXE = process.platform === 'win32' ? '.exe' : '';
const BIN = path.resolve(process.env.POKERLAB_BIN || path.join(ROOT, 'target/release/pokerlab' + EXE));
const ADMIN = path.resolve(process.env.POKERLAB_ADMIN_BIN ||
  path.join(ROOT, 'deploy/target/release/pokerlab-admin' + EXE));
const TABLE = {
  name:'PrivateHero', capacity:4, bots:0, sb:1, bb:2,
  buy_in:200, min_buy_in:40, max_buy_in:400,
};

function admin(args, status = 0) {
  const result = spawnSync(ADMIN, args, {timeout:10000, encoding:'utf8', windowsHide:true});
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stderr);
  return result;
}

function scopedDir(prefix) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  return {
    dir, cleanup() {
      const current = fs.realpathSync(dir);
      assert.equal(current, dir);
      assert.equal(path.dirname(current), parent);
      assert.ok(path.basename(current).startsWith(prefix));
      fs.rmSync(current, {recursive:true, maxRetries:6, retryDelay:100});
    },
  };
}

class Server {
  constructor(folder) {
    this.base = folder;
    this.keys = {};
    this.accounts = path.join(folder, 'server/accounts.json');
    this.keyfile = path.join(folder, 'server/state.key');
    this.state = path.join(folder, 'state');
    this.env = Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^(POKERLAB|RIVERROOM)_/i.test(name)));
    this.use(folder);
  }
  use(dir) {
    Object.assign(this.env, {
      POKERLAB_ACCOUNTS:path.join(dir, 'server/accounts.json'),
      POKERLAB_STATE_KEY_FILE:path.join(dir, 'server/state.key'),
      POKERLAB_STATE:path.join(dir, 'state'),
    });
  }
  prepare() {
    for (const [name, role] of Object.entries({alice:'member',bob:'member',practice:'player',study:'analyst'})) {
      this.provision('add',name,'--role',role);
    }
  }
  provision(action,name,...args) {
    const folder = path.join(this.base,'admin');
    const before = new Set(fs.existsSync(folder) ? fs.readdirSync(folder) : []);
    const {stdout,stderr} = admin(['accounts','--dir',this.base,action,name,...args]);
    if (['rotate','add'].includes(action)) {
      const added = fs.readdirSync(folder).filter(f=>!before.has(f) && f.endsWith('.key'));
      assert.equal(added.length,1);
      const key = fs.readFileSync(path.join(folder,added[0]),'utf8').trim();
      assert.ok(/^[0-9a-f]{64}$/.test(key));
      this.keys[name] = key;
      for (const contents of [stdout,stderr,fs.readFileSync(this.accounts,'utf8')]) {
        assert.ok(!contents.includes(key),'credential must stay out of output and registry');
      }
    }
  }
  async start(command=BIN,args=['--bind','127.0.0.1:0'],prefix='POKERLAB') {
    assert.ok(!this.child);
    const child = spawn(command,args,{env:this.env,stdio:['ignore','pipe','inherit'],windowsHide:true});
    this.child = child;
    this.closed = once(child,'close');
    this.closed.catch(()=>{});
    const lines = createInterface({input:child.stdout});
    try {
      const [line] = await Promise.race([
        once(lines,'line',{signal:AbortSignal.timeout(15000)}),
        this.closed.then(()=>{throw Error('Private server failed during startup');}),
      ]);
      const [name,url] = line.split(/\s+/);
      assert.equal(name.toUpperCase(),prefix);
      assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
      this.url = url;
    } finally { lines.close(); }
  }
  async stop() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    child.kill('SIGKILL');
    await this.closed;
  }
  refusesStart(env=this.env) {
    const result = spawnSync(BIN,['--bind','127.0.0.1:0'],{
      env, encoding:'utf8', timeout:5000, windowsHide:true, killSignal:'SIGKILL',
    });
    if (result.error) throw result.error;
    assert.equal(result.stdout,'');
    assert.notEqual(result.status,0);
  }
  async restart() { await this.stop(); await this.start(); }
  request(route,data=null,headers={},method=data===null?'GET':'POST') {
    const opts = {agent:false, method, headers:{...headers}};
    if (data!==null) opts.headers['Content-Length'] = Buffer.byteLength(data);
    return new Promise((resolve,reject)=>{
      const req = http.request(this.url+route,opts,reply=>{
        const chunks = [];
        reply.on('data', chunk=>chunks.push(chunk));
        reply.on('error',reject);
        reply.on('end',()=>resolve({
          status:reply.statusCode,headers:reply.headers,body:Buffer.concat(chunks),
        }));
      });
      req.on('error',reject);
      req.setTimeout(8000,()=>req.destroy(Error('Request timed out: '+route)));
      req.end(data);
    });
  }
  async api(route,body=null,session=null,seat=null,want=200,method,raw=false) {
    const headers = {'Content-Type':raw?'application/octet-stream':'application/json'};
    if (session) headers['X-Session'] = session;
    if (seat) Object.assign(headers,{'X-Token':seat.token,'X-Room':seat.room});
    const data = raw || body===null ? body : JSON.stringify(body);
    const reply = await this.request('/api/'+route,data,headers,method);
    if (want===null) return reply.status;
    assert.equal(reply.status,want,route);
    return raw ? reply.body : JSON.parse(reply.body);
  }
  async login(username) {
    const result = await this.api('auth/session',{username,key:this.keys[username]});
    assert.ok(result.required && result.authenticated);
    assert.equal(result.username,username);
    assert.ok(result.expires_at > Date.now()/1000);
    return result.session;
  }
  async game() {
    const alice = await this.login('alice');
    const bob = await this.login('bob');
    const a = await this.api('create',TABLE,alice);
    const join = {room:a.room,name:'Guest',buy_in:200};
    await this.api('join',join,alice,null,409);
    const b = await this.api('join',join,bob);
    const lobby = await this.api('state',null,alice,a);
    const state = await this.api('command',{seq:lobby.seq,action:'start'},alice,a);
    return {alice,bob,a,b,state};
  }
}

async function withServer(test, Type = Server) {
  const tmp = scopedDir('pokerlab-private-');
  const server = new Type(path.join(tmp.dir,'private'));
  try {
    fs.mkdirSync(server.base,{mode:0o700});
    server.prepare();
    await server.start();
    await test(server);
  } finally {
    await server.stop();
    tmp.cleanup();
  }
}

module.exports = {Server,admin,scopedDir,withServer,ROOT,BIN,TABLE};
