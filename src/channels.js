import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Keys are stored unencrypted; protect the containing directory as well as this file.
export function openChannelStore({ file, env = {} }) {
  let channels;
  let exists = true;
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe channel store');
    const contents = readFileSync(fd, 'utf8');
    try { channels = JSON.parse(contents); } catch { throw new Error('Invalid channel store'); }
    if (!Array.isArray(channels)) throw new Error('Invalid channel store');
  } catch (error) {
    if (error.code === 'ENOENT') { exists = false; channels = []; }
    else if (error.code === 'ELOOP') throw new Error('Unsafe channel store');
    else throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
  const save = next => {
    const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
    let tempFd;
    try {
      tempFd = openSync(temp, 'wx', 0o600);
      writeFileSync(tempFd, JSON.stringify(next));
      fsyncSync(tempFd);
      closeSync(tempFd); tempFd = undefined;
      renameSync(temp, file);
    } finally {
      if (tempFd !== undefined) closeSync(tempFd);
      try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
  const publicChannel = ({ id, name }) => ({ id, name });
  const validate = ({ name, key }, id) => {
    if (typeof name !== 'string' || !name.trim() || /[\u0000-\u001f\u007f]/.test(name) || Buffer.byteLength(name) > 128) throw new Error('Invalid name');
    if (typeof key !== 'string' || !/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/i.test(key)) throw new Error('Invalid key');
    key = key.toLowerCase();
    if (channels.some(channel => channel.id !== id && channel.key === key)) throw new Error('Duplicate key');
    return { name: name.trim(), key };
  };
  if (!exists) {
    if (env.CHANNEL_KEY) channels.push({ id: randomUUID(), ...validate({ name: env.CHANNEL_NAME || 'Default', key: env.CHANNEL_KEY }) });
    save(channels);
  }
  return {
    add(input) {
      const channel = { id: randomUUID(), ...validate(input) };
      const next = [...channels, channel];
      save(next); channels = next;
      return publicChannel(channel);
    },
    update(id, changes) {
      const channel = channels.find(item => item.id === id);
      if (!channel) throw new Error('Channel not found');
      const updated = { id, ...validate({ name: changes.name ?? channel.name, key: changes.key ?? channel.key }, id) };
      const next = channels.map(item => item.id === id ? updated : item);
      save(next); channels = next;
      return publicChannel(updated);
    },
    remove(id) {
      if (typeof id !== 'string' || !channels.some(channel => channel.id === id)) throw new Error('Channel not found');
      const next = channels.filter(channel => channel.id !== id);
      save(next); channels = next;
    },
    list() { return channels.map(publicChannel); },
    listPrivate() { return channels.map(channel => ({id:channel.id, name:channel.name, key:channel.key})); },
    getSecret(id) { const channel = channels.find(item => item.id === id); return channel ? Buffer.from(channel.key, 'hex') : undefined; }
  };
}
