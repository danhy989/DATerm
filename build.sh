#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
task_root="$PWD"
if [ -x .build/cargo/bin/cargo ]; then
  export RUSTUP_HOME="$task_root/.build/rustup"
  export CARGO_HOME="$task_root/.build/cargo"
  export PATH="$task_root/.build/cargo/bin:$PATH"
fi
if [ "$(uname -s)" = Darwin ]; then
  export DEVELOPER_DIR="${DATERM_DEVELOPER_DIR:-/Library/Developer/CommandLineTools}"
  export SDKROOT="$(/usr/bin/xcrun --sdk macosx --show-sdk-path)"
fi
# Avoid embedding the builder's home/project paths in release diagnostics.
if [ -z "${RUSTFLAGS:-}" ] && [ -z "${CARGO_ENCODED_RUSTFLAGS:-}" ]; then
  export CARGO_ENCODED_RUSTFLAGS="$(printf '%s\037%s' "--remap-path-prefix=$task_root=DATerm" "--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=cargo")"
fi
if [ ! -d node_modules ]; then npm ci; fi
npm run build -- "$@"
if [ "$(uname -s)" = Darwin ] && [ -d src-tauri/target/release/bundle/macos/DATerm.app ]; then
  codesign --force --deep --sign - src-tauri/target/release/bundle/macos/DATerm.app
  codesign --verify --deep --strict src-tauri/target/release/bundle/macos/DATerm.app
fi
