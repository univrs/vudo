// Spirit runtime shared by every world page and runner (RFC 0003 P4/P5;
// moved here from cube/cube.js, which re-exports it). No DOM, no Node built-ins.
//
// * FrameLoop: the §3.5 host frame loop. 60 Hz fixed step, 250 ms clamp,
//   at most 4 catch-up steps per frame, alpha = accumulator / fixed_dt.
//   Overload policy (declared, §3.5): when the step limit is hit, the
//   remaining backlog is dropped. Presentation slows down; the tick
//   duration never changes.
// * SpiritRun: one guest instance on a WorldHost, following the
//   world.core.v1 export convention (memory, init, tick, frame). It records
//   a host-input log: the order of export calls, plus every
//   nondeterministic host result the guest consumed (input snapshots,
//   pointer-lock statuses, monotonic-clock readings). A replay run issues
//   the same calls on a fresh headless instance (fake GPU, every
//   capability granted) and feeds those results back. Render statuses and
//   surface sizes are NOT replayed, so a guest whose authoritative state
//   depends on the render capability fails the replay check, which is the
//   point. Two loop styles exist:
//     host-driven  (dev stand-in): the host runs §3.5 and calls tick() x n,
//                  then frame(alpha_q16).
//     guest-driven (DOL cube Spirit): the host calls frame() once per
//                  display frame; the guest runs §3.5 itself from
//                  host_time_monotonic_us, so frame() commits ticks.
//   The DOL cube also keeps its own kernel-input log (VCIL v1, exported via
//   input_log_ptr/len); a replay must reproduce it byte for byte.

import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig, linkCheck, STATUS } from './vudo-host.js';
import { sha256, hex } from './sha256.js';

const S = STATUS;
/** VCIL header and record sizes (worlds/spirits/runtime/README.md). */
export const VCIL_HEADER = 48;
export const VCIL_RECORD = 32;

/** §3.5 constants. */
export const LOOP = Object.freeze({ HZ: 60, FIXED_DT_MS: 1000 / 60, CLAMP_MS: 250, MAX_CATCHUP: 4 });

/** The §3.5 accumulator. Pure: feed it elapsed wall time, get steps + alpha. */
export class FrameLoop {
  /** @param {{maxCatchup?: number}} [opts] */
  constructor(opts = {}) {
    this.maxCatchup = opts.maxCatchup ?? LOOP.MAX_CATCHUP;
    this.acc = 0;
    /** Frames where the catch-up limit was hit and backlog was dropped. */
    this.overloads = 0;
  }

  /**
   * @param {number} elapsedMs wall time since the previous frame
   * @returns {{steps: number, alpha: number, overloaded: boolean}}
   */
  advance(elapsedMs) {
    const dt = LOOP.FIXED_DT_MS;
    this.acc += Math.min(Math.max(elapsedMs, 0), LOOP.CLAMP_MS);
    let steps = 0;
    while (this.acc >= dt && steps < this.maxCatchup) {
      this.acc -= dt;
      steps++;
    }
    let overloaded = false;
    if (this.acc >= dt) {
      // Declared overload policy: drop the backlog, keep the phase.
      this.acc %= dt;
      this.overloads++;
      overloaded = true;
    }
    return { steps, alpha: this.acc / dt, overloaded };
  }
}

/** alpha in [0, 1] as the Q16.16 integer passed to frame(alpha_q16). @param {number} a */
export const alphaQ16 = (a) => Math.max(0, Math.min(65536, Math.round(a * 65536)));

/**
 * @typedef {{kind:'poll', status:number, dropped:number, events:{seq:number, t:number, e:import('./vudo-host.js').InputEvent}[]}
 *   | {kind:'lock', enable:number, status:number}
 *   | {kind:'time', value:bigint}} LoggedCall
 * @typedef {{trace: string[], ticks: number, calls: Map<string, LoggedCall>}} InputLog
 *   trace: export calls after init, 'T' = tick(), 'F' = frame(),
 *   'S<index>:<generation>' = set_focus().
 *   ticks: committed world tick when the log was taken.
 *   calls keyed `${callNo}:${n}`: the n-th logged import call during export
 *   call callNo (0 = init). Empty successful polls are implied, not stored.
 */

