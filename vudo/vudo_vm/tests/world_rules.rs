//! Roadmap V3: the rule checks each world runs (decision 6, 2026-12-22).
//!
//! Rule checks ship inside the world: its own commit loop asks the VM to run
//! each `dol_rule.<name>` export through `host_rule_check(index)` after every
//! committed tick. The world logs a violation itself (VCIL v3 event 0x8001);
//! the VM turns a check that traps, runs out of its fuel budget or returns
//! neither 0 nor 1 into a rule_failure (0x8002) and the world keeps running.
//! Frames that commit several ticks stay allowed.
//!
//! Oracles: a world that breaks a rule keeps running and records the
//! violation at its tick; a check that traps, loops or returns a bad value
//! is a recorded failure, not a crash; an unknown rule index is refused.

use vudo_vm::world::driver::{
    DriverConfig, DriverError, WorldDriver, WorldEvent, EVENT_RULE_FAILURE, EVENT_RULE_VIOLATION,
};
use vudo_vm::world::RULE_CHECK_FUEL;

/// A counter world with five rules and a VCIL v3 log. Its commit loop runs
/// every rule after each tick; `frame()` commits two ticks. Rule indices
/// follow the byte order of the export names, not declaration order:
/// 0 a_holds, 1 b_not_five (violated at tick 5), 2 c_traps (tick 3),
/// 3 d_loops (tick 4), 4 e_bad_value (returns 7 at tick 6).
const RULED: &str = r#"(module
  (import "vudo_world_v1" "host_rule_check" (func $check (param i32) (result i32)))
  (memory (export "memory") 1)
  (global $tick (mut i64) (i64.const 0))
  (global $count (mut i32) (i32.const 0))
  (func $put (param $tick i64) (param $kind i32) (param $aux i32) (param $subject i32) (param $v0 i32)
    (local $at i32)
    (local.set $at (i32.add (i32.const 1072) (i32.mul (global.get $count) (i32.const 32))))
    (i64.store (local.get $at) (local.get $tick))
    (i32.store16 offset=8 (local.get $at) (local.get $kind))
    (i32.store16 offset=10 (local.get $at) (local.get $aux))
    (i32.store offset=12 (local.get $at) (local.get $subject))
    (i32.store offset=20 (local.get $at) (local.get $v0))
    (global.set $count (i32.add (global.get $count) (i32.const 1)))
    (i32.store (i32.const 1032) (global.get $count)))
  (func $commit
    (local $i i32)
    (global.set $tick (i64.add (global.get $tick) (i64.const 1)))
    (i64.store (i32.const 64) (global.get $tick))
    (call $put (global.get $tick) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0))
    (block $done (loop $next
      (br_if $done (i32.ge_u (local.get $i) (i32.const 5)))
      (if (i32.eqz (call $check (local.get $i)))
        (then (call $put (global.get $tick) (i32.const 0x8001) (i32.const 0) (local.get $i) (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next))))
  (func (export "dol_rule.e_bad_value") (result i32)
    (if (i64.eq (global.get $tick) (i64.const 6)) (then (return (i32.const 7))))
    (i32.const 1))
  (func (export "dol_rule.c_traps") (result i32)
    (if (i64.eq (global.get $tick) (i64.const 3)) (then unreachable))
    (i32.const 1))
  (func (export "dol_rule.a_holds") (result i32) (i32.const 1))
  (func (export "dol_rule.d_loops") (result i32)
    (if (i64.eq (global.get $tick) (i64.const 4)) (then (loop $forever (br $forever))))
    (i32.const 1))
  (func (export "dol_rule.b_not_five") (result i32)
    (i64.ne (global.get $tick) (i64.const 5)))
  (func (export "vcil_record_event")
    (param $kind i32) (param $aux i32) (param $subject i32) (param $v0 i32) (param $v1 i32) (param $v2 i32)
    (result i32)
    (if (i32.eqz (i32.and (local.get $kind) (i32.const 0x8000))) (then (return (i32.const -2))))
    (call $put (global.get $tick) (local.get $kind) (local.get $aux) (local.get $subject) (local.get $v0))
    (i32.const 0))
  (func (export "init") (result i32)
    (i32.store (i32.const 1024) (i32.const 0x4c494356))
    (i32.store16 (i32.const 1028) (i32.const 3))
    (i32.store16 (i32.const 1030) (i32.const 32))
    (call $commit)
    (i32.const 0))
  (func (export "tick") (result i32) (call $commit) (i32.const 0))
  (func (export "frame") (result i32) (call $commit) (call $commit) (i32.const 0))
  (func (export "state_hash_ptr") (result i32) (i32.const 64))
  (func (export "world_tick") (result i64) (global.get $tick))
  (func (export "input_log_ptr") (result i32) (i32.const 1024))
  (func (export "input_log_len") (result i32)
    (i32.add (i32.const 48) (i32.mul (global.get $count) (i32.const 32)))))"#;

/// A world with one trapping rule and no event log, whose `init` returns
/// what `host_rule_check(index)` returned, so the driver reports it.
fn bare(index: i32) -> String {
    format!(
        r#"(module
  (import "vudo_world_v1" "host_rule_check" (func $check (param i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "dol_rule.only") (result i32) unreachable)
  (func (export "init") (result i32) (call $check (i32.const {index})))
  (func (export "tick") (result i32) (i32.const 0))
  (func (export "frame") (result i32) (i32.const 0))
  (func (export "state_hash_ptr") (result i32) (i32.const 64)))"#
    )
}

fn driver(wat: &str) -> WorldDriver {
    WorldDriver::new(
        &wat::parse_str(wat).unwrap(),
        DriverConfig::granting(&WorldDriver::world_capabilities()),
    )
    .unwrap()
}

fn event(tick: u64, kind: u16, aux: u16, subject: u32) -> WorldEvent {
    WorldEvent {
        tick,
        kind,
        aux,
        subject,
        value: [0, 0, 0],
    }
}

/// `init` (tick 1), then three frames of two ticks each (ticks 2 to 7).
fn run_ruled() -> vudo_vm::world::driver::Outcome {
    let mut d = driver(RULED);
    d.init().unwrap();
    for _ in 0..3 {
        d.frame().unwrap();
    }
    d.outcome().unwrap()
}

#[test]
fn a_world_that_breaks_rules_keeps_running_and_records_each_at_its_tick() {
    let out = run_ruled();
    assert_eq!(
        out.tick,
        Some(7),
        "the world kept running past every failure"
    );
    assert_eq!(
        out.events,
        vec![
            event(3, EVENT_RULE_FAILURE, 1, 2),   // c_traps: trapped
            event(4, EVENT_RULE_FAILURE, 2, 3),   // d_loops: out of fuel
            event(5, EVENT_RULE_VIOLATION, 0, 1), // b_not_five: logged by the world
            event(6, EVENT_RULE_FAILURE, 3, 4),   // e_bad_value: returned 7
        ]
    );
}

#[test]
fn a_check_that_loops_spends_its_own_budget_not_the_run() {
    let out = run_ruled();
    assert!(
        out.fuel >= RULE_CHECK_FUEL,
        "the loop's fuel counts toward the run: {}",
        out.fuel
    );
    assert!(
        out.fuel < 2 * RULE_CHECK_FUEL,
        "only the one looping check reached its budget: {}",
        out.fuel
    );
}

#[test]
fn the_same_world_records_the_same_rule_events_and_fuel_every_run() {
    let (a, b) = (run_ruled(), run_ruled());
    assert_eq!(a.events, b.events);
    assert_eq!(a.fuel, b.fuel);
    assert_eq!(a.state_hash, b.state_hash);
}

#[test]
fn an_unknown_rule_index_is_an_invalid_argument() {
    for index in [1, -1] {
        let err = driver(&bare(index)).init().unwrap_err();
        assert!(
            matches!(
                err,
                DriverError::Status {
                    export: "init",
                    status: -2
                }
            ),
            "index {index}: {err}"
        );
    }
}

#[test]
fn a_failure_the_world_cannot_log_is_resource_unavailable() {
    let err = driver(&bare(0)).init().unwrap_err();
    assert!(
        matches!(
            err,
            DriverError::Status {
                export: "init",
                status: -3
            }
        ),
        "{err}"
    );
}
