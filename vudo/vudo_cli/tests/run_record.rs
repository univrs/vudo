//! Roadmap V5 through the `vudo` binary: `vudo run --record` writes a
//! signed run record, `vudo replay` verifies and replays one.
//!
//! Oracles: a recorded cube session replays and reproduces every
//! checkpoint; the record names this binary's compiler and VM commit
//! (`vudo version --full`). Negative oracles: a tampered record and a
//! validly signed record from another VM commit never replay.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use tempfile::TempDir;
use vudo_vm::world::driver::{DriverConfig, WorldDriver};
use vudo_vm::world::record::{RunCore, RunInputs, RunRecord};

const CUBE_GOLDEN: &str = "b4bffdcbd52d42c174c256d2b644a8ed297a8936099a0171998914e9cb66383d";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn cube_wasm() -> PathBuf {
    repo().join("demos/cube/vendor/cube.wasm")
}

fn cube_script() -> PathBuf {
    repo().join("vudo/vudo_vm/tests/fixtures/cube.script.json")
}

fn vudo(args: &[&str], dir: &Path, home: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_vudo"))
        .args(args)
        .current_dir(dir)
        .env("HOME", home)
        .env_remove("RUSTUP_TOOLCHAIN")
        .output()
        .expect("run vudo")
}

fn text(o: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
}

fn ok(o: &Output, what: &str) -> String {
    let t = text(o);
    assert!(o.status.success(), "{what} failed:\n{t}");
    t
}

fn fails(o: &Output, what: &str) -> String {
    let t = text(o);
    assert!(!o.status.success(), "{what} should have failed:\n{t}");
    t
}

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// Records the cube's scripted session; returns the record path.
fn record_cube(tmp: &Path) -> PathBuf {
    let rec = tmp.join("cube.run.json");
    ok(
        &vudo(
            &[
                "run",
                s(&cube_wasm()),
                "--script",
                s(&cube_script()),
                "--capabilities",
                "world",
                "--record",
                s(&rec),
            ],
            tmp,
            tmp,
        ),
        "vudo run --record",
    );
    rec
}

fn full_version_field(tmp: &Path, name: &str) -> String {
    let out = ok(
        &vudo(&["version", "--full"], tmp, tmp),
        "vudo version --full",
    );
    out.lines()
        .find_map(|l| l.strip_prefix(&format!("{name}: ")))
        .unwrap_or_else(|| panic!("no {name} in:\n{out}"))
        .to_string()
}

#[test]
fn run_record_writes_a_signed_record_of_this_binary() {
    let tmp = TempDir::new().unwrap();
    let rec: RunRecord =
        serde_json::from_slice(&fs::read(record_cube(tmp.path())).unwrap()).unwrap();
    rec.verify().unwrap();
    assert_eq!(
        rec.core.vm_commit,
        full_version_field(tmp.path(), "vm_commit")
    );
    assert_eq!(
        rec.core.compiler,
        full_version_field(tmp.path(), "compiler")
    );
    let last = rec.core.checkpoints.last().unwrap();
    assert_eq!((last.tick, last.state_hash.as_str()), (634, CUBE_GOLDEN));
    assert!(
        rec.created_at.ends_with('Z') && rec.created_at.len() == 20,
        "{}",
        rec.created_at
    );
}

#[test]
fn replay_reproduces_every_checkpoint_of_a_recorded_run() {
    let tmp = TempDir::new().unwrap();
    let rec = record_cube(tmp.path());
    let out = ok(
        &vudo(
            &["replay", s(&rec), "--wasm", s(&cube_wasm())],
            tmp.path(),
            tmp.path(),
        ),
        "vudo replay",
    );
    assert!(out.contains("7 checkpoints reproduced"), "{out}");
    assert!(out.contains(CUBE_GOLDEN), "{out}");
}

#[test]
fn replay_refuses_a_tampered_record() {
    let tmp = TempDir::new().unwrap();
    let path = record_cube(tmp.path());
    let mut rec: RunRecord = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    rec.core.checkpoints[0].state_hash = "00".repeat(32);
    fs::write(&path, serde_json::to_vec(&rec).unwrap()).unwrap();
    let out = fails(
        &vudo(
            &["replay", s(&path), "--wasm", s(&cube_wasm())],
            tmp.path(),
            tmp.path(),
        ),
        "vudo replay of a tampered record",
    );
    assert!(out.contains("verification failed"), "{out}");
}

#[test]
fn replay_refuses_a_record_from_another_vm() {
    let tmp = TempDir::new().unwrap();
    let wasm = fs::read(cube_wasm()).unwrap();
    let config = DriverConfig::granting(&WorldDriver::world_capabilities());
    let mut live = WorldDriver::new(&wasm, config.clone()).unwrap();
    let out = live.run_ticks(20).unwrap();
    let log = live.input_log().unwrap().unwrap();
    let inputs = RunInputs {
        dol_source: None,
        compiler: "dol 0.8.5".into(),
        vm_commit: "ffffffffffffffffffffffffffffffffffffffff".into(),
        seed: None,
        parameters: BTreeMap::new(),
        checkpoint_every: 10,
    };
    let core = RunCore::from_run(&wasm, &log, &out, &inputs, config).unwrap();
    let key = ed25519_dalek::SigningKey::from_bytes(&[9; 32]);
    let rec = RunRecord::sign(core, &key, "elsewhere", "2026-12-23T00:00:00Z");
    let path = tmp.path().join("other-vm.run.json");
    fs::write(&path, serde_json::to_vec(&rec).unwrap()).unwrap();
    let out = fails(
        &vudo(
            &["replay", s(&path), "--wasm", s(&cube_wasm())],
            tmp.path(),
            tmp.path(),
        ),
        "vudo replay of another VM's record",
    );
    assert!(out.contains("made on VM ffffffff"), "{out}");
}

#[test]
fn replay_attest_adds_a_verified_attestation() {
    let tmp = TempDir::new().unwrap();
    let path = record_cube(tmp.path());
    ok(
        &vudo(
            &["replay", s(&path), "--wasm", s(&cube_wasm()), "--attest"],
            tmp.path(),
            tmp.path(),
        ),
        "vudo replay --attest",
    );
    let rec: RunRecord = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    rec.verify().unwrap();
    assert_eq!(rec.attestations.len(), 1);
    assert_eq!(rec.attestations[0].vm_commit, rec.core.vm_commit);
}
