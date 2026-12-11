// Behaviour checked against MeshCore's examples/companion_radio firmware (MyMesh.cpp,
// BaseChatMesh.cpp, SerialWifiInterface.cpp), for the parts an app can observe over TCP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { VirtualCompanion } from '../src/companion/companion.js';
import { CompanionTcpServer, FrameDecoder, encodeFrame } from '../src/companion/tcp.js';
import { encryptThenMac, macThenDecrypt, readPacket, writePacket, isValidUtf8TextAndPadding } from '../src/companion/codec.js';
import { ftoa, ftoa3 } from '../src/companion/node-cli.js';
import { sharedSecret } from '../src/direct.js';

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
function identityFrom(seed) {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32), seed };
}
const self = identityFrom(Buffer.alloc(32, 1));
const peer = identityFrom(Buffer.alloc(32, 2));
const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
const OK = 0, ERR = 1;

function harness(options = {}) {
  const sent = [], frames = [];
  const companion = new VirtualCompanion({ identity: self, transmit: async bytes => { sent.push(bytes); }, txIntervalMs: 0, ...options });
  const client = { writeFrame: f => frames.push(f), closed: false, close() { this.closed = true; } };
  companion.attachClient(client);
  const send = (...bytes) => { frames.length = 0; companion.handleFrame(Buffer.from(bytes.flat())); return frames.shift(); };
  const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
  return { companion, client, sent, frames, send, tick };
}
function addContact(companion, identity, { type = 1, flags = 0, name = 'Peer' } = {}) {
  const f = Buffer.alloc(148); f[0] = 9; identity.publicKey.copy(f, 1); f[33] = type; f[34] = flags; f[35] = 0xff; f.write(name, 100);
  companion.handleFrame(f);
}
const cli = (h, line) => { const r = h.send(66, [...Buffer.from(line)]); return r && r[0] === 29 ? r.subarray(1).toString() : r; };

test('frame decoder drops a header with a zero type or length on its own, like SerialWifiInterface', () => {
  const frames = [];
  const decoder = new FrameDecoder(f => frames.push(f));
  // type 0 with a length: only the 3 header bytes are consumed, the next bytes start a new header
  decoder.push(Buffer.from([0x00, 0x03, 0x00]));
  decoder.push(encodeFrame(Buffer.from([22, 3]), 0x3c));
  // zero length frame is ignored
  decoder.push(Buffer.from([0x3c, 0x00, 0x00]));
  // frames above MAX_FRAME_SIZE are skipped whole
  decoder.push(encodeFrame(Buffer.alloc(177, 7), 0x3c));
  decoder.push(encodeFrame(Buffer.from([5]), 0x3c));
  assert.deepEqual(frames.map(f => [...f]), [[22, 3], [5]]);
});

test('device info reports the firmware version, build date and stored client repeat flag', () => {
  const h = harness();
  let info = h.send(22, 3);
  assert.equal(info[0], 13); assert.equal(info[1], 14);
  assert.equal(info.subarray(8, 20).toString().replace(/\0+$/, ''), '3 Dec 2026');
  assert.equal(info.subarray(60, 80).toString().replace(/\0+$/, ''), 'v1.19.0');
  assert.equal(info[80], 0);
  // repeat is only allowed on the repeat frequencies
  assert.deepEqual([...h.send(11, [...u32(915000), ...u32(250000), 10, 5, 1])], [ERR, 6]);
  assert.deepEqual([...h.send(11, [...u32(918000), ...u32(250000), 10, 5, 1])], [OK]);
  info = h.send(22, 3);
  assert.equal(info[80], 1);
  h.companion.close();
});

test('set device time refuses a time earlier than the clock', () => {
  const h = harness({ now: () => 1_700_000_000_000 });
  assert.deepEqual([...h.send(6, [...u32(1_700_000_000)])], [OK]);
  assert.deepEqual([...h.send(6, [...u32(1_600_000_000)])], [ERR, 6]);
  h.companion.close();
});

test('reboot and factory reset need their confirmation text', () => {
  const h = harness();
  assert.deepEqual([...h.send(19)], [ERR, 1]);
  assert.deepEqual([...h.send(51)], [ERR, 1]);
  addContact(h.companion, peer);
  assert.equal(h.companion.contacts.size, 1);
  h.companion.handleFrame(Buffer.from([51, ...Buffer.from('reset')]));
  assert.equal(h.companion.contacts.size, 0);
  assert.equal(h.client.closed, true);
  h.companion.close();
});

