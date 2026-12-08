// MeshCore Packet::readFrom compatible parsing, with bounds checked before reads.
export function parsePacket(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 3 || bytes.length > 255) throw new Error('Invalid packet length');
  const header = bytes[0];
  const routeType = header & 3;
  const hasTransport = routeType === 0 || routeType === 3;
  let offset = 1;
  let transportCodes = null;
  if (hasTransport) {
    if (bytes.length < 7) throw new Error('Truncated packet transport codes');
    transportCodes = [bytes.readUInt16LE(offset), bytes.readUInt16LE(offset + 2)];
    offset += 4;
  }
  const pathLength = bytes[offset++];
  const pathHashSize = (pathLength >> 6) + 1;
  const pathCount = pathLength & 63;
  const pathBytes = pathHashSize * pathCount;
  if (pathHashSize === 4 || pathBytes > 64 || offset + pathBytes >= bytes.length) throw new Error('Invalid packet path');
  const path = Buffer.from(bytes.subarray(offset, offset + pathBytes));
  offset += pathBytes;
  const payload = Buffer.from(bytes.subarray(offset));
  if (payload.length > 184) throw new Error('Invalid packet payload length');
  return { header, routeType, payloadType: (header >> 2) & 15, payloadVersion: header >> 6,
    transportCodes, pathLength, pathHashSize, pathCount, path, payload };
}
