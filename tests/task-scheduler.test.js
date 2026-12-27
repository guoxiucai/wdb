'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),http=require('node:http');
const {fixture,until}=require('./stream-fixture');
const {TaskScheduler}=require('../src/task-scheduler');
const {api,withTransport}=require('../src/client-transport');

test('bounded jobs preserve deduplication, cancellation and heartbeat while helper is blocked',async t=>{
 const waiting=[],seen=[];
 const helper=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  seen.push(JSON.parse(body).taskId);
  waiting.push(()=>res.end('{"ok":true,"data":{}}'));
 });
 await new Promise(r=>helper.listen(0,'127.0.0.1',r));
 t.after(()=>{helper.closeAllConnections();helper.close();});
 const {bridge,device}=await fixture(t,{helperPort:helper.address().port});
 const owner={id:device.clientId},body={op:'desktop.status',submissionId:randomUUID()};
 const submit=()=>bridge.submit(owner,{op:'desktop.status'});
 const active=await Promise.all(Array.from({length:4},submit));
 const queued=await bridge.submit(owner,body);
 const timeout=await bridge.submit(owner,{op:'desktop.status',timeoutMs:50});
 const rest=await Promise.all(Array.from({length:10},submit));
 assert.equal(queued.status,'accepted');
 assert.equal((await bridge.submit(owner,body)).id,queued.id);
 await assert.rejects(submit(),{code:'RESOURCE_LIMIT',statusCode:429});
 assert.equal(bridge.tasks.size,16);
 await until(()=>waiting.length===4);
 await withTransport(async()=>{
  assert.ok((await api(device,'POST','/v1/heartbeat',{})).data.connected);
  await api(device,'POST','/v1/tasks/'+queued.id+'/cancel',{});
 });
 await until(()=>queued.status==='cancelled'&&timeout.status==='timed_out');
 for(const job of rest)bridge.cancel(job);
 waiting.forEach(f=>f());
 await until(()=>bridge.active.size===0);
 assert.deepEqual(seen.sort(),active.map(a=>a.id).sort());
 assert.equal(bridge.scheduler.jobs.size,0);
});

test('pending jobs recheck artifact quota at dispatch and never run after shutdown',async t=>{
 const {bridge,device}=await fixture(t);
 const owner={id:device.clientId};
 const submit=()=>bridge.submit(owner,{op:'logs.file',args:{path:__filename}});
 const batch=await Promise.all(Array.from({length:6},submit));
 assert.equal(bridge.active.get(batch[4].id).job.queued,true);
 bridge.config.maxArtifactBytes=1;
 bridge.config.retentionHours=24;
 // Keep the first four records for this test so cleanup cannot make room.
 bridge.store.cleanup=()=>{};
 await until(()=>!bridge.active.size);
 assert.equal(batch[4].error.code,'ARTIFACT_SPACE_EXHAUSTED');
 assert.equal(batch[5].error.code,'ARTIFACT_SPACE_EXHAUSTED');
 bridge.config.maxArtifactBytes=1024**3;
 const pending=await Promise.all(Array.from({length:6},submit));
 await bridge.close();
 assert.ok(pending.every(task=>task.status==='cancelled'&&!task.startedAt));
 assert.equal(bridge.scheduler.jobs.size,0);
 await assert.rejects(submit(),{code:'SERVICE_STOPPED'});
});

test('desktop actions refuse contention, installation is serial, stop has reserved capacity',async()=>{
 const s=new TaskScheduler(),hold=Promise.withResolvers(),started=[];
 const submit=(client,op)=>{
  const job=s.check(client,op,10);
  s.enqueue(job,new AbortController().signal,Date.now()+5000,async()=>{started.push(op);await hold.promise;});
 };
 submit('a','input.mouse');
 assert.throws(()=>submit('b','flutter.action'),{code:'RESOURCE_LIMIT'});
 submit('a','apps.update');
 submit('b','apps.install');
 for(let i=0;i<4;i++)submit('b','shell');
 for(let i=0;i<3;i++)submit('c','windows.list');
 submit('d','record.stop');
 await until(()=>started.length===9);
 assert.ok(started.includes('record.stop'));
 assert.ok(!started.includes('apps.install'));
 assert.throws(()=>s.check('x','shell',32*1024**2),{code:'RESOURCE_LIMIT'});
 hold.resolve();
 await until(()=>s.jobs.size===0);
 assert.equal(started.length,11);
 await s.close();
 assert.throws(()=>s.check('x','shell',1),{code:'SERVICE_STOPPED'});
});
