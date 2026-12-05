//! `orrery-dev.wasm`: DEV STAND-IN for the DOL orrery Spirit (RFC 0003 P5).
//!
//! This is NOT the real Spirit. It exists so the God's Eye page, its
//! overlays, inspector and time travel can be built and tested before
//! univrs-dol `worlds/spirits/orrery/orrery.wasm` lands. It implements the
//! same export contract (see ../README.md and demos/README.md):
//!
//!   memory, init, tick, frame, state_hash_ptr, world_tick,
//!   snapshot, snapshot_ptr, scratch_ptr, restore,
//!   input_log_ptr, input_log_len, set_replay,
//!   set_focus, inspect, inspect_ptr, render_status.
//!
//! World: a star, 4 planets out to 9.6e8 m, 3 moons, a walkable ground
//! patch with an avatar, and 1000 asteroids, over many 1024 m sectors.
//! Authoritative state is the tick, the avatar position and its facing:
//! body positions are pure functions of the tick. WASD moves the avatar
//! relative to the camera heading; the resolved velocity is the logged
//! command (VCIL), so replay never needs the camera. Camera, focus and
//! inspection are presentation only and never touch the hash.

use std::cell::RefCell;
use std::f64::consts::PI;

mod sha256;

// ---------------------------------------------------------------------------
// ABI
// ---------------------------------------------------------------------------

#[link(wasm_import_module = "vudo_world_v1")]
extern "C" {
    fn host_time_monotonic_us() -> i64;
    fn host_input_poll(buf_ptr: i32, buf_cap: i32, result_ptr: i32, result_len: i32) -> i32;
    fn host_surface_info(out_ptr: i32, out_len: i32) -> i32;
    fn host_gpu_create_mesh(desc_ptr: i32, desc_len: i32, out_ptr: i32) -> i32;
    fn host_gpu_create_texture(desc_ptr: i32, desc_len: i32, out_ptr: i32) -> i32;
    fn host_gpu_create_material(desc_ptr: i32, desc_len: i32, out_ptr: i32) -> i32;
    fn host_gpu_submit(packet_ptr: i32, packet_len: i32) -> i32;
}

const SUCCESS: i32 = 0;
const INVALID_ARGUMENT: i32 = -2;
const INTERNAL_ERROR: i32 = -6;
const STALE_HANDLE: i32 = -7;
const BUFFER_TOO_SMALL: i32 = -8;
const NOT_FOUND: i32 = -10;

fn p<T>(x: *const T) -> i32 {
    x as usize as i32
}
fn pm<T>(x: *mut T) -> i32 {
    x as usize as i32
}

