// Headless-oracle fixture for the God's Eye page (RFC 0003 I10: an
// independent run reproduces the authoritative state hash). Pure data and
// functions: no DOM, no Node, so the page and run.mjs share it.
//
// One fixture per world (guests.js `oracle`: oracle.json for the orrery,
// oracle-cube.json, oracle-hello-dol.json), written by
// `node demos/godseye/run.mjs --write-oracle` and checked by every plain
// run: the runner recomputes each hash headless and fails if the committed
// fixture differs. Each holds, for one wasm:
//   sessions.scripted  the world's normative scripted session (scripts.js,
//                      a port of the dol native test): the state hash at
//                      every tick from first_tick to the golden tick.
//   sessions.idle      init, then tick() with no input, to tick 600 (what a
//                      live page reaches while nobody moves, and the
//                      page's "ticks" session).
// Every tick, because a page frame may commit up to 4 ticks and only the
// last one is observed: sparse fixture ticks could be skipped forever. A
// guest without set_replay (hello-dol) cannot be replayed tick by tick, so
// its scripted hashes are the ones seen after each frame() of the scripted
// run, null elsewhere; the page plays the same frames on the same manual
// clock, so it sees exactly those ticks.
//   presentation       the scripted session's final hash with no camera
//                      input or inspector calls, and with each look variant
//                      (set_focus, inspect, wheel, God view, drags): all equal.
//
// nexus-runs.json records world runs on a nexus node; nexusVerdict() is the
// page's "matches nexus" badge.

/** VCIL kernel-input log layout (spirits/runtime README). */
export const VCIL = Object.freeze({ MAGIC: 'VCIL', HEADER: 48, RECORD: 32 });

/**
 * @typedef {{hashes: (string|null)[], session: string, first_tick: number, last_tick: number}} OracleSession
 *   hashes[i] is the state hash at tick first_tick + i (null: not observed).
 * @typedef {{wasm_sha256: string, world_id: string, sessions: {scripted: OracleSession, idle: OracleSession}, presentation: Record<string, string>}} Oracle
 * @typedef {{state: 'match'|'mismatch'|'none', session: string, tick: number, expected: string|null, reason: string}} Verdict
 */

