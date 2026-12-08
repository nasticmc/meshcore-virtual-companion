import { randomUUID } from 'node:crypto';
import { openSync, closeSync, constants, fstatSync, readFileSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const RETENTION_SECONDS = 7 * 24 * 60 * 60;
function validate(message) {
  if (!message || !Number.isInteger(message.timestamp) || message.timestamp < 0 || typeof message.text !== 'string' || Buffer.byteLength(message.text) > 160) throw new Error('Invalid message');
  return {...message};
}
export function openMessageStore({file, now=()=>Math.floor(Date.now()/1000)}) {
  let messages=[]; let fd;
  try {
    fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);const st=fstatSync(fd);
    if (!st.isFile() || (st.mode&0o077) || (process.getuid && st.uid!==process.getuid())) throw new Error('Unsafe message store');
    const parsed=JSON.parse(readFileSync(fd,'utf8'));if(!Array.isArray(parsed)||parsed.length>10_000) throw new Error('Invalid message store');messages=parsed.map(validate);
  } catch (error) { if(error.code!=='ENOENT') throw error; }
  finally { if(fd!==undefined) closeSync(fd); }
  function save(next) { const temp=join(dirname(file),`.${basename(file)}.${randomUUID()}.tmp`);let n;try{n=openSync(temp,'wx',0o600);writeFileSync(n,JSON.stringify(next));fsyncSync(n);closeSync(n);n=undefined;renameSync(temp,file);}finally{if(n!==undefined)closeSync(n);try{unlinkSync(temp)}catch(error){if(error.code!=='ENOENT')throw error;}} }
  function prune() { const cutoff=now()-RETENTION_SECONDS;const next=messages.filter(message=>message.timestamp>=cutoff);if(next.length!==messages.length){save(next);messages=next;} }
  prune();
  return { list(){prune();return messages.map(message=>({...message}));}, add(message){prune();const next=[...messages,validate(message)].slice(-10_000);save(next);messages=next;return {...next.at(-1)};}, replace(next){if(!Array.isArray(next)||next.length>10_000)throw new Error('Invalid messages');messages=next.map(validate).filter(message=>message.timestamp>=now()-RETENTION_SECONDS);save(messages);return messages;} };
}
