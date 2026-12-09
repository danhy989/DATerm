import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const updateBundles = [
  { platform: 'darwin-aarch64', artifact: 'macOS-arm64', installer: '.dmg', payload: '.app.tar.gz' },
  { platform: 'darwin-x86_64', artifact: 'macOS-x64', installer: '.dmg', payload: '.app.tar.gz' },
  { platform: 'windows-x86_64', artifact: 'Windows-x64', installer: '.exe', payload: '.exe' },
  { platform: 'linux-x86_64-appimage', artifact: 'Linux-x64', installer: '.AppImage', payload: '.AppImage' },
  { platform: 'linux-x86_64-deb', artifact: 'Linux-x64', installer: '.deb', payload: '.deb' },
];

export function updateRepository(value) {
  const [owner, repo, extra] = (value ?? '').split('/');
  if (extra !== undefined || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(repo ?? '') || repo === '.' || repo === '..' || /\s/.test(value)) {
    throw new Error('DATERM_UPDATE_REPO must be a GitHub repository in owner/name format');
  }
  return `${owner}/${repo}`;
}

export function updaterConfig(repository, publicKey) {
  const repo = updateRepository(repository);
  if (!publicKey?.trim()) throw new Error('DATERM_UPDATE_PUBLIC_KEY is required');
  return {
    bundle: { createUpdaterArtifacts: true },
    plugins: { updater: {
      pubkey: publicKey.trim(),
      endpoints: [`https://github.com/${repo}/releases/latest/download/latest.json`],
      requireSignedVersion: true,
    } },
  };
}

function minisignKeyId(encoded, length) {
  const data = Buffer.from(encoded ?? '', 'base64').toString('utf8');
  const record = Buffer.from(data.split(/\r?\n/)[1] ?? '', 'base64');
  if (record.length !== length) throw new Error('Invalid Tauri updater key or signature');
  return record.subarray(2, 10);
}

export async function writeUpdateManifest({ directory, files, version, repo, publicKey }) {
  const baseURL = `https://github.com/${updateRepository(repo)}/releases/download/v${version}`;
  const keyId = minisignKeyId(publicKey, 42);
  const platforms = {};
  const assets = [];
  for (const { platform, artifact, installer, payload } of updateBundles) {
    const prefix = `DATerm-${version}-${artifact}`;
    if (!files.includes(prefix + installer)) continue;
    const bundle = prefix + payload;
    const signatureFile = `${bundle}.sig`;
    if (!files.includes(bundle) || !files.includes(signatureFile)) throw new Error(`Missing signed update for ${artifact}`);
    const signature = (await fs.readFile(path.join(directory, signatureFile), 'utf8')).trim();
    if (!minisignKeyId(signature, 74).equals(keyId)) throw new Error(`Update signature for ${artifact} uses the wrong key`);
    platforms[platform] = { url: `${baseURL}/${bundle}`, signature };
    assets.push(bundle, signatureFile);
  }
  if (!assets.length) throw new Error('No signed update packages found');
  await fs.writeFile(path.join(directory, 'latest.json'), JSON.stringify({ version, platforms }, null, 2) + '\n');
  return [...assets, 'latest.json'];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2];
  if (!output) throw new Error('An updater config output path is required');
  const config = updaterConfig(process.env.DATERM_UPDATE_REPO, process.env.DATERM_UPDATE_PUBLIC_KEY);
  await fs.writeFile(output, JSON.stringify(config));
}
