import test from 'node:test';
import assert from 'node:assert/strict';
import * as direct from '../src/direct.js';

test('shared secret matches firmware ed25519 C implementation', () => {
  const seed = Buffer.alloc(32);
  const peer = Buffer.from('cecc1507dc1ddd7295951c290888f095adb9044d1b73d696e6df065d683bd4fc', 'hex');
  assert.equal(direct.sharedSecret(seed, peer).toString('hex'), 'c6b0011b17046c7265eee3aa6ed62cd8da5e387400a3cbb07357fe072eb00273');
});

import { parsePacket } from '../src/packet.js';
const a = Buffer.alloc(32), b = Buffer.from([1, ...Array(31).fill(0)]);
const pubA = Buffer.from('3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29', 'hex');
const pubB = Buffer.from('cecc1507dc1ddd7295951c290888f095adb9044d1b73d696e6df065d683bd4fc', 'hex');
test('direct text packet and ACK round trip between firmware identities', () => {
  const sent = direct.encodeDirectText(a, pubB, 'hello', 123, 5);
  const received = direct.decodeDirectText(parsePacket(sent.packet), b, [pubA]);
  assert.equal(received.text, 'hello'); assert.equal(received.timestamp, 123);
  assert.equal(received.attempt, 5); assert.deepEqual(received.ack, sent.ack);
  assert.deepEqual(direct.decodeAck(parsePacket(direct.encodeAck(sent.ack))), sent.ack);
});
test('reject invalid ciphertext, candidates and key collisions', () => {
  const {packet} = direct.encodeDirectText(a, pubB, 'hello', 123);
  const corrupted = Buffer.from(packet); corrupted[5] ^= 1;
  assert.throws(() => direct.decodeDirectText(parsePacket(corrupted), b, [pubA]));
  assert.throws(() => direct.decodeDirectText(parsePacket(packet), b, [pubA, pubA]), /ambiguous/i);
  assert.throws(() => direct.sharedSecret(a, Buffer.alloc(32, 255)));
  assert.throws(() => direct.encodeDirectText(a, pubB, 'x'.repeat(161), 1));
});

test('packet matches independent OpenSSL AES vector and ACK digest', () => {
 const out = direct.encodeDirectText(a, pubB, 'hello', 123, 5);
 assert.equal(out.packet.toString('hex'), '0900ce3bbf7ae4821fbf85fe8346d67a9996b932e514');
 assert.equal(out.ack.toString('hex'), 'b44f7119');
});
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { encodeAdvert } from '../src/identity.js';
test('accept only correctly signed adverts', () => {
 const privateKey = createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),a]),format:'der',type:'pkcs8'});
 const payload = encodeAdvert({privateKey,publicKey:pubA}, 123, Buffer.from('test'));
 assert.deepEqual(direct.verifyAdvert(payload).publicKey, pubA);
 payload[101] ^= 1; assert.throws(() => direct.verifyAdvert(payload));
});
