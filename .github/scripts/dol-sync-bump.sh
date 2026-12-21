#!/usr/bin/env bash
# Pin dol <version> in vudo/vudo_cli/Cargo.toml and update vudo/Cargo.lock. Used by
# .github/workflows/dol-sync.yml; the PR's CI then runs every test.
#   .github/scripts/dol-sync-bump.sh 0.8.6
set -euo pipefail
v=$1
cd "$(dirname "$0")/../.."
sed -i -E "s/^dol = \{ version = \"[0-9.]+\"/dol = { version = \"$v\"/" vudo/vudo_cli/Cargo.toml
grep -q "^dol = { version = \"$v\"" vudo/vudo_cli/Cargo.toml || { echo "could not pin dol in vudo/vudo_cli/Cargo.toml" >&2; exit 1; }
(cd "$(dirname vudo/Cargo.lock)" && cargo update -p dol --precise "$v")
