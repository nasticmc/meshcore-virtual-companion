// A MeshCore companion radio implemented in software. It speaks the companion
// protocol to one connected app (see tcp.js) and sends/receives mesh packets
// through a bridge (MQTT) instead of a LoRa radio. Behaviour follows the
// firmware's examples/companion_radio/MyMesh.cpp and helpers/BaseChatMesh.cpp.
import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { sharedSecret } from '../direct.js';
import { encodeAdvert } from '../identity.js';
import {
  ADV_TYPE, MAX_PACKET_PAYLOAD, OUT_PATH_UNKNOWN, PAYLOAD, ROUTE, channelHash, cString, encodeAdvertData,
  encryptThenMac, estimateAirtimeMs, isDirect, isFlood, isValidPathLen, isValidUtf8TextAndPadding, macThenDecrypt,
  packetHash, parseAdvertData, parseRawPacket, pathByteLen, readPacket, sha256, transportCode, utf8Prefix, writePacket,
} from './codec.js';
import { runNodeCli } from './node-cli.js';
import {
  AUTO_ADD, CMD, ERR, FIRMWARE_VER_CODE, MAX_ANON_CONTACTS, MAX_CONTACTS, MAX_FRAME_SIZE, MAX_GROUP_CHANNELS,
  MAX_SIGN_DATA_LEN, MAX_TEXT_LEN, PUBLIC_GROUP_PSK, PUSH, REQ_TYPE, RESP, STATS_TYPE, TELEM_MODE, TELEM_PERM, TXT_TYPE,
} from './protocol.js';

const FIRMWARE_VERSION = 'v1.19.0';
const FIRMWARE_BUILD_DATE = '3 Dec 2026';
const MANUFACTURER = 'MQTT Virtual Companion';
const OFFLINE_QUEUE_SIZE = 256;
const EXPECTED_ACK_TABLE_SIZE = 64;
const ADVERT_PATH_TABLE_SIZE = 64;
const SEEN_TABLE_SIZE = 4096;
const MAX_CONNECTIONS = 16;
const TXT_ACK_DELAY = 200;
const SERVER_RESPONSE_DELAY = 300;
const CLI_REPLY_DELAY = 600;
const BATTERY_MV = 4200; // a virtual device has no battery; report "full"
const REPEAT_FREQ_RANGES = [[433000, 433000], [869495, 869495], [918000, 918000]];

const DEFAULT_PREFS = {
  name: '', lat: 0, lon: 0, freqKhz: 915000, bwHz: 250000, sf: 10, cr: 5, txPower: 20, maxTxPower: 22,
  multiAcks: 0, advertLocPolicy: 0, telemetryBase: 0, telemetryLoc: 0, telemetryEnv: 0, manualAddContacts: 0,
  autoaddConfig: 0, autoaddMaxHops: 0, pathHashMode: 0, rxDelayBase: 0, airtimeFactor: 1, blePin: 0,
  defaultScopeName: '', defaultScopeKey: '00000000000000000000000000000000', clientRepeat: 0,
  // CLI-only settings; they are stored and reported but there is no radio for them to tune
  txDelayFactor: 0.5, directTxDelayFactor: 0.2, intThresh: 0, cadEnabled: false, rxGain: 0, agcResetInterval: 0,
  tzOffset: 0, bleName: '',
};
const f32 = Math.fround;

const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; };
const i32 = value => { const b = Buffer.alloc(4); b.writeInt32LE(value | 0); return b; };
const u16 = value => { const b = Buffer.alloc(2); b.writeUInt16LE(value & 0xffff); return b; };
const fixed = (text, size) => { const b = Buffer.alloc(size); utf8Prefix(text, size - 1).copy(b); return b; };
const hex = buf => Buffer.from(buf).toString('hex');

class Contact {
  constructor(init) {
    this.publicKey = Buffer.from(init.publicKey);
    this.type = init.type ?? 0;
    this.flags = init.flags ?? 0;
    this.outPathLen = init.outPathLen ?? OUT_PATH_UNKNOWN;
    this.outPath = Buffer.alloc(64); if (init.outPath) Buffer.from(init.outPath).copy(this.outPath, 0, 0, 64);
    this.name = init.name ?? '';
    this.lastAdvertTimestamp = init.lastAdvertTimestamp ?? 0;
    this.lat = init.lat ?? 0;
    this.lon = init.lon ?? 0;
    this.lastmod = init.lastmod ?? 0;
    this.syncSince = init.syncSince ?? 0;
  }
  get key() { return hex(this.publicKey); }
  toJSON() {
    return { publicKey: hex(this.publicKey), type: this.type, flags: this.flags, outPathLen: this.outPathLen,
      outPath: hex(this.outPath.subarray(0, this.outPathLen === OUT_PATH_UNKNOWN ? 0 : pathByteLen(this.outPathLen))),
      name: this.name, lastAdvertTimestamp: this.lastAdvertTimestamp, lat: this.lat, lon: this.lon,
      lastmod: this.lastmod, syncSince: this.syncSince };
  }
}

export class VirtualCompanion extends EventEmitter {
  /**
   * @param {object} options
   * @param {{privateKey: import('node:crypto').KeyObject, publicKey: Buffer}} options.identity
   * @param {(bytes: Buffer) => Promise<void>} options.transmit  submit one raw mesh packet to the bridge
   * @param {() => boolean} [options.canTransmit]  false while the bridge is down or sending is disabled
   * @param {{load(): any, save(fn: () => any): void, flush(): void}} [options.stateFile]
   */
  constructor({ identity, transmit, canTransmit = () => true, sendEnabled = true, stateFile = null, allowKeyExport = false,
    initialChannels = [], txIntervalMs = 100, txQueueLimit = 64, now = () => Date.now() }) {
    super();
    this.identity = identity;
    this.seed = identity.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    this.selfHash = identity.publicKey[0];
    this.transmitFn = transmit;
    this.canTransmit = canTransmit;
    this.sendEnabled = sendEnabled;
    this.stateFile = stateFile;
    this.allowKeyExport = allowKeyExport;
    this.txIntervalMs = txIntervalMs;
    this.txQueueLimit = txQueueLimit;
    this.nowMs = now;
    this.startedAt = now();

    this.prefs = { ...DEFAULT_PREFS, name: hex(identity.publicKey.subarray(0, 4)) };
    this.contacts = new Map();      // hex pubkey -> Contact (saved)
    this.anonContacts = new Map();  // transient ANON_REQ targets (not saved or listed)
    this.advertBlobs = new Map();   // hex pubkey -> last raw advert packet (for share/export)
    this.channels = Array.from({ length: MAX_GROUP_CHANNELS }, () => null);
    this.offlineQueue = [];
    this.appTargetVer = 0;
    this.initialChannels = initialChannels;
    this.load(initialChannels);

    this.secrets = new Map();
    this.seen = new Set();
    this.ownTx = new Set();
    this.expectedAcks = [];
    this.advertPaths = new Map();
    this.connections = new Map();
    this.pending = { login: null, status: null, telemetry: 0, req: 0, discovery: 0 };
    this.sendScope = Buffer.alloc(16);
    this.sendUnscoped = false;
    this.signData = null;
    this.lastUniqueTime = 0;
    this.client = null;
    this.txQueue = [];
    this.txBusy = false;
    this.timers = new Set();
    this.stats = { recv: 0, sent: 0, sentFlood: 0, sentDirect: 0, recvFlood: 0, recvDirect: 0, recvErrors: 0, txAirMs: 0, rxAirMs: 0 };
  }

  // ---------- persistence

  load(initialChannels) {
    const state = this.stateFile?.load();
    if (state) {
      Object.assign(this.prefs, state.prefs ?? {});
      for (const c of state.contacts ?? []) {
        if (!/^[0-9a-f]{64}$/.test(c.publicKey)) continue;
        this.contacts.set(c.publicKey, new Contact({ ...c, publicKey: Buffer.from(c.publicKey, 'hex'), outPath: Buffer.from(c.outPath ?? '', 'hex') }));
      }
      for (const [key, blob] of Object.entries(state.advertBlobs ?? {})) this.advertBlobs.set(key, Buffer.from(blob, 'hex'));
      (state.channels ?? []).forEach((ch, idx) => {
        if (ch && idx < MAX_GROUP_CHANNELS) this.channels[idx] = { name: ch.name, secret: Buffer.from(ch.secret, 'hex') };
      });
      this.offlineQueue = (state.queue ?? []).map(frame => Buffer.from(frame, 'hex'));
      this.appTargetVer = state.appTargetVer ?? 0;
      return;
    }
    this.resetChannels(initialChannels);
    this.save();
  }

  resetChannels(initialChannels) {
    this.channels = Array.from({ length: MAX_GROUP_CHANNELS }, () => null);
    this.channels[0] = { name: 'Public', secret: Buffer.from(PUBLIC_GROUP_PSK, 'base64') };
    let idx = 1;
    for (const ch of initialChannels) {
      if (idx >= MAX_GROUP_CHANNELS) break;
      this.channels[idx++] = { name: ch.name.slice(0, 31), secret: Buffer.from(ch.key, 'hex') };
    }
  }

