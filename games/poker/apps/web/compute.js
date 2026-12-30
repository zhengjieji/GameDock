'use strict';
// One independent check-down / bet-fold-call game per work item, in pot units.
// Value hands always bet. The regrets of each remaining player have two entries.
async function riverSweep(iterations, preferGPU) {
  const count=200;
  const cpu=()=>{
    const out=[];
    for(let i=1;i<=count;i++) {
      const b=i/100;
      let x=0,y=0,u=0,v=0,bluff=.5,call=.5,sb=0,sc=0;
      for(let t=1;t<=iterations;t++){
        const d=1-call*(1+b);
        x=Math.max(0,x-bluff*d);y=Math.max(0,y+(1-bluff)*d);
        bluff=x+y>0?y/(x+y):.5;
        const q=bluff*(1+b)-b;
        u=Math.max(0,u-call*q);v=Math.max(0,v+(1-call)*q);
        call=u+v>0?v/(u+v):.5;
        sb+=bluff*t;sc+=call*t;
      }
      const w=iterations*(iterations+1)/2;
      out.push(sb/w,sc/w);
    }
    return out;
  };
  const start=performance.now();
  let backend='CPU', values, reason;
  if(preferGPU) {
    let device;
    try {
      if(!Number.isInteger(iterations)||iterations<100||iterations>8000)throw Error('迭代轮数无效');
      const adapter=await navigator.gpu?.requestAdapter({powerPreference:'high-performance'});
      if(!adapter)throw Error('当前浏览器或地址不支持 WebGPU');
      device=await adapter.requestDevice();
      const shader=device.createShaderModule({code:`
        @group(0) @binding(0) var<storage, read_write> result:array<vec2f>;
        fn prob(r:vec2f)->f32 {
          if (r.x+r.y==0.0) {return 0.5;}
          return r.y/(r.x+r.y);
        }
        @compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u) {
          if (id.x>=200u) {return;}
          let b=f32(id.x+1u)*0.01;
          var a=vec2f(0.0); var c=vec2f(0.0); var sum=vec2f(0.0);
          for(var i=1u;i<=${iterations}u;i++){
            let p=prob(a);
            let q=prob(c);
            a=max(vec2f(0.0),a+vec2f(-p,1.0-p)*(1.0-q*(1.0+b)));
            let delta=prob(a)*(1.0+b)-b;
            c=max(vec2f(0.0),c+vec2f(-q,1.0-q)*delta);
            sum+=f32(i)*vec2f(prob(a),prob(c));
          }
          result[id.x]=sum/${iterations*(iterations+1)/2}.0;
        }`});
      const pipe=await device.createComputePipelineAsync({layout:'auto',compute:{module:shader,entryPoint:'main'}});
      const size=count*8;
      const buf=device.createBuffer({size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
      const read=device.createBuffer({size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
      const bind=device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:buf}}]});
      const encoder=device.createCommandEncoder(), pass=encoder.beginComputePass();
      pass.setPipeline(pipe);pass.setBindGroup(0,bind);pass.dispatchWorkgroups(Math.ceil(count/32));pass.end();
      encoder.copyBufferToBuffer(buf,0,read,0,size);device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      values=Array.from(new Float32Array(read.getMappedRange()));read.unmap();
      if(!values.every(v=>Number.isFinite(v)&&v>=0&&v<=1))throw Error('设备返回的计算结果无效');
      backend='WebGPU · '+(adapter.info?.vendor||'GPU')+(adapter.info?.isFallbackAdapter?'（软件适配器）':'');
    } catch(e) { reason=String(e.message);values=null; }
    finally {device?.destroy();}
  }
  if(!values)values=cpu();
  const elapsed=performance.now()-start;
  const reference=backend==='CPU'?values:cpu();
  const maxDelta=Math.max(...reference.map((v,i)=>Math.abs(v-values[i])));
  const rows=Array.from({length:count},(_,i)=>({percent:i+1,bluff:values[2*i],call:values[2*i+1]}));
  const maxError=Math.max(...rows.map(({percent,bluff,call})=>Math.max(Math.abs(bluff-percent/(100+percent)),Math.abs(call-100/(100+percent)))));
  return {backend,elapsed,maxDelta,maxError,rows,reason};
}
