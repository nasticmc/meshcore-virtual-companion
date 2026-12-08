import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMessageStore } from '../src/messages.js';

test('retains messages for seven days across restart and prunes older entries', t => {
 const dir=mkdtempSync(join(tmpdir(),'messages-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const now=2_000_000, file=join(dir,'messages.json');const store=openMessageStore({file,now:()=>now});
 store.add({timestamp:now-604800,text:'edge'});store.add({timestamp:now-604801,text:'expired'});store.add({timestamp:now,text:'fresh'});
 assert.deepEqual(store.list().map(x=>x.text),['edge','fresh']);
 const reopened=openMessageStore({file,now:()=>now});assert.deepEqual(reopened.list().map(x=>x.text),['edge','fresh']);assert.equal(statSync(file).mode&0o777,0o600);
 chmodSync(file,0o644);assert.throws(()=>openMessageStore({file,now:()=>now}),/unsafe/i);
});