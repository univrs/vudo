// Pure helpers shared by the WebGPU and WebGL2 backends (and tested by
// demos/cube/run.mjs under Node): record decoding for MeshDesc,
// TextureDesc, MaterialDesc and RenderPacket v1, TRS -> matrix math, and the
// lighting inputs. Every input is a host-owned copy that vudo-host.js has
// already validated, so nothing here re-validates.
//
// Conventions the ABI TOML leaves open, and what this renderer assumes
// (listed in demos/README.md as open ABI questions):
// * projection_matrix maps view-space depth to clip z in [0, 1] (WebGPU /
//   wgpu convention, RFC 0003 §14.3 names wgpu). The WebGL2 backend remaps
//   it to [-1, 1].
// * *_rgba8 colours are four bytes in memory order R, G, B, A (so the u32
//   value is R | G<<8 | B<<16 | A<<24), sRGB-encoded.
// * RenderLight.vector for a directional light is the direction the light
//   travels (glTF), so the surface-to-light vector is its negation.
// * Front faces are counter-clockwise (glTF); back faces are culled.
// * sceneUniforms/itemUniforms (P4) shade only the first directional light;
//   the P5 instanced pipeline below (frameUniforms) shades up to 4
//   directional and 16 point lights.

/** Byte offsets from `[world_v1.records]` in vudo-world-v1.toml. */
export const OFFSETS = Object.freeze({
  packet: { item_count: 8, light_count: 12, frame_id: 16, camera_sector: 24, view_matrix: 48, projection_matrix: 112, interpolation_alpha: 176, reserved: 180, size: 184 },
  item: { mesh: 0, material: 4, translation: 8, rotation: 20, scale: 36, size: 48 },
  light: { kind: 0, color_rgba8: 4, vector: 8, intensity: 20, range: 24, reserved: 28, size: 32 },
  mesh: { vertex_format: 8, vertex_count: 12, index_count: 16, size: 24 },
  texture: { width: 8, height: 12, format: 16, size: 24 },
  material: { base_color_texture: 8, base_color_rgba8: 12, metallic: 16, roughness: 17, alpha_mode: 18, size: 24 },
});
const O = OFFSETS;

/** @param {Uint8Array} b */
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
/** @param {DataView} dv @param {number} at @param {number} n */
const f32s = (dv, at, n) => Array.from({ length: n }, (_, i) => dv.getFloat32(at + 4 * i, true));

/** sRGB byte -> linear float. @param {number} c */
export const srgbToLinear = (c) => {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};

/** Four bytes R, G, B, A at `at` -> linear RGB + alpha. @param {Uint8Array} b @param {number} at */
export function rgba8(b, at) {
  return [srgbToLinear(b[at]), srgbToLinear(b[at + 1]), srgbToLinear(b[at + 2]), b[at + 3] / 255];
}

/**
 * MeshDesc v1 -> interleaved position, normal, uv (8 floats per vertex).
 * Format 1 (position only) gets a zero normal, which the shaders treat as
 * "use the flat face normal".
 * @param {Uint8Array} d
 */
export function decodeMesh(d) {
  const dv = view(d);
  const format = dv.getUint32(O.mesh.vertex_format, true);
  const vc = dv.getUint32(O.mesh.vertex_count, true);
  const ic = dv.getUint32(O.mesh.index_count, true);
  const stride = format === 2 ? 8 : 3;
  const src = new Float32Array(d.buffer.slice(d.byteOffset + O.mesh.size, d.byteOffset + O.mesh.size + vc * stride * 4));
  const vertices = new Float32Array(vc * 8);
  for (let i = 0; i < vc; i++) {
    for (let k = 0; k < stride; k++) vertices[i * 8 + k] = src[i * stride + k];
  }
  const idxAt = O.mesh.size + vc * stride * 4;
  const indices = new Uint32Array(d.buffer.slice(d.byteOffset + idxAt, d.byteOffset + idxAt + ic * 4));
  return { format, vertexCount: vc, indexCount: ic, vertices, indices };
}

/** TextureDesc v1. format 1 = RGBA8 sRGB, 2 = RGBA8 linear. @param {Uint8Array} d */
export function decodeTexture(d) {
  const dv = view(d);
  const width = dv.getUint32(O.texture.width, true);
  const height = dv.getUint32(O.texture.height, true);
  const format = dv.getUint32(O.texture.format, true);
  return { width, height, srgb: format === 1, pixels: d.slice(O.texture.size) };
}

