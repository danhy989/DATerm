# Open-source preparation review

Review date: 2026-10-31. Scope: the standalone DATerm source export, its locked dependencies and locally built macOS app. This is a code/configuration review and automated scan, not an independent penetration test or a legal opinion.

The app now supports per-host SSH key or password authentication. Password connections now have an askpass login dialog with optional OS-vault storage; only recognized password prompts may reuse a credential once per connection. OTP responses are not saved. Existing hosts default to SSH key authentication. A macOS/Linux SFTP pane now reads structured SFTP v3 directory data through a per-tab OpenSSH master socket and reuses that login for pane transfers. The original review results below predate these additions. Version 0.4.0 also adds synchronized versioning, native-vault support and automatic multi-platform release jobs. Native Keychain round-trip, credential-helper IPC and platform builds are validated separately; see the completion report for actual results.

## Application changes

- Removed all organization-specific sample cards, defaults, placeholders and test fixtures.
- New host forms leave name, group, address, account, key and notes empty. Port defaults to the standard SSH port, 22.
- No automatic migration/import from another application's host store. Existing DATerm user data is not bundled, exported or deleted.
- Tests use reserved example domains, documentation IP addresses and synthetic values.
- Generic bundle identifier, MIT metadata, third-party notices and standalone CI, release and security workflows.
- Source exports use an explicit file allowlist and reject symlinks/private filenames. No parent-project files or Git history are included. App files had no commits in the containing repository when reviewed.
- Executable lookup rejects relative PATH candidates, avoiding implicit lookup in the current working directory.

## License review

