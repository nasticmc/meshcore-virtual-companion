import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseConfig } from '../src/config-file.js';
import { parseAllowList, reachableAddresses } from '../src/lan.js';
import { createFileLogger, parseArgs } from '../src/cli.js';
import { CompanionTcpServer } from '../src/companion/tcp.js';

test('configuration file: comments, export, quotes and literal values', () => {
  const values = parseConfig([
    '\uFEFF# comment', '', 'MQTT_URL=mqtt://broker.lan:1883', 'export TCP_PORT = 5001',
    "BRIDGE_SECRET='  a#b '", 'MQTT_PASSWORD="it\'s"', 'STATE_DIR=C:\\ProgramData\\MeshCoreCompanion\\state',
    'EMPTY=', 'HASH=abc # not a comment', 'ODD="unbalanced',
  ].join('\r\n'));
  assert.deepEqual(values, {
    MQTT_URL: 'mqtt://broker.lan:1883', TCP_PORT: '5001', BRIDGE_SECRET: '  a#b ', MQTT_PASSWORD: "it's",
    STATE_DIR: 'C:\\ProgramData\\MeshCoreCompanion\\state', EMPTY: '', HASH: 'abc # not a comment', ODD: '"unbalanced',
  });
  assert.throws(() => parseConfig('just text'), /line 1/);
  assert.throws(() => parseConfig('OK=1\n1BAD=2'), /line 2/);
});

test('configuration file values are overridden by the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mvc-conf-'));
  try {
    const file = join(dir, 'companion.env');
    writeFileSync(file, 'MQTT_URL=mqtt://file\nTCP_PORT=5000\n');
    assert.deepEqual(loadConfig(file, { TCP_PORT: '6000' }), { MQTT_URL: 'mqtt://file', TCP_PORT: '6000' });
    assert.throws(() => loadConfig(join(dir, 'missing.env'), {}), /not found/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('TCP_ALLOW: private ranges, subnets, mapped addresses and any', () => {
  const allow = parseAllowList('private');
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.20', '169.254.3.3', '::1', 'fd00::1', 'fe80::1%eth0', '::ffff:192.168.1.5'])
    assert.equal(allow(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '100.64.0.1', '2001:db8::1', '::ffff:8.8.8.8', undefined, 'nonsense'])
    assert.equal(allow(ip), false, String(ip));
  const custom = parseAllowList('loopback, 100.64.0.0/10,203.0.113.7');
  assert.equal(custom('100.100.1.1'), true);
  assert.equal(custom('203.0.113.7'), true);
  assert.equal(custom('203.0.113.8'), false);
  assert.equal(custom('192.168.1.1'), false);
  assert.equal(parseAllowList('any'), null);
  for (const bad of ['', 'any,private', '10.0.0.0/33', 'example.com', '10.0.0.0/8/1', '10.0.0.0/x'])
    assert.throws(() => parseAllowList(bad), /TCP_ALLOW/, bad);
});

test('reachable addresses for a wildcard bind', () => {
  const interfaces = {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    eth0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }, { address: 'fd00::5', family: 'IPv6', internal: false }],
  };
  assert.deepEqual(reachableAddresses('0.0.0.0', interfaces), ['192.168.1.20']);
  assert.deepEqual(reachableAddresses('::', interfaces), ['192.168.1.20', 'fd00::5']);
  assert.deepEqual(reachableAddresses('192.168.1.20', interfaces), ['192.168.1.20']);
});

test('TCP server refuses addresses outside the allow list without replacing the app', async () => {
  const attached = [];
  const companion = { attachClient: c => attached.push(c), detachClient() {}, handleFrame() {} };
  const logs = [];
  const server = new CompanionTcpServer(companion, { host: '127.0.0.1', port: 0, allow: parseAllowList('10.0.0.0/8'), log: m => logs.push(m) });
  const { port } = await server.listen();
  try {
    const closed = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.on('close', () => resolve(true));
    });
    assert.equal(closed, true);
    assert.equal(attached.length, 0);
    assert.match(logs.join('\n'), /Refused connection from 127\.0\.0\.1/);
  } finally { await server.close(); }
});

test('command-line arguments', () => {
  assert.deepEqual(parseArgs([]), {});
  assert.deepEqual(parseArgs(['--config', 'a.env']), { config: 'a.env' });
  assert.deepEqual(parseArgs(['-c', 'a.env', '-v']), { config: 'a.env', version: true });
  assert.deepEqual(parseArgs(['--config=b.env', '--help']), { config: 'b.env', help: true });
  assert.throws(() => parseArgs(['--config']), /needs a file/);
  assert.throws(() => parseArgs(['--port', '1']), /Unknown argument/);
});

test('file logger adds timestamps and rotates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mvc-log-'));
  try {
    const file = join(dir, 'logs', 'companion.log');
    const log = createFileLogger(file, 200);
    for (let i = 0; i < 10; i++) log(`line ${i}`);
    assert.match(readFileSync(file, 'utf8'), /^\d{4}-\d\d-\d\dT[\d:.]+Z line \d+\n/);
    assert.ok(existsSync(`${file}.1`));
    assert.ok(readFileSync(file).length <= 200);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('companion entrypoint reports a missing configuration file and usage errors', () => {
  const missing = spawnSync(process.execPath, ['src/bin.js', '--config', 'does-not-exist.env'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /Configuration file not found/);
  const usage = spawnSync(process.execPath, ['src/bin.js', '--nope'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Usage: meshcore-companion/);
  const version = spawnSync(process.execPath, ['src/bin.js', '--version'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync('package.json', 'utf8')).version);
});
