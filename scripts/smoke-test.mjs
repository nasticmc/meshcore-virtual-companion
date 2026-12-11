#!/usr/bin/env node
// Checks that a running companion answers an app: connects over TCP, sends the
// companion protocol's device query and expects the device info response.
//
//   node scripts/smoke-test.mjs [host] [port] [timeout seconds]
import net from 'node:net';

const [host = '127.0.0.1', port = '5000', seconds = '30'] = process.argv.slice(2);
const deadline = Date.now() + Number(seconds) * 1000;

function attempt() {
  return new Promise(resolve => {
    const socket = net.connect(Number(port), host, () => socket.write(Buffer.from([0x3c, 2, 0, 0x16, 3])));
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.destroy(); resolve('no answer'); }, 5000);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= 4) {
        clearTimeout(timer);
        socket.destroy();
        resolve(buffer[0] === 0x3e && buffer[3] === 0x0d ? 'ok' : `unexpected answer ${buffer.subarray(0, 8).toString('hex')}`);
      }
    });
    socket.on('error', error => { clearTimeout(timer); resolve(error.code || error.message); });
  });
}

for (;;) {
  const result = await attempt();
  if (result === 'ok') { console.log(`Companion at ${host}:${port} answered the device query`); process.exit(0); }
  if (Date.now() > deadline) { console.error(`No valid answer from ${host}:${port}: ${result}`); process.exit(1); }
  await new Promise(resolve => setTimeout(resolve, 1000));
}
