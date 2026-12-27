'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {execute}=require('../src/common');
const run=(code,options)=>execute(process.execPath,['-e',code],{timeoutMs:15000,...options});

test('shared text budget retains a valid UTF-8 prefix and identical live bytes',async()=>{
 for(const [maxOutput,expected] of [[1,'a'],[3,'a'],[4,'a中'],[7,'a中'],[8,'a中🙂'],[9,'a中🙂b']]){
  let live='';
  const result=await run("process.stdout.write('a中🙂b')",{maxOutput,onOutput:(_,text)=>live+=text});
  assert.equal(result.truncated,maxOutput<9);
  assert.equal(live,expected);
  assert.equal(result.stdout,expected);
 }
 const live={stdout:'',stderr:''};
 const result=await run("process.stdout.write('12345');process.stderr.write('67890')",
  {maxOutput:7,onOutput:(kind,text)=>live[kind]+=text});
 assert.equal(result.truncated,true);
 assert.equal(result.stdout.length+result.stderr.length,7);
 assert.deepEqual(live,{stdout:result.stdout,stderr:result.stderr});
});

test('structured JSON is independent of text cap and reports overflow before parsing',async()=>{
 const result=await run("process.stdout.write(JSON.stringify({data:Array(2000).fill('a'.repeat(600))}))",{structured:true,maxOutput:10});
 assert.equal(result.truncated,false);
 assert.equal(JSON.parse(result.stdout).data.length,2000);
 await assert.rejects(run("process.stdout.write('a'.repeat(15*1024**2+1))",{structured:true}),{code:'STRUCTURED_OUTPUT_TRUNCATED'});
});
test('escaped text fits the helper envelope even with a high user limit',async()=>{
 const result=await run("process.stdout.write(String.fromCharCode(0).repeat(3*1024**2))",{maxOutput:4*1024**2});
 assert.equal(result.truncated,true);
 assert.equal(result.stdout.length,15*1024**2/6);
 assert.ok(Buffer.byteLength(JSON.stringify(result))<16*1024**2);
});
test('live write failure rejects the task without crashing the process',async()=>{
 await assert.rejects(run("console.log('ok')",{onOutput(){throw Object.assign(Error(),{code:'ENOSPC'});}}),{code:'ENOSPC'});
});
test('native requests in the shared status directory do not accumulate',{skip:process.platform!=='win32'||!fs.existsSync(path.resolve(__dirname,'../native/bin/DesktopBridge.exe'))},async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wdb-status-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const {native}=require('../src/operations');
 await native('desktop.status',{}, {dir,timeoutMs:10000});
 await assert.rejects(native('invalid.operation',{}, {dir,timeoutMs:10000}));
 assert.deepEqual(fs.readdirSync(dir),[]);
});
