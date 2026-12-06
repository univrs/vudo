// Headless-oracle fixture for the God's Eye page (RFC 0003 I10: an
// independent run reproduces the authoritative state hash). Pure data and
// functions: no DOM, no Node, so the page and run.mjs share it.
//
// oracle.json is written by `node demos/godseye/run.mjs --write-oracle` and
// checked by every plain run: the runner recomputes each hash headless and
// fails if the committed fixture differs. It holds, for one orrery.wasm:
//   sessions.scripted  the normative scripted session (scripts.js
//                      orreryScript(0), dol spirit_orrery.rs script(0)):
//                      the state hash at every tick, 1 to 739.
//   sessions.idle      init, then ticks with no authoritative input (what a
//                      live page reaches while nobody walks): every tick
//                      from 1 to 600.
// Every tick, because a page frame may commit up to 4 ticks and only the
// last one is observed: sparse fixture ticks could be skipped forever.
//   presentation       the scripted session's final hash with no camera
//                      input or inspector calls, and with each look variant
//                      (set_focus, inspect, wheel, God view, drags): all equal.

/** VCIL kernel-input log layout (spirits/runtime README). */
export const VCIL = Object.freeze({ MAGIC: 'VCIL', HEADER: 48, RECORD: 32 });

/**
 * @typedef {{hashes: string[], session: string, first_tick: number, last_tick: number}} OracleSession
 *   hashes[i] is the state hash at tick first_tick + i.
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
 * True when no record after the genesis tick carries a command (kind 0 =
 * none): the session so far had no authoritative input, so its hash at a
 * tick must equal the idle oracle's.
 * @param {Uint8Array} log
 */
export function vcilIdle(log) {
  const n = vcilCount(log);
  const dv = new DataView(log.buffer, log.byteOffset, log.byteLength);
  for (let i = 0; i < n; i++) {
    const at = VCIL.HEADER + VCIL.RECORD * i;
    if (dv.getBigUint64(at, true) >= 2n && dv.getUint16(at + 8, true) !== 0) return false;
  }
  return true;
}

/**
 * Compares a reached (tick, hash) with the fixture.
 * @param {Oracle} oracle
 * @param {{session: 'scripted'|'live', tick: number, hash: string, vcil?: Uint8Array|null, wasmSha?: string}} at
 *   session 'scripted' = the page is playing the oracle's scripted session;
 *   'live' = anything else, compared with the idle oracle while the VCIL log
 *   shows no authoritative input.
 * @returns {Verdict}
 */
export function oracleVerdict(oracle, at) {
  const none = (/** @type {string} */ session, /** @type {string} */ reason) => ({ state: /** @type {const} */ ('none'), session, tick: at.tick, expected: null, reason });
  if (at.wasmSha && at.wasmSha !== oracle.wasm_sha256) return none('-', 'the fixture is for another orrery.wasm');
  let name = 'scripted';
  if (at.session === 'live') {
    if (!at.vcil) return none('idle', 'no VCIL log to tell whether the session had input');
    if (!vcilIdle(at.vcil)) return none('idle', 'authoritative input (WASD) since genesis: the headless oracle has no record of this session');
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