/** MaterialDesc v1. @param {Uint8Array} d */
export function decodeMaterial(d) {
  const dv = view(d);
  return {
    texture: dv.getUint32(O.material.base_color_texture, true),
    color: rgba8(d, O.material.base_color_rgba8),
    metallic: d[O.material.metallic] / 255,
    roughness: d[O.material.roughness] / 255,
    alphaMode: d[O.material.alpha_mode],
  };
}

/**
 * @typedef {{mesh:number, material:number, translation:number[], rotation:number[], scale:number[]}} Item
 * @typedef {{kind:number, color:number[], vector:number[], intensity:number, range:number}} Light
 * @typedef {{frameId:bigint, cameraSector:bigint[], view:number[], projection:number[], alpha:number, items:Item[], lights:Light[]}} Packet
 */

/** RenderPacket v1 -> plain object. @param {Uint8Array} b @returns {Packet} */
export function decodePacket(b) {
  const dv = view(b);
  const items = dv.getUint32(O.packet.item_count, true);
  const lights = dv.getUint32(O.packet.light_count, true);
  const item0 = O.packet.size;
  const light0 = item0 + items * O.item.size;
  return {
    frameId: dv.getBigUint64(O.packet.frame_id, true),
    cameraSector: [0, 1, 2].map((k) => dv.getBigInt64(O.packet.camera_sector + 8 * k, true)),
    view: f32s(dv, O.packet.view_matrix, 16),
    projection: f32s(dv, O.packet.projection_matrix, 16),
    alpha: dv.getFloat32(O.packet.interpolation_alpha, true),
    items: Array.from({ length: items }, (_, i) => {
      const at = item0 + i * O.item.size;
      return {
        mesh: dv.getUint32(at + O.item.mesh, true),
        material: dv.getUint32(at + O.item.material, true),
        translation: f32s(dv, at + O.item.translation, 3),
        rotation: f32s(dv, at + O.item.rotation, 4),
        scale: f32s(dv, at + O.item.scale, 3),
      };
    }),
    lights: Array.from({ length: lights }, (_, i) => {
      const at = light0 + i * O.light.size;
      return {
        kind: dv.getUint32(at + O.light.kind, true),
        color: rgba8(b, at + O.light.color_rgba8),
        vector: f32s(dv, at + O.light.vector, 3),
        intensity: dv.getFloat32(at + O.light.intensity, true),
        range: dv.getFloat32(at + O.light.range, true),
      };
    }),
  };
}

/** Column-major 4x4 product a * b. @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
export function mul4(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
  }
  return o;
}

/** Model matrix T * R * S (glTF order), column-major. @param {number[]} t @param {number[]} q xyzw @param {number[]} s */
export function trs(t, q, s) {
  let [x, y, z, w] = q;
  const l = Math.hypot(x, y, z, w) || 1;
  x /= l; y /= l; z /= l; w /= l;
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return new Float32Array([
    (1 - 2 * (yy + zz)) * s[0], 2 * (xy + wz) * s[0], 2 * (xz - wy) * s[0], 0,
    2 * (xy - wz) * s[1], (1 - 2 * (xx + zz)) * s[1], 2 * (yz + wx) * s[1], 0,
    2 * (xz + wy) * s[2], 2 * (yz - wx) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ]);
}

/**
 * Inverse-transpose of the upper 3x3 of `m`, as three vec4 columns (std140
 * / WGSL uniform layout). Zero scale gives a zero matrix.
 * @param {ArrayLike<number>} m
 */
export function normalMatrix(m) {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  const k = det === 0 ? 0 : 1 / det;
  // inverse-transpose = cofactor matrix / det; columns of the cofactor matrix:
  return new Float32Array([
    A * k, B * k, C * k, 0,
    -(b * i - c * h) * k, (a * i - c * g) * k, -(a * h - b * g) * k, 0,
    (b * f - c * e) * k, -(a * f - c * d) * k, (a * e - b * d) * k, 0,
  ]);
}

/** General 4x4 inverse (column-major), or identity if singular. @param {ArrayLike<number>} m */
export function invert4(m) {
  const inv = new Float64Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  if (!det) return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return Float32Array.from(inv, (v) => v / det);
}

