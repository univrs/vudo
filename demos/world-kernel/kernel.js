// JS wrapper over world_kernel.wasm (the Track A kernel built for
// wasm32-unknown-unknown through shim/). Plain ES module, WebAssembly API
// only: runs unmodified in the browser and in Node.

import { hex as toHex, unhex } from '../_shared/sha256.js';

/** Scenario ids exported by shim/src/lib.rs. */
export const SCENARIO = Object.freeze({
  APPENDIX_A: 0,
  CONFORMANCE: 1,
  SMALL_WORLD: 2,
});

/** 1-based RestoreError codes returned by wk_restore (declaration order). */
export const RESTORE_ERRORS = Object.freeze([
  null,
  'BadLength',
  'BadMagic',
  'UnsupportedMajor',
  'UnsupportedMinor',
  'ReservedNonZero',
  'WorldMismatch',
  'ProfileMismatch',
  'KernelMismatch',
  'TooManySlots',
  'InvalidSlot',
  'LiveCountMismatch',
  'Invalid',
  'NonCanonical',
  'HashMismatch',
]);

export { toHex, unhex as fromHex };

/**
 * @typedef {{index:number, generation:number, position:number[], velocity:number[]}} Entity
 */

/** One instance of the kernel module (one global world inside). */
export class WorldKernel {
  /** @param {WebAssembly.Instance} instance */
  constructor(instance) {
    this.x = /** @type {any} */ (instance.exports);
  }

  /**
   * @param {BufferSource} bytes world_kernel.wasm
   * @returns {Promise<WorldKernel>}
   */
  static async load(bytes) {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new WorldKernel(instance);
  }

  /** @param {number} ptr @param {number} len */
  bytes(ptr, len) {
    return new Uint8Array(this.x.memory.buffer, ptr, len).slice();
  }

  /** Last error text from the kernel (Debug format of the Rust error). */
  error() {
    return new TextDecoder().decode(this.bytes(this.x.wk_error_ptr(), this.x.wk_error_len()));
  }

  /** @param {number} scenario */
  init(scenario) {
    if (this.x.wk_init(scenario) !== 0) throw new Error(this.error());
  }

  /**
   * Runs up to n ticks of the scenario's input script.
   * @param {number} n
   * @returns {{committed:number, error:string|null}}
   */
  tick(n) {
    const committed = this.x.wk_tick(n);
    if (committed < 0) throw new Error(this.error());
    return { committed, error: committed < n ? this.error() : null };
  }

  /** Committed tick number. */
  tickCount() { return Number(this.x.wk_tick_count()); }
  /** Execution epoch. */
  epoch() { return Number(this.x.wk_epoch()); }
  /** Live entities. */
  liveCount() { return this.x.wk_live_count(); }
  /** Failed ticks recorded by the kernel. */
  failureCount() { return this.x.wk_failure_count(); }
  /** Committed state hash (SnapshotId), hex. */
  stateHash() { return toHex(this.bytes(this.x.wk_hash_ptr(), 32)); }
  /** WorldId, hex. */
  worldId() { return toHex(this.bytes(this.x.wk_world_id_ptr(), 32)); }

  /** Canonical snapshot bytes of the committed state. */
  snapshot() {
    const n = this.x.wk_snapshot();
    return this.bytes(this.x.wk_out_ptr(), n);
  }

  /** @returns {Entity[]} */
  entities() {
    const n = this.x.wk_entities();
    const b = this.bytes(this.x.wk_out_ptr(), n * 32);
    const v = new DataView(b.buffer);
    const out = [];
    for (let i = 0; i < n; i++) {
      const at = i * 32;
      const q = (/** @type {number} */ k) => v.getInt32(at + 8 + 4 * k, true);
      out.push({
        index: v.getUint32(at, true),
        generation: v.getUint32(at + 4, true),
        position: [q(0), q(1), q(2)],
        velocity: [q(3), q(4), q(5)],
      });
    }
    return out;
  }

  /**
   * Restores `snap` into a fresh world of the current scenario.
   * All-or-nothing: on error the current world is kept.
   * @param {Uint8Array} snap
   * @returns {{ok:boolean, code:number, error:string|null}}
   */
  restore(snap) {
    const p = this.x.wk_input_alloc(snap.length);
    new Uint8Array(this.x.memory.buffer, p, snap.length).set(snap);
    const code = this.x.wk_restore();
    return { ok: code === 0, code, error: code === 0 ? null : this.error() };
  }
}

/**
 * Runs the §21.1/§21.5 golden comparisons on the WASM build.
 * @param {WorldKernel} k
 * @param {{manifest_world_id:string, empty_world:string, ten_thousand_ticks:string,
 *          small_world:string, small_world_snapshot:string}} golden hex strings
 * @returns {{name:string, golden:string, actual:string, match:boolean}[]}
 */
export function conformance(k, golden) {
  const rows = [];
  const row = (/** @type {string} */ name, /** @type {string} */ want, /** @type {string} */ got) =>
    rows.push({ name, golden: want.trim(), actual: got, match: want.trim() === got });

  k.init(SCENARIO.CONFORMANCE);
  row('manifest_world_id', golden.manifest_world_id, k.worldId());
  row('empty_world', golden.empty_world, k.stateHash());
  const r = k.tick(10_000);
  row('ten_thousand_ticks', golden.ten_thousand_ticks,
    r.committed === 10_000 ? k.stateHash() : `failed after ${r.committed}: ${r.error}`);

  k.init(SCENARIO.SMALL_WORLD);
  const s = k.tick(4);
  row('small_world', golden.small_world,
    s.committed === 4 ? k.stateHash() : `failed after ${s.committed}: ${s.error}`);
  row('small_world_snapshot', golden.small_world_snapshot, toHex(k.snapshot()));
  return rows;
}
