//! `vudo run` - Execute a Spirit locally in the sandbox

use anyhow::{Context, Result};
use clap::Args;
use colored::*;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use crate::config::VudoConfig;
use crate::project::{Project, Session, SessionSpec};
use spirit_runtime::manifest::Capability;
use vudo_vm::sandbox::{ResourceLimits, Sandbox};
use vudo_vm::world::driver::{
    DriverConfig, Outcome, WorldDriver, WorldModuleInfo, WorldScript, DEFAULT_FUEL_PER_CALL,
};
use vudo_vm::world::record::{RunCore, RunInputs, RunRecord};
use vudo_vm::{CapabilityGrant, CapabilityScope, CapabilitySet, CapabilityType};
use wasmtime::Val;

#[derive(Args, Debug)]
pub struct RunArgs {
    /// Path to Spirit package or project
    pub spirit: Option<PathBuf>,

    /// Fuel limit for execution. Overrides manifest `[resources] fuel`
    /// (default: 1,000,000)
    #[arg(long)]
    pub fuel: Option<u64>,

    /// Memory limit (e.g., 64mb, 128mb)
    #[arg(long)]
    pub memory: Option<String>,

    /// Capabilities to grant (net, fs, etc.)
    #[arg(long)]
    pub capabilities: Option<Vec<String>>,

    /// Exported function to invoke (legacy one-shot Spirits)
    #[arg(long, default_value = "main")]
    pub entry: String,

    /// World mode: run `init` then `tick()` N times (RFC 0004 D1b)
    #[arg(long, group = "session")]
    pub ticks: Option<u64>,

    /// World mode: run `init` then N frames at the manifest `fixed_hz`
    #[arg(long, group = "session")]
    pub frames: Option<u64>,

    /// World mode: drive a scripted input session (vudo-world-script/1 JSON)
    #[arg(long, group = "session")]
    pub script: Option<PathBuf>,

    /// World mode: replay the guest's VCIL kernel-input log
    #[arg(long, group = "session")]
    pub replay: Option<PathBuf>,

    /// Force world mode (otherwise detected from the manifest or the wasm)
    #[arg(long)]
    pub world: bool,

    /// World mode: keep rendering available (fake GPU). Off by default;
    /// the state hash is the same either way
    #[arg(long)]
    pub render: bool,

    /// World mode: write the guest's VCIL kernel-input log here afterwards
    #[arg(long)]
    pub save_log: Option<PathBuf>,

    /// World mode: write a signed run record here afterwards (roadmap V5)
    #[arg(long)]
    pub record: Option<PathBuf>,

    /// World mode: ticks between the record's checkpoint state hashes
    #[arg(long, default_value_t = 100, requires = "record")]
    pub checkpoint_every: u64,

    /// Key that signs the run record (default: the `vudo sign` key)
    #[arg(long, requires = "record")]
    pub key: Option<PathBuf>,

    /// Sandbox isolation level (strict, normal, permissive)
    #[arg(long, default_value = "normal")]
    pub sandbox: String,

    /// Enable execution trace
    #[arg(long)]
    pub trace: bool,

    /// Arguments to pass to the Spirit
    #[arg(last = true)]
    pub args: Vec<String>,
}

