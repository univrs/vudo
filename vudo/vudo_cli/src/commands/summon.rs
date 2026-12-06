//! `vudo summon` - Summon a Spirit on a node by name or content hash
//!
//! Posts `{name | hash, entry, args}` to the node's `POST /api/spirits`
//! (authenticated, `[publish] auth`). The node resolves the name in the DHT,
//! fetches the package from a provider through its verified path and runs
//! `entry` once; this command reports the run and fails unless it completed
//! (Spirit Hosting H2d-3).
//!
//! World Spirits are not one-shot (RFC 0004 C4): before invoking, the
//! package is read over the public API and a world Spirit is refused locally
//! with a pointer to `vudo serve` and the player. That matters for nodes
//! before N2, which would run a world guest's `main` once with every world
//! call failing; N2 nodes answer 422 `world_spirit_client_run` themselves.

use anyhow::Result;
use clap::Args;
use colored::*;

use super::remote::RemoteArgs;
use crate::config::VudoConfig;
use vudo_cli::node::{self, Summon, Target};

#[derive(Args, Debug)]
pub struct SummonArgs {
    /// Spirit name `<author key hex>/<name>@<version>`, or its content hash
    pub spirit: String,

    #[command(flatten)]
    pub remote: RemoteArgs,

    /// Exported function to invoke
    #[arg(short, long, default_value = "main")]
    pub entry: String,

    /// Integer arguments (i64), comma separated
    #[arg(short, long, value_delimiter = ',', allow_hyphen_values = true)]
    pub args: Vec<i64>,

    /// Fuel budget (may lower the manifest's, never raise it)
    #[arg(long)]
    pub fuel: Option<u64>,
}

pub async fn execute(args: SummonArgs, _config: &VudoConfig) -> Result<()> {
    println!(
        "{} Spirit: {}",
        "Summoning".green().bold(),
        args.spirit.cyan()
    );
    let target: Target = args.spirit.parse()?;
    let section = args.remote.section()?;
    let client = args.remote.client(&section, None)?;
    println!("  {} {}", "Node:".cyan(), client.base());

    // Best effort: a package we cannot read here is still summoned, and the
    // node decides.
    match client.fetch(&target, &section.providers).await {
        Ok(f) if node::is_world_spirit(&f.package.manifest, &f.wasm) => {
            anyhow::bail!("{}", node::world_spirit_message(&args.spirit))
        }
        Ok(_) => {}
        Err(e) => println!(
            "  {} could not read the package first ({e:#}); asking the node to run it",
            "Note:".yellow()
        ),
    }

    let instance = client
        .summon(&Summon {
            target,
            entry: args.entry,
            args: args.args,
            fuel: args.fuel,
        })
        .await?;

    println!("  {} {}", "Instance:".cyan(), instance.id);
    println!(
        "  {} {}@{}",
        "Spirit:".cyan(),
        instance.name,
        instance.version
    );
    println!("  {} {}", "Fuel consumed:".cyan(), instance.fuel_consumed);
    println!(
        "  {} {}",
        "Result:".cyan(),
        serde_json::Value::from(instance.result.clone())
    );
    println!(
        "\n{} {} ran on the node",
        "✓".green().bold(),
        instance.entry
    );

    Ok(())
}
