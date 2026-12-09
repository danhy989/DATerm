import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertReleaseTag, publishRelease } from '../scripts/publish-release.mjs';
import { updaterConfig } from '../scripts/updater-release.mjs';
import { scanFiles, scanManifestName, sha256, verifyReleaseScans } from '../scripts/release-scan-manifest.mjs';
import { frontendFiles, stageFrontend } from '../scripts/stage-frontend.mjs';
import { appImageOffset } from '../scripts/scan-release.mjs';

test('desktop builds default to Apple Silicon and Windows; the manual option retains all four platforms', () => {
  const matrix = value => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/desktop-matrix.mjs', import.meta.url))], {
    env: { ...process.env, BUILD_ALL: value }, encoding: 'utf8',
  }));
  const defaults = [
    { os: 'macos-15', artifact: 'macOS-arm64', bundles: 'app,dmg' },
    { os: 'windows-2022', artifact: 'Windows-x64', bundles: 'nsis' },
  ];
  for (const value of ['', 'false']) assert.deepEqual(matrix(value), { include: defaults });
  assert.deepEqual(matrix('true'), { include: [...defaults,
    { os: 'macos-15-intel', artifact: 'macOS-x64', bundles: 'app,dmg' },
    { os: 'ubuntu-22.04', artifact: 'Linux-x64', bundles: 'deb,appimage' },
  ] });
});

test('releases are published only from the matching version tag', () => {
  assert.doesNotThrow(() => assertReleaseTag({ version: '1.2.3', refType: 'tag', refName: 'v1.2.3' }));
  for (const context of [
    { version: '1.2.3', refType: 'branch', refName: 'main' },
    { version: '1.2.3', refType: 'branch', refName: 'v1.2.3' },
    { version: '1.2.3', refType: 'tag', refName: 'v1.2.4' },
    { version: '1.2.3', refType: 'tag', refName: '1.2.3' },
    { version: undefined, refType: 'tag', refName: 'vundefined' },
    { version: '1.2.3' },
    {},
  ]) assert.throws(() => assertReleaseTag(context), /matching v<version> tag/);
});

async function fixture(t, initialState = 'missing') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-release-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const files = ['DATerm-1.2.3-macOS-arm64.dmg', 'DATerm-1.2.3-macOS-arm64.zip', 'DATerm-1.2.3-Windows-x64.exe', 'DATerm-1.2.3-source.tar.gz'];
  for (const name of [...files, 'DATerm-0.0.1-Windows-x64.exe', 'SHA256SUMS.txt']) await fs.writeFile(path.join(directory, name), name);
  const calls = [], uploaded = new Map();
  const remote = { state: initialState, failUpload: false, failCreate: false };
  const gh = args => {
    calls.push(args);
    assert.equal(args[0], 'release'); assert.equal(args[2], 'v1.2.3');
    switch (args[1]) {
      case 'view':
        if (remote.state === 'missing') throw new Error('release not found');
        if (args.includes('assets')) return JSON.stringify([...uploaded.keys()]);
        return remote.state === 'draft' ? 'true\n' : 'false\n';
      case 'create':
        if (remote.failCreate) throw new Error('cannot create release');
        assert.equal(remote.state, 'missing'); assert(args.includes('--draft'));
        assert(!args.some(arg => arg.endsWith('.exe'))); remote.state = 'draft'; return '';
      case 'upload':
        assert.equal(remote.state, 'draft'); assert(args.includes('--clobber'));
        if (remote.failUpload) throw new Error('upload interrupted');
        for (const name of args.slice(3, -1)) uploaded.set(path.basename(name), name);
        return '';
      case 'edit':
        assert.equal(remote.state, 'draft'); assert(args.includes('--draft=false')); remote.state = 'published'; return '';
      default: throw new Error(`Unexpected gh call: ${args}`);
    }
  };
  const run = options => publishRelease({ version: '1.2.3', ref: 'commit-sha', directory, gh, ...options });
  return { directory, files, calls, uploaded, remote, run };
}