pub async fn execute(args: RunArgs, config: &VudoConfig) -> Result<()> {
    let spirit_path = args.spirit.clone().unwrap_or_else(|| {
        // Look for built Spirit in current directory
        PathBuf::from(".")
    });

    // Determine the WASM file to execute, the manifest and vudo.toml if any
    let mut project = None;
    let (wasm_file, manifest) = if spirit_path.is_file() {
        (spirit_path.clone(), None)
    } else {
        let manifest_path = spirit_path.join("manifest.toml");
        if manifest_path.exists() {
            let manifest_content =
                fs::read_to_string(&manifest_path).context("Failed to read manifest.toml")?;
            let manifest: spirit_runtime::Manifest =
                toml::from_str(&manifest_content).context("Failed to parse manifest.toml")?;
            project = Project::find(&spirit_path)?;
            let wasm = match &project {
                Some(p) => p.output(&manifest.name),
                None => spirit_path.join(format!("{}.spirit", manifest.name)),
            };
            (wasm, Some(manifest))
        } else {
            anyhow::bail!("Could not find Spirit package or manifest.toml");
        }
    };

    if !wasm_file.exists() {
        anyhow::bail!(
            "Spirit package not found at {:?}. Run 'vudo build' first.",
            wasm_file
        );
    }

    let wasm_bytes = fs::read(&wasm_file)
        .with_context(|| format!("Failed to read WASM file: {:?}", wasm_file))?;
    if is_world_run(&args, manifest.as_ref(), &wasm_bytes) {
        return run_world(
            &args,
            config,
            manifest.as_ref(),
            project.as_ref(),
            &wasm_file,
            &wasm_bytes,
        );
    }

    println!("{} Spirit: {:?}", "Running".green().bold(), wasm_file);

    // Configure resource limits
    // Precedence: CLI flag > manifest [resources] > default.
    let declared = manifest
        .as_ref()
        .and_then(|m| m.resources.clone())
        .unwrap_or_default();
    let fuel = args.fuel.or(declared.fuel).unwrap_or(DEFAULT_RUN_FUEL);
    let mut limits = ResourceLimits {
        max_fuel: fuel,
        ..Default::default()
    };
    if let Some(mem) = parse_memory_limit(args.memory.as_deref())?
        .map(|m| m as u64)
        .or(declared.memory_bytes)
    {
        limits.memory_bytes = mem;
    }

    println!("  {} {}", "Fuel:".cyan(), fuel);
    println!("  {} {} bytes", "Memory:".cyan(), limits.memory_bytes);
    println!("  {} {}", "Sandbox:".cyan(), args.sandbox);
    println!("  {} {}", "Entry:".cyan(), args.entry);

    // Capabilities: those declared in the manifest plus those granted on the CLI
    let mut requested: Vec<CapabilityType> = manifest
        .as_ref()
        .map(|m| m.capabilities.iter().map(to_capability_type).collect())
        .unwrap_or_default();
    for cap in args.capabilities.iter().flatten() {
        requested.extend(parse_cli_capability(cap)?);
    }
    requested.sort_by_key(|c| *c as u8);
    requested.dedup();
    for cap in &requested {
        println!("  {} {:?}", "Capability:".cyan(), cap);
    }

    if args.trace {
        println!("  {} Enabled", "Trace:".cyan());
    }

    let call_args = parse_call_args(&args.args)?;

    println!("\n{} Spirit execution...", "Starting".green().bold());

    let result = execute_in_sandbox(&wasm_bytes, limits, &requested, &args.entry, &call_args)?;

    if args.trace {
        println!(
            "  {} {} fuel consumed",
            "Trace:".yellow(),
            result.fuel_consumed
        );
        println!("  {} {:?}", "Trace:".yellow(), result.duration);
    }

    if !result.success {
        anyhow::bail!(
            "Spirit `{}` failed: {}",
            args.entry,
            result.error.unwrap_or_else(|| "unknown error".to_string())
        );
    }

    let values = result.return_value.unwrap_or_default();
    let rendered: Vec<String> = values.iter().map(format_val).collect();
    println!(
        "  {} {}",
        "Result:".green(),
        if rendered.is_empty() {
            "()".to_string()
        } else {
            rendered.join(", ")
        }
    );

    println!("\n{} Execution completed successfully", "✓".green().bold());

    Ok(())
}

fn parse_memory_limit(limit: Option<&str>) -> Result<Option<usize>> {
    match limit {
        None => Ok(None),
        Some(s) => {
            let s = s.to_lowercase();
            let (num_str, multiplier) = if s.ends_with("gb") {
                (&s[..s.len() - 2], 1024 * 1024 * 1024)
            } else if s.ends_with("mb") {
                (&s[..s.len() - 2], 1024 * 1024)
            } else if s.ends_with("kb") {
                (&s[..s.len() - 2], 1024)
            } else {
                (s.as_str(), 1)
            };

            let num: usize = num_str
                .parse()
                .with_context(|| format!("Invalid memory limit: {}", s))?;

            Ok(Some(num * multiplier))
        }
    }
}

/// Fuel for `vudo run` when neither `--fuel` nor the manifest sets one.
const DEFAULT_RUN_FUEL: u64 = 1_000_000;

