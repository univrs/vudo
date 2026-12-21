//! `vudo build` - Compile DOL source to Spirit package

use anyhow::{Context, Result};
use clap::Args;
use colored::*;
use std::fs;
use std::path::PathBuf;

use crate::config::VudoConfig;
use crate::project::{Project, Track};

#[derive(Args, Debug)]
pub struct BuildArgs {
    /// Path to the Spirit project (defaults to current directory)
    #[arg(short, long)]
    pub path: Option<PathBuf>,

    /// Emit intermediate representation (ast, wasm)
    #[arg(long, value_parser = ["ast", "wasm"])]
    pub emit: Option<String>,

    /// Target architecture (wasm32, wasm64, native)
    #[arg(long, default_value = "wasm32")]
    pub target: String,

    /// Build in release mode with optimizations
    #[arg(short, long)]
    pub release: bool,

    /// Enable specific features
    #[arg(long)]
    pub features: Option<Vec<String>>,

    /// Output file path
    #[arg(short, long)]
    pub output: Option<PathBuf>,
}

pub async fn execute(args: BuildArgs, _config: &VudoConfig) -> Result<()> {
    let project_path = args.path.unwrap_or_else(|| PathBuf::from("."));
    let manifest_path = project_path.join("manifest.toml");

    println!(
        "{} Spirit project at {:?}",
        "Building".green().bold(),
        project_path
    );

    // Load and parse manifest
    let manifest_content = fs::read_to_string(&manifest_path)
        .with_context(|| format!("Failed to read manifest at {:?}", manifest_path))?;

    let manifest: spirit_runtime::Manifest =
        toml::from_str(&manifest_content).context("Failed to parse manifest.toml")?;

    println!("  {} {}", "Spirit:".cyan(), manifest.name);
    println!("  {} {}", "Version:".cyan(), manifest.version);
    let project = Project::find(&project_path)?;
    if let Some(p) = project
        .as_ref()
        .filter(|p| p.file.build.track == Track::Rust)
    {
        let output = args
            .output
            .clone()
            .unwrap_or_else(|| p.output(&manifest.name));
        return build_rust(&project_path, &output);
    }

    println!("  {} {}", "Target:".cyan(), args.target);

    if args.release {
        println!("  {} {}", "Mode:".cyan(), "release".yellow());
    } else {
        println!("  {} {}", "Mode:".cyan(), "debug".yellow());
    }

    // Find DOL source files
    let src_path = project_path.join("src");
    let dol_files = find_dol_files(&src_path)?;

    println!("\n{} DOL source files:", "Compiling".green().bold());
    for file in &dol_files {
        println!("  - {:?}", file.strip_prefix(&project_path).unwrap_or(file));
    }

    // The entry point is src/main.dol (the Spirit project convention).
    let entry = src_path.join("main.dol");
    if !entry.exists() {
        anyhow::bail!("Spirit entry point not found at {:?}", entry);
    }

    let source = fs::read_to_string(&entry)
        .with_context(|| format!("Failed to read DOL source {:?}", entry))?;

    let memory_pages = project.as_ref().and_then(|p| p.file.build.memory_pages);
    let (ast, wasm_module) = compile_dol(&source, memory_pages)
        .with_context(|| format!("DOL compilation failed for {:?}", entry))?;

    let output_path = args.output.unwrap_or_else(|| match &project {
        Some(p) => p.output(&manifest.name),
        None => project_path.join(format!("{}.spirit", manifest.name)),
    });

    fs::write(&output_path, &wasm_module)
        .with_context(|| format!("Failed to write output to {:?}", output_path))?;

    println!(
        "\n{} Built Spirit package: {:?} ({} bytes)",
        "✓".green().bold(),
        output_path,
        wasm_module.len()
    );

    // If emit flag is set, show intermediate representation
    if let Some(emit_type) = args.emit {
        println!(
            "\n{} {} representation:",
            "Emitting".yellow().bold(),
            emit_type
        );
        match emit_type.as_str() {
            "ast" => println!("{:#?}", ast),
            "wasm" => println!("  {} bytes of WASM bytecode", wasm_module.len()),
            other => anyhow::bail!("--emit {} is not supported (supported: ast, wasm)", other),
        }
    }

    Ok(())
}

