//! Roadmap V3 on a compiled DOL world (decision 6, 2026-12-22).
//!
//! `world_rules.rs` drives hand-written WAT. This drives the worlds the DOL
//! compiler emits for univrs-dol `worlds/spirits/counter-rule` (roadmap L3),
//! vendored into the abi-conformance demo so CI fails if they drift from
//! univrs-dol main. `counter.wasm` breaks `counter.in_range` (rule index 0)
//! at tick 7 only; `counter-ok.wasm` is the same world without the glitch.
//!
//! The native host runs the same files in univrs-dol
//! `worlds/host/native/tests/spirit_counter_rule.rs`; these oracles repeat
//! its facts on the VM's own driver: one violation event at tick 7 with
//! subject 0, none for the twin, the documented state hash at every tick,
//! and the same events, fuel and hash on every run.

use std::path::PathBuf;

use sha2::{Digest, Sha256};
use vudo_vm::world::driver::{
    DriverConfig, Outcome, WorldDriver, WorldEvent, EVENT_RULE_VIOLATION,
};

const TICKS: u64 = 12;

fn world(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../demos/abi-conformance/vendor")
        .join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The 44-byte record `commit` in counter.dol hashes.
fn expected_hash(tick: u64, count: i64) -> [u8; 32] {
    let mut rec = b"vudo.world.state.v1\0CRUL".to_vec();
    rec.extend_from_slice(&1u16.to_le_bytes());
    rec.extend_from_slice(&0u16.to_le_bytes());
    rec.extend_from_slice(&tick.to_le_bytes());
    rec.extend_from_slice(&count.to_le_bytes());
    Sha256::digest(&rec).into()
}

/// `init`, then `TICKS` ticks, checking the state hash after each.
fn run(name: &str, glitch_tick: Option<u64>) -> Outcome {
    let mut d = WorldDriver::new(
        &world(name),
        DriverConfig::granting(&WorldDriver::world_capabilities()),
    )
    .unwrap();
    d.init().unwrap();
    let mut count = 0i64;
    for t in 1..=TICKS {
        d.tick().unwrap();
        count = if Some(t) == glitch_tick {
            count + 11
        } else {
            (count + 1) % 10
        };
        assert_eq!(
            d.state_hash().unwrap(),
            expected_hash(t, count),
            "{name}: state hash at tick {t}"
        );
    }
    d.outcome().unwrap()
}

#[test]
fn the_compiled_world_logs_its_broken_rule_once_at_tick_7_and_keeps_running() {
    let out = run("counter.wasm", Some(7));
    assert_eq!(
        out.events,
        vec![WorldEvent {
            tick: 7,
            kind: EVENT_RULE_VIOLATION,
            aux: 0,
            subject: 0, // counter.in_range sorts before counter.nonnegative
            value: [0, 0, 0],
        }]
    );
}

#[test]
fn the_twin_without_the_glitch_logs_no_event() {
    let out = run("counter-ok.wasm", None);
    assert_eq!(out.events, vec![]);
}

#[test]
fn the_compiled_world_gives_the_same_events_fuel_and_hash_every_run() {
    let (a, b) = (run("counter.wasm", Some(7)), run("counter.wasm", Some(7)));
    assert_eq!(a.events, b.events);
    assert_eq!(a.fuel, b.fuel);
    assert_eq!(a.state_hash, b.state_hash);
}