/** Clip z in [0, 1] -> [-1, 1] (z' = 2z - w) for WebGL2. @param {ArrayLike<number>} p */
export function zeroOneToGl(p) {
  const o = Float32Array.from(p);
  for (let c = 0; c < 4; c++) o[c * 4 + 2] = 2 * p[c * 4 + 2] - p[c * 4 + 3];
  return o;
}

/** Ambient term (linear) used by both backends. */
export const AMBIENT = 0.14;

/**
 * Per-frame scene uniforms: viewProj, light toward-vector, light colour x
 * intensity, eye position (camera-relative space), ambient.
 * @param {Packet} p @param {{glDepth?: boolean}} [opts]
 */
export function sceneUniforms(p, opts = {}) {
  const proj = opts.glDepth ? zeroOneToGl(p.projection) : Float32Array.from(p.projection);
  const viewProj = mul4(proj, p.view);
  const inv = invert4(p.view);
  const sun = p.lights.find((l) => l.kind === 1);
  const out = new Float32Array(32);
  out.set(viewProj, 0);
  if (sun) {
    const l = Math.hypot(...sun.vector) || 1;
    out.set([-sun.vector[0] / l, -sun.vector[1] / l, -sun.vector[2] / l, 1], 16);
    out.set([sun.color[0] * sun.intensity, sun.color[1] * sun.intensity, sun.color[2] * sun.intensity, 1], 20);
  }
  out.set([inv[12], inv[13], inv[14], 1], 24);
  out.set([AMBIENT, AMBIENT, AMBIENT, 1], 28);
  return out;
}

/**
 * Per-item uniforms (144 bytes = 36 floats): model, normal matrix (3 vec4),
 * base colour (linear rgb, alpha), params (metallic, roughness, alpha mode,
 * has texture).
 * @param {Item} it @param {ReturnType<typeof decodeMaterial>} m @param {boolean} hasTexture
 */
export function itemUniforms(it, m, hasTexture) {
  const model = trs(it.translation, it.rotation, it.scale);
  const out = new Float32Array(36);
  out.set(model, 0);
  out.set(normalMatrix(model), 16);
  out.set(m.color, 28);
  out.set([m.metallic, m.roughness, m.alphaMode, hasTexture ? 1 : 0], 32);
  return out;
}

/** Clear colour (linear-ish sRGB floats) from a CSS hex like #0f0f0c. @param {string} css */
export function cssColor(css) {
  const m = /^#?([0-9a-f]{6})$/i.exec(css.trim());
  if (!m) return [0.04, 0.04, 0.035, 1];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
}

// ---------------------------------------------------------------------------
// P5 instanced pipeline (shared by both backends, tested by godseye/run.mjs)
// ---------------------------------------------------------------------------
//
// Items are batched by (mesh, material) in first-appearance order, opaque
// and mask batches before blend batches, and drawn with one instanced call
// per batch. Per-instance data is 12 floats (48 B):
//   [tx, ty, tz, emissive, qx, qy, qz, qw, sx, sy, sz, highlight]
// The vertex shader rebuilds T * R * S from it; the normal uses R * S^-1,
// which is the inverse-transpose of R * S.
//
// Host presentation choices (§14.1: the host decides how to render), all
// documented in demos/README.md:
// * Point lights are shaded with the glTF KHR_lights_punctual falloff,
//   intensity / d^2 with the range window when range > 0.
// * An item whose bounding sphere contains a point light is drawn
//   self-lit (emissive): a star mesh around its own light would otherwise
//   be lit from the inside and show black.
// * Depth is logarithmic in view distance (gl_FragDepth / frag_depth), so
//   one frame can hold a 1 m avatar and a 1e10 m system without z-fighting.
//   Clipping still uses the packet's projection matrix.

/** Instance stride in floats. */
export const INSTANCE_FLOATS = 12;
export const MAX_DIR_LIGHTS = 4;
export const MAX_POINT_LIGHTS = 16;
/** Frame uniform size in floats (see frameUniforms). */
export const FRAME_FLOATS = 16 + 16 + 4 + 4 + 4 + 4 + MAX_DIR_LIGHTS * 8 + MAX_POINT_LIGHTS * 8;

/** Radius of a decoded mesh's bounding sphere about its origin. @param {Float32Array} v interleaved 8-float vertices */
export function meshRadius(v) {
  let r = 0;
  for (let i = 0; i < v.length; i += 8) r = Math.max(r, Math.hypot(v[i], v[i + 1], v[i + 2]));
  return r;
}

