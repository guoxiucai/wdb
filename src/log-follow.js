'use strict';
const fs=require('node:fs/promises');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {fail,envelope}=require('./common');
const {eventLogs}=require('./operations');

// Keep incomplete bytes at the read cursor. A following poll reads them again
// only when the file grows, including half a UTF-16 surrogate pair.
function completeEnd(bytes,encoding){
 if(encoding==='utf16le'){
  let end=bytes.length-bytes.length%2;
  if(end && (bytes.readUInt16LE(end-2)&0xfc00)===0xd800)end-=2;
  return end;
 }
 let i=bytes.length-1;
 while(i>0&&(bytes[i]&0xc0)===0x80)i--;
 const lead=bytes[i],width=lead>=240?4:lead>=224?3:lead>=192?2:1;
 return i>=0&&i+width>bytes.length?i:bytes.length;
}
function fileReader({path,encoding,limitBytes}){
 if(typeof path!=='string'||!path)throw fail('INVALID_ARGUMENT','log path required');
 if(encoding&&!['utf8','utf16le'].includes(encoding))throw fail('INVALID_ENCODING','Supported encodings: utf8, utf16le');
 const limit=Math.min(4*1024**2,Math.max(2,Math.floor(Number(limitBytes)||65536)));
 let previous;
 return async()=>{
  let handle;
  try{handle=await fs.open(path,'r');}
  catch(e){if(previous&&e.code==='ENOENT')return [];throw e;}
  try{
   const st=await handle.stat({bigint:true});
   if(!st.isFile())throw fail('NOT_A_FILE','Log source must be a regular file');
   const fileId=String(st.dev)+'-'+String(st.ino),size=Number(st.size),events=[];
   const rotated=previous&&previous.fileId!==fileId;
   const truncated=previous&&!rotated&&size<previous.size;
   const reset=!previous||rotated||truncated;
   if(!reset&&size===previous.size)return [];
   if(rotated)events.push({kind:'rotated',path,previousFileId:previous.fileId,fileId});
   if(truncated)events.push({kind:'truncated',path,previousSize:previous.size,size});
   let codec=encoding||(!reset&&previous.codec);
   if(!codec){
    const prefix=Buffer.alloc(2);
    await handle.read(prefix,0,2,0);
    if(size===1&&prefix[0]===255)return [];
    if(size)codec=prefix.readUInt16LE()===0xfeff?'utf16le':'utf8';
   }
   const gap=!reset&&size-previous.size>limit;
   let offset=reset||gap?Math.max(0,size-limit):previous.offset;
   if(codec==='utf16le')offset-=offset%2;
   const buf=Buffer.alloc(size-offset);
   const {bytesRead}=await handle.read(buf,0,buf.length,offset);
   if(bytesRead!==buf.length)return []; // changed during read, re-stat next poll
   let skip=0;
   if(offset&&(reset||gap)){
    if(codec==='utf16le'){
     if(buf.length>=2&&(buf.readUInt16LE()&0xfc00)===0xdc00)skip=2;
    }else while(skip<buf.length&&(buf[skip]&0xc0)===0x80)skip++;
   }
   offset+=skip;
   if(gap)events.push({kind:'gap',path,lostBytes:offset-previous.offset,reason:'Growth exceeded the configured log read window; query the source file.'});
   const bytes=buf.subarray(skip),end=completeEnd(bytes,codec);
   let text=bytes.toString(codec||'utf8',0,end);
   if(!offset)text=text.replace(/^\uFEFF/,'');
   if(text||reset)events.push({kind:'content',path,text,offset});
   previous={fileId,size,codec,offset:offset+end};
   return events;
  }finally{await handle.close();}
 };
}
function eventReader(args,read=eventLogs){
 const log=args.log||'Application';
 let cursor;
 return async signal=>{
  const {entries,nextOffset,latest,reset}=await read(args,signal,{cursor});
  const events=[];
  if(reset||cursor!==undefined&&nextOffset!==null)
   events.push({kind:'gap',log,reason:reset?'Record IDs restarted':'New events exceeded the query window'});
  for(const event of entries.slice().reverse())events.push({kind:'event',log,event});
  if(nextOffset!==null)events.push({kind:'page_available',nextOffset,message:'Query the next page or narrow the time range to retrieve further history.'});
  cursor=latest??cursor??0;
  return events;
 };
}
class LogFollowers{
 constructor(){this.active=new Set();this.closed=false;}
 subscribe(res,client,bridge,{op,args={},intervalMs=1000}){
  if(this.closed)throw fail('SERVICE_STOPPED','Log stream service is stopping',503);
  if(!['logs.file','logs.events'].includes(op)||!args||!Number.isFinite(intervalMs)||intervalMs<100)
   throw fail('INVALID_ARGUMENT','Expected logs.file or logs.events and intervalMs >= 100');
  if(this.active.size>=16||[...this.active].filter(s=>s.client===client).length>=4)
   throw fail('TOO_MANY_STREAMS','Log subscription limit reached',429);
  const read=op==='logs.file'?fileReader(args):eventReader(args);
  const controller=new AbortController(),signal=controller.signal;
  const stop=()=>controller.abort();
  const session={client,stop};
  const write=async frame=>{
   signal.throwIfAborted();
   if(Buffer.byteLength(frame)>32*1024**2)throw fail('RESPONSE_TOO_LARGE','Log event exceeds 32 MiB');
   if(!res.write(frame))await once(res,'drain',{signal});
  };
  const run=async()=>{
   const id=bridge.config.deviceId;
   try{
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
    res.flushHeaders();
    while(!signal.aborted){
     if(client.revokedAt||!bridge.isApproved(client))throw fail('UNAUTHORIZED','Log authorization ended');
     const events=await read(signal);
     if(client.revokedAt||!bridge.isApproved(client))throw fail('UNAUTHORIZED','Log authorization ended');
     for(const data of events)await write('event: log\ndata: '+JSON.stringify(envelope(id,data,'running'))+'\n\n');
     const next=Date.now()+intervalMs;
     do{
      await delay(Math.min(5000,next-Date.now()),undefined,{signal});
      if(client.revokedAt||!bridge.isApproved(client))throw fail('UNAUTHORIZED','Log authorization ended');
      if(Date.now()-lastBeat>=5000){
       await write(': heartbeat\n\n');
       lastBeat=Date.now();
      }
     }while(Date.now()<next);
    }
   }catch(e){
    if(!signal.aborted&&!res.destroyed){
     const error={code:e.code||'LOG_STREAM_FAILED',message:e.message};
     res.end('event: error\ndata: '+JSON.stringify(envelope(id,null,'failed',error))+'\n\n');
    }
   }finally{
    res.off('close',stop);
    this.active.delete(session);
    if(!res.writableEnded&&!res.destroyed)res.destroy();
   }
  };
  if(res.destroyed)return;
  let lastBeat=Date.now();
  res.once('close',stop);
  this.active.add(session);
  session.done=run();
  return session.done;
 }
 disconnect(id){for(const s of this.active)if(s.client.id===id)s.stop();}
 close(){
  this.closed=true;
  for(const s of this.active)s.stop();
  return Promise.all([...this.active].map(s=>s.done));
 }
}
module.exports={LogFollowers,fileReader,eventReader};
