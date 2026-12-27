'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Bridge}=require('../src/server');
const {fixture,until}=require('./stream-fixture');
const {api,withTransport}=require('../src/client-transport');
const {RECOVERY_MS}=require('../src/submission-store');
const cli=process.env.WDB_TEST_LEGACY_CLI||require.resolve('../src/cli');
const {main,saveConfig}=require(cli);
const {execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);

test('v1 CLI reads full and oversized lists, waits, fetches, and deletes retained results',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const file=path.join(dir,'sample.log'),profile=path.join(dir,'client'),text='测'.repeat(7000);
 fs.writeFileSync(file,text);
 await saveConfig(profile,{devices:[device]});
 const run=async(...args)=>{
  const {stdout}=await exec(process.execPath,[cli,'--config',profile,'--json',...args],{windowsHide:true,timeout:15000});
  return JSON.parse(stdout).data;
 };
 const task=await run('logs','file','--path',file);
 assert.equal(task.data.text,text);
 assert.equal((await run('task','wait',task.id)).status,'succeeded');
 assert.equal((await run('task','list')).tasks[0].data.text,text);
 const big='x'.repeat(1024**2);
 for(let i=0;i<33;i++)bridge.tasks.set(String(i),{id:String(i),clientId:device.clientId,status:'succeeded',data:{text:big}});
 const summary=await run('task','list');
 assert.equal(summary.tasks.length,34);
 assert.equal(summary.tasks[0].id,task.id);
 assert.equal(summary.detailsOmitted,true);
 assert.equal((await run('task','get',task.id)).data.text,text);
 assert.equal((await run('task','delete',task.id)).deleted,task.id);
 const legacy=await withTransport(()=>api(device,'POST','/v1/tasks',{op:'logs.file',args:{path:file}}));
 await until(()=>!bridge.active.size);
 assert.equal((await run('task','get',legacy.data.id)).status,'succeeded');
});

test('v1 CLI lost response after eviction returns original unknown without another execution',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const file=path.join(dir,'test.log'),profile=path.join(dir,'client');
 fs.writeFileSync(file,'example');
 await saveConfig(profile,{devices:[device]});
 const route=bridge.route.bind(bridge);
 let id,posts=0;
 bridge.route=async(req,res)=>{
  if(req.url==='/v1/tasks'&&req.method==='POST'&&++posts===1){
   res.end=()=>res;
   await route(req,res);
   [id]=bridge.tasks.keys();
   await until(()=>!bridge.active.size);
   bridge.config.maxArtifactBytes=1;
   bridge.cleanup();
   bridge.config.maxArtifactBytes=1024**2;
   res.destroy();
   return;
  }
  return route(req,res);
 };
 let out='';
 const code=await main(['--config',profile,'logs','file','--path',file,'--json','--reconnect-timeout','3000'],
  {stdout:{write:s=>out+=s},stderr:{write(){}}});
 const result=JSON.parse(out).data;
 assert.equal(code,1);
 assert.equal(result.id,id);
 assert.equal(result.status,'unknown');
 assert.equal(result.error.code,'REQUEST_OUTCOME_UNKNOWN');
 assert.equal(posts,2);
 assert.equal(bridge.tasks.size,0);
 const started=fs.readFileSync(path.join(dir,'audit.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
  .filter(row=>row.op==='logs.file'&&row.status==='running');
 assert.equal(started.length,1);
});

test('explicit delete, legacy migration, restart, conflict and bounded receipt expiry',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const file=path.join(dir,'fixture.log'),owner={id:device.clientId};
 fs.writeFileSync(file,'example');
 const body={op:'logs.file',args:{path:file},submissionId:randomUUID()};
 const task=await bridge.submit(owner,body);
 await until(()=>!bridge.active.size);
 const key=bridge.submissions.key(task),receipt=bridge.submissions.file(key);
 assert.ok(!fs.readFileSync(receipt,'utf8').includes(file));
 fs.unlinkSync(receipt); // pre-upgrade tasks have no separate receipt
 await withTransport(()=>api(device,'DELETE','/v1/tasks/'+task.id));
 assert.ok(fs.existsSync(receipt));
 assert.equal((await bridge.submit(owner,body)).status,'unknown');
 await bridge.close();
 const restarted=new Bridge({dataDir:dir});
 try{
  assert.equal((await restarted.submit(owner,body)).id,task.id);
  await assert.rejects(restarted.submit(owner,{...body,args:{}}),{code:'SUBMISSION_CONFLICT'});
  assert.equal(restarted.active.size,0);
  restarted.submissions.sweep(Date.now()+RECOVERY_MS+1);
  assert.equal(fs.existsSync(receipt),false);
  assert.equal(restarted.submissions.index.size,0);
 }finally{await restarted.close();}
});

test('a damaged task body with a durable reservation never executes again',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const owner={id:device.clientId},body={op:'logs.file',args:{path:path.join(dir,'example')},submissionId:randomUUID()};
 const task=await bridge.submit(owner,body);
 await until(()=>!bridge.active.size);
 await bridge.close();
 fs.writeFileSync(path.join(dir,'tasks',task.id,'task.json'),'{');
 const restarted=new Bridge({dataDir:dir});
 try{
  const result=await restarted.submit(owner,body);
  assert.equal(result.id,task.id);
  assert.equal(result.status,'unknown');
  assert.equal(restarted.active.size,0);
 }finally{await restarted.close();}
});
