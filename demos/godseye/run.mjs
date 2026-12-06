#!/usr/bin/env node
// Headless oracle for the God's Eye demo (RFC 0003 P5: §3.5, §8, §11.2,
// §12, §14). For each guest it runs a scripted session on the browser host
// with the fake GPU and checks:
//   * every RenderPacket validates and decodes sanely;
//   * render denied / unavailable gives the same state hash;
//   * a host-results replay and the guest's own VCIL replay (set_replay)
//     both reproduce the live hash;
//   * snapshot -> restore -> continue equals an uninterrupted run, also when
//     restoring into an instance that went somewhere else;
//   * time travel (nearest snapshot + set_replay) reproduces the recorded
//     hash at random ticks, and a tampered log or snapshot is caught;
//   * set_focus, inspect and camera-only input never change the hash;
//   * InspectorFrame parsing is correct (independent decode, synthetic
//     frames with i64 extremes, rejection of malformed frames);
//   * overlay math: BigInt sector deltas are exact at 1e9 m+, every
//     InspectorFrame entity lands on its RenderPacket item, grid steps;
//   * instanced batching groups by (mesh, material) and keeps every item;
//   * for a vendored real guest, the final hash equals the dol golden and
//     its InspectorFrame at the golden tick hashes to the dol digest;
//   * world_id_ptr (optional export) equals the VCIL header's WorldId, and
//     build-info.json agrees with vendor.lock.json and the wasm;
//   * oracle.json (the page's "matches headless oracle" badge) equals a
//     fresh headless run: scripted and idle sessions, and the same final
//     hash with and without camera input and inspector calls.
// Exits non-zero on any failure and writes last-run.json.
//
//   node demos/godseye/run.mjs [--guest <id>] [--write-oracle]
//   --write-oracle  regenerate oracle.json on purpose (after a re-vendor);
//                   review the diff like any golden.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpiritRun, replayHeadless, logEventCount } from '../_shared/spirit-run.js';
import { Timeline, travelTo, missingTravelExports } from '../_shared/timeline.js';
import { parseInspectorFrame, interpolateFrame, deltaM, relToSector, entityKey, parentChain, INSPECTOR, INVISIBLE_KINDS, Q16 } from '../_shared/inspector.js';
import { overlayCamera, project, gridStep, scaleBar, precisionBudget, floorDiv, Trails } from '../_shared/overlay.js';
import { decodePacket, decodeMesh, buildBatches, frameUniforms, matchItem, viewEye, meshRadius, perspectivePlanes, INSTANCE_FLOATS, FRAME_FLOATS } from '../_shared/gpu-common.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig, STATUS } from '../_shared/vudo-host.js';
import { checkVendored, checkDolLinks, dolLinksIn } from '../_shared/vendor-check.mjs';
import { sha256, hex } from '../_shared/sha256.js';
import { GUESTS, DEFAULT_GUEST, NEXUS_RUNS } from './guests.js';
import { godseyeScript, orreryScript, cubeScript, helloScript, ORRERY, KEY } from './scripts.js';
import { oracleVerdict, oracleHash, vcilIdle, vcilWorldId, noKeyEvents, nexusVerdict } from './oracle.js';

