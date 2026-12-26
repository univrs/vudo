// World player sessions (RFC 0004 D1c). Pure: no DOM, no Node built-ins, so
// the player page (served by `vudo serve`, or from demos/ as a catalog demo)
// and the headless runner run the same code.
//
// A project (`vudo-player-project/1`, what `vudo serve` generates as
// /project.json) names the wasm, the capabilities to grant and the sessions
// from vudo.toml: `[run]` and every `[[test.golden]]` case. A session is
// driven the way the shared Rust driver (vudo_vm::world::driver) drives it,
// on a manual clock:
//
//   script  per step: advance the clock dt_us, queue the events, frame(),
//           then tick() if the step says so            (run_script)
//   frames  N frames at fixed_hz: dt = floor((k+1)e6/hz) - floor(k e6/hz)
//                                                       (run_frames)
//   ticks   tick() x N                                  (run_ticks)
//   replay  set_replay(VCIL log), tick() until the log's last tick
//                                                       (replay_vcil)
//
// so the state hash a session reaches here is the one `vudo test` checks.
// For ticks and replay sessions a page may call frame() after a batch to
// present; the clock does not move, so it commits no tick and leaves the
// hash alone (checked by run.mjs).

import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig } from '../_shared/vudo-host.js';
import { SpiritRun } from '../_shared/spirit-run.js';

export const PROJECT_FORMAT = 'vudo-player-project/1';
export const SCRIPT_FORMAT = 'vudo-world-script/1';

/** Manifest capability name -> browser host family query. */
export const CAPABILITY_FAMILY = Object.freeze({
  world_time: 'world.time', world_input: 'world.input', world_render: 'world.render', world_physics: 'world.physics',
  world_asset: 'world.asset', world_storage: 'world.storage', world_identity: 'world.identity', world_network: 'world.network',
  world_sound: 'world.sound',
});

/**
 * @typedef {{tick: number|null, state_hash: string}} Golden
 * @typedef {{name: string, from: string, kind: 'script'|'frames'|'ticks'|'replay', url?: string, file?: string,
 *   count?: number, last_tick?: number, golden?: Golden}} SessionSpec
 * @typedef {{format: string, name: string, version: string|null, wasm: {url: string, file?: string, sha256: string, bytes?: number},
 *   fixed_hz: number, capabilities: string[], sessions: SessionSpec[]}} Project
 * @typedef {{kind:number, modifiers:number, code:number, x:number, y:number}} Ev
 * @typedef {{dt_us: number, events: Ev[], tick: boolean}} Step
 * @typedef {{spec: SessionSpec, steps?: Step[], vcil?: Uint8Array, lastTick?: number}} LoadedSession
 */

/** Validates a parsed project.json. @param {any} j @returns {Project} */
export function parseProject(j) {
  if (!j || j.format !== PROJECT_FORMAT) throw new Error(`project: format ${JSON.stringify(j?.format)} (want ${PROJECT_FORMAT})`);
  if (typeof j.wasm?.url !== 'string') throw new Error('project: wasm.url missing');
  if (!Array.isArray(j.capabilities) || !Array.isArray(j.sessions)) throw new Error('project: capabilities and sessions must be arrays');
  for (const c of j.capabilities) if (!(c in CAPABILITY_FAMILY)) throw new Error(`project: unknown capability ${c}`);
  for (const s of j.sessions) {
    if (!['script', 'frames', 'ticks', 'replay'].includes(s.kind)) throw new Error(`session ${s.name}: unknown kind ${s.kind}`);
    if ((s.kind === 'script' || s.kind === 'replay') && typeof s.url !== 'string') throw new Error(`session ${s.name}: url missing`);
    if ((s.kind === 'frames' || s.kind === 'ticks') && !Number.isInteger(s.count)) throw new Error(`session ${s.name}: count missing`);
    if (s.golden && !/^[0-9a-f]{64}$/.test(s.golden.state_hash)) throw new Error(`session ${s.name}: golden state_hash must be 64 hex`);
  }
  return /** @type {Project} */ (j);
}

