// Profile B overlays for world Spirits (RFC 0003 P5): what the host draws
// on top of the GPU canvas from the guest's InspectorFrame and the
// RenderPacket camera. Presentation only: nothing here reaches the guest.
//
//   sector grid    horizontal grid through an anchor entity; the step
//                  adapts to zoom (1024 m x 2^k sectors, or 1024 m / 2^k
//                  inside a sector); lines carry their i64 sector index
//   orbit trails   per-entity ring buffer of past positions relative to the
//                  parent (so a moon's trail follows its planet)
//   markers/labels kind-coloured, decluttered by priority
//   selection      gold corner brackets + rim (the renderer adds the rim)
//   scale bar      metres per pixel at the anchor's depth
//   minimap        top-down inset, log radius around the root entity
//
// Camera-relative math (§12.2): an InspectorFrame position minus the
// packet's camera_sector is taken in BigInt, then converted once to a
// float64 (relToSector). The same frame the renderer's item translations
// use, so markers sit exactly on the geometry. Projection uses the packet's
// own view and projection matrices.
//
// Split into pure math (exported, tested by godseye/run.mjs) and the
// `Overlay` class, which needs a CanvasRenderingContext2D.

import { relToSector, deltaM, kindName, fmtM, entityKey, indexMap, INSPECTOR, INVISIBLE_KINDS, SECTOR_M, Q16 } from './inspector.js';

/** Kind styling: colour, label priority (higher wins), marker radius. */
export const KIND_STYLE = Object.freeze({
  1: { color: '#f4d77c', pri: 6, dot: 4 },
  2: { color: '#9fd0e6', pri: 5, dot: 3 },
  3: { color: '#d4cab0', pri: 3, dot: 2.2 },
  4: { color: '#9a907a', pri: 0, dot: 1.1 },
  5: { color: '#e8c25a', pri: 4, dot: 3 },
  6: { color: '#5fb3a6', pri: 2, dot: 2.5 },
  7: { color: '#6b6353', pri: -1, dot: 1 },
});
/** @param {number} k */
export const kindStyle = (k) => KIND_STYLE[/** @type {1} */ (k)] ?? { color: '#c8b8e8', pri: 1, dot: 2 };

/** Column-major 4x4 product in float64. @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
export function mul4d(a, b) {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

/**
 * @typedef {{vp: Float64Array, eye: number[], fwd: number[], focal: number, W: number, H: number, sector: bigint[]}} OverlayCamera
 */

/**
 * The packet's camera for a W x H (CSS px) overlay.
 * @param {import('./gpu-common.js').Packet} p @param {number} W @param {number} H
 * @returns {OverlayCamera}
 */
export function overlayCamera(p, W, H) {
  const v = p.view;
  // eye = -R^T t for a rigid view matrix
  const t = [v[12], v[13], v[14]];
  const eye = [0, 1, 2].map((k) => -(v[4 * k] * t[0] + v[4 * k + 1] * t[1] + v[4 * k + 2] * t[2]));
  return { vp: mul4d(p.projection, v), eye, fwd: [-v[2], -v[6], -v[10]], focal: (p.projection[5] * H) / 2, W, H, sector: p.cameraSector };
}

/** Clip coordinates of a camera-sector-relative point. @param {OverlayCamera} c @param {number[]} r */
export function toClip(c, r) {
  const m = c.vp;
  return [0, 1, 2, 3].map((k) => m[k] * r[0] + m[4 + k] * r[1] + m[8 + k] * r[2] + m[12 + k]);
}

/** Screen position (CSS px) and view depth w, or null behind the camera. @param {OverlayCamera} c @param {number[]} r */
export function project(c, r) {
  const q = toClip(c, r);
  if (q[3] <= 1e-9) return null;
  return { x: (q[0] / q[3] * 0.5 + 0.5) * c.W, y: (0.5 - q[1] / q[3] * 0.5) * c.H, w: q[3] };
}

/**
 * Grid step for `mpp` metres per pixel and a target spacing in px: a
 * power-of-two number of sectors at or above one sector, or 1024 / 2^k m
 * inside one (never below 1/64 m).
 * @param {number} mpp @param {number} [px]
 * @returns {{step: number, sectors: bigint}} sectors = 0n below one sector
 */
