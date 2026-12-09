import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { projectRoot, verifyGlibBackport, archiveSha256 } from '../scripts/glib-backport.mjs';

test('glib exception requires the exact fix and keeps registry coverage for future advisories', async () => {
  const projection = await verifyGlibBackport();
  assert(projection.includes(`name = "glib"\nversion = "0.18.5"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${archiveSha256}"`));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-glib-check-'));
  try {
    for (const relative of ['src-tauri/vendor/glib', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'licenses/sources/glib-0.18.5.crate']) {
      await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await fs.cp(path.join(projectRoot, relative), path.join(root, relative), { recursive: true });
    }
    const source = path.join(root, 'src-tauri/vendor/glib/src/variant_iter.rs');
    const fixed = await fs.readFile(source, 'utf8');
    await fs.writeFile(source, fixed.replace('&mut p,', '&p,'));
    await assert.rejects(verifyGlibBackport(root), /Unexpected glib source change/);
    await fs.writeFile(source, fixed);

    const manifest = path.join(root, 'src-tauri/Cargo.toml');
    const cargo = await fs.readFile(manifest, 'utf8');
    await fs.writeFile(manifest, cargo.replace('glib = { path = "vendor/glib" }', ''));
    await assert.rejects(verifyGlibBackport(root), /glib path patch must be enabled/);
    await fs.writeFile(manifest, cargo);

    // A registry reversion would restore vulnerable code even if vendor/ stayed fixed.
    await fs.writeFile(path.join(root, 'src-tauri/Cargo.lock'), projection);
    await assert.rejects(verifyGlibBackport(root), /verified path dependency/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
