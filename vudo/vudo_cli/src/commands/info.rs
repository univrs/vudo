//! `vudo info` - Show Spirit details

use anyhow::{Context, Result};
use clap::Args;
use colored::*;
use std::fs;
use std::path::PathBuf;

use super::remote::{RemoteArgs, NEXUS};
use crate::config::VudoConfig;
use vudo_cli::node::{self, Target};

#[derive(Args, Debug)]
pub struct InfoArgs {
    /// Path to a Spirit package, or a Spirit on a node: content hash (64 hex)
    /// or name `<author key hex>/<name>@<version>`
    pub spirit: String,

    /// Show detailed information
    #[arg(short, long)]
    pub verbose: bool,

    #[command(flatten)]
    pub remote: RemoteArgs,
}

pub async fn execute(args: InfoArgs, _config: &VudoConfig) -> Result<()> {
    let spirit_path = PathBuf::from(&args.spirit);
    if !spirit_path.exists() {
        return show_remote_spirit_info(&args).await;
    }

    println!(
        "{} Spirit information: {}",
        "Fetching".green().bold(),
        args.spirit.cyan()
    );
    println!();
    show_local_spirit_info(&spirit_path, args.verbose)
}

fn show_local_spirit_info(path: &PathBuf, verbose: bool) -> Result<()> {
    println!("{} Local Spirit Package", "Type:".cyan().bold());
    println!("{} {:?}", "Path:".cyan(), path);

    // Read package
    let package_data =
        fs::read(path).with_context(|| format!("Failed to read Spirit package: {:?}", path))?;

    println!("{} {} bytes", "Size:".cyan(), package_data.len());

    // Check if signed
    if package_data.starts_with(b"SIGNED\n") {
        println!("{} {}", "Signed:".cyan(), "Yes".green());

        // Extract signature info
        let content = String::from_utf8_lossy(&package_data);
        let lines: Vec<&str> = content.lines().collect();
        if lines.len() >= 2 {
            println!("{} {}", "Public Key:".cyan(), lines[1]);
            if verbose && lines.len() >= 3 {
                println!("{} {}", "Signature:".cyan(), lines[2]);
            }
        }
    } else {
        println!("{} {}", "Signed:".cyan(), "No".yellow());
    }

    // Try to extract manifest
    let content = String::from_utf8_lossy(&package_data);
    if let Some(manifest_start) = content.find("MANIFEST\n") {
        if let Some(manifest_end) = content[manifest_start..].find("\n\nWASM") {
            let manifest_text = &content[manifest_start + 9..manifest_start + manifest_end];

            if let Ok(manifest) = toml::from_str::<spirit_runtime::Manifest>(manifest_text) {
                println!();
                println!("{}", "Manifest:".cyan().bold());
                println!("{} {}", "  Name:".cyan(), manifest.name);
                println!("{} {}", "  Version:".cyan(), manifest.version);

                if verbose {
                    if let Some(desc) = &manifest.description {
                        println!("{} {}", "  Description:".cyan(), desc);
                    }
                    println!("{} {}", "  Author:".cyan(), manifest.author);
                }
            }
        }
    }

    Ok(())
}

/// Everything shown here comes from the package the node serves, after the
/// same checks `vudo fetch` makes (content hash, both signatures, the name
/// record). Nodes keep no download counts or ratings, so none are shown.
async fn show_remote_spirit_info(args: &InfoArgs) -> Result<()> {
    let target: Target = args.spirit.parse().with_context(|| {
        format!(
            "{:?}: no such file, and not a Spirit address (a 64-hex content hash \
             or <author key hex>/<name>@<version>)",
            args.spirit
        )
    })?;
    let section = args.remote.section()?;
    let url = args.remote.node_url(&section, Some(NEXUS))?;
    // Reads are public, as for `vudo fetch`.
    let auth = args.remote.credentials(&section).unwrap_or(None);
    let client = node::Node::new(&url, auth);
    println!(
        "{} Spirit information: {} from {}",
        "Fetching".green().bold(),
        args.spirit.cyan(),
        client.base()
    );
    println!();

    let fetched = client.fetch(&target, &section.providers).await?;
    let m = &fetched.package.manifest;
    println!("{} Remote Spirit", "Type:".cyan().bold());
    println!("{} {}", "Name:".cyan(), fetched.package.name());
    println!("{} {}", "Version:".cyan(), m.version);
    println!("{} {}", "Author:".cyan(), m.author);
    println!("{} {}", "Content hash:".cyan(), fetched.hash);
    println!("{} {}", "ABI:".cyan(), m.abi.as_deref().unwrap_or("vudo"));
    if let Some(w) = &m.world {
        println!(
            "{} {} Hz, exports {}",
            "World:".cyan(),
            w.fixed_hz,
            w.exports.join(", ")
        );
    }
    if let Some(s) = m.presentation.as_ref().and_then(|p| p.summary.as_ref()) {
        println!("{} {}", "Summary:".cyan(), s);
    }
    println!("{} {} bytes", "WASM:".cyan(), fetched.wasm.len());
    if args.verbose {
        if let Some(desc) = &m.description {
            println!("{} {}", "Description:".cyan(), desc);
        }
    }
    println!("\n{} Signatures verified", "✓".green().bold());
    Ok(())
}
