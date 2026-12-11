// Low-level MeshCore packet helpers used by the virtual companion. These mirror
// mesh::Packet, mesh::Utils::encryptThenMAC/MACThenDecrypt and the Mesh::create*
// factories in the MeshCore firmware, but have no transport side effects.
import { createCipheriv, createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const ROUTE = { TRANSPORT_FLOOD: 0, FLOOD: 1, DIRECT: 2, TRANSPORT_DIRECT: 3 };
export const PAYLOAD = {
  REQ: 0x00, RESPONSE: 0x01, TXT_MSG: 0x02, ACK: 0x03, ADVERT: 0x04, GRP_TXT: 0x05, GRP_DATA: 0x06,
  ANON_REQ: 0x07, PATH: 0x08, TRACE: 0x09, MULTIPART: 0x0a, CONTROL: 0x0b, RAW_CUSTOM: 0x0f,
};
export const MAX_PACKET_PAYLOAD = 184;
export const MAX_PATH_SIZE = 64;
export const OUT_PATH_UNKNOWN = 0xff;

export function sha256(...parts) {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

export function isValidPathLen(pathLen) {
  const size = (pathLen >> 6) + 1, count = pathLen & 63;
  return size !== 4 && size * count <= MAX_PATH_SIZE;
}
export function pathByteLen(pathLen) { return ((pathLen >> 6) + 1) * (pathLen & 63); }
export function isFlood(packet) { return packet.routeType === ROUTE.FLOOD || packet.routeType === ROUTE.TRANSPORT_FLOOD; }
export function isDirect(packet) { return packet.routeType === ROUTE.DIRECT || packet.routeType === ROUTE.TRANSPORT_DIRECT; }

// Packet::readFrom. Returns null for anything the firmware would reject.
export function readPacket(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 3 || bytes.length > 255) return null;
  const header = bytes[0];
  const routeType = header & 3;
  let i = 1, transportCodes = [0, 0];
  if (routeType === ROUTE.TRANSPORT_FLOOD || routeType === ROUTE.TRANSPORT_DIRECT) {
    if (bytes.length < 7) return null;
    transportCodes = [bytes.readUInt16LE(1), bytes.readUInt16LE(3)];
    i = 5;
  }
  const pathLen = bytes[i++];
  if (!isValidPathLen(pathLen)) return null;
  const pathBytes = pathByteLen(pathLen);
  if (i + pathBytes >= bytes.length) return null;
  const path = Buffer.from(bytes.subarray(i, i + pathBytes));
  const payload = Buffer.from(bytes.subarray(i + pathBytes));
  if (payload.length > MAX_PACKET_PAYLOAD) return null;
  return { header, routeType, payloadType: (header >> 2) & 15, payloadVersion: header >> 6, transportCodes, pathLen, path, payload };
}

// Dispatcher::tryParsePacket: how the firmware parses a packet heard over the radio, or one
// handed to it by CMD_SEND_RAW_PACKET. Unlike Packet::readFrom it refuses payload versions
// above 1 and path hash size 4, and it allows an empty payload.
export function parseRawPacket(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 2 || bytes.length > 255) return null;
  const header = bytes[0];
  if ((header >> 6) > 1) return null;
  const routeType = header & 3;
  let i = 1, transportCodes = [0, 0];
  if (routeType === ROUTE.TRANSPORT_FLOOD || routeType === ROUTE.TRANSPORT_DIRECT) {
    if (bytes.length < 6) return null;
    transportCodes = [bytes.readUInt16LE(1), bytes.readUInt16LE(3)];
    i = 5;
  }
  const pathLen = bytes[i++];
  if ((pathLen >> 6) === 3) return null;
  const pathBytes = pathByteLen(pathLen);
  if (pathBytes > MAX_PATH_SIZE || i + pathBytes > bytes.length) return null;
  const path = Buffer.from(bytes.subarray(i, i + pathBytes));
  const payload = Buffer.from(bytes.subarray(i + pathBytes));
  if (payload.length > MAX_PACKET_PAYLOAD) return null;
  return { header, routeType, payloadType: (header >> 2) & 15, payloadVersion: header >> 6, transportCodes, pathLen, path, payload };
}

// mesh::isValidUtf8TextAndPadding (helpers/UTF8Helpers.h): the text of a direct message must
// be UTF-8 without control characters, followed only by zero padding, apart from the
// optional extended attempt byte straight after the terminating NUL.
export function isValidUtf8TextAndPadding(data) {
  let offset = 0, seenNull = false, nullPos = 0;
  while (offset < data.length) {
    const first = data[offset];
    if (seenNull) {
      if (first === 0 || (offset === nullPos + 1 && first >= 4 && first !== 0xff)) offset++;
      else return false;
      continue;
    }
    if (first === 0) { seenNull = true; nullPos = offset++; continue; }
    let size;
    if (first < 0x20 && first !== 0x09 && first !== 0x0a && first !== 0x0d) return false;
    if (first <= 0x7f) size = 1;
    else if (first >= 0xc2 && first <= 0xdf) size = 2;
    else if (first >= 0xe0 && first <= 0xef) size = 3;
    else if (first >= 0xf0 && first <= 0xf4) size = 4;
    else return false;
    if (offset + size > data.length) return false;
    for (let k = 1; k < size; k++) if ((data[offset + k] & 0xc0) !== 0x80) return false;
    offset += size;
  }
  return true;
}

