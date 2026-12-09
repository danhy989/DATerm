import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { frontendFiles, frontendStage, root } from './stage-frontend.mjs';
import { scanFiles, scanManifestName, sha256 } from './release-scan-manifest.mjs';

const scannerVersion = '8.30.1';
const scannerDownloads = {
  'darwin-arm64': ['darwin_arm64.tar.gz', 'b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5'],
  'darwin-x64': ['darwin_x64.tar.gz', 'dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709'],
  'linux-x64': ['linux_x64.tar.gz', '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'],
  'win32-x64': ['windows_x64.zip', 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e'],
};

// Extraction and scan output can contain sensitive filenames or values.
function run(label, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root, stdio: 'ignore', timeout: 180_000, windowsHide: true,
    env: { ...process.env, COPYFILE_DISABLE: '1' }, ...options,
  });
  if (result.status !== 0) throw new Error(`${label} failed (${result.error?.code || result.status || 'interrupted'})`);
}

async function getScanner(work) {
  if (process.env.DATERM_GITLEAKS) return path.resolve(process.env.DATERM_GITLEAKS);
  const download = scannerDownloads[`${process.platform}-${process.arch}`];
  if (!download) throw new Error('No pinned Gitleaks build for this OS and architecture');
  const [suffix, checksum] = download;
  const name = `gitleaks_${scannerVersion}_${suffix}`;
  const archive = path.join(work, name);
  const binary = process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks';
  run('Download Gitleaks', 'curl', [
    '--fail', '--silent', '--location', '--retry', '2', '--max-time', '60', '--output', archive,
    `https://github.com/gitleaks/gitleaks/releases/download/v${scannerVersion}/${name}`,
  ]);
  if (await sha256(archive) !== checksum) throw new Error('Gitleaks download checksum mismatch');
  run('Extract Gitleaks', 'tar', ['-xf', archive, '-C', work, binary]);
  return path.join(work, binary);
}

async function scanSecrets(scanner, directory, label, work) {
  const report = path.join(work, 'gitleaks.json');
  await fs.rm(report, { force: true });
  const { status } = spawnSync(scanner, [
    'dir', directory, '--config', path.join(root, '.gitleaks.toml'), '--redact=100',
    '--no-banner', '--log-level', 'error', '--ignore-gitleaks-allow',
    '--gitleaks-ignore-path', work, '--max-archive-depth', '2', '--max-decode-depth', '1',
    '--report-format', 'json', '--report-path', report, '--exit-code', '23', '--timeout', '150',
  ], { cwd: root, stdio: 'ignore', timeout: 180_000, windowsHide: true });
  if (status === 23) {
    const findings = await fs.readFile(report, 'utf8').then(JSON.parse).catch(() => []);
    const rules = [...new Set(findings.map(item => item.RuleID).filter(id => /^[a-z0-9-]+$/.test(id)))];
    throw new Error(`Sensitive content detected in ${label}${rules.length ? ` (${rules.join(', ')})` : ''}`);
  }
  if (status !== 0) throw new Error(`Gitleaks could not complete the scan of ${label}`);
}

const privateName = /(?:^|\/)(?:\.ssh|\.git|\.env(?:\.[^/]*)?|(?:hosts|daterm-connections)\.json(?:\.[^/]*)?|known_hosts(?:2|\.old)?|authorized_keys(?:2)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-][^/]*)?|[^/]*\.(?:p12|pfx|ppk|pem|key|log))(?=\/|$)/i;
const privateAddress = /(?<![\w.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(?![\w.])/g;
const privateDns = /(?:[\x22\x27`@]|:\/\/)[\w-]+(?:\.[\w-]+)*\.(?:internal|corp|lan|local)(?=[:/\s\x22\x27`])/i;
const sshConfig = /^\s*Host(?:Name)?\s+\S[^\r\n]*[\r\n]+[ \t]+(?:HostName|User|Port|IdentityFile|ProxyJump)[ \t]+\S/im;

function containsProfile(text) {
  // Check structured JSON as well as assignments that embed quoted profile data.
  return /"format"\s*:\s*"daterm-connections"/i.test(text) ||
    /"hostname"\s*:\s*"[^"\s][^"]*"\s*,[^{}]{0,240}?"username"\s*:\s*"[^"\s]/i.test(text) ||
    /"username"\s*:\s*"[^"\s][^"]*"\s*,[^{}]{0,240}?"hostname"\s*:\s*"[^"\s]/i.test(text);
}

