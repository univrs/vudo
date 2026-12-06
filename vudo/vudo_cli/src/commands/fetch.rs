//! `vudo fetch` - Download a Spirit package from a node and verify it
//! (RFC 0004 D4c)
//!
//! Uses the public read API (C3): `GET /api/packages/resolve?name=…` for a
//! name, then `GET /api/packages/<hash>`. The bytes must hash to the content
//! address, both signatures must verify, and a package fetched by name must
//! be that name; otherwise nothing is written.

use anyhow::{Context, Result};
use clap::Args;
use colored::*;
use std::fs;
use std::path::PathBuf;

use super::remote::{RemoteArgs, NEXUS};
use crate::config::VudoConfig;
use vudo_cli::node::{self, Target};

#[derive(Args, Debug)]
pub struct FetchArgs {
    /// Content hash (64 hex) or Spirit name `<author key hex>/<name>@<version>`
    pub spirit: String,

    #[command(flatten)]
    pub remote: RemoteArgs,

    /// Where to write the package (default: <name>-<version>.signed.spirit)
    #[arg(short, long)]
    pub output: Option<PathBuf>,
}

pub async fn execute(args: FetchArgs, _config: &VudoConfig) -> Result<()> {
    let target: Target = args.spirit.parse()?;
    let section = args.remote.section()?;
    let url = args.remote.node_url(&section, Some(NEXUS))?;
    // Reads are public; credentials only let the node pull a package it
    // does not hold, so an unset env var is not an error here.
    let auth = args.remote.credentials(&section).unwrap_or(None);
    let client = node::Node::new(&url, auth);
    println!(
        "{} {} from {}",
        "Fetching".green().bold(),
        args.spirit,
        client.base()
    );

    let fetched = client.fetch(&target, &section.providers).await?;
    let m = &fetched.package.manifest;
    let out = args
        .output
        .unwrap_or_else(|| PathBuf::from(format!("{}-{}.signed.spirit", m.name, m.version)));
    fs::write(&out, &fetched.bytes).with_context(|| format!("Failed to write {:?}", out))?;

    let name = fetched.package.name();
    println!("  {} {}", "Name:".cyan(), name);
    println!("  {} {}", "Content hash:".cyan(), fetched.hash);
    println!("  {} {}", "ABI:".cyan(), m.abi.as_deref().unwrap_or("vudo"));
    if let Some(w) = &m.world {
        println!(
            "  {} {} Hz, exports {}",
            "World:".cyan(),
            w.fixed_hz,
            w.exports.join(", ")
        );
    }
    if let Some(s) = m.presentation.as_ref().and_then(|p| p.summary.as_ref()) {
        println!("  {} {}", "Summary:".cyan(), s);
    }
    println!("  {} {} bytes", "WASM:".cyan(), fetched.wasm.len());
    println!(
        "\n{} Signatures verified; wrote {:?}",
        "✓".green().bold(),
        out
    );
    if node::is_world_spirit(m, &fetched.wasm) {
        println!("  {} {}", "Play:".cyan(), node::play_url(&name));
    }
    Ok(())
}
