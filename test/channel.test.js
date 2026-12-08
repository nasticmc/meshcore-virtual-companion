import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePacket } from '../src/packet.js';
import { decodeChannelText, encodeChannelText } from '../src/channel.js';

// Ciphertext and HMAC generated independently using openssl enc/dgst using
// firmware's AES-128-ECB zero padding and HMAC-SHA256 key conventions.
const secret = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const packetHex = '1500bedfd4325bd6e4b56de6e9dc4a9634c6b3d7026c0bdf9ac27cd83cc7396849eea7bfc2';
test('constructs exact independent firmware-format channel packet', () => {
  assert.equal(encodeChannelText(secret, 'Alice', 'hello', 1000).toString('hex'), packetHex);
});

test('rejects invalid names, empty text and oversized UTF-8 without truncation', () => {
  assert.throws(() => encodeChannelText(secret, '', 'hello', 1000), /name/i);
  assert.throws(() => encodeChannelText(secret, 'A\0B', 'hello', 1000), /name/i);
  assert.throws(() => encodeChannelText(secret, 'Alice', ' ', 1000), /text/i);
  assert.throws(() => encodeChannelText(secret, 'Alice', 'é'.repeat(80), 1000), /long/i);
  assert.throws(() => encodeChannelText(secret, 'Alice', 'ok', 2 ** 32), /timestamp/i);
});

test('decodes independently generated MeshCore channel text vector', () => {
  assert.deepEqual(decodeChannelText(parsePacket(Buffer.from(packetHex, 'hex')), secret), {timestamp: 1000, text: 'Alice: hello'});
});
test('rejects tampered ciphertext and wrong key', () => {
  const data = Buffer.from(packetHex, 'hex'); data[7] ^= 1;
  assert.throws(() => decodeChannelText(parsePacket(data), secret), /MAC/);
  assert.throws(() => decodeChannelText(parsePacket(Buffer.from(packetHex, 'hex')), Buffer.alloc(16)), /hash|MAC/);
});
test('rejects group text when packet has wrong payload type', () => {
  assert.throws(() => decodeChannelText(parsePacket(Buffer.from('1100414243', 'hex')), secret), /group text/i);
});
