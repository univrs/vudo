//! C-ABI (pointer/len) shim over the Track A World Kernel
//! (`univrs-dol/worlds/kernel`) for `wasm32-unknown-unknown`.
//!
//! The browser demo and `run.mjs` load the built module with plain
//! `WebAssembly.instantiate`; there is no wasm-bindgen and no import. All
//! state lives in one module-global [`Shim`]. Every byte layout, hash input
//! and arithmetic decision comes from the kernel crate unchanged; this file
//! only selects a scenario (manifest + input script) and copies bytes out.
//!
//! Scenarios:
//!
//! * [`SCENARIO_APPENDIX_A`]: the Appendix A minimal milestone, the same
//!   manifest, instance and single spawn input as
//!   `univrs-dol/worlds/examples/empty/main.rs`.
//! * [`SCENARIO_CONFORMANCE`]: the normative `conformance.small` manifest
//!   and 10,000-tick input script of `worlds/kernel/tests/common/mod.rs`
//!   (golden `empty_world`, `manifest_world_id`, `ten_thousand_ticks`).
//! * [`SCENARIO_SMALL_WORLD`]: the snapshot fixture of
//!   `worlds/kernel/tests/snapshot_conformance.rs`: script ticks 1-3, then
//!   despawn `(1, 0)` at tick 4 (golden `small_world` hash and snapshot).
//!
//! Status codes returned by the exports are listed on each function.

#![deny(missing_docs)]

use std::cell::RefCell;

use world_kernel::manifest::{PROFILE_A_ID, PROFILE_A_VERSION};
use world_kernel::systems::core_systems;
use world_kernel::*;

/// Appendix A "empty world" (examples/empty).
pub const SCENARIO_APPENDIX_A: u32 = 0;
/// `conformance.small` with the normative 10,000-tick script.
pub const SCENARIO_CONFORMANCE: u32 = 1;
/// `conformance.small` small-world snapshot fixture.
pub const SCENARIO_SMALL_WORLD: u32 = 2;

const ONE: i32 = 1 << 16;
const PLAYER_A: [u8; 32] = [0xAA; 32];
const PLAYER_B: [u8; 32] = [0xBB; 32];

/// Bytes per entity record written by [`wk_entities`].
pub const ENTITY_RECORD_BYTES: usize = 32;

/// Manifest of `worlds/examples/empty/main.rs`.
pub fn appendix_a_manifest() -> WorldManifest {
    WorldManifest {
        name: "empty".to_string(),
        profile_id: PROFILE_A_ID,
        profile_version: PROFILE_A_VERSION,
        tick_rate_hz: 60,
        max_catchup_steps: 4,
        budgets: Budgets {
            initial_wasm_pages: 1,
            persistent_arena_bytes: 16384,
            simulation_arena_bytes: 16384,
            frame_arena_bytes: 16384,
            max_entities: 1,
            max_components: 2,
            max_staged_effects: 1,
            max_render_items: 1,
            max_lights: 0,
            max_uploads_per_frame: 0,
            max_fuel_per_tick: 16,
        },
        bounds: Fixed::from_raw(10 << 16),
        gravity: Vec3::ZERO,
        rng_seed: 0,
    }
}

/// Normative manifest of `worlds/kernel/tests/common/mod.rs`.
pub fn conformance_manifest() -> WorldManifest {
    WorldManifest {
        name: "conformance.small".to_string(),
        profile_id: PROFILE_A_ID,
        profile_version: PROFILE_A_VERSION,
        tick_rate_hz: 60,
        max_catchup_steps: 4,
        budgets: Budgets {
            initial_wasm_pages: 16,
            persistent_arena_bytes: 65536,
            simulation_arena_bytes: 65536,
            frame_arena_bytes: 65536,
            max_entities: 16,
            max_components: 32,
            max_staged_effects: 8,
            max_render_items: 64,
            max_lights: 4,
            max_uploads_per_frame: 4,
            max_fuel_per_tick: 1000,
        },
        bounds: Fixed::from_raw(256 * ONE),
        gravity: Vec3::from_raw(0, -1024, 0),
        rng_seed: 0x5EED_0000_0000_0001,
    }
}

fn input(tick: u64, player: [u8; 32], sequence: u32, command: Command) -> InputRecord {
    InputRecord {
        tick,
        player,
        sequence,
        command,
    }
}

