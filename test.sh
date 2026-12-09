#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
npm run check
bash scripts/cargo-local.sh test --locked --manifest-path src-tauri/Cargo.toml
