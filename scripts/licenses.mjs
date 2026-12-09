// Collect upstream notices from the exact Cargo/npm lockfiles; no local paths in output.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const result = process.platform === 'win32'
  ? spawnSync('cargo', ['metadata', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--format-version', '1'], { encoding: 'utf8', maxBuffer: 64e6 })
  : spawnSync('bash', ['scripts/cargo-local.sh', 'metadata', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--format-version', '1'], { encoding: 'utf8', maxBuffer: 64e6 });
if (result.status !== 0) throw new Error(result.stderr || String(result.error));
const metadata = JSON.parse(result.stdout);
const inventory = [];
const sections = [];
await fs.mkdir('.build/license-cache', { recursive: true });
await fs.mkdir('licenses/sources', { recursive: true });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fetchPublic(url) {
  const cached = path.join('.build/license-cache', hash(url));
  try { return await fs.readFile(cached); } catch {}
  try { await fs.access(`${cached}.missing`); return null; } catch {}
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (response.status === 404) { await fs.writeFile(`${cached}.missing`, '404'); return null; }
      if (!response.ok) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      await fs.writeFile(cached, bytes);
      return bytes;
    } catch { /* Retry transient upstream network failures. */ }
  }
  return null;
}
async function collect(pkg, ecosystem, root) {
  let noticeSource;
  let sourceArchive;
  if (ecosystem === 'cargo' && pkg.name === 'glib' && !pkg.source) {
    if (path.resolve(root) !== path.resolve('src-tauri/vendor/glib')) throw new Error('Unexpected local glib source');
    noticeSource = 'Published glib 0.18.5 with the two-line upstream RUSTSEC-2024-0429 fix backported; modified source is included in src-tauri/vendor/glib/. See src-tauri/vendor/README.md for provenance and verification.';
    sourceArchive = 'licenses/sources/glib-0.18.5.crate';
  }
  if (ecosystem === 'npm' && pkg.name.startsWith('@tauri-apps/cli-')) {
    const parent = JSON.parse(await fs.readFile('node_modules/@tauri-apps/cli/package.json', 'utf8'));
    if (parent.version !== pkg.version) throw new Error('Tauri CLI platform package version mismatch');
    root = 'node_modules/@tauri-apps/cli';
    noticeSource = `Shared notices from @tauri-apps/cli ${parent.version}; optional native CLI build tool, not bundled in the app.`;
  }
  if (/^winapi-(i686|x86_64)-pc-windows-gnu$/.test(pkg.name)) {
    const parent = metadata.packages.find(p => p.name === 'winapi' && p.repository === pkg.repository);
    if (!parent) throw new Error('Missing locked winapi project license');
    root = path.dirname(parent.manifest_path);
    noticeSource = `Shared project notices from locked winapi ${parent.version}; this legacy GNU support crate omits VCS metadata and license files.`;
  }
  if (pkg.name === 'libappindicator-sys') {
    const parent = metadata.packages.find(p => p.name === 'libappindicator' && p.version === pkg.version);
    const source = JSON.parse(await fs.readFile(path.join(root, '.cargo_vcs_info.json'), 'utf8'));
    const parentRoot = path.dirname(parent.manifest_path);
    const parentSource = JSON.parse(await fs.readFile(path.join(parentRoot, '.cargo_vcs_info.json'), 'utf8'));
    if (source.git.sha1 !== parentSource.git.sha1) throw new Error('Shared upstream license revision mismatch');
    root = parentRoot; // Both crates share the repository-level MIT/Apache license at this exact revision.
  }
  const files = [];
  for (const name of (await fs.readdir(root)).sort()) {
    if (/^(licen[sc]e|copying|notice|copyright|unlicense|authors)([._-]|$)/i.test(name) && (await fs.stat(path.join(root, name))).isFile()) {
      files.push({ name, text: await fs.readFile(path.join(root, name), 'utf8') });
    }
  }
  // Some crates omit license files from the .crate. Fetch them from their exact VCS revision.
  if (!files.length && ecosystem === 'cargo') {
    console.log(`Pinned upstream license: ${pkg.name} ${pkg.version}`);
    const vcs = JSON.parse(await fs.readFile(path.join(root, '.cargo_vcs_info.json'), 'utf8'));
    const repo = pkg.repository?.replace(/\.git$/, '').match(/^https:\/\/github\.com\/([^/]+\/[^/#?]+)/)?.[1];
    if (!repo || !/^[a-f0-9]{40}$/.test(vcs.git?.sha1)) throw new Error(`No pinned license source for ${pkg.name}`);
    const base = `https://raw.githubusercontent.com/${repo}/${vcs.git.sha1}`;
    const candidates = ['LICENSE', 'LICENSE-MIT', 'LICENSE-APACHE', 'LICENSE-APACHE-2.0', 'LICENSE-ZLIB', 'LICENSE.txt', 'LICENSE.md', 'License.txt', 'License.md', 'license.txt', 'LICENSE_1_0.txt'];
    const prefixes = [...new Set([vcs.path_in_vcs || '', ''])];
    for (const prefix of prefixes) {
      const found = await Promise.all(candidates.map(async name => {
        const url = `${base}/${prefix ? `${prefix}/` : ''}${name}`;
        const bytes = await fetchPublic(url);
        return bytes ? { name, text: bytes.toString('utf8'), url } : null;
      }));
      files.push(...found.filter(Boolean));
      if (files.length) break;
    }
    if (!files.length) {
      const treeBytes = await fetchPublic(`https://api.github.com/repos/${repo}/git/trees/${vcs.git.sha1}?recursive=1`);
      const tree = treeBytes ? JSON.parse(treeBytes).tree : [];
      const licensePaths = tree.filter(entry => entry.type === 'blob' && (/^(LICENSES?|COPYING)(\/|[._-]|$)/i.test(entry.path)));
      for (const entry of licensePaths) {
        const url = `${base}/${entry.path}`;
        const bytes = await fetchPublic(url);
        if (bytes) files.push({ name: entry.path, text: bytes.toString('utf8'), url });
      }
    }
    if (!files.length && pkg.license === 'MPL-2.0') {
      // selectors publishes the MPL notice in source-file headers, without a separate license file.
      const source = await fs.readFile(path.join(root, 'lib.rs'), 'utf8');
      const header = source.match(/^\/\*[\s\S]*?\*\//)?.[0];
      if (!header?.includes('Mozilla Public') || !header.includes('2.0')) throw new Error(`Missing MPL source notice: ${pkg.name}`);
      const url = 'https://www.mozilla.org/media/MPL/2.0/index.txt';
      const bytes = await fetchPublic(url);
      if (bytes) files.push({ name: 'Source notice and MPL-2.0 text', text: `${header}\n\n${bytes.toString('utf8')}`, url });
    }
    if (!files.length) throw new Error(`Missing license text for ${pkg.name} ${pkg.version}`);
  }
  if (!files.length) throw new Error(`Missing license text for ${pkg.name}`);
  if (ecosystem === 'cargo' && pkg.license === 'MPL-2.0') {
    const url = `https://static.crates.io/crates/${pkg.name}/${pkg.name}-${pkg.version}.crate`;
    const bytes = await fetchPublic(url);
    const lock = await fs.readFile('src-tauri/Cargo.lock', 'utf8');
    const entry = lock.split('[[package]]').find(s => s.includes(`name = "${pkg.name}"\n`) && s.includes(`version = "${pkg.version}"\n`));
    const checksum = entry?.match(/checksum = "([a-f0-9]+)"/)?.[1];
    if (!bytes || hash(bytes) !== checksum) throw new Error(`Source checksum mismatch: ${pkg.name}`);
    sourceArchive = `licenses/sources/${pkg.name}-${pkg.version}.crate`;
    await fs.writeFile(sourceArchive, bytes);
  }
  const item = { ecosystem, name: pkg.name, version: pkg.version, license: pkg.license, repository: pkg.repository || null, ...(noticeSource ? { noticeSource } : {}), ...(sourceArchive ? { sourceArchive } : {}) };
  inventory.push(item);
  sections.push(`## ${ecosystem}: ${pkg.name} ${pkg.version}\nLicense: ${pkg.license}\nUpstream: ${pkg.repository || '(see package registry)'}\n${noticeSource || ''}\n${sourceArchive ? `Exact unmodified source included: ${sourceArchive}\n` : ''}\n${files.map(f => `### ${f.name}${f.url ? `\n${f.url}` : ''}\n\n${f.text}`).join('\n\n')}`);
}
// Bounded concurrency avoids overloading public upstream endpoints.
const crates = metadata.packages.filter(p => p.source || p.name === 'glib').sort((a,b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
for (let i = 0; i < crates.length; i += 4) await Promise.all(crates.slice(i, i + 4).map(p => collect(p, 'cargo', path.dirname(p.manifest_path))));
const lock = JSON.parse(await fs.readFile('package-lock.json', 'utf8'));
for (const [directory, data] of Object.entries(lock.packages)) {
  if (!directory) continue;
  let pkg;
  try { pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8')); }
  catch { continue; } // Other-platform optional CLI binaries are build tools, not bundled app code.
  await collect({ ...pkg, repository: typeof pkg.repository === 'object' ? pkg.repository.url : pkg.repository }, 'npm', directory);
}
inventory.sort((a,b) => `${a.ecosystem}:${a.name}@${a.version}`.localeCompare(`${b.ecosystem}:${b.name}@${b.version}`));
sections.sort();
await fs.writeFile('DEPENDENCIES.json', JSON.stringify({ cargoLockSha256: hash(await fs.readFile('src-tauri/Cargo.lock')), npmLockSha256: hash(await fs.readFile('package-lock.json')), packages: inventory }, null, 2) + '\n');
await fs.writeFile('THIRD_PARTY_NOTICES.txt', 'DATerm third-party notices\n\nDATerm original code is MIT. Dependencies retain their own licenses.\nThis conservative inventory includes build-time and target-specific Rust crates.\nMPL-2.0 source archives are included unmodified in licenses/sources/.\nSystem OpenSSH and OS webviews are external prerequisites, not redistributed here.\n\n' + sections.join('\n\n' + '='.repeat(72) + '\n\n') + '\n');
console.log(`Collected notices for ${inventory.length} packages; pinned MPL sources included.`);
