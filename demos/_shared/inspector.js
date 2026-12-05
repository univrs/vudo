// InspectorFrame v1 (RFC 0003 P5, presentation-only export `inspect()` /
// `inspect_ptr()`): parsing plus the integer-first camera-relative math the
// overlays, inspector and runners share. Pure: no DOM, no Node built-ins.
//
// Layout (little-endian), from the orrery export contract:
//   header 64 B: magic "VINS"@0, version u16=1@4, record_size u16=80@6,
//     count u32@8, reserved@12, tick u64@16, camera_sector i64[3]@24,
//     camera_local i32[3]@48 (Q16.16), reserved@60
//   record 80 B: index u32@0, generation u32@4, parent_index u32@8
//     (0xFFFFFFFF = root), kind u32@12, sector i64[3]@16, local i32[3]@40
//     (Q16.16), scale i32@52 (Q16.16), rot i32[4]@56 (xyzw, Q2.30),
//     flags u32@72, reserved@76
//
// Precision rule (RFC 0003 §12.2): a position is (i64 sector, Q16.16 local)
// with 1024 m sectors. Differences are taken in integers first (BigInt for
// the sector, so i64 never loses bits) and only the small result becomes a
// float. That keeps the overlays jitter-free at 1e9 m and beyond.

export const INSPECTOR = Object.freeze({
  MAGIC: 0x534e4956, // "VINS" little-endian
  VERSION: 1,
  HEADER: 64,
  RECORD: 80,
  ROOT: 0xffffffff,
});

/** Sector edge (m) and fixed-point scales. */
export const SECTOR_M = 1024;
export const Q16 = 65536;
export const Q30 = 1 << 30;

/** Kind codes (may grow; unknown kinds keep their number). */
export const KINDS = Object.freeze({ 1: 'star', 2: 'planet', 3: 'moon', 4: 'asteroid', 5: 'avatar', 6: 'ground', 7: 'frame' });
/** Kinds that are hierarchy only (orbit pivots, tilts): never drawn as markers. */
export const INVISIBLE_KINDS = new Set([7]);
/** @param {number} k */
export const kindName = (k) => KINDS[/** @type {1} */ (k)] ?? `kind ${k}`;

/**
 * @typedef {{sector: bigint[], local: number[]}} WorldPos local is raw Q16.16 i32
 * @typedef {{
 *   index:number, generation:number, parent:number, kind:number,
 *   pos: WorldPos, scale:number, rot:number[], rotRaw:number[], flags:number,
 * }} InspectorRecord  scale in metres (Q16.16 decoded), rot xyzw decoded from Q2.30
 * @typedef {{tick: bigint, camera: WorldPos, records: InspectorRecord[], byKey: Map<string, InspectorRecord>}} InspectorFrame
 */

/** Map key for an entity id. @param {number} index @param {number} generation */
export const entityKey = (index, generation) => `${index >>> 0}:${generation >>> 0}`;

/**
 * Parses and validates an InspectorFrame v1. Throws on any structural
 * problem (magic, version, record size, length, reserved bytes): a page
 * shows the error instead of drawing made-up data.
 * @param {Uint8Array} b
 * @returns {InspectorFrame}
 */
export function parseInspectorFrame(b) {
  const I = INSPECTOR;
  if (b.length < I.HEADER) throw new Error(`InspectorFrame: ${b.length} B < 64 B header`);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0, true) !== I.MAGIC) throw new Error('InspectorFrame: bad magic (want "VINS")');
  if (dv.getUint16(4, true) !== I.VERSION) throw new Error(`InspectorFrame: version ${dv.getUint16(4, true)} (want 1)`);
  const rs = dv.getUint16(6, true);
  if (rs !== I.RECORD) throw new Error(`InspectorFrame: record_size ${rs} (want 80)`);
  const count = dv.getUint32(8, true);
  if (b.length !== I.HEADER + count * I.RECORD) throw new Error(`InspectorFrame: length ${b.length} != 64 + 80 x ${count}`);
  const camera = { sector: [0, 1, 2].map((k) => dv.getBigInt64(24 + 8 * k, true)), local: [0, 1, 2].map((k) => dv.getInt32(48 + 4 * k, true)) };
  /** @type {InspectorRecord[]} */
  const records = new Array(count);
  const byKey = new Map();
  for (let i = 0; i < count; i++) {
    const at = I.HEADER + i * I.RECORD;
    const rotRaw = [0, 1, 2, 3].map((k) => dv.getInt32(at + 56 + 4 * k, true));
    const r = {
      index: dv.getUint32(at, true),
      generation: dv.getUint32(at + 4, true),
      parent: dv.getUint32(at + 8, true),
      kind: dv.getUint32(at + 12, true),
      pos: { sector: [0, 1, 2].map((k) => dv.getBigInt64(at + 16 + 8 * k, true)), local: [0, 1, 2].map((k) => dv.getInt32(at + 40 + 4 * k, true)) },
      scale: dv.getInt32(at + 52, true) / Q16,
      rotRaw,
      rot: rotRaw.map((v) => v / Q30),
      flags: dv.getUint32(at + 72, true),
    };
    records[i] = r;
    byKey.set(entityKey(r.index, r.generation), r);
  }
  return { tick: dv.getBigUint64(16, true), camera, records, byKey };
}