Original DATerm code and icon use MIT, copyright DATerm contributors. Third-party assets retain their original copyright notices. MIT allows commercial use/modification/distribution subject to retaining its notice: [license overview](https://choosealicense.com/licenses/mit/).

The Cargo graph includes permissive licenses such as MIT, Apache-2.0, BSD, ISC, Zlib, Boost and Unicode, plus five MPL-2.0 dependencies: `cssparser`, `cssparser-macros`, `dtoa-short`, `option-ext` and `selectors`. Some are build dependencies. They are not relicensed as MIT. `THIRD_PARTY_NOTICES.txt` includes original notices; `licenses/sources/` supplies their exact unmodified crate sources, checked against Cargo.lock. See the [Mozilla MPL FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/) for covered-file source obligations. Dual-licensed crates containing a GPL/LGPL option also offer a permissive alternative; the GPL/LGPL alternative is not required for this distribution.

`DEPENDENCIES.json` records versions/license expressions and lockfile hashes. Its conservative Rust inventory includes target-specific/build-only crates. The npm inventory covers installed packages; other-platform optional Tauri CLI executables are build tools, not redistributed runtime code. OS webviews and OpenSSH remain external prerequisites. Recheck terms if installers later bundle additional native components. Binary resources include the MIT license, notices, inventory and MPL source archives.

## Security findings

Review the final scan/validation results alongside this file. No real keys, passwords or host configuration are intentionally included. The rejected-private-key fixture contains only a BEGIN marker, without key material. Do not confuse synthetic fixtures or upstream copyright names with credentials.

Gitleaks matched xterm.js minified export assignments (`FourKeyMap` and `SequencerByKey`) as generic API keys, including the same `SequencerByKey` export bundled in the search addon. They are JavaScript identifiers, not secrets. The vendored terminal files match the locked npm packages byte-for-byte. `.gitleaks.toml` allows only the reviewed literal assignments for that rule in those specific files; it does not exclude the vendor directory. Regression checks verify all seven vendored assets/notices against the installed upstream packages.

Manual review covered IPC, host validation, OpenSSH argv construction, SFTP quoting, public-key viewing, storage permissions, CSP and terminal rendering. Host text uses DOM text nodes; terminal bytes are handed to xterm. Private keys are delegated to OpenSSH and not serialized in host configuration. No analytics, outbound HTTP API or hardcoded account credentials are configured. Local host JSON remains unencrypted and can contain sensitive addresses/notes supplied by users; this is documented in SECURITY.md.

### Patched dependency and remaining maintenance warning

The 2026-11-02 review used the RustSec database with 1,395 advisories, commit `2295466c4e9df26647fd67d8fa1c705ac2fc7f81`, updated 2026-10-30:

1. **RUSTSEC-2024-0429 / glib 0.18.5 (fixed by downstream backport):** the Linux Tauri → GTK3 chain still requires glib 0.18. DATerm now vendors the exact published 0.18.5 crate and applies the two-line [upstream fix](https://github.com/gtk-rs/gtk-rs-core/pull/1343): the `VariantStrIter::impl_get` out-pointer is mutable and passed as `&mut p`. The original crate archive, MIT license, copyright, and full patched source are included. See [provenance and removal instructions](src-tauri/vendor/README.md). `scripts/verify-glib-patch.mjs` verifies the archive checksum, every source byte, the Cargo patch, and lockfile resolution. CI runs all affected iterator entry points with optimizations. [RustSec advisory](https://rustsec.org/advisories/RUSTSEC-2024-0429.html).
2. **RUSTSEC-2024-0370 / proc-macro-error 1.0.4 (unmaintained):** transitively used by GTK3/glib build macros. [RustSec advisory](https://rustsec.org/advisories/RUSTSEC-2024-0370.html). Track the upstream dependency replacement; this is a maintenance warning rather than a detected embedded secret.

These dependencies are not selected for the macOS app, but remain in the
all-platform lockfile. The security workflow runs `scripts/audit-rust.mjs`, which
verifies the backport before excepting only RUSTSEC-2024-0429. It restores registry
metadata in a temporary audit-only lockfile so future glib advisories are checked
even though Cargo uses a local path dependency. New vulnerabilities and unsoundness
warnings still block CI; the unmaintained build-dependency warning remains visible.
There is no blanket advisory ignore or continue-on-error setting.

## Validation and publishing boundary

Local checks include JavaScript and Rust tests, Clippy, npm audit, cargo-audit and Gitleaks on the staged source export (including nested MPL source archives). See the completion report for actual results. Windows/Linux execution and installers still require their own runner/device tests. The macOS build is only ad-hoc signed, not notarized.

Initial release validation: 9 JavaScript tests and 11 Rust tests passed; Clippy passed with warnings denied; npm audit reported zero vulnerabilities; Gitleaks 8.30.1 reported zero findings after the reviewed literal xterm exceptions. The original cargo-audit result retained both warnings; the glib backport and updated audit procedure above supersede that result. The rebuilt macOS app opened with zero connections and empty account/key fields; the release executable does not contain the previous builder-home path or removed branding/sample strings. Release compilation remaps source paths when no custom Rust flags override it. The source archive has per-file SHA-256 checksums and no Git history. These checks do not guarantee the absence of every possible secret or vulnerability.

Publish the freshly exported source in a new repository. Do not upload local app data, `.build`, toolchains, `node_modules`, `target`, a containing workspace, previous source/binary archives or their Git histories. This review applies to the new source package; it does not certify unrelated projects or old artifacts. Before publishing releases, maintainers must configure the GitHub settings listed under "Release pipeline" in SECURITY.md, including a private vulnerability-reporting channel.

Release pipeline review (2026-12-09): the workflows were rewritten for a public repository. Releases run only for `v*` tags on the default branch, the signing key and update-repository token are read only by jobs that name the `release` environment (which must have required reviewers), third-party actions are pinned to commit SHAs, nothing commits or pushes to the repository, and the former private-repository gate is replaced by a tag gate. `tests/workflows.test.mjs` and `tests/releases.test.mjs` cover these rules. The workflows were validated statically (YAML syntax, structure and the policy tests) and have not yet run on GitHub; the maintainers must confirm the first run and the repository, environment and ruleset settings described in SECURITY.md.
