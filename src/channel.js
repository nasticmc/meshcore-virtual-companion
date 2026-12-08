import { createHash, createHmac, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';

// Builds a flood-routed MeshCore group packet; no transport/publish side effects.
export function encodeChannelText(secret, name, text, timestamp) {
  if (!Buffer.isBuffer(secret) || ![16, 32].includes(secret.length)) throw new Error('Invalid channel secret');
  if (typeof name !== 'string' || !name.trim() || /[\u0000-\u001f\u007f]/.test(name) || Buffer.byteLength(name) > 31) throw new Error('Invalid name');
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new Error('Invalid text');
  if (!Number.isInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) throw new Error('Invalid timestamp');
  const body = Buffer.from(`${name}: ${text}`, 'utf8');
  if (body.length > 160) throw new Error('Text too long');
  const input = Buffer.alloc(Math.ceil((5 + body.length) / 16) * 16);
  input.writeUInt32LE(timestamp);
  body.copy(input, 5);
  const key = Buffer.alloc(32); secret.copy(key);
  const hashInput = secret.length === 32 && secret.subarray(16).every(byte => byte === 0) ? secret.subarray(0, 16) : secret;
  const cipher = createCipheriv('aes-128-ecb', key.subarray(0, 16), null);
  cipher.setAutoPadding(false);
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  const mac = createHmac('sha256', key).update(ciphertext).digest().subarray(0, 2);
  const hash = createHash('sha256').update(hashInput).digest().subarray(0, 1);
  return Buffer.concat([Buffer.from([0x15, 0x00]), hash, mac, ciphertext]);
}

// Channel keys configured by the companion protocol are 16 bytes, zero-extended
// to 32 bytes for HMAC; firmware also supports full 32-byte channel secrets.
export function decodeChannelText(packet, secret) {
  if (packet.payloadType !== 5 || packet.payloadVersion !== 0) throw new Error('Not a supported group text packet');
  if (!Buffer.isBuffer(secret) || ![16, 32].includes(secret.length)) throw new Error('Invalid channel secret');
  const payload = packet.payload;
  if (payload.length < 19 || (payload.length - 3) % 16 !== 0) throw new Error('Invalid group text payload');
  const key = Buffer.alloc(32); secret.copy(key);
  const hashInput = secret.length === 32 && secret.subarray(16).every(byte => byte === 0) ? secret.subarray(0, 16) : secret;
  if (createHash('sha256').update(hashInput).digest()[0] !== payload[0]) throw new Error('Channel hash mismatch');
  const ciphertext = payload.subarray(3);
  const mac = createHmac('sha256', key).update(ciphertext).digest().subarray(0, 2);
  if (!timingSafeEqual(mac, payload.subarray(1, 3))) throw new Error('Channel MAC mismatch');
  const decipher = createDecipheriv('aes-128-ecb', key.subarray(0, 16), null);
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (plain.length < 5 || (plain[4] >> 2) !== 0) throw new Error('Unsupported group text');
  const textBytes = plain.subarray(5);
  const nul = textBytes.indexOf(0);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(nul < 0 ? textBytes : textBytes.subarray(0, nul));
  return { timestamp: plain.readUInt32LE(0), text };
}
