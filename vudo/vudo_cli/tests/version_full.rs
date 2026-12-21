//! Roadmap step C1: `vudo version --full` prints the three values every run
//! record carries: the DOL compiler version, the VM commit and the world ABI.

use std::process::Command;

fn full() -> Vec<(String, String)> {
    let out = Command::new(env!("CARGO_BIN_EXE_vudo"))
        .args(["version", "--full"])
        .output()
        .expect("vudo runs");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .filter_map(|l| l.split_once(": "))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect()
}

fn field(name: &str) -> String {
    full()
        .into_iter()
        .find(|(k, _)| k == name)
        .unwrap_or_else(|| panic!("no `{name}:` line"))
        .1
}

#[test]
fn compiler_is_the_dol_in_cargo_lock() {
    let lock =
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../Cargo.lock")).unwrap();
    let after = &lock[lock.find("name = \"dol\"\nversion = \"").unwrap() + 24..];
    let locked = &after[..after.find('"').unwrap()];
    assert_eq!(field("compiler"), format!("dol {locked}"));
}

#[test]
fn vm_commit_is_this_checkout() {
    let head = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .unwrap();
    let head = String::from_utf8(head.stdout).unwrap();
    let vm = field("vm_commit");
    assert_eq!(vm.trim_end_matches("-dirty"), head.trim());
}

#[test]
fn abi_is_the_vm_world_module() {
    assert_eq!(field("abi"), vudo_vm::world::MODULE);
}

#[test]
fn version_without_full_is_one_line() {
    let out = Command::new(env!("CARGO_BIN_EXE_vudo"))
        .arg("version")
        .output()
        .unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    assert_eq!(text, format!("vudo {}\n", env!("CARGO_PKG_VERSION")));
}
