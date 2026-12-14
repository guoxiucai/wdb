'use strict';
// Run from the project root after build:server. No SCM, registry or firewall changes.
if(!process.argv[2] || !/^[a-zA-Z0-9-]+$/.test(process.argv[2]))throw Error('Usage: node tests/verify-recovery-payloads.cjs <BuildId>');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),cp=require('node:child_process'),assert=require('node:assert/strict'),{once}=require('node:events');
const exec=require('node:util').promisify(cp.execFile),base=path.resolve('dist/server-builds',process.argv[2],'payloads');
async function exercise(name){
 const root=path.join(base,name),node=name.startsWith('with-node')?path.join(root,'runtime/node.exe'):process.execPath;
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wdb-built-test-')),p=f=>path.join(dir,f),children=[];
 const id='0123456789abcdef',clientId=crypto.randomUUID(),token=crypto.randomBytes(24).toString('hex');
 const write=(f,v)=>fs.writeFileSync(p(f),JSON.stringify(v));
 async function start(role,extra=[]){
  const probe=require('net').createServer().listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const c=cp.spawn(node,[path.join(root,'src',role+'.js'),'--data-dir',dir,'--host','127.0.0.1','--port',String(port),...extra],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  children.push(c);c.stderr.resume();
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error(role+' timeout')),10000);
   c.once('exit',()=>{clearTimeout(timer);reject(Error(role+' exited'))});
   c.stdout.on('data',b=>{if(b.toString().includes(role+'-ready')){clearTimeout(timer);resolve(JSON.parse(b).port)}});
  });
 }
 try{
  for(const f of ['tls.pfx','helper-secret','fingerprint','tls-password','pairing-code'])fs.copyFileSync(path.resolve('.runtime/server',f),p(f));
  fs.writeFileSync(p('config.json'),Buffer.alloc(147));
  write('audit.jsonl',{deviceId:id});write('clients.json',[{id:clientId,tokenHash:crypto.createHash('sha256').update(token).digest('hex'),name:'fixture'}]);
  const helper=await start('helper'),port=await start('server',['--helper-port',String(helper)]);
  fs.mkdirSync(p('client'));
  write('client/devices.json',{version:1,devices:[{deviceId:id,url:'https://127.0.0.1:'+port,clientId,token,fingerprint:fs.readFileSync(p('fingerprint'),'utf8').trim().toLowerCase(),connected:true}]});
  const run=async args=>JSON.parse((await exec(node,args,{windowsHide:true,timeout:20000})).stdout);
  const check=await run([path.join(root,'scripts/installer-health.js'),dir,String(port),String(helper)]);
  assert.equal(check.https,'pinned-authentication-required');assert.equal(check.desktop.available,true);
  for(const cmd of [['info'],['desktop','status']]){
   const res=await run([path.join(root,'src/cli.js'),'--config',p('client'),'--device',id,...cmd,'--json']);
   if(cmd[0]==='info')assert.equal(res.data.deviceId,id);else {assert.equal(res.data.status,'succeeded');assert.equal(res.data.data.available,true);}
  }
  console.log(name,'PASS',check.version,check.nodeVersion,'recovery, HTTPS, CLI info, desktop status');
 }finally{
  for(const c of children)if(c.exitCode===null && !c.signalCode){const ended=once(c,'exit');c.kill();await ended}
  if(path.dirname(dir)===os.tmpdir() && path.basename(dir).startsWith('wdb-built-test-'))fs.rmSync(dir,{recursive:true,force:true});
 }
}
(async()=>{const names=['external-node-no-ffmpeg','external-node-with-ffmpeg','with-node-no-ffmpeg','with-node-with-ffmpeg'];for(const name of names)await exercise(name)})().catch(e=>{console.error(e.code,e.message.split('\n')[0],e.stack.split('\n').find(line=>line.includes('exercise')),e.exitCode);process.exitCode=1})
