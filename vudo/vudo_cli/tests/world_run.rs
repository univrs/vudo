//! RFC 0004 D1b through the `vudo` binary: `vudo run` world mode, real
//! `vudo test` against vudo.toml goldens, and `vudo new --template world`.
//!
//! The guests are the vendored demo Spirits (`demos/*/vendor/*.wasm`), so
//! these tests need no Rust-to-wasm build. The full
//! `vudo new --template world && vudo build && vudo test` path needs the
//! network and the wasm32 target: `world_template_builds_and_passes_its_goldens`
//! is `#[ignore]`d; run it with `cargo test -p vudo_cli --test world_run -- --ignored`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use tempfile::TempDir;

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

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

#[test]
fn run_cube_script_prints_golden_hash_and_tick() {
    let tmp = TempDir::new().unwrap();
    let log = tmp.path().join("cube.vcil");
    let out = ok(
        &vudo(
            &[
                "run",
                s(&cube_wasm()),
                "--script",
                s(&cube_script()),
                "--capabilities",
                "world",
                "--save-log",
                s(&log),
            ],
            tmp.path(),
            tmp.path(),
        ),
        "vudo run --script",
    );
    assert!(out.contains("Tick: 634"), "{out}");
    assert!(out.contains(&format!("State hash: {CUBE_GOLDEN}")), "{out}");
    assert_eq!(fs::metadata(&log).unwrap().len(), 48 + 32 * 634);

    // The saved VCIL log replays to the same hash with no input or clock.
    let out = ok(
        &vudo(
            &[
                "run",
                s(&cube_wasm()),
                "--replay",
                s(&log),
                "--capabilities",
                "world",
            ],
            tmp.path(),
            tmp.path(),
        ),
        "vudo run --replay",
    );
    assert!(out.contains("Tick: 634"), "{out}");
    assert!(out.contains(CUBE_GOLDEN), "{out}");
}

#[test]
fn run_world_without_world_capabilities_fails_with_capability_denied() {
    let tmp = TempDir::new().unwrap();
    let o = vudo(
        &["run", s(&cube_wasm()), "--ticks", "5"],
        tmp.path(),
        tmp.path(),
    );
    let t = text(&o);
    assert!(!o.status.success(), "must fail:\n{t}");
    assert!(t.contains("CAPABILITY_DENIED"), "{t}");
    assert!(t.contains("world_time"), "{t}");
}

#[test]
fn bare_world_wasm_is_detected_without_flags() {
    // cube.wasm imports vudo_world_v1 and exports init/frame/state_hash_ptr:
    // `vudo run` drives it as a world (default 600 ticks), not one-shot main.
    let tmp = TempDir::new().unwrap();
    let out = ok(
        &vudo(
            &["run", s(&cube_wasm()), "--capabilities", "world"],
            tmp.path(),
            tmp.path(),
        ),
        "vudo run (detected world)",
    );
    assert!(out.contains("init + tick() x 600"), "{out}");
    assert!(out.contains("Tick: 601"), "{out}");
}

/// A scaffolded world project with the vendored cube.wasm as its build
/// output (the template is the cube, so its goldens must hold).
fn world_project(tmp: &Path) -> PathBuf {
    ok(
        &vudo(&["new", "my-world", "--template", "world"], tmp, tmp),
        "vudo new --template world",
    );
    let p = tmp.join("my-world");
    fs::copy(cube_wasm(), p.join("my-world.wasm")).unwrap();
    p
}

