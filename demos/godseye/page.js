// God's Eye page (RFC 0003 P5). Wires the shared world modules to the DOM:
// the guest runs its own §3.5 loop inside frame() (called once per
// requestAnimationFrame); the renderer is deferred so the selection
// highlight can come from the InspectorFrame of the same tick; overlays,
// inspector and timeline read only guest exports. The Provenance panel keeps
// guest values (world_id_ptr) apart from build values (build-info.json) and
// from what this page computes (the loaded wasm's sha256, oracle verdicts).
// ?session=oracle plays the scripted session run.mjs checks (oracle.json),
// with browser input to the guest switched off; ?session=ticks calls init,
// then tick() once per display frame to tick 600 (the idle oracle, and what
// `vudo summon --ticks 600` runs on a node).
// ?guest= picks the world: orrery (default), cube or hello-dol (guests.js).
// A world that lacks an optional export (hello-dol has no inspect, snapshot,
// set_replay or world_id_ptr) gets a "not exported by this world" state.
// The nexus badge compares with recorded node runs (nexus-runs.json); the
// page never calls nexus.

import { initSoul } from '../_shared/soul.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig, systemClock, statusName, CAP_STATE } from '../_shared/vudo-host.js';
import { attachBrowserIO } from '../_shared/browser-io.js';
import { decodePacket, matchItem } from '../_shared/gpu-common.js';
import { sha256, hex } from '../_shared/sha256.js';
import { SpiritRun, replayHeadless, cloneLog } from '../_shared/spirit-run.js';
import { parseInspectorFrame, interpolateFrame, relToSector, deltaM, parentChain, entityKey, kindName, fmtM, KINDS, INSPECTOR, Q16 } from '../_shared/inspector.js';
import { Overlay, Trails, kindStyle } from '../_shared/overlay.js';
import { Timeline, travelTo, missingTravelExports } from '../_shared/timeline.js';
import { GUESTS, DEFAULT_GUEST, NEXUS_RUNS } from './guests.js';
import { orreryScript, cubeScript, helloScript } from './scripts.js';
import { oracleVerdict, oracleHash, vcilIdle, vcilWorldId, noKeyEvents, nexusVerdict } from './oracle.js';

initSoul();
const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const logEl = $('log');
const log = (/** @type {string} */ msg, cls = '') => {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = `${new Date().toISOString().slice(11, 23)}  ${msg}`;
  logEl.prepend(line);
  while (logEl.childElementCount > 300) logEl.lastElementChild?.remove();
};
const STATE_NAME = Object.fromEntries(Object.entries(CAP_STATE).map(([k, v]) => [v, k]));
const params = new URLSearchParams(location.search);

// ----- guest + backend selection -------------------------------------------
const guestId = GUESTS.some((g) => g.id === params.get('guest')) ? /** @type {string} */ (params.get('guest')) : DEFAULT_GUEST;
const guest = /** @type {import('./guests.js').Guest} */ (GUESTS.find((g) => g.id === guestId));
for (const g of GUESTS) /** @type {HTMLSelectElement} */ ($('guest')).append(new Option(g.label, g.id, false, g.id === guestId));
const want = ['auto', 'webgpu', 'webgl2', 'none'].includes(params.get('backend') ?? '') ? /** @type {string} */ (params.get('backend')) : 'auto';
/** @type {HTMLSelectElement} */ ($('backend')).value = want;
/** live | oracle (the scripted session) | ticks (init + tick() to the idle oracle's last tick) */
const sessionMode = guest.oracle && ['oracle', 'ticks'].includes(params.get('session') ?? '') ? /** @type {'oracle'|'ticks'} */ (params.get('session')) : 'live';
const oracleMode = sessionMode === 'oracle';
const ticksMode = sessionMode === 'ticks';
const sessionSel = /** @type {HTMLSelectElement} */ ($('session'));
sessionSel.value = sessionMode;
sessionSel.disabled = !guest.oracle;
const reload = () => {
  const q = { guest: /** @type {HTMLSelectElement} */ ($('guest')).value, backend: /** @type {HTMLSelectElement} */ ($('backend')).value };
  location.search = new URLSearchParams(sessionSel.value === 'live' ? q : { ...q, session: sessionSel.value }).toString();
};
$('guest').addEventListener('change', reload);
$('backend').addEventListener('change', reload);
sessionSel.addEventListener('change', reload);
const gb = $('guest-badge');
// The stand-in is labelled, not an error: neutral badge (`.badge.bad` is reserved for real failures).
gb.className = `badge ${guest.stand_in ? 'idle' : 'ok'}`;
gb.textContent = guest.stand_in ? 'DEV stand-in guest' : `${guest.id} · ${guest.path.split('/').at(-1)}`;
/** The world's scripted session (scripts.js; ports of the dol native tests). */
const scriptFor = () => (guest.script === 'cube' ? cubeScript(0) : guest.script === 'hello' ? helloScript() : orreryScript(0));
$('help').innerHTML = guest.script === 'cube'
  ? 'Click the view to focus it. <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> / arrows move the cube (SetVelocity: authoritative, logged in VCIL). Drag to orbit, wheel to zoom: presentation only.'
  : guest.script === 'hello'
    ? 'Click the view to focus it. Hold <kbd>D</kbd> / <kbd>A</kbd> to move the triangle right / left (authoritative; every key press counts). hello-dol is written entirely in DOL and has no camera input.'
    : $('help').innerHTML;

let canvas = /** @type {HTMLCanvasElement} */ ($('view'));
/** @type {any} */
let backend = null;
/** @type {string|null} */
let gpuLost = null;

/** @param {string} why */
async function onLost(why) {
  log(`GPU lost (${backend ? backend.name : '?'}): ${why}`, 'bad');
  if (want === 'auto' && backend?.name === 'WebGPU') {
    const fresh = /** @type {HTMLCanvasElement} */ (canvas.cloneNode());
    canvas.replaceWith(fresh);
    canvas = fresh;
    io.detach();
    io = attachBrowserIO(ioHost(activeHost()), canvas, { onLock: lockLog });
    wireCanvas();
    const { createWebGL2Backend } = await import('../_shared/gpu-webgl2.js');
    let b = null;
    try { b = createWebGL2Backend(canvas, { onLost }); } catch (e) { log(`WebGL2 init failed: ${/** @type {Error} */ (e).message}`, 'bad'); }
    if (b) {
      setupBackend(b);
      backend = b;
      activeHost().setGpuBackend(b);
      log(`renderer: fell back to ${b.name} (${b.detail}); live resources re-announced`);
      return;
    }
  }
  gpuLost = why;
}

