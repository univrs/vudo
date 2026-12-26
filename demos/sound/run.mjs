#!/usr/bin/env node
// Headless oracle for world sound in browser hosts (RFC 0010; music_specs §7).
//
//   - the streaming log in SpiritRun (§3.2): a world that drains reports its
//     whole narrative, its window is empty after every call, listeners get
//     each record exactly once (draining or not), a refused drain throws,
//     and restore() restarts the narrative;
//   - the sound hash: only sound-range records count, in order;
//   - SoundHost (§4–§6): definitions, timbres and envelopes; notes on the
//     audio clock at anchor + (tick − anchor_tick)·tick_us + offset +
//     lookahead; silence before start() and without a tick length; late
//     notes dropped and the anchor moved after a long gap; undefined voices
//     silent; the host never changes the records it is fed.
//
// The world is a fake: a JS object with the exports a DOL world has under
// RFC 0010 (a VCIL v3 log window, input_log_drain), so no compiler is
// needed. The AudioContext is a fake that records every scheduled call.
//
//   node demos/sound/run.mjs

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpiritRun } from '../_shared/spirit-run.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig } from '../_shared/vudo-host.js';
import { SoundHost, soundFor, soundHash, parseRecords, ENVELOPE, VOICE, NOTE } from '../_shared/sound.js';

