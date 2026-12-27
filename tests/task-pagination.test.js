'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const path=require('node:path');
const {fixture}=require('./stream-fixture');
const {main,saveConfig}=require('../src/cli');
const {TaskStore}=require('../src/task-store');

test('CLI pages remain stable across inserts, cancellation updates and removal of the anchor',async t=>{
 const {bridge,device,dir}=await fixture(t),clientId=device.clientId;
 const profile=path.join(dir,'client');
 await saveConfig(profile,{devices:[device]});
 async function list(...args){
  let out='';
  await main(['--config',profile,'--json','task','list',...args],{stdout:{write:s=>out+=s},stderr:process.stderr});
  return JSON.parse(out);
 }
 const save=(id,owner=clientId)=>bridge.save({id,clientId:owner,op:'logs.file',createdAt:'2026-02-01',status:'succeeded',artifacts:[{}],data:'x'.repeat(17000)});
 for(const id of ['one','two','three','four'])save(id);
 save('other','different');
 bridge.store.detail=()=>assert.fail('page hydrated a cold task');
 const first=(await list('--limit','2')).data;
 assert.deepEqual(first.tasks.map(t=>t.id),['four','three']);
 assert.equal(first.tasks[0].data,undefined);
 assert.equal(first.tasks[0].artifactCount,1);
 const params=new URLSearchParams({cursor:first.nextCursor});
 assert.throws(()=>bridge.store.page('different',params),{code:'INVALID_CURSOR'});
 assert.throws(()=>new TaskStore(dir).page(clientId,params),{code:'INVALID_CURSOR'});
 bridge.removeTask(bridge.tasks.get('three'));
 save('new');
 save('two');
 const last=(await list('--cursor',first.nextCursor)).data;
 assert.deepEqual(last.tasks.map(t=>t.id),['two','one']);
 assert.equal(last.nextCursor,null);
 assert.equal((await list('--limit','201')).error.code,'INVALID_ARGUMENT');
 assert.equal((await list('--cursor','bad')).error.code,'INVALID_CURSOR');
});
test('10k summaries traverse once, with both count and byte bounds',()=>{
 const store=new TaskStore('.');
 store.measure=()=>0;
 const save=(id,op)=>store.track({id:String(id),clientId:'owner',status:'running',op});
 for(let i=0;i<10000;i++)save(i,'shell');
 store.orderRecovered();
 const params=new URLSearchParams({limit:200}),ids=new Set();
 let page;
 do{
  page=store.page('owner',params);
  assert.equal(page.tasks.length,200);
  for(const row of page.tasks)ids.add(row.id);
  params.set('cursor',page.nextCursor);
 }while(page.nextCursor);
 assert.equal(ids.size,10000);
 save('large','a'.repeat(600000));
 save('large2','a'.repeat(600000));
 params.delete('cursor');
 assert.equal(store.page('owner',params).tasks.length,1);
});
