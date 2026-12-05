// DEV STAND-IN GUEST, not the real cube Spirit.
//
// Generates the WAT for `cube-dev.wasm`, a hand-written world.core.v1 guest
// used to prove the browser renderer and the §3.5 loop independently of
// the DOL-compiled cube Spirit (univrs-dol worlds/spirits/cube, P4). It
// uses only vudo_world_v1 imports: host_input_poll, host_pointer_lock,
// host_surface_info, host_gpu_create_mesh, host_gpu_create_material and
// host_gpu_submit.
//
// Authoritative state: 64 bytes at STATE (exported via state_ptr/state_len,
// hashed by the page with SHA-256). Integers only: tick, yaw and pitch in
// 1/65536 turn, spin rate, key mask, drag/lock flags. Handles, frame ids and
// every float live outside it (handles are never part of state hashes).
//
// Presentation: frame(alpha_q16) interpolates prev->current yaw/pitch with
// alpha (Q16.16, 65536 = 1.0), builds RenderPacket v1 with two cubes (a gold
// unit cube and a smaller teal cube that intersects it, to show depth
// testing) and one directional light, and submits it. Resources are created
// lazily, so a guest that started with rendering denied picks it up later.
//
// Pure module (no DOM, no Node built-ins): build.mjs writes the .wat and
// assembles it; run.mjs regenerates it and checks the committed copy.

/** Memory layout (one 64 KiB page). */
export const LAYOUT = Object.freeze({
  STATE: 1024,
  STATE_LEN: 64,
  PRES: 2048, // mesh @0, gold @4, teal @8, frame_id u64 @16, SurfaceInfo @32, last submit @56
  RESULT: 2304,
  INPUT: 4096,
  INPUT_CAP: 16 + 32 * 1024,
  PACKET: 37120,
  PACKET_LEN: 184 + 2 * 48 + 32,
  MESH: 38912,
  MAT_GOLD: 40960,
  MAT_TEAL: 40992,
});
const L = LAYOUT;

/** Camera pitch (looking down), distance and cube placement. */
const CAM_PITCH = (20 * Math.PI) / 180;
const DIST = 3.3;
const NEAR = 0.1;
const FAR = 100;
const FOCAL = 1 / Math.tan((60 * Math.PI) / 180 / 2); // vertical fov 60 deg
const BASE_PITCH = 4000; // 1/65536 turn, ~22 deg tilt so the top face shows

/** f32 little-endian helpers over a byte array. */
class Bytes {
  /** @param {number} n */
  constructor(n) { this.b = new Uint8Array(n); this.dv = new DataView(this.b.buffer); }
  /** @param {number} at @param {number} v */ u16(at, v) { this.dv.setUint16(at, v, true); }
  /** @param {number} at @param {number} v */ u32(at, v) { this.dv.setUint32(at, v >>> 0, true); }
  /** @param {number} at @param {number} v */ f32(at, v) { this.dv.setFloat32(at, v, true); }
  /** @param {number} at @param {number[]} vs */ f32s(at, vs) { vs.forEach((v, i) => this.f32(at + 4 * i, v)); }
  /** @param {number} at @param {number} version @param {number} size */ header(at, version, size) { this.u16(at, version); this.u16(at + 2, 0); this.u32(at + 4, size); }
}

