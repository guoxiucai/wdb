'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {atomic,read}=require('./common');
const {normalizeDeviceId,newDeviceId}=require('./device-id');
const defaults={retentionHours:24,maxArtifactBytes:10*1024**3,maxOutputBytes:1024**2,helperPort:18767};

function validId(value){
 const id=normalizeDeviceId(value);
 return typeof id==='string' && /^[a-f0-9]{16}$/.test(id) ? id : null;
}

// Only JSON errors are recoverable here. Permission and storage failures propagate.
function candidate(file){
 let value;
 try{value=read(file,undefined);}catch(e){if(!(e instanceof SyntaxError))throw e;value=null;}
 const object=value!==null && typeof value==='object' && !Array.isArray(value);
 const id=validId(value?.deviceId);
 const valid=object && (!('deviceId' in value) || !!id)
  && Object.keys(defaults).every(k=>!(k in value) || (Number.isSafeInteger(value[k]) && value[k]>0))
  && (!('helperPort' in value) || (value.helperPort>=1024 && value.helperPort<=65535));
 return {file,value,id,valid};
}

function archive(entry,reason){
 fs.renameSync(entry.file,entry.file+'.'+reason+'-'+crypto.randomUUID());
 if(reason==='corrupt')console.warn('WDB_CONFIG_RECOVERED: archived invalid '+path.basename(entry.file));
}

function persist(entry,value){
 if(JSON.stringify(entry.value)===JSON.stringify(value))return;
 if(entry.value!==undefined){
  if(!entry.valid)archive(entry,'corrupt');
  else if(entry.id && !value?.deviceId)archive(entry,'legacy');
  else if(value===undefined)fs.unlinkSync(entry.file);
 }
 if(value!==undefined)atomic(entry.file,value,{flush:true});
}

function historicalId(dir){
 // Older releases have no backup. Read only bounded tails, never replay log data.
 for(const name of ['logs/service-host.log','logs/service-host.log.1','audit.jsonl']){
  let fd;
  try{
   fd=fs.openSync(path.join(dir,name),'r');
   const size=fs.fstatSync(fd).size,buf=Buffer.alloc(Math.min(size,1024*1024));
   const n=fs.readSync(fd,buf,0,buf.length,size-buf.length);
   for(const line of buf.toString('utf8',0,n).split(/\r?\n/).reverse()){
    const json=name==='audit.jsonl'?line:line.match(/^\S+ (\{"event":"server-ready",.*\})$/)?.[1];
    if(!json)continue;
    let entry;
    try{entry=JSON.parse(json);}catch{continue;}
    const id=validId(entry?.deviceId);
    if(id)return id;
   }
  }catch(e){if(e.code!=='ENOENT')throw e;}finally{if(fd!==undefined)fs.closeSync(fd);}
 }
}

function loadConfig(dir){
 const entry=name=>candidate(path.join(dir,name));
 const identity=entry('identity.json'),mirror=entry('identity.last-good.json');
 const primary=entry('config.json'),saved=entry('config.last-good.json');
 const source=[identity,mirror,primary,saved].find(item=>item.id);
 const deviceId=source?.id || historicalId(dir) || newDeviceId();
 const record={deviceId};
 const legacy=source?.value.legacyDeviceId || source?.value.deviceId;
 if(legacy && legacy!==deviceId && validId(legacy)===deviceId)record.legacyDeviceId=legacy;
 // Commit identity before removing any reference to it from a legacy file.
 for(const item of [mirror,identity]){
  if(item.value!==undefined && !item.id)item.valid=false;
  persist(item,record);
 }

 const settings=primary.valid?primary.value:saved.valid?saved.value:{};
 const overrides={};
 for(const [key,fallback] of Object.entries(defaults)){
  if(Object.hasOwn(settings,key) && settings[key]!==fallback)overrides[key]=settings[key];
 }
 // Preserve unknown future settings without applying them to this server.
 for(const key of Object.keys(settings)){
  if(!Object.hasOwn(defaults,key) && !['deviceId','legacyDeviceId','__proto__'].includes(key))overrides[key]=settings[key];
 }
 const sparse=Object.keys(overrides).length?overrides:undefined;
 persist(saved,sparse);
 persist(primary,sparse);
 const config={...defaults,...record};
 for(const key of Object.keys(defaults))if(Object.hasOwn(overrides,key))config[key]=overrides[key];
 return config;
}
module.exports={loadConfig};
