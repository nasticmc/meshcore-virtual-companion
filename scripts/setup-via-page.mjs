#!/usr/bin/env node
// Finishes a fresh install's setup through the settings page's API, the way the
// browser does, and waits until the companion runs. Used by the CI install tests.
//
//   node scripts/setup-via-page.mjs [ui port] KEY=value...
const [portArg = '5050', ...pairs] = process.argv.slice(2);
const base = `http://localhost:${portArg}`;
const values = Object.fromEntries(pairs.map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

async function status() {
  const response = await fetch(`${base}/api/status`);
  if (!response.ok) throw new Error(`status ${response.status}`);
  return response.json();
}

async function waitFor(predicate, what, seconds = 30) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  for (;;) {
    try { last = await status(); if (predicate(last)) return last; } catch (error) { last = error.message; }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(last)}`);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

const before = await waitFor(s => s.state === 'setup', 'the setup state');
console.log(`Settings page answered: state ${before.state}, version ${before.version}`);
const response = await fetch(`${base}/api/settings`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: base },
  body: JSON.stringify({ values }),
});
const saved = await response.json();
if (!response.ok) throw new Error(`Saving failed: ${saved.error}`);
const after = await waitFor(s => s.state === 'running', 'the companion to run');
console.log(`Saved; companion running, listening on ${after.listen.host}:${after.listen.port}, apps: ${after.connect.join(', ')}`);
