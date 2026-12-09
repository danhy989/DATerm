import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const projectRoot = fileURLToPath(new URL('..', import.meta.url));
export const advisory = 'RUSTSEC-2024-0429';
export const archiveSha256 = '233daaf6e83ae6a12a52055f568f9d7cf4671dabb78ff9560ab6da230ce00ee5';
const registry = 'registry+https://github.com/rust-lang/crates.io-index';
const original = `            let p: *mut libc::c_char = std::ptr::null_mut();
            let s = b"&s\\0";
            ffi::g_variant_get_child(
                self.variant.to_glib_none().0,
                i,
                s as *const u8 as *const _,
                &p,`;
const fixed = original.replace('let p:', 'let mut p:').replace('&p,', '&mut p,');

async function files(root, relative = '') {
  const result = [];
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    const name = path.posix.join(relative, entry.name);
    assert(!entry.isSymbolicLink(), `Unexpected glib symlink: ${name}`);
    if (entry.isDirectory()) result.push(...await files(root, name));
    else { assert(entry.isFile(), `Unexpected glib entry: ${name}`); result.push(name); }
  }
  return result.sort();
}

// Verify every vendored byte against the checksum-pinned registry archive,
// allowing only the exact two-line upstream fix from gtk-rs-core PR #1343.
// Return a registry projection so future glib advisories remain visible to
// cargo-audit, which otherwise skips path dependencies.
export async function verifyGlibBackport(root = projectRoot) {
  const archive = path.join(root, 'licenses/sources/glib-0.18.5.crate');
  const bytes = await fs.readFile(archive);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), archiveSha256, 'glib upstream archive checksum');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'daterm-glib-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', temp]);
    const upstream = path.join(temp, 'glib-0.18.5');
    const vendor = path.join(root, 'src-tauri/vendor/glib');
    const names = await files(upstream);
    assert.deepEqual(await files(vendor), names, 'glib vendored file list changed');
    for (const name of names) {
      let expected = await fs.readFile(path.join(upstream, name));
      if (name === 'src/variant_iter.rs') {
        const text = expected.toString('utf8');
        assert.equal(text.split(original).length, 2, 'glib upstream fix context changed');
        expected = Buffer.from(text.replace(original, fixed));
      }
      assert((await fs.readFile(path.join(vendor, name))).equals(expected), `Unexpected glib source change: ${name}`);
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }

  const manifest = await fs.readFile(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const patches = manifest.split('[patch.crates-io]')[1]?.split(/\n\[/)[0];
  assert(patches && /^glib = \{ path = "vendor\/glib" \}$/m.test(patches), 'glib path patch must be enabled');
  const lock = await fs.readFile(path.join(root, 'src-tauri/Cargo.lock'), 'utf8');
  const blocks = lock.split('[[package]]');
  const glib = blocks.filter(block => /^\nname = "glib"\n/m.test(block));
  assert.equal(glib.length, 1, 'exactly one glib dependency must be locked');
  assert(/^\nname = "glib"\nversion = "0\.18\.5"\n/.test(glib[0]), 'unexpected glib version');
  assert(!/^source =|^checksum =/m.test(glib[0]), 'glib must resolve to the verified path dependency');
  return lock.replace(glib[0], glib[0].replace('version = "0.18.5"\n',
    `version = "0.18.5"\nsource = "${registry}"\nchecksum = "${archiveSha256}"\n`));
}
