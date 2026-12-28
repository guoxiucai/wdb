'use strict';
require('./runtime-guard').checkRuntime();
const https=require('node:https');const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');const os=require('node:os');const {Transform}=require('node:stream');const {pipeline}=require('node:stream/promises');
const {ROOT,argv,fail,atomic,read,sha,hashFile,equal,body,envelope,send}=require('./common');const {runOperation,executionIdentity}=require('./operations');
const {normalizeDeviceId}=require('./device-id');
const {loadConfig}=require('./server-config');
const {requestApproval,clientName,TEMPORARY_IDLE_MS}=require('./pairing');
const {TaskScheduler}=require('./task-scheduler');
const {TaskStore}=require('./task-store');
const {SubmissionStore}=require('./submission-store');
const {LogFollowers}=require('./log-follow');
const {TaskEvents}=require('./task-events');
const {ServerStreams}=require('./server-streams');
const {ForwardServer}=require('./forward-server');
const {shellFactory}=require('./shell-sessions');
const VERSION=require('../package.json').version;
class Bridge {
 constructor(options={}){
  this.dir=path.resolve(options.dataDir||path.join(__dirname,'../.runtime/server'));fs.mkdirSync(path.join(this.dir,'tasks'),{recursive:true});
  this.options=options;this.config=loadConfig(this.dir);
  const installation=read(path.join(this.dir,'installation.json'),{});this.config.helperPort=options.helperPort||installation.helperPort||this.config.helperPort;
  this.helperSecret=fs.readFileSync(path.join(this.dir,'helper-secret'),'utf8').trim();
  this.clients=read(path.join(this.dir,'clients.json'),[]);this.scheduler=new TaskScheduler();this.store=new TaskStore(this.dir);this.tasks=this.store.tasks;this.active=new Map();this.leases=new Map();this.pairAttempts=new Map();this.uploads=new Set();this.clientSockets=new Map();
  this.temporaryClients=new Map();this.taskEvents=new TaskEvents();this.followers=new LogFollowers();
  this.forwarding=new ForwardServer();
  this.streams=new ServerStreams({deviceId:this.config.deviceId,authorize:req=>{const c=req.owner||this.identify(req);if(c.revokedAt||!this.clients.includes(c))throw fail('UNAUTHORIZED','Client was revoked',401);if(!this.isApproved(c))throw fail('PAIRING_REQUIRED','Client authorization expired',401);return c;},renew:c=>{if(c.remembered===false)this.temporaryClients.set(c.id,Date.now());},audit:event=>this.audit(event),factories:options.streamFactories||{...this.forwarding.factories(),shell:shellFactory({helperPort:this.config.helperPort,helperSecret:this.helperSecret,deviceId:this.config.deviceId,desktopUser:installation.desktopUser})}});
  for(const f of fs.readdirSync(path.join(this.dir,'tasks'),{withFileTypes:true})){if(!f.isDirectory())continue;
   let t;
   try{t=read(path.join(this.dir,'tasks',f.name,'task.json'),null);}
   catch(e){if(!(e instanceof SyntaxError))throw e;console.warn('WDB_TASK_INVALID: skipped malformed task.json');continue;}
   if(!t || t.id!==f.name || typeof t.status!=='string' || typeof t.op!=='string')continue;
   const interrupted=['accepted','running'].includes(t.status);
   if(interrupted){
    if(t.op.startsWith('input.')||t.op==='record.start')fs.writeFileSync(path.join(this.dir,'tasks',f.name,'cancel'),'SERVICE_RESTARTED');
    t.status='unknown';t.error={code:'SERVICE_RESTARTED',message:'Service restarted; prior operation outcome cannot be confirmed'};t.endedAt=new Date().toISOString();
   }
   if(interrupted || normalizeDeviceId(t.deviceId)!==t.deviceId)this.save(t);
   else this.store.track(t);
  }
  this.store.orderRecovered();
  this.submissions=new SubmissionStore(this.dir,this.tasks);
  this.timer=setInterval(()=>{for(const [id,a] of this.active){const t=this.tasks.get(id);if(t.op.startsWith('input.')&&Date.now()-(this.leases.get(t.clientId)||0)>10000)this.cancel(t,'CONTROL_CONNECTION_LOST');}this.store.reconcile();this.cleanup();this.submissions.sweep();},1000);this.timer.unref();
 }
 save(t){t.deviceId=normalizeDeviceId(t.deviceId);atomic(path.join(this.dir,'tasks',t.id,'task.json'),t);this.store.track(t);this.taskEvents.publish(t);}
 audit(event){fs.appendFileSync(path.join(this.dir,'audit.jsonl'),JSON.stringify({...event,deviceId:this.config.deviceId,time:new Date().toISOString()})+'\n');}
 persistClients(){atomic(path.join(this.dir,'clients.json'),this.clients);}
 listClients(){return {clients:this.clients.map(({tokenHash,...c})=>({...c,remembered:c.remembered!==false,authorized:!c.revokedAt&&this.isApproved(c)}))};}
 revokeClient(id){const c=this.clients.find(c=>c.id===id);if(!c)throw fail('CLIENT_NOT_FOUND','Client not found',404);c.revokedAt=new Date().toISOString();this.persistClients();this.temporaryClients.delete(id);this.streams.disconnect(id,'UNAUTHORIZED');this.taskEvents.disconnect(id);this.followers.disconnect(id);this.leases.delete(id);for(const t of this.tasks.values())if(t.clientId===id)this.cancel(t,'AUTHORIZATION_REVOKED');for(const socket of this.clientSockets.get(id)||[])socket.destroy();return {revoked:id};}
 identify(req){const token=(req.headers.authorization||'').replace(/^Bearer /,'');const c=this.clients.find(c=>!c.revokedAt&&equal(c.tokenHash,sha(token)));if(!c)throw fail('UNAUTHORIZED','Valid paired client token required',401);return c;}
 isApproved(c){return c.remembered!==false||Date.now()-(this.temporaryClients.get(c.id)||0)<(this.options.temporaryIdleMs||TEMPORARY_IDLE_MS);}
 approve(c,remember){c.remembered=remember;c.approvedAt=new Date().toISOString();if(remember)this.temporaryClients.delete(c.id);else this.temporaryClients.set(c.id,Date.now());this.persistClients();}
 auth(req,refreshLease=true){const c=this.identify(req);if(!this.isApproved(c)){this.temporaryClients.delete(c.id);throw fail('PAIRING_REQUIRED','Temporary authorization ended. Run connect to request approval on the server again.',401);}if(c.remembered===false)this.temporaryClients.set(c.id,Date.now());if(refreshLease)this.leases.set(c.id,Date.now());let sockets=this.clientSockets.get(c.id);if(!sockets){sockets=new Set();this.clientSockets.set(c.id,sockets);}if(!sockets.has(req.socket)){sockets.add(req.socket);req.socket.once('close',()=>{sockets.delete(req.socket);if(sockets.size===0)this.clientSockets.delete(c.id);});}return c;}
 owned(id,client){const t=this.tasks.get(id);if(!t||t.clientId!==client.id)throw fail('TASK_NOT_FOUND','Task not found for this client',404);return t;}
 cancel(t,reason='CANCEL_REQUESTED'){const a=this.active.get(t.id);if(!a)return;fs.writeFileSync(path.join(a.dir,'cancel'),reason);a.controller.abort();t.cancelRequested=true;t.cancelReason=reason;this.save(t);}
 async submit(client,b){
  if(typeof b.op!=='string'||!b.op)throw fail('INVALID_ARGUMENT','Task operation required');
  if(b.op==='connection.approve')throw fail('INTERNAL_OPERATION','Connection approval is initiated only by the server pairing flow',403);
  let submissionHash;
  if(b.submissionId!==undefined){
   if(typeof b.submissionId!=='string'||!/^[a-f0-9-]{36}$/i.test(b.submissionId))throw fail('INVALID_SUBMISSION_ID','submissionId must be a UUID');
   submissionHash=sha(JSON.stringify({op:b.op,args:b.args||{},timeoutMs:b.timeoutMs}));
   const existing=this.submissions.lookup(client.id,b.submissionId,submissionHash);
   if(existing)return this.tasks.has(existing.id)?this.store.detail(this.owned(existing.id,client)):existing;
  }
  let stopping=false;
  if(b.op==='record.stop'){
   const target=this.owned(b.args?.id,client);
   if(target.op!=='record.start')throw fail('INVALID_ARGUMENT','Target task is not a recording');
   stopping=this.active.has(target.id);
  }
  const job=this.scheduler.check(client.id,b.op,Buffer.byteLength(JSON.stringify(b)));
  if(!stopping)this.checkCapacity();
  const defaultTimeout=b.op==='record.start'?(Number(b.args?.durationSeconds||600)*1000+30000):120000;
  const budget=Number(b.timeoutMs||b.args?.timeoutMs||defaultTimeout);if(!Number.isFinite(budget)||budget<1||budget>24*3600*1000)throw fail('INVALID_TIMEOUT','Timeout must be 1..86400000 ms');
  const id=crypto.randomUUID(),dir=path.join(this.dir,'tasks',id);
  const t={id,taskId:id,requestId:id,deviceId:this.config.deviceId,clientId:client.id,op:b.op,status:'accepted',createdAt:new Date().toISOString(),durationMs:0,artifacts:[],error:null};
  if(b.submissionId!==undefined){t.submissionId=b.submissionId;t.submissionHash=submissionHash;}
  this.submissions.reserve(t);
  try{this.save(t);}catch(e){
   t.status='unknown';t.error={code:'REQUEST_OUTCOME_UNKNOWN',message:'Could not persist task acceptance'};
   this.submissions.remove(t,()=>{});
   throw e;
  }
  const controller=new AbortController();this.active.set(id,{controller,dir,job});this.leases.set(client.id,Date.now());
  this.scheduler.enqueue(job,controller.signal,Date.parse(t.createdAt)+Math.ceil(budget),async timeoutMs=>{
   if(controller.signal.aborted){t.status='cancelled';t.endedAt=new Date().toISOString();t.error={code:'CANCELLED',message:'Cancelled before execution'};this.active.delete(id);this.save(t);return;}
   if(!timeoutMs){t.status='timed_out';t.endedAt=new Date().toISOString();t.error={code:'TIMEOUT',message:'Timed out before execution'};this.active.delete(id);this.save(t);return;}
   try{
    t.startedAt=new Date().toISOString();
    if(job.queued&&!stopping)this.checkCapacity();
    t.status='running';this.save(t);this.audit({requestId:id,clientId:client.id,op:t.op,status:'running'});
    const data=await runOperation(t.op,b.args||{},{id,dir,signal:controller.signal,timeoutMs,
     maxArtifactBytes:Math.max(1,this.config.maxArtifactBytes-this.artifactBytes()),maxOutput:this.config.maxOutputBytes,
     onOutput:(kind,text)=>{
      fs.appendFileSync(path.join(dir,kind+'.live'),text);
      this.taskEvents.output(t,kind,text);
     }
    },{helperSecret:this.helperSecret,helperPort:this.config.helperPort});
    t.data=data;t.artifacts=data?.artifacts||[];t.status=data?.timedOut?'timed_out':data?.cancelled||controller.signal.aborted?'cancelled':data?.installerStatus||((data?.exitCode!=null&&data.exitCode!==0)?'failed':'succeeded');
    if(t.status==='failed')t.error={code:'PROCESS_FAILED',message:'Process exited with code '+data.exitCode};if(t.status==='timed_out')t.error={code:'TIMEOUT',message:'Operation timed out; inspect current state before retrying'};
   }catch(e){t.status=controller.signal.aborted||e.code==='CANCELLED'?'cancelled':e.code==='TIMEOUT'?'timed_out':'failed';t.error={code:e.code||'OPERATION_FAILED',message:e.message,...(e.details?{details:e.details}:{})};t.artifacts=e.artifacts||[];}
   finally{t.endedAt=new Date().toISOString();t.durationMs=Date.now()-Date.parse(t.startedAt);this.active.delete(id);this.save(t);this.audit({requestId:id,clientId:client.id,op:t.op,status:t.status,error:t.error});}
  });return t;
 }
 checkCapacity(){
  this.cleanup();
  if(this.store.unmeasured.size)throw fail('ARTIFACT_ACCOUNTING_FAILED','Task storage usage is unavailable',507);
  if(this.artifactBytes()>=this.config.maxArtifactBytes)throw fail('ARTIFACT_SPACE_EXHAUSTED','Task storage quota exhausted',507);
 }
 artifactBytes(){return this.store.bytes;}
 cleanup(){
  // Queued jobs have only their already measured acceptance record.
  for(const [id,{job}] of this.active)if(job.running)this.store.measure(id);
  this.store.cleanup(this.config,t=>this.removeTask(t));
 }
 removeTask(t){
  this.submissions.remove(t,()=>fs.rmSync(path.join(this.dir,'tasks',t.id),{recursive:true,force:true}));
  this.store.forget(t.id);
 }
 async route(req,res){
  const started=Date.now(),requestId=crypto.randomUUID();let client;
  const respond=(data,status='succeeded',http=200)=>send(res,http,envelope(this.config.deviceId,data,status,null,requestId,started));
  try{
   const u=new URL(req.url,'https://localhost');
   if(u.pathname==='/v1/local/clients'||u.pathname.startsWith('/v1/local/clients/')){
    const address=req.socket.remoteAddress,localAddress=req.socket.localAddress;
    const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(address)||address===localAddress;
    if(!local||!equal(req.headers.authorization||'','Bearer '+this.helperSecret))throw fail('UNAUTHORIZED','Protected local management credentials required',401);
    if(u.pathname==='/v1/local/clients'&&req.method==='GET')return respond(this.listClients());
    const id=u.pathname.slice('/v1/local/clients/'.length);
    if(req.method==='DELETE'&&/^[a-f0-9-]{36}$/i.test(id)){
     const result=this.revokeClient(id);this.audit({requestId,op:'clients.revoke',clientId:id,actor:'local-server-manager',status:'succeeded'});return respond(result);
    }
    throw fail('INVALID_ARGUMENT','Unsupported local management operation');
   }
   if(u.pathname==='/v1/pair'&&req.method==='POST'){
    const ip=req.socket.remoteAddress,attempt=this.pairAttempts.get(ip)||{count:0,until:Date.now()+60000};if(Date.now()>attempt.until){attempt.count=0;attempt.until=Date.now()+60000;}attempt.count++;this.pairAttempts.set(ip,attempt);if(attempt.count>10)throw fail('RATE_LIMITED','Pairing attempt limit reached; retry after one minute',429);
    // Local consent is the authorization gate. Legacy pairingCode fields are ignored.
    const b=await body(req);
    const name=clientName(b.name);let approval;
    try{approval=await requestApproval(this,req,res,name,requestId);}catch(e){this.audit({requestId,op:'pair',status:'failed',error:{code:e.code},remoteAddress:req.socket.remoteAddress});throw e;}
    const token=crypto.randomBytes(32).toString('base64url');const c={id:crypto.randomUUID(),name,tokenHash:sha(token),createdAt:new Date().toISOString(),remoteAddress:req.socket.remoteAddress};this.clients.push(c);this.approve(c,approval.remember);this.audit({requestId,clientId:c.id,op:'pair',status:'succeeded',remembered:c.remembered});return respond({clientId:c.id,token,deviceId:this.config.deviceId,version:VERSION,remembered:c.remembered,...(!c.remembered?{temporaryIdleMs:this.options.temporaryIdleMs||TEMPORARY_IDLE_MS}:{})});
   }
   if(u.pathname==='/v1/connection'&&req.method==='POST'){
    const c=this.identify(req);if(!this.isApproved(c)){
     const approval=await requestApproval(this,req,res,c.name,requestId);
     if(c.revokedAt)throw fail('UNAUTHORIZED','Client was revoked while approval was pending',401);
     this.approve(c,approval.remember);this.audit({requestId,clientId:c.id,op:'connection.approve',status:'succeeded',remembered:c.remembered});
    }
    return respond({connected:true,clientId:c.id,remembered:c.remembered!==false});
   }
   client=this.auth(req,u.pathname!=='/v1/health'&&u.pathname!=='/v1/logs/follow');
   if(u.pathname==='/v1/logs/follow'&&req.method==='POST')return await this.followers.subscribe(res,client,this,await body(req,65536));
   if(u.pathname==='/v1/health'&&req.method==='GET')return respond({version:VERSION,protocolVersion:1,deviceId:this.config.deviceId,hostname:os.hostname(),serverProcessId:process.pid,taskSubmissionDeduplication:true,connectionApproval:true,taskEvents:true,taskPagination:true,logFollow:true,streaming:this.streams.capabilities()});
   if(u.pathname==='/v1/info'&&req.method==='GET'){
    const dir=path.join(this.dir,'tasks','.status');fs.mkdirSync(dir,{recursive:true});let desktop;
    try{desktop=await runOperation('desktop.status',{}, {id:'status',dir,timeoutMs:5000},{helperSecret:this.helperSecret,helperPort:this.config.helperPort});}catch(e){desktop={available:false,error:{code:e.code,message:e.message}};}
    let media;try{media=await runOperation('record.capabilities',{}, {id:'status',dir,timeoutMs:7000},{helperSecret:this.helperSecret,helperPort:this.config.helperPort});}catch(e){media={defaultBackend:'native',backends:{native:{available:false,reason:e.code||'MEDIA_UNAVAILABLE'}}};}
    const recording=media.backends.native.available;
    const execution=await executionIdentity(); const interactiveShell=await require('./shell-sessions').helperShellStatus(this.config.helperPort,this.helperSecret);
    return respond({version:VERSION,protocolVersion:1,deviceId:this.config.deviceId,hostname:os.hostname(),platform:process.platform,architecture:process.arch,serverProcessId:process.pid,execution,capabilities:['shell','files','tasks','screens','screenshot','windows','ui','electron','flutter','input','touch','logs',...(execution.isElevated?['apps']:[]),...(recording?['record']:[])],streaming:this.streams.capabilities(),interactiveShell,desktop,recordingAvailable:recording,media,helperPort:this.config.helperPort,retentionHours:this.config.retentionHours,maxArtifactBytes:this.config.maxArtifactBytes});
   }
   if(u.pathname==='/v1/heartbeat'&&req.method==='POST')return respond({connected:true});
   if(u.pathname==='/v1/connection'&&req.method==='DELETE'){this.streams.disconnect(client.id);this.taskEvents.disconnect(client.id);this.followers.disconnect(client.id);this.leases.delete(client.id);this.temporaryClients.delete(client.id);for(const t of this.tasks.values())if(t.clientId===client.id&&t.op.startsWith('input.'))this.cancel(t,'DISCONNECTED');return respond({disconnected:true,credentialsRetained:true,reauthorizationRequired:client.remembered===false});}
   if(u.pathname==='/v1/clients'&&req.method==='GET')return respond({clients:this.clients.map(({tokenHash,...c})=>({...c,remembered:c.remembered!==false,authorized:!c.revokedAt&&this.isApproved(c)}))});
   if(u.pathname.startsWith('/v1/clients/')&&req.method==='DELETE'){const id=decodeURIComponent(u.pathname.split('/').pop()),c=this.clients.find(c=>c.id===id);if(!c)throw fail('CLIENT_NOT_FOUND','Client not found',404);c.revokedAt=new Date().toISOString();this.persistClients();this.streams.disconnect(id,'UNAUTHORIZED');this.taskEvents.disconnect(id);this.followers.disconnect(id);this.leases.delete(id);for(const t of this.tasks.values())if(t.clientId===id)this.cancel(t,'AUTHORIZATION_REVOKED');for(const socket of this.clientSockets.get(id)||[])if(socket!==req.socket)socket.destroy();return respond({revoked:id});}
   if(u.pathname==='/v1/tasks'&&req.method==='POST')return respond(await this.submit(client,await body(req)),'accepted',202);
   if(u.pathname==='/v1/tasks'&&req.method==='GET')return respond(u.searchParams.has('limit')||u.searchParams.has('cursor')?this.store.page(client.id,u.searchParams):this.store.list(client.id));
   const events=/^\/v1\/tasks\/([^/]+)\/events$/.exec(u.pathname);
   if(events&&req.method==='GET')return this.taskEvents.subscribe(req,res,this.store.detail(this.owned(events[1],client)),this,u.searchParams);
   const match=/^\/v1\/tasks\/([^/]+)(?:\/(cancel|output))?$/.exec(u.pathname);
   if(match){const t=this.owned(match[1],client);if(match[2]==='cancel'&&req.method==='POST'){this.cancel(t);return respond(this.store.detail(t));}if(match[2]==='output'){const dir=path.join(this.dir,'tasks',t.id);return respond({stdout:fs.existsSync(path.join(dir,'stdout.live'))?fs.readFileSync(path.join(dir,'stdout.live'),'utf8'):'',stderr:fs.existsSync(path.join(dir,'stderr.live'))?fs.readFileSync(path.join(dir,'stderr.live'),'utf8'):''});}if(req.method==='GET')return respond(this.store.detail(t));if(req.method==='DELETE'){if(this.active.has(t.id))throw fail('TASK_ACTIVE','Cancel and wait for task completion before deleting',409);this.removeTask(t);return respond({deleted:t.id});}}
   if(u.pathname==='/v1/directories'){
    if(req.method==='POST'){const b=await body(req);if(typeof b.path!=='string'||!path.isAbsolute(b.path))throw fail('INVALID_PATH','Absolute directory path required');await fs.promises.mkdir(b.path,{recursive:true});return respond({path:b.path});}
    if(req.method==='GET'){const p=this.filePath(u);const entries=await fs.promises.readdir(p,{withFileTypes:true});return respond({path:p,entries:await Promise.all(entries.filter(e=>!e.isSymbolicLink()).map(async e=>({name:e.name,type:e.isDirectory()?'directory':'file',size:(await fs.promises.stat(path.join(p,e.name))).size}))) });}
   }
   if(u.pathname==='/v1/files'){
    const p=this.filePath(u);if(req.method==='PUT')return await this.upload(req,res,p,u,respond,client,requestId);
    if(req.method==='GET'){const st=await fs.promises.stat(p);if(!st.isFile())throw fail('NOT_A_FILE','Use directories endpoint for directories');const checksum=await hashFile(p);res.writeHead(200,{'content-type':'application/octet-stream','content-length':st.size,'x-content-sha256':checksum});await pipeline(fs.createReadStream(p),res);this.audit({requestId,clientId:client.id,op:'pull',status:'succeeded',bytes:st.size,durationMs:Date.now()-started});return;}
   }
   throw fail('NOT_FOUND','Unknown API route',404);
  }catch(e){if(res.headersSent){res.destroy(e);return;}send(res,e.statusCode||500,envelope(this.config.deviceId,null,'failed',{code:e.code||'INTERNAL_ERROR',message:e.message},requestId,started));}
 }
 filePath(u){const p=u.searchParams.get('path');if(!p||!path.isAbsolute(p))throw fail('INVALID_PATH','Absolute file path required');return path.resolve(p);}
 async upload(req,res,p,u,respond,client,requestId){
  const checksum=req.headers['x-content-sha256'];if(!/^[a-f0-9]{64}$/i.test(checksum||''))throw fail('CHECKSUM_REQUIRED','x-content-sha256 header required');
  if(this.uploads.has(p.toLowerCase()))throw fail('TRANSFER_IN_PROGRESS','Another upload targets the same path',409);
  const overwrite=u.searchParams.get('overwrite')==='true';if(!overwrite&&fs.existsSync(p))throw fail('TARGET_EXISTS','Destination exists; explicit overwrite required',409);
  this.uploads.add(p.toLowerCase());const temp=path.join(path.dirname(p),'.wdb-'+crypto.randomUUID()+'.part');const start=Date.now();let bytes=0;
  try{await fs.promises.mkdir(path.dirname(p),{recursive:true});const h=crypto.createHash('sha256');await pipeline(req,new Transform({transform(c,e,cb){h.update(c);bytes+=c.length;cb(null,c);}}),fs.createWriteStream(temp,{flags:'wx'}));const actual=h.digest('hex');if(actual.toLowerCase()!==checksum.toLowerCase())throw fail('CHECKSUM_MISMATCH','Upload checksum mismatch');
   if(overwrite)await fs.promises.rename(temp,p);else{await fs.promises.link(temp,p);await fs.promises.unlink(temp);}this.audit({requestId,clientId:client.id,op:'push',status:'succeeded',bytes,durationMs:Date.now()-start});return respond({path:p,bytes,sha256:actual,durationMs:Date.now()-start});
  }finally{await fs.promises.rm(temp,{force:true}).catch(()=>{});this.uploads.delete(p.toLowerCase());}
 }
 listen(port=18766,host='127.0.0.1'){
  const server=https.createServer({pfx:fs.readFileSync(path.join(this.dir,'tls.pfx')),passphrase:fs.readFileSync(path.join(this.dir,'tls-password'),'utf8'),minVersion:'TLSv1.2'},(req,res)=>this.route(req,res));server.requestTimeout=0;server.headersTimeout=30000;this.streams.attach(server);this.server=server;return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>resolve(server));});
 }
 async close(){const drained=this.scheduler.close();for(const id of this.active.keys())this.cancel(this.tasks.get(id),'SERVICE_STOPPED');clearInterval(this.timer);await Promise.all([drained,this.streams.close(),this.followers.close()]);this.taskEvents.close();if(this.pendingPairing){this.pendingPairing.controller.abort();try{fs.writeFileSync(path.join(this.pendingPairing.dir,'cancel'),'SERVICE_STOPPED');}catch{}}return new Promise(r=>{this.server?.close(r);this.server?.closeAllConnections();if(!this.server)r();});}
}
if(require.main===module){const a=argv();const bridge=new Bridge({dataDir:a['data-dir'],helperPort:a['helper-port']});bridge.listen(Number(a.port||18766),a.host||'127.0.0.1').then(()=>console.log(JSON.stringify({event:'server-ready',port:Number(a.port||18766),deviceId:bridge.config.deviceId,pid:process.pid}))).catch(e=>{console.error(e);process.exitCode=1;});}
module.exports={Bridge};