/**
 * Near and far planes of a [0, 1]-depth right-handed perspective matrix,
 * or null for anything else (orthographic: log depth is not used).
 * @param {ArrayLike<number>} p
 */
export function perspectivePlanes(p) {
  if (Math.abs(p[11] + 1) > 1e-6 || p[15] !== 0) return null;
  const n = p[14] / p[10];
  const f = Math.abs(p[10] + 1) < 1e-12 ? Infinity : p[14] / (p[10] + 1);
  return n > 0 && f > n ? { near: n, far: f } : null;
}

/**
 * @typedef {{mesh:number, material:number, first:number, count:number, blend:boolean}} Batch
 * @typedef {{alphaMode:number}} MatInfo
 * @typedef {{radius:number}} MeshInfo
 */

/**
 * Groups a decoded packet's items into instanced batches. Items whose mesh
 * or material the backend does not know (never happens after validation,
 * but a backend attached late may miss one) are skipped.
 * @param {Packet} p
 * @param {(h:number) => MeshInfo|undefined} meshOf
 * @param {(h:number) => MatInfo|undefined} matOf
 * @param {{highlight?: number}} [opts] index of the item to highlight, -1 none
 * @returns {{batches: Batch[], data: Float32Array, drawn: number}}
 */
export function buildBatches(p, meshOf, matOf, opts = {}) {
  const points = p.lights.filter((l) => l.kind === 2).slice(0, MAX_POINT_LIGHTS);
  /** @type {Map<string, {mesh:number, material:number, blend:boolean, items:number[]}>} */
  const groups = new Map();
  p.items.forEach((it, i) => {
    const m = matOf(it.material);
    if (!meshOf(it.mesh) || !m) return;
    const k = `${it.mesh}:${it.material}`;
    let g = groups.get(k);
    if (!g) groups.set(k, g = { mesh: it.mesh, material: it.material, blend: m.alphaMode === 2, items: [] });
    g.items.push(i);
  });
  const ordered = [...groups.values()].sort((a, b) => Number(a.blend) - Number(b.blend));
  let total = 0;
  for (const g of ordered) total += g.items.length;
  const data = new Float32Array(total * INSTANCE_FLOATS);
  /** @type {Batch[]} */
  const batches = [];
  let at = 0;
  for (const g of ordered) {
    const radius = /** @type {MeshInfo} */ (meshOf(g.mesh)).radius;
    batches.push({ mesh: g.mesh, material: g.material, first: at, count: g.items.length, blend: g.blend });
    for (const i of g.items) {
      const it = p.items[i];
      const [tx, ty, tz] = it.translation;
      const bound = radius * Math.max(Math.abs(it.scale[0]), Math.abs(it.scale[1]), Math.abs(it.scale[2])) * 1.05;
      let emissive = 0;
      for (const l of points) {
        const dx = l.vector[0] - tx, dy = l.vector[1] - ty, dz = l.vector[2] - tz;
        if (dx * dx + dy * dy + dz * dz <= bound * bound) { emissive = 1; break; }
      }
      const o = at * INSTANCE_FLOATS, q = it.rotation, sc = it.scale;
      data[o] = tx; data[o + 1] = ty; data[o + 2] = tz; data[o + 3] = emissive;
      data[o + 4] = q[0]; data[o + 5] = q[1]; data[o + 6] = q[2]; data[o + 7] = q[3];
      data[o + 8] = sc[0]; data[o + 9] = sc[1]; data[o + 10] = sc[2]; data[o + 11] = i === opts.highlight ? 1 : 0;
      at++;
    }
  }
  return { batches, data, drawn: total };
}

/**
 * Frame uniforms for the instanced pipeline (FRAME_FLOATS floats):
 *   0  viewProj (mat4)
 *  16  invViewRotProj (mat4): clip -> world direction, for the background
 *  32  eye (xyz, 1)
 *  36  ambient (rgb, background mode: 0 clear colour, 1 space)
 *  40  counts (dir lights, point lights, log-depth coefficient, 0)
 *  44  clear colour (rgb, 1)
 *  48  dir lights x4: toward-light (xyz, 0), colour x intensity (rgb, 0)
 *  80  point lights x16: position (xyz, range), colour x intensity (rgb, 0)
 * @param {Packet} p
 * @param {{glDepth?: boolean, ambient?: number, background?: number, clear?: number[]}} [opts]
 */
