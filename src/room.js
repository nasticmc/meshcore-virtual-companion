// Room application plaintext only. Encryption, authentication, routing and
// transport are deliberately the caller's responsibility; never parse an
// unauthenticated datagram as a room post.
import { createHash } from 'node:crypto';

function uint32(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError('Invalid timestamp');
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
}

// BaseChatMesh::sendLogin: room variant has timestamp, sync-since, password.
export function encodeRoomLogin(timestamp, syncSince, password) {
  if (typeof password !== 'string' || password.includes('\0')) throw new TypeError('Invalid password');
  const bytes = Buffer.from(password, 'utf8');
  if (bytes.length > 15) throw new RangeError('Password exceeds 15 bytes');
  return Buffer.concat([uint32(timestamp), uint32(syncSince), bytes]);
}

// KEEP_ALIVE is only accepted when received over a direct route.
export function encodeRoomKeepAlive(timestamp, syncSince) {
  return Buffer.concat([uint32(timestamp), Buffer.from([2]), uint32(syncSince)]);
}

// Only call after decrypting and authenticating a TXT_MSG from the room.
export function decodeRoomPost(data) {
  if (!Buffer.isBuffer(data) || data.length < 10 || (data[4] >> 2) !== 2) throw new Error('Invalid signed room post');
  let end = data.indexOf(0, 9);
  if (end === -1) end = data.length;
  const textBytes = data.subarray(9, end);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(textBytes);
  return { timestamp: data.readUInt32LE(0), attempt: data[4] & 3,
    authorPrefix: Buffer.from(data.subarray(5, 9)), text,
    ackData: Buffer.from(data.subarray(0, end)) };
}

// Hash includes the recipient's full public key, not the room or author key.
export function roomAck(plain, recipientPublicKey) {
  if (!Buffer.isBuffer(plain) || !Buffer.isBuffer(recipientPublicKey) || recipientPublicKey.length !== 32) throw new TypeError('Invalid ACK input');
  return createHash('sha256').update(plain).update(recipientPublicKey).digest().subarray(0, 4);
}
