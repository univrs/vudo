//! Records, at build time, the two values `vudo version --full` cannot read
//! at run time: the DOL compiler built in, and the commit of the VM.

use std::path::Path;
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn main() {
    // Cargo.lock, not Cargo.toml: the lock names the dol actually compiled in.
    let lock = Path::new("../Cargo.lock");
    println!("cargo:rerun-if-changed=../Cargo.lock");
    let dol = std::fs::read_to_string(lock)
        .ok()
        .and_then(|text| {
            let after = text.split_once("name = \"dol\"\nversion = \"")?.1;
            Some(after[..after.find('"')?].to_string())
        })
        .unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=VUDO_DOL_VERSION={dol}");

    // The VM is in this repository, so its commit is HEAD; `-dirty` when
    // vudo_vm itself has uncommitted changes, so a record never names a
    // commit whose VM it did not run.
    let commit = match git(&["rev-parse", "HEAD"]) {
        Some(head) => {
            let dirty = git(&[
                "status",
                "--porcelain",
                "--untracked-files=no",
                "--",
                "../vudo_vm",
            ])
            .is_some_and(|s| !s.is_empty());
            if dirty {
                format!("{head}-dirty")
            } else {
                head
            }
        }
        None => "unknown".into(),
    };
    println!("cargo:rustc-env=VUDO_VM_COMMIT={commit}");
    println!("cargo:rerun-if-changed=../vudo_vm/src");
    for path in ["HEAD", "index"] {
        if let Some(p) = git(&["rev-parse", "--git-path", path]) {
            println!("cargo:rerun-if-changed={p}");
        }
    }
}