export function gridStep(mpp, px = 90) {
  const want = mpp * px;
  if (want >= SECTOR_M) {
    const k = Math.min(60, Math.ceil(Math.log2(want / SECTOR_M)));
    const sectors = 1n << BigInt(Math.max(0, k));
    return { step: Number(sectors) * SECTOR_M, sectors };
  }
  const k = Math.min(16, Math.max(0, Math.floor(Math.log2(SECTOR_M / Math.max(want, 1e-9)))));
  return { step: SECTOR_M / 2 ** k, sectors: 0n };
}

/** floor(a / b) for BigInt (b > 0). @param {bigint} a @param {bigint} b */
export const floorDiv = (a, b) => (a >= 0n ? a / b : -((-a + b - 1n) / b));

/**
 * Nice scale-bar length (1, 2 or 5 x 10^k m) no longer than `maxPx`.
 * @param {number} mpp @param {number} [maxPx]
 */
export function scaleBar(mpp, maxPx = 150) {
  const max = mpp * maxPx;
  const e = Math.floor(Math.log10(max));
  let m = 10 ** e;
  for (const f of [5, 2, 1]) if (f * 10 ** e <= max) { m = f * 10 ** e; break; }
  return { metres: m, px: m / mpp };
}

/** Eye distance (m) within which positions are expected true to scale. */
export const NEAR_M = 4096;

/**
 * f32 error budget for the visible entities: the worst on-screen error, in
 * px, of the camera-relative float coordinates the GPU gets, next to what a
 * naive global float32 position would cost. 2^-24 is f32's relative
 * rounding bound.
 * @param {OverlayCamera} c @param {import('./inspector.js').InspectorFrame} f
 */
export function precisionBudget(c, f) {
  let rel = 0, naive = 0, relM = 0, naiveM = 0, n = 0, near = 0, nearM = 0;
  for (const r of f.records) {
    if (INVISIBLE_KINDS.has(r.kind)) continue;
    const q = relToSector(r.pos, c.sector);
    const s = project(c, q);
    if (!s || s.x < 0 || s.y < 0 || s.x > c.W || s.y > c.H) continue;
    n++;
    const pxPerM = c.focal / s.w;
    const a = Math.hypot(q[0], q[1], q[2]) * 2 ** -24;
    const g = Math.hypot(...r.pos.sector.map((v, k) => Number(v) * SECTOR_M + r.pos.local[k] / Q16)) * 2 ** -24;
    if (a * pxPerM > rel) { rel = a * pxPerM; relM = a; }
    if (g * pxPerM > naive) { naive = g * pxPerM; naiveM = g; }
    // Within NEAR_M of the eye a guest can draw true to scale (the orrery
    // does, with f32 error < 1 mm); farther bodies may be distance-compressed,
    // which keeps only their direction, so only the px error applies there.
    if (Math.hypot(q[0] - c.eye[0], q[1] - c.eye[1], q[2] - c.eye[2]) <= NEAR_M) { near++; nearM = Math.max(nearM, a); }
  }
  return { relPx: rel, relM, naivePx: naive, naiveM, held: rel < 0.5, visible: n, near, nearM };
}

/** Per-entity ring buffer of past positions relative to the parent. */
export class Trails {
  /** @param {{max?: number, kinds?: number[]}} [opts] */
  constructor(opts = {}) {
    this.max = opts.max ?? 320;
    this.kinds = new Set(opts.kinds ?? [2, 3, 5]);
    /** @type {Map<string, {pts: Float64Array, head: number, n: number, parent: number}>} */
    this.buf = new Map();
    /** @type {bigint} */
    this.tick = -1n;
    /** Keys always tracked (e.g. the selection). @type {Set<string>} */
    this.extra = new Set();
  }

  clear() { this.buf.clear(); this.tick = -1n; }

