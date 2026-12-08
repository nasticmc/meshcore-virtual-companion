// End-to-end: two virtual companions share an in-process MQTT broker, and each is
// driven over TCP with the companion protocol exactly as a MeshCore app would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Aedes } from 'aedes';
import { startCompanion } from '../src/companion-main.js';
import { encodeFrame } from '../src/companion/tcp.js';

class App {
  constructor(port) {
    this.frames = []; this.waiters = []; this.buffer = Buffer.alloc(0);
    this.socket = net.connect(port, '127.0.0.1');
    this.socket.on('data', chunk => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length >= 3 && this.buffer.length >= 3 + this.buffer.readUInt16LE(1)) {
        assert.equal(this.buffer[0], 0x3e);
        const frame = this.buffer.subarray(3, 3 + this.buffer.readUInt16LE(1));
        this.buffer = this.buffer.subarray(3 + frame.length);
        this.frames.push(Buffer.from(frame)); this.flush();
      }
    });
  }
  ready() { return new Promise(resolve => this.socket.once('connect', resolve)); }
  send(...bytes) { this.socket.write(encodeFrame(Buffer.concat(bytes.map(b => (typeof b === 'number' ? Buffer.from([b]) : b))), 0x3c)); }
  flush() {
    for (const waiter of [...this.waiters]) {
      const idx = this.frames.findIndex(waiter.match);
      if (idx >= 0) { this.waiters.splice(this.waiters.indexOf(waiter), 1); clearTimeout(waiter.timer); waiter.resolve(this.frames.splice(idx, 1)[0]); }
    }
  }
  next(code, timeout = 3000) {
    return new Promise((resolve, reject) => {
      const waiter = { match: f => f[0] === code, resolve };
      waiter.timer = setTimeout(() => reject(new Error(`Timed out waiting for frame 0x${code.toString(16)}`)), timeout);
      this.waiters.push(waiter); this.flush();
    });
  }
  async request(code, ...bytes) { this.frames = this.frames.filter(f => f[0] >= 0x80); this.send(...bytes); return this.next(code); }
  close() { this.socket.destroy(); }
}

const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };

async function node(url, dir) {
  const logs = [];
  const running = await startCompanion({ MQTT_URL: url, BRIDGE_SECRET: 'secret', STATE_DIR: dir, TCP_PORT: '0', ENABLE_SEND: '1', TX_INTERVAL_MS: '0' }, m => logs.push(m));
  const app = new App(running.tcp.server.address().port);
  await app.ready();
  return { running, app, logs };
}