async function makeBackend() {
  if (want === 'none') return null;
  if (want === 'auto' || want === 'webgpu') {
    const { createWebGPUBackend } = await import('../_shared/gpu-webgpu.js');
    const b = await createWebGPUBackend(canvas, { onLost }).catch((e) => { log(`WebGPU init failed: ${e.message}`, 'bad'); return null; });
    if (b) return b;
    log('WebGPU unavailable here' + (want === 'auto' ? '; loading the WebGL2 fallback' : ''));
  }
  if (want === 'auto' || want === 'webgl2') {
    const { createWebGL2Backend } = await import('../_shared/gpu-webgl2.js');
    try {
      const b = createWebGL2Backend(canvas, { onLost });
      if (b) return b;
    } catch (e) { log(`WebGL2 init failed: ${/** @type {Error} */ (e).message}`, 'bad'); }
    log('WebGL2 unavailable here');
  }
  return null;
}
/** @param {any} b */
function setupBackend(b) {
  b.setLook(guest.look ?? { background: 'space', ambient: 0.045 });
  b.setDeferred(true);
}
backend = await makeBackend();
if (backend) setupBackend(backend);

// ----- world --------------------------------------------------------------
const bytes = new Uint8Array(await (await fetch(guest.path)).arrayBuffer());
const guestSha = hex(sha256(bytes));
/** @param {string|undefined} f */
const fetchJson = async (f) => {
  if (!f) return null;
  try { const r = await fetch(f); return r.ok ? await r.json() : null; } catch { return null; }
};
const [buildInfo, oracle, nexusRuns] = await Promise.all([fetchJson(guest.buildInfo), fetchJson(guest.oracle), fetchJson(NEXUS_RUNS)]);
const overlay = new Overlay(/** @type {HTMLCanvasElement} */ ($('overlay')));
const trails = new Trails();
const timeline = new Timeline({ every: 120 });
const want_ = { renderDenied: false };
const show = { grid: true, trails: true, labels: true, minimap: true, scale: true };

// The oracle session runs on a manual clock fed by the script, exactly as
// run.mjs does, so its hashes can be compared with oracle.json.
// The ticks session also runs on a manual clock that never advances, so its
// frame() calls only draw (a guest-driven loop commits no tick at dt = 0).
const oracleClock = oracleMode || ticksMode ? new ManualClock() : null;
const oracleSteps = oracleMode ? scriptFor() : [];
const ticksTo = ticksMode && oracle ? oracle.sessions.idle.last_tick : 0;
let oracleStep = 0;
const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: oracleClock ?? systemClock() }));
if (backend) host.setGpuBackend(backend);
const run = await SpiritRun.create(bytes, { host });
const lockLog = (/** @type {boolean} */ on) => log(`browser pointer lock ${on ? 'acquired' : 'released'}`);
/** In the oracle and ticks sessions the browser's input never reaches the guest (surface size still does). @param {WorldHost} h */
const ioHost = (h) => (oracleMode || ticksMode ? /** @type {WorldHost} */ (Object.assign(Object.create(h), { pushInput() {} })) : h);
let io = attachBrowserIO(ioHost(host), canvas, { onLock: lockLog });
const applyCaps = () => {
  host.setPolicy('world.render', want_.renderDenied ? 'denied' : 'granted');
  host.setUnavailable('world.render', !backend || gpuLost !== null);
};
applyCaps();
const initStatus = run.init();
const missing = missingTravelExports(run);
const hasInspect = run.has('inspect');
const NOT_EXPORTED = 'not exported by this world';
// Snapshots need the travel exports; without them the timeline stays empty.
if (!missing.length) timeline.observe(run);
log(`init() -> ${statusName(initStatus)} · ${guest.id} sha256 ${guestSha.slice(0, 16)}… (${bytes.length} B)${guest.stand_in ? ' · DEV STAND-IN, not the DOL Spirit' : ''}`);
log(backend ? `renderer: ${backend.name} (${backend.detail}) · instanced, deferred present, space background` : 'renderer: none. world.render is UNAVAILABLE and the Spirit keeps ticking (§11.2)', backend ? '' : 'bad');
if (missing.length) log(`time travel ${NOT_EXPORTED}: ${guest.id} lacks ${missing.join(', ')}`);
if (!hasInspect) log(`inspector ${NOT_EXPORTED}: ${guest.id} has no inspect() / set_focus()`);
if (oracleMode) log(`oracle session: the ${guest.id} scripted session (scripts.js), ${oracleSteps.length} frames on a manual clock; browser input to the guest is off`);
if (ticksMode) log(`ticks session: init, then tick() once per display frame to tick ${ticksTo}; frame() only draws (the clock never advances); browser input to the guest is off`);

// ----- provenance ------------------------------------------------------------
// Three sources, kept apart: the guest (world_id_ptr), the build
// (build-info.json from demos/revendor.mjs) and this page (sha256 of the
// bytes it fetched, oracle verdicts).
{
  const worldId = run.worldId();
  const headerId = (() => { try { const l = run.kernelLog(); return l ? vcilWorldId(l) : null; } catch { return null; } })();
  $('pv-world').textContent = worldId ?? `${NOT_EXPORTED} (world_id_ptr is optional)`;
  const wc = $('pv-world-check');
  if (worldId) {
    const okH = worldId === headerId;
    const okO = !oracle || oracle.world_id === worldId;
    wc.innerHTML = `<span class="${okH ? 'ok' : 'bad'}">${okH ? '=' : '≠'} VCIL header world_id</span>${oracle ? ` · <span class="${okO ? 'ok' : 'bad'}">${okO ? '=' : '≠'} oracle.json world_id</span>` : ''}`;
  } else wc.textContent = headerId ? `VCIL header world_id ${headerId.slice(0, 16)}…` : `no VCIL log either (${NOT_EXPORTED})`;
  $('pv-sha-loaded').textContent = `${guestSha} (${bytes.length.toLocaleString()} B, ${guest.path})`;
  const pb = $('prov-badge');
  if (guest.buildInfo) $('pv-info-file').textContent = guest.buildInfo;
  if (buildInfo) {
    $('pv-dol').textContent = `${buildInfo.dol_version}`;
    const c = String(buildInfo.dol_commit);
    $('pv-commit').innerHTML = `<a href="https://github.com/univrs/dol/commit/${encodeURIComponent(c)}" target="_blank" rel="noopener">${c.slice(0, 12)}</a>`;
    $('pv-build').textContent = buildInfo.build_id;
    $('pv-tool').textContent = buildInfo.track === 'dol' ? `${buildInfo.toolchain} (DOL straight to wasm, no Rust) · ${buildInfo.build}` : `rust ${buildInfo.toolchain} · ${buildInfo.build}`;
    $('pv-sha-build').textContent = buildInfo.wasm?.sha256 ?? '-';
    // Links pinned to the commit the wasm was built from (run.mjs checks they resolve).
    const src = buildInfo.sources ?? {};
    const link = (/** @type {string} */ path, /** @type {string} */ label, dir = false) => {
      const a = document.createElement('a');
      a.href = `${buildInfo.repo}/${dir ? 'tree' : 'blob'}/${encodeURIComponent(c)}/${String(path).split('/').map(encodeURIComponent).join('/')}`;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = label;
      a.title = `${path} @ ${c.slice(0, 12)}`;
      return a;
    };
    const items = [
      src.world_dol && link(src.world_dol, String(src.world_dol).split('/').at(-1) ?? 'world.dol'),
      src.rust ? link(src.rust, `Rust (${buildInfo.spirit}/src)`, true) : document.createTextNode(`${buildInfo.spirit}: no Rust`),
      src.spirit && link(src.spirit, `${buildInfo.spirit} Spirit`, true),
      src.abi && link(src.abi, 'vudo-world-v1.toml'),
      src.rfc_0003 && link(src.rfc_0003, 'RFC 0003'),
      src.rfc_0004 && link(src.rfc_0004, 'RFC 0004'),
    ].filter(Boolean);
    const ps = $('pv-src');
    ps.replaceChildren();
    items.forEach((el, i) => { if (i) ps.append(' · '); ps.append(/** @type {HTMLElement} */ (el)); });
    ps.append(` @ ${c.slice(0, 7)}`);
    const ok = buildInfo.wasm?.sha256 === guestSha;
    pb.className = `badge ${ok ? 'ok' : 'bad'}`;
    pb.textContent = ok ? 'wasm = build' : 'wasm ≠ build';
    log(`provenance: loaded ${guest.path} sha256 ${guestSha.slice(0, 16)}… ${ok ? '==' : '!='} build-info ${String(buildInfo.wasm?.sha256).slice(0, 16)}… (dol ${buildInfo.dol_version} @ ${c.slice(0, 7)})`, ok ? 'ok' : 'bad');
  } else {
    pb.className = 'badge idle';
    pb.textContent = guest.stand_in ? 'DEV stand-in: no build' : 'no build-info';
    for (const id of ['pv-dol', 'pv-commit', 'pv-build', 'pv-tool', 'pv-sha-build', 'pv-src']) $(id).textContent = guest.stand_in ? 'n/a (built locally by dev-guest/build.sh)' : 'build-info.json not found';
  }
  if (oracle && oracle.wasm_sha256 !== guestSha) log(`${guest.oracle} is for wasm ${String(oracle.wasm_sha256).slice(0, 16)}…, not the loaded one: no oracle verdicts`, 'bad');
}

