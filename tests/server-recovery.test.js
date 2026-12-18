'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const {Bridge}=require('../src/server');
const {atomic,sha}=require('../src/common');
const {loadConfig}=require('../src/server-config');

function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wdb-recovery-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
}

test('legacy zero-filled config -> original pinned CLI and installer HTTPS check -> restart from backup',async t=>{
 const dir=fixture(t),file=path.join(dir,'config.json'),id='0123456789abcdef';
 // Isolate the optional helper probe from any installed desktop service.
 const stub=require('node:http').createServer((req,res)=>{req.resume();res.writeHead(503);res.end('{}');});
 await new Promise((resolve,reject)=>stub.once('error',reject).listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>stub.close(resolve)));
 for(const name of ['tls.pfx','tls-password','fingerprint','helper-secret','pairing-code']){
  fs.copyFileSync(path.join(__dirname,'../.runtime/server',name),path.join(dir,name));
 }
 const clientId=crypto.randomUUID(),token=crypto.randomBytes(32).toString('hex');
 atomic(path.join(dir,'clients.json'),[{id:clientId,name:'fixture',tokenHash:sha(token)}]);
 const fingerprint=fs.readFileSync(path.join(dir,'fingerprint'),'utf8').trim().toLowerCase();
 fs.mkdirSync(path.join(dir,'logs'));
 fs.writeFileSync(path.join(dir,'logs/service-host.log'),new Date().toISOString()+' '+JSON.stringify({event:'server-ready',port:18766,deviceId:id})+'\n');
 fs.writeFileSync(file,Buffer.alloc(147));
 fs.mkdirSync(path.join(dir,'tasks','bad'),{recursive:true});
 fs.writeFileSync(path.join(dir,'tasks','bad','task.json'),'{');
 for(let i=0;i<2;i++){
  if(i){fs.unlinkSync(path.join(dir,'logs/service-host.log'));fs.writeFileSync(file,'{');}
  const bridge=new Bridge({dataDir:dir});
  try{
   const host=i?'127.0.0.2':'127.0.0.1';
   await bridge.listen(0,host);
   const port=bridge.server.address().port,url='https://'+host+':'+port;
   assert.equal(bridge.config.deviceId,id);
   atomic(path.join(dir,'client','devices.json'),{version:1,devices:[{url,deviceId:id,clientId,token,fingerprint,connected:true}]});
   const run=async args=>JSON.parse((await exec(process.execPath,args,{windowsHide:true,timeout:15000})).stdout);
   const health=await run([path.resolve(__dirname,'../scripts/installer-health.js'),dir,port,stub.address().port,host]);
   assert.equal(health.https,'pinned-authentication-required');
   const info=await run([path.resolve(__dirname,'../src/cli.js'),'--config',path.join(dir,'client'),'--device',id,'info','--json','--reconnect-timeout','0']);
   assert.equal(info.data.deviceId,id);
   assert.equal(fs.readdirSync(dir).filter(n=>n.startsWith('config.json.corrupt-')).length,i+1);
  }finally{await bridge.close();}
 }
});

test('custom settings survive missing config and invalid JSON, healthy files stay untouched',t=>{
 const dir=fixture(t),file=path.join(dir,'config.json');
 atomic(file,{deviceId:'0123456789abcdef',retentionHours:72,helperPort:19111});
 const original=loadConfig(dir);
 assert.equal(original.retentionHours,72);
 fs.utimesSync(file,100,100);
 loadConfig(dir);
 assert.equal(fs.statSync(file).mtimeMs,100000);
 fs.unlinkSync(file);
 assert.deepEqual(loadConfig(dir),original);
 for(const bad of ['null','[]','{"deviceId":"bad"}','{"retentionHours":-1}','']){
  fs.writeFileSync(file,bad);
  assert.deepEqual(loadConfig(dir),original);
 }
});

test('legacy audit fallback, missing history, I/O failures and damaged clients',t=>{
 const dir=fixture(t),file=path.join(dir,'config.json');
 fs.writeFileSync(path.join(dir,'audit.jsonl'),'{"deviceId":"0123456789abcdef"}\n{');
 assert.equal(loadConfig(dir).deviceId,'0123456789abcdef');
 assert.equal(fs.existsSync(file),false);
 fs.mkdirSync(file);
 assert.throws(()=>loadConfig(dir),{code:'EISDIR'});
 const fresh=fixture(t);
 fs.writeFileSync(path.join(fresh,'config.json'),'bad');
 assert.match(loadConfig(fresh).deviceId,/^[a-f0-9]{16}$/);
 fs.writeFileSync(path.join(fresh,'helper-secret'),'fixture');
 fs.writeFileSync(path.join(fresh,'clients.json'),'{');
 assert.throws(()=>new Bridge({dataDir:fresh}),SyntaxError);
 assert.equal(fs.readFileSync(path.join(fresh,'clients.json'),'utf8'),'{');
});

test('default-only legacy config migrates once; identity survives both settings and identity corruption',t=>{
 const dir=fixture(t),p=name=>path.join(dir,name);
 const id='0123456789abcdef';
 atomic(p('config.json'),{deviceId:id,retentionHours:24,maxArtifactBytes:10737418240,maxOutputBytes:1048576,helperPort:18767});
 assert.equal(loadConfig(dir).deviceId,id);
 assert.equal(fs.existsSync(p('config.json')),false);
 assert.equal(fs.existsSync(p('config.last-good.json')),false);
 assert.deepEqual(JSON.parse(fs.readFileSync(p('identity.json'))),{deviceId:id});
 fs.utimesSync(p('identity.json'),100,100);
 atomic(p('config.json'),{deviceId:'1111222233334444',retentionHours:36,helperPort:18767});
 const custom=loadConfig(dir);
 assert.equal(custom.deviceId,id);
 assert.equal(fs.statSync(p('identity.json')).mtimeMs,100000);
 assert.deepEqual(JSON.parse(fs.readFileSync(p('config.json'))),{retentionHours:36});
 fs.writeFileSync(p('identity.json'),Buffer.alloc(147));
 fs.writeFileSync(p('config.json'),'{');
 assert.deepEqual(loadConfig(dir),custom);
 atomic(p('config.json'),{});
 assert.equal(loadConfig(dir).retentionHours,24);
 assert.equal(fs.existsSync(p('config.json')),false);
 assert.equal(fs.existsSync(p('config.last-good.json')),false);
 assert.equal(loadConfig(dir).deviceId,id);
});

test('fresh server creates only identity and mirror, overrides never replace identity',t=>{
 const dir=fixture(t),first=loadConfig(dir);
 assert.deepEqual(fs.readdirSync(dir).sort(),['identity.json','identity.last-good.json']);
 atomic(path.join(dir,'config.json'),{maxOutputBytes:4096});
 assert.deepEqual(loadConfig(dir),{...first,maxOutputBytes:4096});
 fs.unlinkSync(path.join(dir,'config.json'));
 fs.unlinkSync(path.join(dir,'config.last-good.json'));
 assert.deepEqual(loadConfig(dir),first);
});