const hex = (/** @type {Uint8Array} */ b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * Checks the VCIL header; returns the record count, or throws.
 * @param {Uint8Array} log
 */
function vcilCount(log) {
  if (log.length < VCIL.HEADER || String.fromCharCode(log[0], log[1], log[2], log[3]) !== VCIL.MAGIC) throw new Error('not a VCIL log');
  const dv = new DataView(log.buffer, log.byteOffset, log.byteLength);
  const n = dv.getUint32(8, true);
  if (dv.getUint16(6, true) !== VCIL.RECORD || log.length !== VCIL.HEADER + VCIL.RECORD * n) throw new Error('malformed VCIL log');
  return n;
}

/** WorldId hex from a VCIL header (bytes 16..48). @param {Uint8Array} log */
export function vcilWorldId(log) {
  vcilCount(log);
  return hex(log.subarray(16, 48));
}

/**
 * True when no record after the genesis tick carries authoritative input:
 * kind 0 (none), or kind 2 (set_velocity) with a zero vector, which is what
 * the cube logs on every tick nobody moves. The session so far then had no
 * authoritative input, so its hash at a tick must equal the idle oracle's
 * (run.mjs checks each idle oracle's own log passes this).
 * @param {Uint8Array} log
 */
export function vcilIdle(log) {
  const n = vcilCount(log);
  const dv = new DataView(log.buffer, log.byteOffset, log.byteLength);
  for (let i = 0; i < n; i++) {
    const at = VCIL.HEADER + VCIL.RECORD * i;
    if (dv.getBigUint64(at, true) < 2n) continue;
    const kind = dv.getUint16(at + 8, true);
    const still = kind === 2 && dv.getInt32(at + 20, true) === 0 && dv.getInt32(at + 24, true) === 0 && dv.getInt32(at + 28, true) === 0;
    if (kind !== 0 && !still) return false;
  }
  return true;
}

/**
 * True when a SpiritRun host-input log (spirit-run.js InputLog) delivered no
 * key event (KeyDown 1 / KeyUp 2) to the guest. For a guest whose state only
 * keys change (hello-dol: hello.dol `poll_input`/`key`), that means "no
 * authoritative input so far" when it keeps no VCIL log.
 * @param {{calls: Map<string, any>}} log
 */
export function noKeyEvents(log) {
  for (const c of log.calls.values()) {
    if (c.kind === 'poll' && c.status === 0 && c.events.some((/** @type {any} */ x) => x.e.kind === 1 || x.e.kind === 2)) return false;
  }
  return true;
}

/**
 * Compares a reached (tick, hash) with the fixture.
 * @param {Oracle} oracle
 * @param {{session: 'scripted'|'ticks'|'live', tick: number, hash: string, vcil?: Uint8Array|null, idle?: boolean, wasmSha?: string}} at
 *   session 'scripted' = the page is playing the oracle's scripted session;
 *   'ticks' = init + tick() with no input (the idle oracle itself);
 *   'live' = anything else, compared with the idle oracle while the VCIL log
 *   shows no authoritative input (or, for a guest without one, while `idle`
 *   says so, see noKeyEvents).
 * @returns {Verdict}
 */
export function oracleVerdict(oracle, at) {
  const none = (/** @type {string} */ session, /** @type {string} */ reason) => ({ state: /** @type {const} */ ('none'), session, tick: at.tick, expected: null, reason });
  if (at.wasmSha && at.wasmSha !== oracle.wasm_sha256) return none('-', `the fixture is for another ${oracle.guest ?? 'world'} wasm`);
  let name = at.session === 'ticks' ? 'idle' : 'scripted';
  if (at.session === 'live') {
    if (!at.vcil && at.idle === undefined) return none('idle', 'no VCIL log to tell whether the session had input');
    if (!(at.vcil ? vcilIdle(at.vcil) : at.idle)) return none('idle', 'authoritative input since genesis: the headless oracle has no record of this session');
    name = 'idle';
  }
  const s = oracle.sessions[/** @type {'scripted'|'idle'} */ (name)];
  const expected = oracleHash(s, at.tick);
  if (expected === null) return none(name, at.tick > s.last_tick ? `past the fixture's last tick ${s.last_tick}` : `tick ${at.tick} is not a fixture tick`);
  return { state: expected === at.hash ? 'match' : 'mismatch', session: name, tick: at.tick, expected, reason: '' };
}

/** The fixture hash at `tick`, or null. @param {OracleSession} s @param {number} tick */
export function oracleHash(s, tick) {
  return Number.isInteger(tick) && tick >= s.first_tick && tick <= s.last_tick ? s.hashes[tick - s.first_tick] ?? null : null;
}

/**
 * @typedef {{world: string, package: {name: string, version: string, hash: string}, wasm_sha256: string, session: 'scripted'|'ticks',
 *   session_desc: string, tag: string|null, instance: string|null, tick: number, state_hash: string, fuel: number, date: string}} NexusRun
 * @typedef {{runs: NexusRun[], not_run: {world: string, reason: string}[], play: string}} NexusRuns
 * @typedef {{state: 'match'|'mismatch'|'other-wasm'|'none', run: NexusRun|null, reason: string}} NexusVerdict
 *   other-wasm: the page reached the run's tick in its session with the
 *   node's state hash, but the page runs a different wasm build: not a
 *   cross-host match of the same bytes.
 */

/**
 * The page's "matches nexus" verdict: 'match' only when the page reached a
 * recorded node run's tick, in the same session, with the same wasm, and
 * the same state hash.
 * @param {NexusRuns|null} nx
 * @param {{world: string, session: 'scripted'|'ticks'|'live', tick: number, hash: string, wasmSha: string}} at
 * @returns {NexusVerdict}
 */
export function nexusVerdict(nx, at) {
  const none = (/** @type {NexusRun|null} */ run, /** @type {string} */ reason) => ({ state: /** @type {const} */ ('none'), run, reason });
  if (!nx) return none(null, 'nexus-runs.json not loaded');
  const skip = nx.not_run.find((n) => n.world === at.world);
  const runs = nx.runs.filter((r) => r.world === at.world);
  if (!runs.length) return none(null, skip ? skip.reason : `no node run for ${at.world}`);
  // A run of the page's own wasm first; older builds' runs stay as history.
  const run = runs.find((r) => r.session === at.session && r.wasm_sha256 === at.wasmSha) ?? runs.find((r) => r.session === at.session) ?? null;
  if (!run) return none(runs[0], `no node run for this session: the node ran ${runs.map((r) => `"${r.session}" (${r.session_desc})`).join(', ')}`);
  if (at.tick !== run.tick) return none(run, `the node run ended at tick ${run.tick}; this session is at tick ${at.tick}`);
  if (at.wasmSha !== run.wasm_sha256) {
    return at.hash === run.state_hash
      ? { state: 'other-wasm', run, reason: `same state hash at tick ${run.tick}, but the node ran wasm ${run.wasm_sha256.slice(0, 12)}… and this page runs ${at.wasmSha.slice(0, 12)}…` }
      : none(run, `no node run for this build yet: the recorded ${run.package.name}@${run.package.version} run is for wasm ${run.wasm_sha256.slice(0, 12)}…, this page runs ${at.wasmSha.slice(0, 12)}…`);
  }
  return at.hash === run.state_hash
    ? { state: 'match', run, reason: '' }
    : { state: 'mismatch', run, reason: `tick ${run.tick}: page ${at.hash.slice(0, 16)}…, node ${run.state_hash.slice(0, 16)}…` };
}
