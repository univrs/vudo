//! The shared world driver (RFC 0004 §2.5, D1b) against the vendored demo
//! Spirits: the driver, headless with rendering off, must reach the same
//! golden state hashes as the browser host (`demos/*/run.mjs`) and the
//! univrs-dol native host. These are the N4 oracles.

use std::path::PathBuf;

use vudo_vm::world::driver::{DriverConfig, DriverError, WorldDriver, WorldScript};
use vudo_vm::CapabilityType;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read(rel: &str) -> Vec<u8> {
    std::fs::read(repo().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

fn golden(rel: &str) -> String {
    String::from_utf8(read(rel)).unwrap().trim().to_string()
}

fn script(name: &str) -> WorldScript {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name);
    WorldScript::from_json(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn all_world() -> DriverConfig {
    DriverConfig::granting(&WorldDriver::world_capabilities())
}

const CUBE: &str = "demos/cube/vendor/cube.wasm";
const CUBE_GOLDEN: &str = "demos/cube/vendor/script_state_hash.hex";
const ORRERY: &str = "demos/godseye/vendor/orrery.wasm";
const ORRERY_GOLDEN: &str = "demos/godseye/vendor/script_state_hash.hex";

#[test]
fn cube_script_reaches_golden_headless() {
    let mut d = WorldDriver::new(&read(CUBE), all_world()).unwrap();
    let out = d.run_script(&script("cube.script.json")).unwrap();
    assert_eq!(out.tick, Some(634));
    assert_eq!(out.state_hash_hex(), golden(CUBE_GOLDEN));
    assert!(out.state_hash_hex().starts_with("b4bffdcb"));
    // Rendering off: no packets were recorded.
    assert!(d.sandbox().world().submitted_packets().is_empty());
}

#[test]
fn cube_render_on_gives_the_same_hash() {
    let cfg = DriverConfig {
        render: true,
        ..all_world()
    };
    let mut d = WorldDriver::new(&read(CUBE), cfg).unwrap();
    let out = d.run_script(&script("cube.script.json")).unwrap();
    assert_eq!(d.sandbox().world().submitted_packets().len(), 600);
    assert_eq!(out.state_hash_hex(), golden(CUBE_GOLDEN));
    assert_eq!(out.tick, Some(634));
}

#[test]
fn cube_vcil_replay_reproduces_the_golden() {
    let mut live = WorldDriver::new(&read(CUBE), all_world()).unwrap();
    live.run_script(&script("cube.script.json")).unwrap();
    let log = live
        .input_log()
        .unwrap()
        .expect("cube exports its VCIL log");
    assert_eq!(&log[0..4], b"VCIL");
    assert_eq!(log.len(), 48 + 32 * 634);

    // A fresh instance with no input and no clock: only the log.
    let mut replay = WorldDriver::new(&read(CUBE), all_world()).unwrap();
    let out = replay.replay_vcil(&log).unwrap();
    assert_eq!(out.tick, Some(634));
    assert_eq!(out.state_hash_hex(), golden(CUBE_GOLDEN));
    assert_eq!(replay.input_log().unwrap().unwrap(), log);

    // Negative: a corrupted record is rejected by the guest, not replayed.
    let mut bad = log.clone();
    bad[48 + 32 * 10] ^= 1;
    let mut d = WorldDriver::new(&read(CUBE), all_world()).unwrap();
    assert!(d.replay_vcil(&bad).is_err());
}

#[test]
fn orrery_script_reaches_golden_headless() {
    let mut d = WorldDriver::new(&read(ORRERY), all_world()).unwrap();
    // Orrery frames peak near 2.4e8 fuel each; the default per-call
    // budget (1e9) must cover them.
    let out = d.run_script(&script("orrery.script.json")).unwrap();
    assert_eq!(out.tick, Some(739));
    assert_eq!(out.state_hash_hex(), golden(ORRERY_GOLDEN));
    assert!(out.state_hash_hex().starts_with("fdeb673f"));

    // VCIL v3 replay of the same session (v3 since univrs-dol's event
    // records; the input records are unchanged).
    let log = d.input_log().unwrap().unwrap();
    assert_eq!(u16::from_le_bytes([log[4], log[5]]), 3);
    let mut r = WorldDriver::new(&read(ORRERY), all_world()).unwrap();
    assert_eq!(
        r.replay_vcil(&log).unwrap().state_hash_hex(),
        golden(ORRERY_GOLDEN)
    );
}

#[test]
fn run_ticks_is_deterministic_and_counts_ticks() {
    let a = WorldDriver::new(&read(CUBE), all_world())
        .unwrap()
        .run_ticks(600)
        .unwrap();
    let b = WorldDriver::new(&read(CUBE), all_world())
        .unwrap()
        .run_ticks(600)
        .unwrap();
    // init commits the genesis tick 1; then 600 tick() calls.
    assert_eq!(a.tick, Some(601));
    assert_eq!(a.state_hash, b.state_hash);
    assert!(a.fuel > 0);
}

#[test]
fn run_frames_follows_the_manual_clock() {
    let mut d = WorldDriver::new(&read(CUBE), all_world()).unwrap();
    // 120 frames at 60 Hz = 2 s of clock. The first frame() only sets the
    // guest's clock baseline, so 119 frame intervals = 119 ticks after the
    // genesis tick.
    let out = d.run_frames(120).unwrap();
    assert_eq!(out.tick, Some(120));
}

#[test]
fn world_spirit_without_world_capabilities_is_denied_not_hung() {
    // Negative oracle: no grants at all.
    let err = WorldDriver::new(&read(CUBE), DriverConfig::default())
        .err()
        .expect("must refuse");
    let msg = err.to_string();
    assert!(matches!(err, DriverError::CapabilityDenied(_)), "{msg}");
    assert!(msg.contains("CAPABILITY_DENIED"), "{msg}");
    assert!(
        msg.contains("world_time") && msg.contains("world_input"),
        "{msg}"
    );

    // Render alone is never required: time + input suffice for the hash.
    let cfg = DriverConfig::granting(&[CapabilityType::WorldTime, CapabilityType::WorldInput]);
    let out = WorldDriver::new(&read(CUBE), cfg)
        .unwrap()
        .run_script(&script("cube.script.json"))
        .unwrap();
    assert_eq!(out.state_hash_hex(), golden(CUBE_GOLDEN));
}

#[test]
fn legacy_module_is_not_a_world() {
    let wasm =
        wat::parse_str(r#"(module (func (export "main") (result i64) i64.const 7))"#).unwrap();
    let err = WorldDriver::new(&wasm, all_world()).err().unwrap();
    assert!(matches!(err, DriverError::NotAWorld(_)), "{err}");
}

#[test]
fn fuel_budget_per_call_fails_cleanly() {
    let cfg = DriverConfig {
        fuel_per_call: Some(10),
        ..all_world()
    };
    let mut d = WorldDriver::new(&read(CUBE), cfg).unwrap();
    let err = d.init().expect_err("10 fuel cannot run init");
    assert!(
        matches!(err, DriverError::OutOfFuel { export: "init", .. }),
        "{err}"
    );
}