/// Little-endian byte builder; `aligned()` copies into 8-aligned words.
#[derive(Default)]
struct W(Vec<u8>);
impl W {
    fn u8(&mut self, v: u8) {
        self.0.push(v);
    }
    fn u16(&mut self, v: u16) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn u32(&mut self, v: u32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn i32(&mut self, v: i32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn i64(&mut self, v: i64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn u64(&mut self, v: u64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn f32(&mut self, v: f32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn header(&mut self) {
        self.u16(1);
        self.u16(0);
        self.u32(0); // patched by finish()
    }
    fn finish(mut self) -> Vec<u8> {
        let n = self.0.len() as u32;
        self.0[4..8].copy_from_slice(&n.to_le_bytes());
        self.0
    }
}
fn aligned(b: &[u8]) -> Vec<u64> {
    let mut w = vec![0u64; b.len().div_ceil(8)];
    // SAFETY: w has at least b.len() bytes.
    unsafe { core::ptr::copy_nonoverlapping(b.as_ptr(), w.as_mut_ptr() as *mut u8, b.len()) };
    w
}

// ---------------------------------------------------------------------------
// Positions (RFC 0003 §12.2): i64 sectors of 1024 m + Q16.16 local in [-512, 512)
// ---------------------------------------------------------------------------

const Q: f64 = 65536.0;
const SECTOR_Q: i64 = 1024 << 16;
const HALF_Q: i64 = 512 << 16;

#[derive(Clone, Copy, PartialEq, Eq, Default)]
struct WPos {
    s: [i64; 3],
    l: [i32; 3],
}

fn norm(s: i64, lq: i64) -> (i64, i32) {
    let t = lq + HALF_Q;
    (s + t.div_euclid(SECTOR_Q), (t.rem_euclid(SECTOR_Q) - HALF_Q) as i32)
}

impl WPos {
    fn add_q(self, d: [i64; 3]) -> WPos {
        let mut o = self;
        for k in 0..3 {
            let (s, l) = norm(self.s[k], self.l[k] as i64 + d[k]);
            o.s[k] = s;
            o.l[k] = l;
        }
        o
    }
    fn add_m(self, d: [f64; 3]) -> WPos {
        self.add_q([(d[0] * Q).round() as i64, (d[1] * Q).round() as i64, (d[2] * Q).round() as i64])
    }
    /// self - o in metres: integer sector delta first (§12.2), then float.
    fn sub_m(&self, o: &WPos) -> [f64; 3] {
        let mut r = [0.0; 3];
        for k in 0..3 {
            let q = (self.s[k] - o.s[k]) * SECTOR_Q + (self.l[k] as i64 - o.l[k] as i64);
            r[k] = q as f64 / Q;
        }
        r
    }
    fn sector_origin(&self) -> WPos {
        WPos { s: self.s, l: [0; 3] }
    }
}

// ---------------------------------------------------------------------------
// The seeded system
// ---------------------------------------------------------------------------

const KIND_STAR: u32 = 1;
const KIND_PLANET: u32 = 2;
const KIND_MOON: u32 = 3;
const KIND_ASTEROID: u32 = 4;
const KIND_AVATAR: u32 = 5;
const KIND_GROUND: u32 = 6;
const ROOT: u32 = u32::MAX;
const GENERATION: u32 = 1;
const GROUND: usize = 8;
const AVATAR: usize = 9;
const ASTEROIDS: usize = 1000;
const SEED: u64 = 0x0DE5_EED0_4BE5_7001;
const PATCH_HALF_M: f64 = 120.0;

#[derive(Clone, Copy)]
struct Body {
    kind: u32,
    parent: u32,
    orbit_m: f64,
    period: u64,
    phase: f64,
    incl: f64,
    radius_m: f64,
    spin: u64,
    mesh: usize,
    material: usize,
}

fn splitmix(x: &mut u64) -> f64 {
    *x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *x;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
}

// mesh ids
const M_SPHERE: usize = 0;
const M_ROCK: usize = 1;
const M_QUAD: usize = 2;
const M_BOX: usize = 3;
// material ids
const MAT_STAR: usize = 0;
const MAT_PLANETS: usize = 1; // 1..=4
const MAT_MOON: usize = 5;
const MAT_ROCK: usize = 6;
const MAT_GROUND: usize = 7;
const MAT_AVATAR: usize = 8;

fn bodies() -> Vec<Body> {
    let b = |kind, parent, orbit_m, period, phase, incl, radius_m, spin, mesh, material| Body {
        kind,
        parent,
        orbit_m,
        period,
        phase,
        incl,
        radius_m,
        spin,
        mesh,
        material,
    };
    let mut v = vec![
        b(KIND_STAR, ROOT, 0.0, 1, 0.0, 0.0, 20000.0, 7200, M_SPHERE, MAT_STAR),
        b(KIND_PLANET, 0, 1.2e8, 3600, 0.3, 0.02, 3000.0, 900, M_SPHERE, MAT_PLANETS),
        b(KIND_PLANET, 0, 3.1e8, 9000, 2.1, -0.03, 6500.0, 1300, M_SPHERE, MAT_PLANETS + 1),
        b(KIND_PLANET, 0, 5.7e8, 20000, 4.0, 0.05, 9000.0, 700, M_SPHERE, MAT_PLANETS + 2),
        b(KIND_PLANET, 0, 9.6e8, 45000, 5.2, -0.015, 7000.0, 1100, M_SPHERE, MAT_PLANETS + 3),
        b(KIND_MOON, 2, 6.0e5, 900, 0.0, 0.2, 900.0, 900, M_SPHERE, MAT_MOON),
        b(KIND_MOON, 3, 4.2e5, 600, 1.0, -0.1, 600.0, 600, M_SPHERE, MAT_MOON),
        b(KIND_MOON, 3, 1.1e6, 1500, 3.5, 0.3, 1200.0, 1500, M_SPHERE, MAT_MOON),
        b(KIND_GROUND, ROOT, 0.0, 1, 0.0, 0.0, PATCH_HALF_M + 8.0, 0, M_QUAD, MAT_GROUND),
        b(KIND_AVATAR, GROUND as u32, 0.0, 1, 0.0, 0.0, 0.9, 0, M_BOX, MAT_AVATAR),
    ];
    let mut x = SEED;
    for _ in 0..ASTEROIDS {
        let r = 4.0e8 + 0.8e8 * splitmix(&mut x);
        let phase = 2.0 * PI * splitmix(&mut x);
        let incl = (splitmix(&mut x) - 0.5) * 0.12;
        let radius = 40.0 + 360.0 * splitmix(&mut x).powi(3);
        let period = (16000.0 * (r / 4.0e8).powf(1.5)) as u64;
        let spin = 120 + (splitmix(&mut x) * 900.0) as u64;
        v.push(b(KIND_ASTEROID, 0, r, period, phase, incl, radius, spin, M_ROCK, MAT_ROCK));
    }
    v
}

/// Ground patch centre: 2.05e8 m from the star, off the ecliptic.
fn ground_pos() -> WPos {
    WPos::default().add_m([-1.4e8, 2.0e6, -1.5e8])
}

// ---------------------------------------------------------------------------
// Authoritative state, log, snapshot
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
struct State {
    tick: u64,
    avatar: WPos,
    facing: [i32; 2],
}

impl State {
    fn initial() -> State {
        State { tick: 0, avatar: ground_pos().add_m([0.0, 0.9, 0.0]), facing: [0, -65536] }
    }
    fn bytes(&self) -> Vec<u8> {
        let mut w = W::default();
        w.0.extend_from_slice(b"ODEV");
        w.u64(self.tick);
        for k in 0..3 {
            w.i64(self.avatar.s[k]);
        }
        for k in 0..3 {
            w.i32(self.avatar.l[k]);
        }
        w.i32(self.facing[0]);
        w.i32(self.facing[1]);
        w.0
    }
    fn hash(&self) -> [u8; 32] {
        sha256::digest(&self.bytes())
    }
}

const VCIL_HEADER: usize = 48;
const VCIL_RECORD: usize = 32;
const CMD_MOVE: u16 = 2;

fn world_id() -> [u8; 32] {
    sha256::digest(b"vudo demos orrery-dev world v1 (DEV STAND-IN)")
}

fn empty_log() -> Vec<u8> {
    let mut w = W::default();
    w.0.extend_from_slice(b"VCIL");
    w.u16(1);
    w.u16(VCIL_RECORD as u16);
    w.u32(0);
    w.u32(0);
    w.0.extend_from_slice(&world_id());
    w.0
}

fn log_push(log: &mut Vec<u8>, tick: u64, v: [i32; 3]) {
    let mut w = W::default();
    w.u64(tick);
    w.u16(CMD_MOVE);
    w.u16(0);
    w.u32(AVATAR as u32);
    w.u32(GENERATION);
    for c in v {
        w.i32(c);
    }
    log.extend_from_slice(&w.0);
    let n = ((log.len() - VCIL_HEADER) / VCIL_RECORD) as u32;
    log[8..12].copy_from_slice(&n.to_le_bytes());
}

fn rd_u64(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}
fn rd_i64(b: &[u8], at: usize) -> i64 {
    i64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}
fn rd_u32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}
fn rd_i32(b: &[u8], at: usize) -> i32 {
    i32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}

/// Validated VCIL: records are contiguous ticks starting at `first`.
fn parse_log(b: &[u8]) -> Option<(u64, Vec<[i32; 3]>)> {
    if b.len() < VCIL_HEADER || &b[0..4] != b"VCIL" || b[4..6] != [1, 0] || b[6..8] != [VCIL_RECORD as u8, 0] {
        return None;
    }
    let n = rd_u32(b, 8) as usize;
    if rd_u32(b, 12) != 0 || b[16..48] != world_id() || b.len() != VCIL_HEADER + n * VCIL_RECORD {
        return None;
    }
    let mut out = Vec::with_capacity(n);
    let mut first = 0;
    for i in 0..n {
        let at = VCIL_HEADER + i * VCIL_RECORD;
        let t = rd_u64(b, at);
        if i == 0 {
            first = t;
        } else if t != first + i as u64 {
            return None;
        }
        if rd_u32(b, at + 8) != CMD_MOVE as u32 || rd_u32(b, at + 12) != AVATAR as u32 || rd_u32(b, at + 16) != GENERATION {
            return None;
        }
        out.push([rd_i32(b, at + 20), rd_i32(b, at + 24), rd_i32(b, at + 28)]);
    }
    Some((first, out))
}

const SNAP_LEN: usize = 4 + 4 + 8 + 24 + 12 + 8 + 32;

// ---------------------------------------------------------------------------
// Camera (presentation only)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Target {
    Entity(usize),
    Point(WPos),
}

struct Camera {
    target: Target,
    yaw: f64,
    pitch: f64,
    logd: f64,
    fly_from: Option<(WPos, f64)>,
    fly_to_logd: f64,
    fly_k: u32,
    fly_t0_us: Option<i64>,
    now_us: Option<i64>,
    drag: [bool; 3],
    last: Option<(i32, i32)>,
}

const FOV_Y: f64 = 50.0 * PI / 180.0;
/// Camera flights last FLY_US of host time, or FLY_FRAMES frames without a clock.
const FLY_FRAMES: u32 = 50;
const FLY_US: f64 = 1_100_000.0;

impl Camera {
    fn new() -> Camera {
        Camera {
            target: Target::Entity(0),
            yaw: 0.7,
            pitch: 0.62,
            logd: 9.25,
            fly_from: None,
            fly_to_logd: 9.25,
            fly_k: 0,
            fly_t0_us: None,
            now_us: None,
            drag: [false; 3],
            last: None,
        }
    }
    fn heading(&self) -> ([f64; 3], [f64; 3]) {
        let fwd = [-self.yaw.sin(), 0.0, -self.yaw.cos()];
        let right = [self.yaw.cos(), 0.0, -self.yaw.sin()];
        (fwd, right)
    }
}

// ---------------------------------------------------------------------------
// The Spirit
// ---------------------------------------------------------------------------

struct Spirit {
    bodies: Vec<Body>,
    state: State,
    hash: [u8; 32],
    log: Vec<u8>,
    replay: Option<(u64, Vec<[i32; 3]>)>,
    keys: [bool; 4], // W A S D
    cam: Camera,
    focus: Option<usize>,
    aspect: f64,
    height_px: f64,
    meshes: Vec<u32>,
    materials: Vec<u32>,
    render_status: i32,
    last_us: Option<i64>,
    acc: i64,
    frame_id: u64,
    input: Vec<u64>,
    snapshot: Vec<u8>,
    scratch: Vec<u64>,
    inspect: Vec<u8>,
}

struct G(RefCell<Option<Spirit>>);
// SAFETY: wasm32-unknown-unknown has one thread.
unsafe impl Sync for G {}
static SPIRIT: G = G(RefCell::new(None));

fn with<R>(missing: R, f: impl FnOnce(&mut Spirit) -> R) -> R {
    match SPIRIT.0.try_borrow_mut() {
        Ok(mut g) => g.as_mut().map_or(missing, f),
        Err(_) => missing,
    }
}

impl Spirit {
    fn new() -> Spirit {
        let state = State::initial();
        let mut s = Spirit {
            bodies: bodies(),
            state,
            hash: state.hash(),
            log: empty_log(),
            replay: None,
            keys: [false; 4],
            cam: Camera::new(),
            focus: None,
            aspect: 16.0 / 9.0,
            height_px: 720.0,
            meshes: Vec::new(),
            materials: Vec::new(),
            render_status: SUCCESS,
            last_us: None,
            acc: 0,
            frame_id: 0,
            input: vec![0; (16 + 32 * 64) / 8],
            snapshot: Vec::new(),
            scratch: Vec::new(),
            inspect: Vec::new(),
        };
        if let Err(st) = s.create_resources() {
            s.render_status = st;
            s.meshes.clear();
            s.materials.clear();
        }
        s
    }

    // ----- positions -------------------------------------------------------

    fn pos(&self, i: usize, t: u64) -> WPos {
        let b = &self.bodies[i];
        match b.kind {
            KIND_STAR => WPos::default(),
            KIND_GROUND => ground_pos(),
            KIND_AVATAR => self.state.avatar,
            _ => {
                let parent = self.pos(b.parent as usize, t);
                let th = b.phase + 2.0 * PI * (t % b.period) as f64 / b.period as f64;
                let (r, c, s) = (b.orbit_m, th.cos(), th.sin());
                parent.add_m([r * c, r * s * b.incl.sin(), -r * s * b.incl.cos()])
            }
        }
    }

    fn rot(&self, i: usize, t: u64) -> [f64; 4] {
        let b = &self.bodies[i];
        match b.kind {
            KIND_AVATAR => {
                let yaw = (self.state.facing[0] as f64).atan2(self.state.facing[1] as f64);
                [0.0, (yaw / 2.0).sin(), 0.0, (yaw / 2.0).cos()]
            }
            KIND_GROUND => [0.0, 0.0, 0.0, 1.0],
            _ => {
                let a = PI * (t % b.spin) as f64 / b.spin as f64; // half angle
                let tilt = if b.kind == KIND_ASTEROID { 0.6 + (i % 7) as f64 * 0.2 } else { 0.0 };
                // spin about an axis tilted in x
                let (ax, ay) = (tilt.sin(), tilt.cos());
                [ax * a.sin(), ay * a.sin(), 0.0, a.cos()]
            }
        }
    }

    fn scale(&self, i: usize) -> [f64; 3] {
        let b = &self.bodies[i];
        match b.kind {
            KIND_GROUND => [b.radius_m, 1.0, b.radius_m],
            KIND_AVATAR => [0.6, 1.8, 0.6],
            _ => [b.radius_m; 3],
        }
    }

    // ----- input ------------------------------------------------------------

    fn poll(&mut self) {
        loop {
            let mut res = [1u32, 24, 0, 0, 0, 0];
            // SAFETY: both buffers are live guest memory of the stated sizes.
            let st = unsafe { host_input_poll(pm(self.input.as_mut_ptr()), (self.input.len() * 8) as i32, pm(res.as_mut_ptr()), 24) };
            if st == BUFFER_TOO_SMALL {
                let need = res[4] as usize;
                if need > 1 << 22 {
                    return;
                }
                self.input = vec![0; need.div_ceil(8)];
                continue;
            }
            if st != SUCCESS {
                return;
            }
            break;
        }
        let b: &[u8] = unsafe { core::slice::from_raw_parts(self.input.as_ptr() as *const u8, self.input.len() * 8) };
        let n = rd_u32(b, 8) as usize;
        let evs: Vec<(u16, u32, i32, i32)> = (0..n)
            .map(|i| {
                let at = 16 + 32 * i;
                (u16::from_le_bytes([b[at], b[at + 1]]), rd_u32(b, at + 4), rd_i32(b, at + 24), rd_i32(b, at + 28))
            })
            .collect();
        for (kind, code, x, y) in evs {
            self.event(kind, code, x, y);
        }
    }

    fn event(&mut self, kind: u16, code: u32, x: i32, y: i32) {
        let key = |c: u32| match c {
            0x1A | 0x52 => Some(0),
            0x04 | 0x50 => Some(1),
            0x16 | 0x51 => Some(2),
            0x07 | 0x4F => Some(3),
            _ => None,
        };
        match kind {
            1 => {
                if let Some(k) = key(code) {
                    self.keys[k] = true;
                }
                match code {
                    0x09 => self.fly(Target::Entity(AVATAR), 14f64.log10(), Some(0.38)),
                    0x0A => self.fly(Target::Entity(0), 9.42, Some(1.553)),
                    _ => {}
                }
            }
            2 => {
                if let Some(k) = key(code) {
                    self.keys[k] = false;
                }
            }
            3 => {
                if let Some((lx, ly)) = self.cam.last {
                    let (dx, dy) = ((x - lx) as f64, (y - ly) as f64);
                    if self.cam.drag[0] {
                        self.cam.yaw -= dx * 0.005;
                        self.cam.pitch = (self.cam.pitch + dy * 0.005).clamp(-1.553, 1.553);
                    } else if self.cam.drag[2] {
                        self.pan(dx, dy);
                    }
                }
                self.cam.last = Some((x, y));
            }
            4 | 5 => {
                if (code as usize) < 3 {
                    self.cam.drag[code as usize] = kind == 4;
                }
                self.cam.last = Some((x, y));
            }
            6 => {
                let lo = self.min_logd();
                self.cam.logd = (self.cam_logd() + y as f64 / 1000.0 * 0.08).clamp(lo, 10.0);
                self.cam.fly_to_logd = self.cam.logd;
                if self.cam.fly_from.is_some() {
                    self.cam.fly_from = None;
                }
            }
            7 if x == 0 => {
                self.keys = [false; 4];
                self.cam.drag = [false; 3];
            }
            _ => {}
        }
    }

    fn min_logd(&self) -> f64 {
        match self.cam.target {
            Target::Entity(i) => (self.bodies[i].radius_m * 1.6).max(1.0).log10().min(10.0),
            Target::Point(_) => 0.0,
        }
    }

    fn pan(&mut self, dx: f64, dy: f64) {
        let here = self.target_pos();
        let d = 10f64.powf(self.cam.logd);
        let k = d * 2.0 * (FOV_Y / 2.0).tan() / self.height_px.max(1.0);
        let (fwd, right) = self.cam.heading();
        let m = [(-right[0] * dx + fwd[0] * dy) * k, 0.0, (-right[2] * dx + fwd[2] * dy) * k];
        self.cam.target = Target::Point(here.add_m(m));
        self.cam.fly_from = None;
    }

    fn fly(&mut self, to: Target, logd: f64, pitch: Option<f64>) {
        let from = self.target_pos();
        self.cam.fly_from = Some((from, self.cam.logd));
        self.cam.fly_to_logd = logd.clamp(0.0, 10.0);
        self.cam.fly_k = 0;
        self.cam.fly_t0_us = self.cam.now_us;
        self.cam.target = to;
        if let Some(pt) = pitch {
            self.cam.pitch = pt;
        }
    }

    fn raw_target(&self) -> WPos {
        match self.cam.target {
            Target::Entity(i) => self.pos(i, self.state.tick),
            Target::Point(p) => p,
        }
    }

    fn fly_progress(&self) -> f64 {
        let by_frames = self.cam.fly_k as f64 / FLY_FRAMES as f64;
        let by_time = match (self.cam.fly_t0_us, self.cam.now_us) {
            (Some(a), Some(b)) => (b - a) as f64 / FLY_US,
            _ => 0.0,
        };
        by_frames.max(by_time).min(1.0)
    }

    fn fly_t(&self) -> f64 {
        let t = self.fly_progress();
        t * t * (3.0 - 2.0 * t)
    }

    fn target_pos(&self) -> WPos {
        let to = self.raw_target();
        match self.cam.fly_from {
            Some((from, _)) => {
                let d = to.sub_m(&from);
                let t = self.fly_t();
                from.add_m([d[0] * t, d[1] * t, d[2] * t])
            }
            None => to,
        }
    }

    fn cam_logd(&self) -> f64 {
        match self.cam.fly_from {
            Some((_, l0)) => l0 + (self.cam.fly_to_logd - l0) * self.fly_t(),
            None => self.cam.logd,
        }
    }

    fn eye(&self) -> (WPos, WPos) {
        let tgt = self.target_pos();
        let d = 10f64.powf(self.cam_logd());
        let (cp, sp) = (self.cam.pitch.cos(), self.cam.pitch.sin());
        let off = [d * cp * self.cam.yaw.sin(), d * sp, d * cp * self.cam.yaw.cos()];
        (tgt.add_m(off), tgt)
    }

    // ----- ticks --------------------------------------------------------------

    fn tick_once(&mut self) -> i32 {
        let next = self.state.tick + 1;
        let mut v = None;
        if let Some((first, recs)) = &self.replay {
            if next >= *first && ((next - first) as usize) < recs.len() {
                v = Some(recs[(next - first) as usize]);
            } else {
                self.replay = None;
            }
        }
        let v = v.unwrap_or_else(|| {
            let (fwd, right) = self.cam.heading();
            let f = (self.keys[0] as i32 - self.keys[2] as i32) as f64;
            let r = (self.keys[3] as i32 - self.keys[1] as i32) as f64;
            let mut dx = fwd[0] * f + right[0] * r;
            let mut dz = fwd[2] * f + right[2] * r;
            let l = (dx * dx + dz * dz).sqrt();
            if l > 1e-9 {
                dx /= l;
                dz /= l;
            }
            let speed = 6.0 / 60.0 * Q; // 6 m/s
            [(dx * speed).round() as i32, 0, (dz * speed).round() as i32]
        });
        let mut st = self.state;
        st.tick = next;
        if v != [0, 0, 0] {
            let moved = st.avatar.add_q([v[0] as i64, v[1] as i64, v[2] as i64]);
            let rel = moved.sub_m(&ground_pos());
            if rel[0].abs() <= PATCH_HALF_M && rel[2].abs() <= PATCH_HALF_M {
                st.avatar = moved;
            }
            st.facing = [v[0], v[2]];
        }
        self.state = st;
        self.hash = st.hash();
        log_push(&mut self.log, next, v);
        SUCCESS
    }

    fn tick(&mut self) -> i32 {
        self.poll();
        self.tick_once()
    }

    fn frame(&mut self) -> i32 {
        self.poll();
        // SAFETY: no arguments.
        let now = unsafe { host_time_monotonic_us() };
        if now >= 0 {
            if let Some(last) = self.last_us {
                self.acc += (now - last).clamp(0, 250_000) * 60;
                let mut steps = 0;
                while self.acc >= 1_000_000 && steps < 4 {
                    let s = self.tick_once();
                    if s != SUCCESS {
                        return s;
                    }
                    self.acc -= 1_000_000;
                    steps += 1;
                }
                if self.acc >= 1_000_000 {
                    self.acc %= 1_000_000;
                }
            }
            self.last_us = Some(now);
            self.cam.now_us = Some(now);
        }
        if self.cam.fly_from.is_some() {
            self.cam.fly_k += 1;
            if self.fly_progress() >= 1.0 {
                self.cam.fly_from = None;
                self.cam.logd = self.cam.fly_to_logd;
            }
        }
        self.present();
        SUCCESS
    }

    // ----- presentation -----------------------------------------------------

    fn refresh_surface(&mut self) {
        let mut out = [1u32, 24, 0, 0, 0, 0];
        // SAFETY: 24-byte out record.
        if unsafe { host_surface_info(pm(out.as_mut_ptr()), 24) } == SUCCESS && out[2] > 0 && out[3] > 0 {
            self.aspect = out[2] as f64 / out[3] as f64;
            self.height_px = out[3] as f64;
        }
    }

    fn present(&mut self) {
        if self.meshes.is_empty() {
            return;
        }
        self.refresh_surface();
        let t = self.state.tick;
        let (eye, tgt) = self.eye();
        let origin = eye.sector_origin();
        let e = eye.sub_m(&origin);
        let c = tgt.sub_m(&origin);
        let view = look_at(e, c);
        let d = 10f64.powf(self.cam_logd());
        let near = (d * 0.002).clamp(0.02, 1.0e7);
        let proj = perspective(FOV_Y, self.aspect, near, 1.0e11);
        let n = self.bodies.len();
        let mut w = W::default();
        w.header();
        w.u32(n as u32);
        w.u32(2);
        self.frame_id += 1;
        w.u64(self.frame_id);
        for k in 0..3 {
            w.i64(origin.s[k]);
        }
        for v in view.iter().chain(proj.iter()) {
            w.f32(*v as f32);
        }
        w.f32(1.0);
        w.u32(0);
        for i in 0..n {
            let b = self.bodies[i];
            let r = self.pos(i, t).sub_m(&origin);
            let q = self.rot(i, t);
            let s = self.scale(i);
            w.u32(self.meshes[b.mesh]);
            w.u32(self.materials[b.material]);
            for k in 0..3 {
                w.f32(r[k] as f32);
            }
            for k in 0..4 {
                w.f32(q[k] as f32);
            }
            for k in 0..3 {
                w.f32(s[k] as f32);
            }
        }
        // Point light at the star (camera-sector-relative position).
        let star = WPos::default().sub_m(&origin);
        w.u32(2);
        w.0.extend_from_slice(&[255, 236, 200, 255]);
        for k in 0..3 {
            w.f32(star[k] as f32);
        }
        w.f32(6.0e16);
        w.f32(0.0);
        w.u32(0);
        // Dim cool fill (directional, vector = travel direction).
        w.u32(1);
        w.0.extend_from_slice(&[120, 150, 190, 255]);
        for v in [0.3f32, -0.8, 0.5] {
            w.f32(v);
        }
        w.f32(0.08);
        w.f32(0.0);
        w.u32(0);
        let bytes = w.finish();
        let a = aligned(&bytes);
        // SAFETY: host copies the packet before returning (§14.2).
        self.render_status = unsafe { host_gpu_submit(p(a.as_ptr()), bytes.len() as i32) };
    }

    fn create_resources(&mut self) -> Result<(), i32> {
        let meshes = [sphere(40, 20), rock(), quad(16.0), cube()];
        for m in meshes {
            let a = aligned(&m);
            let mut h = 0u32;
            // SAFETY: host reads the desc and writes one u32.
            let st = unsafe { host_gpu_create_mesh(p(a.as_ptr()), m.len() as i32, pm(&mut h)) };
            if st != SUCCESS {
                return Err(st);
            }
            self.meshes.push(h);
        }
        let tex = grid_texture();
        let a = aligned(&tex);
        let mut th = 0u32;
        // SAFETY: as above.
        let st = unsafe { host_gpu_create_texture(p(a.as_ptr()), tex.len() as i32, pm(&mut th)) };
        if st != SUCCESS {
            return Err(st);
        }
        let mats: [(u32, [u8; 4], u8, u8); 9] = [
            (0, [255, 214, 130, 255], 0, 255),
            (0, [92, 150, 196, 255], 0, 150),
            (0, [196, 128, 84, 255], 0, 200),
            (0, [216, 192, 140, 255], 0, 180),
            (0, [110, 176, 150, 255], 0, 140),
            (0, [176, 168, 154, 255], 0, 230),
            (0, [138, 126, 110, 255], 0, 240),
            (th, [255, 255, 255, 255], 0, 220),
            (0, [232, 194, 90, 255], 160, 90),
        ];
        for (tex, rgba, metal, rough) in mats {
            let mut w = W::default();
            w.header();
            w.u32(tex);
            w.0.extend_from_slice(&rgba);
            w.u8(metal);
            w.u8(rough);
            w.u8(0);
            w.u8(0);
            w.u32(0);
            let d = w.finish();
            let a = aligned(&d);
            let mut h = 0u32;
            // SAFETY: as above.
            let st = unsafe { host_gpu_create_material(p(a.as_ptr()), d.len() as i32, pm(&mut h)) };
            if st != SUCCESS {
                return Err(st);
            }
            self.materials.push(h);
        }
        Ok(())
    }

    // ----- inspection -------------------------------------------------------

    fn inspect(&mut self) -> i32 {
        let t = self.state.tick;
        let (eye, _) = self.eye();
        let n = self.bodies.len();
        let mut w = W::default();
        w.0.extend_from_slice(b"VINS");
        w.u16(1);
        w.u16(80);
        w.u32(n as u32);
        w.u32(0);
        w.u64(t);
        for k in 0..3 {
            w.i64(eye.s[k]);
        }
        for k in 0..3 {
            w.i32(eye.l[k]);
        }
        w.u32(0);
        for i in 0..n {
            let b = self.bodies[i];
            let pos = self.pos(i, t);
            w.u32(i as u32);
            w.u32(GENERATION);
            w.u32(b.parent);
            w.u32(b.kind);
            for k in 0..3 {
                w.i64(pos.s[k]);
            }
            for k in 0..3 {
                w.i32(pos.l[k]);
            }
            w.i32((self.scale(i)[0].min(32767.0) * Q).round() as i32);
            for c in self.rot(i, t) {
                w.i32((c * (1u64 << 30) as f64).round() as i32);
            }
            let mut flags = 0;
            if self.focus == Some(i) {
                flags |= 1;
            }
            if matches!(self.cam.target, Target::Entity(j) if j == i) {
                flags |= 2;
            }
            w.u32(flags);
            w.u32(0);
        }
        self.inspect = w.0;
        self.inspect.len() as i32
    }

    fn set_focus(&mut self, index: u32, generation: u32) -> i32 {
        if index == u32::MAX {
            self.focus = None;
            return SUCCESS;
        }
        let i = index as usize;
        if i >= self.bodies.len() {
            return NOT_FOUND;
        }
        if generation != GENERATION {
            return STALE_HANDLE;
        }
        self.focus = Some(i);
        let r = self.bodies[i].radius_m;
        let logd = match self.bodies[i].kind {
            KIND_AVATAR => 14f64.log10(),
            KIND_GROUND => (r * 3.0).log10(),
            _ => (r * 7.0).log10(),
        };
        self.fly(Target::Entity(i), logd, None);
        SUCCESS
    }

    // ----- persistence -------------------------------------------------------

    fn take_snapshot(&mut self) -> i32 {
        let mut w = W::default();
        w.0.extend_from_slice(b"OSNP");
        w.u16(1);
        w.u16(0);
        w.0.extend_from_slice(&self.state.bytes()[4..]);
        w.0.extend_from_slice(&self.hash);
        self.snapshot = w.0;
        self.snapshot.len() as i32
    }

    fn scratch(&mut self, len: i32) -> i32 {
        if !(0..=1 << 26).contains(&len) {
            return 0;
        }
        let words = (len as usize).div_ceil(8).max(1);
        if self.scratch.len() < words {
            self.scratch = vec![0; words];
        }
        p(self.scratch.as_ptr())
    }

    fn scratch_bytes(&self, len: i32) -> Option<Vec<u8>> {
        if len < 0 || len as usize > self.scratch.len() * 8 {
            return None;
        }
        // SAFETY: within the scratch allocation.
        Some(unsafe { core::slice::from_raw_parts(self.scratch.as_ptr() as *const u8, len as usize) }.to_vec())
    }

    fn restore(&mut self, len: i32) -> i32 {
        let Some(b) = self.scratch_bytes(len) else { return INVALID_ARGUMENT };
        if b.len() != SNAP_LEN || &b[0..4] != b"OSNP" || b[4..8] != [1, 0, 0, 0] {
            return INVALID_ARGUMENT;
        }
        let mut st = State::initial();
        st.tick = rd_u64(&b, 8);
        for k in 0..3 {
            st.avatar.s[k] = rd_i64(&b, 16 + 8 * k);
            st.avatar.l[k] = rd_i32(&b, 40 + 4 * k);
        }
        st.facing = [rd_i32(&b, 52), rd_i32(&b, 56)];
        let h = st.hash();
        if b[60..92] != h || st.avatar.l.iter().any(|&l| !(-HALF_Q..HALF_Q).contains(&(l as i64))) {
            return INVALID_ARGUMENT;
        }
        self.state = st;
        self.hash = h;
        // Keep the log prefix up to the restored tick when it is there.
        let mut keep = empty_log();
        if let Some((first, recs)) = parse_log(&self.log) {
            if first == 1 && st.tick as usize <= recs.len() {
                keep = self.log[..VCIL_HEADER + st.tick as usize * VCIL_RECORD].to_vec();
                let n = st.tick as u32;
                keep[8..12].copy_from_slice(&n.to_le_bytes());
            }
        }
        self.log = keep;
        self.replay = None;
        // The frame clock (last_us, acc) is loop state, not world state: it
        // is left alone, so restore + continue lines up with an
        // uninterrupted run.
        SUCCESS
    }

    fn set_replay(&mut self, len: i32) -> i32 {
        let Some(b) = self.scratch_bytes(len) else { return INVALID_ARGUMENT };
        match parse_log(&b) {
            Some(r) => {
                self.replay = Some(r);
                SUCCESS
            }
            None => INVALID_ARGUMENT,
        }
    }
}

// ---------------------------------------------------------------------------
// Matrices (column-major, right-handed, clip z in [0, 1])
// ---------------------------------------------------------------------------

fn look_at(e: [f64; 3], c: [f64; 3]) -> [f64; 16] {
    let sub = |a: [f64; 3], b: [f64; 3]| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    let nrm = |a: [f64; 3]| {
        let l = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt().max(1e-30);
        [a[0] / l, a[1] / l, a[2] / l]
    };
    let cross = |a: [f64; 3], b: [f64; 3]| [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    let dot = |a: [f64; 3], b: [f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let f = nrm(sub(c, e));
    let s = nrm(cross(f, [0.0, 1.0, 0.0]));
    let u = cross(s, f);
    [s[0], u[0], -f[0], 0.0, s[1], u[1], -f[1], 0.0, s[2], u[2], -f[2], 0.0, -dot(s, e), -dot(u, e), dot(f, e), 1.0]
}

fn perspective(fovy: f64, aspect: f64, n: f64, f: f64) -> [f64; 16] {
    let t = 1.0 / (fovy / 2.0).tan();
    [t / aspect, 0.0, 0.0, 0.0, 0.0, t, 0.0, 0.0, 0.0, 0.0, f / (n - f), -1.0, 0.0, 0.0, n * f / (n - f), 0.0]
}

// ---------------------------------------------------------------------------
// Meshes and texture
// ---------------------------------------------------------------------------

fn mesh_desc(format: u32, verts: &[f32], idx: &[u32]) -> Vec<u8> {
    let stride = if format == 2 { 8 } else { 3 };
    let mut w = W::default();
    w.header();
    w.u32(format);
    w.u32((verts.len() / stride) as u32);
    w.u32(idx.len() as u32);
    w.u32(0);
    for v in verts {
        w.f32(*v);
    }
    for i in idx {
        w.u32(*i);
    }
    w.finish()
}

fn sphere(seg: u32, rings: u32) -> Vec<u8> {
    let mut v = Vec::new();
    let mut ix = Vec::new();
    for r in 0..=rings {
        let th = PI * r as f64 / rings as f64;
        for s in 0..=seg {
            let ph = 2.0 * PI * s as f64 / seg as f64;
            let n = [th.sin() * ph.cos(), th.cos(), -th.sin() * ph.sin()];
            v.extend_from_slice(&[n[0] as f32, n[1] as f32, n[2] as f32, n[0] as f32, n[1] as f32, n[2] as f32]);
            v.extend_from_slice(&[s as f32 / seg as f32, r as f32 / rings as f32]);
        }
    }
    for r in 0..rings {
        for s in 0..seg {
            let a = r * (seg + 1) + s;
            let b = a + seg + 1;
            ix.extend_from_slice(&[a, b, a + 1, a + 1, b, b + 1]);
        }
    }
    mesh_desc(2, &v, &ix)
}

/// Low-poly rock: an octahedron subdivided once, radially jittered,
/// position-only (format 1, flat-shaded by the host).
fn rock() -> Vec<u8> {
    let base: [[f64; 3]; 6] = [[1., 0., 0.], [-1., 0., 0.], [0., 1., 0.], [0., -1., 0.], [0., 0., 1.], [0., 0., -1.]];
    let faces = [[0, 2, 4], [4, 2, 1], [1, 2, 5], [5, 2, 0], [4, 3, 0], [1, 3, 4], [5, 3, 1], [0, 3, 5]];
    let mut pts: Vec<[f64; 3]> = base.to_vec();
    let mut tris = Vec::new();
    let mid = |a: usize, b: usize, pts: &mut Vec<[f64; 3]>| {
        let m = [(pts[a][0] + pts[b][0]) / 2.0, (pts[a][1] + pts[b][1]) / 2.0, (pts[a][2] + pts[b][2]) / 2.0];
        let l = (m[0] * m[0] + m[1] * m[1] + m[2] * m[2]).sqrt();
        pts.push([m[0] / l, m[1] / l, m[2] / l]);
        pts.len() - 1
    };
    for f in faces {
        let (a, b, c) = (f[0], f[1], f[2]);
        let ab = mid(a, b, &mut pts);
        let bc = mid(b, c, &mut pts);
        let ca = mid(c, a, &mut pts);
        tris.extend_from_slice(&[[a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]]);
    }
    let mut x = SEED ^ 0xA57E;
    let mut v = Vec::new();
    let mut ix = Vec::new();
    let jit: Vec<f64> = (0..pts.len()).map(|_| 0.72 + 0.5 * splitmix(&mut x)).collect();
    for t in tris {
        for k in t {
            let q = pts[k];
            v.extend_from_slice(&[(q[0] * jit[k]) as f32, (q[1] * jit[k] * 0.8) as f32, (q[2] * jit[k]) as f32]);
            ix.push(ix.len() as u32);
        }
    }
    mesh_desc(1, &v, &ix)
}

fn quad(uv: f32) -> Vec<u8> {
    let v = [
        -1., 0., -1., 0., 1., 0., 0., 0., //
        -1., 0., 1., 0., 1., 0., 0., uv, //
        1., 0., 1., 0., 1., 0., uv, uv, //
        1., 0., -1., 0., 1., 0., uv, 0.,
    ];
    mesh_desc(2, &v, &[0, 1, 2, 0, 2, 3])
}

fn cube() -> Vec<u8> {
    let mut v = Vec::new();
    let mut ix = Vec::new();
    let faces: [([f32; 3], [f32; 3], [f32; 3]); 6] = [
        ([1., 0., 0.], [0., 0., -1.], [0., 1., 0.]),
        ([-1., 0., 0.], [0., 0., 1.], [0., 1., 0.]),
        ([0., 1., 0.], [1., 0., 0.], [0., 0., -1.]),
        ([0., -1., 0.], [1., 0., 0.], [0., 0., 1.]),
        ([0., 0., 1.], [1., 0., 0.], [0., 1., 0.]),
        ([0., 0., -1.], [-1., 0., 0.], [0., 1., 0.]),
    ];
    for (n, u, w) in faces {
        let base = (v.len() / 8) as u32;
        for (a, b) in [(-1., -1.), (1., -1.), (1., 1.), (-1., 1.)] {
            for k in 0..3 {
                v.push((n[k] + u[k] * a + w[k] * b) * 0.5);
            }
            v.extend_from_slice(&n);
            v.extend_from_slice(&[(a + 1.) / 2., (b + 1.) / 2.]);
        }
        ix.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
    }
    mesh_desc(2, &v, &ix)
}

fn grid_texture() -> Vec<u8> {
    let n = 64u32;
    let mut w = W::default();
    w.header();
    w.u32(n);
    w.u32(n);
    w.u32(1);
    w.u32(0);
    for y in 0..n {
        for x in 0..n {
            let major = x == 0 || y == 0;
            let minor = x % 8 == 0 || y % 8 == 0;
            let px: [u8; 4] = if major {
                [232, 194, 90, 255]
            } else if minor {
                [58, 92, 88, 255]
            } else {
                [20, 46, 46, 255]
            };
            w.0.extend_from_slice(&px);
        }
    }
    w.finish()
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn init() -> i32 {
    let Ok(mut g) = SPIRIT.0.try_borrow_mut() else { return INTERNAL_ERROR };
    if g.is_some() {
        return INVALID_ARGUMENT;
    }
    let mut s = Spirit::new();
    s.refresh_surface();
    *g = Some(s);
    SUCCESS
}

#[no_mangle]
pub extern "C" fn tick() -> i32 {
    with(INTERNAL_ERROR, |s| s.tick())
}

#[no_mangle]
pub extern "C" fn frame() -> i32 {
    with(INTERNAL_ERROR, |s| s.frame())
}

#[no_mangle]
pub extern "C" fn state_hash_ptr() -> i32 {
    with(0, |s| p(s.hash.as_ptr()))
}

#[no_mangle]
pub extern "C" fn world_tick() -> i64 {
    with(-1, |s| s.state.tick as i64)
}

#[no_mangle]
pub extern "C" fn snapshot() -> i32 {
    with(INTERNAL_ERROR, |s| s.take_snapshot())
}

#[no_mangle]
pub extern "C" fn snapshot_ptr() -> i32 {
    with(0, |s| p(s.snapshot.as_ptr()))
}

#[no_mangle]
pub extern "C" fn scratch_ptr(len: i32) -> i32 {
    with(0, |s| s.scratch(len))
}

#[no_mangle]
pub extern "C" fn restore(len: i32) -> i32 {
    with(INTERNAL_ERROR, |s| s.restore(len))
}

#[no_mangle]
pub extern "C" fn input_log_ptr() -> i32 {
    with(0, |s| p(s.log.as_ptr()))
}

#[no_mangle]
pub extern "C" fn input_log_len() -> i32 {
    with(0, |s| s.log.len() as i32)
}

#[no_mangle]
pub extern "C" fn set_replay(len: i32) -> i32 {
    with(INTERNAL_ERROR, |s| s.set_replay(len))
}

#[no_mangle]
pub extern "C" fn set_focus(index: u32, generation: u32) -> i32 {
    with(INTERNAL_ERROR, |s| s.set_focus(index, generation))
}

#[no_mangle]
pub extern "C" fn inspect() -> i32 {
    with(INTERNAL_ERROR, |s| s.inspect())
}

#[no_mangle]
pub extern "C" fn inspect_ptr() -> i32 {
    with(0, |s| p(s.inspect.as_ptr()))
}

#[no_mangle]
pub extern "C" fn render_status() -> i32 {
    with(INTERNAL_ERROR, |s| s.render_status)
}