  /** @param {import('./inspector.js').InspectorFrame} f */
  observe(f) {
    if (f.tick < this.tick) this.clear();
    if (f.tick === this.tick) return;
    this.tick = f.tick;
    const idx = indexMap(f);
    const zero = { sector: [0n, 0n, 0n], local: [0, 0, 0] };
    for (const r of f.records) {
      const key = entityKey(r.index, r.generation);
      if (!this.kinds.has(r.kind) && !this.extra.has(key)) continue;
      const parent = r.parent === INSPECTOR.ROOT ? null : idx.get(r.parent);
      const off = deltaM(r.pos, parent ? parent.pos : zero);
      let b = this.buf.get(key);
      if (!b || b.parent !== r.parent) this.buf.set(key, b = { pts: new Float64Array(this.max * 3), head: 0, n: 0, parent: r.parent });
      if (b.n) {
        const at = ((b.head - 1 + this.max) % this.max) * 3;
        const d = Math.hypot(off[0] - b.pts[at], off[1] - b.pts[at + 1], off[2] - b.pts[at + 2]);
        if (d < Math.max(Math.hypot(...off) * 0.012, r.scale * 0.5, 0.05)) continue;
      }
      b.pts.set(off, b.head * 3);
      b.head = (b.head + 1) % this.max;
      b.n = Math.min(b.n + 1, this.max);
    }
  }
}

/**
 * Screen discs of the bodies that are bigger than 6 px (centre, radius in
 * px, view depth, radius in metres).
 * @param {OverlayCamera} c @param {import('./inspector.js').InspectorFrame} f
 */
export function bodyDiscs(c, f) {
  const out = [];
  for (const r of f.records) {
    if (r.kind === 6 || INVISIBLE_KINDS.has(r.kind)) continue; // the ground patch is a plane, not a disc
    const s = project(c, relToSector(r.pos, c.sector));
    if (!s) continue;
    const pr = (r.scale * c.focal) / s.w;
    if (pr > 6) out.push({ x: s.x, y: s.y, r: pr, w: s.w, m: r.scale });
  }
  return out;
}

/**
 * The anchor for the grid and scale bar: the selection when it is near
 * the screen centre, else the entity nearest the centre (not asteroids),
 * else the first root.
 * @param {OverlayCamera} c @param {import('./inspector.js').InspectorFrame} f @param {string|null} sel
 */
export function pickAnchor(c, f, sel) {
  if (sel && f.byKey.has(sel)) {
    const r = /** @type {import('./inspector.js').InspectorRecord} */ (f.byKey.get(sel));
    const s = project(c, relToSector(r.pos, c.sector));
    if (s && Math.abs(s.x - c.W / 2) < c.W * 0.25 && Math.abs(s.y - c.H / 2) < c.H * 0.25) return r;
  }
  let best = null, bd = Infinity;
  for (const r of f.records) {
    if (r.kind === 4 || INVISIBLE_KINDS.has(r.kind)) continue;
    const s = project(c, relToSector(r.pos, c.sector));
    if (!s) continue;
    const d = Math.hypot(s.x - c.W / 2, s.y - c.H / 2) + (s.x < 0 || s.y < 0 || s.x > c.W || s.y > c.H ? 1e6 : 0);
    if (d < bd) { bd = d; best = r; }
  }
  return best ?? f.records.find((r) => r.kind === 1) ?? f.records.find((r) => r.parent === INSPECTOR.ROOT) ?? f.records[0] ?? null;
}

/**
 * @typedef {{grid?: boolean, trails?: boolean, labels?: boolean, scale?: boolean, minimap?: boolean}} Show
 * @typedef {{key: string, x: number, y: number, r: number}} ScreenHit
 */

