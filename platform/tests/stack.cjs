'use strict';
// TLS terminates at the edge. This fixture sends the same HTTP/1.1 bytes
// (including WebSocket upgrades) to an unmodified, isolated GameDock binary.
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tls = require('node:tls');
const net = require('node:net');
const loopback = '127.0.0.1';

const clean = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(POKERLAB_|GUANDANLAB_|GAMEDOCK_|QA_)/i.test(key)));
const children = new Set();
const sockets = new Set();
function start(bin, args, cwd, env = clean, ipc = false) {
  const stdio=['ignore','inherit','inherit'];
  if(ipc)stdio.push('ipc');
  const p = spawn(bin, args, {cwd, env, windowsHide:true, stdio});
  children.add(p);
  p.on('exit', () => children.delete(p));
  return p;
}
async function listen(s) {
  s.listen(0, loopback);
  await once(s, 'listening');
  return s.address().port;
}
async function port() {
  const s = net.createServer();
  const n = await listen(s);
  await new Promise(resolve => s.close(resolve));
  return n;
}
async function ready(p,n) {
  for (let i=0; i<300; i++) {
    if (p.exitCode !== null) throw Error('Service stopped: '+path.basename(p.spawnfile));
    const client=net.connect(n,loopback);
    try {
      await once(client,'connect');
      return;
    } catch {await new Promise(r=>setTimeout(r,50));}
    finally {client.destroy();}
  }
  throw Error('Service failed to start: '+path.basename(p.spawnfile));
}
async function main(folder) {
  const args = process.argv.slice(2);
  const script = args[0]==='--script' ? args.splice(0,2)[1] : 'journey.cjs';
  if (!/^[a-z0-9-]+\.cjs$/.test(script)) throw Error('Choose a local test script');
  const key=path.join(folder,'gateway.key');
  fs.writeFileSync(key,randomBytes(32).toString('hex'),{mode:0o600});
  const owner=randomBytes(24).toString('hex');
  fs.writeFileSync(path.join(folder,'owner.txt'),
    'Username: owner\nPassword: '+owner+'\nKey: '+randomBytes(24).toString('hex'),{mode:0o600});
  const ports={};
  for(const game of ['GUANDANLAB','POKERLAB']) {
    const src=process.env[game+'_BIN'];
    const dest=path.join(folder,path.basename(src));
    fs.copyFileSync(src,dest);
    if (game==='GUANDANLAB' && script==='guandan-history.cjs') {
      execFileSync(dest,['--stage-ui',path.join(folder,'gd-clients'),'qa_history'],{windowsHide:true});
    }
    const n=ports[game]=await port();
    const service=start(dest,['--bind',loopback+':'+n],folder,{...clean,[game+'_PLATFORM_KEY_FILE']:key});
    await ready(service,n);
  }
  execFileSync(process.env.OPENSSL||'openssl',
    ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout','tls.key','-out','cert.pem',
      '-subj','/CN=superuoji.test','-addext','subjectAltName=DNS:superuoji.test,DNS:*.superuoji.test'],
    {cwd:folder,stdio:'ignore',windowsHide:true});
  const n=await port();
  const edge=tls.createServer({key:fs.readFileSync(path.join(folder,'tls.key')),
    cert:fs.readFileSync(path.join(folder,'cert.pem'))}, client=>{
    const backend=net.connect(n,loopback);
    const close=()=>{client.destroy();backend.destroy();sockets.delete(client);};
    sockets.add(client);
    for(const s of [client,backend]) {s.on('error',close); s.on('close',close);}
    client.pipe(backend).pipe(client);
  });
  try {
    const domain='superuoji.test:'+await listen(edge);
    const binary=process.env.GAMEDOCK_BIN||path.resolve(__dirname,'../target/release/gamedock'+(process.platform==='win32'?'.exe':''));
    const localHub=path.join(folder,path.basename(binary));
    fs.copyFileSync(binary,localHub);
    const boot=()=>start(localHub,['--port',String(n),'--domain',domain,'--private',folder,
      '--import-players',folder,'--gd',String(ports.GUANDANLAB),'--poker',String(ports.POKERLAB)],folder);
    let hub=boot();
    await ready(hub,n);
    const restartable=script==='card-rooms.cjs';
    const test=start(process.execPath,[path.join(__dirname,script),...args],process.cwd(),
      {...clean,QA_OWNER:owner,QA_DOMAIN:domain},restartable);
    // Only the local test child has an IPC channel. Reuse the database,
    // domain and port so existing browser sessions must recover in place.
    if(restartable)test.on('message',async message=>{
      try{
        if(message==='stop'){
          const stopped=once(hub,'exit');
          hub.kill('SIGKILL');
          await stopped;
        }else if(message==='restart'){
          hub=boot();
          await ready(hub,n);
        }else throw Error('Unknown fixture request');
        test.send('ok');
      }catch(error){
        console.error(error);
        test.kill();
      }
    });
    const [code]=await once(test,'exit');
    process.exitCode=code??1;
  } finally {
    edge.close();
    for(const s of sockets)s.destroy();
  }
}
(async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'gamedock-'));
  try { await main(temp); }
  finally {
    await Promise.all([...children].map(p=>{
      const done=once(p,'exit'); p.kill(); return done;
    }));
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:100});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
