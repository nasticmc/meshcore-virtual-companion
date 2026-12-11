import { randomBytes, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { hasPrivateMode } from './fs-safety.js';
import { openSync, readFileSync, writeFileSync, closeSync, fstatSync, fsyncSync, constants } from 'node:fs';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function fromSeed(seed) {
  if (seed.length !== 32) throw new Error('Invalid identity seed');
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey, publicKey };
}
export function loadOrCreateIdentity(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || !hasPrivateMode(st)) throw new Error('Insecure identity file permissions');
      return fromSeed(readFileSync(fd));
    } finally { closeSync(fd); }
  }
  try {
    const seed = randomBytes(32);
    writeFileSync(fd, seed);
    fsyncSync(fd);
    return fromSeed(seed);
  } finally { closeSync(fd); }
}

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export function encodeAdvert(identity, timestamp, appData = Buffer.alloc(0)) {
  if (!Number.isInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) throw new RangeError('Invalid timestamp');
  if (!Buffer.isBuffer(appData) || appData.length > 32) throw new RangeError('Invalid advert data');
  const head = Buffer.alloc(36);
  identity.publicKey.copy(head);
  head.writeUInt32LE(timestamp, 32);
  const signature = sign(null, Buffer.concat([head, appData]), identity.privateKey);
  return Buffer.concat([head, signature, appData]);
}
export function decodeAdvert(payload) {
  if (!Buffer.isBuffer(payload) || payload.length < 100 || payload.length > 132) throw new RangeError('Invalid advert payload');
  const publicKey = Buffer.from(payload.subarray(0, 32));
  const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: "der", type: "spki" });
  const appData = Buffer.from(payload.subarray(100));
  if (!verify(null, Buffer.concat([payload.subarray(0, 36), appData]), key, payload.subarray(36, 100))) throw new Error('Invalid advert signature');
  return { publicKey, timestamp: payload.readUInt32LE(32), appData };
}