export function frameUniforms(p, opts = {}) {
  const proj = opts.glDepth ? zeroOneToGl(p.projection) : Float32Array.from(p.projection);
  const out = new Float32Array(FRAME_FLOATS);
  out.set(mul4(proj, p.view), 0);
  const rot = Float32Array.from(p.view);
  rot[12] = 0; rot[13] = 0; rot[14] = 0;
  out.set(invert4(mul4(proj, rot)), 16);
  const inv = invert4(p.view);
  out.set([inv[12], inv[13], inv[14], 1], 32);
  const amb = opts.ambient ?? AMBIENT;
  out.set([amb, amb, amb, opts.background ?? 0], 36);
  const planes = perspectivePlanes(p.projection);
  const far = planes ? (Number.isFinite(planes.far) ? planes.far : 1e12) : 0;
  const dirs = p.lights.filter((l) => l.kind === 1).slice(0, MAX_DIR_LIGHTS);
  const points = p.lights.filter((l) => l.kind === 2).slice(0, MAX_POINT_LIGHTS);
  out.set([dirs.length, points.length, far ? 1 / Math.log2(far + 1) : 0, 0], 40);
  const c = opts.clear ?? [0.06, 0.06, 0.05, 1];
  out.set([c[0], c[1], c[2], 1], 44);
  dirs.forEach((l, i) => {
    const n = Math.hypot(...l.vector) || 1;
    out.set([-l.vector[0] / n, -l.vector[1] / n, -l.vector[2] / n, 0, l.color[0] * l.intensity, l.color[1] * l.intensity, l.color[2] * l.intensity, 0], 48 + 8 * i);
  });
  points.forEach((l, i) => {
    out.set([l.vector[0], l.vector[1], l.vector[2], l.range, l.color[0] * l.intensity, l.color[1] * l.intensity, l.color[2] * l.intensity, 0], 48 + 8 * MAX_DIR_LIGHTS + 8 * i);
  });
  return out;
}

/** Eye position (camera-sector-relative metres) of a rigid view matrix: -R^T t. @param {ArrayLike<number>} v */
export function viewEye(v) {
  return [0, 1, 2].map((k) => -(v[4 * k] * v[12] + v[4 * k + 1] * v[13] + v[4 * k + 2] * v[14]));
}

/**
 * Index of the packet item drawn for the point at camera-sector-relative
 * position `rel` (metres), or -1. Puts the selection highlight on the item
 * an InspectorFrame record describes.
 *
 * Matching is by direction from the eye, not by position: a guest may draw
 * far bodies distance-compressed (the orrery moves a point at eye distance
 * d > R to R(1 + ln(d/R)) along the same ray), which keeps the ray but not
 * the depth. An item qualifies if it lies on the record's ray within
 * `tolAngle` radians and no farther than the record itself.
 * @param {Packet} p @param {number[]} rel @param {{eye?: number[], tolAngle?: number}} [o]
 * @returns {number}
 */
export function matchItem(p, rel, o = {}) {
  const eye = o.eye ?? viewEye(p.view);
  const r = [rel[0] - eye[0], rel[1] - eye[1], rel[2] - eye[2]];
  const dr = Math.hypot(r[0], r[1], r[2]);
  const tol = o.tolAngle ?? 1e-5;
  let best = -1, bestA = Infinity;
  p.items.forEach((it, i) => {
    const v = [it.translation[0] - eye[0], it.translation[1] - eye[1], it.translation[2] - eye[2]];
    const dv = Math.hypot(v[0], v[1], v[2]);
    if (dr < 1e-6 || dv < 1e-6) { if (Math.abs(dv - dr) < 1e-3 && bestA > 0) { bestA = 0; best = i; } return; }
    if (dv > dr * (1 + 1e-6) + 1e-3) return;
    // angle between the rays (stable for tiny angles)
    const cx = r[1] * v[2] - r[2] * v[1], cy = r[2] * v[0] - r[0] * v[2], cz = r[0] * v[1] - r[1] * v[0];
    const a = Math.atan2(Math.hypot(cx, cy, cz), r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
    if (a < bestA) { bestA = a; best = i; }
  });
  return bestA <= tol + 2e-3 / Math.max(dr, 1e-6) ? best : -1;
}
