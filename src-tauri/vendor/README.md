# glib 0.18.5 security backport

Tauri 2's GTK3 stack requires glib 0.18. DATerm vendors the exact published
glib 0.18.5 source and backports the two-line fix for RUSTSEC-2024-0429:
`VariantStrIter::impl_get` now declares its out-pointer mutable and passes
`&mut p` to `g_variant_get_child`.

- Original crate: https://static.crates.io/crates/glib/glib-0.18.5.crate
- Archive: `licenses/sources/glib-0.18.5.crate` (relative to repository root)
- SHA-256: `233daaf6e83ae6a12a52055f568f9d7cf4671dabb78ff9560ab6da230ce00ee5`
- Upstream source revision: `42b9caf98e03ded086362d9653ca58fe94dc8658`
- Upstream fix: https://github.com/gtk-rs/gtk-rs-core/pull/1343
- Fix commit: `b5a4071e439bef2b5eea76c3aa25e5ae84839e34`
- Advisory: https://rustsec.org/advisories/RUSTSEC-2024-0429.html

All files, including copyright/license notices and upstream tests, are unchanged
except those two lines in `glib/src/variant_iter.rs`. No version number is
changed to claim an upstream release. The backport preserves the glib 0.18 API.

`node scripts/verify-glib-patch.mjs` checks the upstream archive checksum, every
vendored file, the Cargo patch, and the resolved lockfile. `scripts/audit-rust.mjs`
requires that check, then audits a temporary registry projection of the lockfile
so cargo-audit continues checking glib against future advisories. Only the
already-fixed RUSTSEC-2024-0429 is excepted for this verified source. All other
vulnerabilities and unsoundness warnings remain blocking; maintenance warnings
remain visible. CI also exercises all affected iterator entry points in release
mode via the `daterm-glib-backport-tests` workspace member.

Remove the backport, verifier, audit exception, and test member together when a
compatible Tauri/GTK dependency update selects a patched upstream glib release.