// ----- headless-oracle agreement (I10) ---------------------------------------
/** @type {import('./oracle.js').Verdict|null} */
let verdict = null;
const verdicts = { match: 0, mismatch: 0 };
/** Live session: once the VCIL log has a command it stays that way. */
let liveWalked = false;
/**
 * Compares a reached (tick, hash) with oracle.json, when the tick is one of
 * its fixture ticks. @param {number} tick @param {string} hash @param {Uint8Array|null} [vcil]
 */
function oracleCheck(tick, hash, vcil = null) {
  nexusCheck(tick, hash);
  if (!oracle || oracle.wasm_sha256 !== guestSha) return;
  if (oracleHash(oracle.sessions[oracleMode ? 'scripted' : 'idle'], tick) === null) return;
  /** @type {import('./oracle.js').Verdict} */
  let v;
  if (oracleMode) v = oracleVerdict(oracle, { session: 'scripted', tick, hash, wasmSha: guestSha });
  else if (ticksMode) v = oracleVerdict(oracle, { session: 'ticks', tick, hash, wasmSha: guestSha });
  else if (guest.idleBy === 'keys') {
    // Live, no VCIL log (hello-dol): idle until a key reaches the guest.
    if (!liveWalked && !noKeyEvents(run.log)) liveWalked = true;
    v = liveWalked
      ? { state: 'none', session: 'idle', tick, expected: null, reason: 'a key reached the world since genesis: the headless oracle has no record of this session; try ?session=oracle' }
      : oracleVerdict(oracle, { session: 'live', tick, hash, idle: true, wasmSha: guestSha });
  } else {
    // Live: compare with the idle oracle while the VCIL log has no command.
    const l = vcil ?? (liveWalked ? null : run.kernelLog());
    if (!vcil && l && !vcilIdle(l)) liveWalked = true;
    v = !vcil && liveWalked
      ? { state: 'none', session: 'idle', tick, expected: null, reason: 'authoritative input (WASD) since genesis: the headless oracle has no record of this session; try ?session=oracle' }
      : oracleVerdict(oracle, { session: 'live', tick, hash, vcil: l, wasmSha: guestSha });
  }
  if (v.state === 'match') verdicts.match++;
  if (v.state === 'mismatch') { verdicts.mismatch++; log(`headless oracle MISMATCH at tick ${tick}: reached ${hash.slice(0, 16)}… expected ${String(v.expected).slice(0, 16)}…`, 'bad'); }
  verdict = v;
}
function oracleUi() {
  const b = $('oracle-badge');
  const d = $('pv-oracle');
  if (!oracle) { b.className = 'badge idle'; b.textContent = 'no headless oracle'; d.textContent = guest.stand_in ? 'none for the DEV stand-in' : 'oracle.json not found'; return; }
  if (oracle.wasm_sha256 !== guestSha) { b.className = 'badge idle'; b.textContent = 'oracle: other wasm'; d.textContent = `${guest.oracle} was made for another ${guest.id} wasm`; return; }
  const name = oracleMode ? 'scripted' : 'idle';
  if (!verdict) {
    b.className = 'badge idle';
    b.textContent = 'headless oracle: no tick compared yet';
    d.textContent = `${name} session · fixture covers ticks ${oracle.sessions[name].first_tick} to ${oracle.sessions[name].last_tick}`;
    return;
  }
  const v = verdict;
  b.className = `badge ${v.state === 'match' ? 'ok' : v.state === 'mismatch' ? 'bad' : 'idle'}`;
  b.textContent = v.state === 'match' ? `matches headless oracle @ ${v.tick}` : v.state === 'mismatch' ? `MISMATCH vs headless oracle @ ${v.tick}` : `headless oracle: not comparable`;
  b.title = v.state === 'none' ? v.reason : `${v.session} session, tick ${v.tick}: expected ${v.expected}`;
  d.textContent = v.state === 'none'
    ? `${v.reason} (${verdicts.match} matched before)`
    : `${v.session} session · ${verdicts.match} fixture ticks matched, ${verdicts.mismatch} mismatched · last @ ${v.tick}`;
}