const S = STATUS;
const here = dirname(fileURLToPath(import.meta.url));
const argGuest = process.argv.includes('--guest') ? process.argv[process.argv.indexOf('--guest') + 1] : null;
const writeOracle = process.argv.includes('--write-oracle');

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} ${detail}`);
};
const short = (/** @type {string} */ h) => h.slice(0, 16);

// ---------------------------------------------------------------------------
// 1. Vendored files and the dev guest build
// ---------------------------------------------------------------------------
if (existsSync(join(here, 'vendor.lock.json'))) {
  const drift = checkVendored(here);
  for (const r of drift.rows) check(`drift ${r.file}`, r.ok, r.detail);
  if (!drift.dolFound) console.log(`SKIP  univrs-dol not found at ${drift.dolDir}; source drift unchecked`);
  // Links into univrs-dol from build-info.json (the page's Provenance panel)
  // and NOTE.md must resolve at the commit they name, so they cannot rot.
  // Links to the Spirits and the ABI must be pinned to the vendored commit.
  const lock = JSON.parse(readFileSync(join(here, 'vendor.lock.json'), 'utf8'));
  // One build-info file per vendored world (orrery, cube, hello-dol).
  const infos = [lock.build_info ?? []].flat().map((/** @type {any} */ bi) => ({ out: bi.out, info: existsSync(join(here, bi.out)) ? JSON.parse(readFileSync(join(here, bi.out), 'utf8')) : null }));
  check('build-info: one file per world, every world vendored', ['orrery', 'cube', 'hello-dol'].every((w) => infos.some((x) => x.info?.spirit === w)) && GUESTS.filter((g) => !g.stand_in).every((g) => infos.some((x) => x.out === g.buildInfo)),
    infos.map((x) => `${x.out}: ${x.info?.spirit ?? 'MISSING'} (${x.info?.track ?? '?'})`).join(', '));
  const note = existsSync(join(here, 'NOTE.md')) ? readFileSync(join(here, 'NOTE.md'), 'utf8') : '';
  const noteLinks = dolLinksIn(note);
  const pinned = noteLinks.filter((l) => /^worlds\/(spirits|abi)\//.test(l.path));
  const badPins = pinned.filter((l) => l.ref !== lock.source_commit);
  const pinnedWorlds = ['orrery', 'cube', 'hello-dol'].filter((w) => pinned.some((l) => l.path.startsWith(`worlds/spirits/${w}`)));
  check('NOTE.md: Spirit and ABI links pinned to the vendored commit', noteLinks.length > 5 && pinned.length >= 5 && badPins.length === 0 && pinnedWorlds.length === 3,
    badPins.length ? `not pinned: ${badPins.map((l) => `${l.ref.slice(0, 7)}:${l.path}`).join(', ')}` : `${pinned.length} pinned of ${noteLinks.length} univrs-dol links (${pinnedWorlds.join(', ')})`);
  if (drift.dolFound) {
    // CI checks out univrs-dol main at depth 1: once main moves past the
    // vendored commit, fetch the pinned commits so the checks below see them.
    for (const c of new Set([lock.source_commit, ...infos.map((x) => x.info?.dol_commit)].filter(Boolean))) {
      try { execFileSync('git', ['-C', drift.dolDir, 'cat-file', '-e', `${c}^{commit}`], { stdio: 'ignore' }); } catch {
        try { execFileSync('git', ['-C', drift.dolDir, 'fetch', '-q', '--depth', '1', 'origin', c], { stdio: 'ignore' }); } catch { /* checks below report it */ }
      }
    }
    /** @type {[string, any[]][]} */
    const groups = infos.map((x) => [`${x.out} sources`, x.info ? Object.values(x.info.sources ?? {}).map((p) => ({ ref: x.info.dol_commit, path: String(p) })) : []]);
    // hello-dol is DOL only: no Rust sources at the build commit.
    const hello = infos.find((x) => x.info?.spirit === 'hello-dol')?.info;
    if (hello) {
      const files = execFileSync('git', ['-C', drift.dolDir, 'ls-tree', '-r', '--name-only', hello.dol_commit, hello.sources.spirit]).toString().trim().split('\n');
      check('hello-dol: DOL only (no Rust in the Spirit, no rust link)', hello.track === 'dol' && !hello.sources.rust && files.some((f) => f.endsWith('.dol')) && !files.some((f) => /\.rs$|Cargo\.toml$/.test(f)),
        `${files.map((f) => f.split('/').at(-1)).join(', ')} @ ${hello.dol_commit.slice(0, 7)}`);
    }
    for (const [name, links] of /** @type {[string, any[]][]} */ ([...groups, ['NOTE.md links', noteLinks]])) {
      const rows = checkDolLinks(drift.dolDir, links);
      const bad = rows.filter((r) => !r.ok);
      const warn = rows.filter((r) => r.ok && r.detail.startsWith('WARN'));
      check(`links: ${name} resolve in univrs-dol`, rows.length > 0 && bad.length === 0, bad.length ? bad.map((r) => `${r.file}: ${r.detail}`).join('; ') : `${rows.length} links${warn.length ? `, WARN ${warn.length} checked in the working tree only` : ''}`);
    }
    // negative: a path that does not exist is caught
    const neg = checkDolLinks(drift.dolDir, [{ ref: lock.source_commit, path: 'worlds/spirits/orrery/no-such.dol' }, { ref: 'main', path: 'worlds/RFC/0004-spirit-developer-path.md', anchor: 'no-such-heading' }]);
    check('negative: links to a missing file or heading are caught', neg.every((r) => !r.ok), neg.map((r) => r.detail).join('; '));
  } else console.log('SKIP  univrs-dol not found; NOTE.md / build-info.json links unchecked');
}
try {
  execFileSync('cargo', ['--version'], { stdio: 'ignore' });
  execFileSync(join(here, 'dev-guest/build.sh'), ['--check'], { stdio: 'pipe' });
  check('dev guest .wasm rebuilt from src/ is identical', true, 'dev-guest/build.sh --check');
} catch (e) {
  const out = String(/** @type {any} */ (e).stderr ?? '');
  if (/drift/.test(out)) check('dev guest .wasm rebuilt from src/ is identical', false, out.trim());
  else console.log('SKIP  cargo / wasm32 target not available; dev guest build drift unchecked');
}

// ---------------------------------------------------------------------------
// 2. InspectorFrame parsing on synthetic frames
// ---------------------------------------------------------------------------
/** @param {{tick:bigint, cam:{sector:bigint[], local:number[]}, recs:any[]}} f */
function encodeFrame(f) {
  const b = new Uint8Array(64 + 80 * f.recs.length);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, INSPECTOR.MAGIC, true); dv.setUint16(4, 1, true); dv.setUint16(6, 80, true); dv.setUint32(8, f.recs.length, true);
  dv.setBigUint64(16, f.tick, true);
  f.cam.sector.forEach((v, k) => dv.setBigInt64(24 + 8 * k, v, true));
  f.cam.local.forEach((v, k) => dv.setInt32(48 + 4 * k, v, true));
  f.recs.forEach((r, i) => {
    const at = 64 + 80 * i;
    dv.setUint32(at, r.index, true); dv.setUint32(at + 4, r.generation, true); dv.setUint32(at + 8, r.parent, true); dv.setUint32(at + 12, r.kind, true);
    r.sector.forEach((/** @type {bigint} */ v, /** @type {number} */ k) => dv.setBigInt64(at + 16 + 8 * k, v, true));
    r.local.forEach((/** @type {number} */ v, /** @type {number} */ k) => dv.setInt32(at + 40 + 4 * k, v, true));
    dv.setInt32(at + 52, r.scale, true);
    r.rot.forEach((/** @type {number} */ v, /** @type {number} */ k) => dv.setInt32(at + 56 + 4 * k, v, true));
    dv.setUint32(at + 72, r.flags, true);
  });
  return b;
}
{
  const I64MAX = (1n << 63n) - 1n, I64MIN = -(1n << 63n);
  const recs = [
    { index: 0, generation: 1, parent: 0xffffffff, kind: 1, sector: [0n, 0n, 0n], local: [0, 0, 0], scale: 20000 * Q16, rot: [0, 0, 0, 1 << 30], flags: 0 },
    { index: 7, generation: 3, parent: 0, kind: 2, sector: [976562n, -3n, -976563n], local: [-(512 * Q16), 512 * Q16 - 1, 12345], scale: Q16 / 2, rot: [-(1 << 30), 0, 0, 0], flags: 5 },
    { index: 8, generation: 1, parent: 7, kind: 3, sector: [I64MAX, I64MIN, 1n], local: [1, -1, 0], scale: 0x7fffffff, rot: [0x7fffffff, -0x80000000, 0, 0], flags: 0xffffffff },
    { index: 9, generation: 1, parent: 8, kind: 77, sector: [0n, 0n, 0n], local: [0, 0, 0], scale: 0, rot: [0, 0, 0, 1 << 30], flags: 0 },
  ];
  const bytes = encodeFrame({ tick: 0xfedcba9876543210n, cam: { sector: [-1n, 2n, I64MIN], local: [-5, 6, 7] }, recs });
  const f = parseInspectorFrame(bytes);
  const ok = f.tick === 0xfedcba9876543210n && f.camera.sector[2] === I64MIN && f.camera.local[0] === -5 && f.records.length === 4
    && f.records[1].pos.sector[0] === 976562n && f.records[1].pos.local[1] === 512 * Q16 - 1 && f.records[1].generation === 3 && f.records[1].flags === 5
    && f.records[2].pos.sector[0] === I64MAX && f.records[2].pos.sector[1] === I64MIN && f.records[2].rot[1] === -2 && f.records[2].flags === 0xffffffff
    && f.records[0].parent === INSPECTOR.ROOT && f.records[0].scale === 20000 && f.records[1].rot[0] === -1 && f.records[3].kind === 77;
  check('inspector: synthetic frame decodes (i64 extremes, Q16.16, Q2.30)', ok, `${f.records.length} records, tick 0x${f.tick.toString(16)}`);
  const ch = parentChain(f, f.records[3]);
  check('inspector: parent chain walks to the root', ch.chain.map((r) => r.index).join('>') === '9>8>7>0' && !ch.broken, ch.chain.map((r) => r.index).join(' > '));
  const loop = encodeFrame({ tick: 1n, cam: { sector: [0n, 0n, 0n], local: [0, 0, 0] }, recs: [{ ...recs[1], index: 1, parent: 2 }, { ...recs[1], index: 2, parent: 1 }] });
  check('inspector: parent cycle reported, not followed', parentChain(parseInspectorFrame(loop), parseInspectorFrame(loop).records[0]).broken === 'cycle', 'cycle');
  /** @type {[string, (b: Uint8Array) => void][]} */
  const bad = [
    ['magic', (b) => { b[0] = 0x58; }],
    ['version', (b) => { b[4] = 2; }],
    ['record_size', (b) => { b[6] = 64; }],
    ['count vs length', (b) => { b[8] = 5; }],
  ];
  const rejected = bad.filter(([, mut]) => { const c = bytes.slice(); mut(c); try { parseInspectorFrame(c); return false; } catch { return true; } });
  let truncated = false;
  try { parseInspectorFrame(bytes.slice(0, bytes.length - 1)); } catch { truncated = true; }
  check('inspector: negative: malformed frames are rejected', rejected.length === bad.length && truncated, `${rejected.map(([n]) => n).join(', ')}, truncated`);
}

// ---------------------------------------------------------------------------
// 3. Overlay math (camera-relative precision, grid, scale bar)
// ---------------------------------------------------------------------------
{
  // 1e9 m away, 1 Q16.16 ulp apart: the integer-first delta keeps it exactly.
  const a = { sector: [976562n, 0n, -976563n], local: [123, -77, 5] };
  const b = { sector: [976562n, 0n, -976563n], local: [124, -77, 5] };
  const d = deltaM(b, a);
  const far = { sector: [9765625n, 0n, 0n], local: [1, 0, 0] }; // 1e10 m
  const rel = relToSector(far, [9765625n, 0n, 0n]);
  const naive = Math.fround(9765625 * 1024 + 1 / Q16) - 9765625 * 1024;
  check('overlay: BigInt sector deltas exact at 1e9-1e10 m', d[0] === 1 / Q16 && d[1] === 0 && rel[0] === 1 / Q16, `Δ = ${d[0]} m (1 ulp); naive f32 global would give ${naive} m`);
  const big = deltaM({ sector: [(1n << 62n), 0n, 0n], local: [0, 0, 0] }, { sector: [(1n << 62n) - 3n, 0n, 0n], local: [65536, 0, 0] });
  check('overlay: deltas beyond 2^53 m stay exact (integer first)', big[0] === 3 * 1024 - 1, `${big[0]} m between sectors 2^62-3 and 2^62`);
  const g1 = gridStep(0.01), g2 = gridStep(50), g3 = gridStep(1e7);
  check('overlay: grid step adapts (sub-sector, sectors, 2^k sectors)', g1.sectors === 0n && g1.step <= 1 && g2.sectors === 8n && g3.sectors > 1n << 19n && (g3.sectors & (g3.sectors - 1n)) === 0n,
    `${g1.step} m, ${g2.step} m (${g2.sectors} sectors), ${g3.sectors} sectors`);
  check('overlay: floorDiv rounds toward -inf for negative sectors', floorDiv(-1n, 8n) === -1n && floorDiv(-8n, 8n) === -1n && floorDiv(-9n, 8n) === -2n && floorDiv(9n, 8n) === 1n, '-1/8 -> -1, -9/8 -> -2');
  const sb = scaleBar(1234.5);
  check('overlay: scale bar picks 1-2-5 lengths', [1, 2, 5].includes(sb.metres / 10 ** Math.floor(Math.log10(sb.metres))) && sb.px <= 150, `${sb.metres} m = ${sb.px.toFixed(1)} px`);
}

// ---------------------------------------------------------------------------
// 4. Per-guest sessions
// ---------------------------------------------------------------------------
/** @type {Record<string, any>} */
const perGuest = {};
// The orrery and the dev stand-in implement the full P5 contract (inspector,
// overlays, time travel); the cube and hello-dol run in section 5.
const P5 = GUESTS.filter((g) => g.script === 'orrery' || g.script === 'godseye');
const only = argGuest ? P5.filter((g) => g.id === argGuest) : P5;
if (argGuest && !GUESTS.some((g) => g.id === argGuest)) throw new Error(`unknown guest ${argGuest}`);

/** Seeded PRNG for the random time-travel ticks. @param {number} s */
const rng = (s) => () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 2 ** 32);

for (const guest of only) {
  const P = `[${guest.id}]`;
  const isOrrery = guest.script === 'orrery';
  /** The guest's normative scripted session. */
  const baseScript = () => (isOrrery ? orreryScript(0) : godseyeScript());
  const bytes = new Uint8Array(readFileSync(join(here, guest.path)));
  console.log(`\n${P} ${guest.path} sha256 ${hex(sha256(bytes))} (${bytes.length} bytes)${guest.stand_in ? ', DEV STAND-IN' : ''}`);

  /**
   * Runs the scripted session.
   * @param {{render?: (f:number) => 'granted'|'denied'|'unavailable', script?: any, inspectEvery?: boolean, timeline?: Timeline, onFrame?: (f:number, run:SpiritRun) => void, beforeFrame?: (f:number, run:SpiritRun) => void, focusSpam?: boolean}} [v]
   */
  const scenario = async (v = {}) => {
    const steps = v.script ?? baseScript();
    const clock = new ManualClock();
    const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
    const run = await SpiritRun.create(bytes, { host });
    const applyRender = (/** @type {number} */ f) => {
      const r = v.render?.(f) ?? 'granted';
      host.setPolicy('world.render', r === 'denied' ? 'denied' : 'granted');
      host.setUnavailable('world.render', r === 'unavailable');
    };
    applyRender(0);
    const initStatus = run.init();
    v.timeline?.observe(run);
    /** @type {number[]} */ const frameStatuses = [];
    /** @type {number[]} */ const renderStatuses = [];
    /** @type {number[]} */ const focusStatuses = [];
    let inspected = 0;
    /** @type {number[]} */ const tickStatuses = [];
    steps.forEach((/** @type {any} */ st, /** @type {number} */ f) => {
      clock.advance(st.dt_us);
      applyRender(f);
      for (const e of st.events) host.pushInput({ ...e });
      if (st.focus) focusStatuses.push(run.setFocus(st.focus[0], st.focus[1]));
      if (st.inspect) { const b = run.inspect(); if (b) { parseInspectorFrame(b); inspected++; } }
      if (v.focusSpam && f % 7 === 0) focusStatuses.push(run.setFocus((f * 13) % 40, 1));
      v.beforeFrame?.(f, run);
      frameStatuses.push(run.frame());
      renderStatuses.push(run.renderStatus());
      if (v.inspectEvery) { const b = run.inspect(); if (b) { parseInspectorFrame(b); inspected++; } }
      v.timeline?.observe(run);
      v.onFrame?.(f, run); // sees the state the frame's packet was built from
      if (st.extraTick) { tickStatuses.push(run.tick()); v.timeline?.observe(run); }
    });
    return { run, host, hash: run.stateHash(), tick: run.worldTick(), initStatus, frameStatuses, renderStatuses, tickStatuses, focusStatuses, inspected, steps };
  };

  const tl = new Timeline({ every: 60 });
  /** @type {{f:number, tick:number, packet:any, frame:any, prev:any, drawn:any}[]} */
  const samples = [];
  // Sample near these frames: at the first frame whose packet interpolates
  // between two committed ticks we saw (a frame that ran 2+ ticks hides tick - 1).
  const SAMPLE = [5, 100, 290, 330, 380, 420, 460, 505, 610];
  /** committed frames seen around each sample (by tick), for interpolation */
  const seen = new Map();
  let next = 0;
  const near = (/** @type {number} */ f) => next < SAMPLE.length && f >= SAMPLE[next] - 3;
  const look = (/** @type {SpiritRun} */ run) => {
    const b = run.inspect();
    const fr = b ? parseInspectorFrame(b) : null;
    if (fr) seen.set(fr.tick, fr);
    return fr;
  };
  const A = await scenario({
    timeline: tl,
    // inspect() is presentation-only (checked below), so sampling never perturbs the run
    beforeFrame: (f, run) => { if (near(f)) look(run); },
    onFrame: (f, run) => {
      if (!near(f)) return;
      const frame = look(run);
      if (f < SAMPLE[next] || !frame) return;
      const prev = seen.get(frame.tick - 1n) ?? null;
      if (!prev && f < SAMPLE[next] + 12) return;
      const packet = decodePacket(run.host.submittedPackets().at(-1)?.bytes ?? new Uint8Array());
      // what the renderer drew: committed tick - 1 -> tick at the packet's alpha
      samples.push({ f, tick: run.worldTick(), packet, frame, prev, drawn: interpolateFrame(prev, frame, packet.alpha) });
      next++;
      seen.clear();
    },
  });
  const FR = A.steps.length;
  const missing = missingTravelExports(A.run);
  check(`${P} exports the P5 contract`, missing.length === 0 && ['set_focus', 'inspect', 'inspect_ptr', 'render_status'].every((n) => A.run.has(n)), missing.length ? `missing ${missing.join(', ')}` : 'core + persistence + replay + presentation');
  check(`${P} init and every frame() / tick() succeed`, A.initStatus === 0 && A.frameStatuses.every((s) => s === 0) && A.tickStatuses.every((s) => s === 0), `init ${A.initStatus}, ${FR} frames, ${A.tickStatuses.length} extra tick() calls`);
  {
    // §3.5: at most floor(clamped elapsed / 16.667 ms) ticks from frame() (the
    // 250 ms clamp and the catch-up limit only ever drop ticks), plus tick() calls.
    const clamped = A.steps.reduce((n, /** @type {any} */ st) => n + Math.min(st.dt_us, 250_000), 0);
    const most = Math.floor((clamped * 60) / 1e6) + A.tickStatuses.length;
    const hitch = Math.max(...A.steps.map((/** @type {any} */ st) => st.dt_us));
    check(`${P} guest-owned §3.5 loop: hitch clamped, catch-up <= 4`, A.tick <= most && A.tick >= most - 25, `world_tick ${A.tick} after ${FR} frame() (one ${hitch / 1000} ms hitch); clamp bound ${most}`);
  }

  // Packets
  const packets = A.host.submittedPackets();
  check(`${P} render allowed: one valid packet per frame`, A.renderStatuses.every((s) => s === 0) && packets.length === FR, `${packets.length} packets accepted by host_gpu_submit`);
  let sane = 0, prevId = -1n, items = 0, points = 0, dirs = 0;
  for (const pk of packets) {
    const p = decodePacket(pk.bytes);
    const unitQ = p.items.every((it) => Math.abs(Math.hypot(...it.rotation) - 1) < 1e-3);
    const pl = perspectivePlanes(p.projection);
    if (p.frameId > prevId && unitQ && pl && p.items.length > 0) sane++;
    prevId = p.frameId;
    items = Math.max(items, p.items.length);
    points = Math.max(points, p.lights.filter((l) => l.kind === 2).length);
    dirs = Math.max(dirs, p.lights.filter((l) => l.kind === 1).length);
  }
  check(`${P} packets: frame_id up, unit quats, perspective [0,1]`, sane === packets.length, `${sane}/${packets.length}, up to ${items} items, ${points} point + ${dirs} directional lights`);

  // InspectorFrame vs packet, and overlay alignment
  {
    let okFrames = 0, matched = 0, total = 0, worst = 0, indep = true, interp = 0, compressed = 0;
    for (const s of samples) {
      if (!s.frame) continue;
      const fr = s.frame;
      // independent re-decode with a DataView, field by field
      const raw = A.run.inspect();
      if (raw) {
        const dv = new DataView(raw.buffer);
        const n = dv.getUint32(8, true);
        for (let i = 0; i < Math.min(n, 64); i++) {
          const at = 64 + 80 * i, r = /** @type {any} */ (parseInspectorFrame(raw)).records[i];
          if (dv.getUint32(at, true) !== r.index || dv.getBigInt64(at + 16, true) !== r.pos.sector[0] || dv.getInt32(at + 48, true) !== r.pos.local[2] || dv.getInt32(at + 52, true) / 65536 !== r.scale) indep = false;
        }
      }
      if (fr.tick === BigInt(s.tick) && fr.records.length > 0) okFrames++;
      if (s.prev) interp++;
      const eye = viewEye(s.packet.view);
      for (const r of s.drawn.records) {
        if (INVISIBLE_KINDS.has(r.kind)) continue; // pivots and tilts are never drawn
        total++;
        const rel = relToSector(r.pos, s.packet.cameraSector);
        const i = matchItem(s.packet, rel, { eye });
        if (i >= 0) {
          matched++;
          const t = s.packet.items[i].translation;
          const a = [rel[0] - eye[0], rel[1] - eye[1], rel[2] - eye[2]], b = [t[0] - eye[0], t[1] - eye[1], t[2] - eye[2]];
          const da = Math.hypot(...a), db = Math.hypot(...b);
          worst = Math.max(worst, Math.acos(Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (da * db || 1))));
          if (db < da * (1 - 1e-6) - 1e-3) compressed++;
        }
      }
    }
    check(`${P} inspect(): frames parse, tick matches world_tick`, okFrames === samples.length && indep, `${okFrames}/${samples.length} sampled frames, independent DataView decode agrees`);
    check(`${P} overlay alignment: every entity lands on its packet item`, matched === total && total > 0 && interp > 0,
      `${matched}/${total} records on their item's ray (worst ${worst.toExponential(2)} rad), ${compressed} drawn distance-compressed, ${interp}/${samples.length} samples interpolated at the packet alpha`);
    const s0 = samples[0];
    if (s0?.frame) {
      let onScreen = 0, sameAsItem = 0, worstPx = 0;
      for (const sm of samples) {
        const cam = overlayCamera(sm.packet, 1280, 720);
        const eye = viewEye(sm.packet.view);
        for (const r of sm.drawn.records) {
          if (INVISIBLE_KINDS.has(r.kind)) continue;
          const rel = relToSector(r.pos, sm.packet.cameraSector);
          const a = project(cam, rel);
          if (!a || a.x < 0 || a.x > 1280 || a.y < 0 || a.y > 720) continue;
          onScreen++;
          const i = matchItem(sm.packet, rel, { eye });
          const b = i >= 0 ? project(cam, sm.packet.items[i].translation) : null;
          const d = b ? Math.hypot(a.x - b.x, a.y - b.y) : Infinity;
          worstPx = Math.max(worstPx, d);
          if (d < 0.5) sameAsItem++;
        }
      }
      check(`${P} overlay: markers project within 0.5 px of the geometry`, sameAsItem === onScreen && onScreen > 0, `${sameAsItem}/${onScreen} on-screen markers over ${samples.length} views, worst ${worstPx.toExponential(2)} px`);
      const budgets = samples.filter((s) => s.frame).map((s) => ({ f: s.f, b: precisionBudget(overlayCamera(s.packet, 1280, 720), s.frame) }));
      const worst = budgets.reduce((a, b) => (b.b.relPx > a.b.relPx ? b : a));
      const near = budgets.reduce((a, b) => (b.b.naivePx > a.b.naivePx ? b : a));
      check(`${P} overlay: f32 error budget held at every sampled zoom`, budgets.every((x) => x.b.held),
        `worst ${worst.b.relPx.toExponential(2)} px (frame ${worst.f}); at frame ${near.f} naive global f32 would be ${near.b.naivePx.toFixed(0)} px (${near.b.naiveM.toFixed(1)} m), camera-relative ${near.b.relPx.toExponential(2)} px`);
    }
    // trails follow the parent frame
    const tr = new Trails();
    for (const s of samples) if (s.frame) tr.observe(s.frame);
    const kinds = new Set([...tr.buf.keys()].map((k) => samples.at(-1)?.frame?.byKey.get(k)?.kind));
    check(`${P} overlay: trails recorded for planets, moons, avatar`, kinds.has(2) && kinds.has(3) && kinds.has(5), `${tr.buf.size} trails`);
  }

  // Instanced batching (pure part of both backends)
  {
    const p = decodePacket(packets.at(-1)?.bytes ?? new Uint8Array());
    /** @type {Map<number, number>} */
    const radius = new Map();
    for (const [h, d] of A.host.meshes.entries()) radius.set(h, meshRadius(decodeMesh(d).vertices));
    /** @type {Map<number, number>} */
    const alpha = new Map();
    for (const [h, d] of A.host.materials.entries()) alpha.set(h, d[18]);
    const t0 = performance.now();
    let bb = buildBatches(p, (h) => (radius.has(h) ? { radius: /** @type {number} */ (radius.get(h)) } : undefined), (h) => (alpha.has(h) ? { alphaMode: /** @type {number} */ (alpha.get(h)) } : undefined), { highlight: 3 });
    for (let i = 0; i < 49; i++) bb = buildBatches(p, (h) => (radius.has(h) ? { radius: /** @type {number} */ (radius.get(h)) } : undefined), (h) => (alpha.has(h) ? { alphaMode: /** @type {number} */ (alpha.get(h)) } : undefined), { highlight: 3 });
    const ms = (performance.now() - t0) / 50;
    const pairs = new Set(p.items.map((it) => `${it.mesh}:${it.material}`));
    const covered = bb.batches.reduce((n, b) => n + b.count, 0);
    const contiguous = bb.batches.every((b, i) => i === 0 || b.first === bb.batches[i - 1].first + bb.batches[i - 1].count);
    // every item appears exactly once with its own translation
    const seen = new Set();
    for (const b of bb.batches) for (let k = 0; k < b.count; k++) {
      const at = (b.first + k) * INSTANCE_FLOATS;
      seen.add(`${b.mesh}:${b.material}:${bb.data[at]}:${bb.data[at + 1]}:${bb.data[at + 2]}`);
    }
    const want = new Set(p.items.map((it) => `${it.mesh}:${it.material}:${Math.fround(it.translation[0])}:${Math.fround(it.translation[1])}:${Math.fround(it.translation[2])}`));
    check(`${P} renderer: ${p.items.length} items -> one instanced draw per (mesh, material)`, bb.batches.length === pairs.size && covered === p.items.length && contiguous && [...want].every((k) => seen.has(k)),
      `${bb.batches.length} batches + 1 sky draw, CPU batching ${ms.toFixed(2)} ms/frame`);
    const emissive = []; const hl = [];
    for (let i = 0; i < bb.drawn; i++) { if (bb.data[i * INSTANCE_FLOATS + 3] === 1) emissive.push(i); if (bb.data[i * INSTANCE_FLOATS + 11] === 1) hl.push(i); }
    check(`${P} renderer: point light inside a body -> self-lit; one highlight`, (points === 0 || emissive.length >= 1) && hl.length === 1, `${emissive.length} emissive, ${hl.length} highlighted`);
    const fu = frameUniforms(p, { background: 1 });
    check(`${P} renderer: frame uniforms (lights, log depth, sky)`, fu.length === FRAME_FLOATS && fu[40] === dirs && fu[41] === points && fu[42] > 0 && fu[39] === 1, `${fu[40]} dir, ${fu[41]} point, log-depth coef ${fu[42].toExponential(3)}`);
  }

  // Presentation calls do not mutate authoritative state
  {
    const h0 = A.run.stateHash(), t0 = A.run.worldTick();
    const before = A.run.kernelLog();
    for (let i = 0; i < 40; i++) { A.run.inspect(); A.run.setFocus(i, 1); A.run.frame(); }
    A.run.setFocus(0xffffffff, 0);
    const st = [A.run.setFocus(99999, 1), A.run.setFocus(1, 999)];
    const after = A.run.kernelLog();
    check(`${P} set_focus + inspect + frame() x40 (no clock) leave the hash`, A.run.stateHash() === h0 && A.run.worldTick() === t0 && Buffer.compare(Buffer.from(/** @type {Uint8Array} */ (before)), Buffer.from(/** @type {Uint8Array} */ (after))) === 0, short(h0));
    check(`${P} negative: set_focus rejects unknown / stale ids`, st[0] < 0 && st[1] < 0, `statuses ${st.join(' ')}`);
  }

  const sameLog = (/** @type {SpiritRun} */ a, /** @type {SpiritRun} */ b) => Buffer.compare(Buffer.from(/** @type {Uint8Array} */ (a.kernelLog())), Buffer.from(/** @type {Uint8Array} */ (b.kernelLog()))) === 0;
  /** Final hash of each presentation variant of the scripted session (oracle.json `presentation`). @type {Record<string, string>} */
  const presentation = { scripted: A.hash };
  if (isOrrery) {
    // dol o06: wheel, God view, pitch drags while walking, yaw drags while
    // standing, set_focus and inspect never change the hash or the log.
    for (const look of [1, 2, 3]) {
      const L = await scenario({ script: orreryScript(look) });
      const view = (/** @type {any} */ r) => Array.from(decodePacket(r.host.submittedPackets()[640].bytes).view);
      const moved = view(L).some((x, k) => x !== view(A)[k]);
      check(`${P} camera look variant ${look}: same hash and VCIL log`, L.hash === A.hash && sameLog(L.run, A.run) && moved && L.focusStatuses.every((s) => s === 0),
        `${L.inspected} inspect(), ${L.focusStatuses.length} set_focus, view at frame 640 ${moved ? 'differs' : 'SAME'}`);
      presentation[`look_${look}`] = L.hash;
      L.run.dispose();
    }
    // (C) The same session with NO camera input and no inspector calls: keep
    // only authoritative input (W/A/S/D/Shift, focus loss, and the orbit at
    // frames 99..121 that sets the walking heading); drop the wheel, God
    // view, pans, follow. Same hash and log as the session with them, and as
    // every look variant above.
    const MOVE_KEYS = new Set([KEY.W, KEY.A, KEY.S, KEY.D, 0xe1]);
    const authoritative = (/** @type {any} */ e) => ((e.kind === 1 || e.kind === 2) && MOVE_KEYS.has(e.code)) || e.kind === 7;
    const bare = await scenario({ script: orreryScript(0).map((st, f) => (f >= 99 && f <= 121 ? st : { ...st, events: st.events.filter(authoritative) })) });
    const dropped = orreryScript(0).reduce((n, st, f) => n + (f >= 99 && f <= 121 ? 0 : st.events.filter((e) => !authoritative(e)).length), 0);
    const bareView = Array.from(decodePacket(bare.host.submittedPackets()[640].bytes).view);
    const aView = Array.from(decodePacket(A.host.submittedPackets()[640].bytes).view);
    check(`${P} (C) no camera input, no inspector calls: same hash and VCIL log`, bare.hash === A.hash && bare.tick === A.tick && sameLog(bare.run, A.run) && bare.inspected === 0 && bareView.some((x, k) => x !== aView[k]),
      `${dropped} camera-only events dropped, 0 set_focus/inspect; ${short(bare.hash)} == ${short(A.hash)} @ ${bare.tick}; view at frame 640 differs`);
    presentation.without_camera_or_inspector = bare.hash;
    bare.run.dispose();
    // Contract: the camera heading is quantized into the logged Move, so yaw
    // while walking does steer. Dropping the orbit at frames 99..121 changes it.
    const NO = await scenario({ script: orreryScript(0).map((st, f) => (f >= 99 && f <= 121 ? { ...st, events: [] } : st)) });
    check(`${P} control: yaw before walking steers the logged Move`, NO.hash !== A.hash && NO.tick === A.tick, `without the orbit ${short(NO.hash)}`);
    NO.run.dispose();
  } else {
    const NC = await scenario({ script: godseyeScript({ cameraAfterMove: false }) });
    const XC = await scenario({ script: godseyeScript({ extraCamera: true }), inspectEvery: true, focusSpam: true });
    check(`${P} camera-only input after movement never changes the hash`, NC.hash === A.hash && NC.tick === A.tick, `without camera input ${short(NC.hash)} == ${short(A.hash)}`);
    check(`${P} extra camera input + inspect/set_focus every frame: same hash`, XC.hash === A.hash && XC.inspected === FR, `${XC.inspected} inspect() calls, ${XC.focusStatuses.length} set_focus calls`);
  }
  const MOVE = new Set([KEY.W, KEY.A, KEY.S, KEY.D]);
  const NM = await scenario({ script: baseScript().map((s) => ({ ...s, events: s.events.filter((e) => !((e.kind === 1 || e.kind === 2) && MOVE.has(e.code))) })) });
  check(`${P} negative: removing WASD changes the hash`, NM.hash !== A.hash, `without movement ${short(NM.hash)}`);

  // §11.2
  const B = await scenario({ render: () => 'denied' });
  check(`${P} render denied: no packets, no resources`, B.renderStatuses.every((s) => s === S.CAPABILITY_DENIED) && B.host.submittedPackets().length === 0 && B.host.liveGpuResources().every((n) => n === 0), `render_status ${B.renderStatuses[0]}`);
  check(`${P} render denied hash == render allowed hash`, B.hash === A.hash && B.tick === A.tick, `${short(B.hash)} @ tick ${B.tick}`);
  const D = await scenario({ render: () => 'unavailable' });
  check(`${P} render unavailable hash == render allowed hash`, D.hash === A.hash && D.renderStatuses.every((s) => s === S.RESOURCE_UNAVAILABLE), short(D.hash));
  const C = await scenario({ render: (f) => (f >= 100 && f < 300 ? 'denied' : 'granted') });
  check(`${P} render toggled live hash == render allowed hash`, C.hash === A.hash, `${C.renderStatuses.filter((s) => s !== 0).length} frames refused`);

  // Replays
  const liveVcil = /** @type {Uint8Array} */ (A.run.kernelLog());
  const R = await replayHeadless(bytes, A.run.log);
  check(`${P} host-results replay headless == live hash`, R.hash === A.hash && R.ticks === A.tick && R.complete, `${R.ticks} ticks, ${logEventCount(A.run.log)} events, ${R.ms.toFixed(1)} ms${R.divergence ? `, diverged ${R.divergence}` : ''}`);
  {
    const t0 = performance.now();
    const v = await SpiritRun.create(bytes);
    v.init();
    const st = v.setReplay(liveVcil);
    while (v.worldTick() < A.tick) if (v.tick() !== 0) break;
    const same = Buffer.compare(Buffer.from(/** @type {Uint8Array} */ (v.kernelLog())), Buffer.from(liveVcil)) === 0;
    check(`${P} guest VCIL replay (set_replay + tick) == live hash`, st === 0 && v.stateHash() === A.hash && same, `${A.tick} ticks from init, VCIL ${liveVcil.length} B reproduced byte for byte, ${(performance.now() - t0).toFixed(1)} ms`);
    v.dispose();
  }

  // Snapshot / restore / continue
  {
    const K = 240;
    /** @type {any} */
    let snapK = null;
    const I = await scenario({ onFrame: (f, run) => { if (f === K) { snapK = run.takeSnapshot(); const s = run.restore(snapK.bytes); if (s !== 0) throw new Error(`restore ${s}`); } } });
    check(`${P} snapshot + restore in place + continue == uninterrupted`, I.hash === A.hash && I.tick === A.tick, `restored at tick ${snapK.tick}, final ${short(I.hash)}`);
    const fresh = await SpiritRun.create(bytes);
    fresh.init();
    for (let i = 0; i < 37; i++) fresh.tick(); // go somewhere else first
    const rs = fresh.restore(snapK.bytes);
    const atK = fresh.stateHash() === snapK.hash && fresh.worldTick() === snapK.tick;
    fresh.setReplay(liveVcil);
    while (fresh.worldTick() < A.tick) if (fresh.tick() !== 0) break;
    check(`${P} restore into a dirty instance + replay == uninterrupted`, rs === 0 && atK && fresh.stateHash() === A.hash, `restore ${rs}, hash at ${snapK.tick} ${atK ? 'equal' : 'DIFFERS'}, final ${short(fresh.stateHash())}`);
    const bad = snapK.bytes.slice(); bad[bad.length - 1] ^= 1;
    const pre = fresh.stateHash();
    const rb = fresh.restore(bad);
    check(`${P} negative: corrupted snapshot rejected, state kept`, rb !== 0 && fresh.stateHash() === pre, `restore -> ${rb}`);
    const trunc = fresh.restore(snapK.bytes.slice(0, 7));
    check(`${P} negative: truncated snapshot rejected`, trunc !== 0, `restore -> ${trunc}`);
    fresh.dispose();
  }

  // Time travel at random ticks
  {
    const rand = rng(0x5eed + bytes.length);
    const travel = await SpiritRun.create(bytes);
    travel.init();
    const observed = [...tl.hashes.keys()].filter((t) => t > tl.firstTick);
    /** @type {number[]} */
    const targets = [];
    for (let i = 0; i < 12; i++) targets.push(observed[Math.floor(rand() * observed.length)]);
    targets.push(observed.at(-1) ?? 0, tl.snapshots[1]?.tick ?? 1);
    let ok = 0, ms = 0, ticked = 0;
    for (const t of targets) {
      const r = travelTo(travel, tl, liveVcil, t);
      if (r.ok) ok++;
      ms += r.ms; ticked += r.ticks;
    }
    check(`${P} time travel: restore + set_replay reproduce recorded hashes`, ok === targets.length, `${ok}/${targets.length} random ticks, ${tl.snapshots.length} snapshots every ${tl.every} ticks, ${tl.hashes.size} hashes, ${ticked} ticks replayed in ${ms.toFixed(1)} ms`);
    // scrub forward from where we are (no restore needed)
    const here = travel.worldTick();
    const fwd = travelTo(travel, tl, liveVcil, Math.min(here + 5, tl.lastTick));
    check(`${P} time travel: scrubbing forward continues the replay`, fwd.ok === true && fwd.from === here, `from ${here} by ${fwd.ticks} ticks`);
    // tamper: flip one movement record after the first snapshot
    const tampered = liveVcil.slice();
    // first non-`none` record after the third snapshot (a real command to corrupt)
    const lv = new DataView(liveVcil.buffer, liveVcil.byteOffset, liveVcil.byteLength);
    let tt = Math.min(A.tick - 5, (tl.snapshots[2]?.tick ?? 150) + 3);
    for (let t = tt; t < A.tick - 5; t++) if (lv.getUint16(48 + 32 * (t - 1) + 8, true) !== 0) { tt = t; break; }
    const recAt = 48 + 32 * (tt - 1);
    const tdv = new DataView(tampered.buffer);
    // VCIL v2 move (kind 3): turn the heading a quarter; else nudge vector.x.
    if (tdv.getUint16(recAt + 8, true) === 3) tdv.setUint16(recAt + 10, (tdv.getUint16(recAt + 10, true) + 16384) & 0xffff, true);
    else tdv.setInt32(recAt + 20, tdv.getInt32(recAt + 20, true) + 4096, true);
    const tv = await SpiritRun.create(bytes); tv.init();
    const target = observed.find((t) => t > tt + 2) ?? A.tick;
    const bad = travelTo(tv, tl, tampered, target);
    check(`${P} negative: travel over a tampered VCIL record is a mismatch`, bad.ok === false, `record for tick ${tt} (kind ${lv.getUint16(48 + 32 * (tt - 1) + 8, true)}) altered; reached ${short(bad.hash)} vs recorded ${short(bad.recorded ?? '')} at ${target}`);
    travel.dispose(); tv.dispose();
  }

  // Golden (real guest only)
  /** @type {{file:string, expected:string, actual:string, tick:number}|null} */
  let golden = null;
  if (guest.golden) {
    const expected = readFileSync(join(here, guest.golden.file), 'utf8').trim();
    golden = { file: guest.golden.file, expected, actual: A.hash, tick: A.tick };
    check(`${P} golden ${guest.golden.file}`, A.hash === expected && A.tick === guest.golden.tick, A.hash === expected ? `${A.hash} @ tick ${A.tick}` : `got ${A.hash} @ ${A.tick}, want ${expected} @ ${guest.golden.tick}`);
  } else {
    console.log(`SKIP  ${P} golden: the dev stand-in has no dol golden`);
  }
  /** @type {{file:string, expected:string, actual:string}|null} */
  let inspectorGolden = null;
  if (guest.inspectorGolden) {
    // dol o07: W+D held from tick 1, 120 ticks with the initial camera, star focused.
    const clock = new ManualClock();
    const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
    const o = await SpiritRun.create(bytes, { host });
    o.init();
    host.pushInput({ kind: 1, modifiers: 0, code: KEY.W, x: 0, y: 0 });
    host.pushInput({ kind: 1, modifiers: 0, code: KEY.D, x: 0, y: 0 });
    let st = o.tick();
    while (st === 0 && o.worldTick() < guest.inspectorGolden.tick) st = o.tick();
    const fs = [o.setFocus(ORRERY.STAR[0], ORRERY.STAR[1]), o.setFocus(ORRERY.STAR[0], 7)];
    const h0 = o.stateHash();
    const b = /** @type {Uint8Array} */ (o.inspect());
    const f = parseInspectorFrame(b);
    const byKind = [0, 0, 0, 0, 0, 0, 0, 0];
    for (const r of f.records) byKind[r.kind]++;
    const star = f.records[2];
    const expected = readFileSync(join(here, guest.inspectorGolden.file), 'utf8').trim();
    const actual = hex(sha256(b));
    inspectorGolden = { file: guest.inspectorGolden.file, expected, actual };
    check(`${P} InspectorFrame @ ${guest.inspectorGolden.tick}: layout, kinds, FOCUS flag`, f.tick === BigInt(guest.inspectorGolden.tick) && f.records.length === ORRERY.ENTITIES && byKind.join() === '0,1,8,14,1000,1,1,39'
      && f.records.slice(0, 3).map((r) => r.kind).join() === '6,5,1' && star.parent === INSPECTOR.ROOT && (star.flags & 3) === 3 && fs[0] === 0 && fs[1] < 0 && o.stateHash() === h0,
      `${b.length} B, kinds [${byKind.join(', ')}], star flags ${star.flags}, set_focus ${fs.join('/')}`);
    check(`${P} golden ${guest.inspectorGolden.file}`, actual === expected, actual === expected ? `sha256 ${actual}` : `got ${actual}, want ${expected}`);
    o.dispose();
  }
  // Provenance: world_id_ptr (optional export) and build-info.json
  {
    const wid = A.run.worldId();
    if (wid === null) console.log(`SKIP  ${P} world_id_ptr: optional export not present`);
    else check(`${P} world_id_ptr: 32-byte WorldId == VCIL header world_id`, wid === vcilWorldId(liveVcil) && /^[0-9a-f]{64}$/.test(wid), wid);
    if (guest.buildInfo) {
      const info = JSON.parse(readFileSync(join(here, guest.buildInfo), 'utf8'));
      const sha = hex(sha256(bytes));
      check(`${P} ${guest.buildInfo}: wasm sha256 == the loaded guest`, info.wasm?.sha256 === sha && info.wasm?.path === guest.path, `dol ${info.dol_version} @ ${String(info.dol_commit).slice(0, 7)}, build ${info.build_id}`);
      // negative: the page's check flags a different wasm
      const other = bytes.slice(); other[other.length - 1] ^= 1;
      check(`${P} negative: build-info check rejects a modified wasm`, hex(sha256(other)) !== info.wasm?.sha256, 'one byte flipped');
    }
  }

  // Headless oracle fixture (I10) for the page's "matches headless oracle" badge
  /** @type {any} */
  let oracleOut = null;
  if (guest.oracle) {
    const IDLE_TICKS = 600;
    const sc = await SpiritRun.create(bytes);
    sc.init();
    const rs = sc.setReplay(liveVcil);
    /** hash at tick 1 + i @type {string[]} */
    const scripted = [sc.stateHash()];
    while (rs === 0 && sc.worldTick() < A.tick) {
      if (sc.tick() !== 0) break;
      scripted.push(sc.stateHash());
    }
    const worldId = sc.worldId() ?? vcilWorldId(liveVcil);
    sc.dispose();
    const iv = await SpiritRun.create(bytes);
    iv.init();
    /** hash at tick 1 + i @type {string[]} */
    const idle = [iv.stateHash()];
    while (iv.worldTick() < IDLE_TICKS) {
      if (iv.tick() !== 0) break;
      idle.push(iv.stateHash());
    }
    const idleVcil = /** @type {Uint8Array} */ (iv.kernelLog());
    iv.dispose();
    const fresh = {
      note: 'Headless oracle for the God\'s Eye page (oracle.js). Written by `node demos/godseye/run.mjs --write-oracle`; every plain run recomputes it and fails on any difference.',
      guest: guest.id,
      wasm_sha256: hex(sha256(bytes)),
      world_id: worldId,
      sessions: {
        scripted: { session: 'scripts.js orreryScript(0) = dol spirit_orrery.rs script(0); hashes[i] = state hash at tick first_tick + i', first_tick: 1, last_tick: A.tick, hashes: scripted },
        idle: { session: 'init, then tick() with no input; hashes[i] = state hash at tick first_tick + i', first_tick: 1, last_tick: IDLE_TICKS, hashes: idle },
      },
      presentation,
    };
    const oPath = join(here, guest.oracle);
    if (writeOracle) {
      writeFileSync(oPath, JSON.stringify(fresh, null, 2) + '\n');
      console.log(`WROTE ${guest.oracle}: ${scripted.length} scripted + ${idle.length} idle hashes; review the diff`);
    }
    const committed = existsSync(oPath) ? JSON.parse(readFileSync(oPath, 'utf8')) : null;
    const same = (/** @type {any} */ a, /** @type {any} */ b) => JSON.stringify(a) === JSON.stringify(b);
    check(`${P} ${guest.oracle}: committed for this wasm and WorldId`, !!committed && committed.wasm_sha256 === fresh.wasm_sha256 && committed.world_id === fresh.world_id,
      committed ? `wasm ${String(committed.wasm_sha256).slice(0, 12)}…, world ${String(committed.world_id).slice(0, 12)}…` : 'missing: run with --write-oracle');
    check(`${P} ${guest.oracle}: scripted session == headless VCIL replay`, !!committed && same(committed.sessions?.scripted, fresh.sessions.scripted) && scripted.length === A.tick && scripted.at(-1) === A.hash,
      `${scripted.length} ticks, final ${short(A.hash)} @ ${A.tick}`);
    check(`${P} ${guest.oracle}: idle session == headless ticks with no input`, !!committed && same(committed.sessions?.idle, fresh.sessions.idle) && vcilIdle(idleVcil),
      `${idle.length} ticks to ${IDLE_TICKS}`);
    check(`${P} ${guest.oracle}: presentation variants (C)`, !!committed && same(committed.presentation, presentation) && Object.values(presentation).every((h) => h === A.hash) && Object.keys(presentation).length >= (isOrrery ? 5 : 1),
      `${Object.keys(presentation).join(', ')} all ${short(A.hash)}`);
    // Every tick the live scripted run observed agrees with the fixture.
    const o = committed ?? fresh;
    let hit = 0, agree = 0;
    for (const [t, h] of tl.hashes) {
      const v = oracleVerdict(o, { session: 'scripted', tick: t, hash: h, wasmSha: hex(sha256(bytes)) });
      if (v.state !== 'none') { hit++; if (v.state === 'match') agree++; }
    }
    check(`${P} oracle: live scripted run matches at every tick it saw`, hit === tl.hashes.size && agree === hit, `${agree}/${hit} observed ticks`);
    // A live-like session: camera input and inspector calls but no walking
    // (what the page sees until someone presses W/A/S/D) matches the idle oracle.
    const tlIdle = new Timeline({ every: 60 });
    const look = await scenario({ timeline: tlIdle, script: orreryScript(2).map((st) => ({ ...st, events: st.events.filter((e) => !((e.kind === 1 || e.kind === 2) && MOVE.has(e.code)) && e.code !== 0xe1) })) });
    const lv = /** @type {Uint8Array} */ (look.run.kernelLog());
    let ih = 0, ia = 0;
    for (const [t, h] of tlIdle.hashes) {
      const v = oracleVerdict(o, { session: 'live', tick: t, hash: h, vcil: lv });
      if (v.state !== 'none') { ih++; if (v.state === 'match') ia++; }
    }
    check(`${P} oracle: live session without walking matches the idle oracle`, vcilIdle(lv) && ih > 300 && ia === ih, `${ia}/${ih} observed ticks to ${IDLE_TICKS}, ${look.focusStatuses.length} set_focus, ${look.inspected} inspect()`);
    look.run.dispose();
    // Negative oracles for the badge.
    const t0 = 40;
    const vm = oracleVerdict(o, { session: 'scripted', tick: t0, hash: '0'.repeat(64) });
    const vp = oracleVerdict(o, { session: 'scripted', tick: t0, hash: /** @type {string} */ (oracleHash(o.sessions.scripted, t0 + 1)) });
    const vw = oracleVerdict(o, { session: 'live', tick: 120, hash: /** @type {string} */ (oracleHash(o.sessions.idle, 120)), vcil: liveVcil });
    const vs = oracleVerdict(o, { session: 'scripted', tick: t0, hash: /** @type {string} */ (oracleHash(o.sessions.scripted, t0)), wasmSha: '1'.repeat(64) });
    const vn = oracleVerdict(o, { session: 'scripted', tick: A.tick + 1, hash: A.hash });
    check(`${P} negative: oracle badge flags a wrong hash, abstains otherwise`, vm.state === 'mismatch' && vp.state === 'mismatch' && vw.state === 'none' && vs.state === 'none' && vn.state === 'none' && !vcilIdle(liveVcil),
      `wrong hash -> ${vm.state}; next tick's hash -> ${vp.state}; WASD session -> ${vw.state}; other wasm -> ${vs.state}; past the end -> ${vn.state}`);
    oracleOut = { file: guest.oracle, scripted_ticks: scripted.length, idle_ticks: idle.length, world_id: worldId };
  }

  perGuest[guest.id] = { path: guest.path, sha256: hex(sha256(bytes)), stand_in: !!guest.stand_in, frames: FR, ticks: A.tick, items, live_hash: A.hash, replay_hash: R.hash, render_denied_hash: B.hash, snapshots: tl.snapshots.length, golden, inspector_golden: inspectorGolden, oracle: oracleOut };
}

