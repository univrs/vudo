#!/usr/bin/env node
// Headless oracle for the Orrery Choir (DOL Spirit with sound, in 3D). Each
// recorded narrative must reach its golden state hash and sound hash, and do
// what it says.
//
//   node demos/orrery-choir/run.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkVendored } from '../_shared/vendor-check.mjs';
import { sha256, hex } from '../_shared/sha256.js';
import { play, replay, scriptOf, world, TICK_US } from './room.js';

const at = (/** @type {string} */ f) => new URL(f, import.meta.url);
const golden = JSON.parse(readFileSync(at('vendor/golden.json'), 'utf8'));
const book = JSON.parse(readFileSync(at('narratives.json'), 'utf8'));
const bytes = new Uint8Array(readFileSync(at(`vendor/${golden.wasm}`)));
const NOTE = 0x8103, RULE = 0x8001, ACT = 0x8005;
const THINNED = 100; // the observable's subject when the melody thins
// rules in byte order of their names: 0 harmony_holds, 1 narrative_only_grows, 2 no_motion_no_sound, 3 within_caps
const HARMONY = 0, WITHIN_CAPS = 3;
const BASS = 0, PADS = 1;

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(56)} ${detail}`);
};
const notes = (/** @type {any[]} */ recs, voice = -1, from = 0, to = Infinity) =>
  recs.filter((r) => r.kind === NOTE && (voice < 0 || r.subject === voice) && r.tick >= from && r.tick <= to);
/** The pitches a voice moves through, each change once. @param {any[]} n */
const turns = (n) => n.map((r) => r.v0).filter((v, i, a) => i === 0 || v !== a[i - 1]);
const acts = (/** @type {any[]} */ recs) => recs.filter((r) => r.kind === ACT && r.subject < THINNED);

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

// Every narrative: its golden hashes.
/** @type {Record<string, any>} */
const ran = {};
for (const n of book.narratives) {
  const r = await play(bytes, n, book.keys);
  const g = golden.narratives.find((/** @type {any} */ x) => x.name === n.name);
  ran[n.name] = r;
  check(`${n.name}: golden state and sound`, !!g && r.tick === g.tick && r.hash === g.state_hash && r.sound.sha256 === g.sound_sha256 && r.sound.count === g.sound_count,
    `${r.hash.slice(0, 12)} @ ${r.tick}, ${r.sound.count} sound events ${r.sound.sha256.slice(0, 12)}`);
}
const again = await play(bytes, book.narratives[1], book.keys);
check('the same narrative sounds the same', again.sound.sha256 === ran['tenderness-to-joy'].sound.sha256 && again.hash === ran['tenderness-to-joy'].hash);

// What each narrative says.
{
  const r = ran['the-progression-turns'].records;
  const bass = turns(notes(r, BASS)).join(' ');
  check('the progression: the bass walks I V vi IV I', bass === '110000 165000 183333 146667 110000', bass);
  check('the progression: no rule breaks', !r.some((x) => x.kind === RULE));
  check('every note falls inside its tick', notes(r).every((x) => x.v1 >= 0 && x.v1 <= TICK_US));
}
{
  const r = ran['tenderness-to-joy'].records;
  const joy = notes(r, -1, 300, 899).length;
  const calm = notes(ran['the-progression-turns'].records, -1, 300, 899).length;
  check('joy: more notes than tenderness', joy > calm, `${joy} notes in ticks 300…899 vs ${calm} at rest`);
  check('joy: every act is in the narrative', acts(r).length === 4);
}
{
  const r = ran['into-sadness'].records;
  check('sadness: the pads take the minor third (6/5)', notes(r, PADS, 130).some((x) => x.v0 === 264000));
  const bass = turns(notes(r, BASS, 130)).slice(0, 4).join(' ');
  check('sadness: the bass walks i VI III VII', bass === '110000 176000 132000 198000', bass);
}
{
  const r = ran['the-full-choir'].records;
  /** @type {Map<number, number>} */
  const per = new Map();
  for (const x of notes(r)) per.set(x.tick, (per.get(x.tick) ?? 0) + 1);
  const most = Math.max(...per.values());
  const thinned = r.filter((x) => x.kind === ACT && x.subject === THINNED);
  check('full choir: never more than 64 notes a tick', most <= 64, `at most ${most}`);
  check('full choir: the melody thins, and says so', thinned.length > 0, `${thinned.length} ticks, ${thinned.reduce((s, x) => s + x.v0, 0)} notes dropped`);
  check('full choir: harmony and caps hold', !r.some((x) => x.kind === RULE && (x.subject === HARMONY || x.subject === WITHIN_CAPS)));
}
{
  const r = ran['still-the-world'].records;
  // the act at frame 300 stills tick 300 on; the one at frame 600 moves tick 600 again
  check('still: no motion, no sound', notes(r, -1, 300, 599).length === 0 && notes(r, -1, 1, 299).length > 0 && notes(r, -1, 600).length > 0, `${notes(r, -1, 300, 599).length} notes while still`);
  check('still: the rule never breaks', !r.some((x) => x.kind === RULE));
}

// Presentation never enters the state; an act always does.
const base = book.narratives[0];
check('drawing denied: same state and sound', await (async () => { const d = await play(bytes, base, book.keys, { render: 'denied' }); return d.hash === ran[base.name].hash && d.sound.sha256 === ran[base.name].sound.sha256; })());
check('one more act changes it', (await play(bytes, base, book.keys, { extra: 'heart' })).hash !== ran[base.name].hash);

// RFC 0010 §3.5: a narrative's own log replays it, with no frame and no input.
const COMMAND = 4;
const same = (/** @type {Uint8Array} */ a, /** @type {Uint8Array} */ b) => a.length === b.length && a.every((v, i) => v === b[i]);
for (const n of book.narratives) {
  const live = ran[n.name];
  const r = await replay(bytes, live.log);
  check(`${n.name}: replays from its log`, r.status === 0 && r.tick === live.tick && r.hash === live.hash && same(r.log, live.log) && r.sound.sha256 === live.sound.sha256,
    r.status === 0 ? `${r.hash.slice(0, 12)} @ ${r.tick}, log ${r.log.length} B ${same(r.log, live.log) ? '=' : '≠'}` : `set_replay -> ${r.status}`);
}
{
  // The acts are in the log: change one recorded command and the replay goes elsewhere.
  const live = ran['into-sadness'];
  const log = live.log.slice();
  const d = new DataView(log.buffer);
  let k = 48;
  while (k < log.length && d.getUint16(k + 8, true) !== COMMAND) k += 32;
  const found = k < log.length;
  if (found) d.setUint32(k + 12, d.getUint32(k + 12, true) + 1, true); // trouble becomes settle
  const r = found ? await replay(bytes, log) : { status: -1 };
  check('replay: a changed command changes the outcome', found && r.status === 0 && r.hash !== live.hash, found ? `command at tick ${Number(d.getBigUint64(k, true))}` : 'no command record');
}

// The VUDO VM's goldens (vudo.toml) read the same sessions.
{
  const toml = readFileSync(at('vudo.toml'), 'utf8');
  const cases = [...toml.matchAll(/\[\[test\.golden\]\]\s*name = "([^"]+)"\s*(script|replay) = "([^"]+)"\s*tick = (\d+)\s*state_hash = "([0-9a-f]{64})"/g)];
  let agree = cases.length >= book.narratives.length;
  for (const [, name, how, file, tick, hash] of cases) {
    const g = golden.narratives.find((/** @type {any} */ x) => x.name === name.replace(/-replay$/, ''));
    agree &&= !!g && Number(tick) === g.tick && hash === g.state_hash;
    if (how === 'script') agree &&= readFileSync(at(file), 'utf8') === JSON.stringify(scriptOf(book.narratives.find((/** @type {any} */ x) => x.name === name), book.keys)) + '\n';
    else agree &&= same(new Uint8Array(readFileSync(at(file))), ran[g.name].log);
  }
  check('vudo.toml: the same goldens, scripts and logs', agree, `${cases.length} cases`);
}

// RFC 0003 M5: a tick or frame allocates nothing, so a long run never traps.
{
  const long = { frames: 20000, at: /** @type {Record<string, string[]>} */ ({}) };
  const names = Object.keys(book.keys).filter((k) => k !== 'still');
  for (let f = 0, i = 0; f < long.frames; f += 37, i++) long.at[String(f)] = [names[i % names.length]];
  const r = await play(bytes, long, book.keys);
  check('20,000 frames with acts: no trap, still singing', r.tick === 19999 && notes(r.records, -1, 19000).length > 0, `${notes(r.records).length} notes`);
}

const passed = checks.filter((c) => c.ok).length;
const ok = passed === checks.length;
const main = golden.narratives[0];
writeFileSync(at('last-run.json'), JSON.stringify({ runner: 'demos/orrery-choir/run.mjs', ok, node: process.version, passed, total: checks.length, wasm: { sha256: wasmSha, bytes: bytes.length }, golden: { tick: main.tick, expected: main.state_hash, actual: ran[main.name]?.hash }, checks }, null, 2) + '\n');
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(ok ? 0 : 1);
