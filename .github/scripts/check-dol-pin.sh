#!/usr/bin/env bash
# Fails when the dol version locked in Cargo.lock is older than the newest
# dol release on crates.io (directive review 2026-12-20, next item 5).
#   check-dol-pin.sh <path/to/Cargo.lock> [newest-version]
# The second argument skips the crates.io lookup (used to test the script).
set -euo pipefail
lock=$1
locked=$(awk '/^name = "dol"$/{f=1;next} f&&/^version = /{gsub(/"/,"",$3);print $3;exit}' "$lock")
newest=${2:-$(curl -fsS -A "univrs-pin-check (github.com/univrs)" https://crates.io/api/v1/crates/dol \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["crate"]["max_stable_version"])')}
if [ -z "$locked" ]; then echo "no dol package in $lock"; exit 1; fi
oldest=$(printf '%s\n%s\n' "$locked" "$newest" | sort -V | head -1)
if [ "$locked" != "$newest" ] && [ "$oldest" = "$locked" ]; then
  echo "::error file=$lock::dol $locked is locked, but dol $newest is on crates.io. Bump the pin and rerun the tests."
  exit 1
fi
echo "dol $locked is locked; newest on crates.io is $newest"
