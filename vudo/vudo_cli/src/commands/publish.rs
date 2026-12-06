//! `vudo publish` - Build, sign and publish a Spirit to a node (RFC 0004 D4c)
//!
//! In a project (no package argument): build if the wasm is missing or older
//! than its sources, apply `[publish] pricing` to the manifest, sign manifest
//! and wasm with the author key (`vudo keygen`), write
//! `<output>.signed.spirit`, then `POST /api/packages` with Basic auth read
//! from the env var `[publish] auth` names. `--dry-run` stops before the
//! network. With a package argument, that signed package is published as is.
//!
//! The node stores the package under SHA-256 of its bytes, announces it and
//! puts `author/name@version` → hash into the DHT.

use anyhow::{Context, Result};
use clap::Args;
use colored::*;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use super::remote::RemoteArgs;
use crate::config::VudoConfig;
use crate::project::Project;
use vudo_cli::node::{self, content_hash, SignedPackage};

#[derive(Args, Debug)]
pub struct PublishArgs {
    /// A signed package (`vudo sign` output) to publish as is. Default:
    /// build, sign and publish the project.
    pub package: Option<PathBuf>,

    #[command(flatten)]
    pub remote: RemoteArgs,

    /// Author signing key (default: ~/.config/vudo/keys/default.key)
    #[arg(short, long)]
    pub key: Option<PathBuf>,

    /// Where to write the signed package (default: <build output>.signed.spirit)
    #[arg(short, long)]
    pub output: Option<PathBuf>,

    /// Build and sign, write the signed package, but send nothing
    #[arg(long)]
    pub dry_run: bool,

    /// Never build; sign the existing build output
    #[arg(long)]
    pub no_build: bool,
}

pub async fn execute(args: PublishArgs, config: &VudoConfig) -> Result<()> {
    let section = args.remote.section()?;
    let bytes = match &args.package {
        Some(path) => {
            println!("{} Spirit package: {:?}", "Publishing".green().bold(), path);
            fs::read(path).with_context(|| format!("Failed to read package: {:?}", path))?
        }
        None => sign_project(&args, &section, config).await?,
    };
    let package = SignedPackage::from_bytes(&bytes)?;
    let hash = content_hash(&bytes);
    let name = package.name();
    print_addresses(&name, &hash);

    if args.dry_run {
        println!(
            "\n{} Dry run: nothing was sent. Check it with `vudo sign --verify <file>`.",
            "✓".green().bold()
        );
        return Ok(());
    }

    // Credentials are resolved before any request: a missing env var sends
    // nothing.
    let client = args.remote.client(&section, None)?;
    println!("  {} {}", "Node:".cyan(), client.base());
    let (published, created) = client.publish(&bytes).await?;

    println!(
        "\n{} {} {} on {}",
        "✓".green().bold(),
        published.spirit_name(),
        if created {
            "published"
        } else {
            "was already published"
        },
        client.base()
    );
    println!("  {} vudo fetch {}", "Fetch:".cyan(), published.hash);
    if package.manifest.abi.as_deref() == Some(node::WORLD_ABI) {
        println!("  {} {}", "Play:".cyan(), node::play_url(&name));
    } else {
        println!("  {} vudo summon {}", "Summon:".cyan(), name);
    }
    Ok(())
}

fn print_addresses(name: &str, hash: &str) {
    println!("  {} {}", "Name:".cyan(), name);
    println!("  {} {}", "Content hash:".cyan(), hash);
    println!("  {} {}", "DHT name:".cyan(), node::dht_name_key(name));
    println!("  {} {}", "Play URL:".cyan(), node::play_url(name));
    println!("  {} {}", "Play URL:".cyan(), node::play_url(hash));
}

/// Build if needed, sign, and write the signed package. Returns its bytes.
async fn sign_project(
    args: &PublishArgs,
    section: &vudo_cli::publish_config::PublishSection,
    config: &VudoConfig,
) -> Result<Vec<u8>> {
    let dir = args.remote.dir();
    let manifest_path = dir.join("manifest.toml");
    let src = fs::read_to_string(&manifest_path)
        .with_context(|| format!("Failed to read manifest {:?}", manifest_path))?;
    let mut manifest: spirit_runtime::Manifest =
        toml::from_str(&src).with_context(|| format!("Failed to parse {:?}", manifest_path))?;
    let wasm_path = match Project::find(&dir)? {
        Some(p) => p.output(&manifest.name),
        None => dir.join(format!("{}.spirit", manifest.name)),
    };
    println!(
        "{} {} {}",
        "Publishing".green().bold(),
        manifest.name,
        manifest.version
    );

    if !args.no_build && needs_build(&dir, &wasm_path) {
        super::build::execute(
            super::build::BuildArgs {
                path: Some(dir.clone()),
                emit: None,
                target: "wasm32".into(),
                release: false,
                features: None,
                output: None,
            },
            config,
        )
        .await?;
    }
    let wasm = fs::read(&wasm_path)
        .with_context(|| format!("Failed to read build output {:?}", wasm_path))?;

    if let Some(pricing) = &section.pricing {
        manifest.pricing = Some(pricing.clone());
        println!("  {} from vudo.toml [publish.pricing]", "Pricing:".cyan());
    }

    let key_file = args
        .key
        .clone()
        .unwrap_or_else(|| super::sign::default_key_path(config));
    if !key_file.exists() {
        anyhow::bail!(
            "no signing key at {:?}: run `vudo keygen` and set the manifest author to its public key",
            key_file
        );
    }
    let key = super::sign::load_signing_key(&key_file)?;
    let key = spirit_runtime::SigningKey::from_bytes(&key.to_bytes())
        .map_err(|e| anyhow::anyhow!("signing key: {e}"))?;
    let signed = SignedPackage::sign(manifest, &wasm, &key)?;
    let bytes = signed.to_bytes()?;

    let out = args
        .output
        .clone()
        .unwrap_or_else(|| wasm_path.with_extension("signed.spirit"));
    fs::write(&out, &bytes).with_context(|| format!("Failed to write {:?}", out))?;
    println!("  {} {:?}", "Signed package:".cyan(), out);
    Ok(bytes)
}

/// The build output is missing or older than a source: manifest.toml,
/// world.dol, build.rs, Cargo.toml or anything under src/.
fn needs_build(dir: &Path, output: &Path) -> bool {
    let Some(built) = mtime(output) else {
        return true;
    };
    let mut newest = ["manifest.toml", "world.dol", "build.rs", "Cargo.toml"]
        .iter()
        .filter_map(|f| mtime(&dir.join(f)))
        .max();
    newest = newest.max(newest_under(&dir.join("src")));
    newest.is_some_and(|t| t > built)
}

fn mtime(p: &Path) -> Option<SystemTime> {
    fs::metadata(p).and_then(|m| m.modified()).ok()
}

fn newest_under(dir: &Path) -> Option<SystemTime> {
    let mut newest = None;
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let p = entry.path();
        let t = if p.is_dir() {
            newest_under(&p)
        } else {
            mtime(&p)
        };
        newest = newest.max(t);
    }
    newest
}
