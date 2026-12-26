//! Roadmap V4 (RFC 0008 §9): host norms from the `dol.capabilities.v1`
//! manifest DOL compiles from `permit spirit to use …`.
//!
//! The test world is the vendored orrery (imports time, input and render)
//! with a manifest section appended, as DOL would emit it.
//!
//! Oracles:
//! - the grant is the manifest's `host_caps` intersected with the host's;
//! - a call outside it returns CAPABILITY_DENIED and records one
//!   `norm_refusal` per (committed tick, ABI function), subject = the
//!   function's index in the ABI TOML, aux = the status;
//! - a granted call records nothing;
//! - a module without the section is refused at load, as before;
//! - a replay with the recorded grant reproduces the same events and
//!   hashes; a run record carries the grant, is tagged `/2`, and replays;
//! - `fuel_max` caps the budget; `[nbf, exp]` is checked on live runs only.

mod world_common;

use std::path::PathBuf;

use vudo_vm::capability::CapabilityType;
use vudo_vm::world::driver::{
    DriverConfig, DriverError, WorldDriver, WorldEvent, EVENT_NORM_REFUSAL,
};
use vudo_vm::world::linker::index;
use vudo_vm::world::record::{
    replay_record, RecordError, RunCore, RunInputs, CORE_SCHEMA, CORE_SCHEMA_V2,
};
use vudo_vm::world::status::CAPABILITY_DENIED;
use vudo_vm::world::CapabilityManifest;
use vudo_vm::world::InputEvent;
use world_common::spec;

const ORRERY: &str = "demos/godseye/vendor/orrery.wasm";

