import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import { mkdtemp,rm } from 'node:fs/promises';
import { once } from 'node:events';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { createApp } from '../src/app.js';
import { decodeFrame } from '../src/bridge.js';
import { parsePacket } from '../src/packet.js';
import { decodeAdvert } from '../src/identity.js';

test('persistent identity is displayed and can send a verifiable named advertisement', async () => {
 const dir=await mkdtemp(`${os.tmpdir()}/mesh-identity-api-`);
 const broker=await Aedes.createBroker(), server=net.createServer(broker.handle);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const brokerUrl=`mqtt://127.0.0.1:${server.address().port}`;
 const watcher=mqtt.connect(brokerUrl), ready=once(watcher,'connect');
 const opts={brokerUrl,bridgeSecret:'fixture',stateDir:dir,sendEnabled:true}; let app=createApp(opts);
 try {
  await app.start(0);await ready;await watcher.subscribeAsync('meshcore/bridge/packets');
  let base=`http://127.0.0.1:${app.server.address().port}`;
  let status=await (await fetch(base+'/api/status')).json();
  assert.match(status.publicKey,/^[0-9a-f]{64}$/); const publicKey=status.publicKey;
  const event=once(watcher,'message');
  const response=await fetch(base+'/api/advert',{method:'POST',headers:{origin:base,'content-type':'application/json','x-csrf-token':status.csrfToken},body:JSON.stringify({name:'Alice'})});
  assert.equal(response.status,200);
  const [,frame]=await event; const packet=parsePacket(decodeFrame(frame,'fixture'));
  assert.equal(packet.payloadType,4); assert.equal(packet.routeType,1);
  const advert=decodeAdvert(packet.payload);
  assert.equal(advert.publicKey.toString('hex'),publicKey);
  assert.equal(advert.appData[0],0x81); assert.equal(advert.appData.subarray(1).toString(),'Alice');
  await app.close(); app=createApp(opts); await app.start(0);
  base=`http://127.0.0.1:${app.server.address().port}`;
  status=await (await fetch(base+'/api/status')).json(); assert.equal(status.publicKey,publicKey);
 } finally { await watcher.endAsync(true); await app.close(); await new Promise(r=>server.close(r)); await broker.close(); await rm(dir,{recursive:true,force:true}); }
});
