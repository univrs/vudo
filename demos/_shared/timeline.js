// Time travel for world Spirits (RFC 0003 §8: snapshot, restore, replay,
// state hash; P5). Pure: no DOM, no Node built-ins. Used by the God's Eye
// page and its runner, and by any later world page.
//
// Live side (`Timeline`): after every live frame() the host records the
// committed state hash for the tick it observed, and every `every` ticks it
// takes a snapshot through the guest's own exports (snapshot +
// snapshot_ptr). Nothing here computes a hash: every hash is the guest's
// state_hash_ptr value.
//
// Travel side (`travelTo`): to reach a past tick T, a separate instance
// restores the nearest snapshot at or before T (scratch_ptr + restore), is
// handed the live guest's VCIL kernel-input log (set_replay), and runs
// tick() T - snapshot_tick times. The reached hash is compared with the hash
// recorded live at T. Equal means the world is deterministic over that
// span; different is shown as a mismatch, never hidden.
//
// Ticks inside one frame(): a guest-owned loop may commit up to four ticks
// per frame(), so the live side only sees the hash at frame boundaries.
// Ticks that were never observed have no recorded hash; travel targets
// snap to observed ticks.

/**
 * @typedef {{tick:number, hash:string, bytes:Uint8Array}} Snapshot
 * @typedef {import('./spirit-run.js').SpiritRun} SpiritRun
 */

/** Exports a Spirit needs for time travel (world.core.v1 + P5 persistence). */
export const TRAVEL_EXPORTS = Object.freeze(['snapshot', 'snapshot_ptr', 'scratch_ptr', 'restore', 'input_log_ptr', 'input_log_len', 'set_replay', 'world_tick', 'state_hash_ptr']);

/** Missing travel exports of a run (empty = time travel available). @param {SpiritRun} run */
export const missingTravelExports = (run) => TRAVEL_EXPORTS.filter((n) => !run.has(n));

export class Timeline {
  /** @param {{every?: number, maxSnapshots?: number}} [opts] */
  constructor(opts = {}) {
    this.every = opts.every ?? 120;
    this.maxSnapshots = opts.maxSnapshots ?? 400;
    /** @type {Map<number, string>} tick -> state hash observed live */
    this.hashes = new Map();
    /** @type {Snapshot[]} ascending by tick */
    this.snapshots = [];
    this.lastTick = -1;
    this.firstTick = -1;
    /** @type {{tick:number, ok:boolean, reached:string, recorded:string}[]} */
    this.verdicts = [];
  }

  /**
   * Call after init() and after every live frame()/tick(). Records the hash
   * for a newly committed tick and snapshots on schedule.
   * @param {SpiritRun} run
   */
  observe(run) {
    const t = run.worldTick();
    if (t === this.lastTick) return;
    if (t < this.lastTick) this.reset();
    if (this.firstTick < 0) this.firstTick = t;
    this.hashes.set(t, run.stateHash());
    const last = this.snapshots.at(-1);
    if (!last || t - last.tick >= this.every) this.snapshot(run);
    this.lastTick = t;
  }

  /** Takes a snapshot now. @param {SpiritRun} run */
  snapshot(run) {
    const s = run.takeSnapshot();
    if (this.snapshots.length && this.snapshots.at(-1)?.tick === s.tick) return s;
    this.snapshots.push(s);
    if (this.snapshots.length > this.maxSnapshots) {
      // Thin the older half: keep every other one, so coverage stays even.
      const half = this.snapshots.length >> 1;
      this.snapshots = this.snapshots.filter((_, i) => i >= half || i % 2 === 0);
    }
    return s;
  }

  reset() {
    this.hashes.clear();
    this.snapshots = [];
    this.lastTick = -1;
    this.firstTick = -1;
    this.verdicts = [];
  }

  /** Nearest snapshot at or before `tick`, or null. @param {number} tick */
  nearest(tick) {
    let best = null;
    for (const s of this.snapshots) if (s.tick <= tick) best = s;
    return best;
  }

  /** The observed tick closest to `tick` that is not after it, or -1. @param {number} tick */
  snapTick(tick) {
    for (let t = Math.min(tick, this.lastTick); t >= this.firstTick; t--) if (this.hashes.has(t)) return t;
    return -1;
  }
}

/**
 * Brings `run` (a separate instance, already init()ed) to `target`:
 * restore the nearest snapshot, set_replay the VCIL log, tick() forward.
 * If `run` is already at or before `target` on the same replay, and no
 * closer snapshot exists, it just ticks forward.
 * @param {SpiritRun} run
 * @param {Timeline} tl
 * @param {Uint8Array} vcil the live guest's kernel-input log
 * @param {number} target
 * @returns {{tick:number, hash:string, recorded:string|null, ok:boolean|null, from:number, ticks:number, ms:number, status:number}}
 */
export function travelTo(run, tl, vcil, target) {
  const t0 = performance.now();
  const snap = tl.nearest(target);
  if (!snap) throw new Error(`no snapshot at or before tick ${target}`);
  const cur = run.worldTick();
  let from = cur;
  let status = 0;
  if (!(cur >= snap.tick && cur <= target && /** @type {any} */ (run).travelLog === vcil)) {
    status = run.restore(snap.bytes);
    if (status !== 0) return { tick: run.worldTick(), hash: run.stateHash(), recorded: null, ok: false, from: snap.tick, ticks: 0, ms: performance.now() - t0, status };
    if (run.stateHash() !== snap.hash) return { tick: run.worldTick(), hash: run.stateHash(), recorded: snap.hash, ok: false, from: snap.tick, ticks: 0, ms: performance.now() - t0, status };
    status = run.setReplay(vcil);
    if (status !== 0) return { tick: run.worldTick(), hash: run.stateHash(), recorded: null, ok: false, from: snap.tick, ticks: 0, ms: performance.now() - t0, status };
    /** @type {any} */ (run).travelLog = vcil;
    from = snap.tick;
  }
  let n = 0;
  while (run.worldTick() < target) {
    status = run.tick();
    n++;
    if (status !== 0 || n > 1e6) break;
  }
  const hash = run.stateHash();
  const recorded = tl.hashes.get(target) ?? null;
  const ok = recorded === null ? null : recorded === hash && run.worldTick() === target;
  if (ok !== null) tl.verdicts.push({ tick: target, ok, reached: hash, recorded: /** @type {string} */ (recorded) });
  return { tick: run.worldTick(), hash, recorded, ok, from, ticks: n, ms: performance.now() - t0, status };
}
