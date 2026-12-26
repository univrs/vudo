//! RFC 0010 §3.4: run records hold segments.
//!
//! A long run is cut into segments at snapshots. A segment is one run core
//! whose `segment` field names the previous core's address, the tick and
//! state hash it starts from, and the SHA-256 of the snapshot it restores.
//! The snapshot bytes travel beside the core (Ardeshir, 2026-12-26), so a
//! core stays small and a node may keep or drop snapshots on its own.
//!
//! Oracles: every segment replays alone from its snapshot; the segments'
//! checkpoints and events, joined, are the whole run's; one segment that
//! covers the whole run is the whole-run core byte for byte. Negative
//! oracles: a changed or swapped snapshot is refused before anything runs,
//! a broken or reordered chain never verifies, a segment whose start hash
//! is not its snapshot's never replays, and a segment is never replayed as
//! if it started from `init`.

use std::collections::BTreeMap;
use std::path::PathBuf;

use vudo_vm::world::driver::{DriverConfig, Outcome, WorldDriver, WorldScript};
use vudo_vm::world::record::{
    record_segments, replay_record, replay_segment, verify_chain, RecordError, RunCore, RunInputs,
    Segment, CORE_SCHEMA, CORE_SCHEMA_V2,
};

const CUBE: &str = "demos/cube/vendor/cube.wasm";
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

/// The cube's scripted session (634 ticks): its log and outcome.
fn live() -> (Vec<u8>, Vec<u8>, Outcome) {
    let wasm = read(CUBE);
    let script = WorldScript::from_json(
        &String::from_utf8(read("vudo/vudo_vm/tests/fixtures/cube.script.json")).unwrap(),
    )
    .unwrap();
    let mut d = WorldDriver::new(&wasm, config()).unwrap();
    let out = d.run_script(&script).unwrap();
    let log = d.input_log().unwrap().unwrap();
    (wasm, log, out)
}

fn segments(every: u64) -> (Vec<u8>, Vec<Segment>, RunCore) {
    let (wasm, log, out) = live();
    let whole = RunCore::from_run(&wasm, &log, &out, &inputs(), config()).unwrap();
    let segs = record_segments(&wasm, &log, &out, &inputs(), config(), every).unwrap();
    (wasm, segs, whole)
}

fn cores(segs: &[Segment]) -> Vec<RunCore> {
    segs.iter().map(|s| s.core.clone()).collect()
}

#[test]
fn segments_replay_alone_and_join_to_the_whole_run() {
    let (wasm, segs, whole) = segments(200);
    // Cut at 200, 400 and 600; the run ends at 634.
    let ends: Vec<u64> = segs
        .iter()
        .map(|s| s.core.checkpoints.last().unwrap().tick)
        .collect();
    assert_eq!(ends, [200, 400, 600, 634]);
    assert!(segs[0].core.segment.is_none() && segs[0].snapshot.is_none());
    for (i, s) in segs.iter().enumerate().skip(1) {
        let start = s
            .core
            .segment
            .as_ref()
            .expect("a later segment has a start");
        assert_eq!(start.tick, ends[i - 1]);
        assert_eq!(
            s.core.schema, CORE_SCHEMA_V2,
            "a segment field makes the core /2"
        );
        assert!(s.snapshot.is_some());
    }
    assert_eq!(
        segs[0].core.schema, CORE_SCHEMA,
        "the first segment is a plain /1 core"
    );

    verify_chain(&cores(&segs)).unwrap();
    for s in &segs {
        let out = replay_segment(&wasm, &s.core, s.snapshot.as_deref(), config(), VM).unwrap();
        assert_eq!(
            out.state_hash_hex(),
            s.core.checkpoints.last().unwrap().state_hash
        );
    }

    let joined_checkpoints: Vec<_> = segs
        .iter()
        .flat_map(|s| s.core.checkpoints.clone())
        .filter(|c| c.tick % 100 == 0 || c.tick == 634)
        .collect();
    assert_eq!(joined_checkpoints, whole.checkpoints);
    let joined_events: Vec<_> = segs.iter().flat_map(|s| s.core.events.clone()).collect();
    assert_eq!(joined_events, whole.events);

    // Round trip: a segment core parses back to itself.
    let core = &segs[2].core;
    assert_eq!(
        &RunCore::from_json(&core.to_canonical_json()).unwrap(),
        core
    );
}