/// Create a real VUDO VM sandbox, grant the requested capabilities and invoke `entry`.
fn execute_in_sandbox(
    wasm_bytes: &[u8],
    limits: ResourceLimits,
    capabilities: &[CapabilityType],
    entry: &str,
    call_args: &[Val],
) -> Result<vudo_vm::sandbox::ExecutionResult> {
    if wasm_bytes.len() < 8 || &wasm_bytes[0..4] != b"\0asm" {
        anyhow::bail!("Invalid WASM module: missing magic number");
    }

    println!(
        "  {} WASM module ({} bytes)",
        "Validated".green(),
        wasm_bytes.len()
    );

    // Local runs: the operator running the CLI grants capabilities to the Spirit
    // with an ephemeral key. Network hosting (plan H1) replaces this with the
    // node's identity.
    let operator = ed25519_dalek::SigningKey::generate(&mut rand::rngs::OsRng);
    let owner = operator.verifying_key().to_bytes();
    let capability_set = signed_grants(&operator, capabilities);

    let storage = std::sync::Arc::new(vudo_vm::host::InMemoryStorage::new());
    let credit = std::sync::Arc::new(vudo_vm::host::InMemoryCreditLedger::new());
    let network = std::sync::Arc::new(vudo_vm::host::MockNetworkBackend::new());

    let mut sandbox = Sandbox::new(
        wasm_bytes,
        owner,
        limits,
        storage,
        credit,
        network,
        capability_set,
    )
    .map_err(|e| anyhow::anyhow!("Failed to create sandbox: {}", e))?;

    sandbox
        .initialize()
        .map_err(|e| anyhow::anyhow!("Failed to load Spirit: {}", e))?;

    println!("  {} {}", "Calling".cyan(), entry);
    sandbox
        .invoke(entry, call_args)
        .map_err(|e| anyhow::anyhow!("Failed to invoke `{}`: {}", entry, e))
}

/// Grants for `capabilities`, signed by the local operator key.
pub(crate) fn signed_grants(
    operator: &ed25519_dalek::SigningKey,
    capabilities: &[CapabilityType],
) -> CapabilitySet {
    let owner = operator.verifying_key().to_bytes();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut capability_set = CapabilitySet::new();
    for (i, cap) in capabilities.iter().enumerate() {
        let mut grant = CapabilityGrant::new(
            i as u64 + 1,
            *cap,
            vm_required_scope(*cap),
            owner,
            owner,
            now,
            None,
            [0u8; 64],
        );
        use ed25519_dalek::Signer;
        grant.signature = operator.sign(&grant.hash_for_signing()).to_bytes();
        capability_set.add_grant(grant);
    }
    capability_set
}

/// World mode when asked for (`--world` or a session flag), when the
/// manifest's `[world] exports` include `frame`, or when a manifest-less
/// wasm imports `vudo_world_v1` and exports the `world.core.v1` set. A
/// world-ABI guest that only exports `main` still runs one-shot.
fn is_world_run(args: &RunArgs, manifest: Option<&spirit_runtime::Manifest>, wasm: &[u8]) -> bool {
    if args.world
        || args.ticks.is_some()
        || args.frames.is_some()
        || args.script.is_some()
        || args.replay.is_some()
    {
        return true;
    }
    if let Some(w) = manifest.and_then(|m| m.world.as_ref()) {
        return w.exports.iter().any(|e| e == "frame");
    }
    WorldModuleInfo::inspect(wasm)
        .map(|i| i.imports_world() && i.is_world_spirit())
        .unwrap_or(false)
}

/// Requested capabilities: the manifest's plus `extra` CLI/vudo.toml names.
pub(crate) fn requested_capabilities(
    manifest: Option<&spirit_runtime::Manifest>,
    extra: &[String],
) -> Result<Vec<CapabilityType>> {
    let mut requested: Vec<CapabilityType> = manifest
        .map(|m| m.capabilities.iter().map(to_capability_type).collect())
        .unwrap_or_default();
    for cap in extra {
        requested.extend(parse_cli_capability(cap)?);
    }
    requested.sort_by_key(|c| *c as u8);
    requested.dedup();
    Ok(requested)
}

/// Inputs for one headless world session.
pub(crate) struct WorldRun<'a> {
    pub wasm: &'a [u8],
    pub capabilities: &'a [CapabilityType],
    pub session: &'a Session,
    pub render: bool,
    pub fuel_per_call: u64,
    pub memory_bytes: Option<u64>,
    pub fixed_hz: u32,
}

