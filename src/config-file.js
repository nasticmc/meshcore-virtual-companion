// Reads the companion's configuration file: one KEY=value setting per line, the
// same names as the environment variables. Lines starting with '#' are comments
// and an optional leading "export " is ignored. A value may be wrapped in single
// or double quotes, which are removed; there are no escape sequences, so Windows
// paths can be written as they are. Unquoted values are taken literally after
// trimming, '#' included.
import { readFileSync } from 'node:fs';

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseConfig(text) {
  const values = {};
  text.replace(/^﻿/, '').split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const key = (eq < 0 ? '' : line.slice(0, eq).trim()).replace(/^export\s+/, '');
    if (!KEY.test(key)) throw new Error(`Configuration line ${index + 1}: expected KEY=value`);
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1);
    values[key] = value;
  });
  return values;
}

// Settings from the file, overridden by any that are set in the environment.
export function loadConfig(file, env = process.env) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    throw new Error(error.code === 'ENOENT' ? `Configuration file not found: ${file}` : `Unable to read ${file}: ${error.message}`);
  }
  return { ...parseConfig(text), ...env };
}
