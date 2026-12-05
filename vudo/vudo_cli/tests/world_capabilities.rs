//! `vudo run` grants `vudo_world_v1` capabilities (RFC 0004 D1a).
//!
//! The guest calls `host_surface_info` (gated by `world.render.v1`) and
//! returns the status, so the printed result shows whether the grant took
//! effect: `0` when granted, `-1` (CAPABILITY_DENIED) when not.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};
use tempfile::TempDir;

const SURFACE_INFO_GUEST: &str = r#"
(module
  (import "vudo_world_v1" "host_surface_info" (func $surface_info (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  ;; SurfaceInfo v1 output header: version 1, flags 0, size 24
  (data (i32.const 0) "\01\00\00\00\18\00\00\00")
  (func (export "main") (result i32)
    (call $surface_info (i32.const 0) (i32.const 24))))
"#;

fn run_vudo(args: &[&str], dir: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_vudo"))
        .args(args)
        .current_dir(dir)
        .output()
        .expect("Failed to execute vudo")
}

fn stdout_of(output: &Output) -> String {
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    assert!(
        output.status.success(),
        "vudo run failed\nstdout:\n{}\nstderr:\n{}",
        stdout,
        String::from_utf8_lossy(&output.stderr)
    );
    stdout
}

fn write_guest(dir: &Path, file: &str) -> String {
    let path = dir.join(file);
    fs::write(&path, wat::parse_str(SURFACE_INFO_GUEST).unwrap()).unwrap();
    path.to_str().unwrap().to_string()
}

#[test]
fn run_accepts_world_render_capability_flag() {
    let tmp = TempDir::new().unwrap();
    let wasm = write_guest(tmp.path(), "world.wasm");

    let out = stdout_of(&run_vudo(
        &["run", &wasm, "--capabilities", "world_render"],
        tmp.path(),
    ));
    assert!(out.contains("WorldRender"), "{}", out);
    assert!(out.contains("Result: 0"), "grant not in effect:\n{}", out);
}

#[test]
fn run_without_world_render_is_denied() {
    // Negative oracle: no grant, the world call returns CAPABILITY_DENIED.
    let tmp = TempDir::new().unwrap();
    let wasm = write_guest(tmp.path(), "world.wasm");

    let out = stdout_of(&run_vudo(&["run", &wasm], tmp.path()));
    assert!(out.contains("Result: -1"), "{}", out);
}

#[test]
fn run_grants_world_capabilities_from_manifest() {
    let tmp = TempDir::new().unwrap();
    let project = tmp.path();
    fs::write(
        project.join("manifest.toml"),
        r#"name = "world-guest"
version = { major = 0, minor = 1, patch = 0 }
author = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
abi = "vudo_world_v1"
capabilities = ["world_time", "world_render"]

[world]
exports = ["main"]
fixed_hz = 60
"#,
    )
    .unwrap();
    write_guest(project, "world-guest.spirit");

    let out = stdout_of(&run_vudo(&["run"], project));
    assert!(out.contains("WorldTime"), "{}", out);
    assert!(out.contains("Result: 0"), "grant not in effect:\n{}", out);
}
