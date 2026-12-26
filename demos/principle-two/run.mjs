#!/usr/bin/env node
// Headless oracle for the Principle 2 room (DOL Spirit with sound): Orbits
// that sing. Each recorded narrative must reach its golden state hash and
// sound hash, and do what it says.
//
//   node demos/principle-two/run.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkVendored } from '../_shared/vendor-check.mjs';
import { sha256, hex } from '../_shared/sha256.js';
import { play, world, TICK_US } from './room.js';

const at = (/** @type {string} */ f) => new URL(f, import.meta.url);
const golden = JSON.parse(readFileSync(at('vendor/golden.json'), 'utf8'));
const book = JSON.parse(readFileSync(at('narratives.json'), 'utf8'));
const bytes = new Uint8Array(readFileSync(at(`vendor/${golden.wasm}`)));
const NOTE = 0x8103, RULE = 0x8001, ACT = 0x8005;
const SIMPLE_RATIO = 2; // rules in byte order of their names: 0 narrative_only_grows, 1 no_motion_no_sound, 2 simple_ratio_holds

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(52)} ${detail}`);
};
const notes = (/** @type {any[]} */ recs, voice = -1, from = 0, to = Infinity) =>
  recs.filter((r) => r.kind === NOTE && (voice < 0 || r.subject === voice) && r.tick >= from && r.tick <= to);
const pitches = (/** @type {any[]} */ n) => [...new Set(n.map((r) => r.v0))].join(',');

// Drift: the DOL source against univrs-dol, the wasm against its pin.
const vendored = checkVendored(fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, ''));
if (!vendored.dolFound) console.log(`SKIP  source drift: no univrs-dol checkout at ${vendored.dolDir}`);
for (const r of vendored.rows) check(`drift ${r.file}`, r.ok, r.detail);
const wasmSha = hex(sha256(bytes));
check(`drift vendor/${golden.wasm}`, wasmSha === golden.wasm_sha256, `sha256 ${wasmSha}`);
check('the wasm was built from the vendored source', hex(sha256(readFileSync(at(`vendor/${golden.source}`)))) === golden.source_sha256, golden.source);
{
  const { run } = await world(bytes);
  check('the world declares its tick length', Number(/** @type {any} */ (run.exports).world_tick_us()) === TICK_US, `${TICK_US} µs`);
  run.dispose();
}

// Every narrative: its golden hashes, twice the same.
/** @type {Record<string, any>} */
const ran = {};
for (const n of book.narratives) {
  const r = await play(bytes, n, book.buttons);
  const g = golden.narratives.find((/** @type {any} */ x) => x.name === n.name);
  ran[n.name] = r;
  check(`${n.name}: golden state and sound`, !!g && r.tick === g.tick && r.hash === g.state_hash && r.sound.sha256 === g.sound_sha256 && r.sound.count === g.sound_count,
    `${r.hash.slice(0, 12)} @ ${r.tick}, ${r.sound.count} sound events ${r.sound.sha256.slice(0, 12)}`);
}
const again = await play(bytes, book.narratives[2], book.buttons);
check('the same narrative sounds the same', again.sound.sha256 === ran.feeling.sound.sha256 && again.hash === ran.feeling.hash);

// What each narrative says.
{
  const r = ran['the-chord-holds'].records;
  check('the chord: root, major third, fifth, octave', [0, 1, 2, 3].map((v) => pitches(notes(r, v))).join(' ') === '220000 275000 330000 440000');
  check('the chord: no rule breaks', !r.some((x) => x.kind === RULE));
  check('the heart beats on every beat (90 bpm)', notes(r, 4).length === 14, `${notes(r, 4).length} beats in 10 s`);
  check('every note falls inside its tick', notes(r).every((x) => x.v1 >= 0 && x.v1 <= TICK_US));
}
{
  const r = ran['a-comma-drifts'].records;
  const broke = r.filter((x) => x.kind === RULE && x.subject === SIMPLE_RATIO).map((x) => x.tick);
  check('drift: the rule breaks every tick while a comma off', broke.length === 300 && broke[0] === 121 && broke.at(-1) === 420, `ticks ${broke[0]}…${broke.at(-1)} (${broke.length})`);
  check('drift: the fifth sounds 3/2 × 81/80, then 3/2 again', pitches(notes(r, 2, 122, 420)) === '334125' && pitches(notes(r, 2, 422)) === '330000');
}
{
  const r = ran.feeling.records;
  const rate = (/** @type {number} */ a, /** @type {number} */ b) => notes(r, -1, a, b).length;
  const calm = notes(ran['the-chord-holds'].records, -1, 130, 299).length;
  check('feeling: joy is faster than tenderness', rate(130, 299) > calm, `${rate(130, 299)} notes in ticks 130…299 vs ${calm} at rest`);
  check('feeling: sadness turns the third minor (6/5)', pitches(notes(r, 1, 520)) === '264000');
  check('feeling: every act is in the narrative', r.filter((x) => x.kind === ACT).length === 11);
}
{
  const r = ran.retune.records;
  check('retune: 4/3, 5/3 and 1/1 follow', pitches(notes(r, 1, 70)) === '293333' && pitches(notes(r, 2, 190)) === '366667' && pitches(notes(r, 3, 310)) === '220000');
}
{
  const r = ran['still-the-world'].records;
  check('still: no motion, no sound', notes(r, -1, 201, 400).length === 0 && notes(r, -1, 1, 199).length > 0 && notes(r, -1, 402).length > 0, `${notes(r, -1, 201, 400).length} notes while still`);
  check('still: the rule never breaks', !r.some((x) => x.kind === RULE));
}

// Presentation never enters the state; an act always does.
const base = book.narratives[0];
check('drawing denied: same state and sound', (await play(bytes, base, book.buttons, { render: 'denied' })).hash === ran['the-chord-holds'].hash);
check('one more act changes it', (await play(bytes, base, book.buttons, { extra: 'heart' })).hash !== ran['the-chord-holds'].hash);

// RFC 0003 M5: a tick or frame allocates nothing, so a long run never traps.
{
  const long = { frames: 20000, at: /** @type {Record<string, string[]>} */ ({}) };
  const names = Object.keys(book.buttons).filter((b) => b !== 'still');
  for (let f = 0, i = 0; f < long.frames; f += 37, i++) long.at[String(f)] = [names[i % names.length]];
  const r = await play(bytes, long, book.buttons);
  check('20,000 frames with acts: no trap, still singing', r.tick === 19999 && notes(r.records, -1, 19000).length > 0, `${notes(r.records).length} notes`);
}

const passed = checks.filter((c) => c.ok).length;
const ok = passed === checks.length;
const main = golden.narratives[0];
writeFileSync(at('last-run.json'), JSON.stringify({ runner: 'demos/principle-two/run.mjs', ok, node: process.version, passed, total: checks.length, wasm: { sha256: wasmSha, bytes: bytes.length }, golden: { tick: main.tick, expected: main.state_hash, actual: ran[main.name].hash }, checks }, null, 2) + '\n');
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(ok ? 0 : 1);
