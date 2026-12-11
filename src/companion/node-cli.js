// The companion firmware's text CLI (MyMesh::handleCommand, CommonRadioPrefs::handleCommand
// and CommonGpsPrefs::handleCommand), used by CMD_RUN_CLI_COMMAND and by CLI commands that
// contacts with remote CLI permission send over the mesh. Replies are worded and number
// formatted exactly as the firmware does, including its float32 arithmetic.

const f32 = Math.fround;

// C atoi(): optional white space and sign, then digits; anything else gives 0.
export function atoi(text) {
  const m = /^\s*([+-]?\d+)/.exec(text);
  return m ? Number.parseInt(m[1], 10) | 0 : 0;
}
// C atof()/strtof(): the longest leading decimal number, or 0. `end` is false when nothing parsed.
export function strtof(text) {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(text);
  return m ? { value: f32(Number.parseFloat(m[1])), parsed: true } : { value: 0, parsed: false };
}
const atof = text => strtof(text).value;
const looksLikeANumber = text => /^\s*[+-]?[\d.]/.test(text);

// StrHelper::ftoa: a float32 printed with up to 7 truncated decimals, trailing zeros removed.
export function ftoa(value) {
  const f = f32(value);
  if (f === 0) return '0.0';
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, f);
  const bits = view.getUint32(0);
  const exp2 = ((bits >>> 23) & 0xff) - 127;
  const mantissa = (bits & 0x7fffff) | 0x800000;
  if (exp2 >= 31 || exp2 < -23) return '0';
  let intPart = 0, frac = 0;
  if (exp2 >= 23) intPart = mantissa << (exp2 - 23);
  else if (exp2 >= 0) { intPart = mantissa >> (23 - exp2); frac = (mantissa << (exp2 + 1)) & 0xffffff; }
  else frac = mantissa >> -(exp2 + 1);
  let out = (bits >>> 31 ? '-' : '') + (intPart === 0 ? '0' : String(intPart)) + '.';
  if (frac === 0) return `${out}0`;
  let digits = '';
  for (let m = 0; m < 7; m++) { frac *= 10; digits += String(frac >> 24); frac &= 0xffffff; }
  digits = digits.replace(/(?<=.)0+$/, '');
  return out + digits;
}

// StrHelper::ftoa3: rounded to 3 decimals, trailing zeros (and a bare '.') removed.
export function ftoa3(value) {
  const f = f32(value);
  const v = Math.trunc(f32(f32(f * 1000) + (f >= 0 ? 0.5 : -0.5)));
  const whole = Math.trunc(v / 1000), dec = Math.abs(v % 1000);
  return `${whole}.${String(dec).padStart(3, '0')}`.replace(/0+$/, '').replace(/\.$/, '');
}

const isValidName = name => !/[[\]\\:,?*]/.test(name);
// StrHelper::strncpy into a buffer of `size` bytes, on UTF-8 text.
const clip = (text, size) => {
  const bytes = Buffer.from(text);
  if (bytes.length < size) return text;
  let end = size - 1;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
};
const oneDecimal = x => {
  const whole = Math.trunc(x);
  return `${whole}.${Math.trunc(f32(f32(f32(x - whole) * 10) + 0.5))}`;
};

