'use strict';
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {ROOT,fail,powershell,execute,read}=require('./common');
const recordings=new (require('./recording-manager').RecordingManager)({prepare:require('./recording-backends').prepare});
function psQuote(s){return "'"+String(s).replaceAll("'","''")+"'";}
async function native(op,args,ctx){
  if(ctx.signal?.aborted)throw fail('CANCELLED','Operation cancelled before execution');
  const prefix=path.join(ctx.dir,'native-'+crypto.randomUUID()),request=prefix+'.json',cancelFile=prefix+'.cancel',traceFile=prefix+'.trace.jsonl';fs.writeFileSync(request,JSON.stringify({op,args:{...args,cancelFile,traceFile}}));
  const abort=()=>fs.writeFileSync(cancelFile,'cancel');ctx.signal?.addEventListener('abort',abort,{once:true});
  let timedOut=false;const deadline=setTimeout(()=>{timedOut=true;abort();},ctx.timeoutMs);
  try {
    const r=await execute(process.env.SystemRoot+'\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(ROOT,'native','desktop.ps1'),'-RequestFile',request],{timeoutMs:ctx.timeoutMs+5000,structured:true});
    if(r.timedOut||timedOut)throw fail('TIMEOUT','Native operation timed out; observe before retrying');
    let result;try{result=JSON.parse(r.stdout.replace(/^\uFEFF/,''));}catch{throw fail('NATIVE_ERROR','Native bridge produced invalid JSON');}
    if(!result.ok)throw fail(result.error?.code||'NATIVE_ERROR',result.error?.message||'Native operation failed');return result.data;
  } catch(e){if(fs.existsSync(traceFile))e.artifacts=[{path:traceFile,type:'application/x-ndjson',size:fs.statSync(traceFile).size}];throw e;}
  finally {clearTimeout(deadline);ctx.signal?.removeEventListener('abort',abort);
    for(const file of [request,cancelFile])try{fs.rmSync(file,{force:true});}catch(e){console.warn('WDB_NATIVE_TEMP_CLEANUP_FAILED',e.code);}
  }
}
async function helperRequest(op,args,ctx,config){
 if(ctx.signal?.aborted)throw fail('CANCELLED','Operation cancelled before execution');
 const started=Date.now();
 while(true){
 if(ctx.signal?.aborted)throw fail('CANCELLED','Operation cancelled while waiting for the desktop helper');
 try{return await new Promise((resolve,reject)=>{
   const req=http.request({host:'127.0.0.1',port:config.helperPort||18767,path:'/execute',method:'POST',headers:{authorization:'Bearer '+config.helperSecret,'content-type':'application/json'}},res=>{
     res.setEncoding('utf8');let raw='',bytes=0;res.on('data',c=>{raw+=c;bytes+=Buffer.byteLength(c);if(bytes>16*1024*1024)res.destroy(fail('HELPER_RESPONSE_TOO_LARGE','Desktop helper JSON exceeds 16 MiB'));});res.on('error',reject);res.on('end',()=>{try{const r=JSON.parse(raw);if(!r.ok)throw Object.assign(fail(r.error.code,r.error.message),{details:r.error.details,artifacts:r.error.artifacts});resolve(r.data);}catch(e){reject(e);}});
   });
   req.on('error',e=>reject(Object.assign(fail('DESKTOP_HELPER_UNAVAILABLE',e.message),{causeCode:e.code})));req.setTimeout(ctx.timeoutMs+15000,()=>req.destroy(new Error('Desktop helper timeout')));
   req.end(JSON.stringify({op,args,taskId:ctx.id,dir:ctx.dir,timeoutMs:Math.max(1,ctx.timeoutMs-(Date.now()-started)),maxArtifactBytes:ctx.maxArtifactBytes,maxOutput:ctx.maxOutput}));
 });}catch(e){
   if(ctx.signal?.aborted)throw fail('CANCELLED','Operation cancelled while waiting for the desktop helper');
   // Connection refused means the local helper could not have accepted this request.
   // A reset after dispatch is uncertain and must never replay mouse/keyboard/deployment work.
   if(e.causeCode!=='ECONNREFUSED'||Date.now()-started>=Math.min(5000,ctx.timeoutMs))throw e;
   await new Promise(r=>setTimeout(r,Math.min(100,Math.max(1,ctx.timeoutMs-(Date.now()-started)))));
 }}
}
async function shell(args,ctx){
 if(typeof args.command!=='string')throw fail('INVALID_ARGUMENT','shell requires command');
 const identity=await executionIdentity();if(args.admin&&!identity.isElevated)throw fail('ADMIN_NOT_AVAILABLE','Server is not elevated. Repair/install the Windows service before requesting administrator execution');
 const result=await powershell(args.command,{cwd:args.cwd,env:args.env,timeoutMs:ctx.timeoutMs,signal:ctx.signal,onOutput:ctx.onOutput,maxOutput:ctx.maxOutput});
 return {...result,...identity,requestedIdentity:args.admin?'administrator':'logged-in-user'};
}
async function executionIdentity(){const r=await powershell('$i=[Security.Principal.WindowsIdentity]::GetCurrent(); $p=New-Object Security.Principal.WindowsPrincipal($i); @{identity=$i.Name;isElevated=$p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)} | ConvertTo-Json -Compress',{timeoutMs:10000,structured:true});if(r.exitCode!==0)throw fail('IDENTITY_QUERY_FAILED',r.stderr);return JSON.parse(r.stdout);}
async function installedApps(){
 const r=await powershell("$keys=@('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); @(Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object DisplayName | ForEach-Object { [ordered]@{id=$_.PSPath;scope=$(if($_.PSPath -like '*HKEY_CURRENT_USER*'){'user'}else{'machine'});name=$_.DisplayName;version=$_.DisplayVersion;publisher=$_.Publisher;installLocation=$_.InstallLocation;uninstallString=$_.UninstallString;quietUninstallString=$_.QuietUninstallString} }) | ConvertTo-Json -Depth 5 -Compress",{structured:true});
 if(r.exitCode!==0)throw fail('APPS_QUERY_FAILED',r.stderr);const value=JSON.parse(r.stdout||'[]');return {apps:Array.isArray(value)?value:value?[value]:[]};
}
async function install(op,args,ctx){
 const identity=await executionIdentity();if(args.admin&&!identity.isElevated)throw fail('ADMIN_NOT_AVAILABLE','Machine deployment requires the installed elevated Windows service');
 let file=args.path,params=args.arguments;
 if(op==='apps.uninstall'){
   if(!args.id)throw fail('APPLICATION_ID_REQUIRED','Exact installed application registry id is required');
   const apps=(await installedApps()).apps;const app=apps.find(a=>a.id===args.id);if(!app)throw fail('APPLICATION_NOT_FOUND','Exact application id not found');
   if(!file || !Array.isArray(params))throw fail('EXPLICIT_UNINSTALL_REQUIRED','Supply exact executable path and argument array; stored uninstall strings are never guessed or executed');
 }
 if(!file || !fs.existsSync(file))throw fail('FILE_NOT_FOUND','Installer executable not found');
 if(!Array.isArray(params))throw fail('SILENT_ARGUMENTS_REQUIRED','Explicit silent argument array required (may be empty only if known supported)');
 let exe=file,argv=params;
 if(path.extname(file).toLowerCase()==='.msi'){exe='msiexec.exe';argv=[op==='apps.uninstall'?'/x':'/i',file,'/qn','/norestart',...params];}
 const result=await execute(exe,argv,{cwd:args.cwd,timeoutMs:ctx.timeoutMs,signal:ctx.signal,maxOutput:ctx.maxOutput});
 return {...result,...identity,scope:args.scope||'machine',installerStatus:result.timedOut?'needs_manual_intervention':result.exitCode===0?'succeeded':[1641,3010].includes(result.exitCode)?'reboot_required':'failed',rebootRequested:false};
}
async function logFile(args){
 if(!args.path)throw fail('INVALID_ARGUMENT','log path required');
 const st=await fs.promises.stat(args.path);const limit=Math.min(Math.max(Number(args.limitBytes)||65536,2),4*1024*1024);
 let start=Math.max(0,st.size-limit);const handle=await fs.promises.open(args.path,'r');let bytes,encoding=args.encoding||'utf8';
 try{const prefix=Buffer.alloc(2);await handle.read(prefix,0,2,0);if(!args.encoding&&prefix[0]===255&&prefix[1]===254)encoding='utf16le';if(encoding==='utf16le')start-=start%2;bytes=Buffer.alloc(st.size-start);const result=await handle.read(bytes,0,bytes.length,start);bytes=bytes.subarray(0,result.bytesRead);if(encoding==='utf8'&&start>0){let skip=0;while(skip<bytes.length&&(bytes[skip]&0xc0)===0x80)skip++;bytes=bytes.subarray(skip);start+=skip;}}finally{await handle.close();}
 if(!['utf8','utf16le'].includes(encoding))throw fail('INVALID_ENCODING','Supported encodings: utf8, utf16le');
 const text=bytes.toString(encoding).replace(/^\uFEFF/,'');const lines=args.lines?text.split(/\r?\n/).slice(-Number(args.lines)).join('\n'):text;
 return {path:args.path,text:lines,size:st.size,offset:start,encoding,modifiedAt:st.mtime.toISOString(),fileId:st.ino};
}
async function eventLogs(args,signal,follow){
 const log=args.log||'Application';if(!['Application','System','Security'].includes(log))throw fail('INVALID_LOG','Supported logs: Application, System, Security');
 const limit=Math.min(Math.max(Number(args.limit)||100,1),1000),offset=Math.max(0,Number(args.offset)||0);if(offset>10000)throw fail('INVALID_OFFSET','Maximum event offset is 10000');
 let filter='@{LogName='+psQuote(log);if(args.startTime)filter+=';StartTime=[datetime]'+psQuote(args.startTime);if(args.endTime)filter+=';EndTime=[datetime]'+psQuote(args.endTime);if(args.source)filter+=';ProviderName='+psQuote(args.source);if(args.level)filter+=';Level='+Number(args.level);if(args.eventId)filter+=';Id='+Number(args.eventId);filter+='}';
 const cursor=follow?.cursor,skip=cursor===undefined?offset:0;
 const count=follow?Math.floor(limit)+1:limit;
 // A lower newest ID indicates a reset. Skip formatting old messages,
 // including when keyword filtering hid every record in the previous poll.
 const newer=Number.isSafeInteger(cursor)?'if ($rows.Count -and $rows[0].RecordId -ge '+cursor+') { $rows=@($rows | Where-Object { $_.RecordId -gt '+cursor+' }) }; ':'';
 const script='$ErrorActionPreference="Stop"; try { $rows=@(Get-WinEvent -FilterHashtable '+filter+' -MaxEvents '+(count+skip)+' | Select-Object -Skip '+skip+' -First '+count+'); '+newer+'$rows | Select-Object TimeCreated,Id,LevelDisplayName,ProviderName,RecordId,Message | ConvertTo-Json -Depth 5 -Compress } catch { if ($_.FullyQualifiedErrorId -like "NoMatchingEventsFound*") { "[]" } else { throw } }';
 const r=await powershell(script,{timeoutMs:30000,structured:true,signal});
 if(r.cancelled)throw fail('CANCELLED','Event log query cancelled');
 if(r.timedOut)throw fail('TIMEOUT','Event log query timed out');
 if(r.exitCode!==0)throw fail('EVENT_LOG_FAILED',r.stderr);
 let entries=JSON.parse(r.stdout||'[]');
 entries=Array.isArray(entries)?entries:entries?[entries]:[];
 const latest=entries[0]?.RecordId,reset=latest<cursor;
 if(follow&&!reset&&cursor!==undefined)entries=entries.filter(e=>e.RecordId>cursor);
 const more=follow?entries.length>limit:entries.length===limit;
 if(follow)entries=entries.slice(0,limit);
 if(args.keyword)entries=entries.filter(e=>e.Message?.includes(args.keyword));
 return {entries,nextOffset:more?skip+limit:null,...(follow?{latest,reset}:{})};
}
async function runOperation(op,args,ctx,config={}){
 if(ctx.signal?.aborted)throw fail('CANCELLED','Operation cancelled before execution');
 const desktop=['desktop.','screens','screenshot','windows.','ui.','input.','app.launch','record.','electron.','flutter.','connection.approve'].some(p=>op.startsWith(p));
 const userShell=op==='shell'&&!args.admin;
 if(!config.isHelper&&(desktop||userShell))return helperRequest(op,args,ctx,config);
 if(op==='shell')return shell(args,ctx);
 if(op.startsWith('electron.'))return require('./electron').runElectron(op.slice(9),args,ctx,{native});
 if(op.startsWith('flutter.'))return require('./flutter').runFlutter(op.slice(8),args,ctx,{native});
 if(op==='apps.list'){
   if(config.isHelper)return {...await installedApps(),userScopeAvailable:true};
   try{return await helperRequest(op,args,ctx,config);}catch(e){if(e.code!=='DESKTOP_HELPER_UNAVAILABLE')throw e;return {...await installedApps(),userScopeAvailable:false,warning:e.message};}
 }
 if(['apps.install','apps.update','apps.uninstall'].includes(op)){
   if(args.scope&& !['user','machine'].includes(args.scope))throw fail('INVALID_SCOPE','App scope must be user or machine');
   if(args.scope==='user'){
     if(args.admin)throw fail('APP_SCOPE_CONFLICT','User deployment must run as the logged-in user; omit admin:true');
     if(!config.isHelper)return helperRequest(op,args,ctx,config);
   }else if(!args.admin)throw fail('ADMIN_REQUIRED','Select scope:user explicitly or request admin:true for machine deployment');
   return install(op,args,ctx);
 }
 if(op==='logs.file')return logFile(args);
 if(op==='logs.events')return eventLogs(args,ctx.signal);
 if(op==='record.capabilities')return require('./media-capabilities').capabilities(ctx);
 if(op.startsWith('record.'))return recordings.run(op,args,ctx);
 if(desktop){if(op==='screenshot')args={...args,path:path.join(ctx.dir,'screenshot.png')};const data=await native(op,args,ctx);if(op==='screenshot')return {...data,artifacts:[{path:args.path,type:'image/png',size:fs.statSync(args.path).size}]};return data;}
 throw fail('UNKNOWN_OPERATION','Unsupported operation: '+op);
}
module.exports={runOperation,native,psQuote,logFile,eventLogs,executionIdentity,closeRecordings:()=>recordings.close()};