// Packet::writeTo
export function writePacket({ routeType, payloadType, payloadVersion = 0, transportCodes = [0, 0], pathLen = 0, path = Buffer.alloc(0), payload }) {
  const header = ((payloadVersion & 3) << 6) | ((payloadType & 15) << 2) | (routeType & 3);
  const parts = [Buffer.from([header])];
  if (routeType === ROUTE.TRANSPORT_FLOOD || routeType === ROUTE.TRANSPORT_DIRECT) {
    const codes = Buffer.alloc(4); codes.writeUInt16LE(transportCodes[0] & 0xffff); codes.writeUInt16LE(transportCodes[1] & 0xffff, 2);
    parts.push(codes);
  }
  // TRACE packets carry an SNR list whose length is a raw count, not an encoded path length.
  const pathPart = payloadType === PAYLOAD.TRACE ? path.subarray(0, pathLen) : path.subarray(0, pathByteLen(pathLen));
  parts.push(Buffer.from([pathLen]), pathPart, payload);
  const out = Buffer.concat(parts);
  if (out.length > 255) throw new Error('Packet too long');
  return out;
}

// Packet::calculatePacketHash (first 8 bytes), used to suppress duplicates.
export function packetHash(packet) {
  const parts = [Buffer.from([packet.payloadType])];
  if (packet.payloadType === PAYLOAD.TRACE) parts.push(Buffer.from([packet.pathLen]));
  parts.push(packet.payload);
  return sha256(...parts).subarray(0, 8).toString('hex');
}

// mesh::Utils::encryptThenMAC: AES-128-ECB with zero padding, then a 2-byte
// HMAC-SHA256 keyed with the full 32-byte secret.
export function encryptThenMac(secret, data) {
  const key = Buffer.alloc(32); secret.copy(key, 0, 0, Math.min(32, secret.length));
  const padded = Buffer.alloc(Math.max(16, Math.ceil(data.length / 16) * 16)); data.copy(padded);
  const cipher = createCipheriv('aes-128-ecb', key.subarray(0, 16), null); cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  const mac = createHmac('sha256', key).update(encrypted).digest().subarray(0, 2);
  return Buffer.concat([mac, encrypted]);
}
export function macThenDecrypt(secret, data) {
  if (data.length <= 2 || (data.length - 2) % 16) return null;
  const key = Buffer.alloc(32); secret.copy(key, 0, 0, Math.min(32, secret.length));
  const encrypted = data.subarray(2);
  const mac = createHmac('sha256', key).update(encrypted).digest().subarray(0, 2);
  if (!timingSafeEqual(mac, data.subarray(0, 2))) return null;
  const decipher = createDecipheriv('aes-128-ecb', key.subarray(0, 16), null); decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

// TransportKey::calcTransportCode (region scoping)
export function transportCode(key, payloadType, payload) {
  const digest = createHmac('sha256', key).update(Buffer.from([payloadType])).update(payload).digest();
  let code = digest.readUInt16LE(0);
  if (code === 0) code = 1; else if (code === 0xffff) code = 0xfffe;
  return code;
}

// Channel hash as computed by BaseChatMesh::setChannel/addChannel.
export function channelHash(secret32) {
  const upperZero = secret32.subarray(16).every(b => b === 0);
  return sha256(upperZero ? secret32.subarray(0, 16) : secret32)[0];
}

// AdvertDataBuilder::encodeTo / AdvertDataParser
export const ADV_TYPE = { NONE: 0, CHAT: 1, REPEATER: 2, ROOM: 3, SENSOR: 4 };
export function encodeAdvertData(type, name, location = null) {
  const parts = [];
  let flags = type & 15;
  if (location) {
    flags |= 0x10;
    const loc = Buffer.alloc(8); loc.writeInt32LE(location.lat); loc.writeInt32LE(location.lon, 4); parts.push(loc);
  }
  const used = 1 + (location ? 8 : 0);
  const nameBytes = utf8Prefix(name ?? '', 32 - used);
  if (nameBytes.length) { flags |= 0x80; parts.push(nameBytes); }
  return Buffer.concat([Buffer.from([flags]), ...parts]);
}
export function parseAdvertData(data) {
  if (!data.length) return null;
  const flags = data[0];
  let i = 1, lat = 0, lon = 0;
  const hasLocation = !!(flags & 0x10);
  if (hasLocation) { if (data.length < i + 8) return null; lat = data.readInt32LE(i); lon = data.readInt32LE(i + 4); i += 8; }
  if (flags & 0x20) i += 2;
  if (flags & 0x40) i += 2;
  if (data.length < i) return null;
  let name = '';
  if (flags & 0x80) name = Buffer.from(data.subarray(i)).toString('utf8').replace(/\0.*$/s, '');
  return { type: flags & 15, hasLocation, lat, lon, name };
}

// Longest prefix of the UTF-8 encoding of text that fits in max bytes without splitting a character.
export function utf8Prefix(text, max) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return bytes;
  let end = max;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

// Reads a NUL-terminated string field, ignoring anything after the first NUL.
export function cString(buf) {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end).toString('utf8');
}

// LoRa time-on-air (Semtech AN1200.13), used only for the est_timeout hints that
// the app shows while it waits for an ACK.
export function estimateAirtimeMs(length, { sf = 10, bwHz = 250000, cr = 5, preamble = 16 } = {}) {
  const tSym = (2 ** sf) / bwHz * 1000;
  const de = tSym > 16 ? 1 : 0;
  const payloadSymbols = 8 + Math.max(Math.ceil((8 * length - 4 * sf + 28 + 16) / (4 * (sf - 2 * de))) * cr, 0);
  return Math.ceil((preamble + 4.25) * tSym + payloadSymbols * tSym);
}
