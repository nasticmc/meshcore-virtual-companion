import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { encodeChannelText } from '../src/channel.js';
import { encodeFrame, decodeFrame } from '../src/bridge.js';

// Independent OpenSSL ciphertext/HMAC fixture from channel.test.js.
const expected = '1500bedfd4325bd6e4b56de6e9dc4a9634c6b3d7026c0bdf9ac27cd83cc7396849eea7bfc2';
test('isolated broker carries exact firmware-format outgoing packet', async () => {
  const broker = await Aedes.createBroker();
  const server = net.createServer(broker.handle);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address = `mqtt://127.0.0.1:${server.address().port}`;
  const pub = mqtt.connect(address); const sub = mqtt.connect(address);
  const pubReady = once(pub,'connect'); const subReady = once(sub,'connect');
  try {
    await Promise.all([pubReady,subReady]);
    await sub.subscribeAsync('meshcore/bridge/packets');
    const received = once(sub,'message');
    const key = Buffer.from('000102030405060708090a0b0c0d0e0f','hex');
    await pub.publishAsync('meshcore/bridge/packets',encodeFrame(encodeChannelText(key,'Alice','hello',1000),'fixture'));
    const [topic,frame] = await received;
    assert.equal(topic,'meshcore/bridge/packets');
    assert.equal(decodeFrame(frame,'fixture').toString('hex'),expected);
  } finally {
    await pub.endAsync(true); await sub.endAsync(true);
    await new Promise(resolve=>server.close(resolve)); await broker.close();
  }
});