/// Drives one world session on a fresh [`WorldDriver`] (the shared
/// driver, RFC 0004 §2.5) and returns the outcome and the driver.
pub(crate) fn drive_world(r: &WorldRun<'_>) -> Result<(Outcome, WorldDriver)> {
    let mut driver = WorldDriver::new(r.wasm, world_config(r))?;
    let outcome = match r.session {
        Session::Ticks(n) => driver.run_ticks(*n)?,
        Session::Frames(n) => driver.run_frames(*n)?,
        Session::Script(p) => {
            let text = fs::read_to_string(p).with_context(|| format!("reading script {p:?}"))?;
            driver.run_script(&WorldScript::from_json(&text)?)?
        }
        Session::Replay(p) => {
            let log = fs::read(p).with_context(|| format!("reading VCIL log {p:?}"))?;
            driver.replay_vcil(&log)?
        }
    };
    Ok((outcome, driver))
}

/// The driver configuration for a world session: grants signed by a fresh
/// local operator key, the session's limits, rate and render setting. A run
/// record replays with the same configuration.
pub(crate) fn world_config(r: &WorldRun<'_>) -> DriverConfig {
    let operator = ed25519_dalek::SigningKey::generate(&mut rand::rngs::OsRng);
    let mut limits = ResourceLimits::default();
    if let Some(m) = r.memory_bytes {
        limits.memory_bytes = m;
    }
    DriverConfig {
        capabilities: signed_grants(&operator, r.capabilities),
        limits,
        fuel_per_call: Some(r.fuel_per_call),
        fixed_hz: r.fixed_hz,
        render: r.render,
        owner: operator.verifying_key().to_bytes(),
        ..DriverConfig::default()
    }
}

/// Default session when neither flags nor `vudo.toml [run]` name one.
pub(crate) const DEFAULT_WORLD_TICKS: u64 = 600;

fn run_world(
    args: &RunArgs,
    config: &VudoConfig,
    manifest: Option<&spirit_runtime::Manifest>,
    project: Option<&Project>,
    wasm_file: &std::path::Path,
    wasm: &[u8],
) -> Result<()> {
    let run = project.map(|p| &p.file.run);
    let cli = SessionSpec {
        ticks: args.ticks,
        frames: args.frames,
        script: args.script.clone(),
        replay: args.replay.clone(),
    };
    let session = match cli.resolve(std::path::Path::new(""))? {
        Some(s) => s,
        None => match (run, project) {
            (Some(r), Some(p)) => r.session.resolve(&p.dir)?,
            _ => None,
        }
        .unwrap_or(Session::Ticks(DEFAULT_WORLD_TICKS)),
    };
    let mut extra: Vec<String> = run.map(|r| r.capabilities.clone()).unwrap_or_default();
    extra.extend(args.capabilities.iter().flatten().cloned());
    let capabilities = requested_capabilities(manifest, &extra)?;
    let fuel_per_call = args
        .fuel
        .or(manifest
            .and_then(|m| m.resources.as_ref())
            .and_then(|r| r.fuel))
        .unwrap_or(DEFAULT_FUEL_PER_CALL);
    let memory_bytes = parse_memory_limit(args.memory.as_deref())?
        .map(|m| m as u64)
        .or(manifest
            .and_then(|m| m.resources.as_ref())
            .and_then(|r| r.memory_bytes));
    let fixed_hz = manifest
        .and_then(|m| m.world.as_ref())
        .map(|w| w.fixed_hz)
        .unwrap_or(60);
    let render = args.render || run.is_some_and(|r| r.render);

    println!("{} world Spirit: {:?}", "Running".green().bold(), wasm_file);
    println!("  {} {}", "Session:".cyan(), session.describe());
    println!("  {} {} per call", "Fuel:".cyan(), fuel_per_call);
    println!(
        "  {} {}",
        "Render:".cyan(),
        if render { "on (fake GPU)" } else { "off" }
    );
    for cap in &capabilities {
        println!("  {} {:?}", "Capability:".cyan(), cap);
    }

    let world_run = WorldRun {
        wasm,
        capabilities: &capabilities,
        session: &session,
        render,
        fuel_per_call,
        memory_bytes,
        fixed_hz,
    };
    let (outcome, mut driver) = drive_world(&world_run)?;

    if let Some(path) = &args.save_log {
        let log = driver
            .input_log()?
            .ok_or_else(|| anyhow::anyhow!("guest exports no VCIL log (input_log_ptr/len)"))?;
        fs::write(path, &log).with_context(|| format!("writing {path:?}"))?;
        println!("  {} {:?} ({} bytes)", "VCIL log:".cyan(), path, log.len());
    }

    println!(
        "  {} {}",
        "Tick:".green(),
        outcome
            .tick
            .map(|t| t.to_string())
            .unwrap_or_else(|| "unknown (no world_tick export)".into())
    );
    println!("  {} {}", "Fuel used:".green(), outcome.fuel);
    println!("  {} {}", "State hash:".green(), outcome.state_hash_hex());

    if let Some(path) = &args.record {
        let log = driver
            .input_log()?
            .ok_or_else(|| anyhow::anyhow!("guest exports no VCIL log (input_log_ptr/len)"))?;
        let parameters = BTreeMap::from([
            ("fixed_hz".to_string(), fixed_hz.to_string()),
            ("capabilities".to_string(), capability_names(&capabilities)),
            ("fuel_per_call".to_string(), fuel_per_call.to_string()),
            ("session".to_string(), session.describe()),
        ]);
        let inputs = RunInputs {
            dol_source: None,
            compiler: format!("dol {}", env!("VUDO_DOL_VERSION")),
            vm_commit: env!("VUDO_VM_COMMIT").to_string(),
            // Worlds compile their seed in; module_sha256 covers it.
            seed: None,
            parameters,
            checkpoint_every: args.checkpoint_every,
        };
        let core = RunCore::from_run(wasm, &log, &outcome, &inputs, world_config(&world_run))
            .context("recording the run")?;
        let key_file = args
            .key
            .clone()
            .unwrap_or_else(|| crate::commands::sign::default_key_path(config));
        let key = crate::commands::sign::load_or_create_signing_key(&key_file)?;
        let record = RunRecord::sign(core, &key, &host_node(), &now_rfc3339());
        fs::write(path, serde_json::to_vec_pretty(&record)?)
            .with_context(|| format!("writing {path:?}"))?;
        println!(
            "  {} {:?} ({} checkpoints, core {})",
            "Run record:".cyan(),
            path,
            record.core.checkpoints.len(),
            record.core_sha256
        );
    }
    println!("\n{} World session completed", "✓".green().bold());
    Ok(())
}

