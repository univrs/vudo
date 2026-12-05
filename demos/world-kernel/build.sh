#!/usr/bin/env bash
# Rebuilds world_kernel.wasm from the Track A kernel via the C-ABI shim.
#
# Assumes univrs-dol is checked out as a sibling of this repo
# (../../../univrs-dol relative to this directory), on a branch that has
# worlds/kernel (feat/world-kernel-v1 or later). The built .wasm is
# committed so the demo serves without a build.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/shim"
rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/world_kernel_wasm_shim.wasm "$here/world_kernel.wasm"
sha256sum "$here/world_kernel.wasm"
