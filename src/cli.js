// Command-line entrypoint for the TCP companion, used by `npm run companion`, by
// `node src/companion-main.js` and by the standalone release binaries.
//
//   meshcore-companion [--config FILE]
//
// Settings come from the environment, plus those in the --config file (see
// config-file.js) that the environment does not set. With LOG_FILE set, log lines
// are written there with timestamps instead of to stdout, and the file is rotated
// at LOG_MAX_BYTES (default 5 MB), keeping one previous file.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig } from './config-file.js';
import { startCompanion } from './companion-main.js';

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
CHANNEL_KEY, CHANNEL_NAME. See the README for their meaning.`;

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
  let options, env, log = message => console.log(message);
  const fail = message => { log(`Startup failed: ${message}`); if (env?.LOG_FILE) console.error(`Startup failed: ${message}`); process.exitCode = 1; };
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) { console.log(USAGE); return; }
  if (options.version) { console.log(VERSION); return; }

  let running;
  try {
    env = options.config ? loadConfig(resolve(options.config)) : process.env;
    if (env.LOG_FILE) {
      const max = Number(env.LOG_MAX_BYTES ?? 5 * 1024 * 1024);
      if (!Number.isFinite(max) || max < 1024) throw new Error('Invalid LOG_MAX_BYTES');
      log = createFileLogger(resolve(env.LOG_FILE), max);
    }
    log(`MeshCore virtual companion ${VERSION}`);
    running = await startCompanion(env, log);
  } catch (error) {
    fail(error.message);
    return;
  }

  let stopping = false;
  const stop = async signal => {
    if (stopping) return;
    stopping = true;
    log(`Stopping (${signal})`);
    try { await running.close(); } catch (error) { log(`Error while stopping: ${error.message}`); }
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) process.on(signal, () => stop(signal));
}
