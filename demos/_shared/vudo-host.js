// Browser host for the `vudo_world_v1` ABI (RFC 0.2.2 Phase P3b, §10-§11,
// §14.2). Plain ES module with JSDoc types; WebAssembly API only, so it
// runs unmodified in browsers and in Node.
//
// It mirrors the native reference host in univrs-dol
// `worlds/host/native/src/*.rs` (P3a) operation by operation: same
// validation order, status codes, record layouts, handle encoding,
// capability states, async asset lifecycle, monotonic clock and packet
// copy. `worlds/abi/vudo-world-v1.toml` is the source of truth; the
// conformance runner checks every constant below against a vendored copy.
//
// Platform differences from the native host, and how they are closed:
//
// * JS import functions are untyped, so WebAssembly would link a guest that
//   imports e.g. `host_gpu_destroy` as (i64) -> i32. `linkCheck` parses the
//   guest's type and import sections and rejects any `vudo_world_v1` import
//   whose name or signature differs from FUNCTIONS (the §20.1 linker check).
// * There is no Drop: `WorldHost.dispose()` frees the slots the instance
//   still owns in the realm-wide handle tables. A host that is never
//   disposed keeps its slots until the realm ends.
// * SHA-256 is computed by a synchronous JS implementation (`sha256.js`)
//   because WebCrypto is async-only and host imports are synchronous.
//
// Rendering backends (RFC 0003 §14.3, P4). By default `host_gpu_*` is the
// headless fake: it validates, keeps the handles and records every packet.
// `setGpuBackend()` attaches a real renderer (gpu-webgpu.js, gpu-webgl2.js).
// The backend is told about a resource or packet only AFTER the host has
// validated it and committed the state change, and it receives host-owned
// copies. Backend exceptions are logged and swallowed: a backend can never
// change a status code or skip validation. `setPointerLockAdapter()` plugs
// the browser Pointer Lock API into host_pointer_lock the same way (it runs
// after the enable check and may only answer SUCCESS, CAPABILITY_DENIED or
// RESOURCE_UNAVAILABLE).

import { sha256, hex } from './sha256.js';

// ---------------------------------------------------------------------------
// §10.5 status codes
// ---------------------------------------------------------------------------

/** @type {Readonly<Record<string, number>>} */
export const STATUS = Object.freeze({
  SUCCESS: 0,
  CAPABILITY_DENIED: -1,
  INVALID_ARGUMENT: -2,
  RESOURCE_UNAVAILABLE: -3,
  RESOURCE_LIMIT: -4,
  VERSION_MISMATCH: -5,
  INTERNAL_ERROR: -6,
  STALE_HANDLE: -7,
  BUFFER_TOO_SMALL: -8,
  OUT_OF_BOUNDS: -9,
  NOT_FOUND: -10,
  SIGNATURE_INVALID: -11,
  PENDING: 1,
});
const S = STATUS;

/** Status name for a code. @param {number} code */
export function statusName(code) {
  for (const [k, v] of Object.entries(STATUS)) if (v === code) return k;
  return String(code);
}

// ---------------------------------------------------------------------------
// §11.1 capability states and families
// ---------------------------------------------------------------------------

/** @type {Readonly<Record<string, number>>} */
export const CAP_STATE = Object.freeze({
  UNKNOWN: 0,
  REGISTERED: 1,
  IMPLEMENTED: 2,
  GRANTED: 3,
  DENIED: 4,
  UNAVAILABLE: 5,
});

/**
 * Families in ABI TOML order. `implemented` is this browser host's answer
 * (same as native: physics, storage and identity are REGISTERED only).
 * @type {ReadonlyArray<{name:string, query:string, implemented:boolean}>}
 */
export const FAMILIES = Object.freeze([
  { name: 'world.core.v1', query: 'world.core', implemented: true },
  { name: 'world.time.v1', query: 'world.time', implemented: true },
  { name: 'world.input.v1', query: 'world.input', implemented: true },
  { name: 'world.render.v1', query: 'world.render', implemented: true },
  { name: 'world.physics.v1', query: 'world.physics', implemented: false },
  { name: 'world.asset.v1', query: 'world.asset', implemented: true },
  { name: 'world.storage.v1', query: 'world.storage', implemented: false },
  { name: 'world.identity.v1', query: 'world.identity', implemented: false },
  { name: 'world.network.v1', query: 'world.network', implemented: true },
  // RFC 0010: no imports; a host plays the sound events a world records.
  // Implemented once the player wires _shared/sound.js in.
  { name: 'world.sound.v1', query: 'world.sound', implemented: false },
]);

/**
 * Canonical query name (`world.render`) for a versioned or query name.
 * @param {string} name
 * @returns {string|null}
 */
export function familyQuery(name) {
  const stem = name.endsWith('.v1') ? name.slice(0, -3) : name;
  return FAMILIES.some((f) => f.query === stem) ? stem : null;
}

/** What a call returns in `state`: SUCCESS means proceed. @param {number} state */
export function gateStatus(state) {
  switch (state) {
    case CAP_STATE.GRANTED: return S.SUCCESS;
    case CAP_STATE.IMPLEMENTED:
    case CAP_STATE.DENIED: return S.CAPABILITY_DENIED;
    case CAP_STATE.REGISTERED:
    case CAP_STATE.UNAVAILABLE: return S.RESOURCE_UNAVAILABLE;
    default: return S.NOT_FOUND;
  }
}

/** @typedef {'granted'|'denied'|'undecided'} Decision */

/** Per-instance policy: a default decision plus per-family overrides. */
export class CapabilityPolicy {
  /** @param {Decision} [dflt] */
  constructor(dflt = 'granted') {
    /** @type {Decision} */
    this.default = dflt;
    /** @type {Map<string, Decision>} */
    this.perFamily = new Map();
  }

  /** @param {string} family versioned or query name @param {Decision} d */
  set(family, d) {
    const q = familyQuery(family);
    if (!q) throw new Error(`unknown family ${family}`);
    this.perFamily.set(q, d);
    return this;
  }

  /** @param {string} query @returns {Decision} */
  decision(query) {
    if (query === 'world.core') return 'granted';
    return this.perFamily.get(query) ?? this.default;
  }
}

/**
 * Effective state, precedence per the ABI TOML: not implemented, denied,
 * unavailable, granted, else implemented. world.core is always GRANTED.
 * @param {string} query @param {boolean} implemented @param {boolean} unavailable
 * @param {Decision} decision
 */
export function effectiveState(query, implemented, unavailable, decision) {
  if (query === 'world.core') return CAP_STATE.GRANTED;
  if (!implemented) return CAP_STATE.REGISTERED;
  if (decision === 'denied') return CAP_STATE.DENIED;
  if (unavailable) return CAP_STATE.UNAVAILABLE;
  if (decision === 'granted') return CAP_STATE.GRANTED;
  return CAP_STATE.IMPLEMENTED;
}

// ---------------------------------------------------------------------------
// Records, limits, async lifecycle
// ---------------------------------------------------------------------------

/**
 * @typedef {{name:string, version:number, size:number, align:number, variable:boolean}} RecordLayout
 */
/** @param {string} name @param {number} version @param {number} size @param {number} align @param {boolean} variable @returns {RecordLayout} */
const rec = (name, version, size, align, variable) =>
  Object.freeze({ name, version, size, align, variable });