#[test]
fn new_world_template_scaffolds_a_world_project() {
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    for f in [
        "vudo.toml",
        "manifest.toml",
        "Cargo.toml",
        "rust-toolchain.toml",
        "build.rs",
        "world.dol",
        "src/lib.rs",
        "src/sim.rs",
        "src/input.rs",
        "src/content.rs",
        "tests/session.script.json",
    ] {
        assert!(p.join(f).is_file(), "missing {f}");
    }
    let m: vudo_cli::spirit_runtime::Manifest =
        toml::from_str(&fs::read_to_string(p.join("manifest.toml")).unwrap()).unwrap();
    assert_eq!(m.name, "my-world");
    assert_eq!(m.abi.as_deref(), Some("vudo_world_v1"));
    assert_eq!(m.world.as_ref().unwrap().fixed_hz, 60);
    assert_eq!(m.capabilities.len(), 3);
    // Signed world-run budget (RFC 0004 N4): the node cap.
    assert_eq!(m.resources.as_ref().and_then(|r| r.fuel), Some(50_000_000));
    let cargo = fs::read_to_string(p.join("Cargo.toml")).unwrap();
    assert!(cargo.contains("name = \"my-world\""), "{cargo}");
    assert!(!cargo.contains("{{"), "unfilled placeholder:\n{cargo}");
    assert!(fs::read_to_string(p.join("world.dol"))
        .unwrap()
        .contains("module spirit.cube @ 0.1.0"));
}

/// DOL fields are declared `name: T` (the `has` prefix is optional and no
/// longer written, agreed 2026-12-23); new projects start in that style.
#[test]
fn new_world_template_declares_fields_without_has() {
    let tmp = TempDir::new().unwrap();
    let dol = fs::read_to_string(world_project(tmp.path()).join("world.dol")).unwrap();
    let with_has: Vec<&str> = dol
        .lines()
        .filter(|l| {
            let mut w = l.split_whitespace();
            w.next() == Some("has") && w.next().is_some_and(|n| n.ends_with(':'))
        })
        .collect();
    assert!(
        with_has.is_empty(),
        "fields still written with has: {with_has:#?}"
    );
}

#[test]
fn vudo_test_passes_template_goldens_and_run_uses_the_project() {
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    let out = ok(&vudo(&["test"], &p, tmp.path()), "vudo test");
    assert!(out.contains("golden scripted-session"), "{out}");
    assert!(out.contains("2 passed, 0 failed"), "{out}");

    // `vudo run` in the project: vudo.toml [run] script, manifest grants.
    let out = ok(&vudo(&["run"], &p, tmp.path()), "vudo run (project)");
    assert!(out.contains("Tick: 634"), "{out}");
    assert!(out.contains(CUBE_GOLDEN), "{out}");
}

#[test]
fn vudo_test_fails_on_a_wrong_golden_and_bless_repins_it() {
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    let toml = p.join("vudo.toml");
    let good = fs::read_to_string(&toml).unwrap();
    let wrong = good.replace(CUBE_GOLDEN, &"0".repeat(64));
    assert_ne!(good, wrong);
    fs::write(&toml, &wrong).unwrap();

    let o = vudo(&["test"], &p, tmp.path());
    let t = text(&o);
    assert!(!o.status.success(), "wrong golden must fail:\n{t}");
    assert!(t.contains("FAILED"), "{t}");
    assert!(t.contains(&format!("state hash {CUBE_GOLDEN}")), "{t}");

    ok(
        &vudo(&["test", "--bless"], &p, tmp.path()),
        "vudo test --bless",
    );
    let blessed = fs::read_to_string(&toml).unwrap();
    assert!(blessed.contains(CUBE_GOLDEN), "{blessed}");
    assert!(
        blessed.contains("# `vudo test`"),
        "comments kept:\n{blessed}"
    );
    ok(&vudo(&["test"], &p, tmp.path()), "vudo test after bless");
}

#[test]
fn vudo_test_fails_on_a_wrong_tick() {
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    let toml = p.join("vudo.toml");
    let t = fs::read_to_string(&toml)
        .unwrap()
        .replace("tick = 634", "tick = 633");
    fs::write(&toml, t).unwrap();
    let o = vudo(&["test"], &p, tmp.path());
    assert!(!o.status.success(), "{}", text(&o));
    assert!(
        text(&o).contains("tick Some(634), expected Some(633)"),
        "{}",
        text(&o)
    );
}

