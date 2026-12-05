#!/usr/bin/env node
// Headless P4 oracle for the cube Spirit (RFC 0003 §3.5, §11.2, §14).
// For each guest (the vendored DOL cube.wasm and the dev stand-in) it runs
// a scripted input session on the browser host with the fake GPU and
// checks that every packet validates, that render-denied / unavailable /
// toggled runs reach the same state hash as the render-allowed run, that a
// headless replay of the recorded log reproduces it, and that a GPU backend
// can never change a status. For cube.wasm the final hash must equal the
// univrs-dol golden (worlds/conformance/spirit_cube). Exits non-zero on any
// failure and writes last-run.json for the demos catalog.
//
//   node demos/cube/run.mjs [--guest cube|dev]

import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FrameLoop, SpiritRun, alphaQ16, replayHeadless, cloneLog, logEventCount } from './cube.js';
import { GUESTS, DEFAULT_GUEST } from './guests.js';
import { cubeScript, devScript, CUBE_FINAL_TICK } from './scripts.js';
import { devGuestWat } from './dev-guest/gen.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig, STATUS, HANDLE, decodeHandle } from '../_shared/vudo-host.js';
import { decodePacket, OFFSETS, trs, normalMatrix, zeroOneToGl, sceneUniforms, rgba8 } from '../_shared/gpu-common.js';
import { parseAbiToml } from '../_shared/abi-toml.js';
import { checkVendored } from '../_shared/vendor-check.mjs';
import { sha256, hex } from '../_shared/sha256.js';

