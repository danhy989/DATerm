import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { updateBundles } from './updater-release.mjs';

const installerTypes = {
  'macOS-arm64': ['.dmg', '.zip'],
  'macOS-x64': ['.dmg', '.zip'],
  'Windows-x64': ['.exe'],
  'Linux-x64': ['.deb', '.AppImage'],
};

export function scanFiles(version, artifact, signed) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release scan version');
  if (artifact === 'source') return [`DATerm-${version}-source.tar.gz`];
  if (!Object.hasOwn(installerTypes, artifact)) throw new Error('Unknown release scan artifact');
  const types = new Set(installerTypes[artifact]);
  if (signed) {
    for (const { payload } of updateBundles.filter(bundle => bundle.artifact === artifact)) {
      types.add(payload);
      types.add(`${payload}.sig`);
    }
  }
  return [...types].map(type => `DATerm-${version}-${artifact}${type}`).sort();
}

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export const scanManifestName = artifact => `scan-${artifact}.json`;

export async function verifyReleaseScans({ directory, version, artifacts, signed }) {
  const expected = new Set();
  for (const artifact of ['source', ...artifacts]) {
    const names = scanFiles(version, artifact, signed);
    const manifest = scanManifestName(artifact);
    expected.add(manifest);
    const manifestFile = path.join(directory, manifest);
    if (!(await fs.lstat(manifestFile)).isFile()) throw new Error(`Invalid scan manifest for ${artifact}`);
    const sums = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    for (const name of names) {
      expected.add(name);
      const file = path.join(directory, name);
      if (!(await fs.lstat(file)).isFile() || !/^[\da-f]{64}$/.test(sums[name]) || await sha256(file) !== sums[name]) {
        throw new Error(`Release asset differs from the scanned bytes: ${name}`);
      }
    }
  }
  const entries = await fs.readdir(directory);
  if (entries.length !== expected.size || entries.some(entry => !expected.has(entry))) {
    throw new Error('Release contains unexpected or unscanned files');
  }
}