export class Overlay {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    /** @type {ScreenHit[]} */
    this.hits = [];
    /** @type {{x:number, y:number, w:number, h:number}|null} */
    this.minimapRect = null;
    /** @type {{x:number, y:number, r:number, w:number, m:number}[]} bodies bigger than 6 px on screen */
    this.discs = [];
    this.stats = { anchor: '', mpp: 0, gridStep: 0, gridSectors: 0n, precision: /** @type {ReturnType<typeof precisionBudget>|null} */ (null), visible: 0 };
  }

  /** Sizes the canvas to its CSS box x DPR. */
  fit() {
    const r = this.canvas.getBoundingClientRect();
    const d = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * d)), h = Math.max(1, Math.round(r.height * d));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.ctx.setTransform(d, 0, 0, d, 0, 0);
    return { W: r.width, H: r.height };
  }

  clear() {
    const { W, H } = this.fit();
    this.ctx.clearRect(0, 0, W, H);
    this.hits = [];
  }

  /**
   * @param {{packet: import('./gpu-common.js').Packet, frame: import('./inspector.js').InspectorFrame,
   *   trails: Trails, selected: string|null, hover: string|null, show: Show}} s
   */
  draw(s) {
    const { W, H } = this.fit();
    const ctx = this.ctx;
    ctx.clearRect(0, 0, W, H);
    const c = overlayCamera(s.packet, W, H);
    const f = s.frame;
    const anchor = pickAnchor(c, f, s.selected);
    const show = { grid: true, trails: true, labels: true, scale: true, minimap: true, ...s.show };
    this.discs = bodyDiscs(c, f);
    let mpp = 1;
    if (anchor) {
      const ap = project(c, relToSector(anchor.pos, c.sector));
      mpp = ap ? ap.w / c.focal : 1;
      if (show.grid && ap) this.drawGrid(c, anchor, mpp);
    }
    if (show.trails) this.drawTrails(c, f, s.trails, s.selected);
    this.drawMarkers(c, f, s.selected, s.hover, show.labels);
    if (show.scale && anchor) this.drawScale(c, mpp, anchor);
    if (show.minimap) this.drawMinimap(c, f, s.selected);
    this.stats.anchor = anchor ? `${kindName(anchor.kind)} ${anchor.index}` : '-';
    this.stats.mpp = mpp;
    this.stats.precision = precisionBudget(c, f);
  }

  /**
   * True if screen point (x, y) at view depth w lies behind a body's disc:
   * the 2D overlay's stand-in for a depth test, so grid lines and trails
   * do not cross in front of a planet.
   * @param {number} x @param {number} y @param {number} w
   */
  hidden(x, y, w) {
    for (const d of this.discs) if (w > d.w - d.m * 0.5 && Math.hypot(x - d.x, y - d.y) < d.r) return true;
    return false;
  }

  /** Nearest entity under (x, y) CSS px, or null. @param {number} x @param {number} y */
  pick(x, y) {
    let best = null, bd = Infinity;
    for (const h of this.hits) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d <= Math.max(h.r, 9) && d < bd) { bd = d; best = h.key; }
    }
    return best;
  }

  /** Segment a-b (camera-relative) clipped to w > eps, in screen px. @param {OverlayCamera} c @param {number[]} a @param {number[]} b */
  seg(c, a, b) {
    let qa = toClip(c, a), qb = toClip(c, b);
    const eps = 1e-6;
    if (qa[3] <= eps && qb[3] <= eps) return null;
    const lerp = (/** @type {number[]} */ p, /** @type {number[]} */ q, /** @type {number} */ t) => p.map((v, i) => v + (q[i] - v) * t);
    if (qa[3] <= eps) qa = lerp(qa, qb, (eps - qa[3]) / (qb[3] - qa[3]));
    else if (qb[3] <= eps) qb = lerp(qb, qa, (eps - qb[3]) / (qa[3] - qb[3]));
    const sx = (/** @type {number[]} */ q) => (q[0] / q[3] * 0.5 + 0.5) * c.W, sy = (/** @type {number[]} */ q) => (0.5 - q[1] / q[3] * 0.5) * c.H;
    return [sx(qa), sy(qa), sx(qb), sy(qb)];
  }

  /** @param {OverlayCamera} c @param {import('./inspector.js').InspectorRecord} anchor @param {number} mpp */
  drawGrid(c, anchor, mpp) {
    const ctx = this.ctx;
    const g = gridStep(mpp);
    this.stats.gridStep = g.step;
    this.stats.gridSectors = g.sectors;
    const N = 12;
    const ar = relToSector(anchor.pos, c.sector);
    const y0 = ar[1];
    /** line k (k = -N..N) on axis `ax` (0 = x, 2 = z): rel coordinate and label */
    const line = (/** @type {number} */ ax, /** @type {number} */ k) => {
      const sx = anchor.pos.sector[ax];
      if (g.sectors > 0n) {
        const S = (floorDiv(sx, g.sectors) + BigInt(k)) * g.sectors;
        return { v: Number(S - c.sector[ax]) * SECTOR_M - SECTOR_M / 2, label: `${'xyz'[ax]} ${S}`, major: floorDiv(S, g.sectors) % 4n === 0n };
      }
      const a = anchor.pos.local[ax] / Q16 + SECTOR_M / 2;
      const j = Math.floor(a / g.step) + k;
      const m = j * g.step;
      const boundary = ((m % SECTOR_M) + SECTOR_M) % SECTOR_M === 0;
      const S = sx + BigInt(Math.floor(m / SECTOR_M));
      const loc = (((m % SECTOR_M) + SECTOR_M) % SECTOR_M) - SECTOR_M / 2;
      return { v: Number(sx - c.sector[ax]) * SECTOR_M - SECTOR_M / 2 + m, label: boundary ? `${'xyz'[ax]} ${S}` : `${'xyz'[ax]} ${S} ${loc >= 0 ? '+' : ''}${+loc.toFixed(3)} m`, major: boundary };
    };
    const xs = Array.from({ length: 2 * N + 1 }, (_, i) => line(0, i - N));
    const zs = Array.from({ length: 2 * N + 1 }, (_, i) => line(2, i - N));
    const [x0, x1, z0, z1] = [xs[0].v, xs[2 * N].v, zs[0].v, zs[2 * N].v];
    const span = Math.max(x1 - x0, z1 - z0) / 2;
    ctx.save();
    ctx.lineWidth = 1;
    const PIECES = 12;
    /** @param {number[]} a @param {number[]} b @param {boolean} major */
    const strokeLine = (a, b, major) => {
      for (let i = 0; i < PIECES; i++) {
        const t0 = i / PIECES, t1 = (i + 1) / PIECES;
        const p = a.map((v, k) => v + (b[k] - v) * t0), q = a.map((v, k) => v + (b[k] - v) * t1);
        const mid = p.map((v, k) => (v + q[k]) / 2);
        const fade = Math.max(0, 1 - Math.hypot(mid[0] - ar[0], mid[2] - ar[2]) / span);
        const s = this.seg(c, p, q);
        if (!s || fade <= 0) continue;
        const mw = toClip(c, mid)[3];
        if (this.hidden((s[0] + s[2]) / 2, (s[1] + s[3]) / 2, mw)) continue;
        ctx.strokeStyle = `rgba(232, 194, 90, ${(major ? 0.42 : 0.2) * fade})`;
        ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(s[2], s[3]); ctx.stroke();
      }
    };
    for (const l of xs) strokeLine([l.v, y0, z0], [l.v, y0, z1], l.major);
    for (const l of zs) strokeLine([x0, y0, l.v], [x1, y0, l.v], l.major);
    // Labels along the rows through the anchor, skipping crowded ones.
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.textAlign = 'center';
    let lastX = -1e9, lastY = -1e9;
    for (const [i, l] of xs.entries()) {
      if (Math.abs(i - N) > 6) continue;
      const s = project(c, [l.v, y0, ar[2]]);
      if (!s || s.x < 0 || s.x > c.W || s.y < 0 || s.y > c.H || Math.hypot(s.x - lastX, s.y - lastY) < Math.max(70, ctx.measureText(l.label).width + 14) || this.hidden(s.x, s.y, s.w)) continue;
      lastX = s.x; lastY = s.y;
      ctx.fillStyle = `rgba(232, 194, 90, ${l.major ? 0.75 : 0.5})`;
      ctx.fillText(l.label, s.x, s.y + 12);
    }
    lastX = -1e9; lastY = -1e9;
    ctx.textAlign = 'left';
    for (const [i, l] of zs.entries()) {
      if (Math.abs(i - N) > 6) continue;
      const s = project(c, [ar[0], y0, l.v]);
      if (!s || s.x < 0 || s.x > c.W || s.y < 0 || s.y > c.H || Math.hypot(s.x - lastX, s.y - lastY) < Math.max(70, ctx.measureText(l.label).width + 14) || this.hidden(s.x, s.y, s.w)) continue;
      lastX = s.x; lastY = s.y;
      ctx.fillStyle = `rgba(95, 179, 166, ${l.major ? 0.8 : 0.55})`;
      ctx.fillText(l.label, s.x + 4, s.y - 4);
    }
    ctx.restore();
  }

  /** @param {OverlayCamera} c @param {import('./inspector.js').InspectorFrame} f @param {Trails} tr @param {string|null} sel */
  drawTrails(c, f, tr, sel) {
    const ctx = this.ctx;
    const idx = indexMap(f);
    ctx.save();
    ctx.lineCap = 'round';
    for (const [key, b] of tr.buf) {
      const rec = f.byKey.get(key);
      if (!rec || b.n < 2) continue;
      const parent = b.parent === INSPECTOR.ROOT ? null : idx.get(b.parent);
      const base = parent ? relToSector(parent.pos, c.sector) : relToSector({ sector: [0n, 0n, 0n], local: [0, 0, 0] }, c.sector);
      const col = kindStyle(rec.kind).color;
      const strong = key === sel ? 1.6 : 1;
      let prev = null;
      for (let i = 0; i <= b.n; i++) {
        // oldest -> newest, then the live position
        const cur = i < b.n
          ? (() => { const at = ((b.head - b.n + i + tr.max) % tr.max) * 3; return [base[0] + b.pts[at], base[1] + b.pts[at + 1], base[2] + b.pts[at + 2]]; })()
          : relToSector(rec.pos, c.sector);
        if (prev) {
          const s = this.seg(c, prev, cur);
          if (s && !this.hidden((s[0] + s[2]) / 2, (s[1] + s[3]) / 2, (toClip(c, prev)[3] + toClip(c, cur)[3]) / 2)) {
            ctx.globalAlpha = Math.min(1, (0.06 + 0.5 * (i / b.n) ** 1.5) * strong);
            ctx.strokeStyle = col;
            ctx.lineWidth = key === sel ? 1.8 : 1.1;
            ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(s[2], s[3]); ctx.stroke();
          }
        }
        prev = cur;
      }
    }
    ctx.restore();
  }

  /** @param {OverlayCamera} c @param {import('./inspector.js').InspectorFrame} f @param {string|null} sel @param {string|null} hover @param {boolean} labels */
  drawMarkers(c, f, sel, hover, labels) {
    const ctx = this.ctx;
    this.hits = [];
    /** @type {{x:number, y:number, r:number, rec: import('./inspector.js').InspectorRecord, key:string, w:number}[]} */
    const vis = [];
    ctx.save();
    // Asteroid dust in one path.
    ctx.fillStyle = 'rgba(190, 176, 150, 0.55)';
    ctx.beginPath();
    for (const r of f.records) {
      if (INVISIBLE_KINDS.has(r.kind)) continue;
      const s = project(c, relToSector(r.pos, c.sector));
      if (!s || s.x < -20 || s.y < -20 || s.x > c.W + 20 || s.y > c.H + 20) continue;
      const pr = (r.scale * c.focal) / s.w;
      const key = entityKey(r.index, r.generation);
      vis.push({ x: s.x, y: s.y, r: pr, rec: r, key, w: s.w });
      this.hits.push({ key, x: s.x, y: s.y, r: Math.max(pr, r.kind === 4 ? 4 : 8) });
      if (r.kind === 4 && pr < 1.5) { ctx.moveTo(s.x + 1, s.y); ctx.arc(s.x, s.y, 1, 0, Math.PI * 2); }
    }
    ctx.fill();
    this.stats.visible = vis.length;
    // Body markers: a ring when the body is sub-pixel-ish, nothing when it
    // is big on screen (the geometry speaks), always for the selection.
    for (const v of vis) {
      if (v.rec.kind === 4) continue;
      const st = kindStyle(v.rec.kind);
      if (v.r < 5) {
        ctx.fillStyle = st.color;
        ctx.globalAlpha = 0.95;
        ctx.beginPath(); ctx.arc(v.x, v.y, st.dot, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 0.35;
        ctx.strokeStyle = st.color;
        ctx.beginPath(); ctx.arc(v.x, v.y, st.dot + 3.5, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
    // Labels, decluttered by priority.
    if (labels) {
      ctx.font = '11px ui-monospace, Menlo, monospace';
      ctx.textBaseline = 'middle';
      /** @type {number[][]} */
      const boxes = [];
      const order = vis.filter((v) => v.rec.kind !== 4 || v.key === sel || v.key === hover)
        .sort((a, b) => (b.key === sel ? 99 : kindStyle(b.rec.kind).pri) - (a.key === sel ? 99 : kindStyle(a.rec.kind).pri) || a.w - b.w);
      for (const v of order) {
        const text = `${kindName(v.rec.kind)} ${v.rec.index}`;
        const sub = fmtM(v.w);
        const ox = Math.max(v.r, kindStyle(v.rec.kind).dot) + 8;
        const tw = Math.max(ctx.measureText(text).width, ctx.measureText(sub).width * 0.9);
        const box = [v.x + ox - 2, v.y - 12, v.x + ox + tw + 2, v.y + 12];
        if (v.key !== sel && boxes.some((b) => !(box[2] < b[0] || box[0] > b[2] || box[3] < b[1] || box[1] > b[3]))) continue;
        boxes.push(box);
        ctx.fillStyle = 'rgba(8, 8, 8, 0.55)';
        ctx.fillRect(box[0], box[1], box[2] - box[0], box[3] - box[1]);
        ctx.fillStyle = kindStyle(v.rec.kind).color;
        ctx.globalAlpha = v.key === sel || v.key === hover ? 1 : 0.85;
        ctx.fillText(text, v.x + ox, v.y - 5);
        ctx.font = '9.5px ui-monospace, Menlo, monospace';
        ctx.fillStyle = 'rgba(212, 202, 176, 0.7)';
        ctx.fillText(sub, v.x + ox, v.y + 6);
        ctx.font = '11px ui-monospace, Menlo, monospace';
        ctx.globalAlpha = 1;
      }
    }
    // Hover ring and selection brackets.
    for (const v of vis) {
      if (v.key !== sel && v.key !== hover) continue;
      const R = Math.max(v.r * 1.08, 10) + 5;
      ctx.strokeStyle = v.key === sel ? '#f4d77c' : 'rgba(243, 236, 216, 0.6)';
      ctx.lineWidth = v.key === sel ? 1.6 : 1;
      if (v.key === sel) {
        const L = Math.min(10, R * 0.6);
        for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
          ctx.beginPath();
          ctx.moveTo(v.x + sx * R, v.y + sy * (R - L));
          ctx.lineTo(v.x + sx * R, v.y + sy * R);
          ctx.lineTo(v.x + sx * (R - L), v.y + sy * R);
          ctx.stroke();
        }
      } else {
        ctx.beginPath(); ctx.arc(v.x, v.y, R, 0, Math.PI * 2); ctx.stroke();
      }
    }
    ctx.restore();
  }

  /** @param {OverlayCamera} c @param {number} mpp @param {import('./inspector.js').InspectorRecord} anchor */
  drawScale(c, mpp, anchor) {
    const ctx = this.ctx;
    const sb = scaleBar(mpp);
    const x = 18, y = c.H - 24;
    ctx.save();
    ctx.strokeStyle = '#e8c25a';
    ctx.fillStyle = '#f3ecd8';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x, y - 5); ctx.lineTo(x, y); ctx.lineTo(x + sb.px, y); ctx.lineTo(x + sb.px, y - 5);
    ctx.stroke();
    ctx.font = '11px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'bottom';
    ctx.fillText(fmtM(sb.metres), x, y - 7);
    ctx.fillStyle = 'rgba(212, 202, 176, 0.6)';
    ctx.font = '9.5px ui-monospace, Menlo, monospace';
    ctx.fillText(`at the depth of ${kindName(anchor.kind)} ${anchor.index} · ${fmtM(mpp)}/px`, x, y + 13);
    ctx.restore();
  }

  /** @param {OverlayCamera} c @param {import('./inspector.js').InspectorFrame} f @param {string|null} sel */
  drawMinimap(c, f, sel) {
    const ctx = this.ctx;
    const size = Math.min(200, Math.max(120, Math.min(c.W, c.H) * 0.3));
    const x0 = c.W - size - 14, y0 = c.H - size - 14;
    this.minimapRect = { x: x0, y: y0, w: size, h: size };
    const root = f.records.find((r) => r.kind === 1) ?? f.records.find((r) => r.parent === INSPECTOR.ROOT);
    if (!root) return;
    const cx = x0 + size / 2, cy = y0 + size / 2, R = size / 2 - 12;
    let rmax = 1;
    const pts = f.records.map((r) => { const d = deltaM(r.pos, root.pos); const h = Math.hypot(d[0], d[2]); rmax = Math.max(rmax, h); return { r, d, h }; });
    const camD = deltaM(f.camera, root.pos);
    rmax = Math.max(rmax, Math.hypot(camD[0], camD[2])) * 1.05;
    const L = (/** @type {number} */ h) => (Math.log10(1 + h / 1000) / Math.log10(1 + rmax / 1000)) * R;
    const at = (/** @type {number[]} */ d) => { const h = Math.hypot(d[0], d[2]); if (h === 0) return [cx, cy]; const k = L(h) / h; return [cx + d[0] * k, cy + d[2] * k]; };
    ctx.save();
    ctx.fillStyle = 'rgba(6, 7, 8, 0.9)';
    ctx.strokeStyle = 'rgba(232, 194, 90, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.rect(x0, y0, size, size); ctx.fill(); ctx.stroke();
    ctx.font = '9px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'middle';
    let lastLabel = -1e9;
    for (let e = 3; e <= 11; e++) {
      const h = 10 ** e;
      if (h > rmax) break;
      const rr = L(h);
      if (rr < 6) continue;
      ctx.strokeStyle = 'rgba(95, 179, 166, 0.22)';
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI * 2); ctx.stroke();
      if (rr - lastLabel < 22) continue;
      lastLabel = rr;
      ctx.fillStyle = 'rgba(95, 179, 166, 0.7)';
      ctx.textAlign = 'center';
      ctx.fillText(`10${String(e).split('').map((ch) => '⁰¹²³⁴⁵⁶⁷⁸⁹'[+ch]).join('')} m`, cx, cy + rr + 6);
    }
    ctx.textAlign = 'left';
    for (const { r, d } of pts) {
      if (INVISIBLE_KINDS.has(r.kind)) continue;
      const [px, py] = at(d);
      const st = kindStyle(r.kind);
      ctx.fillStyle = st.color;
      ctx.globalAlpha = r.kind === 4 ? 0.45 : 0.95;
      const rad = r.kind === 4 ? 0.7 : Math.min(st.dot, 3);
      ctx.beginPath(); ctx.arc(px, py, rad, 0, Math.PI * 2); ctx.fill();
      if (entityKey(r.index, r.generation) === sel) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = '#f4d77c';
        ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    // Camera: position and heading wedge.
    const [ex, ey] = at(camD);
    const ang = Math.atan2(c.fwd[2], c.fwd[0]);
    ctx.fillStyle = 'rgba(243, 236, 216, 0.85)';
    ctx.beginPath();
    ctx.moveTo(ex + Math.cos(ang) * 9, ey + Math.sin(ang) * 9);
    ctx.lineTo(ex + Math.cos(ang + 2.5) * 5, ey + Math.sin(ang + 2.5) * 5);
    ctx.lineTo(ex + Math.cos(ang - 2.5) * 5, ey + Math.sin(ang - 2.5) * 5);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = 'rgba(232, 194, 90, 0.8)';
    ctx.font = '9px Cinzel, serif';
    ctx.textBaseline = 'top';
    ctx.fillText('TOP-DOWN · LOG RADIUS', x0 + 7, y0 + 6);
    ctx.restore();
  }
}
