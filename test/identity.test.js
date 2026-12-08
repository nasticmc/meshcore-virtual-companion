import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOrCreateIdentity, encodeAdvert, decodeAdvert } from '../src/identity.js';
import { createPublicKey, verify } from 'node:crypto';

test('identity persists with owner-only permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-identity-'));
  try {
    const file = join(dir, 'identity');
    const first = loadOrCreateIdentity(file);
    const second = loadOrCreateIdentity(file);
    assert.deepEqual(first.publicKey, second.publicKey);
    assert.equal(first.publicKey.length, 32);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('advert payload follows firmware layout and rejects tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-advert-'));
  try {
    const id = loadOrCreateIdentity(join(dir, 'identity'));
    const data = Buffer.from('81616c696365', 'hex');
    const payload = encodeAdvert(id, 0x12345678, data);
    assert.equal(payload.length, 100 + data.length);
    assert.deepEqual(payload.subarray(0, 32), id.publicKey);
    assert.equal(payload.subarray(32, 36).toString('hex'), '78563412');
    assert.deepEqual(payload.subarray(100), data);
    const publicKey = createPublicKey({key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), id.publicKey]), format: 'der', type: 'spki'});
    assert.equal(verify(null, Buffer.concat([payload.subarray(0, 36), data]), publicKey, payload.subarray(36, 100)), true);
    const decoded = decodeAdvert(payload);
    assert.equal(decoded.timestamp, 0x12345678);
    assert.deepEqual(decoded.appData, data);
    payload[100] ^= 1;
    assert.throws(() => decodeAdvert(payload), /signature/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Vector produced by the firmware lib/ed25519 implementation with a zero seed.
test('matches firmware Ed25519 advert signature vector', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-vector-'));
  try {
    const file = join(dir, 'identity');
    writeFileSync(file, Buffer.alloc(32), { mode: 0o600 });
    const id = loadOrCreateIdentity(file);
    const payload = encodeAdvert(id, 0x12345678, Buffer.from('81616c696365', 'hex'));
    assert.equal(id.publicKey.toString('hex'), '3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29');
    assert.equal(payload.subarray(36, 100).toString('hex'), '1879ca1ec3afd5b6511b8ff80eb9aceeba5abb5cdcdff2f4e7de5c6ef4e3d16c11bf50a5afa06204f799097a8c4f1a4d7070218bcd121ec67ff60598c9f76e04');
    assert.deepEqual(decodeAdvert(payload).publicKey, id.publicKey);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refuses insecure and invalid identity files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-bad-'));
  try {
    const file = join(dir, 'identity');
    writeFileSync(file, Buffer.alloc(32), { mode: 0o600 });
    chmodSync(file, 0o644);
    assert.throws(() => loadOrCreateIdentity(file), /permissions/i);
    chmodSync(file, 0o600);
    writeFileSync(file, Buffer.alloc(31));
    assert.throws(() => loadOrCreateIdentity(file), /seed/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
