#!/usr/bin/env node
// Single entry point for the demos gate (CI job `demos`).
//
//   node demos/test-all.mjs [--verbose]
//
// 1. `build-catalog --check`: every demos/<id>/ has a valid demo.json and an
//    existing runner, and the committed catalog.json matches the committed
//    demo.json + last-run.json files.
// 2. Runs every demo's runner (`node demos/<id>/<runner>`), with the
//    environment passed through (UNIVRS_DOL_DIR selects the univrs-dol
//    checkout for the vendor drift check). A runner's output is printed in
//    full when it fails, or always with --verbose.
// 3. Stamps `timestamp` into each last-run.json the runner rewrote and
//    regenerates catalog.json, so the working tree stays consistent.
//    Commit both after a local run.
//
// Exits non-zero on any runner failure, a missing runner or demo.json, an
// invalid demo.json, or a stale catalog.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkVendored } from './_shared/vendor-check.mjs';
import { DEMOS_DIR, CATALOG, demoDirs, loadDemo, lastRun, buildCatalog } from './build-catalog.mjs';

const verbose = process.argv.includes('--verbose');
const strict = process.env.DEMOS_STRICT_DRIFT === '1';
let failed = 0;

// 1. Catalog and metadata, against the committed state (before any runner
//    rewrites last-run.json).
const pre = buildCatalog();
const committed = existsSync(CATALOG) ? readFileSync(CATALOG, 'utf8') : null;
const catalogOk = pre.errors.length === 0 && committed === pre.text;
for (const e of pre.errors) console.error(`ERROR  ${e}`);
if (committed !== pre.text) {
  console.error(`ERROR  demos/catalog.json is ${committed === null ? 'missing' : 'stale'}: run \`node demos/build-catalog.mjs\` and commit the result`);
}
console.log(`build-catalog --check: ${catalogOk ? 'ok' : 'FAIL'}\n`);
if (!catalogOk) failed++;

// 2. Runners.
/** @type {{id:string, status:string, passed:string, ms:number, note:string}[]} */
const rows = [];
const dolDir = process.env.UNIVRS_DOL_DIR ?? '(default ../univrs-dol)';
console.log(`univrs-dol for drift checks: ${dolDir}${strict ? ' (strict: must match the checkout itself)' : ''}\n`);
for (const dir of demoDirs()) {
  const { meta, errors } = loadDemo(dir);
  if (!meta || typeof meta.runner !== 'string') {
    failed++;
    rows.push({ id: dir, status: 'MISSING', passed: '-', ms: 0, note: errors[0] ?? 'no runner' });
    continue;
  }
  const runner = join(DEMOS_DIR, dir, meta.runner);
  if (!existsSync(runner)) {
    failed++;
    rows.push({ id: dir, status: 'MISSING', passed: '-', ms: 0, note: `runner ${meta.runner} not found` });
    continue;
  }
  const lr = join(DEMOS_DIR, dir, 'last-run.json');
  const before = existsSync(lr) ? statSync(lr).mtimeMs : 0;
  const t0 = Date.now();
  console.log(`--- ${dir}: node demos/${dir}/${meta.runner}`);
  const r = spawnSync(process.execPath, [runner], { cwd: join(DEMOS_DIR, '..'), env: process.env, encoding: 'utf8', maxBuffer: 64 << 20 });
  const ms = Date.now() - t0;
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  // DEMOS_STRICT_DRIFT=1 (set in CI): a vendored file that matches univrs-dol
  // only at the lock's source_commit, not in the checkout, is drift too.
  // It also requires the checkout to exist, so drift is never silently unchecked.
  const vc = strict && existsSync(join(DEMOS_DIR, dir, 'vendor.lock.json')) ? checkVendored(join(DEMOS_DIR, dir)) : null;
  const softDrift = vc ? vc.rows.filter((x) => x.detail.startsWith('WARN')) : [];
  if (vc && !vc.dolFound) softDrift.push({ file: 'univrs-dol', ok: false, detail: `WARN no univrs-dol checkout with worlds/ at ${vc.dolDir}` });
  for (const x of softDrift) console.error(`FAIL  drift ${x.file}: ${x.detail} (strict)`);
  const ok = r.status === 0 && softDrift.length === 0;
  if (!ok || verbose) process.stdout.write(out);
  else {
    // Keep CI logs short: drift/SKIP/WARN lines and the last summary line.
    const lines = out.trimEnd().split('\n');
    for (const l of lines) if (/^(SKIP|WARN)|WARN |^drift:/.test(l)) console.log(`  ${l}`);
    console.log(`  ${lines.at(-1)}`);
  }
  /** @type {string} */
  let note = r.status === 0 ? '' : r.error ? r.error.message : `exit ${r.status ?? r.signal}`;
  if (softDrift.length || /^FAIL\s+drift /m.test(out)) {
    note = 'VENDOR DRIFT';
    console.error(
      `\nVENDOR DRIFT in demos/${dir}: a vendored file no longer matches its lock or univrs-dol (${dolDir}).\n` +
        `  Either re-vendor on purpose:  node demos/revendor.mjs ${dir} [dol-commit]   (then review the diff, rerun the runner)\n` +
        `  or fix the demo / univrs-dol so the existing vendored files are correct again.\n` +
        `  Never edit vendor.lock.json by hand to make this pass. See demos/README.md "CI and catalog".\n`,
    );
  }
  const rewrote = existsSync(lr) && statSync(lr).mtimeMs > before;
  if (rewrote) {
    const j = JSON.parse(readFileSync(lr, 'utf8'));
    j.timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    writeFileSync(lr, JSON.stringify(j, null, 2) + '\n');
  } else if (ok) {
    note = 'runner did not write last-run.json';
  }
  const l = lastRun(dir);
  const good = ok && rewrote && l.status === 'pass';
  if (!good) failed++;
  if (ok && rewrote && l.status !== 'pass') note = 'exit 0 but last-run.json ok != true';
  rows.push({ id: dir, status: good ? 'PASS' : 'FAIL', passed: l.total === null ? '-' : `${l.passed}/${l.total}`, ms, note });
}

// 3. Regenerate the catalog from the fresh last-run.json files.
const post = buildCatalog();
if (post.errors.length === 0) writeFileSync(CATALOG, post.text);

// Summary.
const w = Math.max(4, ...rows.map((r) => r.id.length));
console.log(`\n${'demo'.padEnd(w)}  status   checks     time  note`);
console.log(`${'-'.repeat(w)}  -------  --------  -----  ----`);
for (const r of rows) {
  console.log(`${r.id.padEnd(w)}  ${r.status.padEnd(7)}  ${r.passed.padStart(8)}  ${`${(r.ms / 1000).toFixed(1)}s`.padStart(5)}  ${r.note}`);
}
console.log(`${'catalog'.padEnd(w)}  ${(catalogOk ? 'PASS' : 'FAIL').padEnd(7)}  ${'-'.padStart(8)}  ${''.padStart(5)}  build-catalog --check`);
const n = rows.filter((r) => r.status === 'PASS').length;
console.log(`\n${n}/${rows.length} demos pass${catalogOk ? '' : '; catalog check FAILED'}`);
if (failed) process.exit(1);