#[test]
fn one_segment_over_the_whole_run_is_the_whole_run_core() {
    let (_, segs, whole) = segments(1_000);
    assert_eq!(segs.len(), 1);
    assert_eq!(segs[0].core.to_canonical_json(), whole.to_canonical_json());
}

#[test]
fn segment_ticks_zero_is_refused() {
    let (wasm, log, out) = live();
    let err = record_segments(&wasm, &log, &out, &inputs(), config(), 0).unwrap_err();
    assert!(matches!(err, RecordError::Invalid(_)), "{err}");
}

#[test]
fn a_changed_or_swapped_snapshot_is_refused_before_anything_runs() {
    let (wasm, segs, _) = segments(200);
    let mut changed = segs[1].snapshot.clone().unwrap();
    let mid = changed.len() / 2;
    changed[mid] ^= 1;
    for (what, snap) in [
        ("changed", Some(changed.as_slice())),
        ("swapped", segs[2].snapshot.as_deref()),
        ("missing", None),
    ] {
        let err = replay_segment(&wasm, &segs[1].core, snap, config(), VM).unwrap_err();
        assert!(
            matches!(err, RecordError::Invalid(ref m) if m.contains("snapshot")),
            "{what}: {err}"
        );
    }
    // The first segment starts from init and takes no snapshot.
    let err = replay_segment(
        &wasm,
        &segs[0].core,
        segs[1].snapshot.as_deref(),
        config(),
        VM,
    )
    .unwrap_err();
    assert!(matches!(err, RecordError::Invalid(_)), "{err}");
}

#[test]
fn a_start_hash_that_is_not_the_snapshots_never_replays() {
    let (wasm, segs, _) = segments(200);
    let mut core = segs[1].core.clone();
    core.segment.as_mut().unwrap().state_hash =
        segs[2].core.segment.as_ref().unwrap().state_hash.clone();
    let err = replay_segment(&wasm, &core, segs[1].snapshot.as_deref(), config(), VM).unwrap_err();
    assert!(
        matches!(err, RecordError::Checkpoint { tick: 200, .. }),
        "{err}"
    );
}

#[test]
fn a_broken_or_reordered_chain_never_verifies() {
    let (_, segs, _) = segments(200);
    let chain = cores(&segs);

    let mut swapped = chain.clone();
    swapped.swap(1, 2);
    assert!(verify_chain(&swapped).is_err(), "reordered");

    let mut gap = chain.clone();
    gap.remove(1);
    assert!(verify_chain(&gap).is_err(), "a missing segment");

    let mut link = chain.clone();
    link[2].segment.as_mut().unwrap().previous_core_sha256 = "00".repeat(32);
    assert!(verify_chain(&link).is_err(), "a wrong previous address");

    // Only the start hash changes: segment 1's address, which segment 2
    // names, stays the same, so this is caught by the hash link alone.
    let mut hash = chain.clone();
    hash[2].segment.as_mut().unwrap().state_hash = "11".repeat(32);
    let err = verify_chain(&hash).unwrap_err();
    assert!(
        matches!(err, RecordError::Checkpoint { tick: 400, .. }),
        "a start hash that is not the previous segment's end: {err}"
    );

    let mut tick = chain.clone();
    tick[2].segment.as_mut().unwrap().tick = 401;
    assert!(
        verify_chain(&tick).is_err(),
        "a start tick that is not the previous end"
    );

    let mut module = chain.clone();
    module[2].compiler = "dol 0.0.0".into();
    let err = verify_chain(&module).unwrap_err();
    assert!(
        matches!(err, RecordError::Invalid(ref m) if m.contains("same module")),
        "a segment on another compiler: {err}"
    );

    let mut start = chain.clone();
    start.remove(0);
    assert!(
        verify_chain(&start).is_err(),
        "a chain that does not start at init"
    );

    assert!(verify_chain(&[]).is_err(), "an empty chain");
}

#[test]
fn a_segment_is_not_replayed_as_a_whole_run() {
    let (wasm, segs, _) = segments(200);
    let err = replay_record(&wasm, &segs[1].core, config(), VM).unwrap_err();
    assert!(
        matches!(err, RecordError::Invalid(ref m) if m.contains("segment")),
        "{err}"
    );
}
