//! The streaming log (RFC 0010 §3): a host drains the guest's VCIL log after
//! `init()`, every `frame()` and every `tick()`, so the guest's window never
//! fills, while the driver still reports the whole narrative.
//!
//! The guest below is hand-written WAT that follows the RFC's contract: a
//! VCIL v3 log in a small window (`CAP` records), one input record per tick,
//! an observable event (0x8005) on every even tick, `vcil_record_event` for
//! the host's own events, and the optional `input_log_drain(count)` export.
//! `frame()` commits `PER_FRAME` ticks, like a §3.5 catch-up frame.

use vudo_vm::world::driver::{DriverConfig, DriverError, NewEvent, Outcome, WorldDriver};

const PER_FRAME: u32 = 3;
const LOG: u32 = 1024;
const HASH: u32 = 64;

#[derive(Clone, Copy, PartialEq)]
enum Drain {
    /// No `input_log_drain` export: today's behaviour.
    None,
    /// Drains as RFC 0010 §3.1 says.
    Works,
    /// Exports `input_log_drain` but refuses every call (INVALID_ARGUMENT).
    Refuses,
}

/// A world whose log window holds `cap` records.
fn guest(cap: u32, drain: Drain) -> Vec<u8> {
    let drain_export = match drain {
        Drain::None => String::new(),
        Drain::Works => r#"
  (func (export "input_log_drain") (param $n i32) (result i32)
    (if (i32.or (i32.lt_s (local.get $n) (i32.const 0))
                (i32.gt_s (local.get $n) (global.get $count)))
      (then (return (i32.const -2))))
    (memory.copy
      (i32.const LOG_RECORDS)
      (i32.add (i32.const LOG_RECORDS) (i32.mul (local.get $n) (i32.const 32)))
      (i32.mul (i32.sub (global.get $count) (local.get $n)) (i32.const 32)))
    (global.set $count (i32.sub (global.get $count) (local.get $n)))
    (i32.store (i32.const LOG_COUNT) (global.get $count))
    (i32.const 0))"#
            .to_string(),
        Drain::Refuses => r#"
  (func (export "input_log_drain") (param $n i32) (result i32) (i32.const -2))"#
            .to_string(),
    };
    let wat = format!(
        r#"(module
  (memory (export "memory") 4)
  (global $tick (mut i64) (i64.const 0))
  (global $count (mut i32) (i32.const 0))
  (global $dropped (mut i32) (i32.const 0))

  ;; Appends one record, or counts it as dropped when the window is full.
  (func $append (param $kind i32) (param $aux i32) (param $subject i32)
                (param $v0 i32) (param $v1 i32) (param $v2 i32) (result i32)
    (local $at i32)
    (if (i32.ge_u (global.get $count) (i32.const {cap}))
      (then
        (global.set $dropped (i32.add (global.get $dropped) (i32.const 1)))
        (i32.store (i32.const LOG_DROPPED) (global.get $dropped))
        (return (i32.const -3))))
    (local.set $at (i32.add (i32.const LOG_RECORDS)
                            (i32.mul (global.get $count) (i32.const 32))))
    (i64.store (local.get $at) (global.get $tick))
    (i32.store16 (i32.add (local.get $at) (i32.const 8)) (local.get $kind))
    (i32.store16 (i32.add (local.get $at) (i32.const 10)) (local.get $aux))
    (i32.store (i32.add (local.get $at) (i32.const 12)) (local.get $subject))
    (i32.store (i32.add (local.get $at) (i32.const 16)) (i32.const 0))
    (i32.store (i32.add (local.get $at) (i32.const 20)) (local.get $v0))
    (i32.store (i32.add (local.get $at) (i32.const 24)) (local.get $v1))
    (i32.store (i32.add (local.get $at) (i32.const 28)) (local.get $v2))
    (global.set $count (i32.add (global.get $count) (i32.const 1)))
    (i32.store (i32.const LOG_COUNT) (global.get $count))
    (i32.const 0))

  (func $commit
    (global.set $tick (i64.add (global.get $tick) (i64.const 1)))
    (i64.store (i32.const {hash}) (global.get $tick))
    (drop (call $append (i32.const 1) (i32.const 0) (i32.const 0)
                        (i32.wrap_i64 (global.get $tick)) (i32.const 0) (i32.const 0)))
    (if (i64.eqz (i64.rem_u (global.get $tick) (i64.const 2)))
      (then (drop (call $append (i32.const 0x8005) (i32.const 0) (i32.const 1)
                                (i32.wrap_i64 (global.get $tick)) (i32.const 0) (i32.const 0))))))

  (func (export "init") (result i32)
    (i32.store (i32.const {log}) (i32.const 0x4c494356))   ;; "VCIL"
    (i32.store16 (i32.const LOG_VERSION) (i32.const 3))
    (i32.store16 (i32.const LOG_SIZE) (i32.const 32))
    (i32.const 0))
  (func (export "tick") (result i32) (call $commit) (i32.const 0))
  (func (export "frame") (result i32)
    (local $i i32)
    (loop $more
      (call $commit)
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $more (i32.lt_u (local.get $i) (i32.const {per_frame}))))
    (i32.const 0))
  (func (export "world_tick") (result i64) (global.get $tick))
  (func (export "state_hash_ptr") (result i32) (i32.const {hash}))
  (func (export "input_log_ptr") (result i32) (i32.const {log}))
  (func (export "input_log_len") (result i32)
    (i32.add (i32.const 48) (i32.mul (global.get $count) (i32.const 32))))
  (func (export "vcil_record_event")
        (param $kind i32) (param $aux i32) (param $subject i32)
        (param $v0 i32) (param $v1 i32) (param $v2 i32) (result i32)
    (call $append (local.get $kind) (local.get $aux) (local.get $subject)
                  (local.get $v0) (local.get $v1) (local.get $v2))){drain_export}
)"#,
        per_frame = PER_FRAME,
        log = LOG,
        hash = HASH,
    )
    .replace("LOG_RECORDS", &(LOG + 48).to_string())
    .replace("LOG_VERSION", &(LOG + 4).to_string())
    .replace("LOG_SIZE", &(LOG + 6).to_string())
    .replace("LOG_COUNT", &(LOG + 8).to_string())
    .replace("LOG_DROPPED", &(LOG + 12).to_string());
    wat::parse_str(wat).expect("test guest parses")
}

