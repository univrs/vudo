#!/usr/bin/env node
// Headless oracle for the Principle 1 room (DOL Spirit): a form holds
// while everything in it changes.
//
//   node demos/principle-one/run.mjs [visitors]     default: 6 random visitors per world

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkVendored } from '../_shared/vendor-check.mjs';
import { sha256, hex } from '../_shared/sha256.js';
import { events, press, replay, world } from './room.js';

const at = (/** @type {string} */ f) => new URL(f, import.meta.url);
const golden = JSON.parse(readFileSync(at('vendor/golden.json'), 'utf8'));
const bytes = new Uint8Array(readFileSync(at(`vendor/${golden.wasm}`)));
const KEY = { nudge: 0x2c, gather: 0x0a, rho: 0x15, hair: 0x0b, left: 0x50 };
const visitors = Number(process.argv[2] ?? 6), TICKS = 3000;

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(46)} ${detail}`);
};

// Drift: the DOL source against univrs-dol, the wasm against its pin, and the
// goldens `vudo test` reads against the ones used here.
const vendored = checkVendored(fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, ''));
if (!vendored.dolFound) console.log(`SKIP  source drift: no univrs-dol checkout at ${vendored.dolDir}`);
for (const r of vendored.rows) check(`drift ${r.file}`, r.ok, r.detail);
const wasmSha = hex(sha256(bytes));
check(`drift vendor/${golden.wasm}`, wasmSha === golden.wasm_sha256, `sha256 ${wasmSha}`);
check('the wasm was built from the vendored source', hex(sha256(readFileSync(at(`vendor/${golden.source}`)))) === golden.source_sha256, golden.source);
const toml = readFileSync(at('vudo.toml'), 'utf8');
check('vudo.toml has the same goldens', golden.sessions.every((/** @type {any} */ s) => toml.includes(`name = "${s.name}"`) && toml.includes(s.state_hash)));

// Every session the VUDO VM ran ends in the same state here.
const scriptOf = (/** @type {any} */ s) => JSON.parse(readFileSync(at(s.script), 'utf8'));
for (const s of golden.sessions) {
  if (s.script) {
    const r = await replay(bytes, scriptOf(s));
    check(`${s.name} reaches the VUDO VM hash`, r.tick === s.tick && r.hash === s.state_hash, `${r.hash.slice(0, 16)} @ ${r.tick}`);
  } else {
    const { run } = await world(bytes);
    while (run.worldTick() < s.tick) run.tick();
    check(`${s.name} reaches the VUDO VM hash`, run.stateHash() === s.state_hash, `${run.stateHash().slice(0, 16)} @ ${s.tick}`);
    run.dispose();
  }
}
const main = golden.sessions[0], script = scriptOf(main);
const plain = await replay(bytes, script);
check('drawing denied: same hash', (await replay(bytes, script, { render: 'denied' })).hash === main.state_hash);
check('turning the room does not change it', (await replay(bytes, script, { extra: KEY.left })).hash === main.state_hash);
check('one more nudge changes it', (await replay(bytes, script, { extra: KEY.nudge })).hash !== main.state_hash);
// Rules are numbered in byte order of their names: 0 change goes on, 1 the
// form holds, 2 lights stay distinct, 3 same start, same path.
const first = [0, 1, 2, 3].map((i) => plain.events.find((e) => e[2] === i)?.[0] ?? null);
check('the session breaks the rules it should', JSON.stringify(first) === '[4121,4770,4980,null]', 'calmed at 3600: at rest 4121, form gone 4770, first two lights one 4980');
{
  const { run } = await world(bytes);
  const seen = new Set(), n = 20_000;
  for (let t = 0; t < n; t++) {
    run.tick();
    const x = /** @type {any} */ (run.exports);
    seen.add(hex(new Uint8Array(x.memory.buffer, x.state_bytes_ptr() + 144, 24)));
  }
  check('light 0 never returns to a point', seen.size === n, `${seen.size} points in ${n} ticks`);
  run.dispose();
}

/** Worlds in which each rule broke. @param {boolean} calmed whether rho drops from 28 to 4 */
async function crowd(calmed) {
  const broke = [0, 0, 0, 0];
  for (let v = 1; v <= visitors; v++) {
    let r = v * 2654435761 >>> 0;
    const rnd = () => (r = (Math.imul(r ^ r >>> 15, 2246822507) + 1013904223) >>> 0) / 2 ** 32;
    const { run, host, clock } = await world(bytes);
    const eager = 0.001 + rnd() * 0.05;
    for (let t = 0; t < TICKS; t++) {
      clock.advance(16_667);
      if (rnd() < eager) press(host, KEY.nudge);
      if (rnd() < 0.002) press(host, KEY.gather);
      if (rnd() < 0.0005) press(host, KEY.hair);
      if (calmed && t === 600) press(host, KEY.rho);
      run.frame();
    }
    const seen = new Set(events(run).filter((e) => e[1] === 0x8001).map((e) => e[2]));
    for (const i of seen) broke[i]++;
    run.dispose();
  }
  return broke;
}
const awake = await crowd(false), calm = await crowd(true);
check('awake, the form always holds', awake[1] === 0 && awake[0] === 0, `0 of ${visitors} worlds`);
check('calmed, it is always lost and recorded', calm[1] === visitors && calm[0] === visitors, `${calm[1]} of ${visitors} worlds`);
check('the same start always gives the same path', awake[3] + calm[3] === 0, `0 of ${visitors * 2} worlds broke it`);

const passed = checks.filter((c) => c.ok).length;
const ok = passed === checks.length;
writeFileSync(at('last-run.json'), JSON.stringify({ runner: 'demos/principle-one/run.mjs', ok, node: process.version, passed, total: checks.length, wasm: { sha256: wasmSha, bytes: bytes.length }, golden: { tick: main.tick, expected: main.state_hash, actual: plain.hash }, checks }, null, 2) + '\n');
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(ok ? 0 : 1);
