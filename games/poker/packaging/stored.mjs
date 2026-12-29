/** Stream ZIP64 stored members. Direct street reads require byte offsets into
 * the uncompressed data. All sources are checked both on write and readback. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {closeSync,constants,copyFileSync,createReadStream,existsSync,linkSync,mkdtempSync,openSync,readSync,rmSync,writeFileSync,writeSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {crc32} from 'node:zlib';
import {sha256} from './archive.mjs';
import {checked,digest,encode} from '../scripts/curriculum.mjs';

const u16=n=>{const b=Buffer.alloc(2);b.writeUInt16LE(n);return b;};
const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
const u64=n=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b;};
const sentinel=u32(0xffffffff);
export const fields=(name,size,crc,offset)=>{
  const central=offset!==undefined;
  const extra=Buffer.concat([u16(1),u16(central?24:16),u64(size),u64(size),...(central?[u64(offset)]:[])]);
  const common=[u16(45),u16(0x800),u16(0),u16(0),u16(33),u32(crc),sentinel,sentinel,u16(name.length),u16(extra.length)];
  return Buffer.concat(central?
    [u32(0x02014b50),u16(45),...common,u16(0),u16(0),u16(0),u32(0),sentinel,name,extra]:
    [u32(0x04034b50),...common,name,extra]);
};
export const end=(count,start,size,comment)=>Buffer.concat([
  u32(0x06064b50),u64(44),u16(45),u16(45),u32(0),u32(0),u64(count),u64(count),u64(size),u64(start),
  u32(0x07064b50),u32(0),u64(start+size),u32(1),
  u32(0x06054b50),u16(0),u16(0),u16(65535),u16(65535),sentinel,sentinel,u16(comment.length),comment
]);
export async function publish(output,inputs,streets=false){
  const archive=resolve(output),base=basename(archive,'.zip');
  assert(/^[\w.-]+$/.test(base) && base!=='.' && base!=='..' && archive.endsWith('.zip'));
  assert(!existsSync(archive) && !existsSync(archive+'.sha256'),'Choose a new archive name');
  const temp=mkdtempSync(join(dirname(archive),'publish-'));
  const path=join(temp,basename(archive));
  const directory=[],entries=new Set(),manifest=new Map(),spans=[];
  let cursor=0;
  try{
    const fd=openSync(path,'wx+',0o600);
    function write(bytes,at=cursor){
      let done=0;
      while(done<bytes.length){
        const count=writeSync(fd,bytes,done,bytes.length-done,at+done);
        assert(count>0);
        done+=count;
      }
      cursor=Math.max(cursor,at+done);
    }
    async function append({file,source,checksum,projection,bytes}){
      assert(/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?$/.test(file) && !file.split('/').includes('..'));
      assert(!entries.has(file),file);entries.add(file);
      const name=Buffer.from(base+'/'+file),start=cursor;
      if(source) checked(source,10*2**30);
      const hash=createHash('sha256');
      write(fields(name,0,0));
      const offset=cursor;
      let crc=0;
      const chunks=bytes?[bytes]:createReadStream(source,{highWaterMark:1024*1024});
      for await(const chunk of chunks){
        write(chunk);
        crc=crc32(chunk,crc);
        hash.update(chunk);
      }
      const length=cursor-offset;
      assert(length>0 && hash.digest('hex')===checksum,'Invalid source checksum for '+file);
      write(fields(name,length,crc),start);
      directory.push(fields(name,length,crc,start));
      const span={offset,length,sha256:checksum};
      spans.push(span);
      if(streets && projection){
        const [entry,ext]=basename(file).split('.');
        if(!manifest.has(entry)) manifest.set(entry,{entry,projection});
        manifest.get(entry)[ext]=span;
      }
      return span;
    }
    try{
      for(const item of inputs) await append(item);
      let comment=Buffer.alloc(0);
      if(streets){
        assert(manifest.size>0 && inputs.length===manifest.size*3+2);
        for(const {seek,rrcp} of manifest.values()) assert(seek && rrcp && seek.offset+seek.length<=rrcp.offset);
        const bytes=encode([...manifest.values()]);
        const checksum=digest(bytes);
        const {offset,length}=await append({file:'streets.json',checksum,bytes});
        comment=Buffer.concat([Buffer.from('RRST\x01\r\n\x1a'),u64(offset),u64(length),Buffer.from(checksum,'hex')]);
      }
      const start=cursor;
      write(Buffer.concat(directory));
      write(end(directory.length,start,cursor-start,comment));
      if(streets) assert(cursor<=65*2**30,'Street archive too large');
      const buffer=Buffer.alloc(1024*1024);
      for(const {offset,length,sha256} of spans){
        const hash=createHash('sha256');
        for(let consumed=0;consumed<length;){
          const bytes=readSync(fd,buffer,0,Math.min(buffer.length,length-consumed),offset+consumed);
          assert(bytes>0);
          hash.update(buffer.subarray(0,bytes));
          consumed+=bytes;
        }
        assert.equal(hash.digest('hex'),sha256);
      }
    }finally{closeSync(fd);}
    const line=await sha256(path)+'  '+basename(archive);
    try{linkSync(path,archive);}
    catch(error){
      if(!['EPERM','ENOSYS','ENOTSUP','EXDEV'].includes(error.code)) throw error;
      copyFileSync(path,archive,constants.COPYFILE_EXCL);
    }
    writeFileSync(archive+'.sha256',line+'\n',{flag:'wx'});
    console.log(line);
  }finally{rmSync(temp,{force:true,recursive:true});}
}
