// RFC 0.2.2 §21.4 ABI conformance for the browser vudo_world_v1 host.
//
// * Runs worlds/conformance/abi/fixtures.json unmodified (format of
//   worlds/conformance/abi/README.md), with the native harness semantics of
//   worlds/host/native/tests/common/mod.rs::run_case.
// * Ports the native-only checks of worlds/host/native/tests/abi_conformance.rs
//   (a01-a10) that need embedder access a fixture cannot express.
//
// Shared by index.html (browser) and run.mjs (Node). WebAssembly API only.

import {
  WorldHost, CapabilityPolicy, ManualClock, defaultConfig, instantiate,
  STATUS, CAP_STATE, FAMILIES, RECORDS, LIMITS, LIFECYCLE, HANDLE, FUNCTIONS, MODULE,
  CANCEL_FLAG, DEFAULT_TIMEOUT_US, gateStatus, decodeHandle, encodeHandle, HandleTable,
  acquireInstanceTag, releaseInstanceTag, liveInstanceTags, systemClock, statusName,
} from '../_shared/vudo-host.js';
import { unhex } from '../_shared/sha256.js';

const S = STATUS;
const HELLO_SHA256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

/** §21.4 item titles. */
export const ITEMS = Object.freeze({
  1: 'Every import links correctly',
  2: 'Every signature matches the ABI source',
  3: 'Invalid pointers are rejected',
  4: 'Invalid lengths are rejected',
  5: 'Unsupported record versions are rejected',
  6: 'Capability denial is distinguishable from unavailability',
  7: 'Stale handles are rejected',
  8: 'Asynchronous operations complete or fail according to contract',
  9: 'Browser and native hosts return equivalent results for shared fixtures',
  10: 'Host packet copying is verified',
});

/**
 * @typedef {{item:number, id:string, kind:'fixture'|'port'|'browser', ok:boolean, detail:string}} Check
 * @typedef {Record<string, Uint8Array>} Guests
 */

// ---------------------------------------------------------------------------
// A guest instance on the browser host (native `Run`)
// ---------------------------------------------------------------------------

class Run {
  /** @param {WorldHost} host @param {WebAssembly.Instance} instance @param {ManualClock} clock */
  constructor(host, instance, clock) {
    this.host = host;
    this.instance = instance;
    this.clock = clock;
    const m = instance.exports.memory;
    /** @type {WebAssembly.Memory|null} */
    this.memory = m instanceof WebAssembly.Memory ? m : null;
  }

  /**
   * @param {Uint8Array} wasm @param {CapabilityPolicy} policy
   * @param {import('../_shared/vudo-host.js').HostConfig} config @param {ManualClock} clock
   */
  static async create(wasm, policy, config, clock) {
    const host = new WorldHost(policy, config);
    try {
      return new Run(host, await instantiate(wasm, host), clock);
    } catch (e) {
      host.dispose();
      throw e;
    }
  }

  dispose() { this.host.dispose(); }

  /** Calls call_<name>; result widened to a Number (i64 via BigInt). @param {string} name @param {number[]} args */
  call(name, args) {
    const f = /** @type {Function|undefined} */ (this.instance.exports[`call_${name}`]);
    if (!f) throw new Error(`no export call_${name}`);
    const r = f(...args);
    return typeof r === 'bigint' ? Number(r) : r;
  }

  mem() { return new Uint8Array(/** @type {WebAssembly.Memory} */ (this.memory).buffer); }
  /** @param {number} at @param {ArrayLike<number>} bytes */
  write(at, bytes) { this.mem().set(bytes, at); }
  /** @param {number} at */
  u32(at) { return new DataView(this.mem().buffer).getUint32(at, true); }
  /** @param {number} at @param {number} v */
  putU32(at, v) { new DataView(this.mem().buffer).setUint32(at, v >>> 0, true); }
  /** @param {number} at @param {number} version @param {number} flags @param {number} size */
  header(at, version, flags, size) {
    const dv = new DataView(this.mem().buffer);
    dv.setUint16(at, version, true);
    dv.setUint16(at + 2, flags, true);
    dv.setUint32(at + 4, size, true);
  }
}

/**
 * Fixture host configuration from `host_config` (manual clock at 0).
 * @param {any} fx parsed fixtures.json
 */
function fixtureConfig(fx) {
  const hc = fx.host_config;
  const clock = new ManualClock();
  const config = defaultConfig({
    surface: { width_px: hc.surface[0], height_px: hc.surface[1], scale_milli: hc.surface[2], refresh_mhz: hc.surface[3] },
    clock,
    asset_latency_polls: hc.asset_latency_polls,
    asset_timeout_us: hc.asset_timeout_us,
  });
  return { config, clock, policyDefault: /** @type {import('../_shared/vudo-host.js').Decision} */ (hc.policy_default) };
}

// ---------------------------------------------------------------------------
// Fixture runner (native run_case)
// ---------------------------------------------------------------------------

/** @param {Run} run @param {any} v */
function resolve(run, v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.startsWith('u32@')) return run.u32(Number(v.slice(4)));
  throw new Error(`bad value ${JSON.stringify(v)}`);
}