fn driver(cap: u32, drain: Drain) -> WorldDriver {
    WorldDriver::new(
        &guest(cap, drain),
        DriverConfig::granting(&WorldDriver::world_capabilities()),
    )
    .expect("test guest loads")
}

fn count(log: &[u8]) -> u32 {
    u32::from_le_bytes(log[8..12].try_into().unwrap())
}

fn dropped(log: &[u8]) -> u32 {
    u32::from_le_bytes(log[12..16].try_into().unwrap())
}

/// The guest's own window, read straight from the guest.
fn window_records(d: &mut WorldDriver) -> i32 {
    let r = d.sandbox_mut().invoke("input_log_len", &[]).expect("call");
    match r.return_value.as_deref() {
        Some([wasmtime::Val::I32(n)]) => (n - 48) / 32,
        other => panic!("input_log_len returned {other:?}"),
    }
}

/// 60 ticks: 60 input records and 30 observables.
const TICKS: u64 = 60;
const RECORDS: u32 = 90;

#[test]
fn a_draining_host_reports_the_whole_narrative() {
    let mut d = driver(16, Drain::Works);
    let out = d.run_frames(TICKS / u64::from(PER_FRAME)).unwrap();
    assert_eq!(out.tick, Some(TICKS));
    let log = d.input_log().unwrap().unwrap();
    assert_eq!(
        count(&log),
        RECORDS,
        "every record is kept, though the window holds 16"
    );
    assert_eq!(dropped(&log), 0);
    assert_eq!(log.len(), 48 + 32 * RECORDS as usize);
    assert_eq!(out.events.len(), 30);
    let ticks: Vec<u64> = out.events.iter().map(|e| e.tick).collect();
    assert_eq!(ticks, (1..=30).map(|i| i * 2).collect::<Vec<_>>());
}

