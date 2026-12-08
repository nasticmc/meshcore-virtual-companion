import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Aedes } from 'aedes';
import { once } from 'node:events';
import { BridgeReceiver } from '../src/receiver.js';

test('starts disconnected when the broker is unavailable and reconnects once it appears', async () => {
  const reserved=net.createServer(); await new Promise(r=>reserved.listen(0,'127.0.0.1',r)); const port=reserved.address().port; await new Promise(r=>reserved.close(r));
  const receiver=new BridgeReceiver(`mqtt://127.0.0.1:${port}`,'key'); const status=[]; receiver.on('status',s=>status.push(s));
  let broker,server;
  try {
    await receiver.connect();
    broker=await Aedes.createBroker();server=net.createServer(broker.handle);await new Promise(r=>server.listen(port,'127.0.0.1',r));
    for(let i=0;i<20&&!status.includes('connected');i++)await new Promise(r=>setTimeout(r,150));
    assert.ok(status.includes('reconnecting'));assert.ok(status.includes('connected'));
  } finally { await receiver.close();if(server)await new Promise(r=>server.close(r));if(broker)await broker.close(); }
});


test('rejected subscription does not report a connected receiver', async () => {
  const broker = await Aedes.createBroker();
  broker.authorizeSubscribe = (client, sub, done) => done(new Error('denied'));
  const server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const receiver = new BridgeReceiver(`mqtt://127.0.0.1:${server.address().port}`, 'key');
  const status=[];receiver.on('status',s=>status.push(s));
  try { await receiver.connect(); await new Promise(r=>setTimeout(r,50));assert.ok(!status.includes('connected')); }
  finally { await receiver.close(); await new Promise(r=>server.close(r)); await broker.close(); }
});

test('status returns to connected after a broker disconnect and resubscribe', async () => {
  const broker = await Aedes.createBroker();
  const server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const receiver = new BridgeReceiver(`mqtt://127.0.0.1:${server.address().port}`, 'key');
  try {
    await receiver.connect();
    for(let i=0;i<20&&!Object.keys(broker.clients).length;i++)await new Promise(r=>setTimeout(r,25));
    const status = [];
    receiver.on('status', s => status.push(s));
    const client = Object.values(broker.clients)[0];
    client.conn.destroy();
    await new Promise(r=>setTimeout(r,1600));
    assert.deepEqual(status.filter(s=>s==='connected'), ['connected']);
  } finally { await receiver.close(); await new Promise(r=>server.close(r)); await broker.close(); }
});
