import fs from 'node:fs/promises';
import path from 'node:path';
// Never traverse parent projects, Git history or build caches.
const roots = [
  '.github', '.gitattributes', '.gitignore', '.gitleaks.toml', 'LICENSE', 'README.md', 'SECURITY.md',
  'OPEN_SOURCE_REVIEW.md', 'THIRD_PARTY_NOTICES.txt', 'DEPENDENCIES.json', 'licenses',
  'package.json', 'package-lock.json', 'build.sh', 'test.sh', 'scripts', 'tests', 'src',
  'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/build.rs',
  'src-tauri/tauri.conf.json', 'src-tauri/capabilities', 'src-tauri/icons', 'src-tauri/src', 'src-tauri/vendor', 'src-tauri/security-tests',
];
export async function sourceFiles() {
  const files = [];
  async function walk(relative) {
    if (path.basename(relative) === '.DS_Store') return;
    const stat = await fs.lstat(relative);
    if (stat.isSymbolicLink()) throw new Error(`Source export rejects symbolic links: ${relative}`);
    if (stat.isDirectory()) {
      for (const child of (await fs.readdir(relative)).sort()) await walk(path.join(relative, child));
    } else {
      if (/^(\.env(?:\..*)?|hosts\.json|id_(?:rsa|ed25519).*)$/i.test(path.basename(relative)) || /\.(pem|key|p12|pfx|log)$/i.test(relative)) throw new Error(`Private file is not allowed in source: ${relative}`);
      files.push(relative);
    }
  }
  for (const root of roots) await walk(root);
  return files.sort();
}