test('private key export is the firmware 64-byte key, only when allowed', () => {
  assert.deepEqual([...harness().send(23)], [15]);
  const h = harness({ allowKeyExport: true });
  const reply = h.send(23);
  const expected = createHash('sha512').update(self.seed).digest();
  expected[0] &= 248; expected[31] &= 63; expected[31] |= 64;
  assert.equal(reply.length, 65);
  assert.deepEqual(reply.subarray(1), expected);
  assert.deepEqual([...h.send(24, [1, 2])], [ERR, 1]);
  assert.deepEqual([...h.send(24, [...Buffer.alloc(64)])], [15]);
  h.companion.close();
});

test('raw packets are parsed like Dispatcher::tryParsePacket and sent unchanged', async () => {
  const h = harness();
  const raw = writePacket({ routeType: 1, payloadType: 4, pathLen: 0, payload: Buffer.from('payload') });
  assert.deepEqual([...h.send(65, 0, [...raw])], [OK]);
  await h.tick();
  assert.deepEqual(h.sent.at(-1), raw);
  // an empty payload is accepted
  assert.deepEqual([...h.send(65, 0, 0x05, 0x00)], [OK]);
  // payload version 2 and path hash size 4 are refused
  assert.deepEqual([...h.send(65, 0, 0x85, 0x00, 1)], [ERR, 6]);
  assert.deepEqual([...h.send(65, 0, 0x05, 0xc1, 1, 2)], [ERR, 6]);
  // too short for the command
  assert.deepEqual([...h.send(65, 0, 0x05)], [ERR, 1]);
  h.companion.close();
});

test('raw packets answer TABLE_FULL when the transmit queue is full', () => {
  const h = harness({ txQueueLimit: 0 });
  assert.deepEqual([...h.send(65, 0, 0x05, 0x00, 1)], [ERR, 3]);
  h.companion.close();
});

test('every heard frame is logged to the app, even one that does not parse', () => {
  const h = harness();
  h.frames.length = 0;
  h.companion.receive(Buffer.from([0x85, 0x00, 1, 2, 3]));
  assert.deepEqual([...h.frames[0]], [0x88, 0, 0, 0x85, 0x00, 1, 2, 3]);
  h.companion.close();
});

test('the offline queue drops a new direct message when full of direct messages', () => {
  const h = harness();
  h.companion.offlineQueue = Array.from({ length: 256 }, (_, i) => Buffer.from([16, i & 0xff]));
  h.companion.queueFrame(Buffer.from([16, 0xaa]));
  assert.equal(h.companion.offlineQueue.length, 256);
  assert.equal(h.companion.offlineQueue.at(-1)[1], 255);
  // a queued channel message makes room instead
  h.companion.offlineQueue[3] = Buffer.from([17, 3]);
  h.companion.queueFrame(Buffer.from([16, 0xbb]));
  assert.equal(h.companion.offlineQueue.at(-1)[1], 0xbb);
  assert.ok(!h.companion.offlineQueue.some(f => f[0] === 17));
  h.companion.close();
});

test('CLI commands answer with the firmware wording and number formats', async () => {
  const h = harness();
  assert.equal(cli(h, 'ver'), 'v1.19.0 (Build: 3 Dec 2026)');
  assert.equal(cli(h, 'get radio'), '> 915.0,250,10,5');
  assert.equal(cli(h, 'get txdelay'), '> 0.5');
  assert.equal(cli(h, 'get direct.txdelay'), '> 0.1999999');
  assert.equal(cli(h, 'set af 9.5'), 'ERROR: af must be 0-9');
  assert.equal(cli(h, 'set af 2'), 'OK');
  assert.equal(cli(h, 'get dutycycle'), '> 33.3%');
  assert.equal(cli(h, 'set radio 869.525,62.5,8,8'), 'OK - reboot to apply');
  assert.equal(cli(h, 'get radio'), '> 869.5250244,62.5,8,8');
  assert.equal(cli(h, 'ab|get name'), `ab|> ${self.publicKey.subarray(0, 4).toString('hex')}`);
  assert.equal(cli(h, 'set name bad:name'), 'Error, bad chars');
  assert.equal(cli(h, 'set pin 1234'), '> pin is now 001234');
  assert.equal(cli(h, 'get tz.offset'), '> 0.0');
  assert.equal(cli(h, 'gps'), 'Error, gps provider not found');
  assert.equal(cli(h, 'frobnicate'), 'Unknown command');
  // reboot gives no reply, only a dropped connection
  assert.equal(cli(h, 'reboot'), undefined);
  await h.tick();
  assert.equal(h.client.closed, true);
  h.companion.close();
});

