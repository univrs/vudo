#!/usr/bin/env node
// Headless oracle for the Nexus Polis Commons city (DOL Spirit).
// Every 13th of the 288 published rule sets must reach the hash and score of
// the original Rust study. One city is also lived through frame(), drawn and
// with drawing denied. Writes last-run.json; exits non-zero on failure.
//
//   node demos/nexus-polis/run.mjs [--all]     --all: every rule set (about 3 minutes)

import { readFileSync, writeFileSync } from 'node:fs';
import { SpiritRun } from '../_shared/spirit-run.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig } from '../_shared/vudo-host.js';
import { HID, KIND } from '../_shared/browser-io.js';
import { sha256, hex } from '../_shared/sha256.js';
import { DAYS, PEOPLE, configure, liveWithoutScreen, rulesOf, scoreOf, seedOf } from './city.js';
import { drawCity } from './draw.js';

const at = (/** @type {string} */ f) => new URL(f, import.meta.url);
const bytes = new Uint8Array(readFileSync(at('vendor/city.wasm')));
const golden = JSON.parse(readFileSync(at('vendor/golden.json'), 'utf8'));
const digits = (/** @type {string} */ k) => [...k].map(Number);

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(46)} ${detail}`);
};

const wasmSha = hex(sha256(bytes));
check('drift vendor/city.wasm', wasmSha === golden.wasm_sha256, `sha256 ${wasmSha}`);

// The published study
const keys = Object.keys(golden.runs);
check('288 rule sets published', keys.length === 288);
for (const k of keys.filter((_, i) => process.argv.includes('--all') || i % 13 === 0)) {
  const r = await liveWithoutScreen(bytes, digits(k), 0);
  const [hash, ...score] = golden.runs[k];
  check(`city ${k}`, r.hash === hash && score.every((/** @type {number} */ v, /** @type {number} */ i) => v === r.score[i]), r.hash.slice(0, 16));
}

/** Lives a city one day per 60 Hz frame. @param {string} key @param {'granted'|'denied'} render */
async function frames(key, render) {
  const clock = new ManualClock();
  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
  host.setPolicy('world.render', render);
  host.packetHistory = 1;
  const run = await SpiritRun.create(bytes, { host });
  run.init();
  configure(run, digits(key), 0);
  let drawn = 0;
  while (run.worldTick() < DAYS && run.frames < 1100) {
    clock.advance(16_667);
    run.frame();
    if (host.packets.length) { host.packets.length = 0; drawn++; }
  }
  const out = { hash: run.stateHash(), score: scoreOf(run), frames: run.frames, drawn };
  run.dispose();
  return out;
}
const K = '121131'; // all incentives on, memory per work, bystanders, bill collected
const want = golden.runs[K][0];
const drawn = await frames(K, 'granted');
check('drawn city reaches the published hash', drawn.hash === want, `${drawn.frames} frames, ${drawn.drawn} packets accepted`);
check('every frame was drawn', drawn.drawn === drawn.frames);
const dark = await frames(K, 'denied');
check('drawing denied: same hash', dark.hash === want && dark.drawn === 0, `${dark.drawn} packets`);

// Keys set the same rules as configure()
{
  const clock = new ManualClock();
  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
  const run = await SpiritRun.create(bytes, { host });
  run.init();
  configure(run, digits('111130'), 0);
  for (const c of ['Digit2', 'Digit6']) host.pushInput({ kind: KIND.KEY_DOWN, modifiers: 0, code: HID[c], x: 0, y: 0 });
  run.frame();
  check('keys 2 and 6 change the rules', rulesOf(run) === K, rulesOf(run));
  while (run.worldTick() < DAYS) run.tick();
  check('city started by keys reaches the published hash', run.stateHash() === want);
  run.tick();
  check('the city stands still after day 1,000', run.worldTick() === DAYS && run.stateHash() === want);

  // Negative oracles
  for (const [name, rules] of /** @type {const} */ ([['harm 4', [1, 1, 1, 1, 4, 0]], ['bill 3', [1, 1, 1, 1, 0, 3]], ['memory -1', [1, -1, 1, 1, 0, 0]]])) {
    check(`refuses ${name}`, !configure(run, [...rules], 0) && rulesOf(run) === K && run.stateHash() === want, 'rules and state unchanged');
  }
  host.pushInput({ kind: KIND.KEY_DOWN, modifiers: 0, code: HID.Digit7, x: 0, y: 0 });
  run.frame();
  check('key 7 brings new people', seedOf(run) === 1 && run.worldTick() <= 4);
  run.dispose();
}
// What the picture means: gold lines help, red lines take, dots fade and shrink as lives get worse
{
  /** @type {any} */ (globalThis).devicePixelRatio = 1;
  /** @type {{color:string, alpha:number}[]} */ const lines = [];
  /** @type {{r:number, alpha:number}[]} */ const dots = [];
  let r = 0;
  const g = { globalAlpha: 1, strokeStyle: '', fillStyle: '', setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
    arc: (/** @type {number[]} */ ...a) => { r = a[2]; }, stroke() { lines.push({ color: g.strokeStyle, alpha: g.globalAlpha }); }, fill() { dots.push({ r, alpha: g.globalAlpha }); } };
  const canvas = { clientWidth: 600, clientHeight: 600, width: 600, height: 600, getContext: () => g };
  const kept = drawCity(canvas, [0, 50, 100], [[0, 1, 0, 1000], [1, 2, 1, 1000], [2, 0, 1, 300]], { now: 1000, playing: true });
  check('gold line for help, red line for harm', lines.map((l) => l.color).join() === '#B07A12,#A12C2C' && kept.length === 2, `${lines.map((l) => l.color).join(' ')}; a line 700 ms old is gone`);
  check('a worse life is smaller and fainter', dots[0].alpha < dots[1].alpha && dots[1].alpha < dots[2].alpha && dots[0].r < dots[1].r && dots[1].r < dots[2].r, dots.map((d) => d.alpha.toFixed(2)).join(' < '));
}
check('other people, other hash', (await liveWithoutScreen(bytes, digits(K), 1)).hash !== want);
check('paying the people hurt is another city', golden.runs['121132'][0] !== want && (await liveWithoutScreen(bytes, digits('121132'), 0)).hash === golden.runs['121132'][0]);

const passed = checks.filter((c) => c.ok).length;
const ok = passed === checks.length;
writeFileSync(at('last-run.json'), JSON.stringify({ runner: 'demos/nexus-polis/run.mjs', ok, node: process.version, passed, total: checks.length, people: PEOPLE, wasm: { sha256: wasmSha, bytes: bytes.length }, golden: { tick: DAYS, expected: want, actual: drawn.hash }, checks }, null, 2) + '\n');
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(ok ? 0 : 1);
