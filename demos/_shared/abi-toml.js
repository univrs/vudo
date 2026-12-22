// Parser for the small TOML subset used by worlds/abi/vudo-world-v1.toml:
// tables, arrays of tables, strings, integers and single-line arrays (the
// file header documents this subset). No dependency, browser and Node.

/**
 * @param {string} text
 * @returns {Record<string, any>}
 */
export function parseAbiToml(text) {
  /** @type {Record<string, any>} */
  const root = {};
  /** @type {Record<string, any>} */
  let cur = root;
  const walk = (/** @type {string[]} */ path) => {
    /** @type {any} */
    let t = root;
    for (const k of path) {
      if (Array.isArray(t)) t = t[t.length - 1];
      t[k] ??= {};
      t = t[k];
    }
    return t;
  };
  for (const raw of text.split('\n')) {
    const line = stripComment(raw).trim();
    if (!line) continue;
    let m;
    if ((m = /^\[\[([\w.]+)\]\]$/.exec(line))) {
      const path = m[1].split('.');
      const parent = walk(path.slice(0, -1));
      const key = /** @type {string} */ (path.at(-1));
      (parent[key] ??= []).push({});
      cur = parent[key][parent[key].length - 1];
    } else if ((m = /^\[([\w.]+)\]$/.exec(line))) {
      cur = walk(m[1].split('.'));
    } else if ((m = /^(\w+)\s*=\s*(.+)$/.exec(line))) {
      cur[m[1]] = value(m[2].trim());
    } else {
      throw new Error(`unsupported TOML line: ${raw}`);
    }
  }
  return root;
}

/** @param {string} s */
function stripComment(s) {
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '"' && s[i - 1] !== '\\') inStr = !inStr;
    else if (s[i] === '#' && !inStr) return s.slice(0, i);
  }
  return s;
}

/** @param {string} v @returns {any} */
function value(v) {
  if (v.startsWith('"')) return JSON.parse(v);
  if (v.startsWith('[')) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return splitTop(inner).map((x) => value(x.trim()));
  }
  if (/^-?\d+$/.test(v)) return Number(v);
  throw new Error(`unsupported TOML value: ${v}`);
}

/** Splits on commas outside strings. @param {string} s */
function splitTop(s) {
  const out = [];
  let inStr = false, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '"' && s[i - 1] !== '\\') inStr = !inStr;
    else if (s[i] === ',' && !inStr) { out.push(s.slice(start, i)); start = i + 1; }
  }
  if (s.slice(start).trim()) out.push(s.slice(start));
  return out;
}

/** `(param ...) ` or nothing. @param {string[]} params */
export function paramClause(params) {
  return params.length ? `(param ${params.join(' ')}) ` : '';
}

/**
 * The native harness guest (`tests/common/mod.rs::guest_wat`), byte for
 * byte: every vudo_world_v1 import, optional 2-page memory, one
 * `call_<name>` re-export per import, then `extra`.
 * @param {{name:string, params:string[], result:string}[]} functions
 * @param {boolean} withMemory @param {string} extra
 */
export function guestWat(functions, withMemory, extra) {
  let wat = '(module\n';
  for (const f of functions) {
    wat += `  (import "vudo_world_v1" "${f.name}" (func $${f.name} ${paramClause(f.params)}(result ${f.result})))\n`;
  }
  if (withMemory) wat += '  (memory (export "memory") 2)\n';
  for (const f of functions) {
    const gets = f.params.map((_, i) => `local.get ${i} `).join('');
    wat += `  (func (export "call_${f.name}") ${paramClause(f.params)}(result ${f.result}) ${gets}call $${f.name})\n`;
  }
  return wat + extra + ')\n';
}

/** a10 extra export, as in abi_conformance.rs. */
export const SCRIBBLE_EXTRA =
  '  (func (export "submit_and_scribble") (param i32 i32) (result i32) (local i32)\n' +
  '                 local.get 0 local.get 1 call $host_gpu_submit local.set 2\n' +
  '                 local.get 0 i32.const 170 local.get 1 memory.fill\n' +
  '                 local.get 2)\n';

/** a01 negative oracles: must not link. */
export const BAD_IMPORTS = Object.freeze({
  wrong_sig_gpu_destroy: '(import "vudo_world_v1" "host_gpu_destroy" (func (param i64) (result i32)))',
  wrong_sig_time_i32: '(import "vudo_world_v1" "host_time_monotonic_us" (func (result i32)))',
  removed_frame_reset: '(import "vudo_world_v1" "host_frame_reset" (func))',
  legacy_time_now: '(import "vudo_world_v1" "host_time_now" (func (result i64)))',
});

/**
 * Every guest the conformance runner needs, as name -> WAT.
 * @param {{name:string, params:string[], result:string}[]} functions
 * @returns {Record<string, string>}
 */
/**
 * Rule-check guests (RFC 0007, roadmap V3), verbatim from univrs-dol
 * worlds/host/native/tests/rule_check.rs: rules sorted by export name are
 * 0 a.holds, 1 b.violated, 2 c.traps, 3 d.bad_value. `vcil_record_event`
 * writes (kind, aux, subject) of each call to 64 + 12n and counts calls at
 * 0; `check(i)` returns host_rule_check(i). The nolog guest has no recorder.
 */
const RULE_CHECK_WATS = Object.freeze({
  rule_check: `(module
  (import "vudo_world_v1" "host_rule_check" (func $check (param i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "dol_rule.d.bad_value") (result i32) i32.const 7)
  (func (export "dol_rule.b.violated") (result i32) i32.const 0)
  (func (export "dol_rule.a.holds") (result i32) i32.const 1)
  (func (export "dol_rule.c.traps") (result i32) unreachable)
  (func (export "not_a_rule") (result i32) i32.const 1)
  (func (export "vcil_record_event")
        (param $k i32) (param $a i32) (param $s i32) (param i32 i32 i32) (result i32)
    (local $at i32)
    (local.set $at (i32.add (i32.const 64) (i32.mul (i32.load (i32.const 0)) (i32.const 12))))
    (i32.store (local.get $at) (local.get $k))
    (i32.store offset=4 (local.get $at) (local.get $a))
    (i32.store offset=8 (local.get $at) (local.get $s))
    (i32.store (i32.const 0) (i32.add (i32.load (i32.const 0)) (i32.const 1)))
    i32.const 0)
  (func (export "check") (param i32) (result i32) (call $check (local.get 0))))
`,
  rule_check_nolog: `(module
  (import "vudo_world_v1" "host_rule_check" (func $check (param i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "dol_rule.traps") (result i32) unreachable)
  (func (export "check") (param i32) (result i32) (call $check (local.get 0))))
`,
});

export function allGuestWats(functions) {
  /** @type {Record<string, string>} */
  const g = {
    guest: guestWat(functions, true, ''),
    guest_nomem: guestWat(functions, false, ''),
    guest_scribble: guestWat(functions, true, SCRIBBLE_EXTRA),
  };
  for (const f of functions) {
    g[`single_${f.name}`] = `(module (import "vudo_world_v1" "${f.name}" (func ${paramClause(f.params)}(result ${f.result}))))`;
  }
  for (const [k, imp] of Object.entries(BAD_IMPORTS)) g[`bad_${k}`] = `(module ${imp})`;
  Object.assign(g, RULE_CHECK_WATS);
  return g;
}