test('two virtual companions exchange adverts, DMs with ACKs and channel messages over MQTT', async () => {
  const broker = await Aedes.createBroker();
  const server = net.createServer(broker.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `mqtt://127.0.0.1:${server.address().port}`;
  const dirA = mkdtempSync(join(tmpdir(), 'vc-a-')), dirB = mkdtempSync(join(tmpdir(), 'vc-b-'));
  let a, b;
  try {
    a = await node(url, dirA); b = await node(url, dirB);

    // App handshake
    const info = await a.app.request(13, 22, 3);
    assert.equal(info[1], 14);
    assert.match(info.subarray(60, 80).toString(), /^v1\./);
    await b.app.request(13, 22, 3);
    assert.equal((await a.app.request(0, 8, Buffer.from('Alice')))[0], 0);
    assert.equal((await b.app.request(0, 8, Buffer.from('Bob')))[0], 0);
    const selfA = await a.app.request(5, 1, Buffer.alloc(7), Buffer.from('test'));
    const selfB = await b.app.request(5, 1, Buffer.alloc(7), Buffer.from('test'));
    const keyA = selfA.subarray(4, 36), keyB = selfB.subarray(4, 36);
    assert.equal(selfA.subarray(58).toString(), 'Alice');

    // Adverts: each side auto-adds the other
    const advertAtB = b.app.next(0x80);
    assert.equal((await a.app.request(0, 7, 1))[0], 0);
    assert.deepEqual((await advertAtB).subarray(1), keyA);
    const advertAtA = a.app.next(0x80);
    await b.app.request(0, 7, 1);
    assert.deepEqual((await advertAtA).subarray(1), keyB);

    b.app.send(4);
    await b.app.next(2);
    const contact = await b.app.next(3);
    assert.deepEqual(contact.subarray(1, 33), keyA);
    assert.equal(contact[33], 1); // chat node
    assert.equal(contact[35], 0xff); // no path yet
    assert.equal(contact.subarray(100, 105).toString(), 'Alice');
    await b.app.next(4);

    // Direct message A -> B, acknowledged by B
    const waitingAtB = b.app.next(0x83);
    const confirmedAtA = a.app.next(0x82);
    const pathAtA = a.app.next(0x81);
    const pathAtB = b.app.next(0x81, 5000);
    const sent = await a.app.request(6, 2, 0, 0, u32(1_700_000_000), keyB.subarray(0, 6), Buffer.from('hello Bob'));
    assert.equal(sent[1], 1); // flood, no path known yet
    await waitingAtB;
    const msg = await b.app.request(16, 10);
    assert.deepEqual(msg.subarray(4, 10), keyA.subarray(0, 6));
    assert.equal(msg[11], 0); // plain text
    assert.equal(msg.readUInt32LE(12), 1_700_000_000);
    assert.equal(msg.subarray(16).toString(), 'hello Bob');
    assert.equal((await b.app.request(10, 10)).length, 1);
    assert.deepEqual((await pathAtA).subarray(1), keyB); // B's ACK returned a path
    assert.deepEqual((await confirmedAtA).subarray(1, 5), sent.subarray(2, 6));

    // A now has a direct (zero-hop) path to B, so the next message is sent direct
    const second = await a.app.request(6, 2, 0, 0, u32(1_700_000_001), keyB.subarray(0, 6), Buffer.from('again'));
    assert.equal(second[1], 0);
    assert.deepEqual((await a.app.next(0x82)).subarray(1, 5), second.subarray(2, 6));

    // Public channel message
    const channelAtB = b.app.next(0x83);
    assert.equal((await a.app.request(0, 3, 0, 0, u32(1_700_000_002), Buffer.from('hi all')))[0], 0);
    await channelAtB;
    const again = await b.app.request(16, 10);
    assert.equal(again.subarray(16).toString(), 'again');
    assert.equal(again[10], 0xff); // arrived direct
    const chan = await b.app.request(17, 10);
    assert.equal(chan[4], 0);
    assert.equal(chan.subarray(11).toString(), 'Alice: hi all');

    // Channel configuration round trip
    const secret = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const name = Buffer.alloc(32); name.write('#test');
    assert.equal((await a.app.request(0, 32, 3, name, secret))[0], 0);
    const ch = await a.app.request(18, 31, 3);
    assert.equal(ch.subarray(2, 7).toString(), '#test');
    assert.deepEqual(ch.subarray(34, 50), secret);

    // Signing with the node identity
    await a.app.request(19, 33);
    assert.equal((await a.app.request(0, 34, Buffer.from('data')))[0], 0);
    assert.equal((await a.app.request(20, 35)).length, 65);

    // Unknown commands are rejected like the firmware does
    assert.deepEqual([...(await a.app.request(1, 200))], [1, 1]);

    assert.deepEqual((await pathAtB).subarray(1), keyA); // reciprocal path from A

    // State survives a restart: B still knows Alice
    b.app.close(); await b.running.close();
    b = await node(url, dirB);
    const byKey = await b.app.request(3, 30, keyA);
    assert.equal(byKey.subarray(100, 105).toString(), 'Alice');
    assert.notEqual(byKey[35], 0xff); // learned path persisted
  } finally {
    for (const n of [a, b]) { n?.app.close(); await n?.running.close(); }
    await new Promise(resolve => server.close(resolve));
    await broker.close();
    rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true });
  }
});

test('read-only mode answers transmit commands with RESP_CODE_DISABLED', async () => {
  const broker = await Aedes.createBroker();
  const server = net.createServer(broker.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(join(tmpdir(), 'vc-ro-'));
  const running = await startCompanion({ MQTT_URL: `mqtt://127.0.0.1:${server.address().port}`, BRIDGE_SECRET: 'secret', STATE_DIR: dir, TCP_PORT: '0' }, () => {});
  const app = new App(running.tcp.server.address().port);
  try {
    await app.ready();
    assert.deepEqual([...(await app.request(15, 7, 1))], [15]);
    assert.deepEqual([...(await app.request(15, 3, 0, 0, u32(1), Buffer.from('x')))], [15]);
  } finally {
    app.close(); await running.close();
    await new Promise(resolve => server.close(resolve)); await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
