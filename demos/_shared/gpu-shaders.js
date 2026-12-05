// Shader sources for the P5 instanced pipeline, WebGPU (WGSL) and WebGL2
// (GLSL ES 3.00), kept side by side so the two stay at parity. Inputs are
// described in gpu-common.js (buildBatches, frameUniforms).
//
// Shading, identical in both languages:
// * Lambert + Blinn-Phong with up to 4 directional and 16 point lights
//   (glTF falloff), ambient, metallic tint; the format-1 flat normal comes
//   from screen derivatives of the eye-relative position (eye-relative so
//   f32 cancellation does not wreck it at 1e9 m).
// * Emissive instances (bounding sphere contains a point light) are
//   self-lit with limb darkening.
// * The highlighted instance gets a gold rim.
// * A soft shoulder above 0.8 instead of a hard clamp, then gamma 2.2.
// * Logarithmic depth from clip w when the frame's log-depth coefficient
//   is non-zero.
// Background: a host-drawn sky (gradient, a faint warm band, three
// procedural star layers on a cube-face grid, sized from the screen-space
// derivative of the view direction so stars stay 1-2 px at any zoom), or
// the plain clear colour.

const COMMON_WGSL = /* wgsl */ `
struct Frame {
  viewProj: mat4x4<f32>, invViewRotProj: mat4x4<f32>,
  eye: vec4<f32>, ambient: vec4<f32>, counts: vec4<f32>, clear: vec4<f32>,
  dirs: array<vec4<f32>, 8>, points: array<vec4<f32>, 32>,
};
@group(0) @binding(0) var<uniform> F: Frame;
`;