function radioCommand(node, command) {
  const p = node.prefs;
  const freq = () => f32(p.freqKhz / 1000), bw = () => f32(p.bwHz / 1000);
  if (command === 'get radio') return `> ${ftoa(freq())},${ftoa3(bw())},${p.sf},${p.cr}`;
  if (command.startsWith('set radio ')) {
    const parts = command.slice(10).split(',');
    const f = parts.length > 0 ? strtof(parts[0]).value : 0, b = parts.length > 1 ? strtof(parts[1]).value : 0;
    const sf = parts.length > 2 ? atoi(parts[2]) & 0xff : 0, cr = parts.length > 3 ? atoi(parts[3]) & 0xff : 0;
    if (f >= 150 && f <= 2500 && sf >= 5 && sf <= 12 && cr >= 5 && cr <= 8 && b >= 7 && b <= 500) {
      Object.assign(p, { sf, cr, freqKhz: Math.trunc(f32(f * 1000)), bwHz: Math.trunc(f32(b * 1000)) });
      node.save();
      return 'OK - reboot to apply';
    }
    return 'Error, invalid radio params';
  }
  if (command === 'get freq') return `> ${ftoa(freq())}`;
  if (command === 'get af') return `> ${ftoa(p.airtimeFactor)}`;
  if (command.startsWith('set af ')) {
    const arg = command.slice(7), { value, parsed } = strtof(arg);
    if (!parsed || !looksLikeANumber(arg) || value < 0 || value > 9) return 'ERROR: af must be 0-9';
    p.airtimeFactor = value; node.save(); return 'OK';
  }
  if (command === 'get dutycycle') return `> ${oneDecimal(f32(100 / f32(p.airtimeFactor + 1)))}%`;
  if (command.startsWith('set dutycycle ')) {
    const arg = command.slice(14), dc = atof(arg);
    if (!looksLikeANumber(arg) || dc < 1 || dc > 100) return 'ERROR: dutycycle must be 1-100';
    p.airtimeFactor = f32(f32(100 / dc) - 1); node.save();
    return `OK - ${oneDecimal(f32(100 / f32(p.airtimeFactor + 1)))}%`;
  }
  if (command === 'get int.thresh') return `> ${p.intThresh}`;
  if (command.startsWith('set int.thresh ')) { p.intThresh = atoi(command.slice(15)) & 0xff; node.save(); return 'OK'; }
  if (command === 'get cad') return `> ${p.cadEnabled ? 'on' : 'off'}`;
  if (command.startsWith('set cad ')) { p.cadEnabled = command.slice(8).startsWith('on'); node.save(); return 'OK'; }
  if (command === 'get radio.rxgain') return `> ${p.rxGain ? 'on' : 'off'}`;
  if (command.startsWith('set radio.rxgain ')) {
    p.rxGain = command.slice(17).startsWith('on') ? 1 : 0; node.save();
    return 'Error: unsupported'; // there is no radio chip whose gain mode could be set
  }
  if (command === 'get tx' || command.startsWith('get tx ')) return `> ${p.txPower}`;
  if (command.startsWith('set tx ')) { p.txPower = (atoi(command.slice(7)) << 24) >> 24; node.save(); return 'OK'; }
  if (command === 'get rxdelay') return `> ${ftoa(p.rxDelayBase)}`;
  if (command.startsWith('set rxdelay ')) {
    const d = atof(command.slice(12));
    if (d >= 0 && d <= 20) { p.rxDelayBase = d; node.save(); return 'OK'; }
    return 'Error, must be 0-20';
  }
  if (command === 'get agc.reset.interval') return `> ${p.agcResetInterval * 4}`;
  if (command.startsWith('set agc.reset.interval ')) {
    const secs = Math.min(Math.max(atoi(command.slice(23)), 0), 255 * 4);
    p.agcResetInterval = Math.trunc(secs / 4); node.save();
    return `OK - interval rounded to ${p.agcResetInterval * 4}`;
  }
  if (command === 'get path.hash.mode') return `> ${p.pathHashMode}`;
  if (command.startsWith('set path.hash.mode ')) {
    const mode = atoi(command.slice(19)) & 0xff;
    if (mode < 3) { p.pathHashMode = mode; node.save(); return 'OK'; }
    return 'Error, must be 0,1, or 2';
  }
  if (command === 'get multi.acks') return `> ${p.multiAcks}`;
  if (command.startsWith('set multi.acks ')) { p.multiAcks = atoi(command.slice(15)) & 0xff; node.save(); return 'OK'; }
  for (const [name, key] of [['txdelay', 'txDelayFactor'], ['direct.txdelay', 'directTxDelayFactor']]) {
    if (command === `get ${name}`) return `> ${ftoa(p[key])}`;
    if (command.startsWith(`set ${name} `)) {
      const d = atof(command.slice(name.length + 5));
      if (d >= 0 && d <= 2) { p[key] = d; node.save(); return 'OK'; }
      return 'Error, must be 0-2';
    }
  }
  return null;
}