/// End to end, as a developer runs it. Needs network (univrs/dol git
/// dependencies), rustup and a few minutes for the first build.
#[test]
#[ignore = "builds a Rust world Spirit from git dependencies (network, ~minutes)"]
fn world_template_builds_and_passes_its_goldens() {
    let tmp = TempDir::new().unwrap();
    ok(
        &vudo(&["new", "x", "--template", "world"], tmp.path(), tmp.path()),
        "vudo new",
    );
    let p = tmp.path().join("x");
    let home = PathBuf::from(std::env::var("HOME").unwrap());
    let real_home = |args: &[&str]| {
        // Real HOME so cargo and rustup find their caches.
        Command::new(env!("CARGO_BIN_EXE_vudo"))
            .args(args)
            .current_dir(&p)
            .env("HOME", &home)
            .env_remove("RUSTUP_TOOLCHAIN")
            .output()
            .unwrap()
    };
    ok(&real_home(&["build"]), "vudo build");
    assert!(p.join("x.wasm").is_file());
    let out = ok(&real_home(&["test"]), "vudo test");
    assert!(out.contains("2 passed, 0 failed"), "{out}");
}

/// `vudo new --template dol-world`: hello-dol written in DOL, built by the
/// DOL compiler inside `vudo build` with no Rust toolchain. Same source and
/// compiler as the godseye demo's vendored hello.wasm, so the bytes match.
fn dol_world_project(tmp: &Path) -> PathBuf {
    ok(
        &vudo(
            &["new", "my-dol-world", "--template", "dol-world"],
            tmp,
            tmp,
        ),
        "vudo new --template dol-world",
    );
    tmp.join("my-dol-world")
}

#[test]
fn dol_world_template_builds_hello_dol_and_passes_its_golden() {
    let tmp = TempDir::new().unwrap();
    let p = dol_world_project(tmp.path());
    let toml = fs::read_to_string(p.join("vudo.toml")).unwrap();
    assert!(toml.contains("track = \"dol\""), "{toml}");
    let m: spirit_runtime::Manifest =
        toml::from_str(&fs::read_to_string(p.join("manifest.toml")).unwrap()).unwrap();
    assert_eq!(m.abi.as_deref(), Some("vudo_world_v1"));

    ok(&vudo(&["build"], &p, tmp.path()), "vudo build");
    let built = fs::read(p.join("my-dol-world.wasm")).expect("vudo build writes <name>.wasm");
    let vendored = fs::read(repo().join("demos/godseye/vendor/hello.wasm")).unwrap();
    assert!(
        built == vendored,
        "template build differs from the vendored hello.wasm"
    );

    let out = ok(&vudo(&["test"], &p, tmp.path()), "vudo test");
    assert!(out.contains("1 passed, 0 failed"), "{out}");
}

#[test]
fn dol_world_memory_pages_sets_the_module_memory() {
    let tmp = TempDir::new().unwrap();
    let p = dol_world_project(tmp.path());
    let toml = p.join("vudo.toml");
    let t = fs::read_to_string(&toml)
        .unwrap()
        .replace("[build]\n", "[build]\nmemory_pages = 12\n");
    fs::write(&toml, t).unwrap();
    ok(&vudo(&["build"], &p, tmp.path()), "vudo build");
    let wasm = fs::read(p.join("my-dol-world.wasm")).unwrap();
    let engine = wasmtime::Engine::default();
    let module = wasmtime::Module::new(&engine, &wasm).unwrap();
    let pages = module
        .exports()
        .find_map(|e| e.ty().memory().map(|m| m.minimum()))
        .expect("an exported memory");
    assert_eq!(pages, 12);
}

/// A DOL mistake in a dol-world project: `vudo build` fails and prints the
/// compiler's reason and line, not only "DOL compilation failed".
#[test]
fn dol_world_build_error_names_the_reason_and_line() {
    let tmp = TempDir::new().unwrap();
    let p = dol_world_project(tmp.path());
    let main = p.join("src/main.dol");
    let mut src = fs::read_to_string(&main).unwrap();
    // The parser stops at the `}` where the missing operand should be.
    let line = src.lines().count() + 4;
    src.push_str("\nfun broken() -> i64 {\n    return 1 +\n}\n");
    fs::write(&main, src).unwrap();

    let out = vudo(&["build"], &p, tmp.path());
    assert!(!out.status.success(), "a broken main.dol must not build");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("DOL compilation failed"), "{err}");
    assert!(err.contains("parse error"), "no reason: {err}");
    assert!(
        err.contains(&format!("line {line}")),
        "no line {line}: {err}"
    );
}