export const WGSL_MAIN = /* wgsl */ `${COMMON_WGSL}
struct Mat { color: vec4<f32>, params: vec4<f32> };
@group(1) @binding(0) var<uniform> M: Mat;
@group(2) @binding(0) var baseTex: texture_2d<f32>;
@group(2) @binding(1) var baseSamp: sampler;

struct VOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) rel: vec3<f32>,
  @location(1) nrm: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) w: f32,
  @location(4) @interpolate(flat) fx: vec2<f32>,
};

fn qrot(q: vec4<f32>, v: vec3<f32>) -> vec3<f32> {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

@vertex fn vs(@location(0) p: vec3<f32>, @location(1) n: vec3<f32>, @location(2) uv: vec2<f32>,
              @location(3) iT: vec4<f32>, @location(4) iQ: vec4<f32>, @location(5) iS: vec4<f32>) -> VOut {
  let q = iQ / max(length(iQ), 1e-20);
  let w = qrot(q, p * iS.xyz) + iT.xyz;
  let invS = select(vec3<f32>(0.0), 1.0 / iS.xyz, iS.xyz != vec3<f32>(0.0));
  var o: VOut;
  o.pos = F.viewProj * vec4<f32>(w, 1.0);
  o.rel = w - F.eye.xyz;
  o.nrm = qrot(q, n * invS);
  o.uv = uv;
  o.w = o.pos.w;
  o.fx = vec2<f32>(iT.w, iS.w);
  return o;
}

fn shoulder(x: vec3<f32>) -> vec3<f32> {
  let k = vec3<f32>(0.8);
  return select(x, k + 0.2 * (1.0 - exp(-(x - k) / 0.2)), x > k);
}

struct FOut { @location(0) color: vec4<f32>, @builtin(frag_depth) depth: f32 };

@fragment fn fs(i: VOut) -> FOut {
  let tex = textureSample(baseTex, baseSamp, i.uv);
  let fnorm = normalize(cross(dpdx(i.rel), dpdy(i.rel)));
  var base = M.color;
  if (M.params.w > 0.5) { base = base * tex; }
  if (M.params.z > 0.5 && M.params.z < 1.5 && base.a < 0.5) { discard; }
  let toEye = normalize(-i.rel);
  var n = fnorm;
  if (dot(i.nrm, i.nrm) > 1e-12) { n = normalize(i.nrm); }
  if (dot(n, toEye) < 0.0) { n = -n; }
  let rough = M.params.y;
  let shin = mix(96.0, 6.0, rough);
  var diff = vec3<f32>(0.0);
  var spec = vec3<f32>(0.0);
  for (var k = 0; k < 4; k++) {
    if (f32(k) >= F.counts.x) { break; }
    let l = F.dirs[2 * k].xyz;
    let rad = F.dirs[2 * k + 1].rgb;
    let nd = max(dot(n, l), 0.0);
    diff += nd * rad;
    if (nd > 0.0) { spec += pow(max(dot(n, normalize(l + toEye)), 0.0), shin) * (1.0 - rough) * 0.6 * rad; }
  }
  for (var k = 0; k < 16; k++) {
    if (f32(k) >= F.counts.y) { break; }
    let lp = F.points[2 * k];
    let d = (lp.xyz - F.eye.xyz) - i.rel;
    let d2 = max(dot(d, d), 1e-4);
    let l = d * inverseSqrt(d2);
    var win = 1.0;
    if (lp.w > 0.0) { let r = clamp(1.0 - pow(d2 / (lp.w * lp.w), 2.0), 0.0, 1.0); win = r * r; }
    let rad = F.points[2 * k + 1].rgb * win / d2;
    let nd = max(dot(n, l), 0.0);
    diff += nd * rad;
    if (nd > 0.0) { spec += pow(max(dot(n, normalize(l + toEye)), 0.0), shin) * (1.0 - rough) * 0.6 * rad; }
  }
  let f0 = mix(vec3<f32>(0.04), base.rgb, M.params.x);
  var lin = base.rgb * (F.ambient.rgb + diff) * (1.0 - M.params.x * 0.5) + spec * f0 * 4.0;
  let mu = max(dot(n, toEye), 0.0);
  if (i.fx.x > 0.5) { lin = base.rgb * (0.55 + 0.75 * mu) + vec3<f32>(0.25, 0.18, 0.08) * (1.0 - mu); }
  if (i.fx.y > 0.5) { lin += vec3<f32>(0.95, 0.76, 0.35) * (0.03 + 1.1 * pow(1.0 - mu, 3.0)); }
  var o: FOut;
  o.color = vec4<f32>(pow(clamp(shoulder(lin), vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(1.0 / 2.2)), base.a);
  o.depth = select(i.pos.z, clamp(log2(max(1e-6, 1.0 + i.w)) * F.counts.z, 0.0, 1.0), F.counts.z > 0.0);
  return o;
}
`;

