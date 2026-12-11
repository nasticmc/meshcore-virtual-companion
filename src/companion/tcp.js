// TCP transport for the companion protocol, matching the firmware's
// SerialWifiInterface: app->radio frames are '<' + uint16 LE length + data,
// radio->app frames are '>' + uint16 LE length + data. Like the firmware, only one
// app is served at a time; a new connection replaces the previous one. Frames the app
// sends with another type byte, or longer than MAX_FRAME_SIZE, are skipped, and a header
// with a zero type or length is dropped on its own, as the firmware does. Replies longer
// than MAX_FRAME_SIZE are never sent. An optional `allow(address)` filter refuses
// connections from addresses outside the LAN.
import net from 'node:net';
import { MAX_FRAME_SIZE } from './protocol.js';

export class FrameDecoder {
  constructor(onFrame) { this.onFrame = onFrame; this.buffer = Buffer.alloc(0); }
  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 3) {
      const type = this.buffer[0], length = this.buffer.readUInt16LE(1);
      // SerialWifiInterface only treats a header as received when both are non-zero
      if (type === 0 || length === 0) { this.buffer = this.buffer.subarray(3); continue; }
      if (this.buffer.length < 3 + length) break;
      const frame = Buffer.from(this.buffer.subarray(3, 3 + length));
      this.buffer = this.buffer.subarray(3 + length);
      // skip frames of the wrong direction or that exceed the firmware's frame size
      if (type === 0x3c && length <= MAX_FRAME_SIZE) this.onFrame(frame);
    }
  }
}

export function encodeFrame(frame, direction = 0x3e) {
  const header = Buffer.from([direction, frame.length & 0xff, frame.length >> 8]);
  return Buffer.concat([header, frame]);
}

export class CompanionTcpServer {
  constructor(companion, { host = '127.0.0.1', port = 5000, allow = null, log = () => {} } = {}) {
    this.companion = companion; this.host = host; this.port = port; this.allow = allow; this.log = log;
    this.active = null;
    this.server = net.createServer(socket => this.accept(socket));
  }

  accept(socket) {
    if (this.allow && !this.allow(socket.remoteAddress)) {
      this.log(`Refused connection from ${socket.remoteAddress}: not in TCP_ALLOW`);
      socket.on('error', () => {});
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    if (this.active) { this.log('New app connection replaces the previous one'); this.active.destroy(); }
    const peer = `${socket.remoteAddress}:${socket.remotePort}`;
    const client = {
      writeFrame: frame => { if (!socket.destroyed && frame.length <= MAX_FRAME_SIZE) socket.write(encodeFrame(frame)); },
      close: () => socket.end(),
    };
    const decoder = new FrameDecoder(frame => this.companion.handleFrame(frame));
    this.active = socket;
    this.companion.attachClient(client);
    this.log(`App connected from ${peer}`);
    socket.on('data', chunk => {
      try { decoder.push(chunk); } catch (error) { this.log(`Dropping ${peer}: ${error.message}`); socket.destroy(); }
      if (decoder.buffer.length > 4 * (MAX_FRAME_SIZE + 3) + 65538) socket.destroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      this.companion.detachClient(client);
      if (this.active === socket) this.active = null;
      this.log(`App disconnected from ${peer}`);
    });
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => { this.server.off('error', reject); resolve(this.server.address()); });
    });
  }

  close() {
    this.active?.destroy();
    return new Promise(resolve => (this.server.listening ? this.server.close(() => resolve()) : resolve()));
  }
}