/// `[build] track = "rust"` (Track A): `cargo build --release --target
/// wasm32-unknown-unknown` in the project, then copy the cdylib to
/// `output`. The crate's `rust-toolchain.toml` picks the toolchain.
fn build_rust(project_path: &std::path::Path, output: &std::path::Path) -> Result<()> {
    let cargo_toml = project_path.join("Cargo.toml");
    let text = fs::read_to_string(&cargo_toml)
        .with_context(|| format!("track = \"rust\" needs {:?}", cargo_toml))?;
    let parsed: toml::Value = toml::from_str(&text).context("Failed to parse Cargo.toml")?;
    let package = parsed
        .get("package")
        .and_then(|p| p.get("name"))
        .and_then(|n| n.as_str())
        .ok_or_else(|| anyhow::anyhow!("Cargo.toml has no [package] name"))?;
    let target_dir = project_path.join("target");

    println!(
        "\n{} Rust world Spirit (Track A): {}",
        "Compiling".green().bold(),
        package
    );
    // The rustup proxy, not $CARGO: the project's rust-toolchain.toml pins
    // the toolchain, so an inherited RUSTUP_TOOLCHAIN must not override it.
    let status = std::process::Command::new("cargo")
        .args(["build", "--release", "--target", "wasm32-unknown-unknown"])
        .current_dir(project_path)
        .env("CARGO_TARGET_DIR", &target_dir)
        .env_remove("RUSTUP_TOOLCHAIN")
        .status()
        .context("Failed to run cargo (is Rust installed?)")?;
    if !status.success() {
        anyhow::bail!("cargo build failed ({status})");
    }
    let built = target_dir
        .join("wasm32-unknown-unknown/release")
        .join(format!("{}.wasm", package.replace('-', "_")));
    fs::copy(&built, output).with_context(|| format!("copying {:?} to {:?}", built, output))?;
    let len = fs::metadata(output)?.len();
    println!(
        "\n{} Built world Spirit: {:?} ({} bytes)",
        "✓".green().bold(),
        output,
        len
    );
    Ok(())
}

/// Parse DOL source and compile it to WASM with the real DOL compiler.
///
/// Calls the parser and `WasmCompiler` directly (rather than
/// `metadol::compile_source`) because `--emit ast` needs the parsed AST too.
/// Requires dol >= 0.8.2 for host imports on the VUDO VM ABI (`vudo`/`host_*`).
fn compile_dol(source: &str, memory_pages: Option<u32>) -> Result<(metadol::DolFile, Vec<u8>)> {
    let ast = metadol::parse_dol_file(source).map_err(|e| anyhow::anyhow!("parse error: {}", e))?;
    let mut compiler = metadol::WasmCompiler::new();
    if let Some(pages) = memory_pages {
        compiler = compiler.with_memory_pages(pages);
    }
    let wasm = compiler
        .compile_file(&ast)
        .map_err(|e| anyhow::anyhow!("WASM codegen error: {}", e))?;
    Ok((ast, wasm))
}

fn find_dol_files(dir: &PathBuf) -> Result<Vec<PathBuf>> {
    let mut dol_files = Vec::new();

    if !dir.exists() {
        return Ok(dol_files);
    }

    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();

        if path.is_file() && path.extension().and_then(|s| s.to_str()) == Some("dol") {
            dol_files.push(path);
        } else if path.is_dir() {
            dol_files.extend(find_dol_files(&path)?);
        }
    }

    Ok(dol_files)
}

#[cfg(test)]
mod tests {
    use super::BuildArgs;
    use clap::{CommandFactory, Parser};

    #[derive(Parser)]
    struct TestCli {
        #[command(flatten)]
        build: BuildArgs,
    }

    #[test]
    fn emit_accepts_only_implemented_values() {
        for ok in ["ast", "wasm"] {
            let cli = TestCli::try_parse_from(["vudo", "--emit", ok]).unwrap();
            assert_eq!(cli.build.emit.as_deref(), Some(ok));
        }
        for unsupported in ["hir", "mlir"] {
            let err = TestCli::try_parse_from(["vudo", "--emit", unsupported])
                .err()
                .expect("unsupported --emit value must be rejected");
            assert_eq!(err.kind(), clap::error::ErrorKind::InvalidValue);
        }
    }

    #[test]
    fn emit_help_does_not_advertise_hir_or_mlir() {
        let help = TestCli::command().render_long_help().to_string();
        assert!(help.contains("ast") && help.contains("wasm"));
        assert!(!help.contains("hir"), "help mentions hir: {help}");
        assert!(!help.contains("mlir"), "help mentions mlir: {help}");
    }
}