fn spawn(position: Vec3, velocity: Vec3) -> Command {
    Command::Spawn { position, velocity }
}

/// The normative 10,000-tick input script (`tests/common/mod.rs::script`).
pub fn conformance_script(tick: u64) -> Vec<InputRecord> {
    let mut v = Vec::new();
    match tick {
        1 => {
            v.push(input(
                1,
                PLAYER_A,
                0,
                spawn(Vec3::from_raw(0, 10 * ONE, 0), Vec3::from_raw(ONE, 0, 0)),
            ));
            v.push(input(
                1,
                PLAYER_A,
                1,
                spawn(
                    Vec3::from_raw(-5 * ONE, 20 * ONE, 3 * ONE),
                    Vec3::from_raw(0, ONE / 2, -ONE / 4),
                ),
            ));
            v.push(input(
                1,
                PLAYER_B,
                0,
                spawn(
                    Vec3::from_raw(100 * ONE, 50 * ONE, -100 * ONE),
                    Vec3::from_raw(-2 * ONE, ONE, 3 * ONE / 4),
                ),
            ));
        }
        2500 => v.push(input(
            tick,
            PLAYER_B,
            0,
            Command::Despawn(EntityId {
                index: 0,
                generation: 0,
            }),
        )),
        2600 => v.push(input(
            tick,
            PLAYER_B,
            0,
            spawn(Vec3::ZERO, Vec3::from_raw(ONE / 4, 3 * ONE, 0)),
        )),
        4000 => v.push(input(
            tick,
            PLAYER_A,
            0,
            Command::SetVelocity(
                EntityId {
                    index: 2,
                    generation: 0,
                },
                Vec3::from_raw(0, 3 * ONE, 0),
            ),
        )),
        _ => {}
    }
    if tick.is_multiple_of(1000) {
        v.push(input(
            tick,
            PLAYER_A,
            7,
            Command::Emit {
                class: EffectClass::Network,
                payload: tick,
            },
        ));
    }
    v
}

/// Inputs for `tick` in `scenario`.
pub fn scenario_inputs(scenario: u32, tick: u64) -> Vec<InputRecord> {
    match scenario {
        SCENARIO_APPENDIX_A if tick == 1 => vec![input(
            1,
            [0; 32],
            0,
            spawn(Vec3::ZERO, Vec3::from_raw(1 << 16, 0, 0)),
        )],
        SCENARIO_CONFORMANCE => conformance_script(tick),
        SCENARIO_SMALL_WORLD if tick <= 3 => conformance_script(tick),
        SCENARIO_SMALL_WORLD if tick == 4 => vec![input(
            4,
            PLAYER_A,
            0,
            Command::Despawn(EntityId {
                index: 1,
                generation: 0,
            }),
        )],
        _ => Vec::new(),
    }
}

/// Builds a fresh world for `scenario` at tick 0.
pub fn new_world(scenario: u32) -> Result<World, String> {
    let (manifest, host) = match scenario {
        SCENARIO_APPENDIX_A => (appendix_a_manifest(), HostId([0; 32])),
        SCENARIO_CONFORMANCE | SCENARIO_SMALL_WORLD => (conformance_manifest(), HostId([0x11; 32])),
        _ => return Err(format!("unknown scenario {scenario}")),
    };
    let instance = InstanceId::derive(&manifest.world_id(), &host, 0);
    World::initialize(manifest, instance, core_systems()).map_err(|e| format!("{e:?}"))
}

/// Module-global state.
#[derive(Default)]
struct Shim {
    scenario: u32,
    world: Option<World>,
    outbox: Outbox,
    hash: [u8; 32],
    world_id: [u8; 32],
    out: Vec<u8>,
    input: Vec<u8>,
    error: String,
}

impl Shim {
    fn refresh(&mut self) {
        if let Some(w) = &self.world {
            self.hash = w.state_hash().0;
            self.world_id = w.world_id().0;
        }
    }
}

thread_local! {
    static SHIM: RefCell<Shim> = RefCell::new(Shim::default());
}

fn with<R>(f: impl FnOnce(&mut Shim) -> R) -> R {
    SHIM.with(|s| f(&mut s.borrow_mut()))
}