// ----- nexus agreement (I10 across hosts) --------------------------------------
// Recorded node runs only (nexus-runs.json): the page never calls nexus.
const nexusSession = oracleMode ? 'scripted' : ticksMode ? 'ticks' : 'live';
/** @type {import('./oracle.js').NexusVerdict} */
let nexus = nexusVerdict(nexusRuns, { world: guest.id, session: nexusSession, tick: -1, hash: '', wasmSha: guestSha });
/** Once the run's tick is reached, the verdict stays (the session moves on). @param {number} tick @param {string} hash */
function nexusCheck(tick, hash) {
  if (nexus.state !== 'none') return; // decided at the run's tick
  const v = nexusVerdict(nexusRuns, { world: guest.id, session: nexusSession, tick, hash, wasmSha: guestSha });
  nexus = v;
  if (v.state === 'match') log(`matches nexus: tick ${tick} ${hash.slice(0, 16)}… = node run ${v.run?.date} (${v.run?.package.name}@${v.run?.package.version})`, 'ok');
  if (v.state === 'mismatch') log(`nexus MISMATCH at tick ${tick}: ${v.reason}`, 'bad');
}
const short8 = (/** @type {string|null|undefined} */ x) => (x ? (x.length > 8 ? `${x.slice(0, 8)}…` : x) : null);
function nexusUi() {
  const b = $('nexus-badge');
  const d = $('pv-nexus');
  const v = nexus;
  const r = v.run;
  const skip = nexusRuns?.not_run?.find((/** @type {any} */ n) => n.world === guest.id);
  if (v.state === 'match' && r) {
    b.className = 'badge ok';
    b.textContent = `matches nexus (recorded run ${[r.date, r.tag, r.instance && `instance ${short8(r.instance)}`].filter(Boolean).join(', ')})`;
  } else if (v.state === 'mismatch') {
    b.className = 'badge bad';
    b.textContent = `MISMATCH vs nexus @ ${r?.tick}`;
  } else if (v.state === 'other-wasm') {
    b.className = 'badge idle';
    b.textContent = 'nexus: same hash, other wasm build';
  } else {
    b.className = 'badge idle';
    b.textContent = skip ? 'matches nexus: n/a (fuel cap)' : !r ? 'nexus: no node run for this world' : r.session !== nexusSession ? 'nexus: no node run for this session'
      : r.wasm_sha256 !== guestSha ? 'nexus: no node run for this build yet' : `nexus: run @ tick ${r.tick}, not reached`;
  }
  const pending = v.state === 'none' && r?.session === nexusSession && r.wasm_sha256 === guestSha;
  const why = pending ? `the node run is at tick ${r?.tick}; not reached yet`
    : v.state === 'none' && r && r.session === nexusSession ? `no node run for this build yet: the recorded run is for wasm ${r.wasm_sha256.slice(0, 12)}…, this page runs ${guestSha.slice(0, 12)}…` : v.reason;
  b.title = why || (r ? `${r.session_desc}; state hash ${r.state_hash}` : '');
  const key = `${v.state}:${r?.package.hash ?? ''}:${r?.session ?? ''}`;
  if (d.dataset.key === key) return;
  d.dataset.key = key;
  d.replaceChildren();
  if (!r) { d.textContent = skip ? `${skip.reason}. No node run is recorded.` : v.reason; return; }
  const play = document.createElement('a');
  play.href = `${nexusRuns.play}${r.package.hash}`;
  play.target = '_blank';
  play.rel = 'noopener';
  play.textContent = `play ${r.package.name}@${r.package.version}`;
  d.append(`${v.state === 'match' ? 'agrees with' : v.state === 'other-wasm' ? 'same hash as' : 'recorded'} ${r.package.name}@${r.package.version} on ${new URL(nexusRuns.node).host} (${r.date}${r.tag ? `, ${r.tag}` : ''}${r.instance ? `, instance ${r.instance}` : ''}): ${r.session_desc}, tick ${r.tick}, ${r.state_hash.slice(0, 16)}…, fuel ${r.fuel.toLocaleString()}${r.fuel_local ? ` (local ${r.fuel_local.toLocaleString()})` : ''}, wasm ${r.wasm_sha256.slice(0, 12)}… · `, play);
  if (why) d.append(` · ${why}`);
}

// ----- travel state ----------------------------------------------------------
/** @type {{run: SpiritRun, host: WorldHost, vcil: Uint8Array, target: number, playing: boolean, result: any}|null} */
let travel = null;
const activeRun = () => (travel ? travel.run : run);
const activeHost = () => (travel ? travel.host : host);

/** @param {number} target */
async function travelTo_(target) {
  if (missing.length) return;
  const t = timeline.snapTick(Math.max(timeline.firstTick + 1, Math.min(target, timeline.lastTick)));
  if (t < 0) return;
  if (!travel) {
    const vcil = /** @type {Uint8Array} */ (run.kernelLog());
    const th = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: new ManualClock() }));
    if (backend) th.setGpuBackend(backend);
    th.config.surface = { ...host.config.surface };
    const tr = await SpiritRun.create(bytes, { host: th });
    tr.init();
    travel = { run: tr, host: th, vcil, target: t, playing: false, result: null };
    io.setHost(ioHost(th));
    trails.clear();
    prevFrame = null;
    log(`time travel: live paused at tick ${run.worldTick()}; travel instance restores snapshots and replays the VCIL log (${vcil.length} B)`);
  }
  const r = travelTo(travel.run, timeline, travel.vcil, t);
  travel.target = t;
  travel.result = r;
  oracleCheck(r.tick, r.hash, oracleMode ? null : travel.vcil);
  if (r.ok === false) log(`time travel to ${t}: MISMATCH reached ${r.hash.slice(0, 16)} recorded ${String(r.recorded).slice(0, 16)}`, 'bad');
  tlUi();
}

function returnLive() {
  if (!travel) return;
  travel.run.dispose(); // resets the shared backend ...
  if (backend) host.setGpuBackend(backend); // ... so re-announce the live resources
  io.setHost(ioHost(host));
  trails.clear();
  prevFrame = null;
  log(`returned to live at tick ${run.worldTick()} (${timeline.verdicts.filter((v) => v.ok).length}/${timeline.verdicts.length} travels deterministic)`);
  travel = null;
  tlUi();
}

// ----- selection -------------------------------------------------------------
/** @type {string|null} */
let selected = null;
/** @type {string|null} */
let hover = null;
/** @type {import('../_shared/inspector.js').InspectorFrame|null} */
let frame = null;
/** The committed frame at frame.tick - 1, when seen: overlays interpolate like the renderer. @type {typeof frame} */
let prevFrame = null;
let focusStatus = '';
/** @param {string|null} key */
function select(key) {
  if (!hasInspect) return; // no set_focus export
  selected = key;
  trails.extra = new Set(key ? [key] : []);
  const r = activeRun();
  if (key) {
    const [i, g] = key.split(':').map(Number);
    const s = r.setFocus(i, g);
    focusStatus = `set_focus(${i}, ${g}) -> ${statusName(s)}`;
  } else {
    const s = r.setFocus(INSPECTOR.ROOT, 0);
    focusStatus = `set_focus(0xFFFFFFFF) -> ${statusName(s)}`;
  }
  log(focusStatus);
  renderList();
  renderDetail();
}

// ----- canvas picking ---------------------------------------------------------
let down = /** @type {{x:number, y:number, b:number}|null} */ (null);
function wireCanvas() {
  canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, b: e.button }; });
  canvas.addEventListener('pointerup', (e) => {
    if (!down || down.b !== 0 || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) { down = null; return; }
    down = null;
    const r = canvas.getBoundingClientRect();
    const k = overlay.pick(e.clientX - r.left, e.clientY - r.top);
    if (k && k !== selected) select(k);
  });
  canvas.addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect();
    hover = overlay.pick(e.clientX - r.left, e.clientY - r.top);
  });
  canvas.addEventListener('pointerleave', () => { hover = null; });
}
wireCanvas();

