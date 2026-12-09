import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { updateRepository, writeUpdateManifest } from './updater-release.mjs';
import { sha256, verifyReleaseScans } from './release-scan-manifest.mjs';

const runGh = (args, env = process.env) => execFileSync('gh', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

export async function publishRelease({ version, ref, directory = 'release', updateRepo, updatePublicKey, updatesOnly = false, gh = runGh }) {
  if (!/^\d+\.\d+\.\d+$/.test(version || '') || (updatesOnly ? !updateRepo : !ref)) throw new Error('Missing release version, target commit or updater repository');
  const tag = `v${version}`;
  let draft;
  try { draft = gh(['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft']).trim(); }
  catch { /* A failed upload may have left a draft; a missing release is created below. */ }
  if (draft === 'false') {
    console.log(`${tag} is already published; leaving its assets unchanged.`);
    return;
  }
  if (draft !== undefined && draft !== 'true') throw new Error(`Unexpected release state for ${tag}`);

  let files = (await fs.readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.startsWith(`DATerm-${version}-`))
    .map(entry => entry.name).sort();
  if (!files.length) throw new Error(`No release assets for ${version}`);
  if (updateRepo) {
    const assets = await writeUpdateManifest({ directory, files, version, repo: updateRepo, publicKey: updatePublicKey });
    files = updatesOnly ? assets.sort() : [...new Set([...files, ...assets])].sort();
  }
  const checksums = [];
  for (const name of files) {
    checksums.push(`${await sha256(path.join(directory, name))}  ${name}`);
  }
  await fs.writeFile(path.join(directory, 'SHA256SUMS.txt'), checksums.join('\n') + '\n');

  if (draft === undefined) {
    const installers = [
      ['Windows-x64.exe', 'Windows x64 (.exe)'],
      ['macOS-arm64.dmg', 'macOS Apple Silicon (.dmg / .zip)'],
      ['macOS-x64.dmg', 'macOS Intel (.dmg / .zip)'],
      ['Linux-x64.AppImage', 'Linux x64 (.deb / .AppImage)'],
    ].filter(([suffix]) => files.includes(`DATerm-${version}-${suffix}`)).map(([, label]) => label);
    const notes = `Installers: ${installers.join(', ')}. macOS uses ad-hoc signing; these packages are not Developer ID notarized or Authenticode signed. Linux dependency advisory details are in SECURITY.md and OPEN_SOURCE_REVIEW.md.`;
    const args = ['release', 'create', tag, '--draft', '--title', `DATerm ${version}`];
    if (updatesOnly) args.push('--notes', 'Signed DATerm in-app update packages.');
    else args.push('--target', ref, '--generate-notes', '--notes', notes);
    gh(args);
  } else {
    const assets = JSON.parse(gh(['release', 'view', tag, '--json', 'assets', '--jq', '[.assets[].name]']));
    if (assets.some(name => name !== 'SHA256SUMS.txt' && !files.includes(name))) {
      throw new Error(`Draft ${tag} contains an asset outside the scanned release set`);
    }
  }
  // Replace duplicates only while the release is a draft. Publish after every upload succeeds.
  gh(['release', 'upload', tag, ...[...files, 'SHA256SUMS.txt'].map(name => path.resolve(directory, name)), '--clobber']);
  gh(['release', 'edit', tag, '--draft=false']);
  console.log(`Published ${tag} with ${files.length} assets and checksums.`);
}

// Releases are published only by a run for the matching v<version> tag, never from a branch.
export function assertReleaseTag({ version, refType, refName }) {
  if (!/^\d+\.\d+\.\d+$/.test(version || '') || refType !== 'tag' || refName !== `v${version}`) {
    throw new Error('Releases are published only from the matching v<version> tag');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = process.env.VERSION;
  assertReleaseTag({ version, refType: process.env.GITHUB_REF_TYPE, refName: process.env.GITHUB_REF_NAME });
  const updatePublicKey = process.env.DATERM_UPDATE_PUBLIC_KEY;
  const updateRepo = process.env.DATERM_UPDATE_REPO ? updateRepository(process.env.DATERM_UPDATE_REPO) : undefined;
  if (updateRepo && (updateRepo.toLowerCase() === process.env.GH_REPO?.toLowerCase() || !process.env.DATERM_UPDATE_REPO_TOKEN)) {
    throw new Error('Signed updates require a separate repository and DATERM_UPDATE_REPO_TOKEN');
  }
  const artifacts = JSON.parse(process.env.RELEASE_MATRIX).include.map(entry => entry.artifact);
  await verifyReleaseScans({ directory: 'release', version, artifacts, signed: Boolean(updateRepo) });
  await publishRelease({ version, ref: process.env.RELEASE_REF });
  if (updateRepo) {
    const env = { ...process.env, GH_REPO: updateRepo, GH_TOKEN: process.env.DATERM_UPDATE_REPO_TOKEN };
    await publishRelease({ version, updateRepo, updatePublicKey, updatesOnly: true, gh: args => runGh(args, env) });
  }
}