// ---------------------------------------------------------------------------
// 5. The other primitive worlds in the picker: cube (world.dol + Rust) and
//    hello-dol (written entirely in DOL). Same host, same page; checks are
//    what the page shows for them: goldens, the headless oracle fixture,
//    render invariance, replay, and the exports the page degrades without.
// ---------------------------------------------------------------------------
/** @type {Record<string, any>} */
const oracles = {};
const WORLDS = GUESTS.filter((g) => g.script === 'cube' || g.script === 'hello').filter((g) => !argGuest || g.id === argGuest);
const IDLE_TO = 600;
for (const guest of WORLDS) {
  const P = `[${guest.id}]`;
  const bytes = new Uint8Array(readFileSync(join(here, guest.path)));
  const sha = hex(sha256(bytes));
  const steps = () => (guest.script === 'cube' ? cubeScript(0) : helloScript());
  console.log(`\n${P} ${guest.path} sha256 ${sha} (${bytes.length} bytes)`);

  /**
   * The world's scripted session on a manual clock, as the page plays it.
   * @param {{render?: 'granted'|'denied'|'unavailable', script?: any[]}} [v]
   */
  const session = async (v = {}) => {
    const clock = new ManualClock();
    const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
    host.setPolicy('world.render', v.render === 'denied' ? 'denied' : 'granted');
    host.setUnavailable('world.render', v.render === 'unavailable');
    const run = await SpiritRun.create(bytes, { host });
    const initStatus = run.init();
    /** tick -> hash after each frame() / extra tick() @type {Map<number, string>} */
    const seen = new Map([[run.worldTick(), run.stateHash()]]);
    let bad = 0;
    for (const st of v.script ?? steps()) {
      clock.advance(st.dt_us);
      for (const e of st.events) host.pushInput({ ...e });
      if (run.frame() !== 0) bad++;
      seen.set(run.worldTick(), run.stateHash());
      if (st.extraTick) { if (run.tick() !== 0) bad++; seen.set(run.worldTick(), run.stateHash()); }
    }
    return { run, host, initStatus, bad, seen, tick: run.worldTick(), hash: run.stateHash() };
  };
  /** init, then tick() until world_tick = to; hashes from the init tick. @param {number} to */
  const ticks = async (to) => {
    const run = await SpiritRun.create(bytes);
    run.init();
    const first = run.worldTick();
    const hashes = [run.stateHash()];
    while (run.worldTick() < to) { if (run.tick() !== 0) break; hashes.push(run.stateHash()); }
    const out = { first, hashes, tick: run.worldTick(), hash: run.stateHash(), vcil: run.kernelLog() };
    run.dispose();
    return out;
  };

  const A = await session();
  check(`${P} init and every frame() / tick() succeed`, A.initStatus === 0 && A.bad === 0, `init ${A.initStatus}, ${steps().length} frames`);
  const packets = A.host.submittedPackets();
  check(`${P} render allowed: one valid packet per frame`, packets.length === steps().length && packets.every((p) => decodePacket(p.bytes).items.length > 0), `${packets.length} packets`);
  const expected = readFileSync(join(here, /** @type {any} */ (guest.golden).file), 'utf8').trim();
  check(`${P} golden ${guest.golden?.file}`, A.hash === expected && A.tick === guest.golden?.tick, A.hash === expected ? `${A.hash} @ tick ${A.tick}` : `got ${A.hash} @ ${A.tick}, want ${expected} @ ${guest.golden?.tick}`);
  const T = await ticks(IDLE_TO);
  if (guest.ticksGolden) {
    const want = readFileSync(join(here, guest.ticksGolden.file), 'utf8').trim();
    check(`${P} golden ${guest.ticksGolden.file} (init + tick() x ${guest.ticksGolden.tick - T.first})`, T.hash === want && T.tick === guest.ticksGolden.tick, `${T.hash} @ tick ${T.tick}`);
  }
  for (const r of /** @type {const} */ (['denied', 'unavailable'])) {
    const B = await session({ render: r });
    check(`${P} render ${r}: no packets, same hash`, B.hash === A.hash && B.tick === A.tick && B.host.submittedPackets().length === 0, `${B.hash.slice(0, 16)} @ ${B.tick}`);
    B.run.dispose();
  }
  const R = await replayHeadless(bytes, A.run.log);
  check(`${P} host-results replay headless == live hash`, R.hash === A.hash && R.ticks === A.tick && R.complete, `${R.ticks} ticks, ${logEventCount(A.run.log)} events`);
  // Degrade states the page shows: which optional exports the world has.
  const missing = missingTravelExports(A.run);
  const hasInspect = A.run.has('inspect');
  if (guest.idleBy === 'keys') {
    check(`${P} core contract only: page shows "not exported by this world"`, !hasInspect && !A.run.has('set_focus') && missing.includes('snapshot') && missing.includes('set_replay') && A.run.kernelLog() === null && A.run.worldId() === null && A.run.inspect() === null,
      `no inspect, set_focus, world_id_ptr, VCIL; time travel lacks ${missing.join(', ')}`);
  } else {
    check(`${P} exports inspect + time travel + world_id_ptr`, hasInspect && missing.length === 0 && /^[0-9a-f]{64}$/.test(A.run.worldId() ?? ''), `world ${String(A.run.worldId()).slice(0, 16)}…`);
  }
  if (guest.buildInfo) {
    const info = JSON.parse(readFileSync(join(here, guest.buildInfo), 'utf8'));
    check(`${P} ${guest.buildInfo}: wasm sha256 == the loaded world`, info.wasm?.sha256 === sha && info.wasm?.path === guest.path && info.spirit === guest.id, `dol ${info.dol_version} @ ${String(info.dol_commit).slice(0, 7)}, ${info.track}, build ${info.build_id}`);
  }

  // Headless oracle fixture: every tick when the guest can replay its own
  // VCIL log, else the ticks the scripted frames reveal (null elsewhere).
  /** @type {(string|null)[]} */
  let scripted;
  let first = 0;
  let how;
  const vcil = A.run.kernelLog();
  if (vcil && A.run.has('set_replay')) {
    const sc = await SpiritRun.create(bytes);
    sc.init();
    first = sc.worldTick();
    const rs = sc.setReplay(vcil);
    scripted = [sc.stateHash()];
    while (rs === 0 && sc.worldTick() < A.tick) { if (sc.tick() !== 0) break; scripted.push(sc.stateHash()); }
    sc.dispose();
    how = 'VCIL replay (set_replay + tick), every tick';
  } else {
    first = Math.min(...A.seen.keys());
    scripted = Array.from({ length: A.tick - first + 1 }, (_, i) => A.seen.get(first + i) ?? null);
    how = 'hashes seen after each frame() of the scripted run; null = not observed (no set_replay)';
  }
  const sessionName = guest.script === 'cube' ? 'scripts.js cubeScript(0) = dol spirit_cube.rs script(0)' : 'scripts.js helloScript() = dol spirit_hello_dol.rs run()';
  const fresh = {
    note: `Headless oracle for the God's Eye page (oracle.js), world ${guest.id}. Written by \`node demos/godseye/run.mjs --write-oracle\`; every plain run recomputes it and fails on any difference.`,
    guest: guest.id,
    wasm_sha256: sha,
    world_id: A.run.worldId(),
    sessions: {
      scripted: { session: `${sessionName}; ${how}; hashes[i] = state hash at tick first_tick + i`, first_tick: first, last_tick: A.tick, hashes: scripted },
      idle: { session: 'init, then tick() with no input; hashes[i] = state hash at tick first_tick + i', first_tick: T.first, last_tick: T.tick, hashes: T.hashes },
    },
    presentation: { scripted: A.hash },
  };
  const oPath = join(here, /** @type {string} */ (guest.oracle));
  if (writeOracle) {
    writeFileSync(oPath, JSON.stringify(fresh, null, 2) + '\n');
    console.log(`WROTE ${guest.oracle}: ${scripted.filter(Boolean).length} scripted + ${T.hashes.length} idle hashes; review the diff`);
  }
  const committed = existsSync(oPath) ? JSON.parse(readFileSync(oPath, 'utf8')) : null;
  check(`${P} ${guest.oracle}: committed fixture == fresh headless run`, !!committed && JSON.stringify(committed) === JSON.stringify(fresh),
    committed ? `scripted ${scripted.filter(Boolean).length} hashes to ${A.tick}, idle ${T.hashes.length} to ${T.tick}` : 'missing: run with --write-oracle');
  const o = committed ?? fresh;
  oracles[guest.id] = o;
  check(`${P} oracle: scripted session ends on the golden, idle on tick ${IDLE_TO}`, oracleHash(o.sessions.scripted, guest.golden?.tick ?? -1) === expected && o.sessions.idle.last_tick === IDLE_TO && (!guest.ticksGolden || oracleHash(o.sessions.idle, guest.ticksGolden.tick) === T.hash),
    `scripted @ ${guest.golden?.tick} = ${expected.slice(0, 16)}…`);
  let hit = 0, agree = 0;
  for (const [t, h] of A.seen) {
    const v = oracleVerdict(o, { session: 'scripted', tick: t, hash: h, wasmSha: sha });
    if (v.state !== 'none') { hit++; if (v.state === 'match') agree++; }
  }
  check(`${P} oracle: scripted run matches at every tick it saw`, hit === A.seen.size && agree === hit, `${agree}/${hit} observed ticks`);
  // A live-like session without authoritative input (pointer and wheel only)
  // matches the idle oracle; the page's idle test (VCIL, or no key events).
  const camOnly = steps().map((st, i) => ({ ...st, events: [{ kind: 3, modifiers: 0, code: 0, x: 300 + i, y: 200 }, ...(i % 30 === 7 ? [{ kind: 6, modifiers: 0, code: 0, x: 0, y: 1200 }] : [])] }));
  const L = await session({ script: camOnly });
  const idleOf = (/** @type {SpiritRun} */ r) => (guest.idleBy === 'vcil' ? { vcil: r.kernelLog() } : { idle: noKeyEvents(r.log) });
  let ih = 0, ia = 0;
  for (const [t, h] of L.seen) {
    const v = oracleVerdict(o, { session: 'live', tick: t, hash: h, ...idleOf(L.run), wasmSha: sha });
    if (v.state !== 'none') { ih++; if (v.state === 'match') ia++; }
  }
  check(`${P} oracle: live session without keys matches the idle oracle`, ih > 300 && ia === ih && (guest.idleBy !== 'vcil' || (vcilIdle(/** @type {Uint8Array} */ (T.vcil)) && !vcilIdle(/** @type {Uint8Array} */ (vcil)))),
    `${ia}/${ih} observed ticks to ${IDLE_TO} (idle by ${guest.idleBy}${guest.idleBy === 'vcil' ? ': idle oracle log passes, scripted log does not' : ''})`);
  L.run.dispose();
  const ticksV = oracleVerdict(o, { session: 'ticks', tick: T.tick, hash: T.hash, wasmSha: sha });
  const vk = oracleVerdict(o, { session: 'live', tick: 120, hash: /** @type {string} */ (oracleHash(o.sessions.idle, 120)), ...idleOf(A.run), wasmSha: sha });
  const vm = oracleVerdict(o, { session: 'scripted', tick: A.tick, hash: '0'.repeat(64), wasmSha: sha });
  const vs = oracleVerdict(o, { session: 'scripted', tick: A.tick, hash: A.hash, wasmSha: '1'.repeat(64) });
  check(`${P} oracle: ticks session matches; negatives flagged or abstained`, ticksV.state === 'match' && vk.state === 'none' && vm.state === 'mismatch' && vs.state === 'none',
    `ticks @ ${T.tick} -> ${ticksV.state}; keyed session -> ${vk.state}; wrong hash -> ${vm.state}; other wasm -> ${vs.state}`);
  perGuest[guest.id] = { path: guest.path, sha256: sha, frames: steps().length, ticks: A.tick, live_hash: A.hash, replay_hash: R.hash, golden: { file: guest.golden?.file, expected, actual: A.hash, tick: A.tick }, ticks_session: { tick: T.tick, hash: T.hash }, oracle: { file: guest.oracle, scripted_ticks: scripted.filter(Boolean).length, idle_ticks: T.hashes.length }, missing_exports: [...missing, ...(hasInspect ? [] : ['inspect'])] };
  A.run.dispose();
}