/** Encodes `{"at": N, "<kind>": values}`. @param {Run} run @param {any} e @returns {[number, Uint8Array]} */
function encodeEntry(run, e) {
  const at = e.at;
  const kinds = Object.keys(e).filter((k) => k !== 'at');
  if (kinds.length !== 1) throw new Error(`entry needs one kind: ${JSON.stringify(e)}`);
  const kind = kinds[0];
  if (kind === 'hex') return [at, unhex(e.hex)];
  /** @type {any[]} */
  const vals = e[kind];
  const out = [];
  const push = (/** @type {number} */ n, /** @type {(dv: DataView) => void} */ f) => {
    const b = new Uint8Array(n);
    f(new DataView(b.buffer));
    out.push(...b);
  };
  if (kind === 'header') {
    push(8, (dv) => {
      dv.setUint16(0, resolve(run, vals[0]) & 0xffff, true);
      dv.setUint16(2, resolve(run, vals[1]) & 0xffff, true);
      dv.setUint32(4, resolve(run, vals[2]) >>> 0, true);
    });
  } else if (kind === 'f32') {
    for (const v of vals) push(4, (dv) => dv.setFloat32(0, v, true));
  } else {
    for (const v of vals) {
      const x = resolve(run, v);
      switch (kind) {
        case 'u8': out.push(x & 0xff); break;
        case 'u16': push(2, (dv) => dv.setUint16(0, x & 0xffff, true)); break;
        case 'u32': case 'i32': push(4, (dv) => dv.setUint32(0, x >>> 0, true)); break;
        case 'u64': case 'i64': push(8, (dv) => dv.setBigInt64(0, BigInt.asIntN(64, BigInt(x)), true)); break;
        default: throw new Error(`unknown kind ${kind}`);
      }
    }
  }
  return [at, Uint8Array.from(out)];
}

/** @param {any} fx @param {any} c @param {Uint8Array} guestWasm */
async function setupCase(fx, c, guestWasm) {
  const setup = c.setup ?? {};
  const { config, clock, policyDefault } = fixtureConfig(fx);
  if (typeof setup.asset_latency_polls === 'number') config.asset_latency_polls = setup.asset_latency_polls;
  const policy = new CapabilityPolicy(setup.policy_default ?? policyDefault);
  for (const [fam, d] of Object.entries(setup.policy ?? {})) policy.set(fam, /** @type {any} */ (d));
  for (const fam of setup.unavailable ?? []) config.unavailable.add(fam);
  const run = await Run.create(guestWasm, policy, config, clock);
  const h = run.host;
  for (const a of setup.assets ?? []) h.insertAsset(unhex(a));
  for (const s of setup.stalled_assets ?? []) h.insertAssetRaw(s, 'stalled');
  for (const r of setup.raw_assets ?? []) h.insertAssetRaw(r.hash, unhex(r.hex));
  for (const w of setup.worlds ?? []) h.insertWorld(w.id, unhex(w.hex));
  for (const e of setup.input ?? []) h.pushInput({ kind: e[0], modifiers: e[1], code: e[2], x: e[3], y: e[4] });
  return run;
}

/**
 * Runs one fixture case. Returns null on success, else the first mismatch.
 * @param {any} fx @param {any} c @param {Uint8Array} guestWasm
 * @returns {Promise<string|null>}
 */
export async function runCase(fx, c, guestWasm) {
  const run = await setupCase(fx, c, guestWasm);
  try {
    for (const [i, step] of c.steps.entries()) {
      if (typeof step.advance_us === 'number') {
        run.clock.advance(step.advance_us);
        continue;
      }
      for (const e of step.write ?? []) {
        const [at, bytes] = encodeEntry(run, e);
        run.write(at, bytes);
      }
      const args = step.args.map((/** @type {any} */ a) => resolve(run, a) | 0);
      const before = run.mem().slice();
      const got = run.call(step.call, args);
      if (got !== step.status) {
        return `step ${i} ${step.call}(${args.join(', ')}): status ${got} (${statusName(got)}), want ${step.status} (${statusName(step.status)})`;
      }
      if (step.no_write === true) {
        const now = run.mem();
        const at = now.findIndex((b, k) => b !== before[k]);
        if (at >= 0) return `step ${i}: wrote guest memory at ${at}`;
      }
      for (const e of step.expect ?? []) {
        const [at, bytes] = encodeEntry(run, e);
        const actual = run.mem().slice(at, at + bytes.length);
        if (actual.some((b, k) => b !== bytes[k])) {
          return `step ${i}: memory at ${at} = [${[...actual]}], want [${[...bytes]}]`;
        }
      }
    }
    return null;
  } finally {
    run.dispose();
  }
}

// ---------------------------------------------------------------------------
// Ported native-only checks
// ---------------------------------------------------------------------------

