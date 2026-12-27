'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {setImmediate:tick}=require('node:timers/promises');
const {ForwardServer}=require('../src/forward-server');
const {ServerStreams}=require('../src/server-streams');
const endpoint={host:'127.0.0.1',port:4321};

test('rule close cancels a dial, waits for its late socket, and destroys it once',async()=>{
 const dial=Promise.withResolvers();
 let signal,destroyed=0;
 const server=new ForwardServer({connect:(target,s)=>{signal=s;return dial.promise;}});
 const context=()=>({owner:{id:'fixture'},channel:{close(){}},signal:new AbortController().signal});
 const rule=await server.rule(context(),{kind:'forward',listen:endpoint,target:endpoint});
 rule.activate();
 const opening=assert.rejects(server.tcp(context(),{forwardId:rule.opened.forwardId}),{code:'STREAM_INTERRUPTED'});
 let finished=false;
 const closing=rule.close().then(()=>finished=true);
 await tick();
 assert.equal(signal.aborted,true);
 assert.equal(finished,false);
 dial.resolve({destroy(){destroyed++;}});
 await Promise.all([opening,closing,rule.close()]);
 assert.equal(destroyed,1);
 assert.equal(server.connections.size,0);
 assert.equal(server.rules.size,0);
});

for(const phase of ['opening','active','starting'])test('manager waits for detached channel cleanup during '+phase,async()=>{
 const factory=Promise.withResolvers(),drain=Promise.withResolvers(),ready=Promise.withResolvers();
 let calls=0,closed=false;
 const resource={opened:{forwardId:require('node:crypto').randomUUID(),listen:endpoint,target:endpoint},
  start:()=>ready.promise,close:()=>{calls++;return drain.promise;}};
 const streams=new ServerStreams({deviceId:'0123456789abcdef',factories:{forward:()=>factory.promise}});
 const wire=Object.assign(new EventEmitter(),{readyState:1,send(data,options,cb){cb();}});
 streams.accept(wire,{id:'fixture'});
 const [ctx]=streams.channels;
 const opening=streams.control(ctx,{type:'open',requestId:1,kind:'forward'});
 let starting;
 if(phase!=='opening'){
  factory.resolve(resource);await opening;
  starting=streams.control(ctx,{type:'ready',requestId:2});
  if(phase==='active'){ready.resolve(resource.opened);await starting;}
 }
 wire.emit('close',1000,'');
 const stopping=streams.close().then(()=>closed=true);
 await tick();
 assert.equal(ctx.signal.aborted,true);
 assert.equal(closed,false);
 factory.resolve(resource);
 await tick();
 assert.equal(calls,1);
 assert.equal(closed,false);
 drain.resolve();await tick();
 if(phase==='starting')assert.equal(closed,false);
 ready.resolve(resource.opened);
 await Promise.all([opening,starting,stopping,streams.close()]);
 assert.equal(calls,1);
 assert.equal(streams.channels.size,0);
 assert.equal(streams.draining.size,0);
});