// The page's ticks session (?session=ticks): init, then per display frame
// one tick() and a frame() on a clock that never advances (draw only). It
// must see exactly the idle oracle at every tick, for every world.
for (const guest of GUESTS.filter((g) => g.oracle && (!argGuest || g.id === argGuest))) {
  const P = `[${guest.id}]`;
  const o = oracles[guest.id] ?? JSON.parse(readFileSync(join(here, /** @type {string} */ (guest.oracle)), 'utf8'));
  oracles[guest.id] = o;
  const bytes = new Uint8Array(readFileSync(join(here, guest.path)));
  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: new ManualClock() }));
  const run = await SpiritRun.create(bytes, { host });
  run.init();
  const to = o.sessions.idle.last_tick;
  let n = 0, agree = 0, frames = 0;
  while (run.worldTick() < to) {
    if (run.tick() !== 0) break;
    const v = oracleVerdict(o, { session: 'ticks', tick: run.worldTick(), hash: run.stateHash(), wasmSha: hex(sha256(bytes)) });
    n++; if (v.state === 'match') agree++;
    const t = run.worldTick();
    run.frame(); frames++;
    if (run.worldTick() !== t) break; // frame() at dt = 0 must not tick
  }
  check(`${P} ticks session (tick() + frame() at dt 0) == idle oracle`, run.worldTick() === to && agree === n && n === to - o.sessions.idle.first_tick && host.submittedPackets().length === frames,
    `${agree}/${n} ticks to ${run.worldTick()}, ${host.submittedPackets().length} packets drawn`);
  run.dispose();
}

