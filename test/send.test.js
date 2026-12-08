import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { createApp } from '../src/app.js';
import { decodeFrame } from '../src/bridge.js';
import { parsePacket } from '../src/packet.js';
import { decodeChannelText } from '../src/channel.js';

test('send API publishes a valid channel packet only for same-origin permitted requests', async () => {
  const broker = await Aedes.createBroker();
  const server = net.createServer(broker.handle);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const url = `mqtt://127.0.0.1:${server.address().port}`;
  const key = '000102030405060708090a0b0c0d0e0f';
  const app = createApp({brokerUrl:url,bridgeSecret:'test',channelKey:key,sendEnabled:true});
  const watcher = mqtt.connect(url); const ready = once(watcher,'connect');
  try {
    await app.start(0); await ready; await watcher.subscribeAsync('meshcore/bridge/packets');
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const status=await (await fetch(base+'/api/status')).json();
    assert.ok(status.csrfToken);
    const send = (origin,body,token=status.csrfToken) => fetch(base+'/api/send',{method:'POST',headers:{'content-type':'application/json','origin':origin,'x-csrf-token':token},body:JSON.stringify(body)});
    assert.equal((await send(base,{name:'Alice',text:'hello'},'invalid')).status,403);
    assert.equal((await send('http://attacker.invalid',{name:'Alice',text:'hello'})).status,403);
    assert.equal((await fetch(base+'/api/send',{method:'POST',headers:{'content-type':'text/plain','origin':base},body:'{}'})).status,415);
    assert.equal((await fetch(base+'/api/send',{method:'POST',headers:{'content-type':'application/json','origin':base,'sec-fetch-site':'cross-site'},body:'{}'})).status,403);
    assert.equal((await send(base,{name:'Alice',text:' '})).status,400);
    const event=once(watcher,'message');
    const response=await send(base,{name:'Alice',text:'hello'});
    assert.equal(response.status,200);
    assert.equal((await response.json()).status,'published');
    const [,frame]=await event;
    const decoded=decodeChannelText(parsePacket(decodeFrame(frame,'test')),Buffer.from(key,'hex'));
    assert.equal(decoded.text,'Alice: hello');
    assert.equal((await send(base,{name:'Alice',text:'hello again'})).status,200);
  } finally {
    await watcher.endAsync(true); await app.close();
    await new Promise(r=>server.close(r)); await broker.close();
  }
});
