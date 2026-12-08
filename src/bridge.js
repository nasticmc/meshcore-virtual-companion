const MAGIC = Buffer.from([0xc0, 0x3e]);
const MAX_FRAME = 512;

function checksum(packet) {
  let a = 0, b = 0;
  for (const byte of packet) { a = (a + byte) % 255; b = (b + a) % 255; }
  return (b << 8) | a;
}
function crypt(data, secret) {
  const key = Buffer.from(secret, 'utf8');
  if (key.length > 15 || key.includes(0)) throw new Error('Bridge secret must be at most 15 UTF-8 bytes and contain no NUL');
  const result = Buffer.from(data);
  if (key.length) for (let i = 0; i < result.length; i++) result[i] ^= key[i % key.length];
  return result;
}
export function encodeFrame(packet, secret) {
  if (!Buffer.isBuffer(packet) || packet.length < 3 || packet.length > 255) throw new Error('Invalid packet length');
  const data = Buffer.alloc(packet.length + 2);
  data.writeUInt16BE(checksum(packet));
  packet.copy(data, 2);
  return Buffer.concat([MAGIC, crypt(data, secret)]);
}
export function decodeFrame(frame, secret) {
  if (!Buffer.isBuffer(frame) || frame.length < 7 || frame.length > MAX_FRAME || !frame.subarray(0, 2).equals(MAGIC)) throw new Error('Invalid bridge frame');
  const data = crypt(frame.subarray(2), secret);
  const packet = data.subarray(2);
  if (packet.length > 255 || data.readUInt16BE() !== checksum(packet)) throw new Error('Bridge checksum mismatch');
  return Buffer.from(packet);
}
