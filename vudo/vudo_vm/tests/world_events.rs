//! Roadmap V2: events recorded in the world log. VCIL v3 event records
//! (kind bit 15) are written by the guest at its committed tick, through its
//! own runtime or the `vcil_record_event` export the driver calls. They are
//! never kernel input; replay regenerates them and the driver compares them
//! with the original log's.
//!
//! Oracles: a replay reproduces the same events at the same ticks; an event
//! that was not in the original run, or one missing from the replay, fails
//! the replay; a guest whose log cannot hold events refuses them instead of
//! dropping them.

use std::path::PathBuf;

use vudo_vm::world::driver::{
    vcil_events, vcil_last_tick, DriverConfig, DriverError, NewEvent, WorldDriver, WorldEvent,
    EVENT_OBSERVABLE,
};

fn read(rel: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    std::fs::read(&p).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

const CUBE: &str = "demos/cube/vendor/cube.wasm";
const ORRERY: &str = "demos/godseye/vendor/orrery.wasm";

fn orrery() -> WorldDriver {
    WorldDriver::new(
        &read(ORRERY),
        DriverConfig::granting(&WorldDriver::world_capabilities()),
    )
    .unwrap()
}

/// A deterministic event source: an observable on every third committed
/// tick, with the tick as its subject.
fn every_third(tick: u64) -> Vec<NewEvent> {
    if tick.is_multiple_of(3) {
        vec![NewEvent::new(
            EVENT_OBSERVABLE,
            0,
            tick as u32,
            [tick as i32, -1, 7],
        )]
    } else {
        vec![]
    }
}

fn observable(tick: u64) -> WorldEvent {
    WorldEvent {
        tick,
        kind: EVENT_OBSERVABLE,
        aux: 0,
        subject: tick as u32,
        value: [tick as i32, -1, 7],
    }
}

#[test]
fn a_recorded_event_lands_in_the_log_and_the_outcome_at_its_tick() {
    let mut d = orrery();
    d.run_ticks(4).unwrap();
    let at = d.world_tick().unwrap().unwrap();
    d.record_event(&NewEvent::new(EVENT_OBSERVABLE, 0, 9, [1, 2, 3]))
        .unwrap();
    let out = d.run_ticks(2).unwrap();

    let want = vec![WorldEvent {
        tick: at,
        kind: EVENT_OBSERVABLE,
        aux: 0,
        subject: 9,
        value: [1, 2, 3],
    }];
    assert_eq!(out.events, want);
    let log = d.input_log().unwrap().unwrap();
    assert_eq!(u16::from_le_bytes([log[4], log[5]]), 3);
    assert_eq!(vcil_events(&log).unwrap(), want);
    // The last record is an input record; events do not move the end tick.
    assert_eq!(Some(vcil_last_tick(&log).unwrap()), out.tick);
}

#[test]
fn replay_reproduces_the_same_events_at_the_same_ticks() {
    let mut live = orrery();
    live.set_event_source(every_third);
    let out = live.run_ticks(10).unwrap();
    let log = live.input_log().unwrap().unwrap();
    let ticks: Vec<u64> = out.events.iter().map(|e| e.tick).collect();
    assert_eq!(ticks, vec![3, 6, 9]);
    assert_eq!(
        out.events,
        ticks.iter().map(|&t| observable(t)).collect::<Vec<_>>()
    );

    let mut replay = orrery();
    replay.set_event_source(every_third);
    let again = replay.replay_vcil(&log).unwrap();
    assert_eq!(again.events, out.events);
    assert_eq!(again.state_hash, out.state_hash);
    assert_eq!(replay.input_log().unwrap().unwrap(), log);
}

#[test]
fn an_event_not_in_the_original_run_fails_the_replay() {
    let mut live = orrery();
    live.set_event_source(every_third);
    live.run_ticks(10).unwrap();
    let log = live.input_log().unwrap().unwrap();

    // The replay records one event the original run did not.
    let mut extra = orrery();
    extra.set_event_source(|t| {
        let mut v = every_third(t);
        if t == 5 {
            v.push(NewEvent::new(EVENT_OBSERVABLE, 0, 99, [0, 0, 0]));
        }
        v
    });
    match extra.replay_vcil(&log) {
        Err(DriverError::ReplayDiverged(m)) => {
            assert!(m.contains("tick 5"), "{m}");
            assert!(m.contains("not in the original"), "{m}");
        }
        other => panic!("expected ReplayDiverged, got {other:?}"),
    }

    // The replay misses one the original run recorded.
    let mut missing = orrery();
    missing.set_event_source(|t| if t == 6 { vec![] } else { every_third(t) });
    match missing.replay_vcil(&log) {
        Err(DriverError::ReplayDiverged(m)) => {
            assert!(m.contains("tick 6"), "{m}");
            assert!(m.contains("missing from the replay"), "{m}");
        }
        other => panic!("expected ReplayDiverged, got {other:?}"),
    }
}

#[test]
fn a_guest_whose_log_cannot_hold_events_refuses_them() {
    // The cube writes VCIL v1, which has no event records.
    let mut d = WorldDriver::new(
        &read(CUBE),
        DriverConfig::granting(&WorldDriver::world_capabilities()),
    )
    .unwrap();
    d.run_ticks(2).unwrap();
    let e = d
        .record_event(&NewEvent::new(EVENT_OBSERVABLE, 0, 1, [0, 0, 0]))
        .unwrap_err();
    assert!(e.to_string().contains("vcil_record_event"), "{e}");
    let out = d.run_ticks(1).unwrap();
    assert!(out.events.is_empty());
}

#[test]
fn an_event_kind_without_the_event_bit_is_refused() {
    let mut d = orrery();
    d.run_ticks(1).unwrap();
    assert!(d
        .record_event(&NewEvent::new(0x0001, 0, 0, [0, 0, 0]))
        .is_err());
    assert!(d.run_ticks(1).unwrap().events.is_empty());
}
