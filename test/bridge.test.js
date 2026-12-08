import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, decodeFrame } from '../src/bridge.js';

test('EastMesh frame matches firmware Fletcher checksum and XOR framing', () => {
  const packet = Buffer.from([0x11, 0x00, 0x41, 0x42, 0x43]);
  const frame = encodeFrame(packet, 'key');
  assert.equal(frame.toString('hex'), 'c03e8bb2686b243b28');
  assert.deepEqual(decodeFrame(frame, 'key'), packet);
});

test('corrupt frames and wrong secrets are rejected', () => {
  const frame = encodeFrame(Buffer.from('1100414243', 'hex'), 'key');
  assert.throws(() => decodeFrame(frame, 'bad'), /checksum/);
  const corrupt = Buffer.from(frame); corrupt[5] ^= 1;
  assert.throws(() => decodeFrame(corrupt, 'key'), /checksum/);
  assert.throws(() => decodeFrame(Buffer.from('00000000000000', 'hex'), 'key'), /Invalid/);
  assert.throws(() => encodeFrame(Buffer.alloc(2), 'key'), /length/);
  assert.throws(() => encodeFrame(Buffer.alloc(3), 'x'.repeat(16)), /secret/);
});

test('empty secret follows firmware no-XOR behavior', () => {
  const packet = Buffer.from('1100414243', 'hex');
  assert.deepEqual(decodeFrame(encodeFrame(packet, ''), ''), packet);
});
