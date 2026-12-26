// World player page (RFC 0004 D1c). `vudo serve` embeds this file and
// serves it at /player.js next to a generated /project.json; as a catalog
// demo it plays demos/player/project.json (the vendored cube Spirit and the
// world template's sessions).
//
// Modes: `live` (system clock, browser input, the guest runs §3.5 inside
// frame() once per requestAnimationFrame) and `session` (a vudo.toml
// session on a manual clock, rendered as it plays, ending in a golden
// verdict). Every golden is also replayed headless on load (fake GPU), the
// browser's `vudo test`. Inspector and timeline appear when the guest
// exports inspect / the time-travel set.
//
// URL: ?backend=auto|webgpu|webgl2|none  ?play=live|<session>  ?speed=1|4|max

import { initSoul } from '../_shared/soul.js';
import { WorldHost, ManualClock, defaultConfig, systemClock, statusName, FAMILIES, CAP_STATE } from '../_shared/vudo-host.js';
import { attachBrowserIO } from '../_shared/browser-io.js';
import { cssColor } from '../_shared/gpu-common.js';
import { sha256, hex } from '../_shared/sha256.js';
import { SpiritRun } from '../_shared/spirit-run.js';
import { parseInspectorFrame, kindName, entityKey, fmtM, Q16, INSPECTOR, globalM } from '../_shared/inspector.js';
import { Timeline, travelTo, missingTravelExports } from '../_shared/timeline.js';
import { soundFor } from '../_shared/sound.js';
import { parseProject, loadSession, projectPolicy, playHeadless, verdict, SessionPlayer } from './session.js';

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
const badge = (/** @type {string} */ id, /** @type {'ok'|'bad'|'idle'} */ cls, /** @type {string} */ text) => {
  const b = $(id);
  b.className = `badge ${cls}`;
  b.textContent = text;
};
const STATE_NAME = Object.fromEntries(Object.entries(CAP_STATE).map(([k, v]) => [v, k]));
const params = new URLSearchParams(location.search);
const inDemos = /\/player\/(index\.html)?$/.test(location.pathname);
$('crumbs').innerHTML = inDemos ? '<a href="../">VUDO demos</a> / player' : 'vudo serve';

// ----- project ---------------------------------------------------------------
const projectUrl = new URL('project.json', location.href);
const project = parseProject(await (await fetch(projectUrl, { cache: 'no-store' })).json());
const fetchBytes = async (/** @type {string} */ url) => {
  const r = await fetch(new URL(url, projectUrl), { cache: 'no-store' });
  if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
};
const bytes = await fetchBytes(project.wasm.url);
const wasmSha = hex(sha256(bytes));
document.title = `${project.name} · VUDO player`;
$('title').textContent = `${project.name}${project.version ? ` @ ${project.version}` : ''}`;
$('spirit-info').textContent = `${project.name}${project.version ? ` ${project.version}` : ''} · fixed ${project.fixed_hz} Hz`;
$('wasm-info').textContent = `${project.wasm.file ?? project.wasm.url} · sha256 ${wasmSha.slice(0, 16)}… · ${bytes.length.toLocaleString()} B`;
if (project.wasm.sha256 && project.wasm.sha256 !== wasmSha) log(`wasm sha256 ${wasmSha.slice(0, 16)} differs from project.json ${project.wasm.sha256.slice(0, 16)} (rebuilt while loading? reload)`, 'bad');
log(`project ${project.name}: ${project.sessions.length} session(s), grants ${project.capabilities.join(', ') || 'nothing'}`);

// ----- renderer: WebGPU, else WebGL2 (RFC 0003 §14.3) -------------------------
const want = ['auto', 'webgpu', 'webgl2', 'none'].includes(params.get('backend') ?? '') ? /** @type {string} */ (params.get('backend')) : 'auto';
/** @type {HTMLSelectElement} */ ($('backend')).value = want;
let canvas = /** @type {HTMLCanvasElement} */ ($('view'));
/** @type {any} */
let backend = null;
/** @type {string|null} */
let gpuLost = null;
const clearFromTheme = () => cssColor(getComputedStyle(document.documentElement).getPropertyValue('--bg-soft'));
/** @param {any} b */
const setupBackend = (b) => { b.setDeferred(true); b.setClearColor(clearFromTheme()); };

