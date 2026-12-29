'use strict';

// Isolated, disposable Compose projects using only prebuilt local images.
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {once}=require('node:events');
const {setTimeout:sleep}=require('node:timers/promises');
const os=require('node:os');
const path=require('node:path');
const https=require('node:https');
const tls=require('node:tls');

function docker(args,input,env=process.env){
  return execFileSync('docker',args,{input,env,encoding:'utf8',windowsHide:true,stdio:'pipe'}).trim();
}

async function waitFor(fn){
  for(let i=0;i<50;i++){
    try{return await fn();}catch{await sleep(200);}
  }
  return fn();
}

async function run(image,project,privateDir,check){
  assert.ok(image,'Supply an existing local image');
  const password=randomBytes(24).toString('base64url');
  const digest=docker(['run','--rm','--pull=never','--network=none','-i','caddy:2-alpine','caddy','hash-password'],password);
  assert.ok(digest.startsWith('$2'));
  const env={...process.env,ROOM_USER:'tester',ROOM_PASSWORD_HASH:digest,ROOM_DOMAIN:'localhost',
    ROOM_BIND:'127.0.0.1',ROOM_HTTP_PORT:'0',ROOM_HTTPS_PORT:'0'};
  const files=['-f',path.join(__dirname,'compose.yaml')];
  const services={pokerlab:{image}};
  if(privateDir){
    Object.assign(env,{ROOM_UID:String(process.getuid?.()??65532),ROOM_GID:String(process.getgid?.()??65532),
      ROOM_PRIVATE_DIR:privateDir.replaceAll('\\','/')});
    files.push('-f',path.join(__dirname,'secured.yaml'));
    services.caddy={dns:['127.0.0.1']};
  }
  const dc=(...args)=>docker(['compose','--env-file',os.devNull,'-p',project,...files,'-f','-',...args],
    JSON.stringify({services}),env);
  const previous=tls.getCACertificates('default');
  try{
    dc('up','-d','--no-build','--pull','never');
    const port=n=>{
      const address=dc('port','caddy',String(n));
      assert.match(address,/^127\.0\.0\.1:\d+$/);
      return Number(address.split(':')[1]);
    };
    const httpPort=port(80), httpsPort=port(443);
    assert.ok(httpPort>0 && httpsPort>0 && httpPort!==httpsPort);
    const server=dc('ps','-q','pokerlab');
    assert.ok(server && !docker(['port',server]));
    const ca=await waitFor(()=>dc('exec','-T','caddy','cat','/data/caddy/pki/authorities/local/root.crt'));
    tls.setDefaultCACertificates([ca]);
    const gateway={Authorization:'Basic '+Buffer.from('tester:'+password).toString('base64')};
    function request(route,status,headers={},data=null,method=data===null?'GET':'POST'){
      const body=data===null?null:JSON.stringify(data);
      const fields={...headers,'Content-Type':'application/json'};
      if(body!==null)fields['Content-Length']=Buffer.byteLength(body);
      return new Promise((resolve,reject)=>{
        const req=https.request({hostname:'localhost',family:4,port:httpsPort,path:route,agent:false,
          ca,headers:fields,method},reply=>{
          const chunks=[];
          reply.on('error',reject);
          reply.on('data',data=>chunks.push(data));
          reply.on('end',()=>{
            try{
              assert.equal(reply.statusCode,status,route);
              resolve(status===200?JSON.parse(Buffer.concat(chunks)):null);
            }catch(error){reject(error);}
          });
        });
        req.setTimeout(5000,()=>req.destroy(Error('HTTPS timeout')));
        req.on('error',reject);
        req.end(body);
      });
    }
    async function stream(ticket,check){
      const ws=new WebSocket('wss://localhost:'+httpsPort+'/api/ws',{
        headers:{...gateway,Origin:'https://localhost:'+httpsPort},
      });
      try{
        await once(ws,'open',{signal:AbortSignal.timeout(5000)});
        const next=once(ws,'message',{signal:AbortSignal.timeout(4000)});
        ws.send(JSON.stringify(ticket));
        const [event]=await next;
        await check(JSON.parse(event.data),ws);
      }finally{ws.close();}
    }
    await waitFor(async()=>assert.equal((await request('/api/health',200,gateway)).status,'ok'));
    await check({env,dc,request,gateway,stream});
  } finally {
    tls.setDefaultCACertificates(previous);
    dc('down','--volumes','--timeout','3');
    for(const type of ['container','network','volume']){
      assert.equal(docker([type,'ls','-q','--filter','label=com.docker.compose.project='+project]),'');
    }
    console.log('PASS disposable Compose project removed');
  }
}

async function smoke({request,gateway,stream}){
  await request('/',401);
  await request('/api/ws',401);
  await request('/api/health',401,{Authorization:'Basic dGVzdGVyOndyb25n'});
  const seat=await request('/api/create',200,gateway,{name:'Test',capacity:2,bots:1,
    sb:1,bb:2,min_buy_in:20,buy_in:100,max_buy_in:200});
  await stream(seat,async snapshot=>{
    assert.equal(snapshot.room,seat.room);
    assert.ok(!('token' in snapshot));
  });
  console.log('PASS loopback TLS, credentials, health, private room and authenticated WSS');
}

if(require.main===module){
  run(process.argv[2],'pokerlab-test-'+randomBytes(8).toString('hex'),null,smoke)
    .catch(e=>{console.error(e.message);process.exitCode=1;});
}
module.exports={docker,run,waitFor};