#[test]
fn the_window_is_empty_after_every_call() {
    let mut d = driver(16, Drain::Works);
    d.init().unwrap();
    assert_eq!(window_records(&mut d), 0);
    for _ in 0..5 {
        d.advance_clock_us(16_667);
        d.frame().unwrap();
        assert_eq!(window_records(&mut d), 0, "frame() is followed by a drain");
        d.tick().unwrap();
        assert_eq!(window_records(&mut d), 0, "tick() is followed by a drain");
    }
}

#[test]
fn draining_never_changes_what_the_world_does() {
    // The same world with a window big enough never to fill, and no drain.
    let mut big = driver(4096, Drain::None);
    let mut small = driver(16, Drain::Works);
    let a = big.run_frames(20).unwrap();
    let b = small.run_frames(20).unwrap();
    // Fuel differs (the drain calls cost fuel); tick, hash and events must not.
    assert_eq!(Outcome { fuel: 0, ..a }, Outcome { fuel: 0, ..b });
    assert_eq!(
        big.input_log().unwrap(),
        small.input_log().unwrap(),
        "the drained narrative is byte-identical to the undrained log"
    );
}

#[test]
fn a_tick_driven_run_and_a_frame_driven_run_give_the_same_narrative() {
    let mut ticks = driver(16, Drain::Works);
    let mut frames = driver(16, Drain::Works);
    let a = ticks.run_ticks(TICKS).unwrap();
    let b = frames.run_frames(TICKS / u64::from(PER_FRAME)).unwrap();
    assert_eq!(
        (a.tick, a.state_hash, &a.events),
        (b.tick, b.state_hash, &b.events)
    );
    assert_eq!(ticks.input_log().unwrap(), frames.input_log().unwrap());
}

#[test]
fn a_guest_without_the_drain_export_keeps_todays_behaviour() {
    let mut d = driver(16, Drain::None);
    d.run_frames(TICKS / u64::from(PER_FRAME)).unwrap();
    let log = d.input_log().unwrap().unwrap();
    assert_eq!(count(&log), 16, "the window fills");
    assert_eq!(
        dropped(&log),
        RECORDS - 16,
        "the rest are dropped, as today"
    );
}

#[test]
fn events_the_host_records_are_kept_too() {
    let mut d = driver(16, Drain::Works);
    d.set_event_source(|tick| {
        if tick % 5 == 0 {
            vec![NewEvent::new(0x8001, 0, 7, [tick as i32, 0, 0])]
        } else {
            Vec::new()
        }
    });
    let out = d.run_ticks(TICKS).unwrap();
    let violations: Vec<u64> = out
        .events
        .iter()
        .filter(|e| e.kind == 0x8001)
        .map(|e| e.tick)
        .collect();
    // The source also runs after init, at tick 0 (set_event_source docs).
    assert_eq!(violations, (0..=12).map(|i| i * 5).collect::<Vec<_>>());
    assert_eq!(dropped(&d.input_log().unwrap().unwrap()), 0);
}

#[test]
fn a_refused_drain_is_an_error_not_a_silent_loss() {
    let mut d = driver(16, Drain::Refuses);
    match d.run_ticks(1) {
        Err(DriverError::Status { export, status }) => {
            assert_eq!((export, status), ("input_log_drain", -2));
        }
        other => panic!("expected the refused drain to surface, got {other:?}"),
    }
}

#[test]
fn an_event_recorded_between_calls_comes_last_in_the_narrative() {
    let mut d = driver(16, Drain::Works);
    d.run_ticks(10).unwrap();
    // Recorded outside a step, it waits in the guest's window until the
    // next drain, and the narrative must still end with it.
    d.record_event(&NewEvent::new(0x8001, 0, 9, [99, 0, 0]))
        .unwrap();
    assert_eq!(window_records(&mut d), 1);
    let log = d.input_log().unwrap().unwrap();
    assert_eq!(count(&log), 10 + 5 + 1);
    let last = &log[log.len() - 32..];
    assert_eq!(u16::from_le_bytes([last[8], last[9]]), 0x8001);
    assert_eq!(i32::from_le_bytes(last[20..24].try_into().unwrap()), 99);
    let out = d.outcome().unwrap();
    assert_eq!(
        out.events.last().map(|e| (e.tick, e.kind)),
        Some((10, 0x8001))
    );
}