/// The scope at which `vudo_vm` host functions check each capability.
///
/// Storage is checked at `Sandboxed` (per-Spirit namespace); every other host
/// capability (log, time, random, network, credit) is checked at `Global`. A
/// grant at a narrower scope is silently useless, so grant what the VM checks.
fn vm_required_scope(cap: CapabilityType) -> CapabilityScope {
    match cap {
        CapabilityType::StorageRead
        | CapabilityType::StorageWrite
        | CapabilityType::StorageDelete => CapabilityScope::Sandboxed,
        _ => CapabilityScope::Global,
    }
}

fn to_capability_type(cap: &Capability) -> CapabilityType {
    match cap {
        Capability::NetworkListen => CapabilityType::NetworkListen,
        Capability::NetworkConnect => CapabilityType::NetworkConnect,
        Capability::NetworkBroadcast => CapabilityType::NetworkBroadcast,
        Capability::NetworkReceive => CapabilityType::NetworkReceive,
        Capability::StorageRead => CapabilityType::StorageRead,
        Capability::StorageWrite => CapabilityType::StorageWrite,
        Capability::StorageDelete => CapabilityType::StorageDelete,
        Capability::SpawnSandbox => CapabilityType::SpawnSandbox,
        Capability::CrossSandboxCall => CapabilityType::CrossSandboxCall,
        Capability::SensorTime => CapabilityType::SensorTime,
        Capability::SensorRandom => CapabilityType::SensorRandom,
        Capability::SensorEnvironment => CapabilityType::SensorEnvironment,
        Capability::ActuatorLog => CapabilityType::ActuatorLog,
        Capability::ActuatorNotify => CapabilityType::ActuatorNotify,
        Capability::ActuatorCredit => CapabilityType::ActuatorCredit,
        Capability::WorldTime => CapabilityType::WorldTime,
        Capability::WorldInput => CapabilityType::WorldInput,
        Capability::WorldRender => CapabilityType::WorldRender,
        Capability::WorldPhysics => CapabilityType::WorldPhysics,
        Capability::WorldAsset => CapabilityType::WorldAsset,
        Capability::WorldStorage => CapabilityType::WorldStorage,
        Capability::WorldIdentity => CapabilityType::WorldIdentity,
        Capability::WorldNetwork => CapabilityType::WorldNetwork,
        Capability::WorldSound => CapabilityType::WorldSound,
    }
}