/** @returns {InputLog} */
export const emptyLog = () => ({ trace: [], ticks: 0, calls: new Map() });

/** @param {InputLog} log */
export function cloneLog(log) {
  const calls = new Map();
  for (const [k, v] of log.calls) {
    calls.set(k, v.kind === 'poll' ? { ...v, events: v.events.map((x) => ({ seq: x.seq, t: x.t, e: { ...x.e } })) } : { ...v });
  }
  return { trace: log.trace.slice(), ticks: log.ticks, calls };
}

/** Number of input events in a log. @param {InputLog} log */
export function logEventCount(log) {
  let n = 0;
  for (const c of log.calls.values()) if (c.kind === 'poll' && c.status === S.SUCCESS) n += c.events.length;
  return n;
}

/**
 * State-hash export conventions, probed in order:
 *   1. state_hash_ptr() -> i32: pointer to the 32-byte committed state hash
 *      the guest computed (DOL cube Spirit, kernel SPEC.md §3.4).
 *   2. state_ptr() -> i32 and state_len() -> i32: the host SHA-256s that
 *      authoritative region (the dev stand-in guest uses this).
 * @param {WebAssembly.Exports} x
 */
export function stateHashKind(x) {
  if (typeof x.state_hash_ptr === 'function') return 'state_hash_ptr';
  if (typeof x.state_ptr === 'function' && typeof x.state_len === 'function') return 'state_ptr';
  return null;
}

