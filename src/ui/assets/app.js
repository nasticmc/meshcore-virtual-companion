// MeshCore Companion settings page.
'use strict';

const $ = selector => document.querySelector(selector);
const form = $('#settings');
const field = name => form.elements.namedItem(name);
const SECRETS = ['MQTT_PASSWORD', 'BRIDGE_SECRET'];
const TEXT = ['MQTT_URL', 'MQTT_USERNAME', 'TCP_PORT', 'TCP_HOST', 'TX_INTERVAL_MS'];
const SWITCHES = ['ENABLE_SEND', 'ALLOW_KEY_EXPORT'];
const PRESETS = ['private', 'loopback', 'any'];

let settings = null;
let edited = false; // the form has changes the user has not saved
const clear = new Set();

async function api(path, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function setResult(element, message, tone = '') {
  element.textContent = message;
  element.dataset.tone = tone;
}

// ---------- settings form ----------

function fillForm(data) {
  settings = data;
  const values = data.values;
  for (const name of TEXT) field(name).value = values[name] ?? '';
  for (const name of SWITCHES) field(name).checked = values[name] === '1';
  for (const name of SECRETS) {
    const input = field(name);
    input.value = '';
    const set = values[name].set && !clear.has(name);
    input.placeholder = clear.has(name) ? 'Will be removed when you save' : set ? '•••••••• saved' : '';
    form.querySelector(`.clear-secret[data-key="${name}"]`).hidden = !values[name].set || clear.has(name);
    form.querySelector(`.secret-hint[data-key="${name}"]`).textContent = set ? 'Saved. Leave empty to keep it, or type a new one.' : '';
  }
  const allow = (values.TCP_ALLOW || 'private').trim();
  const preset = PRESETS.includes(allow) ? allow : 'custom';
  form.querySelector(`input[name="allow"][value="${preset}"]`).checked = true;
  field('TCP_ALLOW_CUSTOM').value = preset === 'custom' ? allow : '';
  $('#custom-allow').hidden = preset !== 'custom';

  const readonly = !data.editable;
  for (const element of form.elements) element.disabled = readonly;
  $('#readonly-note').hidden = !readonly;
  $('#readonly-note').textContent = 'These settings are read-only because the companion was started without a configuration file (--config FILE).';
  const overridden = data.overridden || [];
  for (const name of overridden) { const input = field(name); if (input) input.disabled = true; }
  if (overridden.includes('TCP_ALLOW')) form.querySelectorAll('input[name="allow"], input[name="TCP_ALLOW_CUSTOM"]').forEach(input => { input.disabled = true; });
  $('#override-note').hidden = !overridden.length;
  $('#override-note').textContent = `Set by environment variables, which take precedence over this page: ${overridden.join(', ')}.`;
  $('#config-path').textContent = data.configFile ? `Settings file: ${data.configFile}` : '';
  edited = false;
}

function collect() {
  const values = {};
  const overridden = new Set(settings?.overridden || []);
  for (const name of TEXT) if (!overridden.has(name)) values[name] = field(name).value.trim();
  for (const name of SWITCHES) if (!overridden.has(name)) values[name] = field(name).checked ? '1' : '0';
  for (const name of SECRETS) if (field(name).value !== '' && !overridden.has(name)) values[name] = field(name).value;
  if (!overridden.has('TCP_ALLOW')) {
    const preset = form.querySelector('input[name="allow"]:checked')?.value || 'private';
    values.TCP_ALLOW = preset === 'custom' ? field('TCP_ALLOW_CUSTOM').value.trim() : preset;
  }
  return values;
}

function check(values) {
  for (const element of form.querySelectorAll('[aria-invalid]')) element.removeAttribute('aria-invalid');
  const problems = [];
  const flag = (name, message) => { const input = field(name); if (input) input.setAttribute('aria-invalid', 'true'); problems.push(message); };
  if ('MQTT_URL' in values && !/^(mqtts?|wss?):\/\/[^\s/]+/i.test(values.MQTT_URL)) flag('MQTT_URL', 'Enter the broker address, e.g. mqtt://broker.lan:1883.');
  if ('TCP_PORT' in values && values.TCP_PORT !== '' && !(/^\d+$/.test(values.TCP_PORT) && +values.TCP_PORT >= 1 && +values.TCP_PORT <= 65535)) flag('TCP_PORT', 'The port must be a number from 1 to 65535.');
  if ('BRIDGE_SECRET' in values && new TextEncoder().encode(values.BRIDGE_SECRET).length > 15) flag('BRIDGE_SECRET', 'The bridge secret can be at most 15 bytes.');
  if (values.TCP_ALLOW === '') flag('TCP_ALLOW_CUSTOM', 'List the addresses allowed to connect.');
  return problems;
}

form.addEventListener('input', () => { edited = true; });
form.addEventListener('change', event => {
  edited = true;
  if (event.target.name === 'allow') {
    $('#custom-allow').hidden = event.target.value !== 'custom';
    if (event.target.value === 'custom' && !field('TCP_ALLOW_CUSTOM').value) field('TCP_ALLOW_CUSTOM').value = 'private';
  }
  if (event.target.name === 'ENABLE_SEND' && event.target.checked &&
      !confirm('Only allow transmitting with the bridge operator\'s permission. Anything you send may be transmitted over LoRa. Turn it on?')) {
    event.target.checked = false;
  }
});

form.querySelectorAll('.clear-secret').forEach(button => button.addEventListener('click', () => {
  clear.add(button.dataset.key);
  edited = true;
  fillForm(settings);
  edited = true;
}));

$('#test-broker').addEventListener('click', async () => {
  const result = $('#test-result');
  const values = { MQTT_URL: field('MQTT_URL').value.trim(), MQTT_USERNAME: field('MQTT_USERNAME').value.trim() };
  if (field('MQTT_PASSWORD').value) values.MQTT_PASSWORD = field('MQTT_PASSWORD').value;
  const button = $('#test-broker');
  button.disabled = true;
  setResult(result, 'Connecting…');
  try {
    const answer = await api('/api/test-broker', { values });
    setResult(result, answer.message, answer.ok ? 'good' : 'bad');
  } catch (error) {
    setResult(result, error.message, 'bad');
  } finally { button.disabled = false; }
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  const result = $('#save-result');
  const values = collect();
  const problems = check(values);
  if (problems.length) { setResult(result, problems.join(' '), 'bad'); return; }
  const button = $('#save');
  button.disabled = true;
  setResult(result, 'Saving and restarting…');
  try {
    const status = await api('/api/settings', { values, clear: [...clear] });
    clear.clear();
    fillForm(await api('/api/settings'));
    renderStatus(status);
    setResult(result, status.state === 'running' ? 'Saved. The companion restarted with the new settings.' : status.state === 'error' ? 'Saved, but the companion could not start: see above.' : 'Saved.', status.state === 'error' ? 'bad' : 'good');
    if (status.state === 'running') window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (error) {
    setResult(result, error.message, 'bad');
  } finally { button.disabled = false; }
});

// ---------- status ----------

const STATES = {
  running: 'Running', setup: 'Needs setup', starting: 'Starting…', error: 'Not running', stopped: 'Stopped', offline: 'Not reachable',
};

function tile(id, tone, value, detail) {
  $(`#tile-${id}`).dataset.tone = tone;
  return [value, detail];
}

function copyButton(text, label = 'Copy') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy';
  button.textContent = label;
  button.addEventListener('click', () => copy(text, button, label));
  return button;
}

async function copy(text, button, label) {
  try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; } catch { button.textContent = 'Copy failed'; }
  setTimeout(() => { button.textContent = label; }, 1500);
}

