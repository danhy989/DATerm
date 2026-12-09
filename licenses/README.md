# Third-party source and notices

`../THIRD_PARTY_NOTICES.txt` contains upstream license/copyright texts for locked dependencies, including build-time and target-specific Rust crates. `../DEPENDENCIES.json` records names, versions, license expressions and upstream repositories without local filesystem paths.

`sources/*.crate` are exact, **unmodified** crates.io source archives for MPL-2.0 packages in the lockfile. Extract one with `tar -xzf sources/PACKAGE-VERSION.crate`. Each SHA-256 is checked against `src-tauri/Cargo.lock`. Keep these sources and notices with redistributed binaries and make them available to recipients; modifications to MPL-covered files retain MPL obligations. DATerm's original code remains MIT.

Regenerate with `npm ci` then `npm run licenses`. Missing license files are fetched from the exact upstream VCS commit. Optional npm CLI binaries for other platforms are build tools, not bundled runtime code. Vendored xterm.js assets keep their MIT notices under `src/vendor/`.

Two legacy winapi GNU support crates omit license/VCS metadata; their shared project notices come from the locked winapi crate. The optional native npm CLI shares notices with the identically versioned CLI package. These exceptions are recorded in the inventory. The selectors source header references MPL-2.0; its full standard text comes from Mozilla's versioned license URL.

OpenSSH and OS webviews/system libraries are external prerequisites, not copied into this source archive. Recheck redistribution terms if a future installer bundles them.
