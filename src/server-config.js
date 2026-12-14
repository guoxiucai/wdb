'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {atomic,read}=require('./common');
const {normalizeDeviceId,newDeviceId}=require('./device-id');
const defaults={retentionHours:24,maxArtifactBytes:10*1024**3,maxOutputBytes:1024**2,helperPort:18767};

function validId(value){
 const id=normalizeDeviceId(value);
 return typeof id==='string' && /^[a-f0-9]{16}$/.test(id) ? id : null;
}

// Missing and malformed files are recoverable. Never treat an I/O error as data loss.
function candidate(file){
 let value;
 try{value=read(file,undefined);}catch(e){if(!(e instanceof SyntaxError))throw e;value=null;}
 const id=validId(value?.deviceId);
 const valid=id && Object.keys(defaults).every(k=>!(k in value) || (Number.isSafeInteger(value[k]) && value[k]>0))
  && (!('helperPort' in value) || (value.helperPort>=1024 && value.helperPort<=65535));
 return {value,id,valid};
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
 const file=path.join(dir,'config.json'),backup=path.join(dir,'config.last-good.json');
 const primary=candidate(file),saved=candidate(backup);
 const id=primary.id || saved.id || historicalId(dir) || newDeviceId();
 const source=primary.valid?primary.value:saved.valid && saved.id===id?saved.value:defaults;
 const config={...defaults,...source,deviceId:id};
 if(source.deviceId && source.deviceId!==id)config.legacyDeviceId=source.deviceId;
 if(!primary.valid && primary.value!==undefined){
  fs.copyFileSync(file,file+'.corrupt-'+crypto.randomUUID(),fs.constants.COPYFILE_EXCL);
  console.warn('WDB_CONFIG_RECOVERED: archived invalid config.json; restored '+(source===defaults?'defaults':'backup'));
 }
 if(!saved.valid || JSON.stringify(saved.value)!==JSON.stringify(config))atomic(backup,config,{flush:true});
 if(!primary.valid || JSON.stringify(primary.value)!==JSON.stringify(config))atomic(file,config,{flush:true});
 return config;
}
module.exports={loadConfig};
