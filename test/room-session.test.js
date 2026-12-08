import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomSession } from '../src/room-session.js';

test('login emits firmware plaintext and requires authenticated response', () => {
  const s = new RoomSession({ publicKey: Buffer.alloc(32, 1), syncSince: 3 });
  assert.equal(s.login(10, 'pw').toString('hex'), '0a000000030000007077');
  assert.equal(s.state, 'login-pending');
  assert.throws(() => s.acceptLoginResponse(Buffer.from('14000000000001010000000001', 'hex'), false));
  assert.equal(s.state, 'login-pending');
  assert.deepEqual(s.acceptLoginResponse(Buffer.from('14000000000001010000000001', 'hex'), true), { timestamp: 20, legacyKeepAlive: 0, role: 1, permissions: 1, firmwareVersion: 1 });
  assert.equal(s.state, 'connected');
});


test('authenticated push returns ACK without advancing cursor before commit', () => {
  const s = new RoomSession({ publicKey: Buffer.alloc(32, 1), syncSince: 3 });
  s.login(10, ''); s.acceptLoginResponse(Buffer.from('14000000000001010000000001', 'hex'), true);
  const plain = Buffer.from('040000000801020304686900000000', 'hex');
  assert.throws(() => s.receivePost(plain, false));
  const post = s.receivePost(plain, true);
  assert.equal(post.text, 'hi');
  assert.equal(post.timestamp, 4);
  assert.equal(post.ack.toString('hex'), '02ee7110');
  assert.equal(s.syncSince, 3);
  s.commitPost(post);
  assert.equal(s.syncSince, 4);
  assert.equal(s.receivePost(plain, true).duplicate, true);
  assert.throws(() => s.receivePost(Buffer.from('0300000008010203046869', 'hex'), true), /cursor/);
});

test('keepalive uses direct-only layout and monotonic request timestamps', () => {
  const s = new RoomSession({ publicKey: Buffer.alloc(32, 1), syncSince: 3 });
  assert.throws(() => s.keepAlive(11, true));
  s.login(10, ''); s.acceptLoginResponse(Buffer.from('14000000000001010000000001', 'hex'), true);
  assert.throws(() => s.keepAlive(11, false));
  assert.throws(() => s.keepAlive(10, true));
  assert.equal(s.keepAlive(11, true).data.toString('hex'), '0b0000000203000000');
  assert.throws(() => s.login(11, ''));
});
