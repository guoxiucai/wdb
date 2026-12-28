'use strict';
const {fail}=require('./common');

const limits={command:4,install:1,read:4,action:1,record:1,stop:1};
function category(op){
 if(op==='record.stop')return 'stop';
 if(op==='record.start')return 'record';
 if(/^apps\.(install|update|uninstall)$/.test(op))return 'install';
 if(/^(input\.|app\.launch$|windows\.action$|ui\.action$|electron\.(action|eval|launch)$|flutter\.action$)/.test(op))return 'action';
 if(/^(desktop\.|screens|windows\.|ui\.|electron\.|flutter\.|record\.)/.test(op))return 'read';
 return 'command';
}
class TaskScheduler{
 constructor(){
  this.jobs=new Set();
  this.closed=false;
 }
 canRun(job){
  let active=0,owner=0,same=0;
  for(const other of this.jobs){
   if(!other.running)continue;
   if(other.kind===job.kind)same++;
   if(other.kind==='stop')continue;
   active++;
   if(other.clientId===job.clientId)owner++;
  }
  return same<limits[job.kind]&&(job.kind==='stop'||(active<8&&owner<4));
 }
 // Admission and durable acceptance run in one synchronous turn. Never queue
 // physical actions or recording controls behind slow or unrelated work.
 check(clientId,op,bytes){
  if(this.closed)throw fail('SERVICE_STOPPED','Task scheduler is stopping',503);
  const job={clientId,kind:category(op),bytes};
  let owner=0,total=bytes,count=0;
  for(const other of this.jobs){
   if(other.kind==='stop')continue;
   count++;
   if(other.clientId===clientId)owner++;
   total+=other.bytes;
  }
  if(job.kind!=='stop'&&(count>=32||owner>=16||total>32*1024**2))
   throw fail('RESOURCE_LIMIT','Task capacity exhausted',429);
  if(['action','record','stop'].includes(job.kind)&&!this.canRun(job))
   throw fail('RESOURCE_LIMIT','Desktop action or recording resource is busy',429);
  return job;
 }
 enqueue(job,signal,deadline,execute){
  job.queued=!this.canRun(job);
  this.jobs.add(job);
  const done=Promise.withResolvers();
  job.done=done.promise;
  const wake=()=>{
   if(!signal.aborted&&Date.now()<deadline){
    job.timer=setTimeout(wake,deadline-Date.now());
    return;
   }
   this.pump();
  };
  job.start=()=>{
   job.running=true;
   clearTimeout(job.timer);
   signal.removeEventListener('abort',wake);
   setImmediate(async()=>{
    try{await execute(Math.max(0,deadline-Date.now()));}
    catch(e){console.warn('WDB_TASK_FINALIZATION_FAILED',e.code);}
    finally{
     this.jobs.delete(job);
     done.resolve();
     this.pump();
    }
   });
  };
  job.expired=()=>signal.aborted||Date.now()>=deadline;
  signal.addEventListener('abort',wake,{once:true});
  job.timer=setTimeout(wake,Math.max(1,deadline-Date.now()));
  this.pump();
 }
 pump(){
  // FIFO among eligible jobs. Saturating one client or category cannot
  // block another category with available slots.
  for(const job of this.jobs){
   if(!job.running&&(job.expired()||(!this.closed&&this.canRun(job))))job.start();
  }
 }
 close(){
  this.closed=true;
  return Promise.all([...this.jobs].map(job=>job.done));
 }
}
module.exports={TaskScheduler};
