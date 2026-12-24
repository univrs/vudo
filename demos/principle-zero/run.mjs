#!/usr/bin/env node
// Headless oracle for the Principle 0 room (DOL Spirit): the only
// constant is natural change.
//
//   node demos/principle-zero/run.mjs [visitors]     default: 6 random visitors per world

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkVendored } from '../_shared/vendor-check.mjs';
import { sha256, hex } from '../_shared/sha256.js';
import { events, press, replay, world } from './room.js';

const at = (/** @type {string} */ f) => new URL(f, import.meta.url);
const golden = JSON.parse(readFileSync(at('vendor/golden.json'), 'utf8'));
const bytes = new Uint8Array(readFileSync(at(`vendor/${golden.wasm}`)));
const KEY = { touch: 0x2c, still: 0x16, own: 0x13, keep: 0x0e, erase: 0x1b, left: 0x50 };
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
check('one more touch changes it', (await replay(bytes, script, { extra: KEY.touch })).hash !== main.state_hash);
// Rules are numbered in byte order of their names: 0 change goes on, 1 the
// past is kept, 2 threads keep their order. 0x8005 is a refused erase.
check('the session breaks the rules it should', JSON.stringify(plain.events) === JSON.stringify([[480, 0x8005, 1], [658, 0x8001, 0], [1200, 0x8001, 1]]), 'refused at 480, change owed at 658, past erased at 1200');

/** Worlds in which each rule broke. @param {boolean} enforced whether the world refuses to erase its past */
async function crowd(enforced) {
  const broke = [0, 0, 0];
  for (let v = 1; v <= visitors; v++) {
    let r = v * 2654435761 >>> 0;
    const rnd = () => (r = (Math.imul(r ^ r >>> 15, 2246822507) + 1013904223) >>> 0) / 2 ** 32;
    const { run, host, clock } = await world(bytes);
    const eager = 0.005 + rnd() * 0.3;
    if (!enforced) press(host, KEY.keep);
    for (let t = 0; t < TICKS; t++) {
      clock.advance(16_667);
      if (rnd() < eager) press(host, KEY.touch);
      if (rnd() < 0.002) press(host, KEY.own);
      if (rnd() < 0.001 || t === 900) press(host, KEY.still);
      if (rnd() < 0.002 || t === 1500) press(host, KEY.erase);
      run.frame();
    }
    const seen = new Set(events(run).filter((e) => e[1] === 0x8001).map((e) => e[2]));
    for (const i of seen) broke[i]++;
    run.dispose();
  }
  return broke;
}
const on = await crowd(true), off = await crowd(false);
check('no visitor makes the threads cross', on[2] + off[2] === 0, `0 of ${visitors * 2} worlds`);
check('enforced, the past is always kept', on[1] === 0, `0 of ${visitors} worlds`);
check('not enforced, erasing it is recorded', off[1] === visitors, `${off[1]} of ${visitors} worlds`);
check('holding it still is always recorded', on[0] === visitors && off[0] === visitors, `${on[0] + off[0]} of ${visitors * 2} worlds`);

const passed = checks.filter((c) => c.ok).length;
const ok = passed === checks.length;
writeFileSync(at('last-run.json'), JSON.stringify({ runner: 'demos/principle-zero/run.mjs', ok, node: process.version, passed, total: checks.length, wasm: { sha256: wasmSha, bytes: bytes.length }, golden: { tick: main.tick, expected: main.state_hash, actual: plain.hash }, checks }, null, 2) + '\n');
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(ok ? 0 : 1);