test('publishing uploads only the current version, hashes every asset, and publishes after the uploads', async t => {
  const f = await fixture(t); await f.run();
  assert.deepEqual(f.calls.map(args => args[1]), ['view', 'create', 'upload', 'edit']);
  assert.equal(f.remote.state, 'published');
  assert.deepEqual([...f.uploaded.keys()].sort(), [...f.files, 'SHA256SUMS.txt'].sort());
  const checksums = await fs.readFile(path.join(f.directory, 'SHA256SUMS.txt'), 'utf8');
  for (const name of f.files) assert(checksums.includes(`${createHash('sha256').update(name).digest('hex')}  ${name}\n`));
  assert.equal(checksums.trim().split('\n').length, f.files.length);
  assert.doesNotMatch(checksums, /SHA256SUMS|0\.0\.1/);
  const notes = f.calls.find(args => args[1] === 'create').at(-1);
  assert(f.calls.find(args => args[1] === 'create').includes('commit-sha'));
  assert.match(notes, /Windows x64.*macOS Apple Silicon/); assert.doesNotMatch(notes, /macOS Intel|Linux x64/);
});

test('a partial draft can be retried without duplicate assets, and an upload failure never publishes', async t => {
  const f = await fixture(t, 'draft');
  f.uploaded.set(f.files[0], 'previous upload'); f.remote.failUpload = true;
  await assert.rejects(f.run(), /upload interrupted/);
  assert.equal(f.remote.state, 'draft'); assert(!f.calls.some(args => ['create', 'edit'].includes(args[1])));
  f.remote.failUpload = false; f.calls.length = 0; await f.run();
  assert.deepEqual(f.calls.map(args => args[1]), ['view', 'view', 'upload', 'edit']);
  assert.equal(f.uploaded.size, f.files.length + 1); assert.equal(f.remote.state, 'published');
  assert.notEqual(f.uploaded.get(f.files[0]), 'previous upload');
});

test('a draft with an unrelated attachment stays private', async t => {
  const f = await fixture(t, 'draft');
  f.uploaded.set('unreviewed-data.zip', 'previous upload');
  await assert.rejects(f.run(), /outside the scanned release set/);
  assert.deepEqual(f.calls.map(args => args[1]), ['view', 'view']);
  assert.equal(f.remote.state, 'draft');
});

test('release verification rejects missing scans, changed bytes and extra files', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-release-scan-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const options = { directory, version: '1.2.3', artifacts: ['Windows-x64'], signed: true };
  for (const artifact of ['source', ...options.artifacts]) {
    const checksums = {};
    for (const name of scanFiles(options.version, artifact, options.signed)) {
      const file = path.join(directory, name);
      await fs.writeFile(file, name);
      checksums[name] = await sha256(file);
    }
    await fs.writeFile(path.join(directory, scanManifestName(artifact)), JSON.stringify(checksums));
  }
  await verifyReleaseScans(options);
  const extra = path.join(directory, 'unreviewed-data.zip');
  await fs.writeFile(extra, 'unexpected');
  await assert.rejects(verifyReleaseScans(options), /unexpected or unscanned files/);
  await fs.unlink(extra);
  const installer = path.join(directory, 'DATerm-1.2.3-Windows-x64.exe');
  await fs.appendFile(installer, 'changed');
  await assert.rejects(verifyReleaseScans(options), /differs from the scanned bytes/);
  await fs.unlink(path.join(directory, scanManifestName('Windows-x64')));
  await assert.rejects(verifyReleaseScans(options), { code: 'ENOENT' });
});

