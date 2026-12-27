'use strict';
// No network or installed service. The first argument optionally selects a baseline checkout.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto'),assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks'),{setImmediate:tick}=require('node:timers/promises');
const {Bridge}=require(path.resolve(process.argv[2]||path.join(__dirname,'..'),'src/server.js'));
const median=values=>Number([...values].sort((a,b)=>a-b)[Math.floor(values.length/2)].toFixed(3));

async function benchmark(history){
 const base=path.resolve(os.tmpdir()),dir=fs.mkdtempSync(path.join(base,'wdb-bench-'));
 let bridge;
 try{
  fs.writeFileSync(path.join(dir,'helper-secret'),randomUUID());
  const file=path.join(dir,'sample.log'),client={id:'benchmark'};
  fs.writeFileSync(file,'ok');
  for(let i=0;i<history;i++){
   const id=randomUUID(),folder=path.join(dir,'tasks',id);
   fs.mkdirSync(folder,{recursive:true});
   fs.writeFileSync(path.join(folder,'task.json'),JSON.stringify({id,deviceId:'0123456789abcdef',
    clientId:client.id,op:'logs.file',status:'succeeded',endedAt:new Date().toISOString(),data:{text:'ok'}}));
  }
  const start=performance.now();
  bridge=new Bridge({dataDir:dir});
  const startupMs=Number((performance.now()-start).toFixed(2));
  clearInterval(bridge.timer);
  const cleanup=[],accepted=[],finished=[];
  for(let i=0;i<10;i++){
   const body={op:'logs.file',args:{path:file},submissionId:randomUUID()};
   const before=performance.now();
   bridge.cleanup();
   const begin=performance.now(),task=await bridge.submit(client,body),ack=performance.now();
   while(bridge.active.has(task.id))await tick();
   const end=performance.now();
   assert.equal(task.status,'succeeded');
   if(i){cleanup.push(begin-before);accepted.push(ack-begin);finished.push(end-begin);}
  }
  console.log(JSON.stringify({history,startupMs,cleanupMs:median(cleanup),acceptMs:median(accepted),
   finishMs:median(finished),samples:accepted.length,node:process.version,platform:os.release()}));
 }finally{
  await bridge?.close();
  assert.equal(path.dirname(dir),base);
  assert.ok(path.basename(dir).startsWith('wdb-bench-'));
  fs.rmSync(dir,{recursive:true,force:true});
 }
}
(async()=>{for(const history of [0,100,1000,2000,10000])await benchmark(history);})().catch(e=>{console.error(e);process.exitCode=1;});
