import { encodeRoomLogin, encodeRoomKeepAlive, decodeRoomPost, roomAck } from './room.js';

export class RoomSession {
  constructor({ publicKey, syncSince = 0 }) {
    if (!Buffer.isBuffer(publicKey) || publicKey.length !== 32) throw new TypeError('Invalid public key');
    encodeRoomLogin(0, syncSince, '');
    this.publicKey = Buffer.from(publicKey);
    this.syncSince = syncSince;
    this.state = 'idle';
    this.lastRequest = 0;
    this.pending = new WeakMap();
    this.lastPost = null;
  }
  login(timestamp, password) {
    const data = encodeRoomLogin(timestamp, this.syncSince, password);
    if (timestamp <= this.lastRequest) throw new Error('Request timestamp replay');
    this.lastRequest = timestamp;
    this.state = 'login-pending';
    return data;
  }
  acceptLoginResponse(data, authenticated) {
    if (this.state !== 'login-pending' || authenticated !== true) throw new Error('Unexpected or unauthenticated response');
    if (!Buffer.isBuffer(data) || data.length < 13 || data[4] !== 0) throw new Error('Invalid login response');
    this.state = 'connected';
    return { timestamp: data.readUInt32LE(), legacyKeepAlive: data[5], role: data[6], permissions: data[7], firmwareVersion: data[12] };
  }
  receivePost(data, authenticated) {
    if (this.state !== 'connected' || authenticated !== true) throw new Error('Unexpected or unauthenticated post');
    const post = decodeRoomPost(data);
    // Retry attempts change the low two bits; content identity excludes those bits.
    const identity = Buffer.from(post.ackData); identity[4] &= 0xfc;
    const duplicate = post.timestamp === this.syncSince && this.lastPost?.equals(identity);
    if (post.timestamp <= this.syncSince && !duplicate) throw new Error('Post behind cursor');
    const result = { ...post, ack: roomAck(post.ackData, this.publicKey), duplicate: !!duplicate };
    this.pending.set(result, { timestamp: post.timestamp, identity });
    return result;
  }
  commitPost(post) {
    const pending = this.pending.get(post);
    if (!pending || pending.timestamp <= this.syncSince) throw new Error('Invalid post commit');
    this.syncSince = pending.timestamp;
    this.lastPost = pending.identity;
    this.pending.delete(post);
  }
  keepAlive(timestamp, direct) {
    if (this.state !== 'connected' || direct !== true) throw new Error('Keepalive requires a direct route');
    const data = encodeRoomKeepAlive(timestamp, this.syncSince);
    if (timestamp <= this.lastRequest) throw new Error('Request timestamp replay');
    this.lastRequest = timestamp;
    return { data, expectedAck: roomAck(data, this.publicKey) };
  }

}