/** Every record, in ABI TOML order. */
export const RECORDS = Object.freeze({
  HEADER: rec('Header', 0, 8, 4, false),
  RESULT_RECORD: rec('ResultRecord', 1, 24, 4, false),
  CAPABILITY_INFO: rec('CapabilityInfo', 1, 24, 4, false),
  SURFACE_INFO: rec('SurfaceInfo', 1, 24, 4, false),
  INPUT_SNAPSHOT: rec('InputSnapshot', 1, 16, 8, true),
  INPUT_EVENT: rec('InputEvent', 1, 32, 8, false),
  MESH_DESC: rec('MeshDesc', 1, 24, 4, true),
  TEXTURE_DESC: rec('TextureDesc', 1, 24, 4, true),
  MATERIAL_DESC: rec('MaterialDesc', 1, 24, 4, false),
  RENDER_PACKET: rec('RenderPacket', 1, 184, 8, true),
  RENDER_ITEM: rec('RenderItem', 1, 48, 4, false),
  RENDER_LIGHT: rec('RenderLight', 1, 32, 4, false),
  MOVE_CHARACTER_REQUEST: rec('MoveCharacterRequest', 1, 64, 8, false),
  MOVE_CHARACTER_RESULT: rec('MoveCharacterResult', 1, 56, 8, false),
  RAYCAST_REQUEST: rec('RaycastRequest', 1, 64, 8, false),
  RAYCAST_RESULT: rec('RaycastResult', 1, 32, 4, false),
});
const R = RECORDS;

/** `[world_v1.limits]`. */
export const LIMITS = Object.freeze({
  max_capability_name: 64,
  max_render_items: 65536,
  max_render_lights: 256,
  max_mesh_vertices: 1048576,
  max_mesh_indices: 3145728,
  max_texture_dim: 8192,
  max_crypto_context: 255,
  content_hash_len: 32,
  world_id_len: 32,
  ed25519_key_len: 32,
  ed25519_sig_len: 64,
});

/** `[world_v1.async]` state codes, written to ResultRecord.state. */
export const LIFECYCLE = Object.freeze({
  NONE: 0, REQUESTED: 1, PENDING: 2, READY: 3, FAILED: 4, CONSUMED: 5,
});

/** ResultRecord Header.flags bit 0 on host_asset_poll. */
export const CANCEL_FLAG = 1;
/** `[world_v1.async] default_timeout_us`. */
export const DEFAULT_TIMEOUT_US = 5_000_000;

// ---------------------------------------------------------------------------
// Functions (§10.6) with their exact wasm signatures
// ---------------------------------------------------------------------------

/** Import module name. */
export const MODULE = 'vudo_world_v1';

/** @typedef {{name:string, family:string, params:string[], result:string}} FnSig */

