import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config-file.js';
import { mergeSettings, publicSettings, quoteValue, updateConfigText, writeConfigFile } from '../src/settings.js';
import { CompanionService } from '../src/service.js';
import { startUi } from '../src/ui/server.js';

// fetch() cannot set Host, so the DNS-rebinding checks use http.get.
const statusWithHost = (port, host) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: '/api/status', headers: { Host: host } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});

const withDir = async fn => {
  const dir = mkdtempSync(join(tmpdir(), 'mvc-ui-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('config updates keep comments, order and other settings', () => {
  const text = '# header\r\nMQTT_URL=mqtt://old\r\n\r\n# port\r\nTCP_PORT=5000\r\nOTHER=x\r\nTCP_PORT=5001\r\n';
  const next = updateConfigText(text, { TCP_PORT: '6000', MQTT_PASSWORD: ' p#w', BRIDGE_SECRET: '' });
  assert.equal(next, '# header\r\nMQTT_URL=mqtt://old\r\n\r\n# port\r\nTCP_PORT=6000\r\nOTHER=x\r\n\r\nMQTT_PASSWORD=\' p#w\'\r\nBRIDGE_SECRET=\r\n');
  assert.deepEqual(parseConfig(next), { MQTT_URL: 'mqtt://old', TCP_PORT: '6000', OTHER: 'x', MQTT_PASSWORD: ' p#w', BRIDGE_SECRET: '' });
  for (const value of ['plain', ' lead', "it's ", '"q', "'q", 'a#b\\c', '']) assert.equal(parseConfig(`K=${quoteValue(value)}`).K, value);
});

test('config file writes keep the file owner-only', () => withDir(dir => {
  const file = join(dir, 'companion.env');
  writeFileSync(file, '# mine\nMQTT_URL=mqtt://a\n', { mode: 0o600 });
  writeConfigFile(file, { MQTT_URL: 'mqtt://b', ENABLE_SEND: '1' });
  assert.equal(readFileSync(file, 'utf8'), '# mine\nMQTT_URL=mqtt://b\n\nENABLE_SEND=1\n');
}));

test('settings from the page: secrets are hidden, kept when empty, and can be cleared', () => {
  const current = { MQTT_URL: 'mqtt://a', MQTT_PASSWORD: 'pw', BRIDGE_SECRET: '' };
  const shown = publicSettings(current);
  assert.deepEqual(shown.MQTT_PASSWORD, { set: true });
  assert.deepEqual(shown.BRIDGE_SECRET, { set: false });
  assert.equal(JSON.stringify(shown).includes('pw'), false);
  assert.equal(shown.TCP_ALLOW, 'private');
  assert.equal(mergeSettings(current, { MQTT_PASSWORD: '', MQTT_URL: ' mqtt://b ' }).MQTT_PASSWORD, 'pw');
  assert.equal(mergeSettings(current, { MQTT_URL: ' mqtt://b ' }).MQTT_URL, 'mqtt://b');
  assert.equal(mergeSettings(current, {}, ['MQTT_PASSWORD']).MQTT_PASSWORD, '');
  assert.throws(() => mergeSettings(current, { STATE_DIR: '/tmp' }), /cannot be changed/);
  assert.throws(() => mergeSettings(current, { MQTT_URL: 'a\nB=1' }), /line breaks/);
  assert.throws(() => mergeSettings(current, { ENABLE_SEND: 'yes' }), /Invalid ENABLE_SEND/);
  assert.throws(() => mergeSettings(current, {}, ['MQTT_URL']), /cannot be cleared/);
});

function fakeStart(calls) {
  return async env => {
    calls.push(env);
    if (env.TCP_PORT === '1') throw new Error('Port 1 is busy');
    return { status: () => ({ bridge: { state: 'connected' } }), close: async () => { calls.push('closed'); } };
  };
}

test('service waits for setup, then saves settings and restarts', () => withDir(async dir => {
  const file = join(dir, 'companion.env');
  writeFileSync(file, 'TCP_PORT=5000\n', { mode: 0o600 });
  const calls = [];
  const service = new CompanionService({ configFile: file, baseEnv: {}, log: () => {}, start: fakeStart(calls), retryMs: 0 });
  await service.start();
  assert.equal(service.status().state, 'setup');
  assert.equal(calls.length, 0);

  await assert.rejects(service.saveSettings({ MQTT_URL: 'http://wrong' }), /MQTT_URL must start/);
  assert.equal(readFileSync(file, 'utf8'), 'TCP_PORT=5000\n');

  const status = await service.saveSettings({ MQTT_URL: 'mqtt://broker.lan', MQTT_PASSWORD: 'pw' });
  assert.equal(status.state, 'running');
  assert.equal(status.bridge.state, 'connected');
  assert.deepEqual(parseConfig(readFileSync(file, 'utf8')), { TCP_PORT: '5000', MQTT_URL: 'mqtt://broker.lan', MQTT_PASSWORD: 'pw', BRIDGE_SECRET: '' });

  await service.saveSettings({ TCP_PORT: '1' });
  assert.equal(service.state, 'error');
  assert.match(service.error, /busy/);
  assert.ok(calls.includes('closed'));
  assert.match(service.lines.map(line => line.message).join('\n'), /Startup failed: Port 1 is busy/);
}));

test('environment variables override the file and are reported', () => withDir(async dir => {
  const file = join(dir, 'companion.env');
  writeFileSync(file, 'MQTT_URL=mqtt://file\nBRIDGE_SECRET=\n', { mode: 0o600 });
  const calls = [];
  const service = new CompanionService({ configFile: file, baseEnv: { TCP_PORT: '7000' }, log: () => {}, start: fakeStart(calls), retryMs: 0 });
  await service.start();
  assert.equal(calls[0].TCP_PORT, '7000');
  assert.deepEqual(service.settings().overridden, ['TCP_PORT']);
  await service.stop();
}));

test('settings page: host, origin, content type and password checks', () => withDir(async dir => {
  const file = join(dir, 'companion.env');
  writeFileSync(file, 'MQTT_URL=mqtt://x\nMQTT_PASSWORD=hunter2\nBRIDGE_SECRET=\n', { mode: 0o600 });
  const service = new CompanionService({ configFile: file, baseEnv: {}, log: () => {}, start: fakeStart([]), retryMs: 0 });
  await service.start();
  const ui = await startUi(service, { host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${ui.port}`;
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(await page.text(), /MeshCore Companion/);
    for (const asset of ['/app.js', '/style.css', '/logo.png']) assert.equal((await fetch(base + asset)).status, 200, asset);
    assert.equal((await fetch(`${base}/../package.json`)).status, 404);

    const settings = await (await fetch(`${base}/api/settings`)).text();
    assert.equal(settings.includes('hunter2'), false);

    assert.equal(await statusWithHost(ui.port, 'attacker.example'), 421);
    assert.equal(await statusWithHost(ui.port, '127.0.0.1.attacker.example:80'), 421);
    assert.equal(await statusWithHost(ui.port, '127.evil.example'), 421);
    assert.equal(await statusWithHost(ui.port, `localhost:${ui.port}`), 200);
    assert.equal(await statusWithHost(ui.port, `[::1]:${ui.port}`), 200);

    const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) });
    assert.equal((await post('/api/restart', {}, { Origin: 'http://attacker.example' })).status, 403);
    assert.equal((await fetch(`${base}/api/restart`, { method: 'POST' })).status, 403);
    assert.equal((await post('/api/restart', {}, { 'Content-Type': 'text/plain' })).status, 415);
    const bad = await post('/api/settings', { values: { TCP_PORT: 'abc' } });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /TCP_PORT/);
    const good = await post('/api/settings', { values: { TCP_PORT: '5001' } });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).state, 'running');
    assert.equal(parseConfig(readFileSync(file, 'utf8')).MQTT_PASSWORD, 'hunter2');
  } finally { await ui.close(); await service.stop(); }

  await assert.rejects(startUi(service, { host: '0.0.0.0', port: 0 }), /UI_PASSWORD/);
  const locked = await startUi(service, { host: '127.0.0.1', port: 0, password: 's3cret' });
  try {
    const url = `http://127.0.0.1:${locked.port}/api/status`;
    assert.equal((await fetch(url)).status, 401);
    const auth = pass => ({ headers: { Authorization: `Basic ${Buffer.from(`any:${pass}`).toString('base64')}` } });
    assert.equal((await fetch(url, auth('wrong'))).status, 401);
    assert.equal((await fetch(url, auth('s3cret'))).status, 200);
  } finally { await locked.close(); }
}));
