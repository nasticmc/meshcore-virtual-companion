// Files of the settings page. Read from src/ui/assets when running from source;
// the release build embeds them (__UI_ASSETS__, see scripts/build.mjs) so the
// standalone binary needs no other files.
import { readFileSync } from 'node:fs';

/* global __UI_ASSETS__ */
const TYPES = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'logo.png': 'image/png',
};
export const ASSET_NAMES = Object.keys(TYPES);

const embedded = typeof __UI_ASSETS__ !== 'undefined' ? __UI_ASSETS__ : null;
const cache = new Map();

function load(name) {
  if (!cache.has(name)) {
    cache.set(name, embedded ? Buffer.from(embedded[name], 'base64') : readFileSync(new URL(`./assets/${name}`, import.meta.url)));
  }
  return cache.get(name);
}

// The asset served at a URL path, or null.
export function asset(path) {
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (!Object.hasOwn(TYPES, name)) return null;
  return { data: load(name), type: TYPES[name] };
}
