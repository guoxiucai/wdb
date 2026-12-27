'use strict';
const fs=require('node:fs'),path=require('node:path');
const {read,fail}=require('./common');
const LIST_BYTES=32*1024**2-4096;
const active=t=>t.status==='accepted'||t.status==='running';

// The directory remains the recovery source. Keep byte counts and eviction order
// in memory, and avoid retaining large terminal task bodies in the service heap.
class TaskStore {
 constructor(dir){
  this.root=path.join(dir,'tasks');
  this.tasks=new Map();
  this.sizes=new Map();
  this.bytes=0;
  this.terminal=new Set();
  this.cold=new Map();
  this.unmeasured=new Set();
  this.cursor=null;
 }
 folder(id){return path.join(this.root,id);}
 measure(id){
  const dir=this.folder(id);
  let bytes=0,body=0;
  try{
   for(const file of fs.readdirSync(dir)){
    const stat=fs.statSync(path.join(dir,file),{throwIfNoEntry:false});
    if(!stat)continue; // helper may remove a temporary file during measurement
    bytes+=stat.size;
    if(file==='task.json')body=stat.size;
   }
  }catch(e){
   if(e.code==='ENOENT'){
    this.bytes-=this.sizes.get(id)||0;
    this.sizes.delete(id);
    this.unmeasured.delete(id);
    return;
   }
   if(!this.unmeasured.has(id))console.warn('WDB_TASK_ACCOUNTING_FAILED',e.code);
   this.unmeasured.add(id);
   return;
  }
  this.unmeasured.delete(id);
  this.bytes+=bytes-(this.sizes.get(id)||0);
  this.sizes.set(id,bytes);
  return body;
 }
 track(task){
  const id=task.id,bodyBytes=this.measure(id);
  this.cold.delete(id);
  if(active(task))this.terminal.delete(id);
  else{
   this.terminal.add(id);
   if(bodyBytes>16384){
    const {data,error,artifacts,...metadata}=task;
    this.cold.set(id,Buffer.byteLength(JSON.stringify(task)));
    task=metadata;
   }
  }
  this.tasks.set(id,task);
 }
 orderRecovered(){
  this.terminal=new Set([...this.terminal].sort((a,b)=>Date.parse(this.tasks.get(a).endedAt)-Date.parse(this.tasks.get(b).endedAt)));
 }
 detail(task){
  if(!this.cold.has(task.id))return task;
  const saved=read(path.join(this.folder(task.id),'task.json'));
  if(!saved||saved.id!==task.id||saved.clientId!==task.clientId)throw fail('REQUEST_OUTCOME_UNKNOWN','Saved task unavailable',409);
  return saved;
 }
 list(clientId){
  const rows=[];
  let bytes=0;
  for(const task of this.tasks.values()){
   if(task.clientId!==clientId)continue;
   rows.push(task);
   if(bytes<=LIST_BYTES)bytes+=(this.cold.get(task.id)??Buffer.byteLength(JSON.stringify(task)))+1;
  }
  if(bytes<=LIST_BYTES)return {tasks:rows.map(row=>this.detail(row))};
  // Older v1 clients have no pagination. Preserve IDs and statuses even if
  // the full results would exceed their JSON limit. Don't read cold bodies.
  let total=0;
  const tasks=rows.map(({id,taskId,deviceId,requestId,op,status,createdAt,startedAt,endedAt,durationMs})=>{
   const item={id,taskId,deviceId,requestId,op,status,createdAt,startedAt,endedAt,durationMs,detailsOmitted:true};
   total+=Buffer.byteLength(JSON.stringify(item))+1;
   if(total>LIST_BYTES)throw fail('RESPONSE_TOO_LARGE','Task summaries exceed the response limit. Query by task ID.',413);
   return item;
  });
  return {tasks,detailsOmitted:true};
 }
 reconcile(limit=8){
  // Bounded rotating reconciliation for files changed outside the service.
  if(!this.cursor)this.cursor=this.tasks.keys();
  for(let i=0;i<limit;i++){
   const next=this.cursor.next();
   if(next.done){this.cursor=null;break;}
   this.measure(next.value);
  }
 }
 forget(id){
  this.bytes-=this.sizes.get(id)||0;
  this.sizes.delete(id);
  this.unmeasured.delete(id);
  this.terminal.delete(id);
  this.cold.delete(id);
  this.tasks.delete(id);
 }
 cleanup(config,remove){
  const cutoff=Date.now()-config.retentionHours*3600000;
  let remaining=32;
  for(const id of this.terminal){
   if(!remaining--)break;
   const t=this.tasks.get(id);
   if(!t||active(t)){this.terminal.delete(id);continue;}
   if(this.bytes<config.maxArtifactBytes&&Date.parse(t.endedAt)>cutoff)break;
   try{remove(t);}catch(e){console.warn('WDB_TASK_CLEANUP_FAILED',e.code);}
  }
 }
}
module.exports={TaskStore};
