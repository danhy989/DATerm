import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('release versions preserve an explicit increment, then advance after a published tag', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-version-'));
  const env = { ...process.env, ...(process.platform === 'darwin' ? { DEVELOPER_DIR: '/Library/Developer/CommandLineTools' } : {}), GITHUB_REF_TYPE: 'branch' };
  try {
    for (const file of ['scripts/version.mjs', 'package.json', 'package-lock.json', 'DEPENDENCIES.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json']) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.copyFile(new URL(`../${file}`, import.meta.url), path.join(root, file));
    }
    const git = args => execFileSync('git', args, { cwd: root, env, stdio: 'pipe' });
    git(['init']); git(['add', '.']); git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Fixture']);
    const run = (...args) => execFileSync(process.execPath, [path.join(root, 'scripts/version.mjs'), ...args], { env, encoding: 'utf8', stdio: 'pipe' }).trim();
    const current = run('--check');
    assert.equal(run('--auto'), current, 'first release preserves the selected version');
    git(['tag', `v${current}`]);
    const [major, minor, patch] = current.split('.').map(Number);
    assert.equal(run('--auto'), `${major}.${minor}.${patch + 1}`);
    assert.equal(run('--auto'), `${major}.${minor}.${patch + 1}`, 'an unreleased increment is preserved');
    assert.equal(run('minor'), `${major}.${minor + 1}.0`);
    assert.equal(run('--check'), `${major}.${minor + 1}.0`);
    assert.throws(() => execFileSync(process.execPath, [path.join(root, 'scripts/version.mjs'), '--check'], { env: { ...env, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.0.0' }, stdio: 'pipe' }), 'mismatched release tags must fail');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
