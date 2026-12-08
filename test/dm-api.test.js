import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net'; import os from 'node:os';
import {join} from 'node:path'; import {mkdtemp,rm} from 'node:fs/promises';
import {Aedes} from 'aedes'; import mqtt from 'mqtt'; import {once} from 'node:events';
import {createApp} from '../src/app.js'; import {loadOrCreateIdentity,encodeAdvert} from '../src/identity.js';
import {encodeFrame, decodeFrame} from '../src/bridge.js';
import {parsePacket} from '../src/packet.js';

test('two virtual identities discover, exchange an encrypted DM and acknowledge it',async()=>{
 const root=await mkdtemp(join(os.tmpdir(),'mesh-dm-api-'));const broker=await Aedes.createBroker();const server=net.createServer(broker.handle);
 await new Promise(r=>server.listen(0,'127.0.0.1',r)); const brokerUrl=`mqtt://127.0.0.1:${server.address().port}`;
 const opts={brokerUrl,bridgeSecret:'fixture',sendEnabled:true};
 const alice=createApp({...opts,stateDir:join(root,'alice')});const bob=createApp({...opts,stateDir:join(root,'bob')});
 const pub=mqtt.connect(brokerUrl);const ready=once(pub,'connect'); const observed=[];
 pub.on('message',(_,frame)=>{ try { observed.push(parsePacket(decodeFrame(frame,'fixture'))); } catch {} });
 try{
  await Promise.all([alice.start(0),bob.start(0),ready]); await pub.subscribeAsync('meshcore/bridge/packets');
  const a=loadOrCreateIdentity(join(root,'alice','identity.key'));const b=loadOrCreateIdentity(join(root,'bob','identity.key'));
  for(const [id,name] of [[a,'Alice'],[b,'Bob']]){
   const p=Buffer.concat([Buffer.from([0x11,0]),encodeAdvert(id,1000,Buffer.concat([Buffer.from([0x81]),Buffer.from(name)]))]);
   await pub.publishAsync('meshcore/bridge/packets',encodeFrame(p,'fixture'));
  }
  const abase=`http://127.0.0.1:${alice.server.address().port}`, bbase=`http://127.0.0.1:${bob.server.address().port}`;
  let status;
  for(let i=0;i<40;i++){status=await (await fetch(abase+'/api/status')).json();if(status.contacts.some(c=>c.name==='Bob'))break;await new Promise(r=>setTimeout(r,20));}
  assert.ok(status.contacts.some(c=>c.name==='Bob'));
  assert.equal(status.sendEnabled,true,'a discovered direct contact can be messaged without creating a channel');
  const result=await fetch(abase+'/api/dm',{method:'POST',headers:{origin:abase,'content-type':'application/json','x-csrf-token':status.csrfToken},body:JSON.stringify({publicKey:b.publicKey.toString('hex'),text:'Hello Bob'})});
  assert.equal(result.status,200);
  let bs;
  for(let i=0;i<60;i++){bs=await (await fetch(bbase+'/api/status')).json();status=await (await fetch(abase+'/api/status')).json();if(bs.messages.some(m=>m.kind==='dm') && status.messages.some(m=>m.kind==='dm'&&m.delivery==='acknowledged'))break;await new Promise(r=>setTimeout(r,25));}
  assert.ok(bs.messages.some(m=>m.kind==='dm'&&m.text==='Hello Bob'&&m.peer===a.publicKey.toString('hex')));
  assert.ok(observed.some(packet=>packet.payloadType===8&&packet.routeType===1),'a flooded DM is acknowledged by an encrypted flooded path return');
  assert.ok(status.messages.some(m=>m.kind==='dm'&&m.text==='Hello Bob'&&m.delivery==='acknowledged'));
 }finally{await pub.endAsync(true);await alice.close();await bob.close();await new Promise(r=>server.close(r));await broker.close();await rm(root,{recursive:true,force:true});}
});
