import test from 'node:test';
import assert from 'node:assert/strict';
import * as peer from '../src/peer.js';

// AES-128-ECB and HMAC-SHA256 independently generated with OpenSSL/Python.
test('firmware PATH ACK vector encrypts and decrypts', () => {
  const secret = Buffer.from([...Array(32).keys()]);
  const payload = Buffer.from('1122c796ef9436f48e4e75c1727dd4bf5fce88c3', 'hex');
  const plain = Buffer.from('02aabb0301020304', 'hex');
  assert.deepEqual(peer.encryptPeerPayload(secret, 0x11, 0x22, plain), payload);
  assert.deepEqual(peer.decryptPeerPayload(secret, 0x11, 0x22, payload), Buffer.from('02aabb03010203040000000000000000', 'hex'));
  const result = peer.decodePathReturn(plain);
  assert.equal(result.pathLength, 2);
  assert.deepEqual(result.path, Buffer.from('aabb','hex'));
  assert.deepEqual(result.ack, Buffer.from('01020304','hex'));
});

test('path return encoder supports ACK and deterministic reciprocal routing', () => {
  assert.deepEqual(peer.encodePathReturn(2, Buffer.from('aabb','hex'), 3, Buffer.from('01020304','hex')), Buffer.from('02aabb0301020304','hex'));
  const secret = Buffer.alloc(32, 7);
  const inbound = {routeType:1, pathLength:2, path:Buffer.from('aabb','hex')};
  const returned = {pathLength:1, path:Buffer.from('cc','hex')};
  const bytes = peer.encodeReciprocalPathReturn(secret, 1, 2, inbound, returned, Buffer.from('11223344','hex'));
  assert.deepEqual(bytes.subarray(0,3), Buffer.from('2201cc','hex'));
  assert.deepEqual(peer.decodePathReturn(peer.decryptPeerPayload(secret, 1, 2, bytes.subarray(3))).path, inbound.path);
  assert.equal(peer.encodeReciprocalPathReturn(secret, 1, 2, {...inbound,routeType:2}, returned, Buffer.alloc(4)), null);
});

test('generic encrypted datagrams support room requests and responses', async () => {
  const {parsePacket} = await import('../src/packet.js');
  const {encodeRoomLogin} = await import('../src/room.js');
  const secret = Buffer.alloc(32, 1), login = encodeRoomLogin(1, 2, 'pass');
  for (const type of [0,1,2]) {
    const packet = parsePacket(peer.encodePeerDatagram(type, secret, 9, 8, login));
    assert.equal(packet.payloadType, type);
    assert.deepEqual(peer.decryptPeerPayload(secret, 9, 8, packet.payload).subarray(0,login.length), login);
  }
});

test('rejects malformed and tampered inputs without unsafe reads', () => {
  const secret=Buffer.alloc(32,1), payload=peer.encryptPeerPayload(secret,1,2,Buffer.from([1]));
  payload[4] ^= 1;
  assert.throws(() => peer.decryptPeerPayload(secret,1,2,payload));
  assert.throws(() => peer.decodePathReturn(Buffer.from([0xc0,0])));
  assert.throws(() => peer.decodePathReturn(Buffer.from([2,1])));
  assert.throws(() => peer.decodePathReturn(Buffer.from([0,3,1])));
  assert.throws(() => peer.encodePathReturn(2,Buffer.from([1]),3,Buffer.alloc(4)));
  assert.throws(() => peer.encodePeerDatagram(8,secret,1,2,Buffer.from([1])));
});

test('encrypted flood path return carries an ACK and preserves padding', async () => {
  const {parsePacket} = await import('../src/packet.js');
  const secret=Buffer.alloc(32,4);
  const wire=peer.encodeEncryptedPathReturn(secret, 2, 3, 0x41, Buffer.from('aabb','hex'), 3, Buffer.from('010203040506','hex'));
  const packet=parsePacket(wire);
  assert.equal(packet.payloadType,8);
  const path=peer.decodePathReturn(peer.decryptPeerPayload(secret,2,3,packet.payload));
  assert.equal(path.pathLength,0x41);
  assert.deepEqual(path.path, Buffer.from('aabb','hex'));
  assert.deepEqual(path.ack,Buffer.from('01020304','hex'));
});

test('anonymous room login uses the firmware ANON_REQ envelope', async () => {
 const {parsePacket}=await import('../src/packet.js'); const secret=Buffer.alloc(32,1), sender=Buffer.alloc(32,2), plain=Buffer.from('01000000000000007077','hex');
 const packet=parsePacket(peer.encodeAnonymousRequest(secret,9,sender,plain));
 assert.equal(packet.payloadType,7);assert.equal(packet.routeType,1);assert.equal(packet.payload[0],9);assert.deepEqual(packet.payload.subarray(1,33),sender);
 assert.deepEqual(peer.decryptAnonymousRequest(secret,9,sender,packet.payload).subarray(0,plain.length),plain);
});
