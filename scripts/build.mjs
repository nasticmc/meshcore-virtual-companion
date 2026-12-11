#!/usr/bin/env node
// Builds the standalone release archives.
//
//   node scripts/build.mjs [--targets linux-x64,win-x64,...] [--version 1.2.3] [--local-node]
//
// 1. Bundles the TCP companion (src/bin.js) into one CommonJS file with esbuild.
// 2. Turns it into a Node single executable application (SEA) blob.
// 3. For each target, injects the blob into the official Node binary of the same
//    version as the Node running this script (downloaded from nodejs.org and
//    checked against SHASUMS256.txt), or this Node with --local-node.
// 4. Packs the binary with the installer scripts into
//    dist/meshcore-companion-<version>-<target>.tar.gz (.zip for Windows) and
//    writes dist/SHA256SUMS.txt.
//
// The blob has no code cache or snapshot, so it can be injected into a binary for
// another platform. macOS binaries must be built on macOS, where codesign re-signs
// them (ad hoc) after the injection.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const cache = join(root, '.build-cache');
const NAME = 'meshcore-companion';
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
// Windows service wrapper (MIT licence), https://github.com/winsw/winsw
const WINSW = {
  url: 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe',
  sha256: '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da',
};
const TARGETS = {
  'linux-x64': { os: 'linux', archive: 'tar.xz' },
  'linux-arm64': { os: 'linux', archive: 'tar.xz' },
  'darwin-x64': { os: 'darwin', archive: 'tar.gz' },
  'darwin-arm64': { os: 'darwin', archive: 'tar.gz' },
  'win-x64': { os: 'win', archive: 'exe' },
};
const hostTarget = `${platform() === 'win32' ? 'win' : platform()}-${arch()}`;

function parseArgs(argv) {
  const options = { targets: [hostTarget], version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, localNode: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--targets') options.targets = argv[++i].split(',').map(t => t.trim()).filter(Boolean);
    else if (argv[i] === '--version') options.version = argv[++i].replace(/^v/, '');
    else if (argv[i] === '--local-node') options.localNode = true;
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  for (const target of options.targets) if (!TARGETS[target]) throw new Error(`Unknown target ${target}; known: ${Object.keys(TARGETS).join(', ')}`);
  if (!/^[0-9A-Za-z.+-]+$/.test(options.version)) throw new Error('Invalid version');
  return options;
}

const sha256 = data => createHash('sha256').update(data).digest('hex');

async function download(url, file) {
  if (existsSync(file)) return readFileSync(file);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  const data = Buffer.from(await response.arrayBuffer());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return data;
}

// The official Node binary for a target, verified against the release's SHASUMS256.txt.
async function nodeBinary(target) {
  const version = process.version;
  const dir = join(cache, `node-${version}-${target}`);
  const exe = join(dir, target.startsWith('win') ? 'node.exe' : 'node');
  if (existsSync(exe)) return exe;
  const base = `https://nodejs.org/dist/${version}`;
  const sums = (await download(`${base}/SHASUMS256.txt`, join(cache, `SHASUMS256-${version}.txt`))).toString();
  const { archive } = TARGETS[target];
  const remote = archive === 'exe' ? `${target}/node.exe` : `node-${version}-${target}.${archive}`;
  const expected = sums.split('\n').map(line => line.trim().split(/\s+/)).find(([, name]) => name === remote)?.[0];
  if (!expected) throw new Error(`${remote} is not listed in SHASUMS256.txt for ${version}`);
  const file = join(cache, remote.replace('/', '-'));
  const data = await download(`${base}/${remote}`, file);
  if (sha256(data) !== expected) { rmSync(file); throw new Error(`Checksum mismatch for ${remote}`); }
  mkdirSync(dir, { recursive: true });
  if (archive === 'exe') copyFileSync(file, exe);
  else {
    execFileSync('tar', ['-xf', file, '-C', dir, '--strip-components=2', `node-${version}-${target}/bin/node`]);
  }
  return exe;
}

// Removes the Authenticode signature of a Windows binary. node.exe is signed and
// the injection would leave an invalid signature behind.
function stripAuthenticode(file) {
  const data = readFileSync(file);
  const pe = data.readUInt32LE(0x3c);
  if (data.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('Not a PE file');
  const optional = pe + 24;
  const magic = data.readUInt16LE(optional);
  const directories = optional + (magic === 0x20b ? 112 : 96);
  const entry = directories + 4 * 8;
  const offset = data.readUInt32LE(entry), size = data.readUInt32LE(entry + 4);
  if (!offset || !size) return;
  data.writeUInt32LE(0, entry); data.writeUInt32LE(0, entry + 4);
  data.writeUInt32LE(0, optional + 64); // checksum
  writeFileSync(file, offset + size >= data.length - 8 ? data.subarray(0, offset) : data);
}

async function buildExecutable(target, blob, localNode) {
  const { os } = TARGETS[target];
  if (os === 'darwin' && platform() !== 'darwin') throw new Error('macOS binaries must be built on macOS (they need codesign)');
  const source = localNode && target === hostTarget ? process.execPath : await nodeBinary(target);
  const out = join(dist, 'bin', target);
  mkdirSync(out, { recursive: true });
  const exe = join(out, os === 'win' ? `${NAME}.exe` : NAME);
  copyFileSync(source, exe);
  chmodSync(exe, 0o755);
  if (os === 'darwin') execFileSync('codesign', ['--remove-signature', exe]);
  if (os === 'win') stripAuthenticode(exe);
  const { inject } = require('postject');
  await inject(exe, 'NODE_SEA_BLOB', blob, { sentinelFuse: SEA_FUSE, ...(os === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}) });
  if (os === 'darwin') execFileSync('codesign', ['--sign', '-', exe]);
  return exe;
}

function copyDir(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyDir(join(from, entry.name), join(to, entry.name));
    else copyFileSync(join(from, entry.name), join(to, entry.name));
  }
}

