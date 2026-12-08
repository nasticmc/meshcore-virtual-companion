import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { mkdtemp,rm } from 'node:fs/promises';
import { once } from 'node:events';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { createApp } from '../src/app.js';
import { loadOrCreateIdentity,encodeAdvert } from '../src/identity.js';
import { encodeFrame } from '../src/bridge.js';

test('signed room advert arrives over MQTT and is discoverable after restart',async()=>{
 const dir=await mkdtemp(join(os.tmpdir(),'mesh-contact-api-')); const broker=await Aedes.createBroker();
 const server=net.createServer(broker.handle);await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const brokerUrl=`mqtt://127.0.0.1:${server.address().port}`; const pub=mqtt.connect(brokerUrl); const ready=once(pub,'connect');
 const opts={brokerUrl,bridgeSecret:'fixture',stateDir:dir}; let app=createApp(opts);
 try {
  const peer=loadOrCreateIdentity(join(dir,'peer.key'));
  await app.start(0);await ready;let base=`http://127.0.0.1:${app.server.address().port}`;
  const packet=Buffer.concat([Buffer.from([0x11,0]),encodeAdvert(peer,123,Buffer.concat([Buffer.from([0x83]),Buffer.from('Room')]))]);
  await pub.publishAsync('meshcore/bridge/packets',encodeFrame(packet,'fixture'));
  let status;
  for(let i=0;i<30;i++){status=await (await fetch(base+'/api/status')).json();if(status.contacts?.length)break;await new Promise(r=>setTimeout(r,20));}
  assert.ok(status.contacts.some(c=>c.type===3 && c.name==='Room' && c.publicKey===peer.publicKey.toString('hex')));
  await app.close();app=createApp(opts);await app.start(0);base=`http://127.0.0.1:${app.server.address().port}`;
  status=await (await fetch(base+'/api/status')).json();assert.equal(status.contacts[0].name,'Room');
 } finally {await pub.endAsync(true);await app.close();await new Promise(r=>server.close(r));await broker.close();await rm(dir,{recursive:true,force:true});}
});
