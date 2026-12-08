import { createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';

function checkSecret(secret) {
  if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new Error('Invalid secret');
}
function byte(n) { if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('Invalid byte'); }
function mac(secret, data) { return createHmac('sha256', secret).update(data).digest().subarray(0, 2); }
// The firmware's MAC is only 16 bits; successful authentication is not proof of identity.
export function encryptPeerPayload(secret, destination, source, data) {
  checkSecret(secret); byte(destination); byte(source);
  if (!Buffer.isBuffer(data) || !data.length || data.length > 176) throw new Error('Invalid plaintext');
  const padded = Buffer.alloc(Math.ceil(data.length / 16) * 16); data.copy(padded);
  const cipher = createCipheriv('aes-128-ecb', secret.subarray(0, 16), null); cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  return Buffer.concat([Buffer.from([destination, source]), mac(secret, encrypted), encrypted]);
}
export function decryptPeerPayload(secret, destination, source, payload) {
  checkSecret(secret); byte(destination); byte(source);
  if (!Buffer.isBuffer(payload) || payload.length < 20 || payload.length > 180 || (payload.length - 4) % 16 || payload[0] !== destination || payload[1] !== source) throw new Error('Invalid peer payload');
  const encrypted = payload.subarray(4);
  if (!timingSafeEqual(mac(secret, encrypted), payload.subarray(2, 4))) throw new Error('Invalid MAC');
  const cipher = createDecipheriv('aes-128-ecb', secret.subarray(0, 16), null); cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(encrypted), cipher.final()]);
}
export function encodeAnonymousRequest(secret, destination, senderPublicKey, data) {
  checkSecret(secret); byte(destination);
  if (!Buffer.isBuffer(senderPublicKey) || senderPublicKey.length !== 32 || !Buffer.isBuffer(data) || !data.length || data.length > 176) throw new Error('Invalid anonymous request');
  const padded=Buffer.alloc(Math.ceil(data.length/16)*16);data.copy(padded);const cipher=createCipheriv('aes-128-ecb',secret.subarray(0,16),null);cipher.setAutoPadding(false);const encrypted=Buffer.concat([cipher.update(padded),cipher.final()]);
  return Buffer.concat([Buffer.from([0x1d,0,destination]),senderPublicKey,mac(secret,encrypted),encrypted]);
}
export function decryptAnonymousRequest(secret, destination, senderPublicKey, payload) {
  checkSecret(secret);byte(destination);if(!Buffer.isBuffer(senderPublicKey)||senderPublicKey.length!==32||!Buffer.isBuffer(payload)||payload.length<51||payload.length>211||(payload.length-35)%16||payload[0]!==destination||!payload.subarray(1,33).equals(senderPublicKey))throw new Error('Invalid anonymous request');
  const encrypted=payload.subarray(35);if(!timingSafeEqual(mac(secret,encrypted),payload.subarray(33,35)))throw new Error('Invalid MAC');const cipher=createDecipheriv('aes-128-ecb',secret.subarray(0,16),null);cipher.setAutoPadding(false);return Buffer.concat([cipher.update(encrypted),cipher.final()]);
}
function pathBytes(length) {
  byte(length);
  const size = (length >> 6) + 1, count = length & 63;
  if (size === 4 || size * count > 64) throw new Error('Invalid path length');
  return size * count;
}
export function decodePathReturn(data) {
  if (!Buffer.isBuffer(data) || !data.length) throw new Error('Invalid path return');
  const length = data[0], size = pathBytes(length), end = 1 + size;
  if (end >= data.length) throw new Error('Truncated path return');
  const extraType = data[end] & 15, extra = Buffer.from(data.subarray(end + 1));
  if (extraType === 3 && extra.length < 4) throw new Error('Truncated ACK');
  return { pathLength: length, path: Buffer.from(data.subarray(1, end)), extraType, extra, ack: extraType === 3 ? Buffer.from(extra.subarray(0, 4)) : null };
}

// Empty extra is encoded as dummy type 0xff plus four caller-provided random bytes.
export function encodePathReturn(pathLength, path, extraType, extra) {
  const size = pathBytes(pathLength);
  if (!Buffer.isBuffer(path) || path.length !== size || !Buffer.isBuffer(extra)) throw new Error('Invalid path return');
  byte(extraType);
  if (!extra.length || size + extra.length + 5 > 166) throw new Error('Invalid path extra');
  return Buffer.concat([Buffer.from([pathLength]), path, Buffer.from([extraType]), extra]);
}
export function encodePeerDatagram(type, secret, destination, source, data) {
  if (![0, 1, 2].includes(type) || !Buffer.isBuffer(data) || data.length > 167) throw new Error('Invalid datagram');
  return Buffer.concat([Buffer.from([(type << 2) | 1, 0]), encryptPeerPayload(secret, destination, source, data)]);
}
// A flooded PATH is acknowledged with a direct PATH: its route uses the path
// learned from the return, while its plaintext carries the incoming flood path.
export function encodeReciprocalPathReturn(secret, destination, source, inbound, returned, random) {
  if (!inbound || !returned || ![0,1,2,3].includes(inbound.routeType)) throw new Error('Invalid route');
  if (inbound.routeType !== 1 && inbound.routeType !== 0) return null;
  if (!Buffer.isBuffer(random) || random.length !== 4 || !Buffer.isBuffer(returned.path) || returned.path.length !== pathBytes(returned.pathLength)) throw new Error('Invalid reciprocal path');
  const data = encodePathReturn(inbound.pathLength, inbound.path, 255, random);
  return Buffer.concat([Buffer.from([0x22, returned.pathLength]), returned.path, encryptPeerPayload(secret, destination, source, data)]);
}
export function encodeEncryptedPathReturn(secret, destination, source, pathLength, path, extraType, extra) {
  const data = encodePathReturn(pathLength, path, extraType, extra);
  return Buffer.concat([Buffer.from([0x21, 0]), encryptPeerPayload(secret, destination, source, data)]);
}
