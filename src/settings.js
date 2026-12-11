// The settings the settings page can change, and writing them back to the
// configuration file. Secrets are never sent to the page: it only learns whether
// one is set, and an empty field keeps the saved value.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, ftruncateSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const EDITABLE = {
  MQTT_URL: { default: '' },
  MQTT_USERNAME: { default: '' },
  MQTT_PASSWORD: { default: '', secret: true },
  BRIDGE_SECRET: { default: '', secret: true },
  ENABLE_SEND: { default: '0', choices: ['0', '1'] },
  TCP_HOST: { default: '127.0.0.1' },
  TCP_PORT: { default: '5000' },
  TCP_ALLOW: { default: 'private' },
  TX_INTERVAL_MS: { default: '100' },
  ALLOW_KEY_EXPORT: { default: '0', choices: ['0', '1'] },
};

// What the page may see: values, except secrets, which are reported as set or not.
export function publicSettings(values) {
  const out = {};
  for (const [key, spec] of Object.entries(EDITABLE)) {
    if (spec.secret) out[key] = { set: values[key] !== undefined && values[key] !== '' };
    else out[key] = values[key] ?? spec.default;
  }
  return out;
}

// Applies a change from the page to the current settings. `values` holds the
// fields sent; an empty secret keeps the saved one unless its key is in `clear`.
export function mergeSettings(current, values = {}, clear = []) {
  const next = { ...current };
  for (const [key, value] of Object.entries(values ?? {})) {
    const spec = EDITABLE[key];
    if (!spec) throw new Error(`${key} cannot be changed here`);
    if (typeof value !== 'string') throw new Error(`${key} must be text`);
    if (/[\r\n\0]/.test(value)) throw new Error(`${key} cannot contain line breaks`);
    if (spec.choices && !spec.choices.includes(value)) throw new Error(`Invalid ${key}`);
    const trimmed = spec.secret ? value : value.trim();
    if (spec.secret && trimmed === '') continue;
    next[key] = trimmed;
  }
  for (const key of clear ?? []) {
    if (!EDITABLE[key]?.secret) throw new Error(`${key} cannot be cleared`);
    next[key] = '';
  }
  return next;
}

// Quotes a value when the configuration parser would otherwise change it.
export function quoteValue(value) {
  if (/^\s|\s$|^["']/.test(value)) return value.includes("'") ? `"${value}"` : `'${value}'`;
  return value;
}

// Rewrites the given keys in a configuration file, keeping its comments, order
// and other settings. Keys that are not in the file yet are appended.
export function updateConfigText(text, updates) {
  const lines = text.length ? text.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const newline = /\r\n/.test(text) ? '\r\n' : '\n';
  const done = new Set();
  const out = [];
  for (const line of lines) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const key = match?.[1];
    if (key && Object.hasOwn(updates, key)) {
      if (done.has(key)) continue; // drop duplicates: the last one used to win
      out.push(`${key}=${quoteValue(updates[key])}`);
      done.add(key);
    } else out.push(line);
  }
  const missing = Object.keys(updates).filter(key => !done.has(key));
  if (missing.length) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    for (const key of missing) out.push(`${key}=${quoteValue(updates[key])}`);
  }
  return out.join(newline) + newline;
}

// Writes the file atomically (temporary file and rename) where the directory
// allows it, otherwise in place. Keeps the file owner-only.
export function writeConfigFile(file, updates) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const next = updateConfigText(text.replace(/^﻿/, ''), updates);
  let mode = 0o600;
  try { mode = statSync(file).mode & 0o777; } catch {}
  const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temp, 'wx', mode);
  } catch (error) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    // The directory is not writable (e.g. the macOS install): rewrite in place.
    fd = openSync(file, 'r+');
    try { writeFileSync(fd, next); ftruncateSync(fd, Buffer.byteLength(next)); fsyncSync(fd); } finally { closeSync(fd); }
    return;
  }
  try {
    writeFileSync(fd, next); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
