import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const frontendStage = path.join(root, '.build/release-frontend');
export const frontendFiles = [
  'app.js', 'appearance.js', 'bridge.js', 'catalog.js', 'core.js', 'forwarding.js',
  'i18n.js', 'index.html', 'linux-commands.js', 'macros.js', 'remote-editor.js',
  'remote-properties.js', 'sftp-navigation.js', 'sftp-selection.js', 'snippets.js',
  'style.css', 'transfer-progress.js', 'workspace.js',
  'locales/en.json', 'locales/ja.json', 'locales/vi.json',
  'vendor/addon-fit.js', 'vendor/addon-fit.LICENSE', 'vendor/addon-search.js',
  'vendor/addon-search.LICENSE', 'vendor/xterm.css', 'vendor/xterm.js', 'vendor/xterm.LICENSE',
];

async function checkRegularFile(base, relative) {
  const file = path.join(base, relative);
  if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) {
    throw new Error(`Packaging requires a regular file without symlinks at ${relative}`);
  }
  return file;
}

export async function stageFrontend(source = path.join(root, 'src'), destination = path.join(frontendStage, 'src')) {
  if (!(await fs.lstat(source)).isDirectory()) throw new Error('Expected a regular frontend source directory');
  const base = await fs.realpath(source);
  const files = await Promise.all(frontendFiles.map(async relative => {
    const file = await checkRegularFile(base, relative);
    return [relative, await fs.readFile(file)];
  }));
  await fs.rm(destination, { recursive: true, force: true });
  for (const [relative, bytes] of files) {
    const file = path.join(destination, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
}

async function verifyBundleResources() {
  const base = await fs.realpath(root);
  const config = JSON.parse(await fs.readFile(path.join(base, 'src-tauri/tauri.conf.json'), 'utf8'));
  if (path.resolve(base, 'src-tauri', config.build.frontendDist) !== path.join(base, '.build/release-frontend/src')) {
    throw new Error('Tauri release frontend must use the allowlisted staging directory');
  }
  const inventory = JSON.parse(await fs.readFile(path.join(base, 'DEPENDENCIES.json'), 'utf8'));
  const archives = [...new Set(inventory.packages.flatMap(item => item.sourceArchive ? [item.sourceArchive] : []))];
  const expected = {
    '../LICENSE': 'licenses/LICENSE',
    '../THIRD_PARTY_NOTICES.txt': 'licenses/THIRD_PARTY_NOTICES.txt',
    '../DEPENDENCIES.json': 'licenses/DEPENDENCIES.json',
  };
  for (const archive of archives) {
    if (!/^licenses\/sources\/[a-z0-9_.-]+\.crate$/i.test(archive)) throw new Error('Invalid license archive in the dependency inventory');
    expected[`../${archive}`] = archive;
  }
  const configured = config.bundle.resources;
  if (Object.keys(configured).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => configured[key] !== value)) {
    throw new Error('Tauri bundle resources must match the notices and dependency source archives');
  }
  await Promise.all(Object.keys(expected).map(relative => checkRegularFile(base, relative.slice(3))));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifyBundleResources();
  await fs.mkdir(frontendStage, { recursive: true });
  if (await fs.realpath(frontendStage) !== path.join(await fs.realpath(root), '.build/release-frontend')) {
    throw new Error('Frontend staging directory must not contain symlinks');
  }
  await stageFrontend();
  console.log(`Staged ${frontendFiles.length} allowlisted frontend files.`);
}
