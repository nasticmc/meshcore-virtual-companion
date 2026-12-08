import { randomUUID } from 'node:crypto';
import { openSync, closeSync, constants, fstatSync, readFileSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { decodeAdvert } from './identity.js';

function parseAppData(data) {
  if (data.length < 1) throw new Error('Missing advert data');
  const flags=data[0]; let offset=1;
  if (flags & 0x10) offset+=8;
  if (flags & 0x20) offset+=2;
  if (flags & 0x40) offset+=2;
  if (offset>data.length || !(flags & 0x80) || offset===data.length) throw new Error('Invalid advert data');
  const name=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(offset));
  if (!name.trim() || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Invalid advert name');
  return {name, type:flags & 15};
}
export function openContacts(file) {
  let entries=[]; let fd;
  try {
    fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
    const st=fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) || (process.getuid && st.uid!==process.getuid())) throw new Error('Unsafe contacts store');
    entries=JSON.parse(readFileSync(fd,'utf8'));
    if (!Array.isArray(entries) || entries.length>1000 || entries.some(x=>!x || !/^[a-f0-9]{64}$/.test(x.publicKey) || typeof x.name!=='string' || !Number.isInteger(x.type) || !Number.isInteger(x.timestamp))) throw new Error('Invalid contacts store');
  } catch(e) { if(e.code!=='ENOENT') throw e; }
  finally { if(fd!==undefined) closeSync(fd); }
  function save(next) {
    const tmp=join(dirname(file),`.${basename(file)}.${randomUUID()}.tmp`); let n;
    try { n=openSync(tmp,'wx',0o600); writeFileSync(n,JSON.stringify(next)); fsyncSync(n); closeSync(n); n=undefined; renameSync(tmp,file); }
    finally { if(n!==undefined) closeSync(n); try{unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;} }
  }
  return {
    list:()=>entries.map(x=>({...x})),
    ingest(payload) {
      const advert=decodeAdvert(payload); const {name,type}=parseAppData(advert.appData);
      const publicKey=advert.publicKey.toString('hex');
      const existing=entries.find(x=>x.publicKey===publicKey);
      if(existing && advert.timestamp<=existing.timestamp) return false;
      if(!existing && entries.length>=1000) throw new Error('Contact limit reached');
      const contact={publicKey,name,type,timestamp:advert.timestamp};
      const next=existing ? entries.map(x=>x.publicKey===publicKey ? contact : x) : [...entries,contact];
      save(next); entries=next; return true;
    }
  };
}