/**
 * Parses a `vudo-world-script/1` file (the checks of WorldScript::from_json).
 * @param {string} text @returns {Step[]}
 */
export function parseScript(text) {
  const j = JSON.parse(text);
  if (j.format !== SCRIPT_FORMAT) throw new Error(`unsupported world script format ${JSON.stringify(j.format)} (want "${SCRIPT_FORMAT}")`);
  if (!Array.isArray(j.steps)) throw new Error('world script: steps must be an array');
  return j.steps.map((/** @type {any} */ s, /** @type {number} */ i) => {
    if (!Number.isInteger(s.dt_us) || s.dt_us < 0) throw new Error(`world script step ${i}: dt_us ${s.dt_us} must be a non-negative integer`);
    const events = (s.events ?? []).map((/** @type {any} */ e) => ({ kind: e.kind, modifiers: e.modifiers ?? 0, code: e.code ?? 0, x: e.x ?? 0, y: e.y ?? 0 }));
    return { dt_us: s.dt_us, events, tick: s.tick === true };
  });
}

/** N frames at `hz` (WorldDriver::run_frames). @param {number} n @param {number} hz @returns {Step[]} */
export function frameSteps(n, hz) {
  return Array.from({ length: n }, (_, k) => ({ dt_us: Math.floor(((k + 1) * 1e6) / hz) - Math.floor((k * 1e6) / hz), events: [], tick: false }));
}

/** Last tick a VCIL v1/v2 log records (vudo_vm vcil_last_tick). @param {Uint8Array} log */
export function vcilLastTick(log) {
  const bad = (/** @type {string} */ m) => new Error(`invalid VCIL log: ${m}`);
  if (log.length < 48 || String.fromCharCode(...log.slice(0, 4)) !== 'VCIL') throw bad('missing VCIL magic');
  const dv = new DataView(log.buffer, log.byteOffset, log.byteLength);
  const version = dv.getUint16(4, true), record = dv.getUint16(6, true), count = dv.getUint32(8, true);
  if (version !== 1 && version !== 2) throw bad(`unsupported version ${version}`);
  if (record !== 32 || log.length !== 48 + record * count) throw bad('length does not match record_size x record_count');
  if (count === 0) throw bad('no records');
  return Number(dv.getBigUint64(48 + record * (count - 1), true));
}

/**
 * The browser policy for a project: the listed families granted, every
 * other one denied (what `vudo run` grants from the manifest).
 * @param {string[]} capabilities
 */
export function projectPolicy(capabilities) {
  const p = new CapabilityPolicy('denied');
  for (const c of capabilities) p.set(/** @type {Record<string,string>} */ (CAPABILITY_FAMILY)[c], 'granted');
  return p;
}

/**
 * Fetches what a session needs. `fetchBytes(url)` resolves a URL relative
 * to project.json.
 * @param {Project} project @param {SessionSpec} s
 * @param {(url: string) => Promise<Uint8Array>} fetchBytes
 * @returns {Promise<LoadedSession>}
 */
export async function loadSession(project, s, fetchBytes) {
  switch (s.kind) {
    case 'script': return { spec: s, steps: parseScript(new TextDecoder().decode(await fetchBytes(/** @type {string} */ (s.url)))) };
    case 'frames': return { spec: s, steps: frameSteps(/** @type {number} */ (s.count), project.fixed_hz || 60) };
    case 'ticks': return { spec: s };
    case 'replay': {
      const vcil = await fetchBytes(/** @type {string} */ (s.url));
      return { spec: s, vcil, lastTick: vcilLastTick(vcil) };
    }
  }
  throw new Error(`unknown session kind ${/** @type {any} */ (s).kind}`);
}