// ---------------------------------------------------------------------------
// 6. Recorded nexus node runs (nexus-runs.json; never fetched from nexus):
//    consistent with the goldens, the oracle fixtures and the vendored wasm,
//    and the verdict the page's "matches nexus" badge will show.
// ---------------------------------------------------------------------------
if (!argGuest) {
  const nx = JSON.parse(readFileSync(join(here, NEXUS_RUNS), 'utf8'));
  const hex64 = (/** @type {any} */ h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);
  check('nexus-runs.json: well formed', Array.isArray(nx.runs) && nx.runs.length >= 2 && nx.runs.every((/** @type {any} */ r) => hex64(r.package?.hash) && hex64(r.wasm_sha256) && hex64(r.state_hash) && hex64(r.author) && Number.isInteger(r.tick) && r.fuel > 0 && r.fuel <= 50_000_000 && (r.fuel_local === undefined || r.fuel_local > 0) && ['scripted', 'ticks'].includes(r.session) && /^\d{4}-\d{2}-\d{2}$/.test(r.date)),
    `${nx.runs.length} runs: ${nx.runs.map((/** @type {any} */ r) => `${r.world}@${r.tick}`).join(', ')}`);
  check('nexus-runs.json: the orrery is recorded as not run (fuel cap)', !nx.runs.some((/** @type {any} */ r) => r.world === 'orrery') && nx.not_run.some((/** @type {any} */ n) => n.world === 'orrery' && /fuel/.test(n.reason)), 'orrery: not run');
  for (const r of nx.runs) {
    const P = `[nexus ${r.world}@${r.package.version}]`;
    const guest = GUESTS.find((g) => g.id === r.world);
    const o = oracles[r.world];
    if (!guest || !o) { check(`${P} world is in the picker with an oracle`, false, r.world); continue; }
    const fixture = o.sessions[r.session === 'ticks' ? 'idle' : 'scripted'];
    const golden = r.session === 'ticks' ? guest.ticksGolden : guest.golden;
    const goldenHash = golden && golden.tick === r.tick ? readFileSync(join(here, golden.file), 'utf8').trim() : null;
    const vendored = hex(sha256(new Uint8Array(readFileSync(join(here, guest.path)))));
    const pageSession = /** @type {'scripted'|'ticks'} */ (r.session);
    // This run's own verdict (other runs of the same world are left out, so
    // an older build's run is judged on its own).
    const v = nexusVerdict({ ...nx, runs: [r] }, { world: r.world, session: pageSession, tick: r.tick, hash: goldenHash ?? '', wasmSha: vendored });
    const same = vendored === r.wasm_sha256;
    if (same || !r.dol_commit) {
      // The run is for the vendored world: its hash is today's golden and oracle.
      check(`${P} same tick -> same hash as the golden and the oracle`, oracleHash(fixture, r.tick) === r.state_hash && goldenHash === r.state_hash,
        `${r.session} @ ${r.tick}: node ${r.state_hash.slice(0, 16)}…, oracle ${String(oracleHash(fixture, r.tick)).slice(0, 16)}…, golden ${String(goldenHash).slice(0, 16)}…`);
      check(`${P} wasm: ${same ? 'same bytes as vendored -> badge "matches nexus"' : 'other build -> badge never claims a match'}`, same ? v.state === 'match' : v.state === 'other-wasm',
        `node ${r.wasm_sha256.slice(0, 12)}…, vendored ${vendored.slice(0, 12)}… -> ${v.state}${v.reason ? ` (${v.reason})` : ''}`);
    } else {
      // A historical run of an earlier dol build: its wasm and hash are that
      // commit's (checked in the univrs-dol checkout), and the vendored build
      // shows "no node run for this build yet", never a match.
      const lock = JSON.parse(readFileSync(join(here, 'vendor.lock.json'), 'utf8'));
      const src = (/** @type {string|undefined} */ f) => lock.files.find((/** @type {any} */ e) => e.vendored === f)?.source;
      const dolDir = checkVendored(here).dolDir;
      const at = (/** @type {string|undefined} */ path) => { try { return path ? execFileSync('git', ['-C', dolDir, 'show', `${r.dol_commit}:${path}`], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }) : null; } catch { return null; } };
      const w = at(src(guest.path)), g = at(src(golden?.file));
      if (w && g) {
        check(`${P} historical run: wasm and golden at dol ${r.dol_commit.slice(0, 7)}`, hex(sha256(new Uint8Array(w))) === r.wasm_sha256 && g.toString().trim() === r.state_hash,
          `${r.package.name}@${r.package.version}: wasm ${r.wasm_sha256.slice(0, 12)}…, ${r.session} @ ${r.tick} ${r.state_hash.slice(0, 16)}…`);
      } else console.log(`SKIP  ${P} univrs-dol ${r.dol_commit.slice(0, 7)} not in the checkout; historical run unchecked`);
      check(`${P} vendored build ${vendored.slice(0, 12)}… -> "no node run for this build yet"`, v.state === 'none' && /no node run for this build yet/.test(v.reason) && goldenHash !== r.state_hash, v.reason);
    }
    const neg = [
      nexusVerdict({ ...nx, runs: [r] }, { world: r.world, session: pageSession, tick: r.tick, hash: '0'.repeat(64), wasmSha: r.wasm_sha256 }).state,
      nexusVerdict({ ...nx, runs: [r] }, { world: r.world, session: 'live', tick: r.tick, hash: r.state_hash, wasmSha: r.wasm_sha256 }).state,
      nexusVerdict({ ...nx, runs: [r] }, { world: r.world, session: pageSession, tick: r.tick - 1, hash: r.state_hash, wasmSha: r.wasm_sha256 }).state,
    ];
    check(`${P} negative: wrong hash, other session, other tick`, neg.join() === 'mismatch,none,none', neg.join(', '));
  }
  // What the page shows for each vendored build with every run recorded.
  for (const g of GUESTS.filter((x) => x.oracle)) {
    const o = oracles[g.id];
    const sha = hex(sha256(new Uint8Array(readFileSync(join(here, g.path)))));
    const mine = nx.runs.filter((/** @type {any} */ r) => r.world === g.id && r.wasm_sha256 === sha);
    if (!mine.length) { console.log(`SKIP  [nexus ${g.id}] no node run for the vendored build ${sha.slice(0, 12)}…`); continue; }
    for (const r of mine) {
      const v = nexusVerdict(nx, { world: g.id, session: r.session, tick: r.tick, hash: /** @type {string} */ (oracleHash(o.sessions[r.session === 'ticks' ? 'idle' : 'scripted'], r.tick)), wasmSha: sha });
      check(`[nexus ${g.id}] vendored build ${sha.slice(0, 12)}… -> badge "matches nexus" (${r.session} @ ${r.tick})`, v.state === 'match' && v.run === r,
        `${r.package.name}@${r.package.version}, ${r.tag}, instance ${r.instance}${r.fuel_local ? `; fuel node ${r.fuel.toLocaleString()} / local ${r.fuel_local.toLocaleString()}` : ''}`);
    }
  }
  const vo = nexusVerdict(nx, { world: 'orrery', session: 'scripted', tick: 739, hash: '0'.repeat(64), wasmSha: '0'.repeat(64) });
  check('nexus: orrery badge gives the fuel-cap reason', vo.state === 'none' && /fuel/.test(vo.reason), vo.reason);
}

const failed = checks.filter((c) => !c.ok);
const result = {
  runner: 'demos/godseye/run.mjs',
  node: process.version,
  default_guest: DEFAULT_GUEST,
  guests: perGuest,
  golden: perGuest[DEFAULT_GUEST]?.golden ?? null,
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
