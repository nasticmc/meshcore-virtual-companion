import { createApp } from './app.js';

const { MQTT_URL, BRIDGE_SECRET, MQTT_USERNAME, MQTT_PASSWORD, CHANNEL_KEY, CHANNEL_NAME, PORT = '8080', HOST = '127.0.0.1', ENABLE_SEND = '0', STATE_DIR = './state' } = process.env;
if (!MQTT_URL || BRIDGE_SECRET === undefined) {
  console.error('Set MQTT_URL and BRIDGE_SECRET before starting.');
  process.exit(1);
}
const port = Number(PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Invalid PORT'); process.exit(1);
}
let app;
try {
  app = createApp({brokerUrl: MQTT_URL, bridgeSecret: BRIDGE_SECRET, username: MQTT_USERNAME,
    password: MQTT_PASSWORD, channelKey: CHANNEL_KEY, channelName: CHANNEL_NAME, host: HOST, sendEnabled: ENABLE_SEND === '1', stateDir: STATE_DIR});
  await app.start(port);
  console.log(`Companion listening on ${HOST}:${port} (sending ${ENABLE_SEND === '1' && CHANNEL_KEY ? 'enabled' : 'disabled'})`);
} catch {
  console.error('Startup failed: check broker connection and configuration.');
  process.exit(1);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  await app.close(); process.exit(0);
});
