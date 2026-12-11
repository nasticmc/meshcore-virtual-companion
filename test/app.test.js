import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { createApp } from '../src/app.js';
import { encodeFrame } from '../src/bridge.js';

const raw = Buffer.from('1500bedfd4325bd6e4b56de6e9dc4a9634c6b3d7026c0bdf9ac27cd83cc7396849eea7bfc2', 'hex');
// 127.0.0.2 is a loopback address on Linux and Windows only, not on macOS.
test('listener binds to explicitly configured LAN interface', { skip: process.platform === 'darwin' && 'no 127.0.0.2 on macOS' }, async () => {
  const broker = await Aedes.createBroker();
  const brokerServer = net.createServer(broker.handle);
  await new Promise(r => brokerServer.listen(0, '127.0.0.1', r));
  const app = createApp({brokerUrl:`mqtt://127.0.0.1:${brokerServer.address().port}`, bridgeSecret:'x', host:'127.0.0.2'});
  try {
    await app.start(0);
    assert.equal(app.server.address().address, '127.0.0.2');
  } finally {
    await app.close(); await new Promise(r=>brokerServer.close(r)); await broker.close();
  }
});

test('MQTT message is decoded, deduplicated and served without exposing secrets', async () => {
  const broker = await Aedes.createBroker();
  const brokerServer = net.createServer(broker.handle);
  await new Promise(r => brokerServer.listen(0, '127.0.0.1', r));
  const url = `mqtt://127.0.0.1:${brokerServer.address().port}`;
  const app = createApp({brokerUrl:url, bridgeSecret:'fixture-secret', channelKey:'000102030405060708090a0b0c0d0e0f', channelName:'Test'});
  const publisher = mqtt.connect(url);
  const publisherConnected = once(publisher,'connect');
  try {
    await app.start(0);
    await publisherConnected;
    const address = `http://127.0.0.1:${app.server.address().port}`;
    publisher.publish('meshcore/bridge/packets', encodeFrame(raw, 'fixture-secret'));
    publisher.publish('meshcore/bridge/packets', encodeFrame(raw, 'fixture-secret'));
    let data;
    for (let i=0;i<50;i++) {
      data=await (await fetch(`${address}/api/status`)).json();
      if(data.packets===2) break;
      await new Promise(r=>setTimeout(r,20));
    }
    assert.equal(data.status,'connected');
    assert.equal(data.packets,2);
    assert.deepEqual(data.messages,[{channel:'Test',channelId:'default',timestamp:1000,text:'Alice: hello'}]);
    assert.ok(!JSON.stringify(data).includes('fixture-secret'));
    assert.equal((await fetch(`${address}/api/status`,{method:'POST'})).status,405);
  } finally {
    await publisher.endAsync(true);
    await app.close();
    await new Promise(r=>brokerServer.close(r));
    await broker.close();
  }
});
