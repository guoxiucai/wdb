'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {fixture,until}=require('./stream-fixture');
const path=require('node:path'),fs=require('node:fs');
const {main,saveConfig}=require(process.env.WDB_TEST_LEGACY_CLI||'../src/cli');

test('v1 CLI follows changes, keeps list details and stops on explicit disconnect',async t=>{
 const {bridge,device,dir}=await fixture(t);
 const file=path.join(dir,'sample.log'),profile=path.join(dir,'client');
 fs.writeFileSync(file,'initial');
 await saveConfig(profile,{devices:[device]});
 const events=[];
 const cli=(...args)=>main(['--config',profile,'--json',...args],{stdout:{write(s){events.push(JSON.parse(s));}},stderr:process.stderr});
 await cli('logs','file','--path',file);
 const id=events.at(-1).data.id;
 await cli('task','list');
 assert.equal(events.at(-1).data.tasks.find(t=>t.id===id).data.text,'initial');
 const follow=cli('logs','file','--path',file,'--follow','--duration','5000','--poll-ms','100');
 await until(()=>events.some(e=>e.data?.text==='initial'));
 fs.appendFileSync(file,'added');
 await until(()=>events.some(e=>e.data?.text==='added'));
 await cli('disconnect');
 assert.equal(await follow,0);
 assert.ok(events.some(e=>e.data?.reason==='disconnected'));
 await until(()=>bridge.followers.active.size===0&&bridge.active.size===0);
});