// ----- frame loop ------------------------------------------------------------
let fpsN = 0, fpsAt = performance.now(), fps = 0, hudAt = 0, listAt = 0;
/** @type {any} */
let packet = null;
const perf = { guest: 0, inspect: 0, render: 0, overlay: 0 };
/** @type {string|null} */
let inspectError = null;

function frameLoop(/** @type {number} */ now) {
  const r = activeRun();
  const t0 = performance.now();
  if (!travel) {
    applyCaps();
    const observe = () => { if (!missing.length) timeline.observe(run); oracleCheck(run.worldTick(), run.stateHash()); };
    if (ticksMode) {
      // init + tick() x N, one per display frame; frame() at dt = 0 only draws.
      if (run.worldTick() < ticksTo) {
        run.tick();
        observe();
        if (run.worldTick() === ticksTo) log(`ticks session complete at tick ${ticksTo}: ${run.stateHash().slice(0, 16)}… (${verdicts.match} fixture ticks matched, ${verdicts.mismatch} mismatched)`, verdicts.mismatch ? 'bad' : 'ok');
      }
      run.frame();
    }
    const st = oracleMode && oracleStep < oracleSteps.length ? oracleSteps[oracleStep++] : null;
    if (st) {
      /** @type {ManualClock} */ (oracleClock).advance(st.dt_us);
      for (const e of st.events) host.pushInput({ ...e });
    }
    if (!ticksMode) {
      run.frame();
      observe();
    }
    if (st?.extraTick) { run.tick(); observe(); }
    if (st && oracleStep === oracleSteps.length) log(`oracle session complete at tick ${run.worldTick()}: ${run.stateHash().slice(0, 16)}… (${verdicts.match} fixture ticks matched, ${verdicts.mismatch} mismatched)`, verdicts.mismatch ? 'bad' : 'ok');
  }
  else {
    if (travel.playing) {
      const next = timeline.snapTick(travel.target + 1) > travel.target ? timeline.snapTick(travel.target + 1) : travel.target + 1;
      if (next > timeline.lastTick) travel.playing = false;
      else travelTo_(next);
    }
    travel.run.frame();
  }
  const t1 = performance.now();
  const b = r.inspect();
  const last = frame;
  try { frame = b ? parseInspectorFrame(b) : null; inspectError = null; } catch (e) { frame = null; inspectError = /** @type {Error} */ (e).message; }
  if (!frame || !last) prevFrame = null;
  else if (frame.tick === last.tick + 1n) prevFrame = last;
  else if (frame.tick !== last.tick) prevFrame = null; // 2+ ticks this frame (or a restore): tick - 1 unseen
  if (frame) trails.observe(frame);
  const t2 = performance.now();
  packet = backend?.pending ?? null;
  // What the renderer drew: tick - 1 -> tick at the packet's alpha (guests may
  // also distance-compress far bodies along the eye ray; markers keep the ray).
  const drawn = packet && frame ? interpolateFrame(prevFrame, frame, packet.alpha) : frame;
  let hl = -1;
  if (packet && drawn && selected && drawn.byKey.has(selected)) {
    hl = matchItem(packet, relToSector(/** @type {any} */ (drawn.byKey.get(selected)).pos, packet.cameraSector), { tolAngle: 1e-3 });
  }
  backend?.present({ highlight: hl });
  const t3 = performance.now();
  if (packet && drawn) overlay.draw({ packet, frame: drawn, trails, selected, hover, show });
  else overlay.clear();
  const t4 = performance.now();
  const k = 0.1;
  perf.guest += (t1 - t0 - perf.guest) * k; perf.inspect += (t2 - t1 - perf.inspect) * k;
  perf.render += (t3 - t2 - perf.render) * k; perf.overlay += (t4 - t3 - perf.overlay) * k;
  fpsN++;
  if (now - fpsAt >= 1000) { fps = (fpsN * 1000) / (now - fpsAt); fpsN = 0; fpsAt = now; }
  if (now - hudAt > 100) { hudAt = now; hud(); }
  if (now - listAt > 500) { listAt = now; renderDetail(); if (!$('list').childElementCount) renderList(); }
  tlDraw();
  requestAnimationFrame(frameLoop);
}
requestAnimationFrame((t) => { requestAnimationFrame(frameLoop); });

// ----- HUD -------------------------------------------------------------------
const ladder = $('ladder');
for (let e = 0; e <= 10; e += 1) {
  const d = document.createElement('div');
  d.className = 'tick';
  d.style.top = `${(1 - e / 10) * 100}%`;
  if (e % 2 === 0) d.innerHTML = `<span>10<sup>${e}</sup></span>`;
  ladder.append(d);
}
const cursor = document.createElement('div');
cursor.className = 'cursor';
ladder.append(cursor);

