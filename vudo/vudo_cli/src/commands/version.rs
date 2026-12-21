//! `vudo version`: the CLI version, and with `--full` the three values a run
//! record carries (roadmap C1).

use clap::Args;

/// Arguments for `vudo version`.
#[derive(Args, Debug)]
pub struct VersionArgs {
    /// Also print the DOL compiler version, the VM commit and the world ABI
    #[arg(long)]
    pub full: bool,
}

/// Prints the version lines to stdout.
pub fn execute(args: &VersionArgs) {
    println!("vudo {}", env!("CARGO_PKG_VERSION"));
    if args.full {
        println!("compiler: dol {}", env!("VUDO_DOL_VERSION"));
        println!("vm_commit: {}", env!("VUDO_VM_COMMIT"));
        println!("abi: {}", vudo_vm::world::MODULE);
    }
}
