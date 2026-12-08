// Persistent companion state (prefs, contacts, channels, queued messages).
// Saved as one owner-only JSON file with an atomic rename, like the other stores.
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function readJsonFile(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new Error(`Unsafe state file ${file}`);
    return JSON.parse(readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function writeJsonFile(file, value) {
  const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// Debounced writer: save() schedules a write, flush() forces it.
export function createStateFile(file, delayMs = 1000) {
  let timer = null, pending = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (pending) { const value = pending(); pending = null; writeJsonFile(file, value); }
  };
  return {
    load: () => readJsonFile(file),
    save(snapshot) {
      pending = snapshot;
      if (!timer) { timer = setTimeout(() => { timer = null; try { flush(); } catch (error) { console.error('Unable to save companion state:', error.message); } }, delayMs); timer.unref?.(); }
    },
    flush,
  };
}
