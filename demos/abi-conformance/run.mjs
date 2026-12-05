#!/usr/bin/env node
// Headless §21.4 ABI conformance for the browser vudo_world_v1 host: the
// same code the page runs, under Node. Exits non-zero on any failure.
// This is the browser half of §21.4 item 9 and the test oracle.
//
//   node demos/abi-conformance/run.mjs [--verbose]

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAll, ITEMS } from './conformance.js';
import { parseAbiToml, allGuestWats } from '../_shared/abi-toml.js';
import { checkVendored } from '../_shared/vendor-check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const verbose = process.argv.includes('--verbose');
let failures = 0;
const line = (/** @type {boolean} */ ok, /** @type {string} */ s) => {
  if (!ok) failures++;
  if (!ok || verbose) console.log(`${ok ? 'PASS' : 'FAIL'}  ${s}`);
};

// Drift: vendored fixtures.json / ABI TOML vs lock and univrs-dol.
const drift = checkVendored(here);
for (const r of drift.rows) line(r.ok, `drift ${r.file}: ${r.detail}`);
console.log(`drift: ${drift.rows.filter((r) => r.ok).length}/${drift.rows.length} ok${drift.dolFound ? '' : ` (univrs-dol not found at ${drift.dolDir}; source drift unchecked)`}`);

const tomlText = readFileSync(join(here, 'vendor/vudo-world-v1.toml'), 'utf8');
const abi = parseAbiToml(tomlText);
const fixtures = JSON.parse(readFileSync(join(here, 'vendor/fixtures.json'), 'utf8'));

// Guests: committed .wat must equal what the generator makes from the TOML.
const names = JSON.parse(readFileSync(join(here, 'guests/index.json'), 'utf8'));
const wats = allGuestWats(abi.world_v1.functions);
/** @type {Record<string, Uint8Array>} */
const guests = {};
let watDrift = 0;
for (const n of names) {
  if (readFileSync(join(here, `guests/${n}.wat`), 'utf8') !== wats[n]) { watDrift++; line(false, `guest ${n}.wat differs from TOML-generated WAT (run build-guests.mjs)`); }
  guests[n] = new Uint8Array(readFileSync(join(here, `guests/${n}.wasm`)));
}
line(names.length === Object.keys(wats).length, `guests: ${names.length} committed, ${Object.keys(wats).length} generated, ${watDrift} drifted`);

const t0 = performance.now();
const { fixtures: fr, checks } = await runAll({ fixtures, abi, guests });
const ms = Math.round(performance.now() - t0);
for (const c of checks) line(c.ok, `[${c.item}] ${c.kind.padEnd(7)} ${c.id}: ${c.detail}`);

const fixturePass = fr.filter((r) => r.ok).length;
console.log(`\n§21.4 item summary (browser host, Node ${process.version}):`);
/** @type {Record<number, {pass:number,total:number}>} */
const per = {};
for (const c of checks) {
  per[c.item] ??= { pass: 0, total: 0 };
  per[c.item].total++;
  if (c.ok) per[c.item].pass++;
}
for (const [k, t] of Object.entries(ITEMS)) {
  const p = per[Number(k)] ?? { pass: 0, total: 0 };
  console.log(`  ${p.pass === p.total && p.total > 0 ? 'PASS' : 'FAIL'}  ${String(k).padStart(2)}. ${t.padEnd(72)} ${p.pass}/${p.total}`);
}
console.log(`\nfixtures: ${fixturePass}/${fr.length} pass; checks: ${checks.filter((c) => c.ok).length}/${checks.length} pass (${ms} ms)`);

const result = {
  runner: 'demos/abi-conformance/run.mjs',
  host: 'demos/_shared/vudo-host.js',
  node: process.version,
  fixtures_passed: fixturePass,
  fixtures_total: fr.length,
  checks_passed: checks.filter((c) => c.ok).length,
  checks_total: checks.length,
  drift_ok: drift.rows.every((r) => r.ok) && watDrift === 0,
  ok: failures === 0,
  items: per,
};
writeFileSync(join(here, 'last-run.json'), JSON.stringify(result, null, 2) + '\n');
if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
