#!/usr/bin/env bash
# vendor/orrery_choir.dol -> vendor/orrery_choir.wasm. The source uses the
# worlds/lib music libraries, so it is compiled in place in a univrs-dol
# checkout at vendor.lock.json's source_commit (or later):
#   DOL=/path/to/dol UNIVRS_DOL_DIR=/path/to/univrs-dol ./build.sh
set -euo pipefail
cd "$(dirname "$0")"
DOL_DIR="${UNIVRS_DOL_DIR:-../../../univrs-dol}"
cmp vendor/orrery_choir.dol "$DOL_DIR/worlds/apps/orrery_choir.dol"
"${DOL:-dol}" compile --deny-fallback "$DOL_DIR/worlds/apps/orrery_choir.dol" -o vendor/orrery_choir.wasm
sha256sum vendor/*   # update source_sha256 and wasm_sha256 in vendor/golden.json if these change