const fmtI64 = (/** @type {bigint[]} */ s) => s.map((v) => v.toString()).join(', ');
function hud() {
  const r = activeRun();
  $('h-tick').textContent = r.worldTick().toLocaleString();
  $('h-fps').textContent = fps ? fps.toFixed(0) : '-';
  $('h-hash').textContent = r.stateHash();
  $('h-count').textContent = frame ? frame.records.length.toLocaleString() : '-';
  if (frame) {
    $('h-sector').textContent = `[${fmtI64(frame.camera.sector)}]`;
    $('h-local').textContent = `[${frame.camera.local.map((q) => (q / Q16).toFixed(3)).join(', ')}] m · Q16.16`;
  } else {
    $('h-sector').textContent = inspectError ? `InspectorFrame error: ${inspectError}` : hasInspect ? '-' : `${NOT_EXPORTED} (no inspect)`;
    $('h-local').textContent = hasInspect ? '-' : NOT_EXPORTED;
    if (!hasInspect) $('h-count').textContent = 'n/a';
  }
  const pr = overlay.stats.precision;
  const ph = $('h-prec');
  if (pr && packet && pr.visible) {
    ph.innerHTML = `<span class="${pr.held ? 'held' : 'over'}">${pr.held ? 'f32 budget held' : 'f32 budget EXCEEDED'}</span> · ≤${pr.relPx < 0.01 ? pr.relPx.toExponential(1) : pr.relPx.toFixed(2)} px · naive global f32 ${pr.naivePx < 0.5 ? '<0.5' : pr.naivePx.toFixed(0)} px (±${fmtM(pr.naiveM)})${pr.near ? ` · ≤${fmtM(pr.nearM)} for ${pr.near} within 4 km of the eye` : ''}${pr.visible > pr.near ? ` · ${pr.visible - pr.near} farther: direction only` : ''}`;
  } else ph.textContent = '-';
  const st = STATE_NAME[activeHost().capabilityState('world.render')];
  const name = backend ? backend.name : 'none';
  const bs = backend?.stats;
  $('h-backend').textContent = backend ? `${name} · ${bs.items} items → ${bs.drawCalls} draws (${bs.batches} instanced) · ${bs.cpuMs.toFixed(2)} ms` : 'none (world.render UNAVAILABLE)';
  // zoom: distance from the eye to the overlay anchor
  const d = overlay.stats.mpp * (packet ? (packet.projection[5] * canvas.clientHeight) / 2 : 0);
  if (d > 0) {
    const L = Math.log10(d);
    cursor.style.top = `${(1 - Math.min(10, Math.max(0, L)) / 10) * 100}%`;
    $('h-zoom').textContent = `log₁₀ ${L.toFixed(2)}`;
    $('h-dist').textContent = `${fmtM(d)} to ${overlay.stats.anchor}`;
  }
  const rb = $('render-badge');
  rb.className = `badge ${st === 'GRANTED' ? 'ok' : 'bad'}`;
  rb.textContent = st === 'GRANTED' ? `render ${statusName(r.renderStatus()).toLowerCase()}` : `render ${st.toLowerCase()}`;
  $('stage').classList.toggle('frozen', st !== 'GRANTED');
  $('veil-title').textContent = st === 'DENIED' ? 'render denied' : 'render unavailable (no GPU)';
  const mode = $('h-mode');
  mode.className = `mode${travel ? ' travel' : ''}`;
  mode.textContent = travel ? `TRAVEL · tick ${travel.target}` : oracleMode ? `ORACLE SESSION · ${oracleStep}/${oracleSteps.length}` : ticksMode ? `TICKS SESSION · ${r.worldTick()}/${ticksTo}` : 'LIVE';
  $('render-toggle').textContent = want_.renderDenied ? 'Allow render' : 'Deny render';
  $('render-toggle').classList.toggle('on', want_.renderDenied);
  $('perf').textContent = `guest frame() ${perf.guest.toFixed(2)} ms · inspect ${perf.inspect.toFixed(2)} ms · GPU submit ${perf.render.toFixed(2)} ms · overlay ${perf.overlay.toFixed(2)} ms`;
  tlUi();
  oracleUi();
  nexusUi();
}