/** Collects checks for one item. */
class Item {
  /** @param {number} item @param {Check[]} out */
  constructor(item, out) { this.item = item; this.out = out; }
  /** @param {string} id @param {boolean} ok @param {string} [detail] @param {'port'|'browser'} [kind] */
  check(id, ok, detail = '', kind = 'port') {
    this.out.push({ item: this.item, id, kind, ok: !!ok, detail });
  }
  /** @param {string} id @param {any} got @param {any} want @param {'port'|'browser'} [kind] */
  eq(id, got, want, kind = 'port') {
    const g = JSON.stringify(got, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    const w = JSON.stringify(want, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    this.check(id, g === w, g === w ? `= ${g}` : `got ${g}, want ${w}`, kind);
  }
}

/** Writes a 3-vertex MeshDesc v1 at 1024 and creates it; handle at `out`. @param {Run} run @param {number} out */
function createTriangle(run, out) {
  run.header(1024, 1, 0, 72);
  [1, 3, 3, 0].forEach((v, i) => run.putU32(1032 + 4 * i, v));
  [0, 1, 2].forEach((v, i) => run.putU32(1084 + 4 * i, v));
  const s = run.call('host_gpu_create_mesh', [1024, 72, out]);
  if (s !== 0) throw new Error(`create_triangle: ${statusName(s)}`);
  return run.u32(out);
}

/** @param {Run} run @param {number} out */
function createMaterial(run, out) {
  run.write(1536, new Uint8Array(24));
  run.header(1536, 1, 0, 24);
  const s = run.call('host_gpu_create_material', [1536, 24, out]);
  if (s !== 0) throw new Error(`create_material: ${statusName(s)}`);
  return run.u32(out);
}

/**
 * Field sizes for the TOML record offset tables.
 * @param {string} ty @returns {[number, number]|null}
 */
function elemSizeAlign(ty) {
  return /** @type {Record<string, [number, number]>} */ ({
    u8: [1, 1], u16: [2, 2], u32: [4, 4], i32: [4, 4], f32: [4, 4], u64: [8, 8], i64: [8, 8], Header: [8, 4],
  })[ty] ?? null;
}

/** Native `RecordSpec::check_layout`. @param {any} r @returns {string|null} */
export function checkLayout(r) {
  let end = 0, maxAlign = 1;
  const fields = r.fields.map((/** @type {string} */ f) => {
    const m = /^(\w+):(\w+)(?:\[(\d+)\])?@(\d+)$/.exec(f);
    if (!m) throw new Error(`${r.name}: bad field ${f}`);
    return { name: m[1], ty: m[2], count: m[3] ? Number(m[3]) : 1, offset: Number(m[4]) };
  });
  for (const f of fields) {
    const sa = elemSizeAlign(f.ty);
    if (!sa) return `${r.name}.${f.name}: unknown type ${f.ty}`;
    if (f.offset !== end) return `${r.name}.${f.name} at ${f.offset} but previous field ends at ${end}`;
    if (f.offset % sa[1] !== 0) return `${r.name}.${f.name} misaligned`;
    maxAlign = Math.max(maxAlign, sa[1]);
    end = f.offset + sa[0] * f.count;
  }
  if (end !== r.size) return `${r.name}: fields end at ${end}, size ${r.size}`;
  if (r.size % maxAlign !== 0 || r.align < maxAlign || r.size % r.align !== 0) return `${r.name}: size/align inconsistent`;
  const element = ['Header', 'InputEvent', 'RenderItem', 'RenderLight'];
  if (!element.includes(r.name) && fields[0]?.ty !== 'Header') return `${r.name}: does not start with Header`;
  return null;
}

/**
 * Native `diff_against_abi`: differing, missing and extra functions.
 * @param {{name:string, params:string[], result:string}[]} registered
 * @param {any[]} tomlFns
 */
export function diffAgainstAbi(registered, tomlFns) {
  const problems = [];
  for (const f of tomlFns) {
    const r = registered.find((x) => x.name === f.name);
    if (!r) problems.push(`${f.name}: in TOML, not registered`);
    else if (r.params.join() !== f.params.join() || r.result !== f.result) problems.push(`${f.name}: signature differs`);
  }
  for (const r of registered) if (!tomlFns.some((f) => f.name === r.name)) problems.push(`${r.name}: registered, not in TOML`);
  return problems;
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a01(out, guests, fx) {
  const it = new Item(1, out);
  const { config, clock } = fixtureConfig(fx);
  const run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  it.eq('a01_all_16_imports_link_and_call', [FUNCTIONS.length, run.call('host_pointer_lock', [1]), run.host.pointerLocked], [16, 0, true]);
  run.dispose();
  for (const f of FUNCTIONS) {
    const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig());
    let ok = true, detail = 'links';
    try { await instantiate(guests[`single_${f.name}`], host); } catch (e) { ok = false; detail = String(e); }
    host.dispose();
    it.check(`a01_links_alone_${f.name}`, ok, detail);
  }
  for (const name of Object.keys(guests).filter((n) => n.startsWith('bad_'))) {
    const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig());
    let rejected = false, detail = '';
    try { await instantiate(guests[name], host); detail = 'linked but must not'; } catch (e) { rejected = true; detail = String(/** @type {Error} */ (e).message).slice(0, 120); }
    // Browser-specific evidence: without the link check, raw WebAssembly
    // would link a wrong-signature import against an untyped JS function.
    let rawLinks = false;
    try { await WebAssembly.instantiate(guests[name], host.imports()); rawLinks = true; } catch { rawLinks = false; }
    host.dispose();
    it.check(`a01_rejects_${name.slice(4)}`, rejected, `${detail}${rawLinks ? ' [raw WebAssembly.instantiate would have linked it]' : ''}`);
  }
}

/** @param {Check[]} out @param {any} abi parsed TOML */
function a02(out, abi) {
  const it = new Item(2, out);
  const w = abi.world_v1;
  const registered = FUNCTIONS.map((f) => ({ name: f.name, params: [...f.params], result: f.result }));
  it.eq('a02_registered_count', registered.length, 16);
  it.eq('a02_diff_against_abi_empty', diffAgainstAbi(registered, w.functions), []);
  const changed = structuredClone(registered); changed[0].params.push('i32');
  const missing = registered.slice(0, -1);
  const extra = [...registered, { name: 'host_frame_reset', params: [], result: 'i32' }];
  it.eq('a02_diff_catches_changed_missing_extra',
    [diffAgainstAbi(changed, w.functions).length, diffAgainstAbi(missing, w.functions).length,
      diffAgainstAbi(extra, w.functions).length, diffAgainstAbi([], w.functions).length], [1, 1, 1, 16]);
  it.eq('a02_function_order_matches_toml', FUNCTIONS.map((f) => [f.name, f.family]), w.functions.map((/** @type {any} */ f) => [f.name, f.family]));
  it.eq('a02_module_status_count', [w.module, w.status, w.count === w.functions.length], [MODULE, 'proposed', true]);
  it.eq('a02_status_codes', w.status_codes.map((/** @type {any} */ s) => [s.code, s.name]), Object.entries(STATUS).map(([k, v]) => [v, k]));
  const fnProblems = [];
  for (const f of w.functions) {
    if (f.status !== 'proposed') fnProblems.push(`${f.name}: status`);
    if (f.param_names.length !== f.params.length) fnProblems.push(`${f.name}: param_names`);
    if (!FAMILIES.some((x) => x.name === f.family)) fnProblems.push(`${f.name}: family`);
    for (const s of f.statuses) if (!(s in STATUS)) fnProblems.push(`${f.name}: status ${s}`);
    for (const r of [...f.records_in, ...f.records_out]) {
      if (r !== 'bytes' && r !== 'u32slot' && !w.records.some((/** @type {any} */ x) => x.name === r)) fnProblems.push(`${f.name}: record ${r}`);
    }
  }
  it.eq('a02_function_metadata', fnProblems, []);
  it.eq('a02_records_match_host', w.records.map((/** @type {any} */ r) => [r.name, r.version, r.size, r.align, r.variable === 1]),
    Object.values(RECORDS).map((r) => [r.name, r.version, r.size, r.align, r.variable]));
  it.eq('a02_record_offset_tables_tile', w.records.map(checkLayout).filter(Boolean), []);
  it.eq('a02_header_fields', w.records.find((/** @type {any} */ r) => r.name === 'Header').fields, ['version:u16@0', 'flags:u16@2', 'size:u32@4']);
  it.eq('a02_handle_layout',
    [w.handles.fields, w.handles.width, w.handles.null, w.handles.max_generation, w.handles.max_instance_tags, w.handles.max_index],
    [[`index:u16@0`, `generation:u6@${HANDLE.GENERATION_SHIFT}`, `instance:u6@${HANDLE.INSTANCE_SHIFT}`, `family:u4@${HANDLE.FAMILY_SHIFT}`],
      32, 0, HANDLE.MAX_GENERATION, HANDLE.MAX_INSTANCE_TAG, HANDLE.MAX_INDEX]);
  it.eq('a02_handle_families', w.handle_families.map((/** @type {any} */ f) => [f.code, f.name]),
    [[HANDLE.FAMILY_MESH, 'mesh'], [HANDLE.FAMILY_TEXTURE, 'texture'], [HANDLE.FAMILY_MATERIAL, 'material'],
      [HANDLE.FAMILY_ASSET_REQUEST, 'asset_request'], [HANDLE.FAMILY_PHYSICS_BODY, 'physics_body']]);
  it.eq('a02_capability_families', w.families.map((/** @type {any} */ f) => [f.name, f.query_name, f.version, f.deniable === 0]),
    FAMILIES.map((f) => [f.name, f.query, 1, f.query === 'world.core']));
  it.eq('a02_capability_states', w.capability_states.map((/** @type {any} */ s) => [s.code, s.name, STATUS[s.call_status]]),
    Object.entries(CAP_STATE).map(([k, v]) => [v, k, gateStatus(v)]));
  it.eq('a02_async_lifecycle',
    [w.async.states, w.async.state_codes, STATUS[w.async.timeout_status], w.async.cancel_flag, w.async.default_timeout_us],
    [Object.keys(LIFECYCLE), Object.values(LIFECYCLE), S.RESOURCE_UNAVAILABLE, CANCEL_FLAG, DEFAULT_TIMEOUT_US]);
  it.eq('a02_limits', w.limits, { ...LIMITS });
  it.eq('a02_validation_steps', w.validation.map((/** @type {any} */ v, /** @type {number} */ i) =>
    v.step === i + 1 && v.check.length > 0 && v.status.split(' ').some((/** @type {string} */ x) => x in STATUS)).every(Boolean), true);

  // Port of the handles.rs unit tests.
  const p = { family: 15, instance: 63, generation: 63, index: 0xffff };
  const q = { family: 1, instance: 2, generation: 3, index: 4 };
  it.eq('a02_handle_encode_decode_roundtrip', [encodeHandle(p), decodeHandle(encodeHandle(p)), decodeHandle(encodeHandle(q))], [0xffffffff, p, q]);
  const t = new HandleTable(HANDLE.FAMILY_MESH, 4);
  let h = t.insert(1, null);
  let sameSlot = true;
  for (let i = 0; i < HANDLE.MAX_GENERATION; i++) {
    t.remove(1, h);
    const next = t.insert(1, null);
    sameSlot &&= decodeHandle(next).index === decodeHandle(h).index;
    h = next;
  }
  t.remove(1, h);
  const fresh = t.insert(1, null);
  let stale = 0;
  try { t.get(1, h); } catch (e) { stale = /** @type {any} */ (e).code; }
  it.eq('a02_generation_retires_slot_no_aba', [sameSlot, decodeHandle(h).generation, decodeHandle(fresh).index !== decodeHandle(h).index, stale],
    [true, 63, true, S.STALE_HANDLE]);
  const b = new HandleTable(HANDLE.FAMILY_TEXTURE, 2);
  b.insert(1, 0); b.insert(1, 0);
  let lim = 0;
  try { b.insert(1, 0); } catch (e) { lim = /** @type {any} */ (e).code; }
  it.eq('a02_table_budget_enforced', lim, S.RESOURCE_LIMIT);
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a03(out, guests, fx) {
  const it = new Item(3, out);
  let { config, clock } = fixtureConfig(fx);
  let run = await Run.create(guests.guest_nomem, new CapabilityPolicy('granted'), config, clock);
  it.eq('a03_no_memory_guest', [
    run.memory === null,
    run.call('host_surface_info', [0, 24]),
    run.call('host_gpu_submit', [0, 184]),
    run.call('host_capability_query', [0, 4, 1, 64, 24]),
    run.call('host_time_monotonic_us', []),
    run.call('host_gpu_destroy', [0]),
  ], [true, S.OUT_OF_BOUNDS, S.OUT_OF_BOUNDS, S.OUT_OF_BOUNDS, 0, S.STALE_HANDLE]);
  run.dispose();

  ({ config, clock } = fixtureConfig(fx));
  run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  run.header(1024, 1, 0, 24);
  const r1 = run.call('host_gpu_create_material', [1024, 24, -4]);
  const r2 = run.call('host_gpu_create_material', [1024, 24, 131072]);
  it.eq('a03_rejected_handle_out_creates_nothing', [r1, r2, run.host.liveGpuResources()], [S.OUT_OF_BOUNDS, S.OUT_OF_BOUNDS, [0, 0, 0]]);
  run.write(2048, unhex(HELLO_SHA256));
  it.eq('a03_rejected_asset_out_requests_nothing', [run.call('host_asset_request', [2048, 32, -4]), run.host.liveAssetRequests()], [S.OUT_OF_BOUNDS, 0]);
  run.dispose();
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a04(out, guests, fx) {
  const it = new Item(4, out);
  const { config, clock } = fixtureConfig(fx);
  const run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  run.header(1024, 1, 0, 28);
  run.write(1032, [0x01, 0x20, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]); // w = 8193
  const big = run.call('host_gpu_create_texture', [1024, 28, 4096]);
  run.write(1032, [2, 0, 0, 0]); // w = 2 -> needs 32 bytes
  const short = run.call('host_gpu_create_texture', [1024, 28, 4096]);
  it.eq('a04_texture_dims_and_length', [big, short, run.host.liveGpuResources()], [S.INVALID_ARGUMENT, S.INVALID_ARGUMENT, [0, 0, 0]]);
  run.dispose();
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a05(out, guests, fx) {
  const it = new Item(5, out);
  const { config, clock } = fixtureConfig(fx);
  const run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  createTriangle(run, 4096);
  run.header(1024, 2, 0, 72);
  it.eq('a05_mesh_v2_rejected', [run.call('host_gpu_create_mesh', [1024, 72, 4100]), run.host.liveGpuResources()], [S.VERSION_MISMATCH, [1, 0, 0]]);
  run.header(2048, 3, 0, 24);
  const ip = run.call('host_input_poll', [8192, 64, 2048, 24]);
  run.header(2048, 3, 0, 24);
  const wf = run.call('host_world_fetch', [1024, 32, 8192, 64, 2048, 24]);
  it.eq('a05_result_record_v3_rejected', [ip, wf], [S.VERSION_MISMATCH, S.VERSION_MISMATCH]);
  run.dispose();
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a06(out, guests, fx) {
  const it = new Item(6, out);
  const { config, clock } = fixtureConfig(fx);
  const run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  it.eq('a06_registered_families_unavailable_when_granted', [
    run.call('host_physics_move_character', [1024, 64, 2048, 56]),
    run.call('host_physics_raycast', [1024, 64, 2048, 32]),
    run.call('host_crypto_verify', [0, 32, 0, 1, 0, 0, 0, 64]),
    ['world.physics', 'world.identity', 'world.storage'].map((f) => run.host.capabilityState(f)),
  ], [S.RESOURCE_UNAVAILABLE, S.RESOURCE_UNAVAILABLE, S.RESOURCE_UNAVAILABLE, [1, 1, 1]]);
  const query = (/** @type {string} */ name) => {
    run.write(1024, new TextEncoder().encode(name));
    run.header(3072, 1, 0, 24);
    const s = run.call('host_capability_query', [1024, name.length, 1, 3072, 24]);
    return [s, run.u32(3080)];
  };
  it.eq('a06_query_reports_registered', [query('world.physics'), query('world.identity'), query('world.storage')],
    [[0, CAP_STATE.REGISTERED], [0, CAP_STATE.REGISTERED], [0, CAP_STATE.REGISTERED]]);
  run.header(2048, 1, 0, 24);
  const seq = [run.call('host_surface_info', [2048, 24])];
  run.host.setPolicy('world.render', 'denied');
  seq.push(run.call('host_surface_info', [2048, 24]), ...query('world.render'));
  run.host.setPolicy('world.render', 'granted');
  run.host.setUnavailable('world.render', true);
  seq.push(run.call('host_surface_info', [2048, 24]), ...query('world.render'));
  run.host.setUnavailable('world.render', false);
  seq.push(run.call('host_surface_info', [2048, 24]));
  it.eq('a06_policy_change_between_calls', seq,
    [0, S.CAPABILITY_DENIED, 0, CAP_STATE.DENIED, S.RESOURCE_UNAVAILABLE, 0, CAP_STATE.UNAVAILABLE, 0]);
  const states = FAMILIES.map((f) => query(f.query));
  it.check('a06_every_family_one_of_five_states', states.every(([s, st]) => s === 0 && st >= 1 && st <= 5),
    FAMILIES.map((f, i) => `${f.query}=${states[i][1]}`).join(' '));
  run.dispose();
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a07(out, guests, fx) {
  const it = new Item(7, out);
  const mk = async () => { const { config, clock } = fixtureConfig(fx); return Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock); };
  const a = await mk(), b = await mk();
  const ha = createTriangle(a, 4096), hb = createTriangle(b, 4096);
  const pa = decodeHandle(ha), pb = decodeHandle(hb);
  it.eq('a07_two_instances_distinct_tags', [a.host.tag !== b.host.tag, [pa.family, pa.index, pa.generation], ha !== hb],
    [true, [pb.family, pb.index, pb.generation], true]);
  it.eq('a07_cross_instance_destroy_rejected', [b.call('host_gpu_destroy', [ha | 0]), b.host.liveGpuResources()], [S.STALE_HANDLE, [1, 0, 0]]);
  const mb = createMaterial(b, 4100);
  b.header(8192, 1, 0, 232);
  b.write(8200, [1, 0, 0, 0]);
  b.putU32(8376, ha);
  b.putU32(8380, mb);
  it.eq('a07_cross_instance_packet_rejected', b.call('host_gpu_submit', [8192, 232]), S.STALE_HANDLE);
  a.write(1024, unhex(HELLO_SHA256));
  const reqOk = a.call('host_asset_request', [1024, 32, 4200]);
  const req = a.u32(4200) | 0;
  b.header(2048, 1, 0, 24);
  it.eq('a07_cross_instance_asset_poll_rejected', [reqOk, b.call('host_asset_poll', [req, 8192, 64, 2048, 24])], [0, S.STALE_HANDLE]);
  it.eq('a07_own_handles_still_work', [b.call('host_gpu_destroy', [hb | 0]), a.call('host_gpu_destroy', [ha | 0])], [0, 0]);
  const h = createTriangle(a, 4096);
  const forged = (h ^ (1 << HANDLE.GENERATION_SHIFT)) >>> 0;
  it.eq('a07_forged_generation_rejected', [a.call('host_gpu_destroy', [forged | 0]), a.call('host_gpu_destroy', [h | 0])], [S.STALE_HANDLE, 0]);
  a.dispose(); b.dispose();

  // Browser-specific: the realm-wide tag pool caps live instances at 63 and
  // reuses a tag only after dispose (round-robin, as late as possible).
  const before = liveInstanceTags();
  const held = [];
  for (let t = acquireInstanceTag(); t !== null; t = acquireInstanceTag()) held.push(t);
  let refused = false;
  try { new WorldHost(); } catch { refused = true; }
  held.forEach(releaseInstanceTag);
  it.eq('a07_instance_tags_capped_at_63', [before + held.length, refused, liveInstanceTags()], [63, true, before], 'browser');
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a08(out, guests, fx) {
  const it = new Item(8, out);
  const { config, clock } = fixtureConfig(fx);
  config.max_pending_assets = 2;
  const run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  run.host.insertAsset(new TextEncoder().encode('hello'));
  run.write(1024, unhex(HELLO_SHA256));
  const r = [run.call('host_asset_request', [1024, 32, 4096]), run.call('host_asset_request', [1024, 32, 4100]),
    run.call('host_asset_request', [1024, 32, 4104]), run.u32(4104)];
  run.header(2048, 1, 1, 24);
  const h0 = run.u32(4096) | 0;
  r.push(run.call('host_asset_poll', [h0, 8192, 64, 2048, 24]), run.call('host_asset_request', [1024, 32, 4104]));
  it.eq('a08_pending_budget', r, [0, 0, S.RESOURCE_LIMIT, 0, 0, 0]);

  const h1 = run.u32(4100) | 0;
  run.header(2048, 1, 0, 24);
  const m = [run.call('host_asset_poll', [h1, 8192, 64, 2048, 24])];
  run.host.setPolicy('world.asset', 'denied');
  m.push(run.call('host_asset_poll', [h1, 8192, 64, 2048, 24]));
  run.host.setPolicy('world.asset', 'granted');
  m.push(run.call('host_asset_poll', [h1, 8192, 64, 2048, 24]));
  m.push(new TextDecoder().decode(run.mem().slice(8192, 8197)));
  it.eq('a08_policy_change_mid_request', m, [S.PENDING, S.CAPABILITY_DENIED, 0, 'hello']);

  clock.set(1000);
  const t = [run.call('host_time_monotonic_us', [])];
  clock.set(10);
  t.push(run.call('host_time_monotonic_us', []));
  it.eq('a08_manual_clock_never_goes_back', t, [1000, 1000]);
  run.dispose();

  const real = await Run.create(guests.guest, new CapabilityPolicy('granted'), defaultConfig({ clock: systemClock() }), new ManualClock());
  let last = 0, mono = true;
  for (let i = 0; i < 1000; i++) {
    const v = real.call('host_time_monotonic_us', []);
    if (v < last) mono = false;
    last = v;
  }
  it.check('a08_real_clock_monotonic_1000_calls', mono, `last = ${last} us`);
  real.dispose();
}

/** @param {Check[]} out @param {any} fx @param {{id:string,item:number,ok:boolean}[]} results */
function a09(out, fx, results) {
  const it = new Item(9, out);
  const ids = new Set();
  const items = new Set();
  const problems = [];
  for (const c of fx.cases) {
    if (ids.has(c.id)) problems.push(`duplicate ${c.id}`);
    ids.add(c.id);
    if (!c.id.startsWith(`a${String(c.item).padStart(2, '0')}_`)) problems.push(`${c.id} vs item ${c.item}`);
    items.add(c.item);
    for (const s of c.steps) {
      if (!s.call) continue;
      const f = FUNCTIONS.find((x) => x.name === s.call);
      if (!f) problems.push(`${c.id}: ${s.call}`);
      else if (s.args.length !== f.params.length) problems.push(`${c.id}: ${s.call} arity`);
    }
  }
  it.eq('a09_fixture_file_well_formed', [fx.abi, problems], ['vudo-world-v1', []]);
  it.eq('a09_fixture_items_cover_3_to_10', [...items].sort((x, y) => x - y), [3, 4, 5, 6, 7, 8, 9, 10]);
  const failed = results.filter((r) => !r.ok).map((r) => r.id);
  it.check('a09_browser_host_passes_all_shared_fixtures', failed.length === 0 && results.length >= 70,
    `${results.length - failed.length}/${results.length} fixtures pass${failed.length ? `; failing: ${failed.join(', ')}` : ''}`);
}

/**
 * Native host behaviour that no shared fixture pins down, found by
 * mutation-testing this host against the fixtures. Expected values come
 * from worlds/host/native/src/{guest,host}.rs; they are browser-side
 * extras, not part of fixtures.json.
 * @param {Check[]} out @param {Guests} guests @param {any} fx
 */
async function a09Extra(out, guests, fx) {
  const it = new Item(9, out);
  let { config, clock } = fixtureConfig(fx);
  let run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  // guest.rs range(): alignment is skipped for zero-length ranges.
  run.header(2048, 1, 0, 24);
  const zero = run.call('host_input_poll', [8193, 0, 2048, 24]);
  it.eq('a09_extra_zero_length_range_skips_alignment', [zero, run.u32(2064)], [S.BUFFER_TOO_SMALL, 16], 'browser');
  // host.rs op_capability_query(): from_utf8 keeps a leading BOM, so the
  // name matches no family.
  const name = [0xef, 0xbb, 0xbf, ...new TextEncoder().encode('world.core')];
  run.write(1024, name);
  run.header(3072, 1, 0, 24);
  const bom = run.call('host_capability_query', [1024, name.length, 1, 3072, 24]);
  it.eq('a09_extra_capability_name_bom_not_stripped', [bom, run.u32(3080)], [S.NOT_FOUND, CAP_STATE.UNKNOWN], 'browser');
  run.dispose();
  // host.rs push_input()/op_input_poll(): overflow drops the oldest, counts
  // it in `dropped`, and a successful poll resets the count.
  ({ config, clock } = fixtureConfig(fx));
  config.input_queue_cap = 2;
  run = await Run.create(guests.guest, new CapabilityPolicy('granted'), config, clock);
  for (const code of [1, 2, 3]) run.host.pushInput({ kind: 1, modifiers: 0, code, x: 0, y: 0 });
  run.header(2048, 1, 0, 24);
  const p1 = [run.call('host_input_poll', [8192, 256, 2048, 24]), run.u32(8200), run.u32(8204), run.u32(8192 + 16 + 4), run.u32(8192 + 16 + 8)];
  run.host.pushInput({ kind: 2, modifiers: 0, code: 9, x: 0, y: 0 });
  const p2 = [run.call('host_input_poll', [8192, 256, 2048, 24]), run.u32(8200), run.u32(8204), run.u32(8192 + 16 + 8)];
  it.eq('a09_extra_input_overflow_dropped_then_reset', [p1, p2], [[0, 2, 1, 2, 2], [0, 1, 0, 4]], 'browser');
  run.dispose();
}

/** @param {Check[]} out @param {Guests} guests @param {any} fx */
async function a10(out, guests, fx) {
  const it = new Item(10, out);
  const { config, clock } = fixtureConfig(fx);
  const run = await Run.create(guests.guest_scribble, new CapabilityPolicy('granted'), config, clock);
  const mesh = createTriangle(run, 4096);
  const mat = createMaterial(run, 4100);
  run.header(8192, 1, 0, 232);
  run.write(8200, [1, 0, 0, 0, 0, 0, 0, 0]);
  new DataView(run.mem().buffer).setBigUint64(8208, 42n, true);
  run.putU32(8376, mesh);
  run.putU32(8380, mat);
  const original = run.mem().slice(8192, 8192 + 232);
  const f = /** @type {Function} */ (run.instance.exports.submit_and_scribble);
  const s = f(8192, 232);
  const scribbled = run.mem().slice(8192, 8192 + 232).every((x) => x === 0xaa);
  const p = run.host.submittedPackets();
  const same = (/** @type {Uint8Array} */ x) => x.length === original.length && x.every((v, i) => v === original[i]);
  it.eq('a10_submit_then_scribble_same_call', [s, scribbled, p.length, same(p[0].bytes), [p[0].frame_id, p[0].item_count, p[0].light_count]],
    [0, true, 1, true, [42n, 1, 0]]);
  run.write(8192, new Uint8Array(232).fill(0xff));
  const d = run.call('host_gpu_destroy', [mesh | 0]);
  const grow = /** @type {WebAssembly.Memory} */ (run.memory).grow(1);
  it.eq('a10_copy_survives_writes_destroy_and_grow', [d, grow, same(run.host.submittedPackets()[0].bytes)], [0, 2, true]);
  run.header(8192, 1, 0, 184);
  run.write(8200, new Uint8Array(176));
  new DataView(run.mem().buffer).setFloat32(8368, NaN, true);
  it.eq('a10_rejected_packet_records_nothing', [run.call('host_gpu_submit', [8192, 184]), run.host.submittedPackets().length], [S.INVALID_ARGUMENT, 1]);
  run.dispose();
}

/**
 * Runs everything.
 * @param {{fixtures:any, abi:any, guests:Guests, onProgress?: (done:number, total:number) => void}} input
 * @returns {Promise<{fixtures:{id:string,item:number,ok:boolean,error:string|null}[], checks:Check[]}>}
 */
export async function runAll({ fixtures, abi, guests, onProgress }) {
  /** @type {{id:string,item:number,ok:boolean,error:string|null}[]} */
  const results = [];
  const total = fixtures.cases.length;
  for (const c of fixtures.cases) {
    let error;
    try { error = await runCase(fixtures, c, guests.guest); } catch (e) { error = `threw: ${e}`; }
    results.push({ id: c.id, item: c.item, ok: error === null, error });
    onProgress?.(results.length, total);
  }
  /** @type {Check[]} */
  const checks = results.map((r) => ({ item: r.item, id: r.id, kind: /** @type {'fixture'} */ ('fixture'), ok: r.ok, detail: r.error ?? 'status and memory match' }));
  const guard = async (/** @type {number} */ item, /** @type {() => Promise<void>|void} */ f) => {
    try { await f(); } catch (e) { checks.push({ item, id: `a${String(item).padStart(2, '0')}_threw`, kind: 'port', ok: false, detail: String(/** @type {Error} */ (e)?.stack ?? e) }); }
  };
  await guard(1, () => a01(checks, guests, fixtures));
  await guard(2, () => a02(checks, abi));
  await guard(3, () => a03(checks, guests, fixtures));
  await guard(4, () => a04(checks, guests, fixtures));
  await guard(5, () => a05(checks, guests, fixtures));
  await guard(6, () => a06(checks, guests, fixtures));
  await guard(7, () => a07(checks, guests, fixtures));
  await guard(8, () => a08(checks, guests, fixtures));
  await guard(9, () => a09(checks, fixtures, results));
  await guard(9, () => a09Extra(checks, guests, fixtures));
  await guard(10, () => a10(checks, guests, fixtures));
  checks.sort((x, y) => x.item - y.item);
  return { fixtures: results, checks };
}