/**
 * a - b in metres, integer first: (Δsector · 1024 · 65536 + Δlocal) as an
 * exact BigInt, then one conversion to float64.
 * @param {WorldPos} a @param {WorldPos} b @returns {number[]}
 */
export function deltaM(a, b) {
  const out = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const q = (a.sector[k] - b.sector[k]) * 67108864n + BigInt(a.local[k] - b.local[k]);
    out[k] = Number(q) / Q16;
  }
  return out;
}

/**
 * Position relative to a sector origin (the RenderPacket's camera_sector),
 * in metres: the same frame the renderer's item translations use.
 * @param {WorldPos} p @param {bigint[]} sector
 */
export function relToSector(p, sector) {
  const out = [0, 0, 0];
  for (let k = 0; k < 3; k++) out[k] = Number(p.sector[k] - sector[k]) * SECTOR_M + p.local[k] / Q16;
  return out;
}

/** Global metres as a float (for display only: loses bits past 2^53 m). @param {WorldPos} p */
export const globalM = (p) => p.sector.map((s, k) => Number(s) * SECTOR_M + p.local[k] / Q16);

/**
 * Parent chain from `rec` up to the root (rec first). Stops on a cycle or a
 * missing parent; `broken` says why.
 * @param {InspectorFrame} f @param {InspectorRecord} rec
 */
export function parentChain(f, rec) {
  const byIndex = indexMap(f);
  const chain = [rec];
  const seen = new Set([rec.index]);
  let cur = rec;
  /** @type {string|null} */
  let broken = null;
  while (cur.parent !== INSPECTOR.ROOT) {
    const p = byIndex.get(cur.parent);
    if (!p) { broken = `parent ${cur.parent} missing`; break; }
    if (seen.has(p.index)) { broken = 'cycle'; break; }
    seen.add(p.index);
    chain.push(p);
    cur = p;
  }
  return { chain, broken };
}

/** @type {WeakMap<InspectorFrame, Map<number, InspectorRecord>>} */
const INDEX = new WeakMap();
/** index -> record (latest generation wins). @param {InspectorFrame} f */
export function indexMap(f) {
  let m = INDEX.get(f);
  if (!m) {
    m = new Map();
    for (const r of f.records) m.set(r.index, r);
    INDEX.set(f, m);
  }
  return m;
}

/** "Q16.16" i32 -> metres string. @param {number} q */
export const q16 = (q) => (q / Q16).toFixed(5);

/**
 * Compact metres, e.g. 1.23 km, 4.56e8 m (1.52 AU-free; plain SI).
 * @param {number} m
 */
export function fmtM(m) {
  const a = Math.abs(m);
  if (a < 0.01) return `${(m * 1000).toPrecision(2)} mm`;
  if (a < 1) return `${(m * 100).toFixed(1)} cm`;
  if (a < 1e3) return `${m.toFixed(a < 10 ? 2 : 1)} m`;
  if (a < 1e6) return `${(m / 1e3).toFixed(a < 1e4 ? 2 : 1)} km`;
  if (a < 1e9) return `${(m / 1e6).toFixed(a < 1e7 ? 2 : 1)} Mm`;
  return `${(m / 1e9).toFixed(2)} Gm`;
}

/**
 * The frame the renderer draws between two committed ticks: positions of
 * `cur` interpolated from `prev` (tick - 1) with the RenderPacket's
 * interpolation alpha, as the guest does for its items. Integer first: the
 * Q16.16 delta is exact, only `round(delta * alpha)` is a float step, and
 * the result is renormalized into (sector, local in [-512, 512) m). Without
 * a `prev` at tick - 1 (or for a record new in `cur`) `cur` is returned as
 * is. Rotation and scale stay at `cur` (overlays use only positions).
 * @param {InspectorFrame|null} prev @param {InspectorFrame} cur @param {number} alpha
 * @returns {InspectorFrame}
 */
export function interpolateFrame(prev, cur, alpha) {
  if (!prev || prev.tick + 1n !== cur.tick || !(alpha >= 0 && alpha < 1)) return cur;
  const EDGE = 67108864n, HALF = 33554432n; // 1024 m and 512 m in Q16.16
  const records = cur.records.map((r) => {
    const p = prev.byKey.get(entityKey(r.index, r.generation));
    if (!p) return r;
    const sector = [0n, 0n, 0n], local = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const a = p.pos.sector[k] * EDGE + BigInt(p.pos.local[k]);
      const d = r.pos.sector[k] * EDGE + BigInt(r.pos.local[k]) - a;
      const raw = a + BigInt(Math.round(Number(d) * alpha));
      const s = raw + HALF >= 0n ? (raw + HALF) / EDGE : -((-(raw + HALF) + EDGE - 1n) / EDGE);
      sector[k] = s;
      local[k] = Number(raw - s * EDGE);
    }
    return { ...r, pos: { sector, local } };
  });
  const byKey = new Map();
  for (const r of records) byKey.set(entityKey(r.index, r.generation), r);
  return { tick: cur.tick, camera: cur.camera, records, byKey };
}
