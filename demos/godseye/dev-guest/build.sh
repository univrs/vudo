#!/usr/bin/env bash
# Builds orrery-dev.wasm, the DEV STAND-IN guest for demos/godseye.
#   ./build.sh          build and overwrite orrery-dev.wasm
#   ./build.sh --check  rebuild and fail if the result differs
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"
export RUSTFLAGS="--remap-path-prefix=$here=/orrery-dev --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
export CARGO_TARGET_DIR="$here/target"
cargo build --release --target wasm32-unknown-unknown --quiet
out="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/orrery_dev.wasm"
if [ "${1:-}" = "--check" ]; then
  cmp -s "$out" orrery-dev.wasm || { echo "orrery-dev.wasm drift: run ./build.sh and commit" >&2; exit 1; }
  echo "orrery-dev.wasm up to date"
else
  cp "$out" orrery-dev.wasm
  sha256sum orrery-dev.wasm
fi
