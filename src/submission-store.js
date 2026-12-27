'use strict';
const fs=require('node:fs'),path=require('node:path');
const {atomic,read,sha,fail}=require('./common');
const RECOVERY_MS=24*3600000;

// A receipt has a different lifetime from the task body. Never retain arguments or output here.
class SubmissionStore {
 constructor(dir,tasks){
  this.dir=path.join(dir,'submissions');
  fs.mkdirSync(this.dir,{recursive:true});
  this.index=new Map();
  this.retired=new Map();
  for(const t of tasks.values()){
   if(t.submissionId)this.index.set(this.key(t),t);
  }
  // Legacy task.json remains authoritative until eviction. A receipt without a
  // task also covers a crash between durable reservation and the first save.
  const retired=[];
  for(const name of fs.readdirSync(this.dir)){
   if(!/^[a-f0-9]{64}\.json$/.test(name))continue;
   const key=name.slice(0,-5);
   if(this.index.has(key))continue;
   let record;
   try{record=read(this.file(key));}catch(e){if(!(e instanceof SyntaxError))throw e;}
   if(!record?.id||!record.submissionHash){
    this.index.set(key,null); // Block only this key if the receipt is unreadable.
    continue;
   }
   if(!Number.isSafeInteger(record.expiresAt)){
    record.expiresAt=Date.now()+RECOVERY_MS;
    atomic(this.file(key),record,{flush:true});
   }
   retired.push([key,record]);
  }
  retired.sort((a,b)=>a[1].expiresAt-b[1].expiresAt);
  for(const [key,record] of retired)this.remember(key,record);
 }
 key({clientId,submissionId}){return sha(JSON.stringify([clientId,submissionId]));}
 file(key){return path.join(this.dir,key+'.json');}
 lookup(clientId,submissionId,submissionHash){
  const key=this.key({clientId,submissionId}),entry=this.index.get(key);
  if(entry===undefined)return;
  if(!entry)throw fail('REQUEST_OUTCOME_UNKNOWN','Submission receipt is unreadable. Observe state before retrying.',409);
  if(entry.submissionHash!==submissionHash)throw fail('SUBMISSION_CONFLICT','Submission ID was already used with different arguments',409);
  if(!this.retired.has(key))return entry;
  return {id:entry.id,taskId:entry.id,requestId:entry.id,clientId,deviceId:entry.deviceId,op:entry.op,
   createdAt:entry.createdAt,status:'unknown',durationMs:0,artifacts:[],
   error:{code:'REQUEST_OUTCOME_UNKNOWN',message:'Original task unavailable. Operation was not repeated.'}};
 }
 receipt(t){
  const {id,deviceId,op,createdAt,submissionHash}=t;
  return {id,deviceId,op,createdAt,submissionHash};
 }
 reserve(t){
  if(!t.submissionId)return;
  const key=this.key(t);
  atomic(this.file(key),this.receipt(t),{flush:true});
  this.index.set(key,this.receipt(t));
 }
 remember(key,record){
  this.index.set(key,record);
  this.retired.set(key,record.expiresAt);
 }
 remove(t,removeBody){
  if(!t.submissionId)return removeBody();
  const key=this.key(t),record={...this.receipt(t),expiresAt:Date.now()+RECOVERY_MS};
  // Publish the tombstone first, including for pre-upgrade tasks.
  atomic(this.file(key),record,{flush:true});
  removeBody();
  this.remember(key,record);
 }
 sweep(now=Date.now()){
  let remaining=32;
  for(const [key,expiry] of this.retired){
   if(expiry>now||!remaining--)break;
   try{fs.rmSync(this.file(key),{force:true});}catch{continue;}
   this.retired.delete(key);
   this.index.delete(key);
  }
 }
}
module.exports={SubmissionStore,RECOVERY_MS};