// A virtual companion has no location provider, so the GPS commands answer as the firmware
// does on a board without GPS.
function gpsCommand(command) {
  if (command === 'gps period') return '> 0 (continuous)';
  if (command.startsWith('gps on') || command.startsWith('gps off')) {
    return command.startsWith('gps once') ? 'Error, gps provider not found' : 'Error, gps toggle not found';
  }
  if (/^gps( |$)/.test(command)) {
    if (/^gps (guard|fence)/.test(command) || command === 'gps ref') return 'Error, gps guard not supported';
    return 'Error, gps provider not found';
  }
  return null;
}

/**
 * Runs one CLI line against the companion and returns the reply text, prefixed by the
 * optional 'xx|' tag the app sends, or null when the firmware would send no reply.
 * `reboot()` is called for "reboot", "poweroff" and "shutdown".
 */
export function runNodeCli(node, line, { version, buildDate, manufacturer, blePrefix = 'MeshCore-', reboot = () => {} }) {
  let command = line.replace(/^ +/, ''), prefix = '';
  if (Buffer.byteLength(command) > 4 && command[2] === '|') { prefix = command.slice(0, 3); command = command.slice(3); }
  const p = node.prefs;
  const reply = (() => {
    const radio = radioCommand(node, command);
    if (radio !== null) return radio;
    const gps = gpsCommand(command);
    if (gps !== null) return gps;
    // the firmware restarts (or powers off) without replying; the service stays up and only
    // drops the app connection, as a restart would
    if (command === 'reboot' || command === 'poweroff' || command === 'shutdown') { reboot(); return null; }
    if (command.startsWith('set name ')) {
      const name = command.slice(9);
      if (!isValidName(name)) return 'Error, bad chars';
      p.name = clip(name, 32); node.save(); return 'OK';
    }
    if (command === 'get name') return `> ${p.name}`;
    if (command.startsWith('set pin ')) {
      p.blePin = atoi(command.slice(8)) >>> 0; node.save();
      return `> pin is now ${String(p.blePin).padStart(6, '0')}`;
    }
    if (command === 'set ble.name') { p.bleName = ''; node.save(); return `> BLE name reset to ${blePrefix}${p.name} (reboot to apply)`; }
    if (command.startsWith('set ble.name ')) {
      const name = command.slice(13);
      if (!isValidName(name)) return 'Error, bad chars';
      p.bleName = clip(name, 32); node.save(); return `> BLE name is now ${p.bleName} (reboot to apply)`;
    }
    if (command === 'get ble.name') return `> ${p.bleName || `${blePrefix}${p.name}`}`;
    if (command === 'board') return manufacturer;
    if (command === 'ver') return `${version} (Build: ${buildDate})`;
    if (command.startsWith('set adc.multiplier ')) {
      const mult = atof(command.slice(19));
      return mult < 0 || mult > 10 ? 'Error, must be from 0 to 10' : 'Error: unsupported';
    }
    if (command === 'get adc.multiplier') return 'Error: unsupported';
    if (command === 'get tz.offset') {
      const q = f32(p.tzOffset * 4);
      return `> ${q === Math.trunc(q) && (Math.trunc(q) & 1) ? p.tzOffset.toFixed(2) : p.tzOffset.toFixed(1)}`;
    }
    if (command.startsWith('set tz.offset ')) {
      const tz = atof(command.slice(14));
      if (tz < -12 || tz > 14) return 'Error, must be from -12 to +14';
      p.tzOffset = tz; node.save(); return 'OK';
    }
    return 'Unknown command';
  })();
  return reply === null ? null : prefix + reply;
}