const S = STATUS;
const here = dirname(fileURLToPath(import.meta.url));
const argGuest = process.argv.includes('--guest') ? process.argv[process.argv.indexOf('--guest') + 1] : null;

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(46)} ${detail}`);
};
const quiet = async (/** @type {() => any} */ f) => {
  const e = console.error;
  console.error = () => {};
  try { return await f(); } finally { console.error = e; }
};

// ---------------------------------------------------------------------------
// 1. Vendored files and dev-guest drift
// ---------------------------------------------------------------------------
const drift = checkVendored(here);
for (const r of drift.rows) check(`drift ${r.file}`, r.ok, r.detail);
if (!drift.dolFound) console.log(`SKIP  univrs-dol not found at ${drift.dolDir}; source drift unchecked`);

const watCommitted = readFileSync(join(here, 'dev-guest/cube-dev.wat'), 'utf8');
check('dev guest .wat matches gen.js', watCommitted === devGuestWat(), 'run node demos/cube/dev-guest/build.mjs if not');
try {
  const tmp = mkdtempSync(join(tmpdir(), 'cube-dev-'));
  execFileSync('wasm-tools', ['parse', join(here, 'dev-guest/cube-dev.wat'), '-o', join(tmp, 'x.wasm')], { stdio: 'ignore' });
  const same = Buffer.compare(readFileSync(join(tmp, 'x.wasm')), readFileSync(join(here, 'dev-guest/cube-dev.wasm'))) === 0;
  check('dev guest .wasm assembled from .wat', same, 'wasm-tools parse');
} catch {
  console.log('SKIP  wasm-tools not found; .wasm vs .wat unchecked');
}

// ---------------------------------------------------------------------------
// 2. Renderer record offsets vs the vendored ABI TOML
// ---------------------------------------------------------------------------
const abi = parseAbiToml(readFileSync(join(here, 'vendor/vudo-world-v1.toml'), 'utf8'));
/** @param {string} name */
const recFields = (name) => {
  const r = abi.world_v1.records.find((/** @type {any} */ x) => x.name === name);
  /** @type {Record<string, number>} */
  const o = { size: r.size };
  for (const f of r.fields) {
    const m = /^(\w+):[\w[\]0-9]+@(\d+)$/.exec(f);
    if (m) o[m[1]] = Number(m[2]);
  }
  return o;
};
for (const [rec, key] of /** @type {const} */ ([['RenderPacket', 'packet'], ['RenderItem', 'item'], ['RenderLight', 'light'], ['MeshDesc', 'mesh'], ['TextureDesc', 'texture'], ['MaterialDesc', 'material']])) {
  const toml = recFields(rec);
  const mine = /** @type {Record<string, number>} */ (OFFSETS[key]);
  const bad = Object.entries(mine).filter(([k, v]) => toml[k] !== v);
  check(`layout ${rec}`, bad.length === 0, bad.length ? `mismatch ${bad.map(([k, v]) => `${k} ${v}!=${toml[k]}`).join(', ')}` : `${Object.keys(mine).length} offsets match TOML`);
}

// ---------------------------------------------------------------------------
// 3. Renderer math (gpu-common.js)
// ---------------------------------------------------------------------------
const near = (/** @type {ArrayLike<number>} */ a, /** @type {number[]} */ b, eps = 1e-5) => b.every((v, i) => Math.abs(a[i] - v) < eps);
{
  const s = Math.SQRT1_2;
  const m = trs([1, 2, 3], [0, s, 0, s], [1, 1, 1]); // 90 deg about +Y
  const x = [m[0], m[1], m[2]];
  check('math trs rotates +X to -Z (90 deg about +Y)', near(x, [0, 0, -1]) && near([m[12], m[13], m[14]], [1, 2, 3]), `col0 ${x.map((v) => v.toFixed(3))}`);
  const n = normalMatrix(trs([0, 0, 0], [0, 0, 0, 1], [2, 4, 8]));
  check('math normal matrix = inverse transpose', near([n[0], n[5], n[10]], [0.5, 0.25, 0.125]), `diag ${[n[0], n[5], n[10]]}`);
  const p = zeroOneToGl([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.1, 0]);
  check('math [0,1] -> GL clip z remap', near([p[10], p[11], p[14]], [-1, -1, -0.2]), `${p[10]} ${p[14]}`);
  const c = rgba8(new Uint8Array([255, 0, 128, 255]), 0);
  check('math rgba8 byte order R,G,B,A + sRGB decode', near(c, [1, 0, 0.2158605, 1], 1e-4), c.map((v) => v.toFixed(4)).join(' '));
}

// ---------------------------------------------------------------------------
// 4. §3.5 frame loop
// ---------------------------------------------------------------------------
{
  const L = new FrameLoop();
  let steps = 0;
  for (let i = 0; i < 60; i++) steps += L.advance(1000 / 60).steps;
  check('loop 60 frames at 60 Hz -> 59..60 ticks', steps >= 59 && steps <= 60, `${steps} ticks`);
  const big = new FrameLoop().advance(1000);
  check('loop 1000 ms hitch -> clamp 250 ms, 4 steps, overload', big.steps === 4 && big.overloaded && big.alpha >= 0 && big.alpha < 1, JSON.stringify(big));
  const f = new FrameLoop().advance(40);
  check('loop 40 ms -> 2 steps, alpha 0.4', f.steps === 2 && Math.abs(f.alpha - 0.4) < 1e-9, `steps ${f.steps} alpha ${f.alpha.toFixed(4)}`);
  check('loop alpha Q16.16 encoding', alphaQ16(0) === 0 && alphaQ16(1) === 65536 && alphaQ16(0.5) === 32768 && alphaQ16(2) === 65536, '0, 0.5, 1 -> 0, 32768, 65536');
}

// ---------------------------------------------------------------------------
// 5. Per-guest scripted sessions
// ---------------------------------------------------------------------------
const statusList = (/** @type {Map<number, number>} */ m) => [...m].sort((a, b) => a[0] - b[0]).map(([s, n]) => `${s}x${n}`).join(' ');
const countOf = (/** @type {number[]} */ xs) => { const m = new Map(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return m; };

class Spy {
  constructor() { this.name = 'spy'; /** @type {Record<string, number>} */ this.n = {}; /** @type {Uint8Array[]} */ this.subs = []; /** @type {number[]} */ this.handles = []; }
  /** @param {string} k */ inc(k) { this.n[k] = (this.n[k] ?? 0) + 1; }
  /** @param {number} h */ createMesh(h) { this.inc('createMesh'); this.handles.push(h); }
  /** @param {number} h */ createTexture(h) { this.inc('createTexture'); this.handles.push(h); }
  /** @param {number} h */ createMaterial(h) { this.inc('createMaterial'); this.handles.push(h); }
  destroy() { this.inc('destroy'); }
  /** @param {Uint8Array} b */ submit(b) { this.inc('submit'); this.subs.push(b); }
  reset() { this.inc('reset'); }
}

/**
 * @typedef {{
 *   render?: (frame: number) => ('granted'|'denied'|'unavailable'),
 *   input?: 'granted'|'denied', backend?: any, lockAdapter?: (enable: boolean) => number,
 *   inputs?: boolean, look?: number,
 * }} Variant
 */

/** @type {Record<string, any>} */
const perGuest = {};
const only = argGuest ? GUESTS.filter((g) => g.id === argGuest) : GUESTS;
if (!only.length) throw new Error(`unknown guest ${argGuest}`);

for (const guest of only) {
  const P = `[${guest.id}]`;
  const bytes = new Uint8Array(readFileSync(join(here, guest.path)));
  console.log(`\n${P} ${guest.path} sha256 ${hex(sha256(bytes))} (${bytes.length} bytes), ${guest.loop}-driven loop${guest.stand_in ? ', DEV STAND-IN' : ''}`);
  const hostDriven = guest.loop === 'host';

  /** Runs the guest's scripted session. @param {Variant} v */
  const scenario = async (v = {}) => {
    const steps = hostDriven ? devScript() : cubeScript(v.look ?? 0);
    const clock = new ManualClock();
    const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
    if (v.backend) host.setGpuBackend(v.backend, { packetHistory: Infinity });
    if (v.lockAdapter) host.setPointerLockAdapter(v.lockAdapter);
    if (v.input) host.setPolicy('world.input', v.input);
    const run = await SpiritRun.create(bytes, { host });
    const loop = new FrameLoop();
    const applyRender = (/** @type {number} */ f) => {
      const r = v.render?.(f) ?? 'granted';
      host.setPolicy('world.render', r === 'denied' ? 'denied' : 'granted');
      host.setUnavailable('world.render', r === 'unavailable');
    };
    applyRender(0);
    const initStatus = run.init();
    /** @type {number[]} */ const alphas = [];
    /** @type {number[]} */ const renderStatuses = [];
    /** @type {number[]} */ const frameStatuses = [];
    steps.forEach((st, f) => {
      clock.advance(st.dt_us);
      applyRender(f);
      if (v.inputs !== false) for (const e of st.events) host.pushInput({ ...e });
      let alpha = 0;
      if (hostDriven) {
        const r = loop.advance(st.dt_us / 1000);
        for (let i = 0; i < r.steps; i++) run.tick();
        alpha = r.alpha;
      }
      frameStatuses.push(run.frame(alpha));
      renderStatuses.push(run.renderStatus());
      alphas.push(alpha);
      if (st.extraTick) run.tick();
    });
    return { run, host, hash: run.stateHash(), tick: run.worldTick(), initStatus, alphas, renderStatuses, frameStatuses, overloads: loop.overloads, steps };
  };

  const A = await scenario();
  const FR = A.steps.length;
  const renderA = statusList(countOf(A.renderStatuses));
  check(`${P} init, ticks and frames succeed`, A.initStatus === 0 && A.run.failedTicks === 0 && (hostDriven || A.frameStatuses.every((s) => s === 0)),
    `init ${A.initStatus}, ${A.run.failedTicks} failed ticks, frame() ${statusList(countOf(A.frameStatuses))}`);
  if (hostDriven) {
    const L = new FrameLoop();
    const want = A.steps.reduce((n, st) => n + L.advance(st.dt_us / 1000).steps, 0);
    check(`${P} host-driven §3.5 loop tick count`, A.tick === want, `${A.tick} ticks over ${FR} frames, ${L.overloads} overload frames (backlog dropped)`);
  } else {
    check(`${P} guest-driven §3.5 loop ends on tick ${CUBE_FINAL_TICK}`, A.tick === CUBE_FINAL_TICK, `world_tick ${A.tick} after ${FR} frame() + ${A.steps.filter((s) => s.extraTick).length} tick()`);
  }

  // Every packet validates (the host rejected none) and decodes sanely.
  const packets = A.host.submittedPackets();
  check(`${P} render allowed: one valid packet per frame`, A.renderStatuses.every((s) => s === 0) && packets.length === FR, `render status ${renderA}, ${packets.length} packets`);
  let sane = 0;
  let prevId = -1n;
  for (let i = 0; i < packets.length; i++) {
    const p = decodePacket(packets[i].bytes);
    const unitQ = p.items.every((it) => Math.abs(Math.hypot(...it.rotation) - 1) < 1e-3);
    const live = p.items.every((it) => decodeHandle(it.mesh).family === HANDLE.FAMILY_MESH && decodeHandle(it.material).family === HANDLE.FAMILY_MATERIAL);
    const alphaOk = p.alpha >= 0 && p.alpha <= 1 && (!hostDriven || Math.abs(p.alpha - alphaQ16(A.alphas[i]) / 65536) < 1e-6);
    const sun = p.lights.find((l) => l.kind === 1);
    if (p.frameId > prevId && unitQ && live && alphaOk && sun && p.items.length >= 1) sane++;
    prevId = p.frameId;
  }
  check(`${P} packets: frame_id up, unit quats, live handles, alpha, sun`, sane === packets.length, `${sane}/${packets.length}`);
  {
    const sc = sceneUniforms(decodePacket(packets[0].bytes));
    check(`${P} packets: directional light shaded`, sc[19] === 1 && Math.abs(Math.hypot(sc[16], sc[17], sc[18]) - 1) < 1e-5, `toward-light ${[sc[16], sc[17], sc[18]].map((x) => x.toFixed(3))}`);
    const a = decodePacket(packets[hostDriven ? 200 : 0].bytes).items[0], b = decodePacket(packets[hostDriven ? 400 : 250].bytes).items[0];
    const moved = hostDriven ? !near(a.rotation, b.rotation, 1e-3) : (b.translation[2] < a.translation[2] - 5 && b.translation[0] > a.translation[0] + 5);
    check(`${P} packets: input moves the cube`, moved, hostDriven ? `q ${a.rotation.map((x) => x.toFixed(2))} -> ${b.rotation.map((x) => x.toFixed(2))}` : `t ${a.translation.map((x) => x.toFixed(2))} -> ${b.translation.map((x) => x.toFixed(2))}`);
  }

  // Presentation does not mutate authoritative state (clock not advanced,
  // so a guest-driven frame() commits no tick).
  {
    const h0 = A.run.stateHash();
    for (let i = 0; i <= 64; i++) A.run.frame(i / 64);
    check(`${P} frame() x65 leaves the state hash alone`, A.run.stateHash() === h0, h0.slice(0, 16));
  }

  const NO = await scenario({ inputs: false });
  check(`${P} negative: input changes the hash`, NO.hash !== A.hash && NO.tick === A.tick, `with input ${A.hash.slice(0, 16)}, without ${NO.hash.slice(0, 16)}`);

  // §11.2: rendering denied / unavailable / toggled -> same world.
  const B = await scenario({ render: () => 'denied' });
  check(`${P} render denied: CAPABILITY_DENIED, no packets, no resources`,
    B.renderStatuses.every((s) => s === S.CAPABILITY_DENIED) && B.host.submittedPackets().length === 0 && B.host.liveGpuResources().every((n) => n === 0),
    `render status ${statusList(countOf(B.renderStatuses))}`);
  check(`${P} render denied hash == render allowed hash`, B.hash === A.hash && B.tick === A.tick, `${B.hash.slice(0, 16)} @ tick ${B.tick}`);
  const D = await scenario({ render: () => 'unavailable' });
  check(`${P} render unavailable: RESOURCE_UNAVAILABLE, no packets`, D.renderStatuses.every((s) => s === S.RESOURCE_UNAVAILABLE) && D.host.submittedPackets().length === 0, `render status ${statusList(countOf(D.renderStatuses))}`);
  check(`${P} render unavailable hash == render allowed hash`, D.hash === A.hash && D.tick === A.tick, D.hash.slice(0, 16));
  const C = await scenario({ render: (f) => (f >= 100 && f < 250 ? 'denied' : f >= 250 && f < 300 ? 'unavailable' : 'granted') });
  const cs = countOf(C.renderStatuses);
  check(`${P} render toggled live: denied, unavailable, resumed`, cs.get(0) === FR - 200 && cs.get(S.CAPABILITY_DENIED) === 150 && cs.get(S.RESOURCE_UNAVAILABLE) === 50, `render status ${statusList(cs)}`);
  check(`${P} render toggled hash == render allowed hash`, C.hash === A.hash, C.hash.slice(0, 16));

  // Replay: the recorded host-input log on a fresh headless instance.
  const liveVcil = A.run.kernelLog();
  const R = await replayHeadless(bytes, A.run.log);
  check(`${P} replay headless == live hash`, R.hash === A.hash && R.ticks === A.tick && R.complete,
    `${R.ticks} ticks, ${logEventCount(A.run.log)} events, ${A.run.log.calls.size} logged host results, ${R.ms.toFixed(1)} ms${R.divergence ? `, diverged ${R.divergence}` : ''}`);
  if (liveVcil) {
    const same = R.kernelLog !== null && Buffer.compare(Buffer.from(R.kernelLog), Buffer.from(liveVcil)) === 0;
    check(`${P} replay reproduces the guest VCIL log byte for byte`, same && String.fromCharCode(...liveVcil.slice(0, 4)) === 'VCIL' && liveVcil.length === 48 + 32 * A.tick,
      `${liveVcil.length} B = 48 + 32 x ${A.tick}, sha256 ${hex(sha256(liveVcil)).slice(0, 16)}`);
  }
  const RB = await replayHeadless(bytes, B.run.log);
  check(`${P} replay of the render-denied log == live hash`, RB.hash === A.hash && RB.complete, RB.hash.slice(0, 16));
  {
    const tampered = cloneLog(A.run.log);
    const k = [...tampered.calls].find(([, c]) => c.kind === 'poll' && c.events.length > 0)?.[0];
    if (k) tampered.calls.delete(k);
    const T = await replayHeadless(bytes, tampered);
    check(`${P} negative: replay of a tampered log differs`, !!k && T.hash !== A.hash, `dropped input at ${k}: ${T.hash.slice(0, 16)}`);
  }

  if (!hostDriven) {
    // spirit_cube.rs c05: camera-only input never changes the hash.
    const LK = await scenario({ look: 2 });
    const v0 = decodePacket(packets[300].bytes).view, v1 = decodePacket(LK.host.submittedPackets()[300].bytes).view;
    const vcilSame = Buffer.compare(Buffer.from(/** @type {Uint8Array} */ (LK.run.kernelLog())), Buffer.from(/** @type {Uint8Array} */ (liveVcil))) === 0;
    check(`${P} mouse-look moves the camera, not the hash`, LK.hash === A.hash && vcilSame && !near(v0, v1, 1e-6), `view[300] differs, VCIL identical`);
    const ND = await scenario({ input: 'denied' });
    check(`${P} negative: input denied -> cube still, hash differs`, ND.hash !== A.hash && ND.tick === A.tick, ND.hash.slice(0, 16));
  } else {
    // The dev guest requests the pointer lock; a live browser may deny it.
    const PL = await scenario({ lockAdapter: () => S.CAPABILITY_DENIED });
    const lockCalls = [...PL.run.log.calls.values()].filter((c) => c.kind === 'lock');
    check(`${P} pointer lock denied live -> logged CAPABILITY_DENIED`, lockCalls.length > 0 && lockCalls.every((c) => c.kind === 'lock' && c.status === S.CAPABILITY_DENIED) && !PL.host.pointerLocked, `${lockCalls.length} lock calls`);
    const RPL = await replayHeadless(bytes, PL.run.log);
    check(`${P} replay with logged lock denial == live hash`, RPL.hash === PL.hash && RPL.complete, `lock-denied run ${PL.hash === A.hash ? 'equals' : 'differs from'} the lock-granted run`);
  }

  // GPU backend contract: after validation, copies only, never a status.
  const spy = new Spy();
  const SP = await scenario({ backend: spy });
  const spyPackets = SP.host.submittedPackets();
  {
    const [m, , mat] = SP.host.liveGpuResources();
    check(`${P} backend sees each validated resource once`, spy.n.createMesh === m && spy.n.createMaterial === mat && m >= 1 && mat >= 1 && !spy.n.destroy, `${JSON.stringify(spy.n)}`);
  }
  check(`${P} backend sees exactly the validated packets`,
    spy.subs.length === spyPackets.length && spy.subs.every((b, i) => b === spyPackets[i].bytes) && SP.hash === A.hash && statusList(countOf(SP.renderStatuses)) === renderA,
    `${spy.subs.length} packets, render status ${statusList(countOf(SP.renderStatuses))}`);
  {
    const late = new Spy();
    SP.host.setGpuBackend(late, { packetHistory: Infinity });
    const live = new Set([...decodePacket(spyPackets[spyPackets.length - 1].bytes).items.flatMap((it) => [it.mesh, it.material])]);
    check(`${P} a backend attached mid-run gets the live resources`, late.handles.length === live.size && late.handles.every((h) => live.has(h)), `${late.handles.length} re-announced`);
    SP.host.setGpuBackend(spy, { packetHistory: Infinity });
    const ix = SP.host.imports().vudo_world_v1;
    const before = JSON.stringify(spy.n);
    const bad = [ix.host_gpu_submit(37120, 100), ix.host_gpu_submit(-8, 312), ix.host_gpu_destroy(0), ix.host_gpu_create_mesh(38912, 23, 2048)];
    check(`${P} rejected calls never reach the backend`, JSON.stringify(spy.n) === before && bad.every((s) => s < 0), `statuses ${bad.join(' ')}`);
    const mesh = decodePacket(spyPackets[spyPackets.length - 1].bytes).items[0].mesh;
    const d = ix.host_gpu_destroy(mesh);
    check(`${P} destroy reaches the backend after success`, d === 0 && spy.n.destroy === 1, `status ${d}`);
    SP.run.dispose();
    check(`${P} dispose resets the backend`, spy.n.reset === 1, '');
  }
  const thrower = new Proxy({}, { get: (_, k) => (k === 'name' ? 'thrower' : () => { throw new Error(`boom ${String(k)}`); }) });
  const TH = await quiet(() => scenario({ backend: thrower }));
  check(`${P} a throwing backend changes no status and no hash`, statusList(countOf(TH.renderStatuses)) === renderA && TH.hash === A.hash && TH.host.submittedPackets().length === FR, `render status ${statusList(countOf(TH.renderStatuses))}`);

  // Golden: the dol native host's value for the same script.
  /** @type {{file:string, expected:string, actual:string, tick:number}|null} */
  let golden = null;
  if (guest.golden) {
    const expected = readFileSync(join(here, guest.golden.file), 'utf8').trim();
    golden = { file: guest.golden.file, expected, actual: A.hash, tick: A.tick };
    check(`${P} golden ${guest.golden.file}`, A.hash === expected && A.tick === guest.golden.tick, A.hash === expected ? `${A.hash} @ tick ${A.tick}` : `got ${A.hash} want ${expected}`);
  } else {
    console.log(`SKIP  ${P} golden: the dev stand-in has no dol golden`);
  }
  perGuest[guest.id] = { path: guest.path, sha256: hex(sha256(bytes)), loop: guest.loop, stand_in: !!guest.stand_in, frames: FR, ticks: A.tick, live_hash: A.hash, replay_hash: R.hash, render_denied_hash: B.hash, golden };
}

// ---------------------------------------------------------------------------
// 6. Pointer-lock adapter contract (host)
// ---------------------------------------------------------------------------
{
  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: new ManualClock() }));
  let calls = 0;
  host.setPointerLockAdapter(() => { calls++; return 42; });
  const ix = host.imports().vudo_world_v1;
  const odd = ix.host_pointer_lock(1);
  const inval = ix.host_pointer_lock(2);
  host.setPolicy('world.input', 'denied');
  const denied = ix.host_pointer_lock(1);
  check('lock adapter: bad answer -> RESOURCE_UNAVAILABLE; arg, gate first',
    odd === S.RESOURCE_UNAVAILABLE && inval === S.INVALID_ARGUMENT && denied === S.CAPABILITY_DENIED && calls === 1 && !host.pointerLocked,
    `${odd} ${inval} ${denied}, adapter called ${calls}x`);
  host.dispose();
}

const failed = checks.filter((c) => !c.ok);
const result = {
  runner: 'demos/cube/run.mjs',
  node: process.version,
  default_guest: DEFAULT_GUEST,
  guests: perGuest,
  golden: perGuest.cube?.golden ?? null,
  passed: checks.length - failed.length,
  total: checks.length,
  ok: failed.length === 0,
  checks,
};
writeFileSync(join(here, 'last-run.json'), JSON.stringify(result, null, 2) + '\n');
console.log(`\n${result.passed}/${result.total} checks passed (${Object.keys(perGuest).join(', ')})`);
if (failed.length) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '));
  process.exit(1);
}
