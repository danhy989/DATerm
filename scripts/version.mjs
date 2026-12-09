import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const current = json('package.json').version;
if (!semver.test(current)) throw new Error('Invalid package version');
const args = process.argv.slice(2);
let version = current;
if (args[0] !== '--check') {
  let change = args[0] || 'patch';
  if (change === '--auto') {
    const tags = execFileSync('git', ['tag', '--list'], { encoding: 'utf8' }).trim().split('\n').filter(tag => /^v\d+\.\d+\.\d+$/.test(tag));
    const compare = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
    const latest = tags.map(tag => tag.slice(1)).sort(compare).at(-1);
    if (latest && compare(current, latest) < 0) throw new Error('Package version is older than the latest release');
    change = latest && compare(current, latest) === 0 ? 'patch' : current;
  }
  if (['patch', 'minor', 'major'].includes(change)) {
    const parts = current.split('.').map(Number);
    const index = { major: 0, minor: 1, patch: 2 }[change];
    parts[index]++; for (let i = index + 1; i < 3; i++) parts[i] = 0;
    version = parts.join('.');
  } else if (semver.test(change)) version = change;
  else throw new Error('Use patch, minor, major, x.y.z, --auto or --check');
  const writeJSON = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  writeJSON('package.json', { ...json('package.json'), version });
  const lock = json('package-lock.json'); lock.version = version; lock.packages[''].version = version; writeJSON('package-lock.json', lock);
  writeJSON('src-tauri/tauri.conf.json', { ...json('src-tauri/tauri.conf.json'), version });
  fs.writeFileSync('src-tauri/Cargo.toml', read('src-tauri/Cargo.toml').replace(/(\[package\][\s\S]*?\nversion = ")[^"]+"/, `$1${version}"`));
  fs.writeFileSync('src-tauri/Cargo.lock', read('src-tauri/Cargo.lock').replace(/(\[\[package\]\]\nname = "daterm"\nversion = ")[^"]+"/, `$1${version}"`));
  const inventory = json('DEPENDENCIES.json');
  inventory.cargoLockSha256 = hash('src-tauri/Cargo.lock'); inventory.npmLockSha256 = hash('package-lock.json');
  writeJSON('DEPENDENCIES.json', inventory);
}
const versions = [json('package.json').version, json('package-lock.json').version, json('package-lock.json').packages[''].version, json('src-tauri/tauri.conf.json').version,
  read('src-tauri/Cargo.toml').match(/\[package\][\s\S]*?\nversion = "([^"]+)"/)?.[1],
  read('src-tauri/Cargo.lock').match(/\[\[package\]\]\nname = "daterm"\nversion = "([^"]+)"/)?.[1]];
if (!versions.every(value => value === version)) throw new Error(`Version mismatch: ${versions.join(', ')}`);
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== `v${version}`) throw new Error('Release tag does not match app version');
console.log(version);