export const WGSL_SKY = /* wgsl */ `${COMMON_WGSL}
struct SOut { @builtin(position) pos: vec4<f32>, @location(0) ndc: vec2<f32> };
@vertex fn vs(@builtin(vertex_index) vi: u32) -> SOut {
  let xy = vec2<f32>(f32((vi << 1u) & 2u), f32(vi & 2u)) * 2.0 - 1.0;
  var o: SOut;
  o.pos = vec4<f32>(xy, 0.0, 1.0);
  o.ndc = xy;
  return o;
}
fn hash33(p0: vec3<f32>) -> vec3<f32> {
  var p = fract(p0 * vec3<f32>(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
fn vnoise(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(hash33(i).x, hash33(i + vec3<f32>(1.0, 0.0, 0.0)).x, u.x), mix(hash33(i + vec3<f32>(0.0, 1.0, 0.0)).x, hash33(i + vec3<f32>(1.0, 1.0, 0.0)).x, u.x), u.y);
  let b = mix(mix(hash33(i + vec3<f32>(0.0, 0.0, 1.0)).x, hash33(i + vec3<f32>(1.0, 0.0, 1.0)).x, u.x), mix(hash33(i + vec3<f32>(0.0, 1.0, 1.0)).x, hash33(i + vec3<f32>(1.0, 1.0, 1.0)).x, u.x), u.y);
  return mix(a, b, u.z);
}
fn stars(d: vec3<f32>, px: f32, n: f32, density: f32) -> vec3<f32> {
  let a = abs(d);
  var uv: vec2<f32>;
  var face: f32;
  if (a.x >= a.y && a.x >= a.z) { uv = d.yz / a.x; face = select(1.0, 0.0, d.x > 0.0); }
  else if (a.y >= a.z) { uv = d.xz / a.y; face = select(3.0, 2.0, d.y > 0.0); }
  else { uv = d.xy / a.z; face = select(5.0, 4.0, d.z > 0.0); }
  let g = (uv * 0.5 + 0.5) * n;
  let cell = floor(g);
  let h = hash33(vec3<f32>(cell, face * 17.0 + n));
  let cu = (cell + 0.5) / n * 2.0 - 1.0;
  let dens = density * pow(1.0 + dot(cu, cu), -1.5);
  if (h.z > dens) { return vec3<f32>(0.0); }
  let c = 0.15 + 0.7 * h.xy;
  let dist = length(fract(g) - c);
  let r = max(px * n * 0.42, 0.02);
  let m = h.z / dens;
  let b = pow(1.0 - m, 7.0) * 2.4 + 0.10;
  let tint = mix(vec3<f32>(1.0, 0.86, 0.62), vec3<f32>(0.78, 0.87, 1.0), fract(h.x * 7.13));
  return tint * b * exp(-dist * dist / (r * r));
}
@fragment fn fs(i: SOut) -> @location(0) vec4<f32> {
  if (F.ambient.w < 0.5) { return vec4<f32>(F.clear.rgb, 1.0); }
  let p = F.invViewRotProj * vec4<f32>(i.ndc, 0.5, 1.0);
  let d = normalize(p.xyz / p.w);
  let px = length(fwidth(d));
  let bandN = normalize(vec3<f32>(0.32, 0.88, -0.35));
  let t = dot(d, bandN);
  let band = exp(-t * t / 0.03);
  let cloud = vnoise(d * 3.0) * 0.6 + vnoise(d * 7.0) * 0.3 + vnoise(d * 15.0) * 0.1;
  var col = mix(vec3<f32>(0.014, 0.014, 0.016), vec3<f32>(0.022, 0.045, 0.048), smoothstep(-0.7, 0.9, d.y));
  col += mix(vec3<f32>(0.05, 0.11, 0.11), vec3<f32>(0.16, 0.12, 0.06), cloud) * band * (0.35 + 0.65 * cloud) * 0.55;
  col += stars(d, px, 48.0, 0.16 + 0.10 * band);
  col += stars(d, px, 120.0, 0.07 + 0.10 * band) * 0.7;
  col += stars(d, px, 300.0, 0.025 + 0.06 * band) * 0.45;
  return vec4<f32>(min(col, vec3<f32>(1.0)), 1.0);
}
`;