function checkContent(text, label, source = false) {
  if (((!source || /^[\s\uFEFF]*[\[{]/.test(text)) && containsProfile(text)) ||
      (!source && (sshConfig.test(text) || privateDns.test(text) ||
        [...text.matchAll(privateAddress)].some(([address]) => address.split('.').every(octet => Number(octet) <= 255))))) {
    throw new Error(`Sensitive connection settings detected in ${label}`);
  }
}

function binaryStrings(bytes) {
  const latin1 = bytes.toString('latin1');
  const ascii = latin1.match(/[\x20-\x7e\t\r\n]{6,}/g) || [];
  const wide = latin1.match(/(?:[\x20-\x7e\t\r\n]\0){6,}/g) || [];
  return [...ascii, ...wide.map(text => text.replaceAll('\0', ''))].join('\n');
}

async function inspectFiles(directory, snapshots, label, { source = false, frontend = false } = {}) {
  const files = [];
  let executable = false;
  async function walk(relative) {
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name);
      const input = path.join(directory, name);
      if (privateName.test(name)) throw new Error(`Sensitive file type detected in ${label}`);
      if (entry.isDirectory()) await walk(name);
      else if (entry.isSymbolicLink() && !source && !frontend) {
        // Package links (such as the DMG Applications shortcut) are never followed.
        const target = await fs.readlink(input);
        if (privateName.test(target.replaceAll('\\', '/'))) throw new Error(`Sensitive link target detected in ${label}`);
      } else if (entry.isFile()) {
        files.push(name);
        const output = path.join(snapshots, name);
        await fs.mkdir(path.dirname(output), { recursive: true });
        await fs.copyFile(input, output);
        const appBinary = /(?:^|\/)daterm(?:\.exe)?$/i.test(name);
        if (appBinary && !source && !frontend) {
          const bytes = await fs.readFile(output);
          const magic = bytes.subarray(0, 4).toString('hex');
          if (!/^(?:4d5a....|7f454c46|cffaedfe|feedfacf|cafebabe|cafebabf)$/.test(magic)) {
            throw new Error(`Invalid DATerm executable in ${label}`);
          }
          executable = true;
          const strings = binaryStrings(bytes);
          checkContent(strings, label);
          await fs.appendFile(path.join(snapshots, '._daterm-native-strings.txt'), `\n${strings}`);
        } else if (frontend || !source || /\.json$/i.test(name)) {
          const bytes = await fs.readFile(output);
          if (!bytes.includes(0)) {
            let text = bytes.toString('utf8');
            // The bundled GNOME schema documents one example CIDR. Scan its other values normally.
            if (name === 'root/usr/share/glib-2.0/schemas/org.gnome.system.proxy.gschema.xml') {
              text = text.replace('(something like 192.168.0.0/24).', '');
            }
            checkContent(text, label, source);
          }
        }
      } else throw new Error(`Unsupported entry type in ${label}`);
    }
  }
  await walk('');
  if (!files.length || (!source && !frontend && !executable)) throw new Error(`Expected application content missing from ${label}`);
  if (frontend && (files.length !== frontendFiles.length || frontendFiles.some(name => !files.includes(`src/${name}`)))) {
    throw new Error('Staged frontend differs from the packaging allowlist');
  }
}