function renderStatus(status) {
  const state = status.state || 'offline';
  $('#state-pill').dataset.state = state;
  $('#state-text').textContent = STATES[state] || state;
  $('#welcome').hidden = state !== 'setup';
  $('#error-card').hidden = state !== 'error';
  $('#error-text').textContent = status.error || '';
  $('#overview').hidden = state !== 'running';
  if (status.version) $('#version').textContent = `MeshCore virtual companion ${status.version}`;
  if (state !== 'running') return;

  const list = $('#addresses');
  list.replaceChildren();
  const loopbackOnly = /^127\.|^::1$|^localhost$/.test(status.listen.host);
  const addresses = loopbackOnly ? [`127.0.0.1:${status.listen.port}`] : status.connect;
  for (const address of addresses) {
    const item = document.createElement('li');
    const code = document.createElement('code');
    code.textContent = address;
    item.append(code, copyButton(address));
    list.append(item);
  }
  if (!addresses.length) {
    const item = document.createElement('li');
    item.className = 'none';
    item.textContent = `No network address yet. Connect this computer to your network; the companion listens on port ${status.listen.port}.`;
    list.append(item);
  }
  const allowText = { private: 'devices on your local network', loopback: 'this computer only', any: 'any address' }[status.allow] || status.allow;
  $('#allow-note').textContent = loopbackOnly
    ? 'It listens on this computer only. To connect from your phone, set the listen address to 0.0.0.0 under Advanced.'
    : `Accepting connections from ${allowText}. Your phone must be on the same network.`;
  $('#allow-note').textContent += status.sendEnabled ? ' Sending through the bridge is on.' : ' Sending through the bridge is off: the app can read but not send.';

  const bridge = status.bridge;
  let tone = 'good', value = 'Connected', detail = `${bridge.url} · ${bridge.packets} packets received`;
  if (bridge.state !== 'connected') { tone = 'warn'; value = 'Reconnecting…'; detail = bridge.error ? `${bridge.url}: ${bridge.error}` : bridge.url; }
  else if (bridge.invalid > 0 && bridge.packets === 0) { tone = 'bad'; detail = `${bridge.invalid} packets rejected: check the bridge secret.`; }
  [$('#bridge-state').textContent, $('#bridge-detail').textContent] = tile('bridge', tone, value, detail);

  [$('#app-state').textContent, $('#app-detail').textContent] = status.app.connected
    ? tile('app', 'good', 'Connected', `from ${status.app.address}`)
    : tile('app', '', 'Not connected', 'Waiting for the MeshCore app');
  $('#tile-node').dataset.tone = 'good';
  $('#node-name').textContent = status.node.name;
  $('#node-key').textContent = `${status.node.publicKey.slice(0, 8)}…`;
  $('#node-key').title = status.node.publicKey;
}

$('#copy-key').addEventListener('click', event => {
  const key = $('#node-key').title;
  if (key) copy(key, event.target, 'Copy key');
});

async function refreshStatus() {
  try {
    const status = await api('/api/status');
    renderStatus(status);
  } catch {
    renderStatus({ state: 'offline' });
  }
}

// ---------- log ----------

async function refreshLog() {
  if (!$('#log-card').open) return;
  try {
    const { lines } = await api('/api/log');
    const pre = $('#log');
    const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
    pre.textContent = lines.map(line => `${new Date(line.time).toLocaleTimeString()}  ${line.message}`).join('\n') || 'Nothing logged yet.';
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  } catch {}
}
$('#log-card').addEventListener('toggle', refreshLog);

// ---------- start ----------

(async () => {
  try { fillForm(await api('/api/settings')); } catch (error) { setResult($('#save-result'), error.message, 'bad'); }
  await refreshStatus();
  if ($('#state-pill').dataset.state === 'setup') field('MQTT_URL').focus();
  setInterval(refreshStatus, 3000);
  setInterval(refreshLog, 3000);
})();
