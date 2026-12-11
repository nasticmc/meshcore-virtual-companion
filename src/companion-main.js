// Runs the virtual companion: a MeshCore companion-protocol TCP server (what the
// MeshCore apps call a "WiFi"/TCP companion) whose mesh traffic goes through the
// MQTT bridge instead of a LoRa radio.
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadOrCreateIdentity } from './identity.js';
import { BridgeReceiver } from './receiver.js';
import { VirtualCompanion } from './companion/companion.js';
import { createStateFile, readJsonFile } from './companion/store.js';
import { CompanionTcpServer } from './companion/tcp.js';
import { isOwnerOnly } from './fs-safety.js';
import { isWildcardHost, parseAllowList, reachableAddresses } from './lan.js';

export async function startCompanion(env = process.env, log = console.log) {
  const {
    MQTT_URL, BRIDGE_SECRET, MQTT_USERNAME, MQTT_PASSWORD, STATE_DIR = './state', TCP_HOST = '127.0.0.1', TCP_PORT = '5000',
    ENABLE_SEND = '0', CHANNEL_KEY, CHANNEL_NAME, ALLOW_KEY_EXPORT = '0', TX_INTERVAL_MS = '100', TCP_ALLOW = 'private',
  } = env;
  if (!MQTT_URL || BRIDGE_SECRET === undefined) throw new Error('Set MQTT_URL and BRIDGE_SECRET before starting.');
  const port = Number(TCP_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid TCP_PORT');
  const txInterval = Number(TX_INTERVAL_MS);
  if (!Number.isFinite(txInterval) || txInterval < 0) throw new Error('Invalid TX_INTERVAL_MS');
  const allow = parseAllowList(TCP_ALLOW);
  if (CHANNEL_KEY && !/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/i.test(CHANNEL_KEY)) throw new Error('CHANNEL_KEY must be 16 or 32 bytes in hex');

  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const st = lstatSync(STATE_DIR);
  if (!st.isDirectory() || !isOwnerOnly(st)) throw new Error('Unsafe state directory: it must be owned by this user with mode 0700');

  const identity = loadOrCreateIdentity(join(STATE_DIR, 'identity.key'));
  // Channels for a first run: those saved by the web preview, else CHANNEL_KEY.
  let initialChannels = (readJsonFile(join(STATE_DIR, 'channels.json')) ?? []).filter(ch => ch?.name && ch?.key);
  if (!initialChannels.length && CHANNEL_KEY) initialChannels = [{ name: CHANNEL_NAME || 'Channel', key: CHANNEL_KEY.toLowerCase() }];

  const receiver = new BridgeReceiver(MQTT_URL, BRIDGE_SECRET, { username: MQTT_USERNAME, password: MQTT_PASSWORD });
  let status = 'disconnected';
  const companion = new VirtualCompanion({
    identity,
    stateFile: createStateFile(join(STATE_DIR, 'companion.json')),
    transmit: bytes => receiver.publish(bytes),
    canTransmit: () => status === 'connected',
    sendEnabled: ENABLE_SEND === '1',
    allowKeyExport: ALLOW_KEY_EXPORT === '1',
    initialChannels,
    txIntervalMs: txInterval,
  });
  companion.on('log', message => log(message));
  // While the broker is unreachable the client cycles through these states every
  // second: log the change away from "connected" and repeated errors only once.
  let reported = null, lastFailure = '', lastFailureAt = 0;
  receiver.on('status', next => {
    if (next === 'connected' ? reported !== 'connected' : (reported === 'connected' || reported === null)) { log(`Bridge ${next}`); reported = next; }
    if (next === 'connected') lastFailure = '';
    status = next;
  });
  receiver.on('failure', error => {
    const message = error?.message || String(error);
    if (message !== lastFailure || Date.now() - lastFailureAt > 10 * 60_000) { log(`Bridge error: ${message}`); lastFailure = message; lastFailureAt = Date.now(); }
  });
  receiver.on('packet', bytes => companion.receive(bytes));

  const tcp = new CompanionTcpServer(companion, { host: TCP_HOST, port, allow, log });
  await tcp.listen();
  await receiver.connect();
  const address = tcp.server.address();
  log(`Companion ${identity.publicKey.toString('hex').slice(0, 8)} "${companion.prefs.name}" listening on ${address.address}:${address.port}`);
  if (isWildcardHost(TCP_HOST)) {
    const lan = reachableAddresses(TCP_HOST);
    log(lan.length ? `Connect apps to ${lan.map(ip => `${ip.includes(':') ? `[${ip}]` : ip}:${address.port}`).join(', ')}` : 'No LAN address found yet: apps can connect once the network is up.');
  }
  log(allow ? `Accepting app connections from: ${TCP_ALLOW}` : 'Accepting app connections from any address (TCP_ALLOW=any).');
  log(ENABLE_SEND === '1' ? 'Transmitting through the bridge is enabled.' : 'Read-only: set ENABLE_SEND=1 to allow transmitting through the bridge.');
  return {
    companion, tcp, receiver,
    async close() { await tcp.close(); await receiver.close(); companion.close(); },
  };
}

// Run directly (`node src/companion-main.js`): same as the command-line entrypoint.
if (import.meta.url === `file://${process.argv[1]}`) {
  import('./cli.js').then(({ main }) => main(process.argv.slice(2)));
}