/// Initializes a fresh world for `scenario`. Returns 0, or -1 if the
/// scenario is unknown or initialization fails (see [`wk_error_ptr`]).
#[no_mangle]
pub extern "C" fn wk_init(scenario: u32) -> i32 {
    with(|s| match new_world(scenario) {
        Ok(w) => {
            s.scenario = scenario;
            s.world = Some(w);
            s.outbox = Outbox::default();
            s.error.clear();
            s.refresh();
            0
        }
        Err(e) => {
            s.error = e;
            -1
        }
    })
}

/// Executes up to `n` ticks with the scenario's input script. Stops at the
/// first failed tick (state unchanged, epoch advanced, error recorded).
/// Returns the number of ticks committed, or -1 if no world exists.
#[no_mangle]
pub extern "C" fn wk_tick(n: u32) -> i32 {
    with(|s| {
        let scenario = s.scenario;
        let Some(w) = s.world.as_mut() else {
            s.error = "no world: call wk_init first".into();
            return -1;
        };
        let mut done = 0i32;
        for _ in 0..n {
            let t = w.tick() + 1;
            match w.execute_tick(scenario_inputs(scenario, t), &mut s.outbox) {
                Ok(_) => done += 1,
                Err(e) => {
                    s.error = format!("tick {t}: {e:?}");
                    break;
                }
            }
        }
        s.refresh();
        done
    })
}

/// Committed tick, or -1 if no world exists.
#[no_mangle]
pub extern "C" fn wk_tick_count() -> i64 {
    with(|s| s.world.as_ref().map_or(-1, |w| w.tick() as i64))
}

/// Execution epoch (advances on failed ticks and restores).
#[no_mangle]
pub extern "C" fn wk_epoch() -> i64 {
    with(|s| s.world.as_ref().map_or(-1, |w| w.epoch() as i64))
}

/// Number of live entities.
#[no_mangle]
pub extern "C" fn wk_live_count() -> u32 {
    with(|s| {
        s.world
            .as_ref()
            .map_or(0, |w| w.state().live_count() as u32)
    })
}

/// Number of failed ticks recorded by the kernel.
#[no_mangle]
pub extern "C" fn wk_failure_count() -> u32 {
    with(|s| s.world.as_ref().map_or(0, |w| w.failures().len() as u32))
}

/// Pointer to the 32-byte committed state hash (SnapshotId).
#[no_mangle]
pub extern "C" fn wk_hash_ptr() -> *const u8 {
    with(|s| s.hash.as_ptr())
}

/// Pointer to the 32-byte WorldId.
#[no_mangle]
pub extern "C" fn wk_world_id_ptr() -> *const u8 {
    with(|s| s.world_id.as_ptr())
}

/// Encodes the canonical snapshot into the output buffer and returns its
/// length (0 if no world). Read it at [`wk_out_ptr`].
#[no_mangle]
pub extern "C" fn wk_snapshot() -> u32 {
    with(|s| {
        s.out = s.world.as_ref().map(World::snapshot).unwrap_or_default();
        s.out.len() as u32
    })
}

/// Writes one 32-byte record per live entity into the output buffer, in
/// canonical order: index u32, generation u32, position x/y/z i32 and
/// velocity x/y/z i32 (raw Q16.16), little-endian. Returns the count.
#[no_mangle]
pub extern "C" fn wk_entities() -> u32 {
    with(|s| {
        let mut out = Vec::new();
        let mut n = 0;
        if let Some(w) = &s.world {
            for (id, b) in w.state().entities() {
                for v in [id.index, id.generation] {
                    out.extend_from_slice(&v.to_le_bytes());
                }
                for f in [b.position, b.velocity] {
                    for c in [f.x, f.y, f.z] {
                        out.extend_from_slice(&c.raw().to_le_bytes());
                    }
                }
                n += 1;
            }
        }
        s.out = out;
        n
    })
}

/// Pointer to the output buffer filled by [`wk_snapshot`] / [`wk_entities`].
#[no_mangle]
pub extern "C" fn wk_out_ptr() -> *const u8 {
    with(|s| s.out.as_ptr())
}

/// Resizes the input buffer to `len` bytes (zeroed) and returns its
/// pointer. The caller writes snapshot bytes there before [`wk_restore`].
#[no_mangle]
pub extern "C" fn wk_input_alloc(len: u32) -> *mut u8 {
    with(|s| {
        s.input = vec![0; len as usize];
        s.input.as_mut_ptr()
    })
}

