import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loadOrCreateIdentity,encodeAdvert } from '../src/identity.js';
import { openContacts } from '../src/contacts.js';

test('verified adverts discover named chat and room contacts, persist, and reject tampering and replays',async()=>{
 const dir=await mkdtemp(join(os.tmpdir(),'mesh-contact-'));
 try {
  const id=loadOrCreateIdentity(join(dir,'alice.key'));
  const room=loadOrCreateIdentity(join(dir,'room.key'));
  const path=join(dir,'contacts.json'); let store=openContacts(path);
  const alice=encodeAdvert(id,123,Buffer.concat([Buffer.from([0x81]),Buffer.from('Alice')]));
  const roomAdvert=encodeAdvert(room,124,Buffer.concat([Buffer.from([0x83]),Buffer.from('Room')]));
  assert.equal(store.ingest(alice),true); assert.equal(store.ingest(roomAdvert),true);
  assert.equal(store.ingest(alice),false);
  const altered=Buffer.from(alice); altered[105]^=1;
  assert.throws(()=>store.ingest(altered));
  store=openContacts(path); const list=store.list();
  assert.deepEqual(list.map(c=>[c.name,c.type]).sort(),[['Alice',1],['Room',3]]);
  assert.equal(list.find(c=>c.name==='Alice').publicKey,id.publicKey.toString('hex'));
 } finally { await rm(dir,{recursive:true,force:true}); }
});
