'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {fixture,until}=require('./stream-fixture');
const {api,withTransport}=require('../src/client-transport');
const {Bridge}=require('../src/server');
const {TaskStore}=require('../src/task-store');
function seed(bridge,clientId,text='ok',time=Date.now()){
 const id=randomUUID();
 const task={id,taskId:id,clientId,op:'logs.file',data:{text},status:'succeeded',endedAt:new Date(time).toISOString()};
 bridge.save(task);
 return task;
}
test('submission never scans terminal history, active bytes count, oldest first cleanup is bounded',async t=>{
 const {bridge,device,dir}=await fixture(t);
 clearInterval(bridge.timer);
 const ids=Array.from({length:50},()=>seed(bridge,device.clientId).id);
 const file=path.join(dir,'log');
 fs.writeFileSync(file,'ok');
 const measure=bridge.store.measure.bind(bridge.store),measured=[];
 bridge.store.measure=id=>{measured.push(id);return measure(id);};
 const task=await bridge.submit({id:device.clientId},{op:'logs.file',args:{path:file}});
 const before=bridge.artifactBytes();
 fs.writeFileSync(path.join(dir,'tasks',task.id,'helper.bin'),Buffer.alloc(256));
 bridge.cleanup();
 assert.equal(bridge.artifactBytes(),before+256);
 await until(()=>!bridge.active.size);
 assert.deepEqual([...new Set(measured)],[task.id]);
 measured.length=0;
 bridge.store.reconcile();
 assert.equal(measured.length,8);
 bridge.config.maxArtifactBytes=1;
 bridge.cleanup();
 assert.equal(bridge.tasks.size,19);
 assert.equal([...bridge.tasks.keys()][0],ids[32]);
 bridge.cleanup();
 assert.equal(bridge.artifactBytes(),0);
});
test('large terminal results load on demand for v1 list/get, deduplication and restart',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const text='界'.repeat(11000),file=path.join(dir,'log'),client={id:device.clientId};
 fs.writeFileSync(file,text);
 const body={op:'logs.file',args:{path:file},submissionId:randomUUID()};
 const task=await bridge.submit(client,body);
 await until(()=>!bridge.active.size);
 assert.equal(bridge.tasks.get(task.id).data,undefined);
 assert.equal((await bridge.submit(client,body)).data.text,text);
 const bytes=bridge.artifactBytes();
 await withTransport(async()=>{
  const result=await api(device,'GET','/v1/tasks');
  assert.equal(result.data.tasks[0].data.text,text);
  assert.equal((await api(device,'GET','/v1/tasks/'+task.id)).data.data.text,text);
 });
 await bridge.close();
 const restored=new Bridge({dataDir:dir});
 try{
  assert.equal(restored.artifactBytes(),bytes);
  assert.equal(restored.tasks.get(task.id).data,undefined);
  assert.equal((await restored.submit(client,body)).data.text,text);
  restored.removeTask(restored.owned(task.id,client));
  assert.equal(restored.artifactBytes(),0);
 }finally{await restored.close();}
});
test('oversized v1 list keeps every owned ID and status, leaving full details queryable',async t=>{
 const {bridge,device}=await fixture(t);
 const text='a'.repeat(1024**2);
 // Synthetic in-memory results exercise the actual v1 route and response limit.
 for(let i=0;i<33;i++)bridge.tasks.set(String(i),{id:String(i),status:'succeeded',clientId:device.clientId,data:{text}});
 bridge.tasks.set('other',{id:'other',clientId:'another'});
 await withTransport(async()=>{
  const list=(await api(device,'GET','/v1/tasks')).data;
  assert.equal(list.detailsOmitted,true);
  assert.equal(list.tasks.length,33);
  assert.ok(list.tasks.every((row,i)=>row.id===String(i)&&row.status==='succeeded'&&!row.data));
  assert.equal((await api(device,'GET','/v1/tasks/1')).data.data.text,text);
 });
});
test('recovery orders by completion time and retries failed cleanup without losing accounting',async t=>{
 const {bridge,dir}=await fixture(t);
 const keep=seed(bridge,'owner'),drop=seed(bridge,'owner','ok',Date.now()-86400001);
 const store=new TaskStore(dir);
 store.track(keep);store.track(drop);store.orderRecovered();
 const size=store.bytes;
 store.cleanup(bridge.config,()=>{throw Object.assign(Error(),{code:'EBUSY'});});
 assert.equal(store.bytes,size);
 store.cleanup(bridge.config,row=>store.forget(row.id));
 assert.deepEqual([...store.tasks.keys()],[keep.id]);
 assert.ok(store.bytes<size);
});
