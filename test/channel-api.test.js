import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { createApp } from '../src/app.js';
import { decodeFrame } from '../src/bridge.js';
import { decodeChannelText } from '../src/channel.js';
import { parsePacket } from '../src/packet.js';

test('channel created via API persists and can be selected for an outgoing message', async () => {
  const dir = await mkdtemp(`${os.tmpdir()}/mesh-channels-test-`);
  const broker = await Aedes.createBroker(); const server = net.createServer(broker.handle);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const brokerUrl = `mqtt://127.0.0.1:${server.address().port}`;
  const watcher = mqtt.connect(brokerUrl); const watcherReady = once(watcher,'connect');
  const opts = {brokerUrl, bridgeSecret:'fixture', stateDir:dir, sendEnabled:true};
  let app = createApp(opts);
  try {
    await app.start(0); await watcherReady; await watcher.subscribeAsync('meshcore/bridge/packets');
    let base=`http://127.0.0.1:${app.server.address().port}`;
    let status=await (await fetch(base+'/api/status')).json();
    let headers={'content-type':'application/json',origin:base,'x-csrf-token':status.csrfToken};
    const key='000102030405060708090a0b0c0d0e0f';
    const added=await fetch(base+'/api/channels',{method:'POST',headers,body:JSON.stringify({name:'Lab',secret:key})});
    assert.equal(added.status,201);
    const data=await added.json();
    assert.equal(data.channel.name,'Lab'); assert.ok(data.channel.id);
    assert.ok(!JSON.stringify(data).includes(key));
    const channelId=data.channel.id;
    const gotPacket=once(watcher,'message');
    const sent=await fetch(base+'/api/send',{method:'POST',headers,body:JSON.stringify({channelId,name:'Alice',text:'hello'})});
    assert.equal(sent.status,200);
    const [,frame]=await gotPacket;
    assert.equal(decodeChannelText(parsePacket(decodeFrame(frame,'fixture')),Buffer.from(key,'hex')).text,'Alice: hello');
    for (let i=0;i<30;i++) {
      status=await (await fetch(base+'/api/status')).json();
      if (status.messages.some(m=>m.channelId===channelId)) break;
      await new Promise(r=>setTimeout(r,20));
    }
    assert.ok(status.messages.some(m=>m.channelId===channelId && m.text==='Alice: hello'));
    await app.close(); app=createApp(opts); await app.start(0);
    base=`http://127.0.0.1:${app.server.address().port}`;
    status=await (await fetch(base+'/api/status')).json();
    assert.ok(status.channels.some(ch=>ch.id===channelId && ch.name==='Lab'));
    assert.ok(!JSON.stringify(status).includes(key));
    headers={'content-type':'application/json',origin:base,'x-csrf-token':status.csrfToken};
    const removed=await fetch(base+`/api/channels/${encodeURIComponent(channelId)}`,{method:'DELETE',headers});
    assert.equal(removed.status,200); assert.deepEqual(await removed.json(),{status:'deleted'});
    status=await (await fetch(base+'/api/status')).json(); assert.ok(!status.channels.some(ch=>ch.id===channelId));
    await app.close(); app=createApp(opts); await app.start(0); base=`http://127.0.0.1:${app.server.address().port}`;
    status=await (await fetch(base+'/api/status')).json(); assert.ok(!status.channels.some(ch=>ch.id===channelId));
  } finally {
    await watcher.endAsync(true); await app.close(); await new Promise(r=>server.close(r)); await broker.close(); await rm(dir,{recursive:true,force:true});
  }
});