/** Golden verdict. @param {Golden|undefined} g @param {number} tick @param {string} hash */
export function verdict(g, tick, hash) {
  if (!g) return { ok: null, detail: 'no golden' };
  const ok = (g.tick === null || g.tick === undefined || g.tick === tick) && g.state_hash === hash;
  return { ok, detail: ok ? 'golden match' : `expected ${g.state_hash.slice(0, 12)}…${g.tick == null ? '' : ` @ tick ${g.tick}`}, got ${hash.slice(0, 12)}… @ tick ${tick}` };
}

/**
 * Drives one loaded session on a SpiritRun (already init()ed) whose host
 * runs on `clock`. `advance(budget)` runs up to `budget` units (script or
 * frame steps, or ticks) and returns how many it ran.
 */
export class SessionPlayer {
  /** @param {SpiritRun} run @param {ManualClock} clock @param {LoadedSession} loaded */
  constructor(run, clock, loaded) {
    this.run = run;
    this.clock = clock;
    this.loaded = loaded;
    this.spec = loaded.spec;
    this.pos = 0;
    this.started = false;
    /** Units in the session: steps, ticks, or the replay's last tick. */
    this.total = loaded.steps ? loaded.steps.length : loaded.spec.kind === 'ticks' ? /** @type {number} */ (loaded.spec.count) : /** @type {number} */ (loaded.lastTick);
    /** @type {string|null} */
    this.error = null;
  }

  get done() {
    if (this.error) return true;
    if (this.spec.kind === 'replay') return this.started && this.run.worldTick() >= this.total;
    return this.pos >= this.total;
  }

  /**
   * @param {number} budget max units this call
   * @param {boolean} [present] ticks/replay only: frame() once afterwards
   *   to present (the clock does not move, so no tick is committed)
   */
  advance(budget, present = false) {
    const { run, clock, loaded } = this;
    let n = 0;
    if (loaded.steps) {
      while (n < budget && this.pos < loaded.steps.length) {
        const st = loaded.steps[this.pos++];
        clock.advance(st.dt_us);
        for (const e of st.events) run.host.pushInput({ ...e });
        run.frame();
        if (st.tick) run.tick();
        n++;
      }
      return n;
    }
    if (this.spec.kind === 'replay' && !this.started) {
      for (const e of ['scratch_ptr', 'set_replay', 'world_tick', 'tick']) {
        if (!run.has(e)) { this.error = `guest cannot replay a VCIL log: missing export ${e}`; return 0; }
      }
      const s = run.setReplay(/** @type {Uint8Array} */ (loaded.vcil));
      if (s !== 0) { this.error = `set_replay -> status ${s}`; return 0; }
    }
    this.started = true;
    while (n < budget && !this.done) {
      const before = run.worldTick();
      run.tick();
      n++;
      this.pos++;
      if (this.spec.kind === 'replay' && run.worldTick() <= before) { this.error = `replay stalled at tick ${before} (log ends at ${this.total})`; break; }
    }
    if (present && n) run.frame();
    return n;
  }
}

/**
 * Plays a session to the end on a fresh instance (fake GPU, manual clock,
 * the project's policy): the browser's `vudo test`.
 * @param {Uint8Array} bytes @param {Project} project @param {LoadedSession} loaded
 * @param {{present?: boolean, batch?: number}} [opts]
 */
export async function playHeadless(bytes, project, loaded, opts = {}) {
  const t0 = performance.now();
  const clock = new ManualClock();
  const host = new WorldHost(projectPolicy(project.capabilities), defaultConfig({ clock }));
  const run = await SpiritRun.create(bytes, { host });
  const initStatus = run.init();
  const sp = new SessionPlayer(run, clock, loaded);
  while (!sp.done) if (!sp.advance(opts.batch ?? 1 << 30, opts.present ?? false)) break;
  const out = { initStatus, tick: run.worldTick(), hash: run.stateHash(), error: sp.error, kernelLog: run.kernelLog(), packets: host.submittedPackets().length, ms: performance.now() - t0 };
  run.dispose();
  return { ...out, verdict: verdict(loaded.spec.golden, out.tick, out.hash) };
}