export function appImageOffset(bytes) {
  if (bytes.length < 64 || bytes.subarray(0, 6).toString('hex') !== '7f454c460201' ||
      bytes.subarray(8, 11).toString('hex') !== '414902') {
    throw new Error('Expected a 64-bit little-endian type 2 AppImage');
  }
  // The type 2 runtime places the filesystem just after the ELF section table or last section.
  const table = Number(bytes.readBigUInt64LE(40));
  const entrySize = bytes.readUInt16LE(58);
  const count = bytes.readUInt16LE(60);
  const tableEnd = table + entrySize * count;
  if (table < 64 || entrySize !== 64 || count === 0 || tableEnd > bytes.length) {
    throw new Error('Invalid AppImage ELF section table');
  }
  const last = tableEnd - entrySize;
  const offset = Math.max(tableEnd, Number(bytes.readBigUInt64LE(last + 24) + bytes.readBigUInt64LE(last + 32)));
  if (offset + 96 > bytes.length || bytes.toString('ascii', offset, offset + 4) !== 'hsqs') {
    throw new Error('AppImage SquashFS payload not found');
  }
  return offset;
}

async function unpackAndScan(file, label, work, inspect) {
  const unpack = await fs.mkdtemp(path.join(work, 'payload-'));
  if (file.endsWith('.dmg')) {
    run('Mount DMG read-only', 'hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', unpack, file]);
    try {
      await inspect(unpack);
    } finally {
      run('Detach DMG', 'hdiutil', ['detach', unpack]);
    }
  } else {
    if (file.endsWith('.exe')) {
      const sevenZip = process.env.DATERM_7ZIP || path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe');
      run('Extract NSIS installer', sevenZip, ['x', '-tNSIS', '-y', `-o${unpack}`, file]);
    } else if (file.endsWith('.deb')) {
      run('Extract Debian package', 'dpkg-deb', ['--raw-extract', file, unpack]);
    } else if (file.endsWith('.AppImage')) {
      const offset = appImageOffset(await fs.readFile(file));
      run('Extract AppImage', 'unsquashfs', ['-strict-errors', '-offset', String(offset), '-d', path.join(unpack, 'root'), file]);
    } else if (/\.(?:zip|tar\.gz)$/.test(file)) {
      run('Extract release archive', 'tar', ['-xf', file, '-C', unpack]);
    } else throw new Error(`Unsupported release format: ${label}`);
    await inspect(unpack);
  }
}

async function scanRelease(directory, artifact) {
  const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const names = scanFiles(version, artifact, process.env.DATERM_UPDATE_SIGNED === 'true');
  const manifest = path.join(directory, scanManifestName(artifact));
  await fs.rm(manifest, { force: true });
  const entries = await fs.readdir(directory, { withFileTypes: true });
  if (entries.length !== names.length || entries.some(entry => !entry.isFile() || !names.includes(entry.name))) {
    throw new Error('Release directory does not contain exactly the expected artifacts');
  }
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-release-scan-'));
  try {
    const scanner = await getScanner(work);
    const inspect = async (input, label, options) => {
      const snapshots = await fs.mkdtemp(path.join(work, 'scan-'));
      await inspectFiles(input, snapshots, label, options);
      await scanSecrets(scanner, snapshots, label, work);
    };
    if (artifact !== 'source') await inspect(frontendStage, 'packaged frontend', { frontend: true });
    const checksums = {};
    for (const name of names) {
      const file = path.join(directory, name);
      const before = await sha256(file);
      if (name.endsWith('.sig')) {
        const detached = await fs.mkdtemp(path.join(work, 'signature-'));
        await fs.copyFile(file, path.join(detached, name));
        await scanSecrets(scanner, detached, name, work);
      } else {
        await unpackAndScan(file, name, work, unpack => inspect(unpack, name, { source: artifact === 'source' }));
      }
      if (await sha256(file) !== before) throw new Error(`Release asset changed during its scan: ${name}`);
      checksums[name] = before;
      console.log(`Passed release scan for ${name}`);
    }
    await fs.writeFile(manifest, JSON.stringify(checksums) + '\n', { flag: 'wx' });
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: node scripts/scan-release.mjs <directory> <artifact>');
    await scanRelease(path.resolve(process.argv[2]), process.argv[3]);
  } catch (error) {
    // Native I/O errors can disclose arbitrary paths. Known scan failures carry safe labels.
    console.error(`Release scan blocked: ${error.code ? error.code : error.message}`);
    process.exitCode = 1;
  }
}