// ----- inspector ---------------------------------------------------------------
/** @type {Set<number>} */
const kindsOn = new Set();
function renderChips() {
  const c = $('chips');
  c.replaceChildren();
  const counts = new Map();
  for (const r of frame?.records ?? []) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
  const all = document.createElement('button');
  all.className = `chip${kindsOn.size === 0 ? ' on' : ''}`;
  all.textContent = `all ${frame?.records.length ?? ''}`;
  all.onclick = () => { kindsOn.clear(); renderChips(); renderList(); };
  c.append(all);
  for (const [k, n] of [...counts].sort((a, b) => a[0] - b[0])) {
    const b = document.createElement('button');
    b.className = `chip${kindsOn.has(k) ? ' on' : ''}`;
    b.innerHTML = `<span class="dot" style="background:${kindStyle(k).color}"></span>${kindName(k)} ${n}`;
    b.onclick = () => { kindsOn.has(k) ? kindsOn.delete(k) : kindsOn.add(k); renderChips(); renderList(); };
    c.append(b);
  }
}
function renderList() {
  if (!frame) return;
  if (!$('chips').childElementCount) renderChips();
  const q = /** @type {HTMLInputElement} */ ($('search')).value.trim().toLowerCase();
  const list = $('list');
  const frag = document.createDocumentFragment();
  let n = 0;
  for (const r of frame.records) {
    if (kindsOn.size && !kindsOn.has(r.kind)) continue;
    const name = `${kindName(r.kind)} ${r.index}`;
    if (q && !name.includes(q) && !`${r.index}:${r.generation}`.includes(q)) continue;
    if (++n > 1500) break;
    const key = entityKey(r.index, r.generation);
    const row = document.createElement('div');
    row.className = `item${key === selected ? ' sel' : ''}`;
    row.dataset.key = key;
    row.innerHTML = `<span class="dot" style="background:${kindStyle(r.kind).color}"></span><span>${name}</span><span class="meta">${r.parent === INSPECTOR.ROOT ? 'root' : `↑ ${r.parent}`} · gen ${r.generation}</span>`;
    frag.append(row);
  }
  list.replaceChildren(frag);
  list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
$('list').addEventListener('click', (e) => {
  const row = /** @type {HTMLElement} */ (e.target).closest('.item');
  if (row instanceof HTMLElement && row.dataset.key) select(row.dataset.key);
});
$('search').addEventListener('input', renderList);

function renderDetail() {
  const el = $('detail');
  const badge = $('sel-badge');
  if (!hasInspect) {
    badge.className = 'badge idle';
    badge.textContent = NOT_EXPORTED;
    if (!el.dataset.off) {
      el.dataset.off = '1';
      el.innerHTML = `<p class="muted small">${guest.id} does not export <code>inspect</code> / <code>set_focus</code> (they are optional P5 exports), so there is no InspectorFrame to list. Its tick and state hash still come from <code>world_tick</code> and <code>state_hash_ptr</code>.</p>`;
      $('list').replaceChildren();
      /** @type {HTMLInputElement} */ ($('search')).disabled = true;
    }
    return;
  }
  if (!frame || !selected || !frame.byKey.has(selected)) {
    badge.className = 'badge idle';
    badge.textContent = selected ? 'gone' : 'none';
    return;
  }
  const r = /** @type {import('../_shared/inspector.js').InspectorRecord} */ (frame.byKey.get(selected));
  badge.className = 'badge ok';
  badge.textContent = `${kindName(r.kind)} ${r.index}`;
  const { chain, broken } = parentChain(frame, r);
  const eyeD = deltaM(r.pos, frame.camera);
  const parent = r.parent === INSPECTOR.ROOT ? null : chain[1];
  const pd = parent ? deltaM(r.pos, parent.pos) : null;
  const deg = (2 * Math.acos(Math.min(1, Math.abs(r.rot[3]))) * 180) / Math.PI;
  el.innerHTML = `<dl class="kv">
    <dt>id</dt><dd>index ${r.index} · generation ${r.generation} · kind ${r.kind} (${kindName(r.kind)})</dd>
    <dt>parents</dt><dd class="chain">${chain.map((c, i) => (i === 0 ? `<b>${kindName(c.kind)} ${c.index}</b>` : `<a data-key="${entityKey(c.index, c.generation)}">${kindName(c.kind)} ${c.index}</a>`)).join(' → ')}${r.parent === INSPECTOR.ROOT ? ' (root)' : ''}${broken ? ` · <span class="bad">${broken}</span>` : ''}</dd>
    <dt>sector</dt><dd>[${fmtI64(r.pos.sector)}] i64</dd>
    <dt>local</dt><dd>[${r.pos.local.join(', ')}] Q16.16<br>= [${r.pos.local.map((q) => (q / Q16).toFixed(5)).join(', ')}] m</dd>
    <dt>to camera</dt><dd>${fmtM(Math.hypot(...eyeD))} · Δ [${eyeD.map((v) => v.toExponential(4)).join(', ')}] m</dd>
    ${pd ? `<dt>to parent</dt><dd>${fmtM(Math.hypot(...pd))}</dd>` : ''}
    <dt>rotation</dt><dd>[${r.rotRaw.join(', ')}] Q2.30<br>= [${r.rot.map((v) => v.toFixed(5)).join(', ')}] xyzw · ${deg.toFixed(1)}°</dd>
    <dt>scale</dt><dd>${r.scale.toFixed(4)} m (Q16.16 ${Math.round(r.scale * Q16)})</dd>
    <dt>flags</dt><dd>0x${r.flags.toString(16).padStart(8, '0')}</dd>
    <dt>focus</dt><dd>${focusStatus}</dd>
  </dl>`;
  el.querySelectorAll('.chain a').forEach((a) => a.addEventListener('click', () => select(/** @type {HTMLElement} */ (a).dataset.key ?? null)));
}

// ----- timeline UI ---------------------------------------------------------------
const tl = /** @type {HTMLCanvasElement} */ ($('tl'));
const tlCtx = /** @type {CanvasRenderingContext2D} */ (tl.getContext('2d'));
const tlX = (/** @type {number} */ t, /** @type {number} */ W) => {
  const a = timeline.firstTick, b = Math.max(timeline.lastTick, a + 1);
  return 10 + ((t - a) / (b - a)) * (W - 20);
};
const tlTick = (/** @type {number} */ x, /** @type {number} */ W) => {
  const a = timeline.firstTick, b = Math.max(timeline.lastTick, a + 1);
  return Math.round(a + ((x - 10) / (W - 20)) * (b - a));
};
function tlDraw() {
  const r = tl.getBoundingClientRect();
  const d = window.devicePixelRatio || 1;
  const W = r.width, H = r.height;
  if (tl.width !== Math.round(W * d)) tl.width = Math.round(W * d);
  if (tl.height !== Math.round(H * d)) tl.height = Math.round(H * d);
  const c = tlCtx;
  c.setTransform(d, 0, 0, d, 0, 0);
  c.clearRect(0, 0, W, H);
  const mid = H / 2;
  c.strokeStyle = 'rgba(232, 194, 90, .35)';
  c.beginPath(); c.moveTo(10, mid); c.lineTo(W - 10, mid); c.stroke();
  // recorded range
  const g = c.createLinearGradient(10, 0, W - 10, 0);
  g.addColorStop(0, 'rgba(95, 179, 166, .25)'); g.addColorStop(1, 'rgba(232, 194, 90, .35)');
  c.fillStyle = g;
  c.fillRect(10, mid - 6, W - 20, 12);
  // snapshots
  c.fillStyle = '#e8c25a';
  for (const s of timeline.snapshots) { const x = tlX(s.tick, W); c.fillRect(x - 0.5, mid - 12, 1, 24); }
  // verdicts
  for (const v of timeline.verdicts.slice(-400)) {
    c.fillStyle = v.ok ? '#8fc79a' : '#e07a6a';
    c.beginPath(); c.arc(tlX(v.tick, W), mid + 17, 2.2, 0, Math.PI * 2); c.fill();
  }
  // axis labels
  c.fillStyle = 'rgba(212, 202, 176, .7)';
  c.font = '10px ui-monospace, Menlo, monospace';
  c.textBaseline = 'top';
  c.textAlign = 'left';
  c.fillText(`tick ${timeline.firstTick}`, 10, 2);
  c.textAlign = 'right';
  c.fillText(`live ${timeline.lastTick}`, W - 10, 2);
  // cursor
  const t = travel ? travel.target : timeline.lastTick;
  const x = tlX(t, W);
  c.strokeStyle = travel ? '#f4d77c' : '#8fc79a';
  c.lineWidth = 2;
  c.beginPath(); c.moveTo(x, 4); c.lineTo(x, H - 4); c.stroke();
  c.lineWidth = 1;
}
function tlUi() {
  $('tl-sub').textContent = `${timeline.snapshots.length} snapshots · every ${timeline.every} ticks · ${timeline.hashes.size.toLocaleString()} hashes recorded`;
  const badge = $('tl-badge');
  /** @type {HTMLButtonElement} */ ($('tl-live')).disabled = !travel;
  $('tl-play').textContent = travel?.playing ? 'Pause' : 'Play';
  if (missing.length) { badge.className = 'badge idle'; badge.textContent = NOT_EXPORTED; $('tl-read').textContent = `${guest.id} lacks ${missing.join(', ')}`; return; }
  if (!travel) {
    badge.className = 'badge idle'; badge.textContent = 'live';
    $('tl-read').textContent = 'click or drag the strip to travel to a past tick';
    return;
  }
  const r = travel.result;
  if (!r) return;
  badge.className = `badge ${r.ok === true ? 'ok' : r.ok === false ? 'bad' : 'idle'}`;
  badge.textContent = r.ok === true ? 'deterministic' : r.ok === false ? 'mismatch' : 'no record';
  $('tl-read').textContent = `tick ${r.tick} · live paused at ${timeline.lastTick}`;
  $('tl-reached').textContent = r.hash;
  $('tl-recorded').textContent = r.recorded ?? '(tick not observed live)';
  $('tl-path').textContent = r.from === r.tick - r.ticks && r.ticks >= 0
    ? `snapshot @ ${r.from} → restore → set_replay(VCIL) → tick() × ${r.ticks} · ${r.ms.toFixed(1)} ms`
    : `continued replay from ${r.from} · tick() × ${r.ticks} · ${r.ms.toFixed(1)} ms`;
}
let scrubbing = false;
/** @param {PointerEvent} e */
const scrub = (e) => { const r = tl.getBoundingClientRect(); travelTo_(tlTick(e.clientX - r.left, r.width)); };
tl.addEventListener('pointerdown', (e) => { scrubbing = true; tl.setPointerCapture(e.pointerId); scrub(e); });
tl.addEventListener('pointermove', (e) => { if (scrubbing) scrub(e); });
tl.addEventListener('pointerup', () => { scrubbing = false; });
const stepBy = (/** @type {number} */ n) => travelTo_((travel ? travel.target : timeline.lastTick) + n);
$('tl-back60').addEventListener('click', () => stepBy(-60));
$('tl-back1').addEventListener('click', () => stepBy(-1));
$('tl-fwd1').addEventListener('click', () => { if (travel) stepBy(1); });
$('tl-play').addEventListener('click', async () => {
  if (!travel) await travelTo_(Math.max(timeline.firstTick + 1, timeline.lastTick - 600));
  if (travel) travel.playing = !travel.playing;
  tlUi();
});
$('tl-live').addEventListener('click', returnLive);

// ----- controls -----------------------------------------------------------------
$('render-toggle').addEventListener('click', () => {
  want_.renderDenied = !want_.renderDenied;
  log(`world.render policy -> ${want_.renderDenied ? 'DENIED' : 'GRANTED'} (applied at the next loop boundary)`);
});
const toggles = $('toggles');
for (const k of /** @type {(keyof typeof show)[]} */ (['grid', 'trails', 'labels', 'minimap'])) {
  const l = document.createElement('label');
  l.innerHTML = `<input type="checkbox" ${show[k] ? 'checked' : ''}> ${k}`;
  /** @type {HTMLInputElement} */ (l.querySelector('input')).addEventListener('change', (e) => { show[k] = /** @type {HTMLInputElement} */ (e.target).checked; });
  toggles.append(l);
}

async function replay() {
  // Between guest calls: the live log, VCIL and hash are consistent here.
  const live = { log: cloneLog(run.log), hash: run.stateHash(), tick: run.worldTick(), vcil: /** @type {Uint8Array} */ (run.kernelLog()) };
  $('rp-info').textContent = 'running…';
  const a = await replayHeadless(bytes, live.log);
  const okA = a.hash === live.hash && a.complete;
  const hostPart = `<span class="${okA ? 'ok' : 'bad'}">host-results ${okA ? 'match' : 'MISMATCH'}</span> (${a.ticks} ticks, ${a.ms.toFixed(0)} ms) · `;
  if (!live.vcil || !run.has('set_replay')) {
    // No guest-side log to replay: only the host-results replay applies.
    $('rp-info').innerHTML = `${hostPart}VCIL set_replay: ${NOT_EXPORTED} · live ${live.hash.slice(0, 12)}…`;
    log(`replay headless @ tick ${live.tick}: host-results ${a.hash.slice(0, 16)} ${okA ? 'MATCH' : 'MISMATCH'}; VCIL replay ${NOT_EXPORTED}`, okA ? 'ok' : 'bad');
    return { okA, okV: null, tick: live.tick, hash: live.hash };
  }
  const v = await SpiritRun.create(bytes);
  v.init();
  const t0 = performance.now();
  const st = v.setReplay(live.vcil);
  while (v.worldTick() < live.tick) if (v.tick() !== 0) break;
  const vh = v.stateHash();
  const vms = performance.now() - t0;
  v.dispose();
  const okV = st === 0 && vh === live.hash;
  $('rp-info').innerHTML = hostPart
    + `<span class="${okV ? 'ok' : 'bad'}">VCIL set_replay ${okV ? 'match' : 'MISMATCH'}</span> (${live.tick} ticks, ${vms.toFixed(0)} ms) · live ${live.hash.slice(0, 12)}…`;
  log(`replay headless @ tick ${live.tick}: host-results ${a.hash.slice(0, 16)} ${okA ? 'MATCH' : 'MISMATCH'}; VCIL ${vh.slice(0, 16)} ${okV ? 'MATCH' : 'MISMATCH'}`, okA && okV ? 'ok' : 'bad');
  return { okA, okV, tick: live.tick, hash: live.hash };
}
$('replay').addEventListener('click', replay);

// --- Cross-host hash agreement indicator (RFC 0003 I10 Verifiability) ---------
// The live number on screen is the guest's own state hash. I10 asks that an
// INDEPENDENT host reproduce the same hash at the same tick. Headless-oracle
// variant (built here): a second guest instance replays the live input log
// (replayHeadless) and we compare its final hash to the live hash AT THE SAME
// TICK. A mismatch is shown in red next to the hash and logged — never silent.
//
// Nexus variant (DESIGN ONLY — not built; the Phase-2 live run is held):
//   To show "matches nexus", the page would:
//     1. read the current live tick T and state hash H from the guest exports;
//     2. ask a nexus node running the SAME WorldId for its state hash at tick T,
//        e.g. GET http://nexus.univrs.io/api/spirits/<world_id>/hash?tick=T
//        (authenticated; the node replays deterministically to T from its last
//        snapshot and returns the 32-byte hash);
//     3. compare H to the node's hash and set the indicator match/mismatch.
//   This requires the authed/in-cluster path (same gate as W0 Phase-2) and a
//   node hash-at-tick endpoint; both are out of scope here and left unbuilt.
let xhostBusy = false;
async function updateXHost() {
  if (xhostBusy) return;
  const el = $('h-xhost');
  if (!el) return;
  // Only meaningful for the real vendored guest in live mode (not during travel).
  if (travel) { el.className = 'xhost pending'; el.textContent = '· (paused)'; return; }
  xhostBusy = true;
  try {
    const live = { log: cloneLog(run.log), hash: run.stateHash(), tick: run.worldTick() };
    const a = await replayHeadless(bytes, live.log);
    const ok = a.complete && a.hash === live.hash && a.ticks >= live.tick;
    el.className = 'xhost ' + (ok ? 'match' : 'mismatch');
    el.textContent = ok
      ? `· matches headless oracle @ ${live.tick.toLocaleString()}`
      : `· MISMATCH vs headless oracle @ ${live.tick.toLocaleString()} (${a.hash.slice(0, 12)}\u2026)`;
    if (!ok) log(`cross-host MISMATCH @ tick ${live.tick}: live ${live.hash.slice(0,16)} vs headless ${a.hash.slice(0,16)}`, 'bad');
  } catch (e) {
    el.className = 'xhost pending';
    el.textContent = '\u00b7 oracle error';
  } finally {
    xhostBusy = false;
  }
}
// Re-check periodically against an independent reproduction; cheap relative to the
// live loop and skipped while one is in flight.
setInterval(() => { updateXHost(); }, 4000);
updateXHost();


// Read-only handle for automated browser checks.
/** @type {any} */ (window).__godseye = {
  get tick() { return activeRun().worldTick(); },
  get hash() { return activeRun().stateHash(); },
  get backend() { return backend ? backend.name : 'none'; },
  get stats() { return backend?.stats; },
  get fps() { return fps; },
  get travel() { return travel ? { target: travel.target, ok: travel.result?.ok } : null; },
  get selected() { return selected; },
  get oracle() { return verdict ? { ...verdict, ...verdicts } : null; },
  get session() { return oracleMode ? { mode: 'oracle', step: oracleStep, of: oracleSteps.length, done: oracleStep === oracleSteps.length } : ticksMode ? { mode: 'ticks', tick: run.worldTick(), of: ticksTo, done: run.worldTick() >= ticksTo } : { mode: 'live' }; },
  get world() { return { id: guest.id, wasmSha: guestSha, golden: guest.golden ?? null, ticksGolden: guest.ticksGolden ?? null, missing: [...missing, ...(hasInspect ? [] : ['inspect'])] }; },
  get nexus() { return { state: nexus.state, reason: nexus.reason, run: nexus.run ? { tick: nexus.run.tick, session: nexus.run.session } : null }; },
  get worldId() { return run.worldId(); },
  get perf() { return { ...perf }; },
  get overlay() { return overlay.stats; },
  frame: () => frame,
  select,
  travelTo: travelTo_,
  returnLive,
  replay,
  push: (/** @type {any} */ e) => activeHost().pushInput(e),
};
