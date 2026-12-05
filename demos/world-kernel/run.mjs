#!/usr/bin/env node
// Headless determinism check: the Track A kernel compiled to
// wasm32-unknown-unknown (world_kernel.wasm) must reproduce every committed
// native golden hash (RFC 0.2.2 §21, Appendix A). Exits non-zero on any
// mismatch or drift. Writes last-run.json for the demos catalog.
//
//   node demos/world-kernel/run.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorldKernel, SCENARIO, conformance } from './kernel.js';
import { checkVendored } from '../_shared/vendor-check.mjs';
import { sha256, hex } from '../_shared/sha256.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (/** @type {string} */ p) => readFileSync(join(here, p), 'utf8').trim();

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(34)} ${detail}`);
};

// 1. Vendored goldens have not drifted from the lock / univrs-dol.
const drift = checkVendored(here);
for (const r of drift.rows) check(`drift ${r.file}`, r.ok, r.detail);
if (!drift.dolFound) console.log(`SKIP  univrs-dol not found at ${drift.dolDir}; source drift unchecked`);

// 2. Golden hashes on the WASM build.
const wasm = readFileSync(join(here, 'world_kernel.wasm'));
const wasmSha = hex(sha256(wasm));
console.log(`world_kernel.wasm sha256 ${wasmSha} (${wasm.length} bytes)`);
const k = await WorldKernel.load(wasm);
const golden = {
  manifest_world_id: read('vendor/world_hash/manifest_world_id.hex'),
  empty_world: read('vendor/world_hash/empty_world.hex'),
  ten_thousand_ticks: read('vendor/world_hash/ten_thousand_ticks.hex'),
  small_world: read('vendor/world_hash/small_world.hex'),
  small_world_snapshot: read('vendor/world_snapshot/small_world.hex'),
};
const t0 = performance.now();
const rows = conformance(k, golden);
const ms = performance.now() - t0;
for (const r of rows) {
  check(`golden ${r.name}`, r.match, r.match ? r.actual.slice(0, 64) : `got ${r.actual.slice(0, 64)} want ${r.golden.slice(0, 64)}`);
}

// 3. Appendix A milestone on WASM: init -> one input -> one committed tick
//    -> snapshot -> restore (same hash) -> 1-bit flip rejected.
k.init(SCENARIO.APPENDIX_A);
const h0 = k.stateHash();
const t1 = k.tick(1);
check('appendix_a one committed tick', t1.committed === 1 && k.tickCount() === 1, `tick ${k.tickCount()} hash ${k.stateHash()}`);
const h1 = k.stateHash();
check('appendix_a tick changes hash', h1 !== h0, `tick0 ${h0.slice(0, 16)} tick1 ${h1.slice(0, 16)}`);
const snap = k.snapshot();
const back = k.restore(snap);
check('appendix_a restore same hash', back.ok && k.stateHash() === h1, back.ok ? `${snap.length}-byte snapshot restored` : `${back.error}`);
let rejected = 0;
const positions = [0, 4, 168, snap.length - 33, snap.length - 1];
for (const at of positions) {
  const bad = snap.slice();
  bad[at] ^= 1;
  const r = k.restore(bad);
  if (!r.ok && k.stateHash() === h1) rejected++;
  else console.log(`  bit flip at ${at} accepted or changed state`);
}
check('appendix_a 1-bit flips rejected', rejected === positions.length, `${rejected}/${positions.length} flips rejected, state unchanged`);
const flip = snap.slice();
flip[snap.length - 1] ^= 1;
check('appendix_a flip in hash -> error', k.restore(flip).error?.includes('HashMismatch') ?? false, k.restore(flip).error ?? '');

// 4. Snapshot round trip of the 10k-tick world on WASM.
k.init(SCENARIO.CONFORMANCE);
k.tick(10_000);
const s10k = k.snapshot();
const h10k = k.stateHash();
k.init(SCENARIO.CONFORMANCE);
const rr = k.restore(s10k);
check('10k snapshot restores to golden', rr.ok && k.stateHash() === golden.ten_thousand_ticks && h10k === golden.ten_thousand_ticks,
  rr.ok ? `restored ${s10k.length} bytes` : `${rr.error}`);

const failed = checks.filter((c) => !c.ok);
const result = {
  runner: 'demos/world-kernel/run.mjs',
  target: 'wasm32-unknown-unknown (Track A kernel via shim)',
  wasm_sha256: wasmSha,
  node: process.version,
  golden_ms: Math.round(ms),
  passed: checks.length - failed.length,
  total: checks.length,
  ok: failed.length === 0,
  checks,
  golden: rows,
};
writeFileSync(join(here, 'last-run.json'), JSON.stringify(result, null, 2) + '\n');
console.log(`\n${result.passed}/${result.total} checks passed (${result.golden_ms} ms for goldens on WASM)`);
if (failed.length) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '));
  process.exit(1);
}
