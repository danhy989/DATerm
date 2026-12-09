import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { updateBundles } from './updater-release.mjs';
const { version } = JSON.parse(await fs.readFile('package.json', 'utf8'));
const platform = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform];
const arch = process.arch === 'x64' ? 'x64' : process.arch;
const prefix = `DATerm-${version}-${platform}-${arch}`;
const root = 'src-tauri/target/release/bundle';
await fs.mkdir('release', { recursive: true });
const required = { darwin: ['.dmg', '.zip'], win32: ['.exe'], linux: ['.deb', '.AppImage'] }[process.platform];
const found = new Set();
const signed = process.env.DATERM_UPDATE_SIGNED === 'true';
const updaters = updateBundles.filter(bundle => bundle.artifact === `${platform}-${arch}`);
if (signed && !updaters.length) throw new Error(`Unsupported updater platform: ${platform}-${arch}`);
if (signed && process.platform !== 'darwin') required.push(...updaters.map(updater => `${updater.payload}.sig`));
async function walk(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && !entry.name.endsWith('.app')) await walk(file);
    else if (entry.isFile()) {
      const ext = required.find(suffix => entry.name.endsWith(suffix));
      // Cached bundle directories may contain installers from an older build.
      if (ext && entry.name.startsWith(`DATerm_${version}_`)) {
        if (found.has(ext)) throw new Error(`Multiple installers for ${version}: ${ext}`);
        await fs.copyFile(file, `release/${prefix}${ext}`); found.add(ext);
      }
    }
  }
}
await walk(root);
if (process.platform === 'darwin') {
  execFileSync('codesign', ['--verify', '--deep', '--strict', `${root}/macos/DATerm.app`], { stdio: 'inherit' });
  execFileSync('ditto', ['-c', '-k', '--norsrc', '--noextattr', '--noqtn', '--keepParent', `${root}/macos/DATerm.app`, `release/${prefix}.zip`]);
  found.add('.zip');
  if (signed) {
    const { payload } = updaters[0];
    for (const suffix of [payload, `${payload}.sig`]) {
      await fs.copyFile(`${root}/macos/DATerm${suffix}`, `release/${prefix}${suffix}`);
      found.add(suffix);
    }
  }
}
for (const ext of required) if (!found.has(ext)) throw new Error(`Missing release artifact: ${ext}`);
console.log(`Collected ${prefix}: ${[...found].join(', ')}`);
