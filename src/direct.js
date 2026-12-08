import { createHash, createPrivateKey, createPublicKey, diffieHellman, createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';

const p = (1n << 255n) - 19n;
const mod = n => ((n % p) + p) % p;
function pow(a, n) { let r = 1n; while (n) { if (n & 1n) r = mod(r * a); a = mod(a * a); n >>= 1n; } return r; }
const xPrivate = Buffer.from('302e020100300506032b656e04220420', 'hex');
const xPublic = Buffer.from('302a300506032b656e032100', 'hex');
export function sharedSecret(seed, peerPublicKey) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32 || !Buffer.isBuffer(peerPublicKey) || peerPublicKey.length !== 32) throw new Error('Invalid key');
  const yBytes = Buffer.from(peerPublicKey); yBytes[31] &= 127;
  const y = BigInt('0x' + Buffer.from(yBytes).reverse().toString('hex'));
  if (y >= p || y === 1n) throw new Error('Invalid public key');
  const u = mod((1n + y) * pow(1n - y, p - 2n));
  const encoded = Buffer.from(u.toString(16).padStart(64, '0'), 'hex').reverse();
  const scalar = createHash('sha512').update(seed).digest().subarray(0, 32);
  const privateKey = createPrivateKey({ key: Buffer.concat([xPrivate, scalar]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey({ key: Buffer.concat([xPublic, encoded]), format: 'der', type: 'spki' });
  try { return diffieHellman({ privateKey, publicKey }); } catch { throw new Error('Invalid public key'); }
}

// This protocol uses only a two-byte MAC: authentication and sender attribution
// are probabilistic. Never treat a prefix match as proof of a peer's identity.
const edPrivate = Buffer.from('302e020100300506032b657004220420', 'hex');
function publicFromSeed(seed) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) throw new Error('Invalid seed');
  return createPublicKey(createPrivateKey({key: Buffer.concat([edPrivate, seed]), format:'der', type:'pkcs8'})).export({format:'der', type:'spki'}).subarray(-32);
}
function mac(secret, cipher) { return createHmac('sha256', secret).update(cipher).digest().subarray(0, 2); }
function ackHash(body, sender) { return createHash('sha256').update(body).update(sender).digest().subarray(0, 4); }
export function encodeDirectText(seed, peer, text, timestamp, attempt = 0) {
  const own = publicFromSeed(seed);
  if (typeof text !== 'string' || !text.length || text.includes('\0')) throw new Error('Invalid text');
  const bytes = Buffer.from(text, 'utf8');
  if (!Number.isInteger(attempt) || attempt < 0 || attempt > 255 || bytes.length > (attempt > 3 ? 158 : 160)) throw new Error('Invalid text or attempt');
  if (!Number.isInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) throw new Error('Invalid timestamp');
  const body = Buffer.alloc(5 + bytes.length); body.writeUInt32LE(timestamp); body[4] = attempt & 3; bytes.copy(body, 5);
  const raw = attempt > 3 ? Buffer.concat([body, Buffer.from([0, attempt])]) : body;
  const plain = Buffer.alloc(Math.ceil(raw.length / 16) * 16); raw.copy(plain);
  const secret = sharedSecret(seed, peer);
  const cipher = createCipheriv('aes-128-ecb', secret.subarray(0,16), null); cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const payload = Buffer.concat([peer.subarray(0,1), own.subarray(0,1), mac(secret, encrypted), encrypted]);
  return { packet: Buffer.concat([Buffer.from([0x09, 0]), payload]), ack: ackHash(body, own) };
}
export function decodeDirectText(packet, seed, peers) {
  const own = publicFromSeed(seed);
  if (packet.payloadType !== 2 || packet.payloadVersion !== 0 || !Buffer.isBuffer(packet.payload)) throw new Error('Invalid packet type');
  const v = packet.payload;
  if (v.length < 20 || v.length > 180 || (v.length - 4) % 16 || v[0] !== own[0] || !Array.isArray(peers)) throw new Error('Invalid direct payload');
  const matches = [];
  for (const peer of peers) {
    if (!Buffer.isBuffer(peer) || peer.length !== 32) throw new Error('Invalid peer');
    if (peer[0] !== v[1]) continue;
    let secret; try { secret = sharedSecret(seed, peer); } catch { continue; }
    const encrypted = v.subarray(4);
    if (!timingSafeEqual(mac(secret, encrypted), v.subarray(2,4))) continue;
    const cipher = createDecipheriv('aes-128-ecb', secret.subarray(0,16), null); cipher.setAutoPadding(false);
    const plain = Buffer.concat([cipher.update(encrypted), cipher.final()]);
    if (plain[4] >> 2) continue;
    const end = plain.indexOf(0, 5); const stop = end < 0 ? plain.length : end;
    let text; try { text = new TextDecoder('utf-8', {fatal:true}).decode(plain.subarray(5,stop)); } catch { continue; }
    if (!text) continue;
    const extended = end >= 0 && end + 1 < plain.length ? plain[end+1] : 0;
    const attempt = extended > 3 && (extended & 3) === plain[4] ? extended : plain[4];
    matches.push({ publicKey: Buffer.from(peer), timestamp: plain.readUInt32LE(), attempt, text, ack: ackHash(plain.subarray(0,stop), peer) });
  }
  if (matches.length !== 1) throw new Error(matches.length ? 'Ambiguous peer authentication' : 'No matching authenticated peer');
  return matches[0];
}
export function encodeAck(ack) {
  if (!Buffer.isBuffer(ack) || ack.length !== 4) throw new Error('Invalid ACK');
  return Buffer.concat([Buffer.from([0x0d, 0]), ack]);
}
export function decodeAck(packet) {
  if (packet.payloadType !== 3 || packet.payloadVersion !== 0 || !Buffer.isBuffer(packet.payload) || packet.payload.length < 4 || packet.payload.length > 6) throw new Error('Invalid ACK');
  return Buffer.from(packet.payload.subarray(0,4));
}

export { decodeAdvert as verifyAdvert } from "./identity.js";