/** @param {string} why */
async function onLost(why) {
  log(`GPU lost (${backend ? backend.name : '?'}): ${why}`, 'bad');
  if (want === 'auto' && backend?.name === 'WebGPU') {
    const fresh = /** @type {HTMLCanvasElement} */ (canvas.cloneNode());
    canvas.replaceWith(fresh);
    canvas = fresh;
    io.detach();
    io = attachBrowserIO(sink, canvas);
    if (mode === 'live') io.setHost(cur.host);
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
backend = await makeBackend();
if (backend) setupBackend(backend);
new MutationObserver(() => backend?.setClearColor(clearFromTheme())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
log(backend ? `renderer: ${backend.name} (${backend.detail})` : 'renderer: none. world.render is UNAVAILABLE and the Spirit keeps ticking (§11.2)', backend ? '' : 'bad');

// Browser input always targets `sink` (a host no guest runs on) except in
// live mode, so sessions take no live input; sink's surface size (from the
// canvas) is copied to the active host every frame.
const sink = new WorldHost();
let io = attachBrowserIO(sink, canvas, { onLock: (on) => log(`browser pointer lock ${on ? 'acquired' : 'released'}`) });

// ----- world state -------------------------------------------------------------
const want_ = { renderDenied: false };
/** @type {'live'|'session'|'done'} */
let mode = 'live';
/** @type {{run: SpiritRun, host: WorldHost, clock: ManualClock|null, player: SessionPlayer|null, name: string}} */
let cur = /** @type {any} */ (null);
/** @type {{run: SpiritRun, host: WorldHost, vcil: Uint8Array, target: number, result: any}|null} */
let travel = null;
const timeline = new Timeline({ every: 120 });
let travelMissing = /** @type {string[]} */ ([]);
/** Records the run's tick on the timeline; a guest without the time-travel
 * exports (a DOL-only world) has no timeline, as on the God's Eye page.
 * @param {SpiritRun} r */
const observe = (r) => { if (!missingTravelExports(r).length) timeline.observe(r); };
/** @type {{name:string, done:boolean, tick:number, hash:string, verdict:{ok:boolean|null, detail:string}, error:string|null}|null} */
let sessionResult = null;
const activeRun = () => (travel ? travel.run : cur.run);
const activeHost = () => (travel ? travel.host : cur.host);

// ----- sound (RFC 0010) ---------------------------------------------------------
// Live runs only: a session or time travel replays ticks faster than real
// time, so its notes would be late or crowded. Audio starts on the first
// click or key press on the canvas (browsers allow audio only after a gesture).
/** @type {import('../_shared/sound.js').SoundHost | null} */
let sound = null;
/** @param {SpiritRun | null} r a fresh live run, before init(); null: silence */
function attachSound(r) {
  sound?.stop();
  sound = null;
  if (!r) { badge('sound-badge', 'idle', 'live runs only'); return; }
  const { host, reason } = soundFor(r, project.capabilities.includes('world_sound'));
  sound = host;
  badge('sound-badge', 'idle', host ? 'click the world to hear it' : reason);
}
const startSound = () => {
  if (!sound || sound.started) return;
  sound.start();
  badge('sound-badge', 'ok', 'on');
};
canvas.addEventListener('pointerdown', startSound);
canvas.addEventListener('keydown', startSound);

function applyCaps(/** @type {WorldHost} */ h) {
  if (project.capabilities.includes('world_render')) h.setPolicy('world.render', want_.renderDenied ? 'denied' : 'granted');
  h.setUnavailable('world.render', !backend || gpuLost !== null);
}

/** Replaces the active instance (between frames). @param {WorldHost} h @param {SpiritRun} r */
function swapIn(h, r, extra = {}) {
  if (travel) { travel.run.dispose(); travel = null; }
  cur?.run.dispose(); // resets the shared backend before the new instance creates resources
  if (backend) h.setGpuBackend(backend);
  applyCaps(h);
  h.config.surface = { ...sink.config.surface };
  cur = { run: r, host: h, clock: null, player: null, name: '', ...extra };
  timeline.reset();
  selected = null;
  frame = null;
}

async function startLive() {
  const h = new WorldHost(projectPolicy(project.capabilities), defaultConfig({ clock: systemClock() }));
  const r = await SpiritRun.create(bytes, { host: h });
  swapIn(h, r, { name: 'live' });
  attachSound(r);
  io.setHost(h);
  mode = 'live';
  const s = r.init();
  observe(r);
  log(`live: init() -> ${statusName(s)} · system clock · browser input on`);
  canvas.focus();
}

/** @param {number} i index into project.sessions */
async function startSession(i) {
  const spec = project.sessions[i];
  badge('session-badge', 'idle', 'loading');
  let loaded;
  try { loaded = await loadSession(project, spec, fetchBytes); } catch (e) {
    badge('session-badge', 'bad', 'load failed');
    log(`session ${spec.name}: ${/** @type {Error} */ (e).message}`, 'bad');
    return;
  }
  const clock = new ManualClock();
  const h = new WorldHost(projectPolicy(project.capabilities), defaultConfig({ clock }));
  const r = await SpiritRun.create(bytes, { host: h });
  swapIn(h, r, { clock, name: spec.name });
  attachSound(null);
  io.setHost(sink);
  const s = r.init();
  cur.player = new SessionPlayer(r, clock, loaded);
  mode = 'session';
  pace.simUs = 0; pace.usedUs = 0; pace.owed = 0;
  sessionResult = null;
  observe(r);
  badge('session-badge', 'idle', 'running');
  $('sess-info').textContent = `${spec.name} (${spec.from}, ${spec.kind}${spec.count ? ` ${spec.count}` : ''}) · ${cur.player.total} units`;
  $('sess-golden').textContent = spec.golden ? `${spec.golden.state_hash}${spec.golden.tick == null ? '' : ` @ tick ${spec.golden.tick}`}` : 'none';
  $('sess-reached').textContent = '-';
  log(`session ${spec.name}: init() -> ${statusName(s)} · manual clock · ${spec.kind}${spec.file ? ` ${spec.file}` : ''} · rendering ${backend ? backend.name : 'off'}`);
}

function finishSession() {
  const p = /** @type {SessionPlayer} */ (cur.player);
  const tick = cur.run.worldTick(), hash = cur.run.stateHash();
  const v = p.error ? { ok: false, detail: p.error } : verdict(p.spec.golden, tick, hash);
  sessionResult = { name: p.spec.name, done: true, tick, hash, verdict: v, error: p.error };
  mode = 'done';
  badge('session-badge', v.ok === false ? 'bad' : v.ok ? 'ok' : 'idle', v.ok === false ? 'mismatch' : v.ok ? 'golden match' : 'done');
  $('sess-reached').textContent = `${hash} @ tick ${tick}`;
  log(`session ${p.spec.name} done: tick ${tick} · ${hash.slice(0, 16)} · ${v.detail}`, v.ok === false ? 'bad' : v.ok ? 'ok' : '');
}

// ----- sessions table + headless goldens (the browser's `vudo test`) -----------
const sel = /** @type {HTMLSelectElement} */ ($('session'));
project.sessions.forEach((s, i) => sel.append(new Option(`${s.name} (${s.kind})`, String(i))));
$('no-sessions').hidden = project.sessions.length > 0;
/** @type {HTMLButtonElement} */ ($('play')).disabled = project.sessions.length === 0;
/** @type {{name:string, ok:boolean|null, tick:number, hash:string, detail:string}[]} */
const headless = [];
const tbody = $('sessions');
project.sessions.forEach((s, i) => {
  const tr = document.createElement('tr');
  tr.innerHTML = `<td>${s.name}</td><td>${s.from} ${s.kind}${s.count ? ` ${s.count}` : ''}</td><td><span class="badge idle" id="hl-${i}">${s.golden ? 'checking' : 'no golden'}</span></td>`;
  tbody.append(tr);
});
async function checkGoldens() {
  for (const [i, s] of project.sessions.entries()) {
    if (!s.golden) continue;
    try {
      const r = await playHeadless(bytes, project, await loadSession(project, s, fetchBytes));
      const ok = r.verdict.ok === true && !r.error;
      headless.push({ name: s.name, ok, tick: r.tick, hash: r.hash, detail: r.error ?? r.verdict.detail });
      badge(`hl-${i}`, ok ? 'ok' : 'bad', ok ? 'headless match' : 'headless mismatch');
      $(`hl-${i}`).title = `${r.hash} @ tick ${r.tick} · ${r.ms.toFixed(0)} ms`;
      log(`headless ${s.name}: tick ${r.tick} · ${r.hash.slice(0, 16)} · ${r.error ?? r.verdict.detail} (${r.ms.toFixed(0)} ms, fake GPU)`, ok ? 'ok' : 'bad');
    } catch (e) {
      headless.push({ name: s.name, ok: false, tick: -1, hash: '', detail: String(e) });
      badge(`hl-${i}`, 'bad', 'error');
      log(`headless ${s.name}: ${/** @type {Error} */ (e).message}`, 'bad');
    }
  }
}

// ----- capabilities --------------------------------------------------------------
function capsTable() {
  const h = activeHost();
  $('caps').replaceChildren(...FAMILIES.map((f) => {
    const st = STATE_NAME[h.capabilityState(f.query)];
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${f.name}</td><td class="st-${st}">${st}</td>`;
    return tr;
  }));
}

// ----- inspector -------------------------------------------------------------------
/** @type {string|null} */
let selected = null;
/** @type {import('../_shared/inspector.js').InspectorFrame|null} */
let frame = null;
/** @type {string|null} */
let inspectError = null;
const ents = $('ents');
function renderInspector() {
  if (!frame) {
    badge('insp-badge', inspectError ? 'bad' : 'idle', inspectError ? 'invalid frame' : 'none');
    $('ent-detail').textContent = inspectError ?? '';
    return;
  }
  badge('insp-badge', 'ok', `${frame.records.length} entities @ tick ${frame.tick}`);
  const frag = document.createDocumentFragment();
  for (const r of frame.records.slice(0, 400)) {
    const key = entityKey(r.index, r.generation);
    const d = document.createElement('div');
    if (key === selected) d.className = 'sel';
    d.dataset.key = key;
    d.innerHTML = `<span>${kindName(r.kind)} ${r.index}</span><span class="meta">gen ${r.generation} · ${r.parent === INSPECTOR.ROOT ? 'root' : `↑ ${r.parent}`}</span>`;
    frag.append(d);
  }
  ents.replaceChildren(frag);
  const r = selected ? frame.byKey.get(selected) : null;
  $('ent-detail').innerHTML = r
    ? `<dt>entity</dt><dd>${kindName(r.kind)} ${r.index} · generation ${r.generation}</dd>`
      + `<dt>position</dt><dd>${globalM(r.pos).map((v) => fmtM(v)).join(', ')}</dd>`
      + `<dt>sector</dt><dd>[${r.pos.sector.join(', ')}] · local [${r.pos.local.map((q) => (q / Q16).toFixed(3)).join(', ')}] m</dd>`
      + `<dt>rotation</dt><dd>[${r.rot.map((v) => v.toFixed(4)).join(', ')}] xyzw</dd>`
      + `<dt>scale</dt><dd>${r.scale.toFixed(4)} m</dd>`
    : '<dt>select</dt><dd>click an entity: set_focus() (presentation only, the hash ignores it)</dd>';
}
ents.addEventListener('click', (e) => {
  const row = /** @type {HTMLElement} */ (e.target).closest('[data-key]');
  if (!(row instanceof HTMLElement) || !row.dataset.key) return;
  selected = row.dataset.key;
  const [i, g] = selected.split(':').map(Number);
  const r = activeRun();
  if (r.has('set_focus')) log(`set_focus(${i}, ${g}) -> ${statusName(r.setFocus(i, g))}`);
  renderInspector();
});

// ----- timeline (time travel) ---------------------------------------------------------
const tl = /** @type {HTMLInputElement} */ ($('tl'));
async function travelTo_(/** @type {number} */ target) {
  if (travelMissing.length || timeline.firstTick < 0) return;
  const t = timeline.snapTick(Math.max(timeline.firstTick + 1, Math.min(target, timeline.lastTick)));
  if (t < 0) return;
  if (!travel) {
    const vcil = /** @type {Uint8Array} */ (cur.run.kernelLog());
    const th = new WorldHost(projectPolicy(project.capabilities), defaultConfig({ clock: new ManualClock() }));
    if (backend) th.setGpuBackend(backend);
    th.config.surface = { ...sink.config.surface };
    applyCaps(th);
    const tr = await SpiritRun.create(bytes, { host: th });
    tr.init();
    travel = { run: tr, host: th, vcil, target: t, result: null };
    io.setHost(sink);
    log(`time travel: ${mode} paused at tick ${cur.run.worldTick()}; a second instance restores snapshots and replays the VCIL log (${vcil.length} B)`);
  }
  const r = travelTo(travel.run, timeline, travel.vcil, t);
  travel.target = t;
  travel.result = r;
  if (r.ok === false) log(`time travel to ${t}: MISMATCH reached ${r.hash.slice(0, 16)} recorded ${String(r.recorded).slice(0, 16)}`, 'bad');
  tlUi();
}
function resume() {
  if (!travel) return;
  travel.run.dispose(); // resets the shared backend ...
  travel = null;
  if (backend) cur.host.setGpuBackend(backend); // ... so re-announce the paused instance's resources
  if (mode === 'live') io.setHost(cur.host);
  log(`resumed ${mode} at tick ${cur.run.worldTick()} (${timeline.verdicts.filter((v) => v.ok).length}/${timeline.verdicts.length} travels deterministic)`);
  tlUi();
}
function tlUi() {
  if (travelMissing.length) return;
  tl.min = String(Math.max(0, timeline.firstTick));
  tl.max = String(Math.max(0, timeline.lastTick));
  if (!travel) tl.value = tl.max;
  $('tl-sub').textContent = `ticks ${timeline.firstTick}..${timeline.lastTick} · ${timeline.snapshots.length} snapshots every ${timeline.every} ticks · ${timeline.hashes.size.toLocaleString()} hashes`;
  /** @type {HTMLButtonElement} */ ($('tl-return')).disabled = !travel;
  if (!travel) { badge('tl-badge', 'idle', mode === 'live' ? 'live' : 'present'); return; }
  const r = travel.result;
  badge('tl-badge', r.ok === true ? 'ok' : r.ok === false ? 'bad' : 'idle', r.ok === true ? 'deterministic' : r.ok === false ? 'mismatch' : 'no record');
  $('tl-read').textContent = `tick ${r.tick} · from snapshot ${r.from} · tick() × ${r.ticks} · ${r.ms.toFixed(1)} ms`;
  $('tl-reached').textContent = r.hash;
  $('tl-recorded').textContent = r.recorded ?? '(tick not observed)';
}
tl.addEventListener('input', () => travelTo_(Number(tl.value)));
const stepBy = (/** @type {number} */ n) => travelTo_((travel ? travel.target : timeline.lastTick) + n);
$('tl-back60').addEventListener('click', () => stepBy(-60));
$('tl-back1').addEventListener('click', () => stepBy(-1));
$('tl-fwd1').addEventListener('click', () => { if (travel) stepBy(1); });
$('tl-return').addEventListener('click', resume);

// ----- frame loop ------------------------------------------------------------------------
const speedSel = /** @type {HTMLSelectElement} */ ($('speed'));
speedSel.value = ['1', '4', 'max'].includes(params.get('speed') ?? '') ? /** @type {string} */ (params.get('speed')) : '1';
/** Session pacing: script time follows wall time x speed (catch-up capped). */
const pace = { simUs: 0, usedUs: 0, owed: 0 };
const MAX_UNITS_PER_FRAME = 64;
let last = performance.now();
let fpsN = 0, fpsAt = last, fps = 0, tps = 0, tick0 = 0, hudAt = 0, inspAt = 0;

function stepSession(/** @type {number} */ elapsedMs) {
  const p = /** @type {SessionPlayer} */ (cur.player);
  const max = speedSel.value === 'max';
  const speed = max ? 1 : Number(speedSel.value);
  const steps = p.loaded.steps;
  if (steps) {
    pace.simUs += Math.min(elapsedMs, 250) * 1000 * speed;
    let n = 0;
    while (!p.done && n < MAX_UNITS_PER_FRAME && (max || pace.usedUs + steps[p.pos].dt_us <= pace.simUs)) {
      pace.usedUs += steps[p.pos].dt_us;
      p.advance(1);
      n++;
    }
    if (n === MAX_UNITS_PER_FRAME) pace.simUs = Math.min(pace.simUs, pace.usedUs); // overload: drop the backlog
  } else {
    pace.owed += (Math.min(elapsedMs, 250) / 1000) * (project.fixed_hz || 60) * speed;
    const n = max ? MAX_UNITS_PER_FRAME : Math.min(MAX_UNITS_PER_FRAME, Math.floor(pace.owed));
    pace.owed -= n;
    if (n > 0) p.advance(n, true);
  }
  observe(cur.run);
  $('progress').style.width = `${p.total ? (100 * Math.min(p.done ? p.total : p.pos, p.total)) / p.total : 100}%`;
  if (p.done) finishSession();
}

function loop(/** @type {number} */ now) {
  const elapsed = now - last;
  last = now;
  const h = activeHost();
  h.config.surface = { ...sink.config.surface };
  applyCaps(h);
  try {
    if (travel) travel.run.frame();
    else if (mode === 'live') { cur.run.frame(); observe(cur.run); }
    else if (mode === 'session') stepSession(elapsed);
    else cur.run.frame(); // done: present only; the manual clock is still, so nothing ticks
  } catch (e) {
    log(`guest trapped: ${/** @type {Error} */ (e).message}`, 'bad');
    badge('world-badge', 'bad', 'trapped');
    if (mode === 'session') finishSession();
    mode = 'done';
  }
  const r = activeRun();
  if (r.has('inspect') && now - inspAt > 100) {
    try { const b = r.inspect(); frame = b ? parseInspectorFrame(b) : null; inspectError = null; } catch (e) { frame = null; inspectError = /** @type {Error} */ (e).message; }
  }
  backend?.present();
  fpsN++;
  if (now - fpsAt >= 1000) {
    const t = cur.run.worldTick();
    fps = (fpsN * 1000) / (now - fpsAt);
    tps = ((t - tick0) * 1000) / (now - fpsAt);
    fpsN = 0; fpsAt = now; tick0 = t;
  }
  if (now - hudAt > 100) { hudAt = now; hud(); }
  if (r.has('inspect') && now - inspAt > 500) { inspAt = now; renderInspector(); }
  requestAnimationFrame(loop);
}

function hud() {
  const r = activeRun();
  const h = activeHost();
  const t = r.worldTick(), hash = r.stateHash();
  $('tick').textContent = t.toLocaleString();
  $('fps').textContent = fps ? fps.toFixed(0) : '-';
  $('tps').textContent = mode === 'done' && !travel ? '0' : tps ? tps.toFixed(0) : '-';
  $('hash').textContent = hash;
  $('tag').textContent = `${project.name} · tick ${t} · ${hash.slice(0, 12)}`;
  $('mode').textContent = travel ? `TRAVEL · tick ${travel.target}` : mode === 'live' ? 'LIVE' : mode === 'session' ? `SESSION · ${cur.name}` : `SESSION DONE · ${cur.name}`;
  $('clock-info').textContent = mode === 'live' && !travel ? 'system clock (performance.now)' : `manual clock · ${((cur.clock?.rawUs() ?? 0) / 1e6).toFixed(3)} s`;
  badge('world-badge', 'ok', travel ? 'travel' : mode === 'live' ? 'live' : 'session');
  const st = STATE_NAME[h.capabilityState('world.render')];
  badge('render-badge', st === 'GRANTED' ? 'ok' : 'bad', st === 'GRANTED' ? (backend?.name ?? 'render') : `render ${st.toLowerCase()}`);
  $('stage').classList.toggle('frozen', st !== 'GRANTED');
  $('veil-title').textContent = st === 'DENIED' ? 'render denied' : 'render unavailable (no GPU)';
  $('backend-info').textContent = backend ? backend.name : 'none';
  $('adapter-info').textContent = backend ? backend.detail : gpuLost ?? '-';
  const s = h.config.surface;
  $('surface-info').textContent = `${s.width_px} × ${s.height_px} px · scale ${(s.scale_milli / 1000).toFixed(2)}`;
  const bs = backend?.stats;
  $('packet-info').textContent = bs ? `${bs.items} items → ${bs.drawCalls} draws · ${bs.cpuMs.toFixed(2)} ms · render_status ${statusName(r.renderStatus())}` : `render_status ${statusName(r.renderStatus())}`;
  $('render-toggle').textContent = want_.renderDenied ? 'Allow render' : 'Deny render';
  $('render-toggle').classList.toggle('on', want_.renderDenied);
  capsTable();
  tlUi();
}

// ----- controls ----------------------------------------------------------------------
$('live').addEventListener('click', () => startLive());
$('play').addEventListener('click', () => startSession(Number(sel.value)));
$('render-toggle').addEventListener('click', () => {
  want_.renderDenied = !want_.renderDenied;
  log(`world.render policy -> ${want_.renderDenied ? 'DENIED' : 'GRANTED'} (applied at the next loop boundary; the hash does not depend on it)`);
});
$('backend').addEventListener('change', () => {
  params.set('backend', /** @type {HTMLSelectElement} */ ($('backend')).value);
  location.search = params.toString();
});

// ----- start -------------------------------------------------------------------------------
await checkGoldens();
const playParam = params.get('play');
const first = playParam === 'live' ? -1
  : playParam ? project.sessions.findIndex((s) => s.name === playParam)
  : project.sessions.length ? 0 : -1;
if (playParam && playParam !== 'live' && first < 0) log(`?play=${playParam}: no such session; playing live`, 'bad');
if (first >= 0) { sel.value = String(first); await startSession(first); } else await startLive();
{
  const probe = cur.run;
  travelMissing = missingTravelExports(probe);
  $('tl-panel').hidden = travelMissing.length > 0;
  $('insp-panel').hidden = !probe.has('inspect');
  if (travelMissing.length) log(`timeline off: guest lacks ${travelMissing.join(', ')}`);
  if (!probe.has('inspect')) log('inspector off: guest exports no inspect()');
}
requestAnimationFrame((t) => { last = t; requestAnimationFrame(loop); });

// Read-only handle for automated browser checks (demos/smoke.mjs).
/** @type {any} */ (window).__player = {
  get mode() { return travel ? 'travel' : mode; },
  get tick() { return activeRun().worldTick(); },
  get hash() { return activeRun().stateHash(); },
  get backend() { return backend ? backend.name : 'none'; },
  get session() { return sessionResult; },
  get headless() { return headless.slice(); },
  get project() { return project; },
  live: startLive,
  play: (/** @type {string} */ name) => startSession(project.sessions.findIndex((s) => s.name === name)),
  travelTo: travelTo_,
  resume,
};