test('ftoa and ftoa3 reproduce StrHelper output', () => {
  assert.equal(ftoa(0), '0.0');
  assert.equal(ftoa(915), '915.0');
  assert.equal(ftoa(0.2), '0.1999999');
  assert.equal(ftoa(-1.25), '-1.25');
  assert.equal(ftoa3(7.8), '7.8');
  assert.equal(ftoa3(250), '250');
});

function cliCommandFrom(sender, text, timestamp = 1234) {
  const secret = sharedSecret(sender.seed, self.publicKey);
  const data = Buffer.concat([u32(timestamp), Buffer.from([3 << 2]), Buffer.from(text)]);
  const payload = Buffer.concat([Buffer.from([self.publicKey[0], sender.publicKey[0]]), encryptThenMac(secret, data)]);
  return writePacket({ routeType: 2, payloadType: 2, pathLen: 0, payload });
}

test('a CLI command from a contact is run only with the remote CLI permission', async () => {
  const h = harness();
  addContact(h.companion, peer, { flags: 0x10 });
  h.companion.receive(cliCommandFrom(peer, 'get name'));
  await h.tick(700);
  const reply = readPacket(h.sent.at(-1));
  assert.equal(reply.payloadType, 2);
  const plain = macThenDecrypt(sharedSecret(peer.seed, self.publicKey), reply.payload.subarray(2));
  assert.equal(plain[4] >> 2, 1); // TXT_TYPE_CLI_DATA
  assert.equal(plain.subarray(5, plain.indexOf(0, 5)).toString(), `> ${self.publicKey.subarray(0, 4).toString('hex')}`);
  h.companion.close();

  const g = harness();
  addContact(g.companion, peer);
  g.frames.length = 0;
  g.companion.receive(cliCommandFrom(peer, 'get name'));
  assert.ok(g.frames.some(f => f[0] === 0x83));
  assert.equal(g.send(10)[0], 7); // queued as a CLI_COMMAND message instead
  g.companion.close();
});

test('direct message text must pass the firmware UTF-8 and padding check', () => {
  assert.equal(isValidUtf8TextAndPadding(Buffer.from('héllo\0\0')), true);
  assert.equal(isValidUtf8TextAndPadding(Buffer.from([0x68, 0, 5, 0])), true); // extended attempt byte
  assert.equal(isValidUtf8TextAndPadding(Buffer.from([0x68, 0, 0, 5])), false);
  assert.equal(isValidUtf8TextAndPadding(Buffer.from([0x68, 0x01])), false); // control character
  assert.equal(isValidUtf8TextAndPadding(Buffer.from([0xc3])), false);
});

test('anonymous request targets can be looked up and removed like contacts', () => {
  const h = harness();
  const reply = h.send(57, [...peer.publicKey], 1, 2, 3);
  assert.equal(reply[0], 6);
  const contact = h.send(30, [...peer.publicKey]);
  assert.equal(contact[0], 3);
  assert.equal(contact[33], 0); // ADV_TYPE_NONE
  assert.deepEqual([...h.send(15, [...peer.publicKey])], [OK]);
  assert.deepEqual([...h.send(30, [...peer.publicKey])], [ERR, 2]);
  h.companion.close();
});

test('the TCP server never sends an oversized frame and closes the connection on reboot', async () => {
  const companion = new VirtualCompanion({ identity: self, transmit: async () => {}, txIntervalMs: 0 });
  const server = new CompanionTcpServer(companion, { host: '127.0.0.1', port: 0 });
  const { port } = await server.listen();
  const socket = net.connect(port, '127.0.0.1');
  await new Promise(resolve => socket.once('connect', resolve));
  const chunks = [];
  socket.on('data', c => chunks.push(c));
  const closed = new Promise(resolve => socket.once('close', resolve));
  await new Promise(resolve => setTimeout(resolve, 20));
  companion.writeFrame(Buffer.alloc(177, 1));
  socket.write(encodeFrame(Buffer.from([19]), 0x3c));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([...Buffer.concat(chunks)], [0x3e, 2, 0, ERR, 1]);
  socket.write(encodeFrame(Buffer.from([19, ...Buffer.from('reboot')]), 0x3c));
  await closed;
  await server.close();
  companion.close();
});
