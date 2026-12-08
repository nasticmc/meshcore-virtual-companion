import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChannelStore } from '../src/channels.js';

test('adds a channel, returns public metadata, and reopens it by stable id', t => {
  const dir = mkdtempSync(join(tmpdir(), 'channels-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'channels.json');
  const store = openChannelStore({ file });
  const channel = store.add({ name: 'Local', key: 'ab'.repeat(16) });
  assert.deepEqual(store.list(), [channel]);
  assert.deepEqual(Object.keys(channel).sort(), ['id', 'name']);
  const reopened = openChannelStore({ file });
  assert.deepEqual(reopened.list(), [channel]);
  assert.equal(reopened.getSecret(channel.id).toString('hex'), 'ab'.repeat(16));
});

test('validates inputs and rejects duplicate keys without leaking values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'channels-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openChannelStore({ file: join(dir, 'channels.json') });
  for (const input of [{ name: 'x', key: 'secret-invalid' }, { name: '\nsecret-name', key: 'aa'.repeat(16) }, { name: '', key: 'aa'.repeat(16) }]) {
    assert.throws(() => store.add(input), error => !error.message.includes('secret') && /invalid/i.test(error.message));
  }
  store.add({ name: 'First', key: 'aa'.repeat(16) });
  assert.throws(() => store.add({ name: 'Second', key: 'AA'.repeat(16) }), /duplicate/i);
  assert.equal(store.list().length, 1);
});

test('updates metadata or key without changing the id and rejects collisions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'channels-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'channels.json');
  const store = openChannelStore({ file });
  const one = store.add({ name: 'One', key: '11'.repeat(16) });
  store.add({ name: 'Two', key: '22'.repeat(16) });
  assert.deepEqual(store.update(one.id, { name: 'Renamed', key: '33'.repeat(32) }), { id: one.id, name: 'Renamed' });
  assert.throws(() => store.update(one.id, { key: '22'.repeat(16) }), /duplicate/i);
  assert.throws(() => store.update('missing', { name: 'X' }), /not found/i);
  const reopened = openChannelStore({ file });
  assert.equal(reopened.getSecret(one.id).toString('hex'), '33'.repeat(32));
  assert.equal(reopened.list()[0].name, 'Renamed');
});

test('imports legacy environment only on initial creation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'channels-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'channels.json');
  const store = openChannelStore({ file, env: { CHANNEL_KEY: '44'.repeat(16), CHANNEL_NAME: 'Legacy' } });
  const [legacy] = store.list();
  assert.equal(legacy.name, 'Legacy');
  assert.equal(store.getSecret(legacy.id).toString('hex'), '44'.repeat(16));
  const reopened = openChannelStore({ file, env: { CHANNEL_KEY: '55'.repeat(16) } });
  assert.deepEqual(reopened.list(), [legacy]);
});

test('uses private atomic files and refuses unsafe existing stores', async t => {
  const { chmodSync, statSync, symlinkSync, writeFileSync, readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'channels-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'channels.json');
  const store = openChannelStore({ file });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  store.add({ name: 'Test', key: '77'.repeat(16) });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  assert.throws(() => openChannelStore({ file }), /unsafe/i);
  const target = join(dir, 'target');
  writeFileSync(target, 'untouched');
  const link = join(dir, 'link');
  symlinkSync(target, link);
  assert.throws(() => openChannelStore({ file: link }), /unsafe/i);
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('malformed persisted data is rejected without disclosing its contents', async t => {
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'channels-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'channels.json');
  writeFileSync(file, 'sensitive-bad-content', { mode: 0o600 });
  assert.throws(() => openChannelStore({ file }), error => /invalid/i.test(error.message) && !error.message.includes('sensitive'));
});