/** One guest instance on a WorldHost, live (recording) or replaying. */
export class SpiritRun {
  /**
   * @param {Uint8Array} bytes guest wasm
   * @param {{host?: WorldHost, replay?: InputLog}} [opts] no host = headless
   *   fake with a manual clock. `replay` feeds a recorded log back.
   */
  static async create(bytes, opts = {}) {
    const problems = linkCheck(bytes);
    if (problems.length) throw new WebAssembly.LinkError(`vudo_world_v1 link check: ${problems.join('; ')}`);
    const host = opts.host ?? new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: new ManualClock() }));
    const run = new SpiritRun(host, opts.replay ?? null);
    const { instance } = await WebAssembly.instantiate(bytes, run.imports());
    host.bind(instance);
    run.exports = instance.exports;
    for (const f of ['init', 'tick', 'frame']) {
      if (typeof run.exports[f] !== 'function') throw new Error(`guest does not export ${f}() (world.core.v1)`);
    }
    run.hashKind = stateHashKind(run.exports);
    if (!run.hashKind) throw new Error('guest exports no state hash (state_hash, or state_ptr + state_len)');
    return run;
  }

  /** @param {WorldHost} host @param {InputLog|null} replay */
  constructor(host, replay) {
    this.host = host;
    this.replay = replay;
    /** @type {InputLog} */
    this.log = emptyLog();
    /** @type {'idle'|'init'|'tick'|'frame'|'focus'} */
    this.phase = 'idle';
    /** tick() calls so far (host-driven ticks only). */
    this.tickIndex = 0;
    /** Export calls so far: 0 = init, then one per tick()/frame(). */
    this.callNo = 0;
    this.callIndex = 0;
    this.replayUsed = 0;
    /** @type {string|null} first replay divergence */
    this.divergence = null;
    /** @type {WebAssembly.Exports} */
    this.exports = {};
    /** @type {string|null} */
    this.hashKind = null;
    this.lastTickStatus = 0;
    this.failedTicks = 0;
    this.lastFrameStatus = 0;
    /** @type {Map<number, number>} frame status -> count */
    this.frameStatuses = new Map();
    this.frames = 0;
    // Streaming log (RFC 0010 §3). After init(), every tick() and every
    // frame() the run hands each new VCIL record to its listeners once, and
    // drains a guest that exports input_log_drain(count).
    /** Keep drained records, so kernelLog() is the whole narrative. /play may turn this off. */
    this.keepLog = true;
    /** @type {Uint8Array[]} records drained so far (headers stripped) */
    this.drained = [];
    this.drainedBytes = 0;
    /** Records of the current window already handed to listeners (guests that don't drain). */
    this.seenRecords = 0;
    /** @type {((records: Uint8Array) => void)[]} */
    this.recordListeners = [];
  }

  /**
   * Calls `f` with each batch of new VCIL records (32 bytes each, no header),
   * in log order, every record exactly once. @param {(records: Uint8Array) => void} f
   */
  onRecords(f) { this.recordListeners.push(f); }

  get logging() { return this.phase !== 'idle'; }

  key() { return `${this.callNo}:${this.callIndex++}`; }

  /** @param {string} k @param {LoggedCall['kind']} kind */
  replayed(k, kind) {
    const c = /** @type {InputLog} */ (this.replay).calls.get(k);
    if (c && c.kind !== kind && !this.divergence) this.divergence = `${k}: guest called ${kind}, log has ${c.kind}`;
    if (c) this.replayUsed++;
    return c && c.kind === kind ? c : null;
  }

  /** Host imports with the kernel-input log wrapped around the three nondeterministic sources. */
  imports() {
    const base = this.host.imports();
    const ix = { ...base.vudo_world_v1 };
    const host = this.host;
    const poll = ix.host_input_poll;
    ix.host_input_poll = (/** @type {number[]} */ ...a) => {
      if (!this.logging) return poll(...a);
      const k = this.key();
      if (this.replay) {
        const c = /** @type {Extract<LoggedCall, {kind:'poll'}>|null} */ (this.replayed(k, 'poll'));
        if (c && c.status !== S.SUCCESS && host.gate('world.input') === S.SUCCESS && (c.status === S.CAPABILITY_DENIED || c.status === S.RESOURCE_UNAVAILABLE)) {
          return c.status; // the live host had input gated off for this call
        }
        host.input = c ? c.events.map((x) => ({ seq: x.seq, t: x.t, e: { ...x.e } })) : [];
        host.inputDropped = c ? c.dropped : 0;
        const s = poll(...a);
        if (s !== (c ? c.status : S.SUCCESS) && !this.divergence) this.divergence = `${k}: poll status ${s}, log ${c ? c.status : 0}`;
        return s;
      }
      const events = host.input.map((x) => ({ seq: x.seq, t: x.t, e: { ...x.e } }));
      const dropped = host.inputDropped;
      const s = poll(...a);
      if (events.length || dropped || s !== S.SUCCESS) this.log.calls.set(k, { kind: 'poll', status: s, dropped, events });
      return s;
    };
    const lock = ix.host_pointer_lock;
    ix.host_pointer_lock = (/** @type {number} */ enable) => {
      if (!this.logging) return lock(enable);
      const k = this.key();
      if (this.replay) {
        const c = /** @type {Extract<LoggedCall, {kind:'lock'}>|null} */ (this.replayed(k, 'lock'));
        if (!c) { if (!this.divergence) this.divergence = `${k}: pointer lock call not in log`; return lock(enable); }
        if (c.status === S.SUCCESS) host.pointerLocked = enable === 1;
        return c.status;
      }
      const s = lock(enable);
      this.log.calls.set(k, { kind: 'lock', enable, status: s });
      return s;
    };
    const time = ix.host_time_monotonic_us;
    ix.host_time_monotonic_us = () => {
      if (!this.logging) return time();
      const k = this.key();
      if (this.replay) {
        const c = /** @type {Extract<LoggedCall, {kind:'time'}>|null} */ (this.replayed(k, 'time'));
        if (!c) { if (!this.divergence) this.divergence = `${k}: clock read not in log`; return time(); }
        return c.value;
      }
      const v = time();
      this.log.calls.set(k, { kind: 'time', value: v });
      return v;
    };
    return { vudo_world_v1: ix };
  }

  /** @param {'init'|'tick'|'frame'|'focus'} phase @param {() => number} f */
  enter(phase, f) {
    this.phase = phase;
    this.callIndex = 0;
    try {
      return f();
    } finally {
      this.phase = 'idle';
      this.callNo++;
      this.log.ticks = this.worldTick();
    }
  }

  init() {
    this.tickIndex = 0;
    const s = this.enter('init', () => /** @type {any} */ (this.exports.init)());
    this.drainLog();
    return s;
  }

  /** One authoritative tick (host-driven). */
  tick() {
    if (!this.replay) this.log.trace.push('T');
    const s = this.enter('tick', () => /** @type {any} */ (this.exports.tick)());
    this.drainLog();
    this.tickIndex++;
    this.lastTickStatus = s;
    if (s !== S.SUCCESS) this.failedTicks++;
    return s;
  }

  /**
   * One display frame. alpha in [0, 1] is passed as Q16.16 to a
   * frame(alpha_q16) guest; a 0-param frame() ignores it.
   * @param {number} [alpha]
   */
  frame(alpha = 0) {
    if (!this.replay) this.log.trace.push('F');
    const s = this.enter('frame', () => /** @type {any} */ (this.exports.frame)(alphaQ16(alpha)));
    this.drainLog();
    this.frames++;
    this.lastFrameStatus = s;
    this.frameStatuses.set(s, (this.frameStatuses.get(s) ?? 0) + 1);
    return s;
  }

  /** Committed world tick: world_tick() if exported, else tick() calls. */
  worldTick() {
    const f = /** @type {any} */ (this.exports.world_tick);
    if (typeof f === 'function') return Number(f());
    return this.tickIndex;
  }

  /** The guest's render status: render_status() if exported, else the last frame() status. */
  renderStatus() {
    const f = /** @type {any} */ (this.exports.render_status);
    return typeof f === 'function' ? f() : this.lastFrameStatus;
  }

  /**
   * The world's kernel-input log (VCIL), or null: the records drained so far
   * (RFC 0010 §3) followed by the guest's current window, under the guest's
   * latest header with record_count covering both. Without draining this is
   * a copy of the guest's own log.
   */
  kernelLog() {
    const w = this.kernelWindow();
    if (!w || !this.drainedBytes) return w;
    const out = new Uint8Array(w.length + this.drainedBytes);
    out.set(w.subarray(0, VCIL_HEADER));
    let at = VCIL_HEADER;
    for (const d of this.drained) { out.set(d, at); at += d.length; }
    out.set(w.subarray(VCIL_HEADER), at);
    new DataView(out.buffer).setUint32(8, (out.length - VCIL_HEADER) / VCIL_RECORD, true);
    return out;
  }

  /** Copy of the guest's own log window (input_log_ptr/len), or null. */
  kernelWindow() {
    const x = /** @type {any} */ (this.exports);
    if (typeof x.input_log_ptr !== 'function' || typeof x.input_log_len !== 'function') return null;
    const p = x.input_log_ptr() >>> 0, n = x.input_log_len() >>> 0;
    return new Uint8Array(/** @type {WebAssembly.Memory} */ (x.memory).buffer).slice(p, p + n);
  }

  /**
   * RFC 0010 §3.2: hands the window's new records to the listeners, keeps
   * them (keepLog), and tells a guest with input_log_drain to drop them. A
   * refused drain throws: the records would be read twice or lost.
   */
  drainLog() {
    const w = this.kernelWindow();
    if (!w || w.length < VCIL_HEADER) return;
    const count = (w.length - VCIL_HEADER) / VCIL_RECORD;
    const fresh = w.subarray(VCIL_HEADER + VCIL_RECORD * Math.min(this.seenRecords, count));
    if (fresh.length) for (const f of this.recordListeners) f(fresh);
    if (!this.has('input_log_drain')) { this.seenRecords = count; return; }
    if (count === 0) return;
    if (this.keepLog) { this.drained.push(w.slice(VCIL_HEADER)); this.drainedBytes += w.length - VCIL_HEADER; }
    const s = this.call('input_log_drain', count);
    if (s !== S.SUCCESS) throw new Error(`input_log_drain(${count}) -> ${s}`);
    this.seenRecords = 0;
  }

  // ----- P5 world exports (optional; see demos/README.md "World Spirits") --

  /** True if the guest exports `name` as a function. @param {string} name */
  has(name) { return typeof this.exports[name] === 'function'; }

  /** Live view of guest memory (re-read after any guest call). */
  mem() { return new Uint8Array(/** @type {WebAssembly.Memory} */ (this.exports.memory).buffer); }

  /** @param {string} name @param {...number} a @returns {number} */
  call(name, ...a) { return /** @type {any} */ (this.exports)[name](...a); }

  /**
   * snapshot() + snapshot_ptr(): a host-owned copy of the canonical
   * snapshot with the tick and hash it was taken at.
   * @returns {{tick: number, hash: string, bytes: Uint8Array}}
   */
  takeSnapshot() {
    const n = this.call('snapshot');
    if (n < 0) throw new Error(`snapshot() -> ${n}`);
    const p = this.call('snapshot_ptr') >>> 0;
    return { tick: this.worldTick(), hash: this.stateHash(), bytes: this.mem().slice(p, p + n) };
  }

  /** Copies `bytes` into the guest's scratch_ptr(len) buffer. @param {Uint8Array} bytes */
  writeScratch(bytes) {
    const p = this.call('scratch_ptr', bytes.length) >>> 0;
    if (!p) throw new Error(`scratch_ptr(${bytes.length}) -> 0`);
    this.mem().set(bytes, p);
  }

  /** restore(len) from scratch: the guest's status. @param {Uint8Array} bytes */
  restore(bytes) {
    this.writeScratch(bytes);
    const s = this.call('restore', bytes.length);
    // A restored guest's log restarts after the restored tick.
    if (s === S.SUCCESS) { this.drained = []; this.drainedBytes = 0; this.seenRecords = 0; }
    return s;
  }

  /** set_replay(len): later tick() calls consume this VCIL log. @param {Uint8Array} vcil */
  setReplay(vcil) {
    this.writeScratch(vcil);
    return this.call('set_replay', vcil.length);
  }

  /** inspect() + inspect_ptr(): a copy of the InspectorFrame, or null. */
  inspect() {
    if (!this.has('inspect')) return null;
    const n = this.call('inspect');
    if (n < 0) return null;
    const p = this.call('inspect_ptr') >>> 0;
    return this.mem().slice(p, p + n);
  }

  /**
   * set_focus(index, generation) (presentation only). Recorded in the trace
   * so a host-results replay issues the same call at the same point.
   * @param {number} index @param {number} generation
   */
  setFocus(index, generation) {
    if (!this.replay) this.log.trace.push(`S${index >>> 0}:${generation >>> 0}`);
    return this.enter('focus', () => this.call('set_focus', index >>> 0, generation >>> 0));
  }

  /**
   * world_id_ptr() (optional world.core.v1 export, RFC 0003 §9.2): hex of
   * the 32-byte WorldId the guest's kernel derived from its manifest, or
   * null if the guest does not export it (or before init).
   */
  worldId() {
    if (!this.has('world_id_ptr')) return null;
    const p = this.call('world_id_ptr') >>> 0;
    return p ? hex(this.mem().slice(p, p + 32)) : null;
  }

  /** SHA-256 hex of the authoritative state (see stateHashKind). */
  stateHash() {
    const mem = /** @type {WebAssembly.Memory} */ (this.exports.memory);
    const b = new Uint8Array(mem.buffer);
    if (this.hashKind === 'state_hash_ptr') {
      const p = /** @type {any} */ (this.exports.state_hash_ptr)() >>> 0;
      return hex(b.slice(p, p + 32));
    }
    const p = /** @type {any} */ (this.exports.state_ptr)() >>> 0;
    const n = /** @type {any} */ (this.exports.state_len)() >>> 0;
    return hex(sha256(b.slice(p, p + n)));
  }

  /** Every non-trivial logged call was consumed and nothing diverged. */
  replayComplete() {
    if (!this.replay) return true;
    return !this.divergence && this.replayUsed === this.replay.calls.size;
  }

  dispose() { this.host.dispose(); }
}

/**
 * Re-runs `log` on a fresh headless instance (fake GPU, manual clock, all
 * capabilities granted): init, then the recorded tick()/frame() sequence
 * with the recorded host results.
 * @param {Uint8Array} bytes @param {InputLog} log
 * @returns {Promise<{hash: string, ticks: number, kernelLog: Uint8Array|null, complete: boolean, divergence: string|null, ms: number}>}
 */
export async function replayHeadless(bytes, log) {
  const t0 = performance.now();
  const run = await SpiritRun.create(bytes, { replay: log });
  run.init();
  for (const c of log.trace) {
    if (c === 'T') run.tick();
    else if (c === 'F') run.frame(0);
    else if (c[0] === 'S') { const [i, g] = c.slice(1).split(':').map(Number); run.setFocus(i, g); }
  }
  const out = { hash: run.stateHash(), ticks: run.worldTick(), kernelLog: run.kernelLog(), complete: run.replayComplete(), divergence: run.divergence, ms: performance.now() - t0 };
  run.dispose();
  return out;
}
