'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {fixture,until}=require('./stream-fixture');
const {fileReader,eventReader,LogFollowers}=require('../src/log-follow');
const {main,saveConfig}=require('../src/cli');
const {EventEmitter}=require('node:events');

for(const encoding of ['utf8','utf16le'])test(encoding+' split characters, rotation, truncation and overrun',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wdb-log-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'fixture.log');
 fs.writeFileSync(file,encoding==='utf8'?'':'\uFEFF',encoding);
 const read=fileReader({path:file,limitBytes:8});
 await read();
 let out='';
 for(const byte of Buffer.from('中🚀文',encoding)){
  fs.appendFileSync(file,Buffer.from([byte]));
  for(const event of await read())out+=event.text;
  assert.deepEqual(await read(),[]);
 }
 assert.equal(out,'中🚀文');
 fs.appendFileSync(file,'1234567890',encoding);
 const [gap,content]=await read();
 assert.equal(gap.kind,'gap');
 assert.equal(gap.lostBytes,Buffer.byteLength('1234567890',encoding)-8);
 assert.equal(Buffer.byteLength(content.text,encoding),8);
 fs.truncateSync(file);
 assert.equal((await read())[0].kind,'truncated');
 fs.renameSync(file,file+'.1');
 assert.deepEqual(await read(),[]);
 fs.writeFileSync(file,'新');
 assert.deepEqual((await read()).map(e=>e.kind),['rotated','content']);
});
test('event cursor advances across filtered rows and reports overflow and record resets',async()=>{
 const cursors=[];
 const replies=[{entries:[],latest:42,nextOffset:null},{entries:[{RecordId:48},{RecordId:47}],latest:48,nextOffset:2},{entries:[{RecordId:1}],reset:true,latest:1,nextOffset:null}];
 const read=eventReader({},async(args,signal,{cursor})=>{cursors.push(cursor);return replies.shift();});
 assert.deepEqual(await read(),[]);
 const batch=await read();
 assert.deepEqual(batch.map(e=>e.kind),['gap','event','event','page_available']);
 assert.equal(batch[1].event.RecordId,47);
 assert.equal((await read())[0].kind,'gap');
 assert.deepEqual(cursors,[undefined,42,48]);
});
test('subscription caps and close interrupt blocked writes',async t=>{
 const followers=new LogFollowers(),client={id:'a'},bridge={config:{deviceId:'test'},isApproved:()=>true};
 let writes=0;
 function subscribe(){
  const res=Object.assign(new EventEmitter(),{writeHead(){},flushHeaders(){},write(){writes++;return false;},destroy(){}});
  return followers.subscribe(res,client,bridge,{op:'logs.file',args:{path:__filename}});
 }
 t.after(()=>followers.close());
 for(let i=0;i<4;i++)subscribe();
 assert.throws(subscribe,{code:'TOO_MANY_STREAMS'});
 await until(()=>writes===4);
 await followers.close();
 assert.equal(followers.active.size,0);
});
test('CLI receives incremental NDJSON without creating history, releases subscription on duration',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const profile=path.join(dir,'client'),file=path.join(dir,'file.log'),events=[];
 fs.writeFileSync(file,'first');
 await saveConfig(profile,{devices:[device]});
 const code=await main(['--config',profile,'--json','logs','file','--path',file,'--follow','--poll-ms','100','--duration','1100'],{
  stdout:{write(s){events.push(JSON.parse(s).data);if(events.length===1)fs.appendFileSync(file,'第二');}},stderr:process.stderr
 });
 assert.equal(code,0);
 assert.deepEqual(events.slice(0,-1).map(e=>e.text),['first','第二']);
 assert.equal(events.at(-1).reason,'duration_limit');
 await until(()=>!bridge.followers.active.size);
 assert.equal(bridge.tasks.size,0);
});
test('large mixed-language SSE data survives chunk boundaries without extending control leases',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const text='abc中🚀'.repeat(180000),file=path.join(dir,'large.log');
 fs.writeFileSync(file,text);
 const {consumeLogEvents,withTransport}=require('../src/client-transport');
 const result=await withTransport(()=>consumeLogEvents(device,{op:'logs.file',args:{path:file,limitBytes:4*1024**2}},{onEvent:()=>true}));
 assert.equal(result.data.text.length,text.length);
 assert.ok(result.data.text===text);
 assert.equal(bridge.leases.has(device.clientId),false);
 await until(()=>bridge.followers.active.size===0);
});
test('new CLI falls back to legacy log tasks and rejects unsupported explicit pages',async t=>{
 const {bridge,device,dir}=await fixture(t);
 bridge.server.prependListener('request',(req,res)=>{
  if(req.url!=='/v1/health')return;
  const write=res.end.bind(res);
  res.end=data=>write(String(data).replace('"logFollow":true','"logFollow":null').replace('"taskPagination":true','"taskPagination":null'));
 });
 const profile=path.join(dir,'client'),events=[];
 await saveConfig(profile,{devices:[device]});
 const cli=(...args)=>main(['--config',profile,'--json',...args],{stdout:{write(s){events.push(JSON.parse(s));}},stderr:process.stderr});
 assert.equal(await cli('logs','file','--path',__filename,'--follow','--duration','850','--poll-ms','100'),0);
 assert.ok(bridge.tasks.size>0);
 assert.equal(events[0].data.kind,'content');
 assert.equal(await cli('task','list','--limit','1'),1);
 assert.equal(events.at(-1).error.code,'FEATURE_UNAVAILABLE');
});
