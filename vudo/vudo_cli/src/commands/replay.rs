//! `vudo replay`: verify a signed run record and replay it (roadmap V5).
//!
//! The record's signature and core address are checked first, then the VM
//! commit, module and ABI, before anything is instantiated. The replay must
//! reproduce every checkpoint hash and the recorded events. `--attest` adds
//! this host's signed attestation to the record file.

use anyhow::{Context, Result};
use clap::Args;
use colored::*;
use std::fs;
use std::path::PathBuf;

use crate::commands::run::{host_node, parse_capability_names, world_config, WorldRun};
use crate::config::VudoConfig;
use crate::project::Session;
use vudo_vm::world::driver::DEFAULT_FUEL_PER_CALL;
use vudo_vm::world::record::{replay_record, RecordError, RunRecord};

/// Arguments for `vudo replay`.
#[derive(Args, Debug)]
pub struct ReplayArgs {
    /// The run record (written by `vudo run --record`)
    pub record: PathBuf,

    /// The world module the record was made with
    #[arg(long)]
    pub wasm: PathBuf,

    /// After a successful replay, add this host's signed attestation
    #[arg(long)]
    pub attest: bool,

    /// Key that signs the attestation (default: the `vudo sign` key)
    #[arg(long, requires = "attest")]
    pub key: Option<PathBuf>,
}

pub async fn execute(args: ReplayArgs, config: &VudoConfig) -> Result<()> {
    let bytes = fs::read(&args.record).with_context(|| format!("reading {:?}", args.record))?;
    let mut record: RunRecord = serde_json::from_slice(&bytes)
        .with_context(|| format!("parsing run record {:?}", args.record))?;
    record.verify()?;
    println!("{} run record {:?}", "Verified".green().bold(), args.record);
    println!("  {} {}", "Core:".cyan(), record.core_sha256);
    println!(
        "  {} {} on {}",
        "Signed by:".cyan(),
        record.signer,
        record.host_node
    );

    // Another VM's record is refused before anything else is read or run.
    let vm_commit = env!("VUDO_VM_COMMIT");
    if record.core.vm_commit != vm_commit {
        return Err(RecordError::VmMismatch {
            recorded: record.core.vm_commit.clone(),
            running: vm_commit.into(),
        }
        .into());
    }

    let wasm = fs::read(&args.wasm).with_context(|| format!("reading {:?}", args.wasm))?;
    let param = |k: &str| record.core.parameters.get(k).cloned().unwrap_or_default();
    // Replay with exactly the grants the run had: a world can query its
    // capability state, so a superset could change what it does.
    let capabilities = parse_capability_names(&param("capabilities"))?;
    let session = Session::Ticks(0);
    let run = WorldRun {
        wasm: &wasm,
        capabilities: &capabilities,
        session: &session,
        render: false,
        fuel_per_call: param("fuel_per_call")
            .parse()
            .unwrap_or(DEFAULT_FUEL_PER_CALL),
        memory_bytes: None,
        fixed_hz: param("fixed_hz").parse().unwrap_or(60),
    };
    let out = replay_record(&wasm, &record.core, world_config(&run), vm_commit)?;
    println!(
        "  {} {} checkpoints reproduced (last tick {}, state hash {})",
        "✓".green().bold(),
        record.core.checkpoints.len(),
        out.tick.unwrap_or(0),
        out.state_hash_hex()
    );

    if args.attest {
        let key_file = args
            .key
            .clone()
            .unwrap_or_else(|| crate::commands::sign::default_key_path(config));
        let key = crate::commands::sign::load_or_create_signing_key(&key_file)?;
        record.attest(&key, &host_node(), vm_commit);
        record.verify()?;
        fs::write(&args.record, serde_json::to_vec_pretty(&record)?)
            .with_context(|| format!("writing {:?}", args.record))?;
        println!(
            "  {} attestation {} of {}",
            "Added".green(),
            record.attestations.len(),
            args.record.display()
        );
    }
    Ok(())
}