/// Copies a demo room into `tmp`, so `vudo test` never writes into the repo.
fn room(tmp: &Path, name: &str) -> PathBuf {
    fn copy(src: &Path, dst: &Path) {
        fs::create_dir_all(dst).unwrap();
        for e in fs::read_dir(src).unwrap() {
            let e = e.unwrap();
            if e.file_type().unwrap().is_dir() {
                copy(&e.path(), &dst.join(e.file_name()));
            } else {
                fs::copy(e.path(), dst.join(e.file_name())).unwrap();
            }
        }
    }
    let dst = tmp.join(name);
    copy(&repo().join("demos").join(name), &dst);
    dst
}

/// Every demo room with a vudo.toml (the Principle rooms: DOL worlds whose
/// goldens the browser runners reach too).
fn rooms_with_goldens() -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(repo().join("demos"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.join("vudo.toml").is_file())
        .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn every_demo_room_passes_its_vm_goldens() {
    // The VUDO VM reaches each room's vudo.toml goldens, which each room's
    // run.mjs checks against the browser host's (golden.json).
    let names = rooms_with_goldens();
    for want in ["principle-one", "principle-two", "principle-zero"] {
        assert!(
            names.iter().any(|n| n == want),
            "{want} lost its vudo.toml: {names:?}"
        );
    }
    for name in &names {
        let tmp = TempDir::new().unwrap();
        let p = room(tmp.path(), name);
        let toml = fs::read_to_string(p.join("vudo.toml")).unwrap();
        let cases = toml.matches("[[test.golden]]").count();
        assert!(cases > 0, "{name}: vudo.toml has no [[test.golden]]");
        let out = ok(
            &vudo(&["test"], &p, tmp.path()),
            &format!("vudo test ({name})"),
        );
        assert!(
            out.contains(&format!("{cases} passed, 0 failed, {cases} total")),
            "{name}: expected {cases} goldens:\n{out}"
        );
    }
}

#[test]
fn every_demo_room_fails_on_a_changed_golden() {
    // Negative oracle: the first golden's state hash with one digit changed
    // must fail `vudo test`, naming that golden, in every room.
    for name in rooms_with_goldens() {
        let tmp = TempDir::new().unwrap();
        let p = room(tmp.path(), &name);
        let path = p.join("vudo.toml");
        let toml = fs::read_to_string(&path).unwrap();
        let at = toml.find("state_hash = \"").expect("a state_hash") + 14;
        let digit = if toml.as_bytes()[at] == b'0' {
            "1"
        } else {
            "0"
        };
        let golden = toml[..at]
            .rsplit("name = \"")
            .next()
            .and_then(|r| r.split('"').next())
            .unwrap()
            .to_string();
        fs::write(&path, format!("{}{digit}{}", &toml[..at], &toml[at + 1..])).unwrap();
        let o = vudo(&["test"], &p, tmp.path());
        let t = text(&o);
        assert!(!o.status.success(), "{name}: must fail:\n{t}");
        assert!(
            t.contains(&format!("golden {golden} ")) && t.contains("FAILED"),
            "{name}:\n{t}"
        );
    }
}

#[test]
fn principle_two_replay_of_a_changed_command_diverges() {
    // Negative oracle: one recorded command's subject changed by one, and the
    // replay must refuse at that command's tick, not reach a hash.
    let tmp = TempDir::new().unwrap();
    let p = room(tmp.path(), "principle-two");
    let mut log = fs::read(p.join("logs/retune.vcil")).unwrap();
    let at = (48..log.len())
        .step_by(32)
        .find(|&at| u16::from_le_bytes([log[at + 8], log[at + 9]]) == 4)
        .expect("a kind 4 command record");
    let tick = u64::from_le_bytes(log[at..at + 8].try_into().unwrap());
    log[at + 12] += 1;
    fs::write(p.join("logs/retune.vcil"), &log).unwrap();
    let o = vudo(&["run", "--replay", "logs/retune.vcil"], &p, tmp.path());
    let t = text(&o);
    assert!(!o.status.success(), "must fail:\n{t}");
    assert!(
        t.contains(&format!("replay diverged: at tick {tick}")),
        "{t}"
    );
}
