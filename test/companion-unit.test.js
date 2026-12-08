import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { VirtualCompanion } from '../src/companion/companion.js';
import { FrameDecoder, encodeFrame } from '../src/companion/tcp.js';
import { readPacket, encryptThenMac, macThenDecrypt, writePacket, encodeAdvertData } from '../src/companion/codec.js';
import { encodeDirectText, decodeDirectText, sharedSecret } from '../src/direct.js';
import { decryptAnonymousRequest, encryptPeerPayload } from '../src/peer.js';
import { encodeChannelText } from '../src/channel.js';
import { encodeAdvert } from '../src/identity.js';

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
function identityFrom(seed) {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32), seed };
}
const self = identityFrom(Buffer.alloc(32, 1));
const peer = identityFrom(Buffer.alloc(32, 2));
const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };

function harness() {
  const sent = [], frames = [];
  const companion = new VirtualCompanion({ identity: self, transmit: async bytes => { sent.push(bytes); }, txIntervalMs: 0 });
  companion.attachClient({ writeFrame: f => frames.push(f) });
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));
  const take = code => { const i = frames.findIndex(f => f[0] === code); return i < 0 ? null : frames.splice(i, 1)[0]; };
  return { companion, sent, frames, tick, take };
}
function addContact(companion, identity, type = 1, name = 'Peer') {
  const f = Buffer.alloc(148); f[0] = 9; identity.publicKey.copy(f, 1); f[33] = type; f[35] = 0xff; f.write(name, 100);
  companion.handleFrame(f);
}

test('encryptThenMac/macThenDecrypt match the firmware-vetted direct message encoder', () => {
  const secret = sharedSecret(self.seed, peer.publicKey);
  const body = Buffer.concat([u32(123), Buffer.from([0]), Buffer.from('hello')]);
  const expected = encodeDirectText(self.seed, peer.publicKey, 'hello', 123).packet;
  assert.deepEqual(encryptThenMac(secret, body), expected.subarray(4));
  assert.deepEqual(macThenDecrypt(secret, expected.subarray(4)).subarray(0, body.length), body);
});

test('incoming firmware-format DM is queued and acknowledged with the expected hash', async () => {
  const { companion, sent, tick, take } = harness();
  addContact(companion, peer);
  companion.handleFrame(Buffer.from([22, 3]));
  const { packet, ack } = encodeDirectText(peer.seed, self.publicKey, 'hi there', 1000);
  companion.receive(packet);
  assert.ok(take(0x83));
  companion.handleFrame(Buffer.from([10]));
  const msg = take(16);
  assert.equal(msg.subarray(16).toString(), 'hi there');
  await new Promise(resolve => setTimeout(resolve, 250));
  // flood-received DM: the ACK travels inside an encrypted PATH return
  const reply = readPacket(sent.at(-1));
  assert.equal(reply.payloadType, 8);
  const plain = macThenDecrypt(sharedSecret(peer.seed, self.publicKey), reply.payload.subarray(2));
  assert.equal(plain[0], 0); // empty inbound path
  assert.equal(plain[1], 3); // extra type ACK
  assert.deepEqual(plain.subarray(2, 6), ack);
  companion.close();
});

test('outgoing DM decodes with the independent decoder and its ACK is matched', async () => {
  const { companion, sent, tick, take } = harness();
  addContact(companion, peer);
  companion.handleFrame(Buffer.concat([Buffer.from([2, 0, 0]), u32(555), peer.publicKey.subarray(0, 6), Buffer.from('yo')]));
  const resp = take(6);
  await tick();
  const dm = decodeDirectText(readPacket(sent[0]), peer.seed, [self.publicKey]);
  assert.equal(dm.text, 'yo'); assert.equal(dm.timestamp, 555);
  assert.deepEqual(resp.subarray(2, 6), dm.ack);
  companion.receive(Buffer.concat([Buffer.from([0x0d, 0]), dm.ack]));
  assert.deepEqual(take(0x82).subarray(1, 5), dm.ack);
  companion.close();
});

test('room login request and response', async () => {
  const room = identityFrom(Buffer.alloc(32, 3));
  const { companion, sent, tick, take } = harness();
  addContact(companion, room, 3, 'Room');
  companion.handleFrame(Buffer.concat([Buffer.from([26]), room.publicKey, Buffer.from('pw')]));
  assert.equal(take(6)[0], 6);
  await tick();
  const req = readPacket(sent[0]);
  assert.equal(req.payloadType, 7);
  const secret = sharedSecret(room.seed, self.publicKey);
  const data = decryptAnonymousRequest(secret, room.publicKey[0], self.publicKey, req.payload);
  assert.equal(data.subarray(8, 10).toString(), 'pw');
  const response = Buffer.concat([u32(42), Buffer.from([0, 0, 1, 2, 0, 0, 0, 0, 9])]);
  companion.receive(Buffer.concat([Buffer.from([0x06, 0]), encryptPeerPayload(secret, self.publicKey[0], room.publicKey[0], response)]));
  const ok = take(0x85);
  assert.ok(ok);
  assert.equal(ok[1], 1);
  assert.deepEqual(ok.subarray(2, 8), room.publicKey.subarray(0, 6));
  companion.close();
});

test('channel messages from the existing encoder are delivered on the right index', () => {
  const { companion, take } = harness();
  companion.handleFrame(Buffer.from([22, 3]));
  companion.receive(encodeChannelText(Buffer.from('8b3387e9c5cdea6ac9e5edbaa115cd72', 'hex'), 'Someone', 'public hello', 77));
  companion.handleFrame(Buffer.from([10]));
  const msg = take(17);
  assert.equal(msg[4], 0);
  assert.equal(msg.readUInt32LE(7), 77);
  assert.equal(msg.subarray(11).toString(), 'Someone: public hello');
  companion.close();
});

test('adverts are verified, replays ignored and manual-add mode reports NEW_ADVERT', () => {
  const { companion, take } = harness();
  const advert = ts => writePacket({ routeType: 1, payloadType: 4, payload: encodeAdvert(peer, ts, encodeAdvertData(2, 'Repeater', { lat: 1, lon: 2 })) });
  companion.receive(advert(10));
  assert.deepEqual(take(0x80).subarray(1), peer.publicKey);
  companion.receive(advert(10));
  assert.equal(take(0x80), null);
  const forged = advert(11); forged[forged.length - 1] ^= 1;
  companion.receive(forged);
  assert.equal(take(0x80), null);
  companion.handleFrame(Buffer.from([15, ...peer.publicKey]));
  companion.handleFrame(Buffer.from([38, 1]));
  companion.receive(advert(12));
  const discovered = take(0x8a);
  assert.equal(discovered.subarray(100, 108).toString(), 'Repeater');
  assert.equal(discovered.readInt32LE(136), 1);
  companion.close();
});

test('frame decoder handles split chunks and skips frames for the other direction', () => {
  const frames = [];
  const decoder = new FrameDecoder(f => frames.push(f));
  const stream = Buffer.concat([encodeFrame(Buffer.from([1, 2, 3]), 0x3c), encodeFrame(Buffer.from([9]), 0x3e), encodeFrame(Buffer.from([22, 3]), 0x3c)]);
  for (const byte of stream) decoder.push(Buffer.from([byte]));
  assert.deepEqual(frames.map(f => [...f]), [[1, 2, 3], [22, 3]]);
});
