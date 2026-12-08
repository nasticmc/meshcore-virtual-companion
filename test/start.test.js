import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('server refuses to start without explicit broker and bridge configuration', () => {
  const env = {...process.env};
  for (const key of ['MQTT_URL','BRIDGE_SECRET']) delete env[key];
  const result = spawnSync(process.execPath,['src/main.js'],{env,encoding:'utf8',timeout:3000});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/MQTT_URL.*BRIDGE_SECRET/);
});
