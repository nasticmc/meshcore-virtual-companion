// Which addresses may connect to the TCP companion port. The default, "private",
// admits loopback and the private and link-local LAN ranges, so the port can be
// bound to every interface (0.0.0.0) without being reachable from the internet
// when the host also has a public address. TCP_ALLOW accepts a comma-separated
// list of "private", "loopback", single addresses and CIDR subnets, or "any".
import net from 'node:net';
import os from 'node:os';

const RANGES = {
  loopback: [['127.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6']],
  private: [
    ['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['169.254.0.0', 16, 'ipv4'],
    ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'],
  ],
};

// Returns a function address -> boolean, or null when every address is allowed.
export function parseAllowList(spec = 'private') {
  const items = String(spec).split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
  if (!items.length) throw new Error('TCP_ALLOW is empty: use "private", "any" or a list of subnets');
  if (items.includes('any')) {
    if (items.length > 1) throw new Error('TCP_ALLOW: "any" cannot be combined with other entries');
    return null;
  }
  const list = new net.BlockList();
  for (const item of items) {
    if (item === 'private') { for (const range of [...RANGES.loopback, ...RANGES.private]) list.addSubnet(...range); continue; }
    if (item === 'loopback') { for (const range of RANGES.loopback) list.addSubnet(...range); continue; }
    const [address, bits, extra] = item.split('/');
    const family = net.isIP(address);
    const max = family === 4 ? 32 : 128;
    const prefix = bits === undefined ? max : Number(bits);
    if (!family || extra !== undefined || !/^\d+$/.test(bits ?? String(max)) || prefix > max) throw new Error(`TCP_ALLOW: invalid entry "${item}"`);
    list.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return address => {
    if (typeof address !== 'string') return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return list.check(mapped[1], 'ipv4');
    const family = net.isIP(address.replace(/%.*$/, ''));
    return family !== 0 && list.check(address.replace(/%.*$/, ''), family === 4 ? 'ipv4' : 'ipv6');
  };
}

export function isWildcardHost(host) {
  return host === '0.0.0.0' || host === '::' || host === '';
}

// The addresses an app on the LAN can use to reach a server bound to `host`.
export function reachableAddresses(host, interfaces = os.networkInterfaces()) {
  if (!isWildcardHost(host)) return [host];
  const ipv6 = host === '::';
  const out = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      const family = entry.family === 4 ? 'IPv4' : entry.family === 6 ? 'IPv6' : entry.family;
      if (family === 'IPv4' || (ipv6 && family === 'IPv6' && !entry.address.startsWith('fe80'))) out.push(entry.address);
    }
  }
  return out;
}
