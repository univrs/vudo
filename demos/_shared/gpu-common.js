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
// * Only the first directional light is shaded; point lights are ignored.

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
 * @typedef {{frameId:bigint, view:number[], projection:number[], alpha:number, items:Item[], lights:Light[]}} Packet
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