test('frontend staging preserves asset paths and excludes unexpected and stale files', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-frontend-stage-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'src');
  const destination = path.join(directory, 'staging');
  for (const relative of frontendFiles) {
    const file = path.join(source, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, relative);
  }
  await fs.mkdir(destination);
  await fs.writeFile(path.join(source, 'scratch.json'), 'extra');
  await fs.writeFile(path.join(destination, 'stale.txt'), 'extra');
  await stageFrontend(source, destination);
  assert.deepEqual((await fs.readdir(destination, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => path.relative(destination, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort(), [...frontendFiles].sort());
  assert.equal(await fs.readFile(path.join(destination, 'locales/en.json'), 'utf8'), 'locales/en.json');

  const missing = path.join(source, 'index.html');
  await fs.unlink(missing);
  await assert.rejects(stageFrontend(source, destination), { code: 'ENOENT' });
});

test('AppImage extraction uses the ELF payload offset and rejects a missing filesystem', () => {
  const bytes = Buffer.alloc(512);
  Buffer.from('7f454c4602010000414902', 'hex').copy(bytes);
  bytes.writeBigUInt64LE(128n, 40);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(2, 60);
  bytes.writeBigUInt64LE(64n, 192 + 24);
  bytes.writeBigUInt64LE(24n, 192 + 32);
  bytes.write('hsqs', 88);
  bytes.write('hsqs', 256);
  assert.equal(appImageOffset(bytes), 256);
  bytes.fill(0, 256, 260);
  assert.throws(() => appImageOffset(bytes), /payload not found/);
});

test('an already published version is left unchanged on rerun', async t => {
  const f = await fixture(t, 'published'); await f.run();
  assert.deepEqual(f.calls.map(args => args[1]), ['view']); assert.equal(f.uploaded.size, 0);
  assert.equal(await fs.readFile(path.join(f.directory, 'SHA256SUMS.txt'), 'utf8'), 'SHA256SUMS.txt');
});

test('failed release creation prevents upload and publication', async t => {
  const f = await fixture(t); f.remote.failCreate = true;
  await assert.rejects(f.run(), /cannot create release/);
  assert.deepEqual(f.calls.map(args => args[1]), ['view', 'create']);
});

const minisignFixture = (size, keyByte = 1) => Buffer.from(`untrusted comment: test\n${Buffer.alloc(size, keyByte).toString('base64')}\n`).toString('base64');
const updateRepo = 'example/DATerm-updates';
const updatePublicKey = minisignFixture(42);

test('updater configuration binds clients to a public GitHub feed and signed versions', () => {
  const config = updaterConfig(updateRepo, updatePublicKey);
  assert.equal(config.bundle.createUpdaterArtifacts, true);
  assert.deepEqual(config.plugins.updater, {
    pubkey: updatePublicKey,
    endpoints: ['https://github.com/example/DATerm-updates/releases/latest/download/latest.json'],
    requireSignedVersion: true,
  });
  assert.throws(() => updaterConfig('https://github.com/example/DATerm-updates', updatePublicKey), /owner\/name/);
  assert.throws(() => updaterConfig(updateRepo, ''), /PUBLIC_KEY/);
});

async function signedFixture(t) {
  const f = await fixture(t);
  const macArchive = 'DATerm-1.2.3-macOS-arm64.app.tar.gz';
  const windowsInstaller = 'DATerm-1.2.3-Windows-x64.exe';
  const linuxDeb = 'DATerm-1.2.3-Linux-x64.deb';
  const linuxAppImage = 'DATerm-1.2.3-Linux-x64.AppImage';
  const bundles = [macArchive, windowsInstaller, linuxAppImage, linuxDeb];
  const signature = minisignFixture(74);
  for (const name of bundles) {
    await fs.writeFile(path.join(f.directory, name), name);
    await fs.writeFile(path.join(f.directory, `${name}.sig`), signature);
  }
  return { ...f, bundles, signature };
}

test('a public update mirror publishes a matching manifest and only signed update packages', async t => {
  const f = await signedFixture(t);
  await f.run({ updateRepo, updatePublicKey, updatesOnly: true, ref: undefined });
  const assets = f.bundles.flatMap(name => [name, `${name}.sig`]);
  assert.deepEqual([...f.uploaded.keys()].sort(), [...assets, 'latest.json', 'SHA256SUMS.txt'].sort());
  assert(!f.calls.find(args => args[1] === 'create').includes('--target'));
  const manifest = JSON.parse(await fs.readFile(path.join(f.directory, 'latest.json'), 'utf8'));
  assert.equal(manifest.version, '1.2.3');
  const targets = ['darwin-aarch64', 'windows-x86_64', 'linux-x86_64-appimage', 'linux-x86_64-deb'];
  assert.deepEqual(manifest.platforms, Object.fromEntries(targets.map((platform, index) => [platform, {
    url: `https://github.com/${updateRepo}/releases/download/v1.2.3/${f.bundles[index]}`,
    signature: f.signature,
  }])));
});

test('a release cannot publish an incomplete or mismatched update manifest', async t => {
  const f = await signedFixture(t);
  const signaturePath = path.join(f.directory, `${f.bundles[0]}.sig`);
  const options = { updateRepo, updatePublicKey };
  await fs.rm(signaturePath);
  await assert.rejects(f.run(options), /Missing signed update for macOS-arm64/);
  await fs.writeFile(signaturePath, minisignFixture(74, 2));
  await assert.rejects(f.run(options), /uses the wrong key/);
  assert.deepEqual(f.calls.map(args => args[1]), ['view', 'view']);
  assert.equal(f.remote.state, 'missing');
});
