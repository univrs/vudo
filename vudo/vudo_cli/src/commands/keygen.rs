//! `vudo keygen` - Create (or show) the author's Ed25519 signing key
//!
//! The key lives outside every project, at `~/.config/vudo/keys/default.key`
//! (hex, mode 0600, directory 0700). Its public key is a Spirit's `author`
//! and part of its network name. An existing key is never overwritten.

use anyhow::Result;
use clap::Args;
use colored::*;
use std::path::PathBuf;

use crate::config::VudoConfig;

#[derive(Args, Debug)]
pub struct KeygenArgs {
    /// Key file (default: ~/.config/vudo/keys/default.key)
    #[arg(short, long)]
    pub key: Option<PathBuf>,
}

pub async fn execute(args: KeygenArgs, config: &VudoConfig) -> Result<()> {
    let key_file = args
        .key
        .unwrap_or_else(|| super::sign::default_key_path(config));
    let key = super::sign::load_or_create_signing_key(&key_file)?;
    println!("  {} {:?}", "Key file:".cyan(), key_file);
    println!(
        "  {} {}",
        "Public key:".cyan(),
        hex::encode(key.verifying_key().as_bytes())
    );
    println!(
        "\n{} Use the public key as `author` in manifest.toml. Keep the key file private and backed up; never commit it.",
        "✓".green().bold()
    );
    Ok(())
}
