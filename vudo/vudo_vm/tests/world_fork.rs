//! Roadmap V6: fork a run from a snapshot.
//!
//! A fork replays its parent's VCIL log to tick T (the parent's checkpoint
//! there must match), then runs its own tail of inputs on a new branch id.
//! The child's record carries a fork point: the parent's core address, the
//! tick and the state hash where it left, and the branch id.
//!
//! Oracles (roadmap "done when"): a fork with no change reproduces the
//! parent's later hashes; a fork with one change diverges and records its
//! parent. Negative oracles: a fork never starts from a tick the parent did
//! not checkpoint, never rewrites the parent's past, and a child whose
//! shared past or fork point was altered never verifies.

use std::collections::BTreeMap;
use std::path::PathBuf;

use vudo_vm::world::driver::{DriverConfig, WorldDriver, WorldScript};
use vudo_vm::world::record::{
    first_divergence, fork_run, replay_record, verify_fork, ForkSpec, RecordError, RunCore,
    RunInputs,
};

const CUBE: &str = "demos/cube/vendor/cube.wasm";
const VM: &str = "0123456789abcdef0123456789abcdef01234567";
const HEADER: usize = 48;
const RECORD: usize = 32;
const AT: u64 = 300;

fn read(rel: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    std::fs::read(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn config() -> DriverConfig {
    DriverConfig::granting(&WorldDriver::world_capabilities())
}

fn inputs() -> RunInputs {
    RunInputs {
        dol_source: None,
        compiler: "dol 0.9.0".into(),
        vm_commit: VM.into(),
        seed: Some("C0BE5EED00000001".into()),
        parameters: BTreeMap::new(),
        checkpoint_every: 100,
    }
}

/// The cube's scripted session (634 ticks), recorded.
fn parent() -> RunCore {
    let wasm = read(CUBE);
    let script = WorldScript::from_json(
        &String::from_utf8(read("vudo/vudo_vm/tests/fixtures/cube.script.json")).unwrap(),
    )
    .unwrap();
    let mut live = WorldDriver::new(&wasm, config()).unwrap();
    let out = live.run_script(&script).unwrap();
    let log = live.input_log().unwrap().unwrap();
    RunCore::from_run(&wasm, &log, &out, &inputs(), config()).unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn tick_of(r: &[u8]) -> u64 {
    u64::from_le_bytes(r[0..8].try_into().unwrap())
}

/// The parent's records after `AT`: the tail a no-change fork replays.
fn parent_tail(p: &RunCore) -> Vec<u8> {
    let log = unhex(&p.vcil_log);
    log[HEADER..]
        .as_chunks::<RECORD>()
        .0
        .iter()
        .filter(|r| tick_of(*r) > AT)
        .flatten()
        .copied()
        .collect()
}

fn spec(tail: Vec<u8>) -> ForkSpec {
    ForkSpec {
        at_tick: AT,
        tail,
        branch: "b1".into(),
    }
}

fn fork(p: &RunCore, tail: Vec<u8>) -> Result<RunCore, RecordError> {
    fork_run(&read(CUBE), p, &spec(tail), &inputs(), config(), VM)
}

/// The parent's tail with one input changed. The cube's kernel log holds
/// one record per tick with the movement axes held at that tick; the change
/// releases the movement for one tick (all axes zero, an input the log
/// already holds at many other ticks). Returns the tail and that tick.
fn changed_tail(p: &RunCore) -> (Vec<u8>, u64) {
    let mut tail = parent_tail(p);
    let i = tail
        .as_chunks::<RECORD>()
        .0
        .iter()
        .position(|r| r[16..].iter().any(|b| *b != 0))
        .expect("the cube moves after the fork tick");
    let tick = tick_of(&tail[i * RECORD..]);
    tail[i * RECORD + 16..(i + 1) * RECORD].fill(0);
    (tail, tick)
}

#[test]
fn a_fork_with_no_change_reproduces_the_parents_later_hashes() {
    let p = parent();
    let child = fork(&p, parent_tail(&p)).unwrap();
    assert_eq!(child.checkpoints, p.checkpoints);
    assert_eq!(child.vcil_log, p.vcil_log);
    assert_eq!(first_divergence(&p, &child), None);
    let at = child.fork.as_ref().unwrap();
    assert_eq!(at.parent_core_sha256, hex(&p.content_hash()));
    assert_eq!((at.tick, at.branch.as_str()), (AT, "b1"));
    verify_fork(&child, &p).unwrap();
}

#[test]
fn a_fork_with_one_change_diverges_and_records_its_parent() {
    let p = parent();
    let (tail, changed_at) = changed_tail(&p);
    let child = fork(&p, tail).unwrap();
    let shared: Vec<_> = child.checkpoints.iter().filter(|c| c.tick <= AT).collect();
    let before: Vec<_> = p.checkpoints.iter().filter(|c| c.tick <= AT).collect();
    assert_eq!(shared, before, "the shared past is the parent's");
    // The branches part at the first checkpoint after the changed input.
    let next = p
        .checkpoints
        .iter()
        .map(|c| c.tick)
        .find(|t| *t >= changed_at)
        .unwrap();
    assert_eq!(first_divergence(&p, &child), Some(next));
    let at = child.fork.as_ref().unwrap();
    assert_eq!(at.parent_core_sha256, hex(&p.content_hash()));
    let parent_at = p.checkpoints.iter().find(|c| c.tick == AT).unwrap();
    assert_eq!(at.state_hash, parent_at.state_hash);
    verify_fork(&child, &p).unwrap();
    // The child is a run record like any other: it replays on its own.
    replay_record(&read(CUBE), &child, config(), VM).unwrap();
}

#[test]
fn a_core_without_a_fork_keeps_its_canonical_json_and_address() {
    let p = parent();
    let json = String::from_utf8(p.to_canonical_json()).unwrap();
    assert!(p.fork.is_none() && !json.contains("\"fork\""));
    assert_eq!(
        RunCore::from_json(json.as_bytes()).unwrap().content_hash(),
        p.content_hash()
    );
}

#[test]
fn a_fork_starts_only_from_a_tick_the_parent_checkpointed() {
    let p = parent();
    let mut s = spec(parent_tail(&p));
    s.at_tick = 250;
    let err = fork_run(&read(CUBE), &p, &s, &inputs(), config(), VM).unwrap_err();
    assert!(matches!(err, RecordError::Invalid(_)), "{err}");
}

#[test]
fn a_tail_cannot_rewrite_the_parents_past_or_carry_events() {
    let p = parent();
    let mut past = parent_tail(&p);
    past[0..8].copy_from_slice(&AT.to_le_bytes());
    assert!(matches!(fork(&p, past), Err(RecordError::Invalid(_))));
    let mut event = parent_tail(&p);
    event[8..10].copy_from_slice(&0x8001u16.to_le_bytes());
    assert!(matches!(fork(&p, event), Err(RecordError::Invalid(_))));
    let ragged = parent_tail(&p)[..RECORD + 5].to_vec();
    assert!(matches!(fork(&p, ragged), Err(RecordError::Invalid(_))));
}

#[test]
fn a_fork_of_another_parent_or_with_an_altered_past_never_verifies() {
    let p = parent();
    let child = fork(&p, changed_tail(&p).0).unwrap();
    // Another parent: the address does not match.
    let mut other = p.clone();
    other.seed = Some("C0BE5EED00000002".into());
    assert!(verify_fork(&child, &other).is_err());
    // A child whose shared past was rewritten.
    let mut altered = child.clone();
    let mut log = unhex(&altered.vcil_log);
    log[HEADER + 50 * RECORD + 16] ^= 0x40;
    altered.vcil_log = hex(&log);
    assert!(verify_fork(&altered, &p).is_err());
    // A fork point whose hash is not the parent's.
    let mut moved = child.clone();
    moved.fork.as_mut().unwrap().state_hash = "00".repeat(32);
    assert!(verify_fork(&moved, &p).is_err());
    let err = replay_record(&read(CUBE), &moved, config(), VM).unwrap_err();
    assert!(
        matches!(err, RecordError::Checkpoint { tick: AT, .. }),
        "{err}"
    );
    // A core that is not a fork.
    assert!(verify_fork(&p, &p).is_err());
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn a_branch_replays_to_its_fork_hash_even_between_its_own_checkpoints() {
    let p = parent();
    // Every 7 ticks: tick 300 is not one of the child's checkpoints.
    let mut every7 = inputs();
    every7.checkpoint_every = 7;
    let child = fork_run(
        &read(CUBE),
        &p,
        &spec(changed_tail(&p).0),
        &every7,
        config(),
        VM,
    )
    .unwrap();
    assert!(child.checkpoints.iter().all(|c| c.tick != AT));
    replay_record(&read(CUBE), &child, config(), VM).unwrap();
    let mut moved = child.clone();
    moved.fork.as_mut().unwrap().state_hash = "00".repeat(32);
    let err = replay_record(&read(CUBE), &moved, config(), VM).unwrap_err();
    assert!(
        matches!(err, RecordError::Checkpoint { tick: AT, .. }),
        "{err}"
    );
}

#[test]
fn a_forged_checkpoint_at_the_fork_tick_is_not_hidden_by_the_fork_point() {
    let p = parent();
    let mut forged = fork(&p, changed_tail(&p).0).unwrap();
    let c = forged
        .checkpoints
        .iter_mut()
        .find(|c| c.tick == AT)
        .unwrap();
    c.state_hash = "11".repeat(32);
    let err = replay_record(&read(CUBE), &forged, config(), VM).unwrap_err();
    assert!(
        matches!(err, RecordError::Checkpoint { tick: AT, .. }),
        "{err}"
    );
}
