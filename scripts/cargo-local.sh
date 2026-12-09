#!/bin/bash
set -euo pipefail
task_root="$(cd "$(dirname "$0")/.." && pwd)"
if [ -x "$task_root/.build/cargo/bin/cargo" ]; then
  export RUSTUP_HOME="$task_root/.build/rustup"
  export CARGO_HOME="$task_root/.build/cargo"
  export PATH="$task_root/.build/cargo/bin:$PATH"
fi
if [ "$(uname -s)" = Darwin ]; then
  export DEVELOPER_DIR="${DATERM_DEVELOPER_DIR:-/Library/Developer/CommandLineTools}"
  export SDKROOT="$(/usr/bin/xcrun --sdk macosx --show-sdk-path)"
fi
cd "$task_root"
exec cargo "$@"