fn read(rel: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    std::fs::read(&p).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

/// Deterministic CBOR for `{fuel_max?, host_caps, nbf?/exp?}`, keys in
/// canonical order, as univrs-dol `capability_manifest` writes it.
fn manifest(caps: &[&str], fuel_max: Option<u64>, window: Option<(u64, u64)>) -> Vec<u8> {
    fn head(out: &mut Vec<u8>, major: u8, v: u64) {
        let m = major << 5;
        match v {
            0..=23 => out.push(m | v as u8),
            24..=0xff => out.extend([m | 24, v as u8]),
            0x100..=0xffff => {
                out.push(m | 25);
                out.extend((v as u16).to_be_bytes());
            }
            0x1_0000..=0xffff_ffff => {
                out.push(m | 26);
                out.extend((v as u32).to_be_bytes());
            }
            _ => {
                out.push(m | 27);
                out.extend(v.to_be_bytes());
            }
        }
    }
    fn text(out: &mut Vec<u8>, s: &str) {
        head(out, 3, s.len() as u64);
        out.extend(s.as_bytes());
    }
    let mut caps: Vec<&str> = caps.to_vec();
    caps.sort();
    caps.dedup();
    let mut entries: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    let mut key = |k: &str, v: Vec<u8>| {
        let mut kb = Vec::new();
        text(&mut kb, k);
        entries.push((kb, v));
    };
    let mut c = Vec::new();
    head(&mut c, 4, caps.len() as u64);
    for n in &caps {
        text(&mut c, n);
    }
    key("host_caps", c);
    if let Some(f) = fuel_max {
        let mut v = Vec::new();
        head(&mut v, 0, f);
        key("fuel_max", v);
    }
    if let Some((nbf, exp)) = window {
        let (mut a, mut b) = (Vec::new(), Vec::new());
        head(&mut a, 0, nbf);
        head(&mut b, 0, exp);
        key("nbf", a);
        key("exp", b);
    }
    entries.sort();
    let mut out = Vec::new();
    head(&mut out, 5, entries.len() as u64);
    for (k, v) in entries {
        out.extend(k);
        out.extend(v);
    }
    out
}

fn leb(out: &mut Vec<u8>, mut v: usize) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

/// `wasm` with a custom section appended.
fn with_section(wasm: &[u8], name: &str, data: &[u8]) -> Vec<u8> {
    let mut body = Vec::new();
    leb(&mut body, name.len());
    body.extend(name.as_bytes());
    body.extend(data);
    let mut out = wasm.to_vec();
    out.push(0);
    leb(&mut out, body.len());
    out.extend(body);
    out
}

fn orrery_with(caps: &[&str]) -> Vec<u8> {
    with_section(
        &read(ORRERY),
        "dol.capabilities.v1",
        &manifest(caps, None, None),
    )
}

/// The host grants every world family the VM implements.
fn host() -> DriverConfig {
    DriverConfig::granting(&WorldDriver::world_capabilities())
}

fn refusals(events: &[WorldEvent]) -> Vec<WorldEvent> {
    events
        .iter()
        .copied()
        .filter(|e| e.kind == EVENT_NORM_REFUSAL)
        .collect()
}

/// Runs `frames` display frames at 60 Hz with a key press on every frame,
/// so a world that polls input does so each time.
fn play(d: &mut WorldDriver, frames: u64) -> vudo_vm::world::Outcome {
    d.init().unwrap();
    for _ in 0..frames {
        d.advance_clock_us(16_667);
        d.push_input(InputEvent {
            kind: 1,
            modifiers: 0,
            code: 4,
            x: 0,
            y: 0,
        });
        d.frame().unwrap();
    }
    d.outcome().unwrap()
}

#[test]
fn function_indices_follow_the_abi_toml() {
    let names: Vec<&str> = spec().functions.iter().map(|f| f.name.as_str()).collect();
    for (i, name) in names.iter().enumerate() {
        assert_eq!(index::of(name), Some(i as u32), "{name}");
    }
    assert_eq!(index::of("host_nothing"), None);
}

#[test]
fn the_module_reads_its_manifest() {
    let info = vudo_vm::world::WorldModuleInfo::inspect(&orrery_with(&["world.time.v1"])).unwrap();
    let m: CapabilityManifest = info.manifest.unwrap();
    assert_eq!(m.host_caps, ["world.time.v1"]);
    assert!(vudo_vm::world::WorldModuleInfo::inspect(&read(ORRERY))
        .unwrap()
        .manifest
        .is_none());
    // Two sections, or a malformed one, make an invalid module.
    let twice = with_section(
        &orrery_with(&["world.time.v1"]),
        "dol.capabilities.v1",
        &manifest(&["world.time.v1"], None, None),
    );
    assert!(matches!(
        WorldDriver::new(&twice, host()),
        Err(DriverError::InvalidModule(_))
    ));
    let bad = with_section(&read(ORRERY), "dol.capabilities.v1", &[0xa0]);
    assert!(matches!(
        WorldDriver::new(&bad, host()),
        Err(DriverError::InvalidModule(_))
    ));
}

#[test]
fn a_module_without_the_section_is_refused_at_load_as_before() {
    let only_time = DriverConfig::granting(&[CapabilityType::WorldTime]);
    let err = WorldDriver::new(&read(ORRERY), only_time.clone())
        .err()
        .expect("refused");
    assert!(matches!(err, DriverError::CapabilityDenied(_)), "{err}");
    // The same host loads it once the module carries a manifest.
    WorldDriver::new(&orrery_with(&["world.time.v1"]), only_time).unwrap();
}

#[test]
fn the_grant_is_the_manifest_intersected_with_the_host() {
    let d = WorldDriver::new(
        &orrery_with(&["world.input.v1", "world.time.v1"]),
        DriverConfig::granting(&[CapabilityType::WorldTime, CapabilityType::WorldRender]),
    )
    .unwrap();
    assert_eq!(d.norm_grant(), Some(vec!["world.time.v1".to_string()]));
    let plain = WorldDriver::new(&read(ORRERY), host()).unwrap();
    assert_eq!(plain.norm_grant(), None);
}

#[test]
fn a_denied_call_records_one_norm_refusal_per_tick_and_function() {
    let mut d = WorldDriver::new(&orrery_with(&["world.time.v1"]), host()).unwrap();
    let out = play(&mut d, 30);
    let got = refusals(&out.events);
    assert!(
        !got.is_empty(),
        "the orrery polls input; no refusal recorded"
    );
    let input: Vec<&WorldEvent> = got
        .iter()
        .filter(|e| e.subject == index::HOST_INPUT_POLL)
        .collect();
    assert!(!input.is_empty(), "no refusal for host_input_poll: {got:?}");
    for e in &got {
        assert_eq!(e.aux, CAPABILITY_DENIED as u16, "{e}");
        assert_eq!(e.value, [0; 3], "{e}");
        assert_ne!(e.subject, index::HOST_TIME_MONOTONIC_US, "time is granted");
    }
    let mut keys: Vec<(u64, u32)> = got.iter().map(|e| (e.tick, e.subject)).collect();
    let n = keys.len();
    keys.dedup();
    assert_eq!(keys.len(), n, "two refusals for one (tick, function)");
}

#[test]
fn a_granted_call_records_nothing() {
    let all = [
        "world.asset.v1",
        "world.input.v1",
        "world.network.v1",
        "world.render.v1",
        "world.time.v1",
    ];
    let mut d = WorldDriver::new(&orrery_with(&all), host()).unwrap();
    let out = play(&mut d, 30);
    assert_eq!(refusals(&out.events), vec![]);
    // With the same inputs, the unmodified world reaches the same state.
    let mut plain = WorldDriver::new(&read(ORRERY), host()).unwrap();
    let base = play(&mut plain, 30);
    assert_eq!(out.state_hash, base.state_hash);
    assert_eq!(out.tick, base.tick);
}

#[test]
fn the_query_reports_a_family_outside_the_grant_as_denied() {
    use vudo_vm::world::{CapState, Family};
    let d = WorldDriver::new(&orrery_with(&["world.time.v1"]), host()).unwrap();
    let w = d.sandbox().world();
    let caps = &host().capabilities;
    assert_eq!(w.capability_state(caps, Family::Input), CapState::Denied);
    assert_eq!(w.capability_state(caps, Family::Time), CapState::Granted);
    assert_eq!(w.capability_state(caps, Family::Core), CapState::Granted);
}

#[test]
fn a_replay_with_the_recorded_grant_reproduces_the_refusals() {
    let wasm = orrery_with(&["world.time.v1"]);
    let mut live = WorldDriver::new(&wasm, host()).unwrap();
    let out = play(&mut live, 30);
    assert!(!refusals(&out.events).is_empty());
    let log = live.input_log().unwrap().unwrap();

    let mut replay = WorldDriver::new(&wasm, host()).unwrap();
    let again = replay.replay_vcil(&log).unwrap();
    assert_eq!(again.events, out.events);
    assert_eq!(again.state_hash, out.state_hash);
}

/// Refusals replay from the log, like input: the replay drives `tick()`
/// alone and makes none of the calls a live `frame()` made, so it cannot
/// regenerate them. The state hashes still check the run, and a run
/// record's signature covers the log.
#[test]
fn refusals_replay_from_the_log_like_input() {
    let wasm = orrery_with(&["world.time.v1"]);
    let mut live = WorldDriver::new(&wasm, host()).unwrap();
    let out = play(&mut live, 30);
    let mut log = live.input_log().unwrap().unwrap();
    let at = (48..log.len())
        .step_by(32)
        .find(|&i| u16::from_le_bytes([log[i + 8], log[i + 9]]) == EVENT_NORM_REFUSAL)
        .unwrap();
    log[at + 12..at + 16].copy_from_slice(&index::HOST_CRYPTO_VERIFY.to_le_bytes());
    let mut replay = WorldDriver::new(&wasm, host()).unwrap();
    let again = replay.replay_vcil(&log).unwrap();
    assert_eq!(again.state_hash, out.state_hash);
    assert!(refusals(&again.events)
        .iter()
        .any(|e| e.subject == index::HOST_CRYPTO_VERIFY));
}

fn inputs() -> RunInputs {
    RunInputs {
        dol_source: None,
        compiler: "dol test".into(),
        vm_commit: "test".into(),
        seed: None,
        parameters: Default::default(),
        checkpoint_every: 5,
    }
}

#[test]
fn a_run_record_carries_the_grant_and_replays_with_it() {
    let wasm = orrery_with(&["world.input.v1", "world.time.v1"]);
    let host_without_input = DriverConfig::granting(&[CapabilityType::WorldTime]);
    let mut live = WorldDriver::new(&wasm, host_without_input.clone()).unwrap();
    let out = play(&mut live, 30);
    assert!(!refusals(&out.events).is_empty());
    let log = live.input_log().unwrap().unwrap();
    let core = RunCore::from_run(&wasm, &log, &out, &inputs(), host_without_input).unwrap();
    assert_eq!(core.schema, CORE_SCHEMA_V2);
    assert_eq!(core.capabilities, Some(vec!["world.time.v1".to_string()]));
    let json = core.to_canonical_json();
    assert!(String::from_utf8_lossy(&json).contains(r#""capabilities":["world.time.v1"]"#));
    let back = RunCore::from_json(&json).unwrap();
    assert_eq!(back, core);

    // A host that would grant input too still replays with the recorded
    // grant, and meets the same refusals.
    let again = replay_record(&wasm, &core, host(), "test").unwrap();
    assert_eq!(again.state_hash, out.state_hash);
    assert_eq!(again.events, out.events);

    // Dropping the grant from a manifest module's record is refused.
    let mut stripped = core.clone();
    stripped.capabilities = None;
    stripped.schema = CORE_SCHEMA.into();
    assert!(matches!(
        replay_record(&wasm, &stripped, host(), "test"),
        Err(RecordError::Invalid(_))
    ));
    // A grant on a record of a module without the section is refused.
    assert!(matches!(
        replay_record(&read(ORRERY), &core, host(), "test"),
        Err(RecordError::ModuleMismatch { .. })
    ));
}

#[test]
fn a_core_is_v2_exactly_when_it_carries_a_grant() {
    let wasm = read(ORRERY);
    let mut live = WorldDriver::new(&wasm, host()).unwrap();
    let out = play(&mut live, 10);
    let log = live.input_log().unwrap().unwrap();
    let core = RunCore::from_run(&wasm, &log, &out, &inputs(), host()).unwrap();
    assert_eq!(core.schema, CORE_SCHEMA);
    assert!(!String::from_utf8_lossy(&core.to_canonical_json()).contains("capabilities"));

    // The tag must match the fields.
    let mut wrong = core.clone();
    wrong.schema = CORE_SCHEMA_V2.into();
    assert!(RunCore::from_json(&wrong.to_canonical_json()).is_err());
    let mut untagged = core.clone();
    untagged.capabilities = Some(vec![]);
    assert!(RunCore::from_json(&untagged.to_canonical_json()).is_err());
    let mut other = core;
    other.schema = "vudo.run.core/3".into();
    assert!(RunCore::from_json(&other.to_canonical_json()).is_err());
}

#[test]
fn fuel_max_caps_the_budget() {
    let wasm = with_section(
        &read(ORRERY),
        "dol.capabilities.v1",
        &manifest(&["world.time.v1"], Some(1_000), None),
    );
    let mut d = WorldDriver::new(&wasm, host()).unwrap();
    let err = d.init().expect_err("1,000 fuel is not enough for init");
    assert!(
        matches!(err, DriverError::OutOfFuel { budget: 1_000, .. }),
        "{err}"
    );
}

#[test]
fn the_window_is_checked_on_live_runs_only() {
    let wasm = with_section(
        &read(ORRERY),
        "dol.capabilities.v1",
        &manifest(&["world.time.v1"], None, Some((100, 200))),
    );
    let at = |now: Option<u64>| {
        WorldDriver::new(
            &wasm,
            DriverConfig {
                now_unix: now,
                ..host()
            },
        )
    };
    assert!(matches!(
        at(Some(99)),
        Err(DriverError::OutsideWindow {
            now: 99,
            nbf: 100,
            exp: 200
        })
    ));
    assert!(matches!(
        at(Some(201)),
        Err(DriverError::OutsideWindow { .. })
    ));
    at(Some(100)).unwrap();
    at(Some(200)).unwrap();
    // Replay and fork pass no clock and are never refused.
    at(None).unwrap();
}