async function packageTarget(target, exe, version) {
  const { os } = TARGETS[target];
  const name = `${NAME}-${version}-${target}`;
  const stage = join(dist, 'stage', name);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  copyFileSync(exe, join(stage, basename(exe)));
  copyFileSync(join(root, 'packaging', 'companion.env.example'), join(stage, 'companion.env.example'));
  writeFileSync(join(stage, 'VERSION'), `${version}\n`);
  if (os === 'win') {
    copyDir(join(root, 'packaging', 'windows'), stage);
    const winsw = await download(WINSW.url, join(cache, 'WinSW-x64-2.12.0.exe'));
    if (sha256(winsw) !== WINSW.sha256) throw new Error('WinSW checksum mismatch');
    writeFileSync(join(stage, `${NAME}-service.exe`), winsw);
    const archive = join(dist, `${name}.zip`);
    rmSync(archive, { force: true });
    try { execFileSync('zip', ['-qr', archive, name], { cwd: join(dist, 'stage') }); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      execFileSync('tar', ['-a', '-cf', archive, name], { cwd: join(dist, 'stage') });
    }
    return archive;
  }
  copyDir(join(root, 'packaging', 'unix'), stage);
  copyFileSync(join(root, 'src', 'ui', 'assets', 'logo.png'), join(stage, 'meshcore-companion.png'));
  const executables = ['install.sh', 'uninstall.sh', basename(exe)];
  if (os === 'darwin') { copyDir(join(root, 'packaging', 'macos'), stage); executables.push('Install.command'); }
  for (const file of executables) chmodSync(join(stage, file), 0o755);
  const archive = join(dist, `${name}.tar.gz`);
  const owner = platform() === 'darwin' ? ['--uid', '0', '--gid', '0'] : ['--owner=0', '--group=0', '--numeric-owner'];
  execFileSync('tar', [...owner, '-czf', archive, name], { cwd: join(dist, 'stage') });
  return archive;
}

// The settings page's files, embedded in the bundle as base64.
function uiAssets() {
  const dir = join(root, 'src', 'ui', 'assets');
  const files = Object.fromEntries(readdirSync(dir).map(name => [name, readFileSync(join(dir, name)).toString('base64')]));
  return JSON.stringify(files);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });

  const bundle = join(dist, `${NAME}.cjs`);
  await build({
    entryPoints: [join(root, 'src', 'bin.js')],
    bundle: true, platform: 'node', format: 'cjs', target: 'node20', outfile: bundle,
    define: { __APP_VERSION__: JSON.stringify(options.version), __UI_ASSETS__: uiAssets(), 'import.meta.url': 'undefined' },
    banner: { js: `// MeshCore virtual companion ${options.version}. Run with Node.js 20 or later: node ${NAME}.cjs --config FILE` },
    legalComments: 'eof', logLevel: 'warning',
  });
  console.log(`Bundled ${bundle}`);

  const seaConfig = join(dist, 'sea-config.json');
  const blobFile = join(dist, 'sea-prep.blob');
  writeFileSync(seaConfig, JSON.stringify({ main: bundle, output: blobFile, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }));
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });
  const blob = readFileSync(blobFile);

  const artifacts = [];
  // The portable bundle, for platforms without a standalone binary.
  const portable = join(dist, `${NAME}-${options.version}.cjs`);
  copyFileSync(bundle, portable);
  artifacts.push(portable);
  for (const target of options.targets) {
    const exe = await buildExecutable(target, blob, options.localNode);
    if (target === hostTarget) {
      const printed = execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim();
      if (printed !== options.version) throw new Error(`${exe} printed version "${printed}"`);
    }
    artifacts.push(await packageTarget(target, exe, options.version));
    console.log(`Built ${target}`);
  }
  const sums = artifacts.map(file => `${sha256(readFileSync(file))}  ${basename(file)}`).join('\n') + '\n';
  writeFileSync(join(dist, 'SHA256SUMS.txt'), sums);
  console.log(sums);
}

main().catch(error => { console.error(error.message); process.exit(1); });