/** @type {ReadonlyArray<FnSig>} */
export const FUNCTIONS = Object.freeze([
  { name: 'host_capability_query', family: 'world.core.v1', params: ['i32', 'i32', 'i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_rule_check', family: 'world.core.v1', params: ['i32'], result: 'i32' },
  { name: 'host_time_monotonic_us', family: 'world.time.v1', params: [], result: 'i64' },
  { name: 'host_input_poll', family: 'world.input.v1', params: ['i32', 'i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_pointer_lock', family: 'world.input.v1', params: ['i32'], result: 'i32' },
  { name: 'host_surface_info', family: 'world.render.v1', params: ['i32', 'i32'], result: 'i32' },
  { name: 'host_gpu_create_mesh', family: 'world.render.v1', params: ['i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_gpu_create_texture', family: 'world.render.v1', params: ['i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_gpu_create_material', family: 'world.render.v1', params: ['i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_gpu_destroy', family: 'world.render.v1', params: ['i32'], result: 'i32' },
  { name: 'host_gpu_submit', family: 'world.render.v1', params: ['i32', 'i32'], result: 'i32' },
  { name: 'host_physics_move_character', family: 'world.physics.v1', params: ['i32', 'i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_physics_raycast', family: 'world.physics.v1', params: ['i32', 'i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_asset_request', family: 'world.asset.v1', params: ['i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_asset_poll', family: 'world.asset.v1', params: ['i32', 'i32', 'i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_world_fetch', family: 'world.network.v1', params: ['i32', 'i32', 'i32', 'i32', 'i32', 'i32'], result: 'i32' },
  { name: 'host_crypto_verify', family: 'world.identity.v1', params: ['i32', 'i32', 'i32', 'i32', 'i32', 'i32', 'i32', 'i32'], result: 'i32' },
]);

// ---------------------------------------------------------------------------
// Handles (§10.8)
// ---------------------------------------------------------------------------

/**
 * Handle bit layout and families, mirrored in `[world_v1.handles]`:
 * index bits 0..15, generation bits 16..25, family bits 26..31.
 */
export const HANDLE = Object.freeze({
  GENERATION_SHIFT: 16,
  FAMILY_SHIFT: 26,
  MAX_GENERATION: 1023,
  MAX_INDEX: 0xffff,
  FAMILY_MESH: 1,
  FAMILY_TEXTURE: 2,
  FAMILY_MATERIAL: 3,
  FAMILY_ASSET_REQUEST: 4,
  FAMILY_PHYSICS_BODY: 5,
});
const H = HANDLE;

/** @typedef {{family:number, generation:number, index:number}} HandleParts */

/** Packs handle fields into the wire u32. @param {HandleParts} p */
export function encodeHandle(p) {
  return (((p.family & 0x3f) << H.FAMILY_SHIFT)
    | ((p.generation & 0x3ff) << H.GENERATION_SHIFT)
    | (p.index & 0xffff)) >>> 0;
}

/** Unpacks a wire u32. @param {number} h @returns {HandleParts} */
export function decodeHandle(h) {
  const u = h >>> 0;
  return {
    family: (u >>> H.FAMILY_SHIFT) & 0x3f,
    generation: (u >>> H.GENERATION_SHIFT) & 0x3ff,
    index: u & 0xffff,
  };
}

/** Thrown inside the host to return a status; never escapes to the guest. */
class Status {
  /** @param {number} code */
  constructor(code) { this.code = code; }
}
/** @param {number} code @returns {never} */
const fail = (code) => { throw new Status(code); };

let nextInstanceId = 1;
/** A realm-unique instance id, never reused (native `InstanceId`). */
export function newInstanceId() { return nextInstanceId++; }

/**
 * One family's slot table (native `SlotTable`). The realm keeps one per
 * family, shared by every WorldHost (see `sharedSlots`). Each live slot
 * records its owning instance, so a handle presented by another instance
 * is rejected exactly. A slot freed at MAX_GENERATION is retired (no ABA).
 */
export class SlotTable {
  /** @param {number} family */
  constructor(family) {
    this.family = family;
    /** @type {{generation:number, owner:number}[]} owner 0 = free or retired */
    this.slots = [];
    /** @type {number[]} */
    this.free = [];
    this.live = 0;
  }

  /** True if no slot is free and the index space is used up. */
  isFull() { return this.free.length === 0 && this.slots.length > H.MAX_INDEX; }

  /** @param {number} owner @returns {number} handle */
  alloc(owner) {
    if (this.isFull()) fail(S.RESOURCE_LIMIT);
    let index = this.free.pop();
    if (index === undefined) {
      this.slots.push({ generation: 0, owner: 0 });
      index = this.slots.length - 1;
    }
    const slot = this.slots[index];
    slot.owner = owner;
    this.live++;
    return encodeHandle({ family: this.family, generation: slot.generation, index });
  }

  /**
   * Slot index of a live handle owned by `owner`, else STALE_HANDLE (null,
   * wrong family, unknown, freed, retired, stale generation, other owner).
   * @param {number} owner @param {number} handle @returns {number}
   */
  indexOf(owner, handle) {
    const h = handle >>> 0;
    const p = decodeHandle(h);
    if (h === 0 || p.family !== this.family) fail(S.STALE_HANDLE);
    const s = this.slots[p.index];
    if (!s || s.owner !== owner || s.generation !== p.generation) fail(S.STALE_HANDLE);
    return p.index;
  }

  /** @param {number} owner @param {number} handle @returns {number} index */
  freeHandle(owner, handle) {
    const i = this.indexOf(owner, handle);
    this.release(i);
    return i;
  }

  /** Frees slot `i`: bumps its generation, or retires it. @param {number} i */
  release(i) {
    const slot = this.slots[i];
    if (slot.owner === 0) return;
    slot.owner = 0;
    this.live--;
    if (slot.generation < H.MAX_GENERATION) {
      slot.generation++;
      this.free.push(i);
    }
  }
}

/** @type {Map<number, SlotTable>} */
const SHARED = new Map();
/** The realm-wide slot table for `family`. @param {number} family */
export function sharedSlots(family) {
  let t = SHARED.get(family);
  if (!t) SHARED.set(family, t = new SlotTable(family));
  return t;
}

/**
 * One instance's view of a family (native `HandleTable`): its values by
 * slot index, over the shared SlotTable.
 * @template T
 */
export class HandleTable {
  /** @param {number} family @param {number} owner @param {number} budget */
  constructor(family, owner, budget) {
    this.family = family;
    this.owner = owner;
    /** @type {Map<number, T>} */
    this.values = new Map();
    this.budget = budget;
  }

  /** Live entries this instance owns. */
  get live() { return this.values.size; }

  /** Fails with RESOURCE_LIMIT if one more entry would exceed the budget. */
  checkBudget() {
    if (this.values.size >= this.budget || sharedSlots(this.family).isFull()) fail(S.RESOURCE_LIMIT);
  }

  /** @param {T} value @returns {number} handle */
  insert(value) {
    if (this.values.size >= this.budget) fail(S.RESOURCE_LIMIT);
    const h = sharedSlots(this.family).alloc(this.owner);
    this.values.set(decodeHandle(h).index, value);
    return h;
  }

  /** @param {number} handle @returns {T} */
  get(handle) {
    return /** @type {T} */ (this.values.get(sharedSlots(this.family).indexOf(this.owner, handle)));
  }

  /** Removes the entry and invalidates `handle`. @param {number} handle @returns {T} */
  remove(handle) {
    const i = sharedSlots(this.family).freeHandle(this.owner, handle);
    const value = /** @type {T} */ (this.values.get(i));
    this.values.delete(i);
    return value;
  }

  /** Live [handle, value] pairs this instance owns. @returns {[number, T][]} */
  entries() {
    const t = sharedSlots(this.family);
    return [...this.values].map(([i, v]) => [encodeHandle({ family: this.family, generation: t.slots[i].generation, index: i }), v]);
  }

  /** Frees every slot this instance still owns (native `Drop`). */
  releaseAll() {
    const t = sharedSlots(this.family);
    for (const i of this.values.keys()) t.release(i);
    this.values.clear();
  }
}

// ---------------------------------------------------------------------------
// Clocks
// ---------------------------------------------------------------------------

/** @typedef {{rawUs(): number}} Clock */

/** Test clock advanced by hand (microseconds). */
export class ManualClock {
  constructor() { this.us = 0; }
  rawUs() { return this.us; }
  /** @param {number} us */
  advance(us) { this.us += us; }
  /** May go backwards; the host clamps it. @param {number} us */
  set(us) { this.us = us; }
}

/** Real monotonic clock (performance.now) with origin at creation. @returns {Clock} */
export function systemClock() {
  const origin = performance.now();
  return { rawUs: () => Math.floor((performance.now() - origin) * 1000) };
}

// ---------------------------------------------------------------------------
// Guest memory validation (§10.4 steps 3-11)
// ---------------------------------------------------------------------------

/** @typedef {{start:number, end:number}} Range */
const HEADER_SIZE = 8;
const RECORD_VERSION = 1;

/** A view of guest linear memory for the duration of one call. */
class Guest {
  /** @param {WebAssembly.Memory} memory */
  constructor(memory) {
    this.bytes = new Uint8Array(memory.buffer);
    this.dv = new DataView(memory.buffer);
  }

  /**
   * Order: negative pointer (OUT_OF_BOUNDS), negative length
   * (INVALID_ARGUMENT), u32 overflow and bounds (OUT_OF_BOUNDS), alignment
   * (INVALID_ARGUMENT, skipped when empty).
   * @param {number} ptr @param {number} len @param {number} align @returns {Range}
   */
  range(ptr, len, align) {
    if (ptr < 0) fail(S.OUT_OF_BOUNDS);
    if (len < 0) fail(S.INVALID_ARGUMENT);
    const end = ptr + len;
    if (end > 0xffffffff) fail(S.OUT_OF_BOUNDS);
    if (end > this.bytes.length) fail(S.OUT_OF_BOUNDS);
    if (len > 0 && ptr % align !== 0) fail(S.INVALID_ARGUMENT);
    return { start: ptr, end };
  }

  /** @param {Range} r */
  header(r) {
    return { version: this.u16(r.start), flags: this.u16(r.start + 2), size: this.u32(r.start + 4) };
  }

  /** Input record header (steps 8, 9, 11). @param {Range} r @param {number} fixed @param {boolean} variable @param {number} flagsMask */
  checkIn(r, fixed, variable, flagsMask) {
    const len = r.end - r.start;
    if (len < HEADER_SIZE) fail(S.INVALID_ARGUMENT);
    const h = this.header(r);
    if (h.version !== RECORD_VERSION) fail(S.VERSION_MISMATCH);
    if (h.size !== len || (h.flags & ~flagsMask) !== 0) fail(S.INVALID_ARGUMENT);
    if (len < fixed || (!variable && len !== fixed)) fail(S.INVALID_ARGUMENT);
    return h;
  }

  /** Guest pre-filled output header (steps 9-11). @param {Range} r @param {number} size @param {number} flagsMask */
  checkOut(r, size, flagsMask) {
    const len = r.end - r.start;
    if (len < HEADER_SIZE) fail(S.BUFFER_TOO_SMALL);
    const h = this.header(r);
    if (h.version !== RECORD_VERSION) fail(S.VERSION_MISMATCH);
    if (len < size) fail(S.BUFFER_TOO_SMALL);
    if (h.size !== size || (h.flags & ~flagsMask) !== 0) fail(S.INVALID_ARGUMENT);
    return h;
  }

  /** ResultRecord v1 body; header untouched. @param {Range} r @param {number} status @param {number} len @param {number} required @param {number} state */
  writeResult(r, status, len, required, state) {
    this.dv.setInt32(r.start + 8, status, true);
    this.dv.setUint32(r.start + 12, len, true);
    this.dv.setUint32(r.start + 16, required, true);
    this.dv.setUint32(r.start + 20, state, true);
  }

  /** @param {number} at */ u16(at) { return this.dv.getUint16(at, true); }
  /** @param {number} at */ u32(at) { return this.dv.getUint32(at, true); }
  /** @param {number} at @param {number} v */ putU32(at, v) { this.dv.setUint32(at, v >>> 0, true); }
  /** Owned copy of a range. @param {Range} r */ copy(r) { return this.bytes.slice(r.start, r.end); }
}

/** Two non-empty output ranges of one call must not overlap. @param {Range} a @param {Range} b */
function disjoint(a, b) {
  if (a.end > a.start && b.end > b.start && a.start < b.end && b.start < a.end) fail(S.INVALID_ARGUMENT);
}

/** Little-endian readers over an owned copy. */
const le = {
  /** @param {Uint8Array} b @param {number} at */
  u16: (b, at) => b[at] | (b[at + 1] << 8),
  /** @param {Uint8Array} b @param {number} at */
  u32: (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0,
  /** @param {Uint8Array} b @param {number} at */
  u64: (b, at) => new DataView(b.buffer, b.byteOffset).getBigUint64(at, true),
  /** @param {Uint8Array} b @param {number} at */
  f32: (b, at) => new DataView(b.buffer, b.byteOffset).getFloat32(at, true),
  /** @param {Uint8Array} b @param {number} at @param {number} n */
  finite(b, at, n) {
    const dv = new DataView(b.buffer, b.byteOffset);
    for (let i = 0; i < n; i++) if (!Number.isFinite(dv.getFloat32(at + 4 * i, true))) return false;
    return true;
  },
};

// ---------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------

/**
 * @typedef {{width_px:number, height_px:number, scale_milli:number, refresh_mhz:number}} Surface
 * @typedef {{
 *   surface: Surface,
 *   unavailable: Set<string>,
 *   clock: Clock,
 *   asset_latency_polls: number,
 *   asset_timeout_us: number,
 *   gpu_budget: number,
 *   max_pending_assets: number,
 *   input_queue_cap: number,
 * }} HostConfig
 * @typedef {{kind:number, modifiers:number, code:number, x:number, y:number}} InputEvent
 * @typedef {{bytes:Uint8Array, frame_id:bigint, item_count:number, light_count:number}} RecordedPacket
 * @typedef {{kind:'requested'}|{kind:'pending', polls:number}|{kind:'ready', bytes:Uint8Array}|{kind:'failed', code:number}} AssetState
 * @typedef {{hash:string, deadline_us:number, state:AssetState}} AssetRequest
 * @typedef {{
 *   name?: string,
 *   createMesh?(handle: number, desc: Uint8Array): void,
 *   createTexture?(handle: number, desc: Uint8Array): void,
 *   createMaterial?(handle: number, desc: Uint8Array): void,
 *   destroy?(handle: number): void,
 *   submit?(packet: Uint8Array): void,
 *   reset?(): void,
 * }} GpuBackend
 *   Real renderer behind host_gpu_*. Every argument is a validated,
 *   host-owned copy; handles are already live (or already freed, for
 *   destroy). Return values are ignored and exceptions are swallowed.
 */

/**
 * Default host configuration (native `HostConfig::default`).
 * @param {Partial<HostConfig>} [over]
 * @returns {HostConfig}
 */
export function defaultConfig(over = {}) {
  return {
    surface: { width_px: 1280, height_px: 720, scale_milli: 1000, refresh_mhz: 60_000 },
    unavailable: new Set(),
    clock: systemClock(),
    asset_latency_polls: 1,
    asset_timeout_us: DEFAULT_TIMEOUT_US,
    gpu_budget: 4096,
    max_pending_assets: 64,
    input_queue_cap: 1024,
    ...over,
  };
}

/** Export-name prefix of a world's rule checks (RFC 0007). */
export const RULE_EXPORT_PREFIX = 'dol_rule.';
/** VCIL v3 rule_failure event kind. */
const RULE_FAILURE = 0x8002;
/** host_rule_check: the check failed and the host logged it. */
const RULE_FAILED = 2;
const utf8 = new TextEncoder();
/** Orders strings by their UTF-8 bytes, as the native hosts sort. @param {string} a @param {string} b */
function byUtf8(a, b) {
  const x = utf8.encode(a), y = utf8.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/** Everything one guest instance can reach (native `HostState`). */
export class WorldHost {
  /**
   * @param {CapabilityPolicy} [policy]
   * @param {HostConfig} [config]
   */
  constructor(policy = new CapabilityPolicy('granted'), config = defaultConfig()) {
    this.instance = newInstanceId();
    this.policy = policy;
    this.config = { ...config, unavailable: new Set([...config.unavailable].map((f) => familyQuery(f) ?? f)) };
    this.lastTimeUs = 0;
    /** @type {{seq:number, t:number, e:InputEvent}[]} */
    this.input = [];
    this.inputDropped = 0;
    this.nextSequence = 1;
    this.pointerLocked = false;
    /** @type {HandleTable<Uint8Array>} */
    this.meshes = new HandleTable(H.FAMILY_MESH, this.instance, config.gpu_budget);
    /** @type {HandleTable<Uint8Array>} */
    this.textures = new HandleTable(H.FAMILY_TEXTURE, this.instance, config.gpu_budget);
    /** @type {HandleTable<Uint8Array>} */
    this.materials = new HandleTable(H.FAMILY_MATERIAL, this.instance, config.gpu_budget);
    /** @type {HandleTable<AssetRequest>} */
    this.requests = new HandleTable(H.FAMILY_ASSET_REQUEST, this.instance, config.max_pending_assets);
    /** @type {RecordedPacket[]} */
    this.packets = [];
    /** @type {Map<string, {bytes:Uint8Array, digest:string}|'stalled'>} */
    this.assets = new Map();
    /** @type {Map<string, Uint8Array>} */
    this.worlds = new Map();
    /** @type {WebAssembly.Memory|null} */
    this.memory = null;
    /** The guest's exports, for host_rule_check. @type {WebAssembly.Exports|null} */
    this.exports = null;
    /** Rule-check export names, sorted by UTF-8 bytes (V3). @type {string[]} */
    this.rules = [];
    this.disposed = false;
    /** @type {GpuBackend|null} null = headless fake */
    this.gpu = null;
    /** Packets kept in `packets`; the newest win. Infinity for the fake. */
    this.packetHistory = Infinity;
    /** @type {((enable: boolean) => number)|null} */
    this.pointerLockAdapter = null;
  }

  /**
   * Attaches a real renderer behind host_gpu_* (null restores the headless
   * fake). Call between guest calls. Resources that are already live are
   * announced to the new backend (textures, then meshes, then materials),
   * so a backend can be swapped mid-run, e.g. WebGPU lost -> WebGL2.
   * `packetHistory` bounds `packets` for long-running pages; the fake keeps
   * every packet.
   * @param {GpuBackend|null} backend @param {{packetHistory?: number}} [opts]
   */
  setGpuBackend(backend, opts = {}) {
    this.gpu = backend;
    this.packetHistory = opts.packetHistory ?? (backend ? 1 : Infinity);
    for (const [h, d] of this.textures.entries()) this.notifyGpu('createTexture', h, d);
    for (const [h, d] of this.meshes.entries()) this.notifyGpu('createMesh', h, d);
    for (const [h, d] of this.materials.entries()) this.notifyGpu('createMaterial', h, d);
  }

  /**
   * Pointer Lock API adapter for host_pointer_lock. Runs after the enable
   * argument is validated; its status is the call's status, and
   * `pointerLocked` changes only on SUCCESS. Any other answer is mapped to
   * RESOURCE_UNAVAILABLE so an adapter cannot invent a status.
   * @param {((enable: boolean) => number)|null} fn
   */
  setPointerLockAdapter(fn) { this.pointerLockAdapter = fn; }

  /**
   * Tells the backend about an already-validated, already-committed change.
   * Never throws and never affects the status the guest sees.
   * @param {'createMesh'|'createTexture'|'createMaterial'|'destroy'|'submit'|'reset'} op
   * @param {...any} args
   */
  notifyGpu(op, ...args) {
    const b = this.gpu;
    if (!b) return;
    try {
      /** @type {any} */ (b)[op]?.(...args);
    } catch (e) {
      console.error(`gpu backend ${b.name ?? ''} ${op} failed (status unaffected)`, e);
    }
  }

  // ----- embedder API ----------------------------------------------------

  /**
   * Frees every handle slot this instance still owns (native `Drop`), so
   * its handles go stale. The host must not be used afterwards.
   */
  dispose() {
    if (!this.disposed) {
      for (const t of [this.meshes, this.textures, this.materials, this.requests]) t.releaseAll();
      this.notifyGpu('reset');
    }
    this.disposed = true;
  }

  /** Binds the instance whose exported `memory` the host reads. @param {WebAssembly.Instance} instance */
  bind(instance) {
    const m = instance.exports.memory;
    this.memory = m instanceof WebAssembly.Memory ? m : null;
    this.exports = instance.exports;
    this.rules = Object.keys(instance.exports).filter((n) => n.startsWith(RULE_EXPORT_PREFIX)).sort(byUtf8);
  }

  /**
   * host_rule_check (RFC 0007, roadmap V3): runs rule check `index` and
   * returns 1 (holds) or 0 (violated). A check that throws (aux 1) or returns
   * anything but 0 or 1 (aux 3) is logged as a rule_failure through the
   * guest's vcil_record_event, and 2 is returned. The browser meters no
   * fuel, so it never records aux 2; compiled checks are loop-free.
   * @param {number} index
   */
  opRuleCheck(index) {
    const name = this.rules[index];
    const check = name === undefined ? undefined : this.exports?.[name];
    if (typeof check !== 'function') return S.INVALID_ARGUMENT;
    let aux;
    try {
      const r = check.length === 0 ? check() : undefined;
      if (r === 1 || r === 0) return r;
      aux = 3;
    } catch {
      aux = 1;
    }
    const record = this.exports?.vcil_record_event;
    if (typeof record !== 'function') return S.RESOURCE_UNAVAILABLE;
    let s;
    try { s = record(RULE_FAILURE, aux, index, 0, 0, 0); } catch { return S.INTERNAL_ERROR; }
    if (s === S.SUCCESS) return RULE_FAILED;
    return typeof s === 'number' && s < 0 ? s : S.INTERNAL_ERROR;
  }

  /** §11.3: only between guest calls. @param {string} family @param {Decision} d */
  setPolicy(family, d) { this.policy.set(family, d); }

  /** @param {string} family @param {boolean} unavailable */
  setUnavailable(family, unavailable) {
    const q = familyQuery(family);
    if (!q) throw new Error(`unknown family ${family}`);
    if (unavailable) this.config.unavailable.add(q);
    else this.config.unavailable.delete(q);
  }

  /** Effective §11.1 state. @param {string} family */
  capabilityState(family) {
    const q = familyQuery(family);
    if (!q) return CAP_STATE.UNKNOWN;
    const f = /** @type {{implemented:boolean}} */ (FAMILIES.find((x) => x.query === q));
    return effectiveState(q, f.implemented, this.config.unavailable.has(q), this.policy.decision(q));
  }

  /** Queues an input event; drops the oldest when full. @param {InputEvent} e */
  pushInput(e) {
    if (this.input.length >= this.config.input_queue_cap) {
      this.input.shift();
      this.inputDropped = Math.min(this.inputDropped + 1, 0xffffffff);
    }
    const t = this.nowUs();
    this.input.push({ seq: this.nextSequence, t, e });
    this.nextSequence = (this.nextSequence + 1) >>> 0;
  }

  /** Adds bytes to the content store; returns the SHA-256 hex. @param {Uint8Array} bytes */
  insertAsset(bytes) {
    const copy = bytes.slice();
    const digest = hex(sha256(copy));
    this.assets.set(digest, { bytes: copy, digest });
    return digest;
  }

  /**
   * Stores `source` under `hashHex` unchecked (stalled requests, integrity
   * failures). The digest of the bytes is computed now; the bytes are a
   * host-owned copy, so this equals hashing at poll time.
   * @param {string} hashHex @param {Uint8Array|'stalled'} source
   */
  insertAssetRaw(hashHex, source) {
    const key = hashHex.toLowerCase();
    if (source === 'stalled') this.assets.set(key, 'stalled');
    else {
      const copy = source.slice();
      this.assets.set(key, { bytes: copy, digest: hex(sha256(copy)) });
    }
  }

  /** @param {string} worldIdHex @param {Uint8Array} bytes */
  insertWorld(worldIdHex, bytes) { this.worlds.set(worldIdHex.toLowerCase(), bytes.slice()); }

  /** @returns {readonly RecordedPacket[]} */
  submittedPackets() { return this.packets; }

  /** @returns {[number, number, number]} live (mesh, texture, material) */
  liveGpuResources() { return [this.meshes.live, this.textures.live, this.materials.live]; }

  liveAssetRequests() { return this.requests.live; }

  // ----- internals -------------------------------------------------------

  /** @param {string} family */
  gate(family) { return gateStatus(this.capabilityState(family)); }

  nowUs() {
    const t = Math.max(this.config.clock.rawUs(), this.lastTimeUs, 0);
    this.lastTimeUs = t;
    return t;
  }

  /**
   * Gate, then memory (step 2), then `f`. A thrown Status becomes the
   * return value. Any other exception is a host bug: INTERNAL_ERROR.
   * @param {string} family @param {(g: Guest) => number} f
   */
  withGuest(family, f) {
    const s = this.gate(family);
    if (s !== S.SUCCESS) return s;
    if (!this.memory) return S.OUT_OF_BOUNDS;
    return this.run(() => f(new Guest(/** @type {WebAssembly.Memory} */ (this.memory))));
  }

  /** @param {string} family @param {() => number} f */
  gated(family, f) {
    const s = this.gate(family);
    if (s !== S.SUCCESS) return s;
    return this.run(f);
  }

  /** @param {() => number} f */
  run(f) {
    try {
      return f();
    } catch (e) {
      if (e instanceof Status) return e.code;
      console.error('vudo-host internal error', e);
      return S.INTERNAL_ERROR;
    }
  }

  /** The import object for `WebAssembly.instantiate`. */
  imports() {
    const ix = /** @type {Record<string, Function>} */ ({
      host_capability_query: (/** @type {number} */ np, /** @type {number} */ nl, /** @type {number} */ v, /** @type {number} */ rp, /** @type {number} */ rl) =>
        this.withGuest('world.core', (g) => this.opCapabilityQuery(g, np, nl, v, rp, rl)),
      host_rule_check: (/** @type {number} */ index) => this.gated('world.core', () => this.opRuleCheck(index)),
      host_time_monotonic_us: () => {
        const s = this.gate('world.time');
        return BigInt(s === S.SUCCESS ? this.nowUs() : s);
      },
      host_input_poll: (/** @type {number} */ bp, /** @type {number} */ bc, /** @type {number} */ rp, /** @type {number} */ rl) =>
        this.withGuest('world.input', (g) => this.opInputPoll(g, bp, bc, rp, rl)),
      host_pointer_lock: (/** @type {number} */ enable) =>
        this.gated('world.input', () => this.opPointerLock(enable)),
      host_surface_info: (/** @type {number} */ p, /** @type {number} */ l) =>
        this.withGuest('world.render', (g) => this.opSurfaceInfo(g, p, l)),
      host_gpu_create_mesh: (/** @type {number} */ p, /** @type {number} */ l, /** @type {number} */ o) =>
        this.withGuest('world.render', (g) => this.opGpuCreateMesh(g, p, l, o)),
      host_gpu_create_texture: (/** @type {number} */ p, /** @type {number} */ l, /** @type {number} */ o) =>
        this.withGuest('world.render', (g) => this.opGpuCreateTexture(g, p, l, o)),
      host_gpu_create_material: (/** @type {number} */ p, /** @type {number} */ l, /** @type {number} */ o) =>
        this.withGuest('world.render', (g) => this.opGpuCreateMaterial(g, p, l, o)),
      host_gpu_destroy: (/** @type {number} */ h) =>
        this.gated('world.render', () => this.opGpuDestroy(h)),
      host_gpu_submit: (/** @type {number} */ p, /** @type {number} */ l) =>
        this.withGuest('world.render', (g) => this.opGpuSubmit(g, p, l)),
      // Registered, not implemented: the gate always fails (REGISTERED ->
      // RESOURCE_UNAVAILABLE), so the body never runs.
      host_physics_move_character: () => this.gated('world.physics', () => S.INTERNAL_ERROR),
      host_physics_raycast: () => this.gated('world.physics', () => S.INTERNAL_ERROR),
      host_asset_request: (/** @type {number} */ p, /** @type {number} */ l, /** @type {number} */ o) =>
        this.withGuest('world.asset', (g) => this.opAssetRequest(g, p, l, o)),
      host_asset_poll: (/** @type {number} */ h, /** @type {number} */ bp, /** @type {number} */ bc, /** @type {number} */ rp, /** @type {number} */ rl) =>
        this.withGuest('world.asset', (g) => this.opAssetPoll(g, h, bp, bc, rp, rl)),
      host_world_fetch: (/** @type {number} */ ip, /** @type {number} */ il, /** @type {number} */ bp, /** @type {number} */ bc, /** @type {number} */ rp, /** @type {number} */ rl) =>
        this.withGuest('world.network', (g) => this.opWorldFetch(g, ip, il, bp, bc, rp, rl)),
      host_crypto_verify: () => this.gated('world.identity', () => S.INTERNAL_ERROR),
    });
    return { [MODULE]: ix };
  }

  // ----- operations (native host.rs op_*) ---------------------------------

  /** @param {Guest} g @param {number} namePtr @param {number} nameLen @param {number} version @param {number} outPtr @param {number} outLen */
  opCapabilityQuery(g, namePtr, nameLen, version, outPtr, outLen) {
    const nameR = g.range(namePtr, nameLen, 1);
    const out = g.range(outPtr, outLen, R.CAPABILITY_INFO.align);
    g.checkOut(out, R.CAPABILITY_INFO.size, 0);
    const n = nameR.end - nameR.start;
    if (n === 0 || n > LIMITS.max_capability_name) fail(S.INVALID_ARGUMENT);
    // fatal = reject invalid UTF-8 like Rust's from_utf8; ignoreBOM keeps a
    // leading U+FEFF (Rust does not strip it), so such a name is NOT_FOUND.
    let name;
    try {
      name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(g.bytes.subarray(nameR.start, nameR.end));
    } catch {
      fail(S.INVALID_ARGUMENT);
    }
    const v = version >>> 0;
    const fam = FAMILIES.find((f) => f.query === name);
    let status, state, maxVersion;
    if (!fam) [status, state, maxVersion] = [S.NOT_FOUND, CAP_STATE.UNKNOWN, 0];
    else if (v !== 1) [status, state, maxVersion] = [S.VERSION_MISMATCH, CAP_STATE.UNKNOWN, 1];
    else [status, state, maxVersion] = [S.SUCCESS, this.capabilityState(fam.query), 1];
    g.putU32(out.start + 8, state);
    g.putU32(out.start + 12, v);
    g.putU32(out.start + 16, maxVersion);
    g.putU32(out.start + 20, 0);
    return status;
  }

  /** @param {Guest} g @param {number} bufPtr @param {number} bufCap @param {number} resPtr @param {number} resLen */
  opInputPoll(g, bufPtr, bufCap, resPtr, resLen) {
    const buf = g.range(bufPtr, bufCap, R.INPUT_SNAPSHOT.align);
    const res = g.range(resPtr, resLen, R.RESULT_RECORD.align);
    disjoint(buf, res);
    g.checkOut(res, R.RESULT_RECORD.size, 0);
    const required = R.INPUT_SNAPSHOT.size + R.INPUT_EVENT.size * this.input.length;
    if (required > 0xffffffff) fail(S.INTERNAL_ERROR);
    if (buf.end - buf.start < required) {
      g.writeResult(res, S.BUFFER_TOO_SMALL, 0, required, LIFECYCLE.NONE);
      return S.BUFFER_TOO_SMALL;
    }
    const b = buf.start;
    const dv = g.dv;
    dv.setUint16(b, 1, true);
    dv.setUint16(b + 2, 0, true);
    dv.setUint32(b + 4, required, true);
    dv.setUint32(b + 8, this.input.length, true);
    dv.setUint32(b + 12, this.inputDropped, true);
    const events = this.input.splice(0);
    events.forEach(({ seq, t, e }, i) => {
      const at = b + R.INPUT_SNAPSHOT.size + i * R.INPUT_EVENT.size;
      dv.setUint16(at, e.kind, true);
      dv.setUint16(at + 2, e.modifiers, true);
      dv.setUint32(at + 4, e.code >>> 0, true);
      dv.setUint32(at + 8, seq, true);
      dv.setUint32(at + 12, 0, true);
      dv.setBigInt64(at + 16, BigInt(t), true);
      dv.setInt32(at + 24, e.x, true);
      dv.setInt32(at + 28, e.y, true);
    });
    this.inputDropped = 0;
    g.writeResult(res, S.SUCCESS, required, required, LIFECYCLE.NONE);
    return S.SUCCESS;
  }

  /** @param {number} enable */
  opPointerLock(enable) {
    if (enable !== 0 && enable !== 1) fail(S.INVALID_ARGUMENT);
    let s = S.SUCCESS;
    if (this.pointerLockAdapter) {
      s = this.pointerLockAdapter(enable === 1);
      if (s !== S.SUCCESS && s !== S.CAPABILITY_DENIED && s !== S.RESOURCE_UNAVAILABLE) s = S.RESOURCE_UNAVAILABLE;
    }
    if (s === S.SUCCESS) this.pointerLocked = enable === 1;
    return s;
  }

  /** @param {Guest} g @param {number} ptr @param {number} len */
  opSurfaceInfo(g, ptr, len) {
    const out = g.range(ptr, len, R.SURFACE_INFO.align);
    g.checkOut(out, R.SURFACE_INFO.size, 0);
    const s = this.config.surface;
    g.putU32(out.start + 8, s.width_px);
    g.putU32(out.start + 12, s.height_px);
    g.putU32(out.start + 16, s.scale_milli);
    g.putU32(out.start + 20, s.refresh_mhz);
    return S.SUCCESS;
  }

  /**
   * Shared front half of the create imports: ranges, header, owned copy.
   * @param {Guest} g @param {number} descPtr @param {number} descLen @param {number} outPtr @param {RecordLayout} layout
   * @returns {[Uint8Array, number]}
   */
  gpuDesc(g, descPtr, descLen, outPtr, layout) {
    const desc = g.range(descPtr, descLen, layout.align);
    const out = g.range(outPtr, 4, 4);
    g.checkIn(desc, layout.size, layout.variable, 0);
    return [g.copy(desc), out.start];
  }

  /** @param {Guest} g @param {number} p @param {number} l @param {number} o */
  opGpuCreateMesh(g, p, l, o) {
    const [d, out] = this.gpuDesc(g, p, l, o, R.MESH_DESC);
    validateMesh(d);
    const h = this.meshes.insert(d);
    g.putU32(out, h);
    this.notifyGpu('createMesh', h, d);
    return S.SUCCESS;
  }

  /** @param {Guest} g @param {number} p @param {number} l @param {number} o */
  opGpuCreateTexture(g, p, l, o) {
    const [d, out] = this.gpuDesc(g, p, l, o, R.TEXTURE_DESC);
    const [w, h, format] = [le.u32(d, 8), le.u32(d, 12), le.u32(d, 16)];
    const max = LIMITS.max_texture_dim;
    if (w < 1 || w > max || h < 1 || h > max || format < 1 || format > 2) fail(S.INVALID_ARGUMENT);
    const want = R.TEXTURE_DESC.size + w * h * 4;
    if (le.u32(d, 20) !== 0 || want !== d.length) fail(S.INVALID_ARGUMENT);
    const handle = this.textures.insert(d);
    g.putU32(out, handle);
    this.notifyGpu('createTexture', handle, d);
    return S.SUCCESS;
  }

  /** @param {Guest} g @param {number} p @param {number} l @param {number} o */
  opGpuCreateMaterial(g, p, l, o) {
    const [d, out] = this.gpuDesc(g, p, l, o, R.MATERIAL_DESC);
    if (d[18] > 2 || d[19] !== 0 || le.u32(d, 20) !== 0) fail(S.INVALID_ARGUMENT);
    const tex = le.u32(d, 8);
    if (tex !== 0) this.textures.get(tex);
    const handle = this.materials.insert(d);
    g.putU32(out, handle);
    this.notifyGpu('createMaterial', handle, d);
    return S.SUCCESS;
  }

  /** @param {number} handle */
  opGpuDestroy(handle) {
    const h = handle >>> 0;
    switch (decodeHandle(h).family) {
      case H.FAMILY_MESH: this.meshes.remove(h); break;
      case H.FAMILY_TEXTURE: this.textures.remove(h); break;
      case H.FAMILY_MATERIAL: this.materials.remove(h); break;
      default: fail(S.STALE_HANDLE);
    }
    this.notifyGpu('destroy', h);
    return S.SUCCESS;
  }

  /** Copies first, validates the copy (§14.2). @param {Guest} g @param {number} ptr @param {number} len */
  opGpuSubmit(g, ptr, len) {
    const r = g.range(ptr, len, R.RENDER_PACKET.align);
    const packet = g.copy(r);
    const rec = this.validatePacket(packet);
    this.packets.push(rec);
    if (this.packets.length > this.packetHistory) this.packets.splice(0, this.packets.length - this.packetHistory);
    this.notifyGpu('submit', rec.bytes);
    return S.SUCCESS;
  }

  /** @param {Uint8Array} b @returns {RecordedPacket} */
  validatePacket(b) {
    if (b.length < HEADER_SIZE) fail(S.INVALID_ARGUMENT);
    if (le.u16(b, 0) !== 1) fail(S.VERSION_MISMATCH);
    if (le.u32(b, 4) !== b.length || le.u16(b, 2) !== 0 || b.length < R.RENDER_PACKET.size) fail(S.INVALID_ARGUMENT);
    const items = le.u32(b, 8);
    const lights = le.u32(b, 12);
    if (items > LIMITS.max_render_items || lights > LIMITS.max_render_lights) fail(S.INVALID_ARGUMENT);
    const total = R.RENDER_PACKET.size + items * R.RENDER_ITEM.size + lights * R.RENDER_LIGHT.size;
    if (total !== b.length || le.u32(b, 180) !== 0) fail(S.INVALID_ARGUMENT);
    const alpha = le.f32(b, 176);
    if (!le.finite(b, 48, 33) || !(alpha >= 0 && alpha <= 1)) fail(S.INVALID_ARGUMENT);
    const item0 = R.RENDER_PACKET.size;
    const light0 = item0 + items * R.RENDER_ITEM.size;
    for (let i = 0; i < items; i++) {
      if (!le.finite(b, item0 + i * R.RENDER_ITEM.size + 8, 10)) fail(S.INVALID_ARGUMENT);
    }
    for (let i = 0; i < lights; i++) {
      const at = light0 + i * R.RENDER_LIGHT.size;
      const kind = le.u32(b, at);
      if (kind < 1 || kind > 2 || le.u32(b, at + 28) !== 0 || !le.finite(b, at + 8, 5)) fail(S.INVALID_ARGUMENT);
    }
    for (let i = 0; i < items; i++) {
      const at = item0 + i * R.RENDER_ITEM.size;
      this.meshes.get(le.u32(b, at));
      this.materials.get(le.u32(b, at + 4));
    }
    return { bytes: b, frame_id: le.u64(b, 16), item_count: items, light_count: lights };
  }

  /** @param {Guest} g @param {number} hashPtr @param {number} hashLen @param {number} outPtr */
  opAssetRequest(g, hashPtr, hashLen, outPtr) {
    const hr = g.range(hashPtr, hashLen, 1);
    const out = g.range(outPtr, 4, 4);
    if (hr.end - hr.start !== LIMITS.content_hash_len) fail(S.INVALID_ARGUMENT);
    const hash = hex(g.copy(hr));
    this.requests.checkBudget();
    const deadline_us = this.nowUs() + this.config.asset_timeout_us;
    const h = this.requests.insert({ hash, deadline_us, state: { kind: 'requested' } });
    g.putU32(out.start, h);
    return S.SUCCESS;
  }

  /** `[world_v1.async]`. @param {Guest} g @param {number} handle @param {number} bufPtr @param {number} bufCap @param {number} resPtr @param {number} resLen */
  opAssetPoll(g, handle, bufPtr, bufCap, resPtr, resLen) {
    const buf = g.range(bufPtr, bufCap, 1);
    const res = g.range(resPtr, resLen, R.RESULT_RECORD.align);
    disjoint(buf, res);
    const hdr = g.checkOut(res, R.RESULT_RECORD.size, CANCEL_FLAG);
    const h = handle >>> 0;
    const req = this.requests.get(h);

    if (hdr.flags & CANCEL_FLAG) {
      this.requests.remove(h);
      g.writeResult(res, S.SUCCESS, 0, 0, LIFECYCLE.CONSUMED);
      return S.SUCCESS;
    }

    const now = this.nowUs();
    const latency = this.config.asset_latency_polls;
    const st = req.state;
    if (st.kind === 'requested' || st.kind === 'pending') {
      const polls = st.kind === 'requested' ? 1 : st.polls + 1;
      if (now >= req.deadline_us) req.state = { kind: 'failed', code: S.RESOURCE_UNAVAILABLE };
      else if (polls <= latency) req.state = { kind: 'pending', polls };
      else {
        const src = this.assets.get(req.hash);
        if (src === undefined) req.state = { kind: 'failed', code: S.NOT_FOUND };
        else if (src === 'stalled') req.state = { kind: 'pending', polls };
        else if (src.digest === req.hash) req.state = { kind: 'ready', bytes: src.bytes.slice() };
        else req.state = { kind: 'failed', code: S.INTERNAL_ERROR };
      }
    }

    const s = req.state;
    switch (s.kind) {
      case 'requested':
      case 'pending':
        g.writeResult(res, S.PENDING, 0, 0, LIFECYCLE.PENDING);
        return S.PENDING;
      case 'ready': {
        const n = s.bytes.length;
        if (buf.end - buf.start < n) {
          g.writeResult(res, S.BUFFER_TOO_SMALL, 0, n, LIFECYCLE.READY);
          return S.BUFFER_TOO_SMALL;
        }
        g.bytes.set(s.bytes, buf.start);
        this.requests.remove(h);
        g.writeResult(res, S.SUCCESS, n, n, LIFECYCLE.CONSUMED);
        return S.SUCCESS;
      }
      case 'failed':
        this.requests.remove(h);
        g.writeResult(res, s.code, 0, 0, LIFECYCLE.CONSUMED);
        return s.code;
    }
    return fail(S.INTERNAL_ERROR);
  }

  /** @param {Guest} g @param {number} idPtr @param {number} idLen @param {number} bufPtr @param {number} bufCap @param {number} resPtr @param {number} resLen */
  opWorldFetch(g, idPtr, idLen, bufPtr, bufCap, resPtr, resLen) {
    const id = g.range(idPtr, idLen, 1);
    const buf = g.range(bufPtr, bufCap, 1);
    const res = g.range(resPtr, resLen, R.RESULT_RECORD.align);
    disjoint(buf, res);
    g.checkOut(res, R.RESULT_RECORD.size, 0);
    if (id.end - id.start !== LIMITS.world_id_len) fail(S.INVALID_ARGUMENT);
    const def = this.worlds.get(hex(g.copy(id)));
    if (!def) {
      g.writeResult(res, S.NOT_FOUND, 0, 0, LIFECYCLE.NONE);
      return S.NOT_FOUND;
    }
    const n = def.length;
    if (buf.end - buf.start < n) {
      g.writeResult(res, S.BUFFER_TOO_SMALL, 0, n, LIFECYCLE.NONE);
      return S.BUFFER_TOO_SMALL;
    }
    g.bytes.set(def, buf.start);
    g.writeResult(res, S.SUCCESS, n, n, LIFECYCLE.NONE);
    return S.SUCCESS;
  }
}

/** MeshDesc v1 body (step 12). @param {Uint8Array} d */
function validateMesh(d) {
  const [format, vc, ic] = [le.u32(d, 8), le.u32(d, 12), le.u32(d, 16)];
  let stride;
  if (format === 1) stride = 12;
  else if (format === 2) stride = 32;
  else return fail(S.INVALID_ARGUMENT);
  if (vc === 0 || vc > LIMITS.max_mesh_vertices || ic > LIMITS.max_mesh_indices || ic % 3 !== 0 || le.u32(d, 20) !== 0) {
    fail(S.INVALID_ARGUMENT);
  }
  const verts = R.MESH_DESC.size;
  const idx = verts + vc * stride;
  if (idx + ic * 4 !== d.length) fail(S.INVALID_ARGUMENT);
  if (!le.finite(d, verts, (vc * stride) / 4)) fail(S.INVALID_ARGUMENT);
  for (let i = 0; i < ic; i++) if (le.u32(d, idx + 4 * i) >= vc) fail(S.INVALID_ARGUMENT);
}

// ---------------------------------------------------------------------------
// Linking (§20.1): signature check of the guest's vudo_world_v1 imports
// ---------------------------------------------------------------------------

const VALTYPES = /** @type {Record<number, string>} */ ({ 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128', 0x70: 'funcref', 0x6f: 'externref' });

/**
 * Reads the function imports of a wasm binary: module, name and signature.
 * Only the type and import sections are parsed.
 * @param {Uint8Array} bytes
 * @returns {{module:string, name:string, kind:number, params?:string[], results?:string[]}[]}
 */
export function readImports(bytes) {
  let p = 8;
  const u8 = () => bytes[p++];
  const leb = () => {
    let r = 0, shift = 0, b;
    do { b = bytes[p++]; r |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    return r >>> 0;
  };
  const str = () => { const n = leb(); const s = new TextDecoder().decode(bytes.subarray(p, p + n)); p += n; return s; };
  const vt = () => VALTYPES[u8()] ?? '?';
  if (bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) throw new Error('not a wasm module');
  /** @type {{params:string[], results:string[]}[]} */
  const types = [];
  const imports = [];
  while (p < bytes.length) {
    const id = u8();
    const size = leb();
    const end = p + size;
    if (id === 1) {
      const n = leb();
      for (let i = 0; i < n; i++) {
        if (u8() !== 0x60) throw new Error('unsupported type form');
        const np = leb(); const params = []; for (let j = 0; j < np; j++) params.push(vt());
        const nr = leb(); const results = []; for (let j = 0; j < nr; j++) results.push(vt());
        types.push({ params, results });
      }
    } else if (id === 2) {
      const n = leb();
      for (let i = 0; i < n; i++) {
        const module = str(); const name = str(); const kind = u8();
        if (kind === 0) { const t = types[leb()]; imports.push({ module, name, kind, params: t.params, results: t.results }); }
        else if (kind === 1) { u8(); const f = u8(); leb(); if (f & 1) leb(); imports.push({ module, name, kind }); }
        else if (kind === 2) { const f = u8(); leb(); if (f & 1) leb(); imports.push({ module, name, kind }); }
        else if (kind === 3) { u8(); u8(); imports.push({ module, name, kind }); }
        else throw new Error(`unsupported import kind ${kind}`);
      }
      return imports;
    }
    p = end;
  }
  return imports;
}

/**
 * Every problem with the guest's `vudo_world_v1` imports: unknown names
 * (removed or legacy functions) and signatures that differ from FUNCTIONS.
 * Empty means the module links. This replaces the type check that a typed
 * (Wasmtime) linker does and a JS import object cannot.
 * @param {Uint8Array} bytes
 * @returns {string[]}
 */
export function linkCheck(bytes) {
  const problems = [];
  for (const imp of readImports(bytes)) {
    if (imp.module !== MODULE) continue;
    const f = FUNCTIONS.find((x) => x.name === imp.name);
    if (!f) { problems.push(`${imp.name}: not a ${MODULE} function`); continue; }
    if (imp.kind !== 0) { problems.push(`${imp.name}: not imported as a function`); continue; }
    const want = `(${f.params.join(',')})->(${f.result})`;
    const got = `(${(imp.params ?? []).join(',')})->(${(imp.results ?? []).join(',')})`;
    if (want !== got) problems.push(`${imp.name}: guest ${got}, ABI ${want}`);
  }
  return problems;
}

/**
 * Checks the guest's imports, instantiates it against `host`, and binds
 * the host to its memory. Throws WebAssembly.LinkError on any import
 * mismatch, like the native linker.
 * @param {Uint8Array} bytes @param {WorldHost} host
 * @param {Record<string, Record<string, any>>} [extraImports]
 * @returns {Promise<WebAssembly.Instance>}
 */
export async function instantiate(bytes, host, extraImports = {}) {
  const problems = linkCheck(bytes);
  if (problems.length) throw new WebAssembly.LinkError(`vudo_world_v1 link check: ${problems.join('; ')}`);
  const { instance } = await WebAssembly.instantiate(bytes, { ...extraImports, ...host.imports() });
  host.bind(instance);
  return instance;
}
