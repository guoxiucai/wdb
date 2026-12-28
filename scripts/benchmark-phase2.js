'use strict';
// node scripts/benchmark-phase2.js [checkout] — Windows, prebuilt DesktopBridge,
// Git OpenSSL, ws. Uses temporary loopback fixtures, no installed WDB service.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {randomUUID}=require('node:crypto'),assert=require('node:assert/strict');
const root=path.resolve(process.argv[2]||'.');
const from=file=>require(path.join(root,file));
const {fixture,until}=from('tests/stream-fixture');
const {main,saveConfig}=from('src/cli');
const {native}=from('src/operations');
const {runFlutter}=from('src/flutter');
const {api,withTransport}=from('src/client-transport');
const report={node:process.version};
const round=x=>+x.toFixed(2);
async function measure(fn,n){
 await fn();
 const samples=[];
 for(let i=0;i<n;i++){
  const start=performance.now();
  await fn();
  samples.push(round(performance.now()-start));
 }
 samples.sort((a,b)=>a-b);
 return {medianMs:samples[Math.floor(n/2)],samplesMs:samples};
}
async function run(){
 const cleanup=[];
 const t={after:f=>cleanup.unshift(f)};
 let peak=0,active=0;
 const helper=http.createServer((req,res)=>{
  req.resume();
  peak=Math.max(peak,++active);
  setTimeout(()=>{active--;res.end('{"ok":true,"data":{}}');},40);
 });
 await new Promise(r=>helper.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>helper.close(r)));
 try{
  const {bridge,device,dir}=await fixture(t,{helperPort:helper.address().port});
  const profile=path.join(dir,'profile'),file=path.join(dir,'bench.log');
  await saveConfig(profile,{devices:[device]});
  report.desktop=await measure(()=>native('desktop.status',{},{dir,timeoutMs:5000}),11);
  const calls=[];
  await runFlutter('action',{window:'fixture',visual:{x:20,y:20,layoutId:'fixture'}},{dir,timeoutMs:5000},{
   native:async op=>{
    calls.push(op);
    if(op==='desktop.status')return {available:true};
    if(op==='windows.list')return [{window:'fixture',pid:1}];
    if(op==='ui.find')return {count:0};
    if(op==='windows.hitTest')return {root:{window:'fixture'}};
    return {};
   }
  });
  report.simulatedFlutterCalls=calls;
  let requests=0,bytes=0,tracking=true;
  bridge.server.prependListener('request',(req,res)=>{
   if(!tracking)return;
   requests++;
   for(const method of ['write','end']){
    const original=res[method];
    res[method]=function(chunk,...rest){
     if(chunk)bytes+=Buffer.byteLength(chunk);
     return original.call(this,chunk,...rest);
    };
   }
  });
  fs.writeFileSync(file,'a'.repeat(65536));
  const updates=[],timers=[];
  let initial=false,received='';
  const code=await main(['--config',profile,'--json','logs','file','--path',file,'--follow','--duration','6000','--poll-ms','100'],{
   stdout:{write(s){
    const {data}=JSON.parse(s);
    if(data?.kind!=='content')return;
    if(initial){
     received+=data.text;
     updates.push(round(performance.now()-sent.shift()));
    }else{
     initial=true;
     for(let i=0;i<5;i++)timers.push(setTimeout(()=>{
      sent.push(performance.now());
      fs.appendFileSync(file,'测试'+i);
     },500+i*750));
    }
   }},stderr:process.stderr
  });
  timers.forEach(clearTimeout);
  tracking=false;
  assert.equal(code,0);
  assert.equal(received,'测试0测试1测试2测试3测试4');
  await until(()=>!bridge.active.size);
  report.follow6s={requests,responseBodyBytes:bytes,tasks:bridge.tasks.size,retainedTaskBytes:bridge.artifactBytes(),updatesMs:updates};
  for(const task of bridge.tasks.values())bridge.removeTask(task);
  const batch=async()=>{
   const tasks=await Promise.all(Array.from({length:16},()=>bridge.submit({id:device.clientId},{op:'desktop.status'})));
   await until(()=>!bridge.active.size,10000);
   assert.ok(tasks.every(task=>task.status==='succeeded'));
  };
  report.batch={...await measure(batch,7),peak};
  for(const task of bridge.tasks.values())bridge.removeTask(task);
  clearInterval(bridge.timer);
  // Synthetic hot history, same projection fields, no setup I/O in samples.
  const text='x'.repeat(1024);
  for(let i=0;i<10000;i++){
   const id=randomUUID(),date=new Date(1700000000000+i).toISOString();
   bridge.store.track({id,taskId:id,requestId:id,clientId:device.clientId,deviceId:device.deviceId,op:'logs.file',createdAt:date,endedAt:date,status:'succeeded',durationMs:1,data:{text},artifacts:[]});
  }
  await withTransport(async()=>{
   const get=url=>api(device,'GET',url);
   const paged=(await get('/v1/health')).data.taskPagination;
   const endpoint='/v1/tasks'+(paged?'?limit=50':'');
   const first=await get(endpoint);
   report.list={rows:first.data.tasks.length,bytes:Buffer.byteLength(JSON.stringify(first)),...await measure(()=>get(endpoint),9)};
   if(paged){
    const ids=new Set(),start=performance.now();
    let cursor;
    do{
     const page=await get('/v1/tasks?limit=200'+(cursor?'&cursor='+cursor:''));
     for(const task of page.data.tasks)ids.add(task.id);
     cursor=page.data.nextCursor;
    }while(cursor);
    assert.equal(ids.size,10000);
    report.all200Ms=round(performance.now()-start);
   }
  });
  console.log(JSON.stringify(report,null,2));
 }finally{for(const close of cleanup)await close();}
}
const sent=[];
run().catch(e=>{console.error(e.code||e.message);process.exitCode=1;});
