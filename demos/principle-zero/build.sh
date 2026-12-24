#!/usr/bin/env bash
# vendor/zero_change.dol -> vendor/principle_zero.wasm, with DOL 0.9.0. `vudo build` still
# carries DOL 0.8.5, which has no rule checks.
#   DOL=/path/to/dol ./build.sh
set -euo pipefail
cd "$(dirname "$0")"
"${DOL:-dol}" compile --deny-fallback vendor/zero_change.dol -o vendor/principle_zero.wasm
sha256sum vendor/*   # update source_sha256 and wasm_sha256 in vendor/golden.json if these change
