// Command-line entrypoint for the TCP companion, used by `npm run companion`, by
// `node src/companion-main.js` and by the standalone release binaries.
//
//   meshcore-companion [--config FILE]
//
// Settings come from the environment, plus those in the --config file (see
// config-file.js) that the environment does not set. With LOG_FILE set, log lines
// are written there with timestamps instead of to stdout, and the file is rotated
// at LOG_MAX_BYTES (default 5 MB), keeping one previous file.
//
// It also serves the settings page (src/ui) on http://localhost:5050 (UI_HOST,
// UI_PORT, UI_PASSWORD; UI_PORT=off disables it). With the page enabled, the
// program keeps running when the companion is not configured yet or fails to
// start, so it can be set up from the page.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig } from './config-file.js';
import { CompanionService } from './service.js';
import { startUi } from './ui/server.js';

/* global __APP_VERSION__ */
export const VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : packageVersion();

function packageVersion() {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return 'dev'; }
}

const USAGE = `MeshCore virtual companion ${VERSION}

Usage: meshcore-companion [--config FILE]

Options:
  -c, --config FILE   Read settings (KEY=value lines) from FILE. Variables set in
                      the environment take precedence.
  -v, --version       Print the version and exit.
  -h, --help          Show this help.

Settings: MQTT_URL, BRIDGE_SECRET, MQTT_USERNAME, MQTT_PASSWORD, TCP_HOST, TCP_PORT,
TCP_ALLOW, ENABLE_SEND, STATE_DIR, LOG_FILE, TX_INTERVAL_MS, ALLOW_KEY_EXPORT,
CHANNEL_KEY, CHANNEL_NAME, UI_HOST, UI_PORT, UI_PASSWORD. See the README.

The settings page is at http://localhost:5050 while it runs (UI_PORT=off to
disable it).`;

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '-v' || arg === '--version') options.version = true;
    else if (arg === '-c' || arg === '--config') {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a file name`);
      options.config = argv[++i];
    } else if (arg.startsWith('--config=')) options.config = arg.slice(9);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

export function createFileLogger(file, maxBytes = 5 * 1024 * 1024) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let size;
  try { size = statSync(file).size; } catch { size = 0; }
  return message => {
    const line = `${new Date().toISOString()} ${message}\n`;
    try {
      if (size > 0 && size + line.length > maxBytes) { renameSync(file, `${file}.1`); size = 0; }
      appendFileSync(file, line, { mode: 0o600 });
      size += Buffer.byteLength(line);
    } catch (error) {
      process.stderr.write(`Unable to write ${file}: ${error.message}\n${line}`);
    }
  };
}

export async function main(argv = process.argv.slice(2)) {
  let options, log = message => console.log(message);
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) { console.log(USAGE); return; }
  if (options.version) { console.log(VERSION); return; }

  const configFile = options.config ? resolve(options.config) : null;
  let env;
  try {
    env = configFile ? loadConfig(configFile) : process.env;
    if (env.LOG_FILE) {
      const max = Number(env.LOG_MAX_BYTES ?? 5 * 1024 * 1024);
      if (!Number.isFinite(max) || max < 1024) throw new Error('Invalid LOG_MAX_BYTES');
      log = createFileLogger(resolve(env.LOG_FILE), max);
    }
  } catch (error) {
    console.log(`Startup failed: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const service = new CompanionService({ configFile, log, version: VERSION });
  service.log(`MeshCore virtual companion ${VERSION}`);

  // The settings page, unless UI_PORT=off. Without it the program exits when
  // the companion cannot start, as before, so a service manager restarts it.
  let ui = null;
  const uiPort = String(env.UI_PORT ?? '5050').trim().toLowerCase();
  if (!['off', '0', 'no', 'false'].includes(uiPort)) {
    try {
      if (!/^\d+$/.test(uiPort) || Number(uiPort) > 65535) throw new Error('Invalid UI_PORT');
      ui = await startUi(service, { host: env.UI_HOST || '127.0.0.1', port: Number(uiPort), password: env.UI_PASSWORD || '', log: service.log });
    } catch (error) {
      service.log(`Settings page unavailable: ${error.message}`);
    }
  }

  await service.start();
  if (!ui && service.state !== 'running') {
    if (env.LOG_FILE) console.error(`Startup failed: ${service.error || 'no MQTT broker is configured'}`);
    if (service.state === 'setup') service.log('Startup failed: Set MQTT_URL and BRIDGE_SECRET before starting.');
    process.exitCode = 1;
    return;
  }

  let stopping = false;
  const stop = async signal => {
    if (stopping) return;
    stopping = true;
    service.log(`Stopping (${signal})`);
    await service.stop();
    await ui?.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) process.on(signal, () => stop(signal));
}