const here = dirname(fileURLToPath(import.meta.url));

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(66)} ${detail}`);
};

// ----- a fake world with a VCIL v3 log window ---------------------------

const LOG = 1024;
const HASH = 64;

/**
 * Exports of a world whose log window holds `cap` records. Each tick logs
 * one input record and, on even ticks, a note on voice 1; init defines
 * envelope 2 and voice 1. frame() commits `perFrame` ticks.
 * @param {{cap: number, drain: 'none'|'works'|'refuses', perFrame?: number}} o
 */
function fakeWorld({ cap, drain, perFrame = 3 }) {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const dv = () => new DataView(memory.buffer);
  let tick = 0, count = 0, dropped = 0;
  const append = (/** @type {number[]} */ [kind, aux, subject, v0, v1, v2]) => {
    if (count >= cap) { dropped++; dv().setUint32(LOG + 12, dropped, true); return -3; }
    const at = LOG + 48 + count * 32, d = dv();
    d.setBigUint64(at, BigInt(tick), true);
    d.setUint16(at + 8, kind, true); d.setUint16(at + 10, aux, true); d.setUint32(at + 12, subject, true);
    d.setUint32(at + 16, 0, true); d.setInt32(at + 20, v0, true); d.setInt32(at + 24, v1, true); d.setInt32(at + 28, v2, true);
    count++; d.setUint32(LOG + 8, count, true);
    return 0;
  };
  const commit = () => {
    tick++;
    dv().setBigUint64(HASH, BigInt(tick), true);
    append([1, 0, 0, tick, 0, 0]);
    if (tick % 2 === 0) append([NOTE, 800, 1, 440_000 + tick, 1000, 120_000]);
  };
  /** @type {Record<string, any>} */
  const x = {
    memory,
    init() {
      const d = dv();
      d.setUint32(LOG, 0x4c494356, true); d.setUint16(LOG + 4, 3, true); d.setUint16(LOG + 6, 32, true);
      append([ENVELOPE, 600, 2, 5_000, 50_000, 80_000]);
      append([VOICE, 0, 1, 1, 2, 0]);
      return 0;
    },
    tick() { commit(); return 0; },
    frame() { for (let i = 0; i < perFrame; i++) commit(); return 0; },
    world_tick: () => BigInt(tick),
    world_tick_us: () => 16_667,
    state_hash_ptr: () => HASH,
    input_log_ptr: () => LOG,
    input_log_len: () => 48 + count * 32,
    vcil_record_event: (/** @type {number[]} */ ...a) => append(a),
  };
  if (drain === 'works') {
    x.input_log_drain = (/** @type {number} */ n) => {
      if (n < 0 || n > count) return -2;
      new Uint8Array(memory.buffer).copyWithin(LOG + 48, LOG + 48 + n * 32, LOG + 48 + count * 32);
      count -= n; dv().setUint32(LOG + 8, count, true);
      return 0;
    };
  } else if (drain === 'refuses') {
    x.input_log_drain = () => -2;
  }
  return x;
}

/** A SpiritRun around a fake world, without instantiating wasm. @param {Record<string, any>} exports */
function runOf(exports) {
  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: new ManualClock() }));
  const run = new SpiritRun(host, null);
  run.exports = exports;
  return run;
}

const countOf = (/** @type {Uint8Array} */ log) => new DataView(log.buffer, log.byteOffset).getUint32(8, true);
const droppedOf = (/** @type {Uint8Array} */ log) => new DataView(log.buffer, log.byteOffset).getUint32(12, true);
const windowRecords = (/** @type {Record<string, any>} */ x) => (x.input_log_len() - 48) / 32;
const eq = (/** @type {Uint8Array|null} */ a, /** @type {Uint8Array|null} */ b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);

// 2 init records + 60 ticks (60 inputs + 30 notes) = 92 records.
const RECORDS = 92;

{
  const x = fakeWorld({ cap: 16, drain: 'works' });
  const run = runOf(x);
  run.init();
  let empty = windowRecords(x) === 0;
  for (let i = 0; i < 20; i++) { run.frame(); empty &&= windowRecords(x) === 0; }
  const log = /** @type {Uint8Array} */ (run.kernelLog());
  check('drain: whole narrative kept, though the window holds 16', countOf(log) === RECORDS && droppedOf(log) === 0 && log.length === 48 + 32 * RECORDS, `count ${countOf(log)} dropped ${droppedOf(log)}`);
  check('drain: the window is empty after init() and every frame()', empty);
  run.tick();
  check('drain: tick() drains too', windowRecords(x) === 0 && countOf(/** @type {Uint8Array} */ (run.kernelLog())) === RECORDS + 1);

  const big = runOf(fakeWorld({ cap: 4096, drain: 'none' }));
  big.init();
  for (let i = 0; i < 20; i++) big.frame();
  big.tick();
  check('drain: the narrative is byte-identical to an undrained log', eq(big.kernelLog(), run.kernelLog()));
  // Recorded between calls, a record waits in the window and comes last.
  x.vcil_record_event(0x8001, 0, 9, 99, 0, 0);
  const after = /** @type {Uint8Array} */ (run.kernelLog());
  const last = parseRecords(after.subarray(after.length - 32))[0];
  check('drain: a record made between calls comes last in the narrative', countOf(after) === RECORDS + 2 && last.kind === 0x8001 && last.v0 === 99);
}

{
  for (const drain of /** @type {const} */ (['works', 'none'])) {
    const run = runOf(fakeWorld({ cap: 4096, drain }));
    /** @type {Uint8Array[]} */
    const got = [];
    run.onRecords((r) => got.push(r.slice()));
    run.init();
    for (let i = 0; i < 20; i++) run.frame();
    const all = new Uint8Array(got.reduce((n, r) => n + r.length, 0));
    let at = 0;
    for (const r of got) { all.set(r, at); at += r.length; }
    const log = /** @type {Uint8Array} */ (run.kernelLog());
    check(`listeners: every record exactly once, in order (drain: ${drain})`, eq(all, log.subarray(48)), `${all.length / 32} records in ${got.length} batches`);
  }
}

{
  const run = runOf(fakeWorld({ cap: 16, drain: 'works' }));
  run.keepLog = false;
  run.init();
  for (let i = 0; i < 20; i++) run.frame();
  const log = /** @type {Uint8Array} */ (run.kernelLog());
  check('keepLog off (/play): drains, keeps nothing, never fills', countOf(log) === 0 && droppedOf(log) === 0 && run.drainedBytes === 0);
}

{
  const run = runOf(fakeWorld({ cap: 16, drain: 'none' }));
  run.init();
  for (let i = 0; i < 20; i++) run.frame();
  const log = /** @type {Uint8Array} */ (run.kernelLog());
  check('no drain export: today\'s behaviour (window fills, rest dropped)', countOf(log) === 16 && droppedOf(log) === RECORDS - 16);
}

{
  const run = runOf(fakeWorld({ cap: 16, drain: 'refuses' }));
  let msg = '';
  try { run.init(); } catch (e) { msg = /** @type {Error} */ (e).message; }
  check('a refused drain throws, not a silent loss', msg.includes('input_log_drain(2) -> -2'), msg);
}

{
  const x = fakeWorld({ cap: 16, drain: 'works' });
  x.scratch_ptr = () => 60_000;
  x.restore = () => 0;
  const run = runOf(x);
  run.init();
  for (let i = 0; i < 5; i++) run.frame();
  run.restore(new Uint8Array(8));
  check('restore() restarts the narrative', run.drainedBytes === 0 && run.drained.length === 0);
}

// ----- the sound hash ----------------------------------------------------

/** @param {...number[]} rs [tick, kind, aux, subject, v0, v1, v2] */
function records(...rs) {
  const out = new Uint8Array(rs.length * 32), dv = new DataView(out.buffer);
  rs.forEach(([tick, kind, aux, subject, v0, v1, v2], i) => {
    const at = i * 32;
    dv.setBigUint64(at, BigInt(tick), true);
    dv.setUint16(at + 8, kind, true); dv.setUint16(at + 10, aux, true); dv.setUint32(at + 12, subject, true);
    dv.setInt32(at + 20, v0, true); dv.setInt32(at + 24, v1, true); dv.setInt32(at + 28, v2, true);
  });
  return out;
}

{
  const sound = [[0, ENVELOPE, 600, 2, 5000, 50000, 80000], [0, VOICE, 0, 1, 1, 2, 0], [4, NOTE, 800, 1, 440000, 0, 100000]];
  const other = [[1, 1, 0, 0, 1, 0, 0], [3, 0x8001, 0, 7, 0, 0, 0]];
  const a = soundHash(records(...sound));
  const b = soundHash(records(other[0], sound[0], sound[1], other[1], sound[2]));
  check('sound hash: other records don\'t count', a.sha256 === b.sha256 && a.count === 3 && b.count === 3, a.sha256.slice(0, 16));
  const c = soundHash(records(sound[0], sound[1], [4, NOTE, 800, 1, 440001, 0, 100000]));
  const d = soundHash(records(sound[1], sound[0], sound[2]));
  check('sound hash: one millihertz or the order changes it', c.sha256 !== a.sha256 && d.sha256 !== a.sha256);
}

// ----- SoundHost on a fake AudioContext ------------------------------------

function fakeAudio() {
  /** @type {any[]} */
  const calls = [];
  const param = (/** @type {string} */ name) => ({
    setValueAtTime: (/** @type {number} */ v, /** @type {number} */ t) => calls.push([name, 'set', v, t]),
    linearRampToValueAtTime: (/** @type {number} */ v, /** @type {number} */ t) => calls.push([name, 'ramp', v, t]),
  });
  const ctx = {
    currentTime: 10,
    sampleRate: 8000,
    destination: {},
    resumed: 0,
    resume() { this.resumed++; return Promise.resolve(); },
    createGain: () => ({ gain: param('gain'), connect() {} }),
    createOscillator: () => {
      const o = { type: '', frequency: param('freq'), connect() {}, start: (/** @type {number} */ t) => calls.push(['start', o.type, t]), stop: (/** @type {number} */ t) => calls.push(['stop', t]) };
      return o;
    },
    createBuffer: (/** @type {number} */ ch, /** @type {number} */ n) => { const d = new Float32Array(n); return { getChannelData: () => d }; },
    createBufferSource: () => {
      const s = { buffer: null, loop: false, connect() {}, start: (/** @type {number} */ t) => calls.push(['start', 'noise', t]), stop: (/** @type {number} */ t) => calls.push(['stop', t]) };
      return s;
    },
  };
  return { ctx, calls };
}

const TICK_US = 16_667;
const near = (/** @type {number} */ a, /** @type {number} */ b) => Math.abs(a - b) < 1e-9;
const defs = records([0, ENVELOPE, 500, 2, 10_000, 20_000, 30_000], [0, VOICE, 0, 1, 2, 2, 0], [0, VOICE, 0, 3, 4, 2, 0]);

{
  const { ctx, calls } = fakeAudio();
  const s = new SoundHost({ tickUs: TICK_US, createContext: () => /** @type {any} */ (ctx), lookaheadS: 0.1, gain: 1 });
  s.feed(defs);
  s.feed(records([5, NOTE, 1000, 1, 440_000, 0, 100_000]));
  check('silent before start(), but definitions are kept', calls.length === 0 && s.stats.silent === 1 && s.voices.size === 2 && s.envelopes.size === 1);
  s.start();
  check('start() creates and resumes the AudioContext', ctx.resumed === 1);
  s.feed(records([10, NOTE, 1000, 1, 440_000, 2_000, 100_000], [13, NOTE, 500, 1, 660_000, 0, 50_000]));
  const starts = calls.filter((c) => c[0] === 'start');
  const t0 = 10 + 0.1;
  check('note time: anchor + lookahead, then (tick − anchor_tick)·tick_us + offset',
    starts.length === 2 && near(starts[0][2], t0 + 0.002) && near(starts[1][2], t0 + 3 * TICK_US / 1e6), starts.map((c) => c[2].toFixed(6)).join(' '));
  check('timbre 2 is a sawtooth at v0/1000 Hz', starts[0][1] === 'sawtooth' && calls.some((c) => c[0] === 'freq' && c[2] === 440));
  const g = calls.filter((c) => c[0] === 'gain').slice(0, 5);
  const ts = t0 + 0.002;
  check('envelope: 0 → peak by attack, → sustain by decay, held, → 0 after release',
    g.length === 5 && g[0][2] === 0 && near(g[1][2], 1) && near(g[1][3], ts + 0.01) && near(g[2][2], 0.5) && near(g[2][3], ts + 0.03)
    && near(g[3][3], ts + 0.1) && g[4][2] === 0 && near(g[4][3], ts + 0.13), g.map((c) => `${c[1]} ${(+c[2]).toFixed(2)}@${(c[3] - ts).toFixed(3)}`).join(', '));
  check('the source stops after length + release', near(calls.find((c) => c[0] === 'stop')[1], ts + 0.13));
}

{
  const { ctx, calls } = fakeAudio();
  const s = new SoundHost({ tickUs: TICK_US, createContext: () => /** @type {any} */ (ctx) });
  s.start();
  s.feed(defs);
  s.feed(records([1, NOTE, 900, 3, 1, 0, 40_000]));
  check('timbre 4 is noise', calls.some((c) => c[0] === 'start' && c[1] === 'noise') && s.noise !== null);
  s.feed(records([2, NOTE, 900, 9, 440_000, 0, 40_000]));
  check('a note on an undefined voice is silent', s.stats.undefinedVoice === 1 && s.stats.played === 1);
}

{
  const { ctx, calls } = fakeAudio();
  const s = new SoundHost({ tickUs: TICK_US, createContext: () => /** @type {any} */ (ctx), lookaheadS: 0.08, reanchorS: 0.25 });
  s.start();
  s.feed(defs);
  s.feed(records([100, NOTE, 900, 1, 440_000, 0, 40_000]));
  ctx.currentTime += 0.1; // the audio clock passes tick 101's slot (0.08 + 0.0167 s)
  s.feed(records([101, NOTE, 900, 1, 440_000, 0, 40_000]));
  check('a note already in the past is dropped', s.stats.late === 1 && s.stats.played === 1);
  ctx.currentTime += 30; // the tab slept
  s.feed(records([110, NOTE, 900, 1, 440_000, 0, 40_000]));
  const before = s.stats.played;
  s.feed(records([111, NOTE, 900, 1, 440_000, 0, 40_000]));
  const last = calls.filter((c) => c[0] === 'start').at(-1);
  check('after a long gap: no burst, and the anchor moves so the next note is on time',
    s.stats.late === 2 && s.stats.played === before + 1 && last[2] >= ctx.currentTime && last[2] <= ctx.currentTime + 0.08 + 0.001, `late ${s.stats.late}, next at +${(last[2] - ctx.currentTime).toFixed(3)} s`);
}

{
  const { ctx, calls } = fakeAudio();
  for (const tickUs of [null, 0, 1_000_001]) {
    const s = new SoundHost({ tickUs, createContext: () => /** @type {any} */ (ctx) });
    s.start();
    s.feed(defs);
    s.feed(records([1, NOTE, 900, 1, 440_000, 0, 40_000]));
  }
  check('no tick length (or out of range): no sound, no AudioContext', calls.length === 0 && ctx.resumed === 0);
}

{
  const { ctx } = fakeAudio();
  const s = new SoundHost({ tickUs: TICK_US, createContext: () => /** @type {any} */ (ctx) });
  s.start();
  const bytes = records([0, ENVELOPE, 500, 2, 1, 2, 3], [0, VOICE, 0, 1, 0, 2, 0], [3, NOTE, 900, 1, 440_000, 0, 40_000]);
  const copy = bytes.slice();
  s.feed(bytes);
  check('the host never changes the records it is fed', eq(bytes, copy) && parseRecords(bytes).length === 3);
}

// ----- the fake world through SpiritRun into SoundHost ---------------------

{
  const { ctx, calls } = fakeAudio();
  const x = fakeWorld({ cap: 16, drain: 'works' });
  const run = runOf(x);
  run.keepLog = false;
  const s = new SoundHost({ tickUs: Number(x.world_tick_us()), createContext: () => /** @type {any} */ (ctx) });
  run.onRecords((r) => s.feed(r));
  run.init();
  s.start(); // the first Act
  for (let i = 0; i < 20; i++) { run.frame(); ctx.currentTime += 0.05; }
  check('end to end: a draining world sings through SoundHost', s.stats.notes === 30 && s.stats.played + s.stats.late === 30 && s.stats.played > 0 && calls.length > 0, `notes ${s.stats.notes}, played ${s.stats.played}, late ${s.stats.late}`);
}

// ----- soundFor: when /play connects a SoundHost --------------------------

{
  const run = runOf(fakeWorld({ cap: 16, drain: 'works' }));
  const r = soundFor(run, false);
  check('soundFor: a world without world.sound gets no host and no listener', r.host === null && r.reason === 'not granted' && run.recordListeners.length === 0);
}
{
  const x = fakeWorld({ cap: 16, drain: 'works' });
  delete x.world_tick_us;
  const r = soundFor(runOf(x), true);
  check('soundFor: no world_tick_us export means no sound', r.host === null && r.reason === 'no tick length');
}
{
  const bad = [0, -1, 1_000_001, 'trap'].map((v) => {
    const x = fakeWorld({ cap: 16, drain: 'works' });
    x.world_tick_us = v === 'trap' ? () => { throw new Error('trap'); } : () => v;
    return soundFor(runOf(x), true).reason;
  });
  check('soundFor: a tick length outside 1 µs … 1 s, or a trapping getter, means no sound', bad.every((b) => b === 'bad tick length'), bad.join(', '));
}
{
  // Negative oracle: granting world.sound never changes the world.
  const play = (/** @type {boolean} */ granted) => {
    const { ctx } = fakeAudio();
    const x = fakeWorld({ cap: 16, drain: 'works' });
    const run = runOf(x);
    const r = soundFor(run, granted, { createContext: () => /** @type {any} */ (ctx) });
    run.init();
    r.host?.start();
    for (let i = 0; i < 20; i++) { run.frame(); ctx.currentTime += 0.05; }
    return { log: run.kernelLog(), hash: new Uint8Array(x.memory.buffer, HASH, 8).slice(), played: r.host?.stats.played ?? 0 };
  };
  const g = play(true), d = play(false);
  check('soundFor: a granted run and a denied run reach the same state and narrative', eq(g.log, d.log) && eq(g.hash, d.hash) && g.played > 0 && d.played === 0, `granted played ${g.played}`);
}

const failed = checks.filter((c) => !c.ok);
const result = {
  runner: 'demos/sound/run.mjs',
  node: process.version,
  passed: checks.length - failed.length,
  total: checks.length,
  ok: failed.length === 0,
  checks,
};
writeFileSync(join(here, 'last-run.json'), JSON.stringify(result, null, 2) + '\n');
console.log(`\n${result.passed}/${result.total} checks passed`);
if (failed.length) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '));
  process.exit(1);
}