/// Restores the input buffer into a freshly initialized world of the
/// current scenario (as `examples/empty` does). All-or-nothing: on error
/// the current world is kept. Returns 0, -1 without a world, or the
/// 1-based `RestoreError` code listed in `RESTORE_ERRORS` of the demo.
#[no_mangle]
pub extern "C" fn wk_restore() -> i32 {
    with(|s| {
        let mut fresh = match new_world(s.scenario) {
            Ok(w) => w,
            Err(e) => {
                s.error = e;
                return -1;
            }
        };
        match fresh.restore(&s.input) {
            Ok(_) => {
                s.world = Some(fresh);
                s.error.clear();
                s.refresh();
                0
            }
            Err(e) => {
                let code = restore_error_code(&e);
                s.error = format!("restore: {e:?}");
                code
            }
        }
    })
}

/// 1-based code of a `RestoreError`, in declaration order.
pub fn restore_error_code(e: &RestoreError) -> i32 {
    match e {
        RestoreError::BadLength => 1,
        RestoreError::BadMagic => 2,
        RestoreError::UnsupportedMajor(_) => 3,
        RestoreError::UnsupportedMinor(_) => 4,
        RestoreError::ReservedNonZero(_) => 5,
        RestoreError::WorldMismatch => 6,
        RestoreError::ProfileMismatch => 7,
        RestoreError::KernelMismatch => 8,
        RestoreError::TooManySlots => 9,
        RestoreError::InvalidSlot(_) => 10,
        RestoreError::LiveCountMismatch => 11,
        RestoreError::Invalid(_) => 12,
        RestoreError::NonCanonical => 13,
        RestoreError::HashMismatch => 14,
    }
}

/// Pointer to the last error message (UTF-8).
#[no_mangle]
pub extern "C" fn wk_error_ptr() -> *const u8 {
    with(|s| s.error.as_ptr())
}

/// Length of the last error message.
#[no_mangle]
pub extern "C" fn wk_error_len() -> u32 {
    with(|s| s.error.len() as u32)
}

#[cfg(test)]
mod tests {
    //! Native (Track A, x86-64) run of the same shim paths `run.mjs` drives
    //! on wasm32. Goldens are read from the vendored copies.
    use super::*;

    fn golden(name: &str) -> String {
        let p = format!("{}/../vendor/{name}", env!("CARGO_MANIFEST_DIR"));
        std::fs::read_to_string(&p)
            .unwrap_or_else(|_| panic!("{p}"))
            .trim()
            .to_string()
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn native_shim_matches_goldens() {
        let mut w = new_world(SCENARIO_CONFORMANCE).unwrap();
        assert_eq!(
            hex(&w.world_id().0),
            golden("world_hash/manifest_world_id.hex")
        );
        assert_eq!(hex(&w.state_hash().0), golden("world_hash/empty_world.hex"));
        let mut out = Outbox::default();
        while w.tick() < 10_000 {
            let t = w.tick() + 1;
            w.execute_tick(scenario_inputs(SCENARIO_CONFORMANCE, t), &mut out)
                .unwrap();
        }
        assert_eq!(
            hex(&w.state_hash().0),
            golden("world_hash/ten_thousand_ticks.hex")
        );

        let mut s = new_world(SCENARIO_SMALL_WORLD).unwrap();
        for t in 1..=4 {
            s.execute_tick(scenario_inputs(SCENARIO_SMALL_WORLD, t), &mut out)
                .unwrap();
        }
        assert_eq!(hex(&s.state_hash().0), golden("world_hash/small_world.hex"));
        assert_eq!(hex(&s.snapshot()), golden("world_snapshot/small_world.hex"));
    }

    #[test]
    fn c_abi_restore_rejects_bit_flip() {
        assert_eq!(wk_init(SCENARIO_APPENDIX_A), 0);
        assert_eq!(wk_tick(1), 1);
        let n = wk_snapshot() as usize;
        let snap = with(|s| s.out.clone());
        assert_eq!(snap.len(), n);
        let p = wk_input_alloc(n as u32);
        with(|s| s.input.copy_from_slice(&snap));
        let _ = p;
        assert_eq!(wk_restore(), 0);
        wk_input_alloc(n as u32);
        with(|s| {
            s.input.copy_from_slice(&snap);
            s.input[n / 2] ^= 1;
        });
        assert_ne!(wk_restore(), 0);
        assert_eq!(wk_tick_count(), 1);
    }
}
