import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { openChannelStore } from './channels.js';
import { decodeAdvert, loadOrCreateIdentity, encodeAdvert } from './identity.js';
import { openContacts } from './contacts.js';
import { openMessageStore } from './messages.js';
import { openBrokerConfig } from './broker-config.js';
import { createHash, randomBytes } from 'node:crypto';
import { BridgeReceiver } from './receiver.js';
import { parsePacket } from './packet.js';
import { decodeChannelText, encodeChannelText } from './channel.js';
import { encodeDirectText, decodeDirectText, encodeAck, decodeAck, sharedSecret } from './direct.js';
import { decryptPeerPayload, decodePathReturn, encodeEncryptedPathReturn, encodeAnonymousRequest } from './peer.js';
import { RoomSession } from './room-session.js';

const assets = new Map([
  ['/', ['../public/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['../public/app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['../public/style.css', 'text/css; charset=utf-8']],
  ['/brand.css', ['../public/brand.css', 'text/css; charset=utf-8']],
  ['/assets/logo.png', ['../public/assets/logo.png', 'image/png']],
]);

export function createApp({ brokerUrl, bridgeSecret, channelKey, channelName = 'Channel', username, password, host = '127.0.0.1', sendEnabled = false, stateDir }) {
  if (!brokerUrl || typeof bridgeSecret !== 'string') throw new Error('Broker URL and bridge secret required');
  if (channelKey && !/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/i.test(channelKey)) throw new Error('Channel key must be 16 or 32 bytes in hex');
  const key = channelKey ? Buffer.from(channelKey, 'hex') : null;
  let channels, identity, contacts, messageStore, brokerConfigStore;
  let brokerConfig={url:brokerUrl,username,password};
  if (stateDir) {
    mkdirSync(stateDir, {recursive:true, mode:0o700});
    const st = lstatSync(stateDir);
    if (!st.isDirectory() || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new Error('Unsafe state directory');
    channels = openChannelStore({file:join(stateDir, 'channels.json'), env:{CHANNEL_KEY:channelKey, CHANNEL_NAME:channelName}});
    identity = loadOrCreateIdentity(join(stateDir, 'identity.key'));
    contacts = openContacts(join(stateDir, 'contacts.json'));
    messageStore = openMessageStore({file:join(stateDir, 'messages.json')});
    brokerConfigStore = openBrokerConfig({file:join(stateDir,'broker.json'),initial:brokerConfig}); brokerConfig=brokerConfigStore.get();
  } else {
    channels = { list: () => key ? [{id:'default', name:channelName}] : [], listPrivate: () => key ? [{id:'default',name:channelName,key:key.toString('hex')}] : [], getSecret: id => id === 'default' ? key : undefined };
  }
  const csrfToken = randomBytes(32).toString('hex');
  const state = { status: 'disconnected', packets: 0, invalid: 0, messages: messageStore?.list() ?? [], sendEnabled: !!sendEnabled, csrfToken };
  function recordMessage(message) {
    state.messages.push(message);
    if (messageStore) state.messages = messageStore.replace(state.messages);
    else if (state.messages.length > 200) state.messages.shift();
    return state.messages.at(-1);
  }
  function persistMessages() { if (messageStore) state.messages = messageStore.replace(state.messages); }
  const seen = new Set();
  const pendingAcks = new Map();
  const roomSessions = new Map();
  const identitySeed = identity?.privateKey.export({format:'der',type:'pkcs8'}).subarray(-32);
  const receiver = new BridgeReceiver(brokerConfig.url, bridgeSecret, { username:brokerConfig.username, password:brokerConfig.password });
  receiver.on('status', status => { state.status = status; });
  receiver.on('invalid', () => { state.invalid++; });
  receiver.on('packet', bytes => {
    let packet;
    try { packet = parsePacket(bytes); } catch { state.invalid++; return; }
    state.packets++;
    if (packet.payloadType === 4 && contacts) {
      try {
        const advert=decodeAdvert(packet.payload);
        if (!advert.publicKey.equals(identity.publicKey)) contacts.ingest(packet.payload);
      } catch { /* ignore invalid or malformed advertisements */ }
      return;
    }
    if ((packet.payloadType === 1 || packet.payloadType === 8) && identitySeed && identity) {
      for (const [publicKey, room] of roomSessions) {
        const peer=Buffer.from(publicKey,'hex'); if (packet.payload.length < 2 || packet.payload[1] !== peer[0]) continue;
        try {
          const plain=decryptPeerPayload(room.secret,identity.publicKey[0],peer[0],packet.payload);
          const response=packet.payloadType===8 ? (()=>{const returned=decodePathReturn(plain);return returned.extraType===1?returned.extra:null})() : plain;
          if (response) room.session.acceptLoginResponse(response,true);
        } catch { /* not this room response */ }
      }
      if (packet.payloadType === 1) return;
    }
    if (packet.payloadType === 8 && identitySeed && contacts && packet.payloadVersion === 0) {
      try {
        const candidates=contacts.list().filter(c=>c.type===1&&packet.payload.length>=2&&Buffer.from(c.publicKey,'hex')[0]===packet.payload[1]);
        const matches=[];
        for (const contact of candidates) {
          const peer=Buffer.from(contact.publicKey,'hex'); const secret=sharedSecret(identitySeed,peer);
          try { matches.push({returned:decodePathReturn(decryptPeerPayload(secret,identity.publicKey[0],peer[0],packet.payload)), contact}); } catch { /* not this peer */ }
        }
        if (matches.length !== 1) throw new Error('No unambiguous authenticated path return');
        if (matches[0].returned.extraType === 3 && matches[0].returned.ack) {
          const msg=pendingAcks.get(matches[0].returned.ack.toString('hex'));
          if (msg) { msg.delivery='acknowledged'; pendingAcks.delete(matches[0].returned.ack.toString('hex')); persistMessages(); }
        }
      } catch { /* malformed or unrelated encrypted path return */ }
      return;
    }
    if (packet.payloadType === 3) {
      try { const hash=decodeAck(packet).toString('hex'); const msg=pendingAcks.get(hash); if (msg) { msg.delivery='acknowledged'; pendingAcks.delete(hash); persistMessages(); } } catch { /* not a usable ACK */ }
      return;
    }
    if (packet.payloadType === 2 && identitySeed && contacts) {
      const hash = createHash('sha256').update(Buffer.from([packet.payloadType])).update(packet.payload).digest('hex');
      if (seen.has(hash)) return;
      try {
        const peers = contacts.list().filter(c=>c.type===1).map(c=>Buffer.from(c.publicKey,'hex'));
        const dm = decodeDirectText(packet, identitySeed, peers);
        seen.add(hash); if (seen.size > 1000) seen.delete(seen.values().next().value);
        recordMessage({kind:'dm',peer:dm.publicKey.toString('hex'),direction:'incoming',timestamp:dm.timestamp,text:dm.text});
        if (state.sendEnabled && state.status === 'connected') {
          const secret=sharedSecret(identitySeed,dm.publicKey);
          const response=packet.routeType===1
            ? encodeEncryptedPathReturn(secret,dm.publicKey[0],identity.publicKey[0],packet.pathLength,packet.path,3,Buffer.concat([dm.ack,randomBytes(2)]))
            : encodeAck(dm.ack);
          receiver.publish(response).catch(()=>{});
        }
      } catch { /* packet not addressed to a known contact */ }
      return;
    }
    if (packet.payloadType !== 5) return;
    const hash = createHash('sha256').update(Buffer.from([packet.payloadType])).update(packet.payload).digest('hex');
    if (seen.has(hash)) return;
    let message, channel;
    for (const candidate of channels.list()) {
      try { message = decodeChannelText(packet, channels.getSecret(candidate.id)); channel = candidate; break; } catch { /* not this channel */ }
    }
    if (!channel) return;
    seen.add(hash);
    if (seen.size > 1000) seen.delete(seen.values().next().value);
    recordMessage({ channel: channel.name, channelId:channel.id, ...message });
  });
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (req.method === 'DELETE' && req.url.startsWith('/api/channels/')) {
      const reply = (status, body) => { res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(body)); };
      const boundHost = host.includes(':') ? `[${host}]` : host;
      const authority = `${boundHost}:${server.address().port}`;
      if (req.headers.host !== authority || req.headers.origin !== `http://${authority}` || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') || req.headers['x-csrf-token'] !== csrfToken) { reply(403, {error:'Same-origin request required'}); return; }
      let id = ''; try { id = decodeURIComponent(req.url.slice('/api/channels/'.length)); } catch { reply(404, {error:'Channel not found'}); return; }
      if (!/^[0-9a-f-]{36}$/i.test(id) || !channels.remove) { reply(404, {error:'Channel not found'}); return; }
      try { channels.remove(id); reply(200, {status:'deleted'}); } catch { reply(404, {error:'Channel not found'}); }
      return;
    }
    if (req.method === 'POST' && (req.url === '/api/send' || req.url === '/api/channels' || req.url === '/api/advert' || req.url === '/api/dm' || req.url === '/api/rooms/login' || req.url === '/api/broker')) {
      const reply = (status, body) => { res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(body)); };
      const boundHost = host.includes(':') ? `[${host}]` : host;
      const authority = `${boundHost}:${server.address().port}`;
      if (req.headers.host !== authority || req.headers.origin !== `http://${authority}` ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        reply(403, {error:'Same-origin request required'}); return;
      }
      if (req.url !== '/api/channels' && req.url !== '/api/broker' && !state.sendEnabled) { reply(403, {error:'Sending is disabled'}); return; }
      if (req.url !== '/api/channels' && req.url !== '/api/broker' && state.status !== 'connected') { reply(503, {error:'Broker is disconnected'}); return; }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) { reply(415, {error:'JSON required'}); return; }
      if (req.headers['x-csrf-token'] !== csrfToken) { reply(403, {error:'Invalid request token'}); return; }
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2048) { reply(413, {error:'Request too large'}); return; }
        chunks.push(chunk);
      }
      let body, packet, outgoingDm;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { reply(400, {error:'Invalid JSON'}); return; }
      if (req.url === '/api/broker') {
        if (!brokerConfigStore) { reply(503,{error:'Persistent broker configuration not configured'});return; }
        try { const next=brokerConfigStore.update(body);brokerConfig=brokerConfigStore.get();await receiver.reconfigure(brokerConfig.url,{username:brokerConfig.username,password:brokerConfig.password});reply(200,{broker:next}); } catch { reply(400,{error:'Invalid broker configuration'}); }
        return;
      }
      if (req.url === '/api/channels') {
        if (!channels.add) { reply(503, {error:'Persistent channel store not configured'}); return; }
        try { const channel = channels.add({name:body.name, key:body.secret}); reply(201, {channel}); }
        catch { reply(400, {error:'Invalid channel or duplicate key'}); }
        return;
      }
      try {
        if (req.url === '/api/rooms/login') {
          const contact=contacts?.list().find(c=>c.publicKey===body.publicKey&&c.type===3);
          if (!contact || !identity || !identitySeed || typeof body.password!=='string') throw new Error('Invalid room login');
          const peer=Buffer.from(contact.publicKey,'hex'), session=new RoomSession({publicKey:identity.publicKey});
          const secret=sharedSecret(identitySeed,peer), login=session.login(Math.floor(Date.now()/1000),body.password);
          roomSessions.set(contact.publicKey,{session,secret}); packet=encodeAnonymousRequest(secret,peer[0],identity.publicKey,login);
        } else if (req.url === '/api/advert') {
          if (!identity || typeof body.name !== 'string' || !body.name.trim() || /[\u0000-\u001f\u007f]/.test(body.name) || Buffer.byteLength(body.name) > 31) throw new Error('Invalid identity name');
          const appData = Buffer.concat([Buffer.from([0x81]), Buffer.from(body.name)]);
          packet = Buffer.concat([Buffer.from([0x11, 0]), encodeAdvert(identity, Math.floor(Date.now() / 1000), appData)]);
        } else if (req.url === '/api/dm') {
          const contact = contacts?.list().find(c=>c.publicKey===body.publicKey && c.type===1);
          if (!contact || !identitySeed || typeof body.text !== 'string' || !body.text.trim()) throw new Error('Invalid direct message');
          const timestamp=Math.floor(Date.now()/1000);
          const direct=encodeDirectText(identitySeed,Buffer.from(contact.publicKey,'hex'),body.text,timestamp);
          packet=direct.packet;
          outgoingDm={kind:'dm',peer:contact.publicKey,direction:'outgoing',timestamp,text:body.text,delivery:'submitted',ack:direct.ack.toString('hex')};
        } else {
          const channelId = body.channelId ?? channels.list()[0]?.id;
          const channelKey = channels.getSecret(channelId);
          if (!channelKey) throw new Error('Unknown channel');
          packet = encodeChannelText(channelKey, body.name, body.text, Math.floor(Date.now() / 1000));
        }
      } catch { reply(400, {error:'Invalid identity, channel, name or message'}); return; }
      if (outgoingDm) {
        const {ack,...message}=outgoingDm;
        const stored=recordMessage(message);
        pendingAcks.set(ack,stored); if (pendingAcks.size>200) pendingAcks.delete(pendingAcks.keys().next().value);
      }
      try { await receiver.publish(packet); reply(200, {status:'published'}); }
      catch { if (outgoingDm) { const msg=pendingAcks.get(outgoingDm.ack); if(msg) { msg.delivery='unknown'; persistMessages(); } } reply(503, {error:'Unable to submit to MQTT; delivery is unknown'}); }
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    const boundHost = host.includes(':') ? `[${host}]` : host;
    const sameOrigin = req.headers.host === `${boundHost}:${server.address().port}`;
    if (req.url === '/api/broker') {
      if (!sameOrigin || !brokerConfigStore) { res.writeHead(403);res.end();return; }
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify({broker:brokerConfigStore.public()}));return;
    }
    if (req.url.startsWith('/api/channels/derive?')) {
      if (!sameOrigin) { res.writeHead(403); res.end(); return; }
      const name = new URL(req.url, `http://${req.headers.host}`).searchParams.get('name')?.trim() || '';
      if (!name.startsWith('#') || Buffer.byteLength(name) > 100) { res.writeHead(400, {'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify({error:'Invalid hashtag channel name'})); return; }
      res.writeHead(200, {'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify({key:createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 32)})); return;
    }
    if (req.url === '/api/channels/keys') {
      if (!sameOrigin) { res.writeHead(403); res.end(); return; }
      res.writeHead(200, {'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify({channels:channels.listPrivate()})); return;
    }
    if (req.url === '/api/status') {
      res.writeHead(200, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify({...state, publicKey:identity?.publicKey.toString('hex') ?? null, contacts:contacts?.list() ?? [], channels:channels.list(), rooms:[...roomSessions].map(([publicKey,room])=>({publicKey,status:room.session.state})), sendEnabled:state.sendEnabled})); return;
    }
    const asset = assets.get(req.url);
    if (!asset) { res.writeHead(404); res.end(); return; }
    try { const data = await readFile(new URL(asset[0], import.meta.url)); res.writeHead(200, {'Content-Type':asset[1]}); res.end(data); }
    catch { res.writeHead(404); res.end(); }
  });
  return {
    server,
    async start(port = 8080) {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
      try { await receiver.connect(); } catch (error) { await receiver.close(); await new Promise(resolve => server.close(resolve)); throw error; }
    },
    async close() { await receiver.close(); if (server.listening) await new Promise(resolve => server.close(resolve)); },
  };
}
