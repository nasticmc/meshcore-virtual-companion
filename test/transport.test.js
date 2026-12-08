import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { once } from 'node:events';
import { BridgeReceiver } from '../src/receiver.js';
import { encodeFrame } from '../src/bridge.js';

test('receiver decodes a real broker frame and rejects malformed payloads', async () => {
  const broker = await Aedes.createBroker();
  const server = net.createServer(broker.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `mqtt://127.0.0.1:${server.address().port}`;
  const receiver = new BridgeReceiver(url, 'key');
  const publisher = mqtt.connect(url);
  try {
    await Promise.all([receiver.connect(), once(publisher, 'connect')]);
    let invalid = 0;
    receiver.on('invalid', () => invalid++);
    const delivered = once(receiver, 'packet');
    publisher.publish('meshcore/bridge/packets', Buffer.from('invalid'));
    const packet = Buffer.from('1100414243', 'hex');
    publisher.publish('meshcore/bridge/packets', encodeFrame(packet, 'key'));
    const [received] = await delivered;
    assert.deepEqual(received, packet);
    assert.equal(invalid, 1);
  } finally {
    await receiver.close();
    await publisher.endAsync(true);
    await new Promise(resolve => server.close(resolve));
    await broker.close();
  }
});