/// Map a `--capabilities` value to VM capabilities. Accepts the shorthands
/// `net`/`network`, `fs`/`storage`, `log`, `time`, `random`, `world` (every
/// world capability the VM implements), or any manifest
/// capability name (e.g. `storage_read`, `world_render`).
fn parse_cli_capability(cap: &str) -> Result<Vec<CapabilityType>> {
    use CapabilityType::*;
    Ok(match cap {
        "net" | "network" => vec![
            NetworkConnect,
            NetworkListen,
            NetworkBroadcast,
            NetworkReceive,
        ],
        "fs" | "filesystem" | "storage" => vec![StorageRead, StorageWrite, StorageDelete],
        "log" => vec![ActuatorLog],
        "time" => vec![SensorTime],
        "random" => vec![SensorRandom],
        "world" => WorldDriver::world_capabilities(),
        other => {
            let parsed: Capability =
                serde_json::from_value(serde_json::Value::String(other.to_string()))
                    .map_err(|_| anyhow::anyhow!("Unknown capability: {}", other))?;
            vec![to_capability_type(&parsed)]
        }
    })
}

/// Parse trailing CLI arguments into WASM values: integers become i64, other
/// numbers f64.
fn parse_call_args(args: &[String]) -> Result<Vec<Val>> {
    args.iter()
        .map(|a| {
            if let Ok(i) = a.parse::<i64>() {
                Ok(Val::I64(i))
            } else if let Ok(f) = a.parse::<f64>() {
                Ok(Val::F64(f.to_bits()))
            } else {
                anyhow::bail!("Argument `{}` is not a number", a)
            }
        })
        .collect()
}

fn format_val(v: &Val) -> String {
    match v {
        Val::I32(x) => x.to_string(),
        Val::I64(x) => x.to_string(),
        Val::F32(x) => f32::from_bits(*x).to_string(),
        Val::F64(x) => f64::from_bits(*x).to_string(),
        other => format!("{:?}", other),
    }
}

/// This host's name for the run record's envelope.
pub(crate) fn host_node() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(|| fs::read_to_string("/etc/hostname").ok())
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "unknown".into())
}

/// The current UTC time as RFC 3339 (`2026-12-23T08:05:09Z`).
pub(crate) fn now_rfc3339() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    rfc3339(secs)
}

/// Seconds since the Unix epoch as RFC 3339 UTC (days to civil date:
/// Howard Hinnant's algorithm).
fn rfc3339(secs: u64) -> String {
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    )
}

#[cfg(test)]
mod time_tests {
    use super::rfc3339;

    #[test]
    fn rfc3339_formats_known_instants() {
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(rfc3339(1_798_013_109), "2026-12-23T08:05:09Z");
        assert_eq!(rfc3339(4_107_542_399), "2100-02-28T23:59:59Z");
    }
}

/// Capabilities as a sorted, comma-separated list of their serde names, for
/// a run record's parameters ([`parse_capability_names`] reads it back).
pub(crate) fn capability_names(caps: &[CapabilityType]) -> String {
    let mut names: Vec<String> = caps
        .iter()
        .map(|c| {
            serde_json::to_string(c)
                .expect("unit variant")
                .trim_matches('"')
                .to_string()
        })
        .collect();
    names.sort();
    names.dedup();
    names.join(",")
}

/// The inverse of [`capability_names`].
pub(crate) fn parse_capability_names(list: &str) -> Result<Vec<CapabilityType>> {
    list.split(',')
        .filter(|n| !n.is_empty())
        .map(|n| {
            serde_json::from_str(&format!("\"{n}\""))
                .map_err(|_| anyhow::anyhow!("unknown capability {n:?} in run record"))
        })
        .collect()
}

#[cfg(test)]
mod capability_name_tests {
    use super::*;

    #[test]
    fn capability_names_round_trip_sorted() {
        let caps = WorldDriver::world_capabilities();
        let list = capability_names(&caps);
        let mut back = parse_capability_names(&list).unwrap();
        let mut want = caps.clone();
        back.sort_by_key(|c| format!("{c:?}"));
        want.sort_by_key(|c| format!("{c:?}"));
        assert_eq!(back, want);
        assert!(parse_capability_names("NoSuchCapability").is_err());
    }
}
