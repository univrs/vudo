//! Roadmap V5: a signed run record.
//!
//! The record is a hashed core (what makes the run reproducible) inside a
//! signed envelope (who signed it, where, when, and who replayed it). The
//! core's content address is the SHA-256 of its canonical JSON, so two
//! nodes that replay one run produce identical cores.
//!
//! Oracles (roadmap "done when"): replaying a record reproduces every
//! checkpoint hash; a record whose VM commit differs from the running VM is
//! refused before replay. Negative oracles: a changed checkpoint, module,
//! signature or core never passes; a world that cannot replay never gets a
//! record.

use std::collections::BTreeMap;
use std::path::PathBuf;

use ed25519_dalek::SigningKey;
use vudo_vm::world::driver::{DriverConfig, WorldDriver, WorldScript};
use vudo_vm::world::record::{
    replay_record, Checkpoint, RecordError, RunCore, RunInputs, RunRecord, CORE_SCHEMA,
};

const CUBE: &str = "demos/cube/vendor/cube.wasm";
const CUBE_GOLDEN: &str = "demos/cube/vendor/script_state_hash.hex";
const COUNTER: &str = "demos/abi-conformance/vendor/counter.wasm";
const VM: &str = "0123456789abcdef0123456789abcdef01234567";

fn read(rel: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    std::fs::read(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn config() -> DriverConfig {
    DriverConfig::granting(&WorldDriver::world_capabilities())
}

fn inputs(seed: &str) -> RunInputs {
    RunInputs {
        dol_source: None,
        compiler: "dol 0.8.5".into(),
        vm_commit: VM.into(),
        seed: Some(seed.into()),
        parameters: BTreeMap::from([("fixed_hz".to_string(), "60".to_string())]),
        checkpoint_every: 100,
    }
}

/// The cube's scripted session (634 ticks), recorded.
fn cube_core(seed: &str) -> RunCore {
    let wasm = read(CUBE);
    let script = WorldScript::from_json(
        &String::from_utf8(read("vudo/vudo_vm/tests/fixtures/cube.script.json")).unwrap(),
    )
    .unwrap();
    let mut live = WorldDriver::new(&wasm, config()).unwrap();
    let out = live.run_script(&script).unwrap();
    let log = live.input_log().unwrap().unwrap();
    RunCore::from_run(&wasm, &log, &out, &inputs(seed), config()).unwrap()
}

fn key(b: u8) -> SigningKey {
    SigningKey::from_bytes(&[b; 32])
}

#[test]
fn a_record_holds_every_core_field_with_checkpoints_through_the_last_tick() {
    let core = cube_core("C0BE5EED00000001");
    assert_eq!(core.schema, CORE_SCHEMA);
    assert_eq!(core.vm_commit, VM);
    assert_eq!(core.abi.module, "vudo_world_v1");
    assert_eq!(core.abi.toml_sha256.len(), 64);
    assert_eq!(core.dol_source_sha256, None);
    let ticks: Vec<u64> = core.checkpoints.iter().map(|c| c.tick).collect();
    assert_eq!(ticks, vec![100, 200, 300, 400, 500, 600, 634]);
    let golden = String::from_utf8(read(CUBE_GOLDEN)).unwrap();
    assert_eq!(core.checkpoints.last().unwrap().state_hash, golden.trim());
    assert!(core.events.is_empty(), "the cube records no events");
    assert!(core.observables.is_empty() && core.checked_by.is_empty());
}

#[test]
fn replaying_a_record_reproduces_every_checkpoint_hash() {
    let core = cube_core("C0BE5EED00000001");
    let out = replay_record(&read(CUBE), &core, config(), VM).unwrap();
    assert_eq!(out.tick, Some(634));
}

#[test]
fn a_changed_checkpoint_fails_the_replay_at_its_tick() {
    let mut core = cube_core("C0BE5EED00000001");
    core.checkpoints[2].state_hash = "00".repeat(32);
    match replay_record(&read(CUBE), &core, config(), VM) {
        Err(RecordError::Checkpoint { tick, .. }) => assert_eq!(tick, 300),
        other => panic!("expected a checkpoint mismatch at 300, got {other:?}"),
    }
}

#[test]
fn a_record_from_another_vm_is_refused_before_replay() {
    let core = cube_core("C0BE5EED00000001");
    // Garbage module bytes: the refusal must come before any instantiation.
    let err = replay_record(b"not wasm", &core, config(), "ffffffff").unwrap_err();
    assert!(
        matches!(err, RecordError::VmMismatch { ref recorded, ref running }
            if recorded == VM && running == "ffffffff"),
        "{err:?}"
    );
}

#[test]
fn a_record_replayed_against_another_module_is_refused() {
    let core = cube_core("C0BE5EED00000001");
    let err = replay_record(&read(COUNTER), &core, config(), VM).unwrap_err();
    assert!(matches!(err, RecordError::ModuleMismatch { .. }), "{err:?}");
}

#[test]
fn the_same_run_gives_the_same_content_address_and_a_changed_input_does_not() {
    let (a, b) = (cube_core("C0BE5EED00000001"), cube_core("C0BE5EED00000001"));
    assert_eq!(a.to_canonical_json(), b.to_canonical_json());
    assert_eq!(a.content_hash(), b.content_hash());
    assert_ne!(
        a.content_hash(),
        cube_core("C0BE5EED00000002").content_hash()
    );
}

#[test]
fn the_canonical_json_round_trips_to_the_same_core_and_address() {
    let core = cube_core("C0BE5EED00000001");
    let back = RunCore::from_json(&core.to_canonical_json()).unwrap();
    assert_eq!(back, core);
    assert_eq!(back.content_hash(), core.content_hash());
}

#[test]
fn the_envelope_signs_the_core_without_changing_its_address() {
    let core = cube_core("C0BE5EED00000001");
    let address = core.content_hash();
    let a = RunRecord::sign(core.clone(), &key(1), "node-a", "2026-12-23T08:00:00Z");
    let b = RunRecord::sign(core, &key(2), "node-b", "2026-12-24T09:30:00Z");
    a.verify().unwrap();
    b.verify().unwrap();
    assert_eq!(a.core_sha256, b.core_sha256);
    assert_eq!(a.core_sha256, hex(&address));
}

#[test]
fn a_changed_core_or_signature_fails_verification() {
    let rec = RunRecord::sign(
        cube_core("C0BE5EED00000001"),
        &key(1),
        "node-a",
        "2026-12-23T08:00:00Z",
    );
    let mut core_changed = rec.clone();
    core_changed.core.checkpoints[0] = Checkpoint {
        tick: 100,
        state_hash: "11".repeat(32),
    };
    assert!(core_changed.verify().is_err());
    let mut sig_changed = rec.clone();
    sig_changed.signature.replace_range(0..2, "00");
    if sig_changed.signature == rec.signature {
        sig_changed.signature.replace_range(0..2, "ff");
    }
    assert!(sig_changed.verify().is_err());
}

#[test]
fn a_replayer_attests_a_record_it_reproduced() {
    let mut rec = RunRecord::sign(
        cube_core("C0BE5EED00000001"),
        &key(1),
        "node-a",
        "2026-12-23T08:00:00Z",
    );
    replay_record(&read(CUBE), &rec.core, config(), VM).unwrap();
    rec.attest(&key(3), "node-c", VM);
    rec.verify().unwrap();
    assert_eq!(rec.attestations.len(), 1);
    let mut forged = rec.clone();
    forged.attestations[0].vm_commit = "ffffffff".into();
    assert!(
        forged.verify().is_err(),
        "an attestation covers its VM commit"
    );
}

#[test]
fn a_world_that_cannot_replay_gets_no_record() {
    let wasm = read(COUNTER);
    let mut live = WorldDriver::new(&wasm, config()).unwrap();
    let out = live.run_ticks(12).unwrap();
    let log = live.input_log().unwrap().unwrap();
    let err = RunCore::from_run(&wasm, &log, &out, &inputs("00"), config()).unwrap_err();
    assert!(matches!(err, RecordError::Replay(_)), "{err:?}");
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
