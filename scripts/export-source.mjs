import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sourceFiles } from './source-files.mjs';
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const files = await sourceFiles();
const staging = '.build/source-export';
await fs.rm(staging, { recursive: true, force: true });
const manifest = [];
for (const relative of files) {
  const dest = path.join(staging, 'DATerm', relative);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(relative, dest);
  await fs.chmod(dest, /\.sh$/.test(relative) ? 0o755 : 0o644);
  manifest.push(`${createHash('sha256').update(await fs.readFile(dest)).digest('hex')}  ${relative.replaceAll(path.sep, '/')}`);
}
await fs.writeFile(path.join(staging, 'DATerm/SOURCE_MANIFEST.sha256'), manifest.join('\n') + '\n');
await fs.mkdir('dist', { recursive: true });
const { version } = JSON.parse(await fs.readFile('package.json', 'utf8'));
const archive = `dist/DATerm-${version}-source.tar.gz`;
const ownerFlags = process.platform === 'linux'
  ? ['--owner=0', '--group=0', '--numeric-owner']
  : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root'];
const result = spawnSync('tar', ['--format=ustar', ...ownerFlags, '-czf', path.resolve(archive), '-C', staging, 'DATerm'], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } });
if (result.status !== 0) throw new Error('Source archive failed');
console.log(`Exported ${files.length} source files to ${archive}. No Git history, local configuration or build artifacts included.`);
