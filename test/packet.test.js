import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePacket } from '../src/packet.js';

test('parses a transport-routed packet with two-byte path hashes', () => {
  const packet = parsePacket(Buffer.from('143412785642aabbccdd112233', 'hex'));
  assert.equal(packet.routeType, 0);
  assert.equal(packet.payloadType, 5);
  assert.deepEqual(packet.transportCodes, [0x1234, 0x5678]);
  assert.equal(packet.pathHashSize, 2);
  assert.equal(packet.path.toString('hex'), 'aabbccdd');
  assert.equal(packet.payload.toString('hex'), '112233');
});

test('rejects truncated, reserved and oversized paths and payloads', () => {
  for (const hex of ['','14','1400000000','15c001','1542010203','1500']) {
    assert.throws(() => parsePacket(Buffer.from(hex, 'hex')), /packet|path/i);
  }
  assert.throws(() => parsePacket(Buffer.concat([Buffer.from([0x15,0]), Buffer.alloc(185)])), /payload/i);
});