  // CMD_FACTORY_RESET: the firmware erases its file system and restarts. Contacts, channels,
  // settings and queued messages are wiped here too. The identity key is kept: it belongs to
  // the service's configuration, not to the app.
  factoryReset() {
    this.emit('log', 'Factory reset requested by the app');
    this.contacts.clear(); this.anonContacts.clear(); this.advertBlobs.clear(); this.secrets.clear();
    this.offlineQueue = [];
    this.appTargetVer = 0;
    this.prefs = { ...DEFAULT_PREFS, name: hex(this.identity.publicKey.subarray(0, 4)) };
    this.resetChannels(this.initialChannels);
    this.save();
    this.ok();
    this.reboot();
  }

  save() {
    this.stateFile?.save(() => ({
      version: 1,
      prefs: this.prefs,
      contacts: [...this.contacts.values()].map(c => c.toJSON()),
      advertBlobs: Object.fromEntries([...this.advertBlobs].filter(([key]) => this.contacts.has(key)).map(([k, v]) => [k, hex(v)])),
      channels: this.channels.map(ch => ch && { name: ch.name, secret: hex(ch.secret) }),
      queue: this.offlineQueue.map(hex),
      appTargetVer: this.appTargetVer,
    }));
  }

  close() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.txQueue = [];
    this.stateFile?.flush();
  }

  // ---------- app connection

  attachClient(client) { this.client = client; this.emit('client', true); }
  detachClient(client) { if (this.client === client) { this.client = null; this.emit('client', false); } }
  get appConnected() { return !!this.client; }

  // What the app sees of a firmware restart: the connection drops and the RAM-only state
  // (pending requests, room/repeater connections, flood scope override, signing buffer,
  // advert paths, expected ACKs) is gone. Saved state and the offline message queue are kept.
  reboot() {
    this.emit('log', 'Restart requested by the app');
    this.save(); this.stateFile?.flush();
    this.clearPending();
    this.connections.clear();
    this.sendScope = Buffer.alloc(16); this.sendUnscoped = false;
    this.signData = null;
    this.advertPaths.clear();
    this.expectedAcks = [];
    const client = this.client;
    if (client) { this.detachClient(client); client.close?.(); }
  }

  writeFrame(...parts) {
    const frame = Buffer.concat(parts.map(p => (typeof p === 'number' ? Buffer.from([p & 0xff]) : p)));
    if (frame.length > MAX_FRAME_SIZE || !this.client) return;
    this.client.writeFrame(frame);
  }
  ok() { this.writeFrame(RESP.OK); }
  err(code) { this.writeFrame(RESP.ERR, code); }
  disabled() { this.writeFrame(RESP.DISABLED); }

  // ---------- clock and helpers

  now() { return Math.floor(this.nowMs() / 1000); }
  uniqueTime() { const t = Math.max(this.now(), this.lastUniqueTime + 1); this.lastUniqueTime = t; return t; }
  later(fn, ms) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
    timer.unref?.(); this.timers.add(timer);
  }
  airtime(length) { return estimateAirtimeMs(length, { sf: this.prefs.sf, bwHz: this.prefs.bwHz, cr: this.prefs.cr }); }
  floodTimeout(t) { return Math.round(500 + 16 * t); }
  directTimeout(t, pathLen) { return Math.round(500 + (t * 6 + 250) * ((pathLen & 63) + 1)); }

  secretFor(contact) {
    let secret = this.secrets.get(contact.key);
    if (!secret) { secret = sharedSecret(this.seed, contact.publicKey); this.secrets.set(contact.key, secret); }
    return secret;
  }
  lookupContact(prefix) {
    for (const list of [this.contacts, this.anonContacts]) {
      for (const c of list.values()) if (c.publicKey.subarray(0, prefix.length).equals(prefix)) return c;
    }
    return null;
  }
  contactsByHash(hash) {
    return [...this.contacts.values(), ...this.anonContacts.values()].filter(c => c.publicKey[0] === hash);
  }
  markSeen(hash) {
    this.seen.add(hash);
    if (this.seen.size > SEEN_TABLE_SIZE) this.seen.delete(this.seen.values().next().value);
  }
  wasSeen(packet) { return this.seen.has(packetHash(packet)); }

  // ---------- outbound packets

  get transmitReady() { return this.sendEnabled && this.canTransmit(); }
  // the firmware's packet pool is exhausted: every send command then answers ERR_CODE_TABLE_FULL
  get txFull() { return this.txQueue.length >= this.txQueueLimit; }

  dispatch(packet, delayMs = 0) {
    const bytes = writePacket(packet);
    this.markSeen(packetHash(readPacket(bytes) ?? packet));
    const enqueue = () => {
      if (this.txQueue.length >= this.txQueueLimit) { this.emit('log', 'Transmit queue full; dropping packet'); return; }
      this.txQueue.push({ bytes, flood: packet.routeType === ROUTE.FLOOD || packet.routeType === ROUTE.TRANSPORT_FLOOD });
      this.pumpTx();
    };
    if (delayMs > 0) this.later(enqueue, delayMs); else enqueue();
    return bytes;
  }

  // Dispatcher::sendPacket for CMD_SEND_RAW_PACKET: the bytes go out as given, and are not
  // added to the seen table, so the packet is processed if it is heard back.
  dispatchRaw(bytes, flood) {
    this.txQueue.push({ bytes: Buffer.from(bytes), flood });
    this.pumpTx();
  }

  pumpTx() {
    if (this.txBusy || !this.txQueue.length) return;
    this.txBusy = true;
    const { bytes, flood } = this.txQueue.shift();
    const done = () => { this.later(() => { this.txBusy = false; this.pumpTx(); }, this.txIntervalMs); };
    if (!this.transmitReady) { this.emit('log', 'Bridge unavailable; packet not sent'); done(); return; }
    this.stats.sent++; if (flood) this.stats.sentFlood++; else this.stats.sentDirect++;
    this.ownTx.add(hex(bytes));
    if (this.ownTx.size > 256) this.ownTx.delete(this.ownTx.values().next().value);
    this.stats.txAirMs += this.airtime(bytes.length);
    Promise.resolve().then(() => this.transmitFn(bytes)).catch(error => this.emit('log', `Publish failed: ${error.message}`)).finally(done);
  }

  scopeKey(useDefaultOnly = false) {
    if (!useDefaultOnly && this.sendUnscoped) return null;
    const fallback = Buffer.from(this.prefs.defaultScopeKey, 'hex');
    const key = !useDefaultOnly && this.sendScope.some(b => b) ? this.sendScope : fallback;
    return key.some(b => b) ? key : null;
  }

  // Mesh::sendFlood via MyMesh::sendFloodScoped
  sendFlood(payloadType, payload, delayMs = 0, scope = this.scopeKey()) {
    const pathLen = (this.prefs.pathHashMode & 3) << 6;
    if (scope) {
      return this.dispatch({ routeType: ROUTE.TRANSPORT_FLOOD, payloadType, payload, pathLen,
        transportCodes: [transportCode(scope, payloadType, payload), 0] }, delayMs);
    }
    return this.dispatch({ routeType: ROUTE.FLOOD, payloadType, payload, pathLen }, delayMs);
  }
  sendDirect(payloadType, payload, path, pathLen, delayMs = 0) {
    if (payloadType === PAYLOAD.TRACE) {
      return this.dispatch({ routeType: ROUTE.DIRECT, payloadType, payload: Buffer.concat([payload, path.subarray(0, pathLen)]), pathLen: 0 }, delayMs);
    }
    return this.dispatch({ routeType: ROUTE.DIRECT, payloadType, payload, path, pathLen }, delayMs);
  }
  sendZeroHop(payloadType, payload, delayMs = 0, transportCodes = null) {
    if (transportCodes) return this.dispatch({ routeType: ROUTE.TRANSPORT_DIRECT, payloadType, payload, pathLen: 0, transportCodes }, delayMs);
    return this.dispatch({ routeType: ROUTE.DIRECT, payloadType, payload, pathLen: 0 }, delayMs);
  }
  // Sends to a contact the way BaseChatMesh does: direct if a path is known, else flood.
  sendToContact(contact, payloadType, payload, delayMs = 0) {
    if (contact.outPathLen === OUT_PATH_UNKNOWN) {
      const bytes = this.sendFlood(payloadType, payload, delayMs);
      return { flood: true, estTimeout: this.floodTimeout(this.airtime(bytes.length)) };
    }
    const bytes = this.sendDirect(payloadType, payload, contact.outPath, contact.outPathLen, delayMs);
    return { flood: false, estTimeout: this.directTimeout(this.airtime(bytes.length), contact.outPathLen) };
  }

  datagram(contact, data) {
    if (data.length + 2 + 15 > MAX_PACKET_PAYLOAD) return null;
    return Buffer.concat([Buffer.from([contact.publicKey[0], this.selfHash]), encryptThenMac(this.secretFor(contact), data)]);
  }
  pathReturn(destHash, secret, path, pathLen, extraType, extra) {
    const pathBytes = path.subarray(0, pathByteLen(pathLen));
    const extraPart = extra?.length ? Buffer.concat([Buffer.from([extraType]), extra]) : Buffer.concat([Buffer.from([0xff]), randomBytes(4)]);
    if (pathBytes.length + (extra?.length ?? 0) + 5 > MAX_PACKET_PAYLOAD - 2 - 16) return null;
    const data = Buffer.concat([Buffer.from([pathLen]), pathBytes, extraPart]);
    return Buffer.concat([Buffer.from([destHash, this.selfHash]), encryptThenMac(secret, data)]);
  }

  selfAdvertPayload() {
    const location = this.prefs.advertLocPolicy ? { lat: this.prefs.lat, lon: this.prefs.lon } : null;
    return encodeAdvert(this.identity, this.now(), encodeAdvertData(ADV_TYPE.CHAT, this.prefs.name, location));
  }

  sendAckTo(contact, ack) {
    if (contact.outPathLen === OUT_PATH_UNKNOWN) { this.sendFlood(PAYLOAD.ACK, ack, TXT_ACK_DELAY); return; }
    let delay = TXT_ACK_DELAY;
    if (this.prefs.multiAcks > 0) {
      this.sendDirect(PAYLOAD.MULTIPART, Buffer.concat([Buffer.from([(1 << 4) | PAYLOAD.ACK]), ack]), contact.outPath, contact.outPathLen, delay);
      delay += 300;
    }
    this.sendDirect(PAYLOAD.ACK, ack, contact.outPath, contact.outPathLen, delay);
  }

  // ---------- offline message queue

  // MyMesh::addToOfflineQueue: when full, the oldest channel message makes room; with no
  // channel message to drop, the new message is lost.
  queueFrame(frame) {
    let stored = true;
    if (this.offlineQueue.length >= OFFLINE_QUEUE_SIZE) {
      const channelIdx = this.offlineQueue.findIndex(f => [RESP.CHANNEL_MSG_RECV, RESP.CHANNEL_MSG_RECV_V3, RESP.CHANNEL_DATA_RECV].includes(f[0]));
      if (channelIdx >= 0) this.offlineQueue.splice(channelIdx, 1);
      else { stored = false; this.emit('log', 'Offline message queue full; message dropped'); }
    }
    if (stored) this.offlineQueue.push(frame.subarray(0, MAX_FRAME_SIZE));
    this.save();
    this.writeFrame(PUSH.MSG_WAITING);
    this.emit('message', frame);
  }

  queueContactMessage(contact, txtType, packet, timestamp, extra, text) {
    const head = this.appTargetVer >= 3 ? Buffer.from([RESP.CONTACT_MSG_RECV_V3, 0, 0, 0]) : Buffer.from([RESP.CONTACT_MSG_RECV]);
    this.queueFrame(Buffer.concat([head, contact.publicKey.subarray(0, 6), Buffer.from([isFlood(packet) ? packet.pathLen : 0xff, txtType]), u32(timestamp), extra, text]));
  }

  // ---------- inbound packets

  receive(bytes) {
    // The broker echoes our own publishes back; they were never heard over the air.
    if (this.ownTx.delete(hex(bytes))) return;
    // Dispatcher::checkRecv logs every frame the radio hears before parsing it
    if (bytes.length + 3 <= MAX_FRAME_SIZE) this.writeFrame(PUSH.LOG_RX_DATA, 0, 0, bytes);
    this.stats.recv++;
    const packet = parseRawPacket(bytes);
    if (!packet) return;
    if (isFlood(packet)) this.stats.recvFlood++; else this.stats.recvDirect++;
    this.stats.rxAirMs += this.airtime(bytes.length);
    try { this.onRecvPacket(packet); } catch (error) { this.emit('log', `Packet handling failed: ${error.message}`); }
  }

  onRecvPacket(pkt) {
    const p = pkt.payload;
    if (isDirect(pkt) && pkt.payloadType === PAYLOAD.TRACE) {
      if (pkt.pathLen >= 64 || p.length < 9) return;
      const flags = p[8], pathSz = flags & 3, len = p.length - 9;
      if ((pkt.pathLen << pathSz) >= len) this.onTraceRecv(pkt, p.readUInt32LE(0), p.readUInt32LE(4), flags, p.subarray(9));
      return;
    }
    if (isDirect(pkt) && pkt.payloadType === PAYLOAD.CONTROL && (p[0] & 0x80)) {
      if ((pkt.pathLen & 63) === 0) this.writeFrame(PUSH.CONTROL_DATA, 0, 0, pkt.pathLen, p);
      return;
    }
    if (isDirect(pkt) && (pkt.pathLen & 63) > 0) {
      // Not addressed to this node yet; only an 'early' ACK is of interest. This node never repeats.
      if (pkt.payloadType === PAYLOAD.ACK && p.length >= 4) this.processAck(p.subarray(0, 4));
      return;
    }
    switch (pkt.payloadType) {
      case PAYLOAD.ACK:
        if (p.length >= 4 && !this.wasSeen(pkt)) { this.markSeen(packetHash(pkt)); this.onAckRecv(pkt, p.subarray(0, 4)); }
        break;
      case PAYLOAD.PATH: case PAYLOAD.REQ: case PAYLOAD.RESPONSE: case PAYLOAD.TXT_MSG:
        if (p.length > 4 && !this.wasSeen(pkt)) { this.markSeen(packetHash(pkt)); this.onPeerPacket(pkt); }
        break;
      case PAYLOAD.GRP_TXT: case PAYLOAD.GRP_DATA:
        if (p.length > 3 && !this.wasSeen(pkt)) { this.markSeen(packetHash(pkt)); this.onGroupPacket(pkt); }
        break;
      case PAYLOAD.ADVERT:
        if (p.length >= 100 && !p.subarray(0, 32).equals(this.identity.publicKey) && !this.wasSeen(pkt)) {
          this.markSeen(packetHash(pkt)); this.onAdvertPacket(pkt);
        }
        break;
      case PAYLOAD.RAW_CUSTOM:
        if (isDirect(pkt) && !this.wasSeen(pkt)) { this.markSeen(packetHash(pkt)); this.writeFrame(PUSH.RAW_DATA, 0, 0, 0xff, p); }
        break;
      case PAYLOAD.MULTIPART:
        if (p.length >= 5 && (p[0] & 15) === PAYLOAD.ACK) {
          const tmp = { ...pkt, payloadType: PAYLOAD.ACK, payload: p.subarray(1) };
          if (!this.wasSeen(tmp)) { this.markSeen(packetHash(tmp)); this.onAckRecv(tmp, tmp.payload.subarray(0, 4)); }
        }
        break;
      default: break;
    }
  }

  onAckRecv(pkt, ack) {
    const contact = this.processAck(ack);
    if (contact && isFlood(pkt) && contact.outPathLen !== OUT_PATH_UNKNOWN) this.handleReturnPathRetry(contact, pkt.path, pkt.pathLen);
  }

  processAck(ack) {
    const key = hex(ack);
    const entry = this.expectedAcks.find(e => e.ack === key);
    if (!entry) return null;
    entry.ack = null;
    this.writeFrame(PUSH.SEND_CONFIRMED, ack, u32(this.nowMs() - entry.sentAt));
    this.emit('ack', key);
    return entry.contact;
  }

  handleReturnPathRetry(contact, path, pathLen) {
    const payload = this.pathReturn(contact.publicKey[0], this.secretFor(contact), path, pathLen, 0, null);
    if (payload) this.sendDirect(PAYLOAD.PATH, payload, contact.outPath, contact.outPathLen, 3000);
  }

  onPeerPacket(pkt) {
    const p = pkt.payload;
    if (p[0] !== this.selfHash) return;
    for (const contact of this.contactsByHash(p[1])) {
      const secret = this.secretFor(contact);
      const data = macThenDecrypt(secret, p.subarray(2));
      if (!data) continue;
      if (pkt.payloadType === PAYLOAD.PATH) this.onPathData(pkt, contact, secret, data);
      else this.onPeerData(pkt, contact, secret, data);
      return;
    }
  }

  onPathData(pkt, contact, secret, data) {
    const pathLen = data[0];
    if (!isValidPathLen(pathLen)) return;
    let k = 1 + pathByteLen(pathLen);
    if (k >= data.length) return;
    const path = Buffer.from(data.subarray(1, k));
    const extraType = data[k++] & 15;
    const extra = data.subarray(k);
    if (this.onContactPathRecv(contact, pkt, path, pathLen, extraType, extra) && isFlood(pkt)) {
      // reciprocal return path, sent directly along the path we were just given
      const payload = this.pathReturn(contact.publicKey[0], secret, pkt.path, pkt.pathLen, 0, null);
      if (payload) this.sendDirect(PAYLOAD.PATH, payload, path, pathLen, 500);
    }
  }

  onContactPathRecv(contact, pkt, outPath, outPathLen, extraType, extra) {
    if (extraType === PAYLOAD.RESPONSE && extra.length > 4 && this.pending.discovery && extra.readUInt32LE(0) === this.pending.discovery) {
      this.pending.discovery = 0;
      this.writeFrame(PUSH.PATH_DISCOVERY_RESPONSE, 0, contact.publicKey.subarray(0, 6), outPathLen, outPath.subarray(0, pathByteLen(outPathLen)), pkt.pathLen, pkt.path);
      return false;
    }
    contact.outPathLen = outPathLen;
    contact.outPath.fill(0); outPath.copy(contact.outPath);
    contact.lastmod = this.now();
    this.writeFrame(PUSH.PATH_UPDATED, contact.publicKey);
    this.save();
    if (extraType === PAYLOAD.ACK && extra.length >= 4) this.processAck(extra.subarray(0, 4));
    else if (extraType === PAYLOAD.RESPONSE && extra.length > 0) this.onContactResponse(contact, extra);
    return true;
  }

  onPeerData(pkt, contact, secret, data) {
    if (pkt.payloadType === PAYLOAD.TXT_MSG && data.length > 5) {
      const timestamp = data.readUInt32LE(0);
      const txtType = data[4] >> 2;
      const textOffset = txtType === TXT_TYPE.SIGNED_PLAIN ? 9 : 5;
      if (data.length < textOffset || !isValidUtf8TextAndPadding(data.subarray(textOffset))) return;
      const nul = data.indexOf(0, textOffset);
      const textBytes = data.subarray(textOffset, nul < 0 ? data.length : nul);
      this.markConnectionActive(contact);
      if (txtType === TXT_TYPE.PLAIN) {
        contact.lastmod = this.now();
        this.queueContactMessage(contact, TXT_TYPE.PLAIN, pkt, timestamp, Buffer.alloc(0), textBytes);
        const end = 5 + textBytes.length;
        const ack = Buffer.concat([sha256(data.subarray(0, end), contact.publicKey).subarray(0, 4), Buffer.from([data[end + 1] ?? 0]), randomBytes(1)]);
        this.acknowledge(pkt, contact, secret, ack);
      } else if (txtType === TXT_TYPE.CLI_DATA) {
        this.queueContactMessage(contact, txtType, pkt, timestamp, Buffer.alloc(0), textBytes);
      } else if (txtType === TXT_TYPE.CLI_COMMAND) {
        // MyMesh::onCLICommandRecv: contacts with the remote CLI permission (flags bit 4) have
        // the command run here and get the reply as CLI data; for others it is a message.
        if (!(contact.flags & 0x10)) {
          this.queueContactMessage(contact, txtType, pkt, timestamp, Buffer.alloc(0), textBytes);
          return;
        }
        let reply = this.runCli(textBytes.toString('utf8'));
        if (!reply) return;
        reply = utf8Prefix(reply, MAX_TEXT_LEN + 3);
        let now = this.uniqueTime();
        if (now === timestamp) now++;
        const payload = this.datagram(contact, Buffer.concat([u32(now), Buffer.from([TXT_TYPE.CLI_DATA << 2]), reply]));
        if (payload) this.sendToContact(contact, PAYLOAD.TXT_MSG, payload, CLI_REPLY_DELAY);
      } else if (txtType === TXT_TYPE.SIGNED_PLAIN) {
        if (timestamp > contact.syncSince) contact.syncSince = timestamp;
        contact.lastmod = this.now();
        this.save();
        this.queueContactMessage(contact, TXT_TYPE.SIGNED_PLAIN, pkt, timestamp, data.subarray(5, 9), textBytes);
        const ack = sha256(data.subarray(0, 9 + textBytes.length), this.identity.publicKey).subarray(0, 4);
        this.acknowledge(pkt, contact, secret, ack);
      }
    } else if (pkt.payloadType === PAYLOAD.REQ && data.length > 4) {
      const reply = this.onContactRequest(contact, data.readUInt32LE(0), data.subarray(4));
      if (!reply) return;
      if (isFlood(pkt)) {
        const payload = this.pathReturn(contact.publicKey[0], secret, pkt.path, pkt.pathLen, PAYLOAD.RESPONSE, reply);
        if (payload) this.sendFlood(PAYLOAD.PATH, payload, SERVER_RESPONSE_DELAY);
      } else {
        const payload = this.datagram(contact, reply);
        if (payload) this.sendToContact(contact, PAYLOAD.RESPONSE, payload, SERVER_RESPONSE_DELAY);
      }
    } else if (pkt.payloadType === PAYLOAD.RESPONSE && data.length > 0) {
      this.onContactResponse(contact, data);
      if (isFlood(pkt) && contact.outPathLen !== OUT_PATH_UNKNOWN) this.handleReturnPathRetry(contact, pkt.path, pkt.pathLen);
    }
  }

  acknowledge(pkt, contact, secret, ack) {
    if (isFlood(pkt)) {
      const payload = this.pathReturn(contact.publicKey[0], secret, pkt.path, pkt.pathLen, PAYLOAD.ACK, ack);
      if (payload) this.sendFlood(PAYLOAD.PATH, payload, TXT_ACK_DELAY);
    } else {
      this.sendAckTo(contact, ack);
    }
  }

  telemetryLpp(permissions) {
    const parts = [Buffer.from([1, 116, (BATTERY_MV / 10) >> 8, (BATTERY_MV / 10) & 0xff])]; // LPP voltage, channel 1
    if ((permissions & TELEM_PERM.LOCATION) && (this.prefs.lat || this.prefs.lon)) {
      const gps = Buffer.alloc(11); gps[0] = 1; gps[1] = 136;
      gps.writeIntBE(Math.round(this.prefs.lat / 100), 2, 3); gps.writeIntBE(Math.round(this.prefs.lon / 100), 5, 3); gps.writeIntBE(0, 8, 3);
      parts.push(gps);
    }
    return Buffer.concat(parts);
  }

  onContactRequest(contact, senderTimestamp, data) {
    if (data[0] !== REQ_TYPE.GET_TELEMETRY_DATA) return null;
    const cp = contact.flags >> 1;
    const mode = (setting, bit) => setting === TELEM_MODE.ALLOW_ALL ? bit : setting === TELEM_MODE.ALLOW_FLAGS ? cp & bit : 0;
    let permissions = mode(this.prefs.telemetryBase, TELEM_PERM.BASE) | mode(this.prefs.telemetryLoc, TELEM_PERM.LOCATION) | mode(this.prefs.telemetryEnv, TELEM_PERM.ENVIRONMENT);
    permissions &= ~(data[1] ?? 0) & 0xff;
    if (!(permissions & TELEM_PERM.BASE)) return null;
    return Buffer.concat([u32(senderTimestamp), this.telemetryLpp(permissions)]);
  }

  onContactResponse(contact, data) {
    if (data.length < 4) return;
    const tag = data.readUInt32LE(0);
    const prefix4 = hex(contact.publicKey.subarray(0, 4));
    const prefix6 = contact.publicKey.subarray(0, 6);
    if (this.pending.login && this.pending.login === prefix4) {
      this.pending.login = null;
      if (data.subarray(4, 6).toString('latin1') === 'OK') {
        this.writeFrame(PUSH.LOGIN_SUCCESS, 0, prefix6);
      } else if (data[4] === 0) { // RESP_SERVER_LOGIN_OK; fields a short reply lacks read as 0
        const at = k => data[k] ?? 0;
        const keepAlive = at(5) * 16;
        if (keepAlive > 0) this.startConnection(contact, keepAlive);
        this.writeFrame(PUSH.LOGIN_SUCCESS, at(6), prefix6, u32(tag), at(7), at(12));
      } else {
        this.writeFrame(PUSH.LOGIN_FAIL, 0, prefix6);
      }
    } else if (data.length > 4 && this.pending.status && this.pending.status === prefix4) {
      this.pending.status = null;
      this.writeFrame(PUSH.STATUS_RESPONSE, 0, prefix6, data.subarray(4));
    } else if (data.length > 4 && this.pending.telemetry && tag === this.pending.telemetry) {
      this.pending.telemetry = 0;
      this.writeFrame(PUSH.TELEMETRY_RESPONSE, 0, prefix6, data.subarray(4));
    } else if (data.length > 4 && this.pending.req && tag === this.pending.req) {
      this.pending.req = 0;
      this.writeFrame(PUSH.BINARY_RESPONSE, 0, u32(tag), data.subarray(4));
    } else {
      this.writeFrame(PUSH.BINARY_RESPONSE, 0, data);
    }
  }

  onGroupPacket(pkt) {
    const p = pkt.payload;
    for (let idx = 0; idx < MAX_GROUP_CHANNELS; idx++) {
      const ch = this.channels[idx];
      if (!ch || !ch.name || channelHash(this.channelSecret(ch)) !== p[0]) continue;
      const data = macThenDecrypt(this.channelSecret(ch), p.subarray(1));
      if (!data) continue;
      const pathLen = isFlood(pkt) ? pkt.pathLen : 0xff;
      if (pkt.payloadType === PAYLOAD.GRP_TXT) {
        if (data.length < 5 || (data[4] >> 2) !== 0) return;
        const nul = data.indexOf(0, 5);
        const text = data.subarray(5, nul < 0 ? data.length : nul);
        const head = this.appTargetVer >= 3 ? Buffer.from([RESP.CHANNEL_MSG_RECV_V3, 0, 0, 0]) : Buffer.from([RESP.CHANNEL_MSG_RECV]);
        this.queueFrame(Buffer.concat([head, Buffer.from([idx, pathLen, TXT_TYPE.PLAIN]), data.subarray(0, 4), text]));
      } else {
        if (data.length < 3) return;
        const dataLen = data[2];
        if (dataLen > data.length - 3 || dataLen > MAX_FRAME_SIZE - 9) return;
        this.queueFrame(Buffer.concat([Buffer.from([RESP.CHANNEL_DATA_RECV, 0, 0, 0, idx, pathLen, data[0], data[1], dataLen]), data.subarray(3, 3 + dataLen)]));
      }
      return;
    }
  }
  channelSecret(ch) { const s = Buffer.alloc(32); ch.secret.copy(s, 0, 0, 32); return s; }

  onTraceRecv(pkt, tag, authCode, flags, hashes) {
    const pathSz = flags & 3;
    const len = hashes.length;
    if (12 + len + (len >> pathSz) + 1 > MAX_FRAME_SIZE) return;
    const snrs = Buffer.alloc(len >> pathSz); pkt.path.copy(snrs, 0, 0, snrs.length);
    this.writeFrame(PUSH.TRACE_DATA, 0, len, flags, u32(tag), u32(authCode), hashes, snrs, 0);
  }

  onAdvertPacket(pkt, { imported = false } = {}) {
    const p = pkt.payload;
    const publicKey = Buffer.from(p.subarray(0, 32));
    const timestamp = p.readUInt32LE(32);
    const appData = p.subarray(100, Math.min(p.length, 132));
    let valid = false;
    try {
      const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKey]), format: 'der', type: 'spki' });
      valid = verify(null, Buffer.concat([publicKey, p.subarray(32, 36), appData]), key, p.subarray(36, 100));
    } catch { valid = false; }
    if (!valid) return;
    const advert = parseAdvertData(appData);
    if (!advert || !advert.name) return;

    const key = hex(publicKey);
    let contact = this.contacts.get(key) ?? null;
    if (contact && timestamp <= contact.lastAdvertTimestamp) return; // replay
    this.anonContacts.delete(key);

    const raw = writePacket({ routeType: ROUTE.FLOOD, payloadType: PAYLOAD.ADVERT, payloadVersion: pkt.payloadVersion, pathLen: pkt.pathLen, path: pkt.path, payload: p });
    const populate = c => {
      c.name = advert.name.slice(0, 64); c.type = advert.type;
      if (advert.hasLocation) { c.lat = advert.lat; c.lon = advert.lon; }
      c.lastAdvertTimestamp = timestamp; c.lastmod = this.now();
      return c;
    };
    if (!contact) {
      const candidate = populate(new Contact({ publicKey }));
      const hops = pkt.pathLen & 63;
      const tooFar = this.prefs.autoaddMaxHops > 0 && hops >= this.prefs.autoaddMaxHops;
      if (!this.shouldAutoAdd(advert.type) || tooFar) {
        this.onDiscoveredContact(candidate, true, pkt);
        return;
      }
      if (this.contacts.size >= MAX_CONTACTS && !this.evictOldest()) {
        this.onDiscoveredContact(candidate, true, pkt);
        this.writeFrame(PUSH.CONTACTS_FULL);
        return;
      }
      contact = candidate;
      this.contacts.set(key, contact);
    }
    this.advertBlobs.set(key, raw);
    populate(contact);
    this.onDiscoveredContact(contact, false, pkt);
    this.save();
    this.emit('advert', contact.toJSON(), imported);
  }

  shouldAutoAdd(type) {
    if ((this.prefs.manualAddContacts & 1) === 0) return true;
    const bit = { [ADV_TYPE.CHAT]: AUTO_ADD.CHAT, [ADV_TYPE.REPEATER]: AUTO_ADD.REPEATER, [ADV_TYPE.ROOM]: AUTO_ADD.ROOM_SERVER, [ADV_TYPE.SENSOR]: AUTO_ADD.SENSOR }[type];
    return !!bit && (this.prefs.autoaddConfig & bit) !== 0;
  }

  evictOldest() {
    if (!(this.prefs.autoaddConfig & AUTO_ADD.OVERWRITE_OLDEST)) return false;
    let oldest = null;
    for (const c of this.contacts.values()) if (!(c.flags & 1) && (!oldest || c.lastmod < oldest.lastmod)) oldest = c;
    if (!oldest) return false;
    this.contacts.delete(oldest.key); this.advertBlobs.delete(oldest.key); this.secrets.delete(oldest.key);
    this.writeFrame(PUSH.CONTACT_DELETED, oldest.publicKey);
    return true;
  }

  onDiscoveredContact(contact, isNew, pkt) {
    if (isNew) this.writeFrame(this.contactFrame(PUSH.NEW_ADVERT, contact));
    else this.writeFrame(PUSH.ADVERT, contact.publicKey);
    if (isValidPathLen(pkt.pathLen)) {
      const key = hex(contact.publicKey.subarray(0, 7));
      this.advertPaths.delete(key);
      this.advertPaths.set(key, { recvTimestamp: this.now(), pathLen: pkt.pathLen, path: Buffer.from(pkt.path) });
      if (this.advertPaths.size > ADVERT_PATH_TABLE_SIZE) this.advertPaths.delete(this.advertPaths.keys().next().value);
    }
  }

  contactFrame(code, c) {
    const f = Buffer.alloc(148);
    f[0] = code; c.publicKey.copy(f, 1);
    f[33] = c.type; f[34] = c.flags; f[35] = c.outPathLen; c.outPath.copy(f, 36, 0, 64);
    fixed(c.name, 32).copy(f, 100);
    f.writeUInt32LE(c.lastAdvertTimestamp >>> 0, 132); f.writeInt32LE(c.lat | 0, 136); f.writeInt32LE(c.lon | 0, 140); f.writeUInt32LE(c.lastmod >>> 0, 144);
    return f;
  }

  // ---------- room/repeater 'connections' (keep-alive is not used by the companion firmware)

  startConnection(contact, keepAliveSecs) {
    if (this.connections.size >= MAX_CONNECTIONS && !this.connections.has(contact.key)) return;
    this.connections.set(contact.key, { keepAliveSecs, lastActivity: this.now() });
  }
  markConnectionActive(contact) {
    const conn = this.connections.get(contact.key);
    if (conn) conn.lastActivity = this.now();
  }

  // ---------- app commands

  handleFrame(frame) {
    if (!frame.length) return;
    try { this.handleCommand(frame); } catch (error) {
      this.emit('log', `Command ${frame[0]} failed: ${error.message}`);
      this.err(ERR.ILLEGAL_ARG);
    }
  }

  requireTransmit() {
    if (!this.sendEnabled) { this.disabled(); return false; }
    if (!this.canTransmit()) { this.err(ERR.BAD_STATE); return false; }
    if (this.txFull) { this.err(ERR.TABLE_FULL); return false; }
    return true;
  }

  sent(flood, tag, estTimeout) { this.writeFrame(RESP.SENT, flood ? 1 : 0, tag, u32(estTimeout)); }
  clearPending() { this.pending = { login: null, status: null, telemetry: 0, req: 0, discovery: 0 }; }

  handleCommand(f) {
    const len = f.length;
    const cmd = f[0];
    switch (cmd) {
      case CMD.DEVICE_QUERY: {
        if (len < 2) break;
        this.appTargetVer = f[1]; this.save();
        const date = Buffer.alloc(12); Buffer.from(FIRMWARE_BUILD_DATE).copy(date);
        return this.writeFrame(RESP.DEVICE_INFO, FIRMWARE_VER_CODE, MAX_CONTACTS / 2, MAX_GROUP_CHANNELS, u32(this.prefs.blePin),
          date, fixed(MANUFACTURER, 40), fixed(FIRMWARE_VERSION, 20), this.prefs.clientRepeat ? 1 : 0, this.prefs.pathHashMode);
      }
      case CMD.APP_START: {
        if (len < 8) break;
        const pr = this.prefs;
        return this.writeFrame(RESP.SELF_INFO, ADV_TYPE.CHAT, pr.txPower, pr.maxTxPower, this.identity.publicKey, i32(pr.lat), i32(pr.lon),
          pr.multiAcks, pr.advertLocPolicy, (pr.telemetryEnv << 4) | (pr.telemetryLoc << 2) | pr.telemetryBase, pr.manualAddContacts,
          u32(pr.freqKhz), u32(pr.bwHz), pr.sf, pr.cr, Buffer.from(pr.name));
      }
      case CMD.SEND_TXT_MSG: {
        if (len < 14) break;
        const txtType = f[1], attempt = f[2], timestamp = f.readUInt32LE(3);
        const contact = this.lookupContact(f.subarray(7, 13));
        if (!contact) return this.err(ERR.NOT_FOUND);
        if (![TXT_TYPE.PLAIN, TXT_TYPE.CLI_DATA, TXT_TYPE.CLI_COMMAND].includes(txtType)) return this.err(ERR.UNSUPPORTED_CMD);
        if (!this.requireTransmit()) return;
        let text = f.subarray(13); const nul = text.indexOf(0); if (nul >= 0) text = text.subarray(0, nul);
        if (text.length > MAX_TEXT_LEN || (attempt > 3 && text.length > MAX_TEXT_LEN - 2)) return this.err(ERR.TABLE_FULL);
        let body, ack = Buffer.alloc(4);
        if (txtType === TXT_TYPE.PLAIN) {
          body = Buffer.concat([u32(timestamp), Buffer.from([attempt & 3]), text]);
          ack = sha256(body, this.identity.publicKey).subarray(0, 4);
          if (attempt > 3) body = Buffer.concat([body, Buffer.from([0, attempt])]);
        } else {
          body = Buffer.concat([u32(this.uniqueTime()), Buffer.from([(attempt & 3) | (txtType << 2)]), text]);
        }
        const payload = this.datagram(contact, body);
        if (!payload) return this.err(ERR.TABLE_FULL);
        const { flood, estTimeout } = this.sendToContact(contact, PAYLOAD.TXT_MSG, payload);
        if (txtType === TXT_TYPE.PLAIN) {
          this.expectedAcks.push({ ack: hex(ack), sentAt: this.nowMs(), contact });
          if (this.expectedAcks.length > EXPECTED_ACK_TABLE_SIZE) this.expectedAcks.shift();
        }
        return this.sent(flood, ack, estTimeout);
      }
      case CMD.SEND_CHANNEL_TXT_MSG: {
        if (len < 7) break;
        if (f[1] !== TXT_TYPE.PLAIN) return this.err(ERR.UNSUPPORTED_CMD);
        const ch = f[2] < MAX_GROUP_CHANNELS ? this.channels[f[2]] : undefined;
        if (!ch) return this.err(ERR.NOT_FOUND);
        if (!this.requireTransmit()) return;
        const prefix = Buffer.from(`${this.prefs.name}: `);
        let text = f.subarray(7);
        if (prefix.length + text.length > MAX_TEXT_LEN) text = utf8Prefix(text.toString('utf8'), Math.max(0, MAX_TEXT_LEN - prefix.length));
        const data = Buffer.concat([f.subarray(3, 7), Buffer.from([0]), prefix, text]);
        const secret = this.channelSecret(ch);
        this.sendFlood(PAYLOAD.GRP_TXT, Buffer.concat([Buffer.from([channelHash(secret)]), encryptThenMac(secret, data)]));
        return this.ok();
      }
      case CMD.SEND_CHANNEL_DATA: {
        if (len < 4) return this.err(ERR.ILLEGAL_ARG);
        const idx = f[1], pathLen = f[2];
        if (!isValidPathLen(pathLen) && pathLen !== OUT_PATH_UNKNOWN) return this.err(ERR.ILLEGAL_ARG);
        let i = 3, path = Buffer.alloc(0);
        if (pathLen !== OUT_PATH_UNKNOWN) { path = f.subarray(i, i + pathByteLen(pathLen)); i += path.length; }
        if (i + 2 > len) return this.err(ERR.ILLEGAL_ARG);
        const dataType = f.readUInt16LE(i); i += 2;
        const data = f.subarray(i);
        const ch = idx < MAX_GROUP_CHANNELS ? this.channels[idx] : undefined;
        if (!ch) return this.err(ERR.NOT_FOUND);
        if (dataType === 0 || data.length > MAX_PACKET_PAYLOAD - 16 - 3) return this.err(ERR.ILLEGAL_ARG);
        if (!this.requireTransmit()) return;
        const secret = this.channelSecret(ch);
        const payload = Buffer.concat([Buffer.from([channelHash(secret)]), encryptThenMac(secret, Buffer.concat([u16(dataType), Buffer.from([data.length]), data]))]);
        if (pathLen === OUT_PATH_UNKNOWN) this.sendFlood(PAYLOAD.GRP_DATA, payload); else this.sendDirect(PAYLOAD.GRP_DATA, payload, path, pathLen);
        return this.ok();
      }
      case CMD.GET_CONTACTS: {
        const since = len >= 5 ? f.readUInt32LE(1) : 0;
        this.writeFrame(RESP.CONTACTS_START, u32(this.contacts.size));
        let mostRecent = 0;
        for (const c of this.contacts.values()) {
          if (c.lastmod <= since) continue;
          this.writeFrame(this.contactFrame(RESP.CONTACT, c));
          mostRecent = Math.max(mostRecent, c.lastmod);
        }
        return this.writeFrame(RESP.END_OF_CONTACTS, u32(mostRecent));
      }
      case CMD.SET_ADVERT_NAME: {
        if (len < 2) break;
        this.prefs.name = cString(utf8Prefix(f.subarray(1).toString('utf8'), 31));
        this.save(); return this.ok();
      }
      case CMD.SET_ADVERT_LATLON: {
        if (len < 9) break;
        const lat = f.readInt32LE(1), lon = f.readInt32LE(5);
        if (Math.abs(lat) > 90e6 || Math.abs(lon) > 180e6) return this.err(ERR.ILLEGAL_ARG);
        this.prefs.lat = lat; this.prefs.lon = lon; this.save(); return this.ok();
      }
      case CMD.GET_DEVICE_TIME: return this.writeFrame(RESP.CURR_TIME, u32(this.now()));
      case CMD.SET_DEVICE_TIME: {
        // The host clock is used as is; like the firmware, a time earlier than it is refused.
        if (len < 5) break;
        return f.readUInt32LE(1) >= this.now() ? this.ok() : this.err(ERR.ILLEGAL_ARG);
      }
      case CMD.SEND_SELF_ADVERT: {
        if (!this.requireTransmit()) return;
        const payload = this.selfAdvertPayload();
        if (len >= 2 && f[1] === 1) this.sendFlood(PAYLOAD.ADVERT, payload, 0, this.scopeKey(true));
        else this.sendZeroHop(PAYLOAD.ADVERT, payload);
        return this.ok();
      }
      case CMD.RESET_PATH: {
        if (len < 33) break;
        const c = this.lookupContact(f.subarray(1, 33));
        if (!c) return this.err(ERR.NOT_FOUND);
        c.outPathLen = OUT_PATH_UNKNOWN; this.save(); return this.ok();
      }
      case CMD.ADD_UPDATE_CONTACT: {
        if (len < 36) break;
        const g = Buffer.alloc(148); f.copy(g, 0, 0, 148);
        const publicKey = Buffer.from(g.subarray(1, 33));
        const existing = this.lookupContact(publicKey);
        const contact = existing && existing.type !== ADV_TYPE.NONE ? existing : new Contact({ publicKey });
        if (!isValidPathLen(g[35]) && g[35] !== OUT_PATH_UNKNOWN) return this.err(ERR.ILLEGAL_ARG);
        contact.type = g[33]; contact.flags = g[34]; contact.outPathLen = g[35]; g.copy(contact.outPath, 0, 36, 100);
        contact.name = cString(g.subarray(100, 131)); contact.lastAdvertTimestamp = g.readUInt32LE(132);
        if (len >= 144) { contact.lat = g.readInt32LE(136); contact.lon = g.readInt32LE(140); }
        contact.lastmod = len >= 148 ? g.readUInt32LE(144) : this.now();
        if (!this.contacts.has(contact.key)) {
          if (this.contacts.size >= MAX_CONTACTS && !this.evictOldest()) return this.err(ERR.TABLE_FULL);
          this.anonContacts.delete(contact.key);
          this.contacts.set(contact.key, contact);
        }
        this.save(); return this.ok();
      }
      case CMD.REMOVE_CONTACT: {
        const c = len >= 33 ? this.lookupContact(f.subarray(1, 33)) : null;
        if (!c) return this.err(ERR.NOT_FOUND);
        this.contacts.delete(c.key); this.anonContacts.delete(c.key); this.advertBlobs.delete(c.key); this.secrets.delete(c.key); this.connections.delete(c.key);
        this.save(); return this.ok();
      }
      case CMD.SHARE_CONTACT: {
        const c = len >= 33 ? this.lookupContact(f.subarray(1, 33)) : null;
        if (!c) return this.err(ERR.NOT_FOUND);
        const blob = this.advertBlobs.get(c.key);
        const pkt = blob && readPacket(blob);
        if (!pkt) return this.err(ERR.TABLE_FULL);
        if (!this.requireTransmit()) return;
        this.sendZeroHop(PAYLOAD.ADVERT, pkt.payload, 0, [0, 0]);
        return this.ok();
      }
      case CMD.GET_CONTACT_BY_KEY: {
        const c = len >= 33 ? this.lookupContact(f.subarray(1, 33)) : null;
        if (!c) return this.err(ERR.NOT_FOUND);
        return this.writeFrame(this.contactFrame(RESP.CONTACT, c));
      }
      case CMD.EXPORT_CONTACT: {
        if (len < 33) {
          const raw = writePacket({ routeType: ROUTE.FLOOD, payloadType: PAYLOAD.ADVERT, payload: this.selfAdvertPayload() });
          return this.writeFrame(RESP.EXPORT_CONTACT, raw);
        }
        const c = this.lookupContact(f.subarray(1, 33));
        const blob = c && this.advertBlobs.get(c.key);
        if (!blob) return this.err(ERR.NOT_FOUND);
        return this.writeFrame(RESP.EXPORT_CONTACT, blob);
      }
      case CMD.IMPORT_CONTACT: {
        if (len <= 2 + 32 + 64) break;
        const pkt = readPacket(Buffer.from(f.subarray(1)));
        if (!pkt || pkt.payloadType !== PAYLOAD.ADVERT) return this.err(ERR.ILLEGAL_ARG);
        this.ok();
        const p = pkt.payload;
        if (p.length >= 100 && !p.subarray(0, 32).equals(this.identity.publicKey)) this.onAdvertPacket({ ...pkt, routeType: ROUTE.FLOOD }, { imported: true });
        return;
      }
      case CMD.SYNC_NEXT_MESSAGE: {
        const frame = this.offlineQueue.shift();
        if (!frame) return this.writeFrame(RESP.NO_MORE_MESSAGES);
        this.save();
        return this.writeFrame(frame);
      }
      case CMD.SET_RADIO_PARAMS: {
        if (len < 11) break;
        const freq = f.readUInt32LE(1), bw = f.readUInt32LE(5), sf = f[9], cr = f[10], repeat = len > 11 ? f[11] : 0;
        // There is no radio: the values are stored and reported back, and only affect airtime
        // estimates. The client repeat flag is stored and reported too; packets from the bridge
        // are never sent back out.
        if (repeat && !REPEAT_FREQ_RANGES.some(([lo, hi]) => freq >= lo && freq <= hi)) return this.err(ERR.ILLEGAL_ARG);
        if (freq < 150000 || freq > 2500000 || sf < 5 || sf > 12 || cr < 5 || cr > 8 || bw < 7000 || bw > 500000) return this.err(ERR.ILLEGAL_ARG);
        Object.assign(this.prefs, { freqKhz: freq, bwHz: bw, sf, cr, clientRepeat: repeat ? 1 : 0 }); this.save(); return this.ok();
      }
      case CMD.SET_RADIO_TX_POWER: {
        if (len < 2) break;
        const power = f.readInt8(1);
        if (power < -9 || power > this.prefs.maxTxPower) return this.err(ERR.ILLEGAL_ARG);
        this.prefs.txPower = power; this.save(); return this.ok();
      }
      case CMD.SET_TUNING_PARAMS: {
        if (len < 9) break;
        this.prefs.rxDelayBase = f32(f32(f.readUInt32LE(1)) / 1000); this.prefs.airtimeFactor = f32(f32(f.readUInt32LE(5)) / 1000);
        this.save(); return this.ok();
      }
      case CMD.GET_TUNING_PARAMS: {
        const scaled = value => u32(Math.trunc(f32(f32(value) * 1000)));
        return this.writeFrame(RESP.TUNING_PARAMS, scaled(this.prefs.rxDelayBase), scaled(this.prefs.airtimeFactor));
      }
      case CMD.SET_OTHER_PARAMS: {
        if (len < 2) break;
        this.prefs.manualAddContacts = f[1];
        if (len >= 3) { this.prefs.telemetryBase = f[2] & 3; this.prefs.telemetryLoc = (f[2] >> 2) & 3; this.prefs.telemetryEnv = (f[2] >> 4) & 3; }
        if (len >= 4) this.prefs.advertLocPolicy = f[3];
        if (len >= 5) this.prefs.multiAcks = f[4];
        this.save(); return this.ok();
      }
      case CMD.SET_PATH_HASH_MODE: {
        if (len < 3 || f[1] !== 0) break;
        if (f[2] >= 3) return this.err(ERR.ILLEGAL_ARG);
        this.prefs.pathHashMode = f[2]; this.save(); return this.ok();
      }
      case CMD.REBOOT: {
        if (f.subarray(1, 7).toString('latin1') !== 'reboot') break;
        return this.reboot(); // the firmware sends no reply
      }
      case CMD.GET_BATT_AND_STORAGE: {
        const used = Math.ceil(JSON.stringify([...this.contacts.values()]).length / 1024);
        return this.writeFrame(RESP.BATT_AND_STORAGE, u16(BATTERY_MV), u32(used), u32(4096));
      }
      case CMD.EXPORT_PRIVATE_KEY: {
        if (!this.allowKeyExport) return this.disabled();
        const expanded = createHash('sha512').update(this.seed).digest();
        expanded[0] &= 248; expanded[31] &= 63; expanded[31] |= 64;
        return this.writeFrame(RESP.PRIVATE_KEY, expanded);
      }
      case CMD.IMPORT_PRIVATE_KEY: if (len < 65) break; return this.disabled();
      case CMD.FACTORY_RESET: {
        if (f.subarray(1, 6).toString('latin1') !== 'reset') break;
        return this.factoryReset();
      }
      case CMD.SEND_RAW_DATA: {
        if (len < 6) break;
        const pathLen = f[1];
        if (!isValidPathLen(pathLen)) return this.err(ERR.UNSUPPORTED_CMD);
        const path = f.subarray(2, 2 + pathByteLen(pathLen)), i = 2 + path.length;
        if (i + 4 > len) return this.err(ERR.ILLEGAL_ARG);
        if (len - i > MAX_PACKET_PAYLOAD) return this.err(ERR.TABLE_FULL);
        if (!this.requireTransmit()) return;
        this.sendDirect(PAYLOAD.RAW_CUSTOM, Buffer.from(f.subarray(i)), path, pathLen);
        return this.ok();
      }
      case CMD.SEND_LOGIN: {
        if (len < 33) break;
        const c = this.lookupContact(f.subarray(1, 33));
        if (!c) return this.err(ERR.NOT_FOUND);
        if (!this.requireTransmit()) return;
        const password = utf8Prefix(cString(f.subarray(33)), 15);
        const data = Buffer.concat([u32(this.uniqueTime()), c.type === ADV_TYPE.ROOM ? u32(c.syncSince) : Buffer.alloc(0), password]);
        const payload = Buffer.concat([Buffer.from([c.publicKey[0]]), this.identity.publicKey, encryptThenMac(this.secretFor(c), data)]);
        const { flood, estTimeout } = this.sendToContact(c, PAYLOAD.ANON_REQ, payload);
        this.clearPending();
        this.pending.login = hex(c.publicKey.subarray(0, 4));
        return this.sent(flood, c.publicKey.subarray(0, 4), estTimeout);
      }
      case CMD.SEND_ANON_REQ: {
        if (len <= 33) break;
        const publicKey = Buffer.from(f.subarray(1, 33));
        let c = this.lookupContact(publicKey);
        if (!c) {
          c = new Contact({ publicKey, outPathLen: 0, type: ADV_TYPE.NONE, lastmod: this.now() });
          this.anonContacts.set(c.key, c);
          if (this.anonContacts.size > MAX_ANON_CONTACTS) this.anonContacts.delete(this.anonContacts.keys().next().value);
        }
        if (!this.requireTransmit()) return;
        const tag = this.uniqueTime();
        const data = Buffer.concat([u32(tag), f.subarray(33)]);
        if (data.length + 33 + 15 > MAX_PACKET_PAYLOAD) return this.err(ERR.TABLE_FULL);
        const payload = Buffer.concat([Buffer.from([c.publicKey[0]]), this.identity.publicKey, encryptThenMac(this.secretFor(c), data)]);
        const { flood, estTimeout } = this.sendToContact(c, PAYLOAD.ANON_REQ, payload);
        this.clearPending(); this.pending.req = tag;
        return this.sent(flood, u32(tag), estTimeout);
      }
      case CMD.SEND_STATUS_REQ:
      case CMD.SEND_TELEMETRY_REQ:
      case CMD.SEND_BINARY_REQ:
      case CMD.SEND_PATH_DISCOVERY_REQ:
        return this.handleRequestCommand(f);
      case CMD.HAS_CONNECTION: {
        if (len < 33) break;
        return this.connections.has(hex(f.subarray(1, 33))) ? this.ok() : this.err(ERR.NOT_FOUND);
      }
      case CMD.LOGOUT: {
        if (len < 33) break;
        this.connections.delete(hex(f.subarray(1, 33))); return this.ok();
      }
      case CMD.GET_CHANNEL: {
        if (len < 2) break;
        const idx = f[1];
        if (idx >= MAX_GROUP_CHANNELS) return this.err(ERR.NOT_FOUND);
        const ch = this.channels[idx];
        const secret = Buffer.alloc(16); ch?.secret.copy(secret, 0, 0, 16);
        return this.writeFrame(RESP.CHANNEL_INFO, idx, fixed(ch?.name ?? '', 32), secret);
      }
      case CMD.SET_CHANNEL: {
        if (len >= 2 + 32 + 32) return this.err(ERR.UNSUPPORTED_CMD);
        if (len < 2 + 32 + 16) break;
        const idx = f[1];
        if (idx >= MAX_GROUP_CHANNELS) return this.err(ERR.NOT_FOUND);
        const name = cString(f.subarray(2, 34)).slice(0, 31);
        const secret = Buffer.from(f.subarray(34, 50));
        this.channels[idx] = name || secret.some(b => b) ? { name, secret } : null;
        this.save(); return this.ok();
      }
      case CMD.SIGN_START:
        this.signData = [];
        return this.writeFrame(RESP.SIGN_START, 0, u32(MAX_SIGN_DATA_LEN));
      case CMD.SIGN_DATA: {
        if (len <= 1) break;
        if (!this.signData) return this.err(ERR.BAD_STATE);
        if (this.signData.reduce((n, b) => n + b.length, 0) + len - 1 > MAX_SIGN_DATA_LEN) return this.err(ERR.TABLE_FULL);
        this.signData.push(Buffer.from(f.subarray(1))); return this.ok();
      }
      case CMD.SIGN_FINISH: {
        if (!this.signData) return this.err(ERR.BAD_STATE);
        const signature = sign(null, Buffer.concat(this.signData), this.identity.privateKey);
        this.signData = null;
        return this.writeFrame(RESP.SIGNATURE, signature);
      }
      case CMD.SEND_TRACE_PATH: {
        if (len <= 10 || len - 10 >= MAX_PACKET_PAYLOAD - 5) break;
        const pathLen = len - 10, flags = f[9], pathSz = flags & 3;
        if ((pathLen >> pathSz) > 64 || pathLen % (1 << pathSz)) return this.err(ERR.ILLEGAL_ARG);
        if (!this.requireTransmit()) return;
        const payload = Buffer.from(f.subarray(1, 10));
        const bytes = this.sendDirect(PAYLOAD.TRACE, payload, Buffer.from(f.subarray(10)), pathLen);
        return this.sent(false, f.subarray(1, 5), this.directTimeout(this.airtime(bytes.length), pathLen >> pathSz));
      }
      case CMD.SET_DEVICE_PIN: {
        if (len < 5) break;
        const pin = f.readUInt32LE(1);
        if (pin !== 0 && (pin < 100000 || pin > 999999)) return this.err(ERR.ILLEGAL_ARG);
        this.prefs.blePin = pin; this.save(); return this.ok();
      }
      case CMD.GET_CUSTOM_VARS: return this.writeFrame(RESP.CUSTOM_VARS);
      case CMD.SET_CUSTOM_VAR: if (len < 4) break; return this.err(ERR.ILLEGAL_ARG); // no sensors to configure
      case CMD.GET_ADVERT_PATH: {
        if (len < 34) break;
        const found = this.advertPaths.get(hex(f.subarray(2, 9)));
        if (!found) return this.err(ERR.NOT_FOUND);
        return this.writeFrame(RESP.ADVERT_PATH, u32(found.recvTimestamp), found.pathLen, found.path);
      }
      case CMD.GET_STATS: {
        if (len < 2) break;
        const s = this.stats;
        if (f[1] === STATS_TYPE.CORE) {
          return this.writeFrame(RESP.STATS, STATS_TYPE.CORE, u16(BATTERY_MV), u32(Math.floor((this.nowMs() - this.startedAt) / 1000)), u16(this.canTransmit() ? 0 : 1), Math.min(255, this.txQueue.length));
        }
        if (f[1] === STATS_TYPE.RADIO) {
          return this.writeFrame(RESP.STATS, STATS_TYPE.RADIO, u16(0), 0, 0, u32(Math.floor(s.txAirMs / 1000)), u32(Math.floor(s.rxAirMs / 1000)));
        }
        if (f[1] === STATS_TYPE.PACKETS) {
          return this.writeFrame(RESP.STATS, STATS_TYPE.PACKETS, u32(s.recv), u32(s.sent), u32(s.sentFlood), u32(s.sentDirect), u32(s.recvFlood), u32(s.recvDirect), u32(s.recvErrors));
        }
        return this.err(ERR.ILLEGAL_ARG);
      }
      case CMD.SET_FLOOD_SCOPE_KEY: {
        if (len < 2) break;
        if (f[1] === 0) {
          this.sendScope = Buffer.alloc(16); if (len >= 18) f.copy(this.sendScope, 0, 2, 18);
          this.sendUnscoped = false; return this.ok();
        }
        if (f[1] === 1) { this.sendUnscoped = true; return this.ok(); }
        break;
      }
      case CMD.SET_DEFAULT_FLOOD_SCOPE: {
        if (len >= 1 + 31 + 16) {
          const name = cString(f.subarray(1, 32));
          if (!name.length || Buffer.byteLength(name) >= 31) return this.err(ERR.ILLEGAL_ARG);
          this.prefs.defaultScopeName = name; this.prefs.defaultScopeKey = hex(f.subarray(32, 48));
        } else {
          this.prefs.defaultScopeName = ''; this.prefs.defaultScopeKey = hex(Buffer.alloc(16));
        }
        this.save(); return this.ok();
      }
      case CMD.GET_DEFAULT_FLOOD_SCOPE:
        if (!this.prefs.defaultScopeName) return this.writeFrame(RESP.DEFAULT_FLOOD_SCOPE);
        return this.writeFrame(RESP.DEFAULT_FLOOD_SCOPE, fixed(this.prefs.defaultScopeName, 31), Buffer.from(this.prefs.defaultScopeKey, 'hex'));
      case CMD.SEND_CONTROL_DATA: {
        if (len < 2 || !(f[1] & 0x80)) break;
        if (len - 1 > MAX_PACKET_PAYLOAD) return this.err(ERR.TABLE_FULL);
        if (!this.requireTransmit()) return;
        this.sendZeroHop(PAYLOAD.CONTROL, Buffer.from(f.subarray(1)));
        return this.ok();
      }
      case CMD.SET_AUTOADD_CONFIG: {
        if (len < 2) break;
        this.prefs.autoaddConfig = f[1];
        if (len >= 3) this.prefs.autoaddMaxHops = Math.min(f[2], 64);
        this.save(); return this.ok();
      }
      case CMD.GET_AUTOADD_CONFIG: return this.writeFrame(RESP.AUTOADD_CONFIG, this.prefs.autoaddConfig, this.prefs.autoaddMaxHops);
      case CMD.GET_ALLOWED_REPEAT_FREQ:
        return this.writeFrame(RESP.ALLOWED_REPEAT_FREQ, ...REPEAT_FREQ_RANGES.flat().map(u32));
      case CMD.SEND_RAW_PACKET: {
        if (len < 4) break; // [cmd][priority][raw packet]; the priority does not matter here
        if (this.sendEnabled && this.canTransmit() && this.txFull) return this.err(ERR.TABLE_FULL);
        const pkt = parseRawPacket(Buffer.from(f.subarray(2)));
        if (!pkt) return this.err(ERR.ILLEGAL_ARG);
        if (!this.requireTransmit()) return;
        this.dispatchRaw(f.subarray(2), isFlood(pkt));
        return this.ok();
      }
      case CMD.RUN_CLI_COMMAND: {
        if (len < 3) break;
        const reply = this.runCli(cString(f.subarray(1)));
        if (reply === null) return;
        return this.writeFrame(RESP.CLI_REPLY, Buffer.from(reply).subarray(0, MAX_FRAME_SIZE - 1));
      }
      default: break;
    }
    return this.err(ERR.UNSUPPORTED_CMD);
  }

  handleRequestCommand(f) {
    const len = f.length, cmd = f[0];
    let keyOffset = 1, minLen = 33;
    if (cmd === CMD.SEND_TELEMETRY_REQ) {
      if (len === 4) return this.writeFrame(PUSH.TELEMETRY_RESPONSE, 0, this.identity.publicKey.subarray(0, 6), this.telemetryLpp(0xff));
      keyOffset = 4; minLen = 36;
    } else if (cmd === CMD.SEND_PATH_DISCOVERY_REQ) {
      if (f[1] !== 0) return this.err(ERR.UNSUPPORTED_CMD);
      keyOffset = 2; minLen = 34;
    } else if (cmd === CMD.SEND_BINARY_REQ) {
      minLen = 34;
    }
    if (len < minLen) return this.err(ERR.UNSUPPORTED_CMD);
    const contact = this.lookupContact(f.subarray(keyOffset, keyOffset + 32));
    if (!contact) return this.err(ERR.NOT_FOUND);
    if (!this.requireTransmit()) return;

    const tag = this.uniqueTime();
    let request;
    if (cmd === CMD.SEND_BINARY_REQ) request = Buffer.from(f.subarray(33));
    else if (cmd === CMD.SEND_PATH_DISCOVERY_REQ) request = Buffer.concat([Buffer.from([REQ_TYPE.GET_TELEMETRY_DATA, ~TELEM_PERM.BASE & 0xff, 0, 0, 0]), randomBytes(4)]);
    else request = Buffer.concat([Buffer.from([cmd === CMD.SEND_STATUS_REQ ? REQ_TYPE.GET_STATUS : REQ_TYPE.GET_TELEMETRY_DATA, 0, 0, 0, 0]), randomBytes(4)]);
    if (request.length > MAX_PACKET_PAYLOAD - 16) return this.err(ERR.TABLE_FULL);
    const payload = this.datagram(contact, Buffer.concat([u32(tag), request]));
    if (!payload) return this.err(ERR.TABLE_FULL);

    let result;
    if (cmd === CMD.SEND_PATH_DISCOVERY_REQ) {
      const bytes = this.sendFlood(PAYLOAD.REQ, payload);
      result = { flood: true, estTimeout: this.floodTimeout(this.airtime(bytes.length)) };
    } else {
      result = this.sendToContact(contact, PAYLOAD.REQ, payload);
    }
    this.clearPending();
    if (cmd === CMD.SEND_STATUS_REQ) this.pending.status = hex(contact.publicKey.subarray(0, 4));
    else if (cmd === CMD.SEND_TELEMETRY_REQ) this.pending.telemetry = tag;
    else if (cmd === CMD.SEND_PATH_DISCOVERY_REQ) this.pending.discovery = tag;
    else this.pending.req = tag;
    return this.sent(result.flood, u32(tag), result.estTimeout);
  }

  runCli(line) {
    return runNodeCli(this, line, { version: FIRMWARE_VERSION, buildDate: FIRMWARE_BUILD_DATE, manufacturer: MANUFACTURER,
      reboot: () => setImmediate(() => this.reboot()) });
  }
}
