import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeRoomLogin, encodeRoomKeepAlive, decodeRoomPost, roomAck } from '../src/room.js';

// Byte layouts independently transcribed from BaseChatMesh.cpp and simple_room_server/MyMesh.cpp.
test('room login and keep-alive plaintext layouts', () => {
  assert.equal(encodeRoomLogin(0x12345678, 0x01020304, 'abc').toString('hex'), '7856341204030201616263');
  assert.equal(encodeRoomKeepAlive(0x12345678, 0x01020304).toString('hex'), '785634120204030201');
  assert.throws(() => encodeRoomLogin(1, 0, 'a'.repeat(16)));
});
test('signed room post parses padding and derives ACK over unpadded bytes', () => {
  const data = Buffer.from('785634120b010203046869000000', 'hex');
  const key = Buffer.alloc(32, 0x11);
  const post = decodeRoomPost(data);
  assert.equal(post.timestamp, 0x12345678);
  assert.equal(post.attempt, 3);
  assert.equal(post.authorPrefix.toString('hex'), '01020304');
  assert.equal(post.text, 'hi');
  assert.equal(roomAck(post.ackData, key).toString('hex'), 'dcad2fc3');
  assert.throws(() => decodeRoomPost(Buffer.from('000000000001020304', 'hex')));
});
