import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { advisory, projectRoot, verifyGlibBackport } from './glib-backport.mjs';

const lock = await verifyGlibBackport();
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-audit-'));
try {
  const file = path.join(temp, 'Cargo.lock');
  await fs.writeFile(file, lock);
  console.log(`Verified backport of ${advisory}; audit includes registry metadata for vendored glib.`);
  // Only this implemented fix is excepted, after verifying every vendored byte.
  // Other present/future advisories, including new glib issues, still fail.
  const args = ['audit', '--file', file, '--deny', 'unsound', '--ignore', advisory];
  const result = process.platform === 'win32'
    ? spawnSync('cargo', args, { cwd: projectRoot, stdio: 'inherit' })
    : spawnSync('bash', ['scripts/cargo-local.sh', ...args], { cwd: projectRoot, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally { await fs.rm(temp, { recursive: true, force: true }); }
