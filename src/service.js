// Keeps the companion running for the command-line entrypoint and the settings
// page: starts it from the configuration, reports its state, applies saved
// settings by restarting it, and keeps recent log lines for the page.
//
// States: "setup" (no broker configured yet), "starting", "running", "error"
// (the last start failed; retried every RETRY_MS in case the cause was
// temporary, such as a network interface that was not up yet), "stopped".
import mqtt from 'mqtt';
import { loadConfig } from './config-file.js';
import { displayUrl, startCompanion, validateSettings } from './companion-main.js';
import { EDITABLE, mergeSettings, publicSettings, writeConfigFile } from './settings.js';

const RETRY_MS = 30_000;
const LOG_LINES = 300;

export class CompanionService {
  constructor({ configFile = null, baseEnv = process.env, log = console.log, version = 'dev', start = startCompanion, retryMs = RETRY_MS } = {}) {
    this.configFile = configFile;
    this.baseEnv = baseEnv;
    this.version = version;
    this.startImpl = start;
    this.retryMs = retryMs;
    this.lines = [];
    this.sink = log;
    this.log = message => {
      this.lines.push({ time: new Date().toISOString(), message: String(message) });
      if (this.lines.length > LOG_LINES) this.lines.splice(0, this.lines.length - LOG_LINES);
      this.sink(message);
    };
    this.state = 'stopped';
    this.error = '';
    this.running = null;
    this.retryTimer = null;
    this.queue = Promise.resolve();
    this.startedAt = null;
  }

  // The configuration file's settings, overridden by the process environment.
  env() { return this.configFile ? loadConfig(this.configFile, this.baseEnv) : { ...this.baseEnv }; }

  // Settings that the environment sets, which the file cannot change.
  overridden() { return Object.keys(EDITABLE).filter(key => this.configFile && this.baseEnv[key] !== undefined); }

  // Runs start/stop/restart one at a time.
  serial(task) {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  start() { return this.serial(() => this.startNow()); }
  stop() { return this.serial(() => this.stopNow()); }
  restart() { return this.serial(async () => { await this.stopNow(); await this.startNow(); }); }

  async startNow() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    let env;
    try {
      env = this.env();
    } catch (error) {
      return this.fail(error.message);
    }
    if (!env.MQTT_URL) {
      if (this.state !== 'setup') this.log('Waiting for setup: no MQTT broker is configured yet.');
      this.state = 'setup';
      this.error = '';
      return;
    }
    this.state = 'starting';
    try {
      this.running = await this.startImpl(env, this.log);
      this.state = 'running';
      this.error = '';
      this.startedAt = new Date().toISOString();
    } catch (error) {
      this.fail(error.message);
    }
  }

  fail(message) {
    if (this.state !== 'error' || this.error !== message) this.log(`Startup failed: ${message}`);
    this.state = 'error';
    this.error = message;
    if (this.retryMs > 0) {
      this.retryTimer = setTimeout(() => { if (this.state === 'error') this.start(); }, this.retryMs);
      this.retryTimer.unref?.();
    }
  }

  async stopNow() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const running = this.running;
    this.running = null;
    this.state = 'stopped';
    if (running) {
      try { await running.close(); } catch (error) { this.log(`Error while stopping: ${error.message}`); }
    }
  }

  status() {
    return {
      version: this.version,
      state: this.state,
      error: this.error,
      startedAt: this.state === 'running' ? this.startedAt : null,
      configFile: this.configFile,
      editable: !!this.configFile,
      ...(this.state === 'running' && this.running?.status ? this.running.status() : {}),
    };
  }

  settings() {
    let env = {};
    try { env = this.env(); } catch {}
    return { editable: !!this.configFile, configFile: this.configFile, overridden: this.overridden(), values: publicSettings(env) };
  }

  // Checks and saves settings from the page, then restarts the companion.
  async saveSettings(values, clear) {
    if (!this.configFile) throw new Error('Settings can only be saved when the companion was started with --config FILE');
    const fileEnv = loadConfig(this.configFile, {});
    const next = mergeSettings(fileEnv, values, clear);
    // The page cannot tell "no secret" from "empty secret": the bridge allows an empty one.
    if (next.MQTT_URL && next.BRIDGE_SECRET === undefined) next.BRIDGE_SECRET = '';
    validateSettings({ ...next, ...pick(this.baseEnv, this.overridden()) });
    const updates = {};
    for (const key of Object.keys(EDITABLE)) if (next[key] !== undefined && next[key] !== fileEnv[key]) updates[key] = next[key];
    if (Object.keys(updates).length) {
      writeConfigFile(this.configFile, updates);
      this.log(`Settings saved (${Object.keys(updates).join(', ')})`);
    }
    await this.restart();
    return this.status();
  }

  // Tries the broker settings from the page, using the saved password when the
  // page leaves it empty.
  async testBroker(values = {}) {
    let saved = {};
    try { saved = this.env(); } catch {}
    const merged = mergeSettings(saved, values);
    return testBroker({ url: merged.MQTT_URL, username: merged.MQTT_USERNAME, password: merged.MQTT_PASSWORD });
  }
}

function pick(object, keys) { return Object.fromEntries(keys.map(key => [key, object[key]])); }

// Connects to the broker and subscribes to the bridge topic, as the companion does.
export function testBroker({ url, username, password }, timeoutMs = 8000) {
  return new Promise(resolve => {
    if (!url) { resolve({ ok: false, message: 'Enter the broker URL first.' }); return; }
    try {
      validateSettings({ MQTT_URL: url, BRIDGE_SECRET: '' });
    } catch (error) { resolve({ ok: false, message: error.message }); return; }
    let client, settled = false;
    const done = (ok, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client?.end(true);
      resolve({ ok, message });
    };
    const timer = setTimeout(() => done(false, `No answer from ${displayUrl(url)} within ${timeoutMs / 1000} seconds.`), timeoutMs);
    try {
      client = mqtt.connect(url, { username: username || undefined, password: password || undefined, reconnectPeriod: 0, connectTimeout: timeoutMs });
    } catch (error) { done(false, error.message); return; }
    client.on('error', error => done(false, error.message));
    client.on('connect', () => client.subscribe('meshcore/bridge/packets', { qos: 0 }, (error, granted) => {
      if (error || !granted?.length || granted.some(item => item.qos === 128)) done(false, 'Connected, but the broker refused the subscription to the bridge topic. Check the account\'s permissions.');
      else done(true, `Connected to ${displayUrl(url)} and subscribed to the bridge topic.`);
    }));
  });
}