/** MeshDesc v1, vertex_format 2 (pos, normal, uv): a unit cube, CCW outward. */
export function cubeMeshDesc() {
  // [normal, u, v] with u x v = normal, so (0,1,2),(0,2,3) is CCW from outside.
  const faces = [
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  const vc = 24, ic = 36;
  const m = new Bytes(24 + vc * 32 + ic * 4);
  m.header(0, 1, m.b.length);
  m.u32(8, 2); m.u32(12, vc); m.u32(16, ic); m.u32(20, 0);
  let at = 24;
  const corners = [[-1, -1, 0, 1], [1, -1, 1, 1], [1, 1, 1, 0], [-1, 1, 0, 0]];
  for (const [n, u, w] of faces) {
    for (const [a, b, tu, tv] of corners) {
      const p = [0, 1, 2].map((k) => 0.5 * n[k] + 0.5 * a * u[k] + 0.5 * b * w[k]);
      m.f32s(at, [...p, ...n, tu, tv]);
      at += 32;
    }
  }
  for (let f = 0; f < 6; f++) for (const k of [0, 1, 2, 0, 2, 3]) { m.u32(at, f * 4 + k); at += 4; }
  return m.b;
}

/** MaterialDesc v1. base_color_rgba8 bytes in memory order R, G, B, A. @param {number[]} rgba @param {number} roughness */
function material(rgba, roughness) {
  const m = new Bytes(24);
  m.header(0, 1, 24);
  m.u32(8, 0);
  rgba.forEach((c, i) => { m.b[12 + i] = c; });
  m.b[16] = 0; m.b[17] = roughness; m.b[18] = 0; m.b[19] = 0;
  m.u32(20, 0);
  return m.b;
}

/** Quaternion xyzw for `angle` radians about unit `axis`. @param {number[]} axis @param {number} angle */
function quat(axis, angle) {
  const l = Math.hypot(...axis);
  const s = Math.sin(angle / 2) / l;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

/** RenderPacket v1 template; frame() overwrites the dynamic fields. */
export function packetTemplate() {
  const p = new Bytes(L.PACKET_LEN);
  p.header(0, 1, L.PACKET_LEN);
  p.u32(8, 2); // item_count
  p.u32(12, 1); // light_count
  // frame_id u64 @16 and camera_sector i64[3] @24 stay zero.
  const c = Math.cos(CAM_PITCH), s = Math.sin(CAM_PITCH);
  // view = Rx(+pitch) (camera rotated by -pitch, inverted), column-major.
  p.f32s(48, [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
  // Right-handed perspective, depth to [0, 1] (WebGPU / wgpu clip space).
  const aspect = 16 / 9;
  p.f32s(112, [FOCAL / aspect, 0, 0, 0, 0, FOCAL, 0, 0, 0, 0, FAR / (NEAR - FAR), -1, 0, 0, (NEAR * FAR) / (NEAR - FAR), 0]);
  p.f32(176, 0); // interpolation_alpha
  p.u32(180, 0);
  const center = [0, -DIST * s, -DIST * c];
  // item 0: gold unit cube, rotation written per frame.
  p.f32s(184 + 8, center);
  p.f32s(184 + 20, [0, 0, 0, 1]);
  p.f32s(184 + 36, [1, 1, 1]);
  // item 1: teal cube intersecting the gold one.
  p.f32s(232 + 8, [center[0] + 0.55, center[1] + 0.3, center[2] + 0.25]);
  p.f32s(232 + 20, quat([1, 1, 0], Math.PI / 6));
  p.f32s(232 + 36, [0.5, 0.5, 0.5]);
  // light: directional, warm white, direction of travel (down, right, away).
  const d = [0.45, -0.75, -0.5];
  const dl = Math.hypot(...d);
  p.u32(280, 1);
  [255, 244, 224, 255].forEach((v, i) => { p.b[284 + i] = v; });
  p.f32s(288, d.map((x) => x / dl));
  p.f32(300, 1.0);
  p.f32(304, 0);
  p.u32(308, 0);
  return p.b;
}

/** @param {Uint8Array} b */
const wat = (b) => Array.from(b, (x) => `\\${x.toString(16).padStart(2, '0')}`).join('');

/** The full WAT source. */
export function devGuestWat() {
  const P = L.PACKET;
  const header = (/** @type {number} */ size) => { const h = new Bytes(8); h.header(0, 1, size); return h.b; };
  return `;; DEV STAND-IN GUEST, not the real cube Spirit. Generated by
;; demos/cube/dev-guest/gen.js; do not edit by hand (run build.mjs).
;; Proves the browser renderer and the RFC 0003 §3.5 loop until the
;; DOL-compiled univrs-dol worlds/spirits/cube/cube.wasm is vendored.
(module
  (import "vudo_world_v1" "host_input_poll" (func $input_poll (param i32 i32 i32 i32) (result i32)))
  (import "vudo_world_v1" "host_pointer_lock" (func $pointer_lock (param i32) (result i32)))
  (import "vudo_world_v1" "host_surface_info" (func $surface_info (param i32 i32) (result i32)))
  (import "vudo_world_v1" "host_gpu_create_mesh" (func $create_mesh (param i32 i32 i32) (result i32)))
  (import "vudo_world_v1" "host_gpu_create_material" (func $create_material (param i32 i32 i32) (result i32)))
  (import "vudo_world_v1" "host_gpu_submit" (func $submit (param i32 i32) (result i32)))
  (memory (export "memory") 1)

  ;; Output record headers the guest pre-fills (§10.4 output_rule).
  (data (i32.const ${L.PRES + 32}) "${wat(header(24))}")
  (data (i32.const ${L.RESULT}) "${wat(header(24))}")
  (data (i32.const ${P}) "${wat(packetTemplate())}")
  (data (i32.const ${L.MESH}) "${wat(cubeMeshDesc())}")
  (data (i32.const ${L.MAT_GOLD}) "${wat(material([0xe8, 0xc2, 0x5a, 0xff], 110))}")
  (data (i32.const ${L.MAT_TEAL}) "${wat(material([0x3a, 0x9a, 0x96, 0xff], 160))}")

  ;; ---- authoritative state (STATE .. STATE+64) ----
  ;; +0 tick u64, +8 yaw, +12 pitch, +16 spin, +20 events_seen, +24 keys,
  ;; +28 drag, +32 lock_ok, +36 last_x, +40 last_y, +44 prev_yaw,
  ;; +48 prev_pitch, +52 dropped_total, +56..64 zero
  (func (export "state_ptr") (result i32) (i32.const ${L.STATE}))
  (func (export "state_len") (result i32) (i32.const ${L.STATE_LEN}))

  (func $clamp (param $v i32) (param $lo i32) (param $hi i32) (result i32)
    (select (local.get $lo)
      (select (local.get $hi) (local.get $v) (i32.gt_s (local.get $v) (local.get $hi)))
      (i32.lt_s (local.get $v) (local.get $lo))))

  ;; USB HID usage -> key bit: 1 left (Left, A), 2 right (Right, D),
  ;; 4 up (Up, W), 8 down (Down, S).
  (func $keybit (param $c i32) (result i32)
    (if (i32.or (i32.eq (local.get $c) (i32.const 0x50)) (i32.eq (local.get $c) (i32.const 0x04))) (then (return (i32.const 1))))
    (if (i32.or (i32.eq (local.get $c) (i32.const 0x4f)) (i32.eq (local.get $c) (i32.const 0x07))) (then (return (i32.const 2))))
    (if (i32.or (i32.eq (local.get $c) (i32.const 0x52)) (i32.eq (local.get $c) (i32.const 0x1a))) (then (return (i32.const 4))))
    (if (i32.or (i32.eq (local.get $c) (i32.const 0x51)) (i32.eq (local.get $c) (i32.const 0x16))) (then (return (i32.const 8))))
    (i32.const 0))

  (func $release_lock
    (if (i32.load (i32.const ${L.STATE + 32}))
      (then (drop (call $pointer_lock (i32.const 0))) (i32.store (i32.const ${L.STATE + 32}) (i32.const 0)))))

  ;; One InputEvent v1 at $at (kind u16 @0, code u32 @4, x i32 @24, y i32 @28).
  (func $event (param $at i32)
    (local $kind i32) (local $code i32) (local $x i32) (local $y i32) (local $dx i32) (local $dy i32)
    (local.set $kind (i32.load16_u (local.get $at)))
    (local.set $code (i32.load offset=4 (local.get $at)))
    (local.set $x (i32.load offset=24 (local.get $at)))
    (local.set $y (i32.load offset=28 (local.get $at)))
    ;; 1 key_down
    (if (i32.eq (local.get $kind) (i32.const 1)) (then
      (i32.store (i32.const ${L.STATE + 24}) (i32.or (i32.load (i32.const ${L.STATE + 24})) (call $keybit (local.get $code))))
      (if (i32.eq (local.get $code) (i32.const 0x2c))
        (then (i32.store (i32.const ${L.STATE + 16}) (i32.sub (i32.const 0) (i32.load (i32.const ${L.STATE + 16}))))))))
    ;; 2 key_up
    (if (i32.eq (local.get $kind) (i32.const 2)) (then
      (i32.store (i32.const ${L.STATE + 24}) (i32.and (i32.load (i32.const ${L.STATE + 24})) (i32.xor (call $keybit (local.get $code)) (i32.const -1))))))
    ;; 3 pointer_move: delta when the guest holds the pointer lock, else
    ;; absolute (delta from the last absolute position).
    (if (i32.eq (local.get $kind) (i32.const 3)) (then
      (if (i32.load (i32.const ${L.STATE + 32}))
        (then (local.set $dx (local.get $x)) (local.set $dy (local.get $y)))
        (else
          (local.set $dx (i32.sub (local.get $x) (i32.load (i32.const ${L.STATE + 36}))))
          (local.set $dy (i32.sub (local.get $y) (i32.load (i32.const ${L.STATE + 40}))))
          (i32.store (i32.const ${L.STATE + 36}) (local.get $x))
          (i32.store (i32.const ${L.STATE + 40}) (local.get $y))))
      (if (i32.load (i32.const ${L.STATE + 28})) (then
        (i32.store (i32.const ${L.STATE + 8}) (i32.add (i32.load (i32.const ${L.STATE + 8})) (i32.mul (local.get $dx) (i32.const 24))))
        (i32.store (i32.const ${L.STATE + 12}) (i32.add (i32.load (i32.const ${L.STATE + 12})) (i32.mul (local.get $dy) (i32.const 24))))))))
    ;; 4 button_down (primary): drag + request pointer lock.
    (if (i32.and (i32.eq (local.get $kind) (i32.const 4)) (i32.eqz (local.get $code))) (then
      (i32.store (i32.const ${L.STATE + 28}) (i32.const 1))
      (i32.store (i32.const ${L.STATE + 36}) (local.get $x))
      (i32.store (i32.const ${L.STATE + 40}) (local.get $y))
      (i32.store (i32.const ${L.STATE + 32}) (i32.eqz (call $pointer_lock (i32.const 1))))))
    ;; 5 button_up (primary)
    (if (i32.and (i32.eq (local.get $kind) (i32.const 5)) (i32.eqz (local.get $code))) (then
      (i32.store (i32.const ${L.STATE + 28}) (i32.const 0))
      (call $release_lock)))
    ;; 6 wheel: y in 1/1000 line changes the spin rate.
    (if (i32.eq (local.get $kind) (i32.const 6)) (then
      (i32.store (i32.const ${L.STATE + 16})
        (call $clamp (i32.add (i32.load (i32.const ${L.STATE + 16})) (i32.shr_s (local.get $y) (i32.const 5))) (i32.const -2048) (i32.const 2048)))))
    ;; 7 focus lost: release everything.
    (if (i32.and (i32.eq (local.get $kind) (i32.const 7)) (i32.eqz (local.get $x))) (then
      (i32.store (i32.const ${L.STATE + 24}) (i32.const 0))
      (i32.store (i32.const ${L.STATE + 28}) (i32.const 0))
      (call $release_lock))))

  (func (export "init") (result i32)
    (memory.fill (i32.const ${L.STATE}) (i32.const 0) (i32.const ${L.STATE_LEN}))
    (i32.store (i32.const ${L.STATE + 16}) (i32.const 160))
    (drop (call $ensure_resources))
    (i32.const 0))

  (func (export "tick") (result i32)
    (local $n i32) (local $i i32) (local $keys i32) (local $yaw i32) (local $pitch i32)
    (i32.store (i32.const ${L.STATE + 44}) (i32.load (i32.const ${L.STATE + 8})))
    (i32.store (i32.const ${L.STATE + 48}) (i32.load (i32.const ${L.STATE + 12})))
    ;; Input is the only external input to authoritative state. A failed
    ;; poll (denied, unavailable) means no events this tick.
    (if (i32.eqz (call $input_poll (i32.const ${L.INPUT}) (i32.const ${L.INPUT_CAP}) (i32.const ${L.RESULT}) (i32.const 24))) (then
      (local.set $n (i32.load (i32.const ${L.INPUT + 8})))
      (i32.store (i32.const ${L.STATE + 52}) (i32.add (i32.load (i32.const ${L.STATE + 52})) (i32.load (i32.const ${L.INPUT + 12}))))
      (i32.store (i32.const ${L.STATE + 20}) (i32.add (i32.load (i32.const ${L.STATE + 20})) (local.get $n)))
      (block $done (loop $next
        (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
        (call $event (i32.add (i32.const ${L.INPUT + 16}) (i32.shl (local.get $i) (i32.const 5))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next)))))
    (local.set $keys (i32.load (i32.const ${L.STATE + 24})))
    (local.set $yaw (i32.add (i32.load (i32.const ${L.STATE + 8})) (i32.load (i32.const ${L.STATE + 16}))))
    (local.set $pitch (i32.load (i32.const ${L.STATE + 12})))
    (if (i32.and (local.get $keys) (i32.const 1)) (then (local.set $yaw (i32.sub (local.get $yaw) (i32.const 384)))))
    (if (i32.and (local.get $keys) (i32.const 2)) (then (local.set $yaw (i32.add (local.get $yaw) (i32.const 384)))))
    (if (i32.and (local.get $keys) (i32.const 4)) (then (local.set $pitch (i32.sub (local.get $pitch) (i32.const 192)))))
    (if (i32.and (local.get $keys) (i32.const 8)) (then (local.set $pitch (i32.add (local.get $pitch) (i32.const 192)))))
    (i32.store (i32.const ${L.STATE + 8}) (i32.and (local.get $yaw) (i32.const 0xffff)))
    (i32.store (i32.const ${L.STATE + 12}) (call $clamp (local.get $pitch) (i32.const -12000) (i32.const 12000)))
    (i64.store (i32.const ${L.STATE}) (i64.add (i64.load (i32.const ${L.STATE})) (i64.const 1)))
    (i32.const 0))

  ;; ---- presentation (never touches STATE) ----
  (func $ensure_resources (result i32)
    (local $s i32)
    (if (i32.eqz (i32.load (i32.const ${L.PRES}))) (then
      (local.set $s (call $create_mesh (i32.const ${L.MESH}) (i32.const ${cubeMeshDesc().length}) (i32.const ${L.PRES})))
      (if (local.get $s) (then (return (local.get $s))))))
    (if (i32.eqz (i32.load (i32.const ${L.PRES + 4}))) (then
      (local.set $s (call $create_material (i32.const ${L.MAT_GOLD}) (i32.const 24) (i32.const ${L.PRES + 4})))
      (if (local.get $s) (then (return (local.get $s))))))
    (if (i32.eqz (i32.load (i32.const ${L.PRES + 8}))) (then
      (local.set $s (call $create_material (i32.const ${L.MAT_TEAL}) (i32.const 24) (i32.const ${L.PRES + 8})))
      (if (local.get $s) (then (return (local.get $s))))))
    (i32.const 0))

  ;; sin / cos for |h| <= pi/2 (Taylor, degree 9 / 10).
  (func $sin (param $h f32) (result f32) (local $q f32)
    (local.set $q (f32.mul (local.get $h) (local.get $h)))
    (f32.mul (local.get $h) (f32.add (f32.const 1) (f32.mul (local.get $q) (f32.add (f32.const ${-1 / 6})
      (f32.mul (local.get $q) (f32.add (f32.const ${1 / 120}) (f32.mul (local.get $q) (f32.add (f32.const ${-1 / 5040})
        (f32.mul (local.get $q) (f32.const ${1 / 362880})))))))))))
  (func $cos (param $h f32) (result f32) (local $q f32)
    (local.set $q (f32.mul (local.get $h) (local.get $h)))
    (f32.add (f32.const 1) (f32.mul (local.get $q) (f32.add (f32.const -0.5) (f32.mul (local.get $q) (f32.add (f32.const ${1 / 24})
      (f32.mul (local.get $q) (f32.add (f32.const ${-1 / 720}) (f32.mul (local.get $q) (f32.add (f32.const ${1 / 40320})
        (f32.mul (local.get $q) (f32.const ${-1 / 3628800}))))))))))))

  ;; frame(alpha_q16): alpha in Q16.16 (65536 = 1.0). A 0-param frame()
  ;; caller passes nothing and gets alpha 0.
  (func (export "frame") (param $alpha_q16 i32) (result i32)
    (local $s i32) (local $a f32) (local $py i32) (local $y f32) (local $p f32)
    (local $hy f32) (local $hx f32) (local $sy f32) (local $cy f32) (local $sx f32) (local $cx f32) (local $aspect f32)
    (local.set $s (call $ensure_resources))
    (if (local.get $s) (then (return (local.get $s))))
    (local.set $a (f32.div (f32.convert_i32_s (call $clamp (local.get $alpha_q16) (i32.const 0) (i32.const 65536))) (f32.const 65536)))
    ;; yaw: prev + wrap16(cur - prev) * alpha, wrapped into [-32768, 32768)
    (local.set $py (i32.load (i32.const ${L.STATE + 44})))
    (local.set $y (f32.add (f32.convert_i32_s (local.get $py))
      (f32.mul (local.get $a) (f32.convert_i32_s
        (i32.sub (i32.and (i32.add (i32.sub (i32.load (i32.const ${L.STATE + 8})) (local.get $py)) (i32.const 32768)) (i32.const 0xffff)) (i32.const 32768))))))
    (if (f32.ge (local.get $y) (f32.const 32768)) (then (local.set $y (f32.sub (local.get $y) (f32.const 65536)))))
    (if (f32.lt (local.get $y) (f32.const -32768)) (then (local.set $y (f32.add (local.get $y) (f32.const 65536)))))
    (local.set $p (f32.add (f32.const ${BASE_PITCH}) (f32.add (f32.convert_i32_s (i32.load (i32.const ${L.STATE + 48})))
      (f32.mul (local.get $a) (f32.convert_i32_s (i32.sub (i32.load (i32.const ${L.STATE + 12})) (i32.load (i32.const ${L.STATE + 48}))))))))
    ;; half angles: units * pi / 65536
    (local.set $hy (f32.mul (local.get $y) (f32.const ${Math.PI / 65536})))
    (local.set $hx (f32.mul (local.get $p) (f32.const ${Math.PI / 65536})))
    (local.set $sy (call $sin (local.get $hy))) (local.set $cy (call $cos (local.get $hy)))
    (local.set $sx (call $sin (local.get $hx))) (local.set $cx (call $cos (local.get $hx)))
    ;; item 0 rotation = qx(pitch) * qy(yaw), xyzw: spin about the cube's
    ;; own Y, then tilt about the camera-relative X so the top stays visible.
    (f32.store (i32.const ${P + 184 + 20}) (f32.mul (local.get $cy) (local.get $sx)))
    (f32.store (i32.const ${P + 184 + 24}) (f32.mul (local.get $sy) (local.get $cx)))
    (f32.store (i32.const ${P + 184 + 28}) (f32.mul (local.get $sy) (local.get $sx)))
    (f32.store (i32.const ${P + 184 + 32}) (f32.mul (local.get $cy) (local.get $cx)))
    ;; projection m[0] = focal / aspect, aspect from SurfaceInfo (16:9 if unavailable)
    (local.set $aspect (f32.const ${16 / 9}))
    (if (i32.eqz (call $surface_info (i32.const ${L.PRES + 32}) (i32.const 24))) (then
      (if (i32.and (i32.ne (i32.load (i32.const ${L.PRES + 40})) (i32.const 0)) (i32.ne (i32.load (i32.const ${L.PRES + 44})) (i32.const 0))) (then
        (local.set $aspect (f32.div (f32.convert_i32_u (i32.load (i32.const ${L.PRES + 40}))) (f32.convert_i32_u (i32.load (i32.const ${L.PRES + 44})))))))))
    (f32.store (i32.const ${P + 112}) (f32.div (f32.const ${FOCAL}) (local.get $aspect)))
    (i64.store (i32.const ${L.PRES + 16}) (i64.add (i64.load (i32.const ${L.PRES + 16})) (i64.const 1)))
    (i64.store (i32.const ${P + 16}) (i64.load (i32.const ${L.PRES + 16})))
    (f32.store (i32.const ${P + 176}) (local.get $a))
    (i32.store (i32.const ${P + 184}) (i32.load (i32.const ${L.PRES})))
    (i32.store (i32.const ${P + 188}) (i32.load (i32.const ${L.PRES + 4})))
    (i32.store (i32.const ${P + 232}) (i32.load (i32.const ${L.PRES})))
    (i32.store (i32.const ${P + 236}) (i32.load (i32.const ${L.PRES + 8})))
    (local.set $s (call $submit (i32.const ${P}) (i32.const ${L.PACKET_LEN})))
    (i32.store (i32.const ${L.PRES + 56}) (local.get $s))
    ;; STALE_HANDLE: the host dropped our resources; recreate next frame.
    (if (i32.eq (local.get $s) (i32.const -7)) (then
      (i64.store (i32.const ${L.PRES}) (i64.const 0)) (i32.store (i32.const ${L.PRES + 8}) (i32.const 0))))
    (local.get $s))
)
`;
}
