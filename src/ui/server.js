// The settings page: a small web server for setting the companion up and seeing
// its state. It listens on 127.0.0.1 by default (UI_HOST, UI_PORT).
//
// Protections:
// - Bound to loopback, it only answers requests whose Host is localhost,
//   127.0.0.1 or [::1], so a web page cannot reach it through DNS rebinding.
// - Changes need a JSON request whose Origin is the page itself (no CSRF from
//   other sites open in the browser).
// - With UI_PASSWORD set, every request needs it (HTTP basic authentication, any
//   user name). Listening on any address other than loopback requires it.
// - Secrets are never sent to the browser.
import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { asset } from './assets.js';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const MAX_BODY = 16 * 1024;

export function isLoopbackHost(host) { return LOOPBACK.has(host) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host); }

function hostname(hostHeader = '') {
  const match = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(hostHeader);
  return match ? match[1].toLowerCase() : '';
}

const digest = value => createHash('sha256').update(value).digest();

export function createUiServer(service, { host = '127.0.0.1', password = '', log = () => {} } = {}) {
  const loopback = isLoopbackHost(host);
  if (!loopback && !password) throw new Error('Set UI_PASSWORD to open the settings page on an address other than 127.0.0.1');
  const expected = password ? digest(password) : null;

  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    res.end(data);
  };

  const authorized = req => {
    if (!expected) return true;
    const match = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (!match) return false;
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const given = decoded.slice(decoded.indexOf(':') + 1);
    return timingSafeEqual(digest(given), expected);
  };

  const readJson = req => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });

  const handle = async (req, res) => {
    const requestHost = hostname(req.headers.host);
    if (loopback && !isLoopbackHost(requestHost)) return send(res, 421, { error: 'Open the settings page at http://localhost' });
    if (!authorized(req)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="MeshCore companion settings", charset="UTF-8"');
      return send(res, 401, { error: 'Password required' });
    }
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const file = asset(url.pathname);
      if (file) return send(res, 200, file.data, file.type);
      if (route === 'GET /api/status') return send(res, 200, service.status());
      if (route === 'GET /api/settings') return send(res, 200, service.settings());
      if (route === 'GET /api/log') return send(res, 200, { lines: service.lines });
      return send(res, 404, { error: 'Not found' });
    }

    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    // Same-origin JSON requests only.
    const origin = req.headers.origin;
    let originHost = '';
    try { originHost = new URL(origin).host.toLowerCase(); } catch {}
    if (!origin || originHost !== String(req.headers.host).toLowerCase()) return send(res, 403, { error: 'Cross-origin request refused' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'Send JSON' });
    const body = await readJson(req);

    if (route === 'POST /api/settings') {
      try {
        return send(res, 200, await service.saveSettings(body.values, body.clear));
      } catch (error) {
        return send(res, 400, { error: error.message });
      }
    }
    if (route === 'POST /api/test-broker') return send(res, 200, await service.testBroker(body.values));
    if (route === 'POST /api/restart') { await service.restart(); return send(res, 200, service.status()); }
    return send(res, 404, { error: 'Not found' });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      log(`Settings page error: ${error.message}`);
      if (!res.headersSent) send(res, error.status ?? 500, { error: error.status ? error.message : 'Internal error' });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  return server;
}

export async function startUi(service, { host = '127.0.0.1', port = 5050, password = '', log = () => {} } = {}) {
  const server = createUiServer(service, { host, password, log });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  const shown = isLoopbackHost(host) ? 'localhost' : (address.address.includes(':') ? `[${address.address}]` : address.address);
  log(`Settings page: http://${shown}:${address.port}`);
  return { server, port: address.port, close: () => new Promise(resolve => server.close(() => resolve())) };
}