export const GLSL_MAIN_VS = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNrm;
layout(location = 2) in vec2 aUv;
layout(location = 3) in vec4 iT;
layout(location = 4) in vec4 iQ;
layout(location = 5) in vec4 iS;
uniform mat4 uViewProj;
uniform vec4 uEye;
out vec3 vRel;
out vec3 vNrm;
out vec2 vUv;
out float vW;
flat out vec2 vFx;
vec3 qrot(vec4 q, vec3 v) { vec3 t = 2.0 * cross(q.xyz, v); return v + q.w * t + cross(q.xyz, t); }
void main() {
  vec4 q = iQ / max(length(iQ), 1e-20);
  vec3 w = qrot(q, aPos * iS.xyz) + iT.xyz;
  vec3 invS = vec3(iS.x != 0.0 ? 1.0 / iS.x : 0.0, iS.y != 0.0 ? 1.0 / iS.y : 0.0, iS.z != 0.0 ? 1.0 / iS.z : 0.0);
  gl_Position = uViewProj * vec4(w, 1.0);
  vRel = w - uEye.xyz;
  vNrm = qrot(q, aNrm * invS);
  vUv = aUv;
  vW = gl_Position.w;
  vFx = vec2(iT.w, iS.w);
}`;

export const GLSL_MAIN_FS = `#version 300 es
precision highp float;
in vec3 vRel;
in vec3 vNrm;
in vec2 vUv;
in float vW;
flat in vec2 vFx;
uniform vec4 uEye;
uniform vec4 uAmbient;
uniform vec4 uCounts;
uniform vec4 uDirs[8];
uniform vec4 uPoints[32];
uniform vec4 uColor;
uniform vec4 uParams;
uniform sampler2D uTex;
out vec4 outColor;
vec3 shoulder(vec3 x) {
  vec3 k = vec3(0.8);
  return mix(x, k + 0.2 * (1.0 - exp(-(x - k) / 0.2)), step(k, x) * (1.0 - step(x, k)));
}
void main() {
  vec4 tex = texture(uTex, vUv);
  vec3 fnorm = normalize(cross(dFdx(vRel), dFdy(vRel)));
  vec4 base = uColor;
  if (uParams.w > 0.5) base *= tex;
  if (uParams.z > 0.5 && uParams.z < 1.5 && base.a < 0.5) discard;
  vec3 toEye = normalize(-vRel);
  vec3 n = dot(vNrm, vNrm) > 1e-12 ? normalize(vNrm) : fnorm;
  if (dot(n, toEye) < 0.0) n = -n;
  float rough = uParams.y;
  float shin = mix(96.0, 6.0, rough);
  vec3 diff = vec3(0.0), spec = vec3(0.0);
  for (int k = 0; k < 4; k++) {
    if (float(k) >= uCounts.x) break;
    vec3 l = uDirs[2 * k].xyz;
    vec3 rad = uDirs[2 * k + 1].rgb;
    float nd = max(dot(n, l), 0.0);
    diff += nd * rad;
    if (nd > 0.0) spec += pow(max(dot(n, normalize(l + toEye)), 0.0), shin) * (1.0 - rough) * 0.6 * rad;
  }
  for (int k = 0; k < 16; k++) {
    if (float(k) >= uCounts.y) break;
    vec4 lp = uPoints[2 * k];
    vec3 d = (lp.xyz - uEye.xyz) - vRel;
    float d2 = max(dot(d, d), 1e-4);
    vec3 l = d * inversesqrt(d2);
    float win = 1.0;
    if (lp.w > 0.0) { float r = clamp(1.0 - pow(d2 / (lp.w * lp.w), 2.0), 0.0, 1.0); win = r * r; }
    vec3 rad = uPoints[2 * k + 1].rgb * win / d2;
    float nd = max(dot(n, l), 0.0);
    diff += nd * rad;
    if (nd > 0.0) spec += pow(max(dot(n, normalize(l + toEye)), 0.0), shin) * (1.0 - rough) * 0.6 * rad;
  }
  vec3 f0 = mix(vec3(0.04), base.rgb, uParams.x);
  vec3 lin = base.rgb * (uAmbient.rgb + diff) * (1.0 - uParams.x * 0.5) + spec * f0 * 4.0;
  float mu = max(dot(n, toEye), 0.0);
  if (vFx.x > 0.5) lin = base.rgb * (0.55 + 0.75 * mu) + vec3(0.25, 0.18, 0.08) * (1.0 - mu);
  if (vFx.y > 0.5) lin += vec3(0.95, 0.76, 0.35) * (0.03 + 1.1 * pow(1.0 - mu, 3.0));
  outColor = vec4(pow(clamp(shoulder(lin), 0.0, 1.0), vec3(1.0 / 2.2)), base.a);
  gl_FragDepth = uCounts.z > 0.0 ? clamp(log2(max(1e-6, 1.0 + vW)) * uCounts.z, 0.0, 1.0) : gl_FragCoord.z;
}`;

export const GLSL_SKY_VS = `#version 300 es
out vec2 vNdc;
void main() {
  vec2 xy = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vNdc = xy;
  gl_Position = vec4(xy, 0.0, 1.0);
}`;

export const GLSL_SKY_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform mat4 uInvViewRotProj;
uniform vec4 uAmbient;
uniform vec4 uClear;
out vec4 outColor;
vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float vnoise(vec3 p) {
  vec3 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  float a = mix(mix(hash33(i).x, hash33(i + vec3(1, 0, 0)).x, u.x), mix(hash33(i + vec3(0, 1, 0)).x, hash33(i + vec3(1, 1, 0)).x, u.x), u.y);
  float b = mix(mix(hash33(i + vec3(0, 0, 1)).x, hash33(i + vec3(1, 0, 1)).x, u.x), mix(hash33(i + vec3(0, 1, 1)).x, hash33(i + vec3(1, 1, 1)).x, u.x), u.y);
  return mix(a, b, u.z);
}
vec3 stars(vec3 d, float px, float n, float density) {
  vec3 a = abs(d);
  vec2 uv; float face;
  if (a.x >= a.y && a.x >= a.z) { uv = d.yz / a.x; face = d.x > 0.0 ? 0.0 : 1.0; }
  else if (a.y >= a.z) { uv = d.xz / a.y; face = d.y > 0.0 ? 2.0 : 3.0; }
  else { uv = d.xy / a.z; face = d.z > 0.0 ? 4.0 : 5.0; }
  vec2 g = (uv * 0.5 + 0.5) * n;
  vec2 cell = floor(g);
  vec3 h = hash33(vec3(cell, face * 17.0 + n));
  vec2 cu = (cell + 0.5) / n * 2.0 - 1.0;
  float dens = density * pow(1.0 + dot(cu, cu), -1.5);
  if (h.z > dens) return vec3(0.0);
  vec2 c = 0.15 + 0.7 * h.xy;
  float dist = length(fract(g) - c);
  float r = max(px * n * 0.42, 0.02);
  float m = h.z / dens;
  float b = pow(1.0 - m, 7.0) * 2.4 + 0.10;
  vec3 tint = mix(vec3(1.0, 0.86, 0.62), vec3(0.78, 0.87, 1.0), fract(h.x * 7.13));
  return tint * b * exp(-dist * dist / (r * r));
}
void main() {
  if (uAmbient.w < 0.5) { outColor = vec4(uClear.rgb, 1.0); return; }
  vec4 p = uInvViewRotProj * vec4(vNdc, 0.5, 1.0);
  vec3 d = normalize(p.xyz / p.w);
  float px = length(fwidth(d));
  vec3 bandN = normalize(vec3(0.32, 0.88, -0.35));
  float t = dot(d, bandN);
  float band = exp(-t * t / 0.03);
  float cloud = vnoise(d * 3.0) * 0.6 + vnoise(d * 7.0) * 0.3 + vnoise(d * 15.0) * 0.1;
  vec3 col = mix(vec3(0.014, 0.014, 0.016), vec3(0.022, 0.045, 0.048), smoothstep(-0.7, 0.9, d.y));
  col += mix(vec3(0.05, 0.11, 0.11), vec3(0.16, 0.12, 0.06), cloud) * band * (0.35 + 0.65 * cloud) * 0.55;
  col += stars(d, px, 48.0, 0.16 + 0.10 * band);
  col += stars(d, px, 120.0, 0.07 + 0.10 * band) * 0.7;
  col += stars(d, px, 300.0, 0.025 + 0.06 * band) * 0.45;
  outColor = vec4(min(col, vec3(1.0)), 1.0);
}`;
