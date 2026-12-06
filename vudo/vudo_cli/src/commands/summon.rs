//! `vudo summon` - Summon a Spirit on a node by name or content hash
//!
//! Posts `{name | hash, entry, args}` to the node's `POST /api/spirits`
//! (authenticated, `[publish] auth`). The node resolves the name in the DHT,
//! fetches the package from a provider through its verified path and runs
//! `entry` once; this command reports the run and fails unless it completed
//! (Spirit Hosting H2d-3).
//!
//! World Spirits are not one-shot (RFC 0004 C4). Since N4 a node drives them
//! headless as a world session: `--ticks N` or `--script FILE` (or a
//! `vudo.toml` golden / `[run]` session) sends `kind: "world"`, and the node
//! answers the committed tick and state hash. `--expect-hash` / `--golden`
//! turn that into the cross-host check (RFC 0004 §2.6): the hash must equal
//! the one `vudo run` / `vudo test` computes locally. `--local-check` runs
//! the same session locally with the shared world driver first, measures its
//! fuel against the node budget, and compares the hashes.
//!
//! The package is read over the public API first. Without a session, a world
//! Spirit is refused locally with a pointer to `--ticks`, `vudo serve` and
//! the player (a pre-N2 node would run its `main` one-shot).

use anyhow::{bail, Context, Result};
use clap::Args;
use colored::*;
use std::fs;
use std::path::{Path, PathBuf};

use super::remote::RemoteArgs;
use crate::commands::run::{requested_capabilities, signed_grants};
use crate::config::VudoConfig;
use crate::project::{Project, Session};
use spirit_runtime::Manifest;
use vudo_cli::node::{
    self, node_fuel_budget, Node, SignedPackage, Source, Summon, Target, WorldSession, WorldSummon,
    NODE_MAX_FUEL,
};
use vudo_vm::sandbox::ResourceLimits;
use vudo_vm::world::driver::{DriverConfig, Outcome, WorldDriver, WorldScript};

#[derive(Args, Debug)]
pub struct SummonArgs {
    /// Spirit name `<author key hex>/<name>@<version>`, its content hash, or
    /// (world runs) a signed package file (`vudo publish --dry-run` output)
    pub spirit: String,

    #[command(flatten)]
    pub remote: RemoteArgs,

    /// Exported function to invoke (one-shot Spirits)
    #[arg(short, long, default_value = "main")]
    pub entry: String,

    /// Integer arguments (i64), comma separated (one-shot Spirits)
    #[arg(short, long, value_delimiter = ',', allow_hyphen_values = true)]
    pub args: Vec<i64>,

    /// Fuel budget: for one call, or for a whole world run. May lower the
    /// manifest's signed `[resources] fuel`, never raise it; nodes cap it at
    /// 50,000,000
    #[arg(long)]
    pub fuel: Option<u64>,

    /// World run on the node: `init` then `tick()` N times (RFC 0004 N4)
    #[arg(long, conflicts_with = "script")]
    pub ticks: Option<u64>,

    /// World run on the node: a vudo-world-script/1 input session
    #[arg(long, value_name = "FILE")]
    pub script: Option<PathBuf>,

    /// World run: fail unless the node's committed state hash is HEX
    #[arg(long, value_name = "HEX", conflicts_with = "golden")]
    pub expect_hash: Option<String>,

    /// World run: use the session, tick and state hash of the vudo.toml
    /// `[[test.golden]]` case named NAME (flags override the session)
    #[arg(long, value_name = "NAME")]
    pub golden: Option<String>,

    /// World run: run the same session locally with the shared world driver
    /// first, check its fuel against the node budget, and fail unless the
    /// node reaches the same tick and state hash
    #[arg(long)]
    pub local_check: bool,

    /// World run: send even when the local run (--local-check) fails or
    /// burns more fuel than the node budget
    #[arg(long)]
    pub force: bool,
}

impl SummonArgs {
    fn world_requested(&self) -> bool {
        self.ticks.is_some()
            || self.script.is_some()
            || self.expect_hash.is_some()
            || self.golden.is_some()
            || self.local_check
    }
}

/// Cube-calibrated fuel estimate (vendored `demos/cube/vendor/cube.wasm`,
/// measured with `vudo run`): `init` ≈ 260k, each `tick()` ≈ 40k, each
/// scripted frame (with its ticks) ≈ 42k; the full scripted session burns
/// ≈ 25.2M. Other worlds differ: `--local-check` measures instead.
const EST_FUEL_INIT: u64 = 260_000;
const EST_FUEL_PER_TICK: u64 = 40_000;
const EST_FUEL_PER_SCRIPT_STEP: u64 = 42_000;

/// Fuel for a local measuring run: generous, so the run reports what the
/// session needs rather than stopping at the node budget.
const LOCAL_MEASURE_FUEL: u64 = 1_000_000_000;

/// The package as read before summoning.
struct Known {
    manifest: Manifest,
    wasm: Vec<u8>,
}

pub async fn execute(args: SummonArgs, _config: &VudoConfig) -> Result<()> {
    println!(
        "{} Spirit: {}",
        "Summoning".green().bold(),
        args.spirit.cyan()
    );
    let section = args.remote.section()?;
    let client = args.remote.client(&section, None)?;
    println!("  {} {}", "Node:".cyan(), client.base());

    // A signed package file: world runs send it inline.
    let path = Path::new(&args.spirit);
    if path.is_file() {
        let bytes = fs::read(path).with_context(|| format!("Failed to read {path:?}"))?;
        let package = SignedPackage::from_bytes(&bytes)?;
        let wasm = package
            .verify()
            .map_err(|e| anyhow::anyhow!("{path:?} does not verify: {e:#}"))?;
        if !node::is_world_spirit(&package.manifest, &wasm) {
            bail!(
                "{path:?} is not a world Spirit: summon a one-shot Spirit by name or content hash after `vudo publish`"
            );
        }
        let known = Known {
            manifest: package.manifest.clone(),
            wasm,
        };
        let source = Source::Package(Box::new(package));
        return summon_world(&args, &client, source, Some(known)).await;
    }

    let target: Target = args.spirit.parse()?;

    // Best effort: a package we cannot read here is still summoned, and the
    // node decides.
    let known = match client.fetch(&target, &section.providers).await {
        Ok(f) => Some(Known {
            manifest: f.package.manifest,
            wasm: f.wasm,
        }),
        Err(e) => {
            println!(
                "  {} could not read the package first ({e:#}); asking the node to run it",
                "Note:".yellow()
            );
            None
        }
    };
    let is_world = known
        .as_ref()
        .is_some_and(|k| node::is_world_spirit(&k.manifest, &k.wasm));
    if is_world || args.world_requested() {
        if let Some(k) = &known {
            if k.manifest.abi.as_deref() == Some("vudo") {
                bail!("{}", node::not_a_world_message(&args.spirit));
            }
        }
        return summon_world(&args, &client, Source::Target(target), known).await;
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

/// What the node's result must equal.
struct Expected {
    tick: Option<u64>,
    state_hash: String,
    from: String,
}

/// A world session as sent to the node and as run locally.
#[derive(Debug, Clone)]
struct Planned {
    describe: String,
    session: WorldSession,
    /// The parsed script, for a script session.
    script: Option<WorldScript>,
}

async fn summon_world(
    args: &SummonArgs,
    client: &Node,
    source: Source,
    known: Option<Known>,
) -> Result<()> {
    let project = Project::find(&args.remote.dir())?;
    let golden = match &args.golden {
        None => None,
        Some(name) => {
            let p = project.as_ref().with_context(|| {
                format!(
                    "--golden {name}: no vudo.toml in {:?} (pass --path)",
                    args.remote.dir()
                )
            })?;
            let cases = &p.file.test.golden;
            let case = cases
                .iter()
                .find(|c| c.name.as_deref() == Some(name.as_str()))
                .with_context(|| {
                    let names: Vec<_> = cases.iter().filter_map(|c| c.name.clone()).collect();
                    format!(
                        "no [[test.golden]] named {name} in {:?} (have: {})",
                        p.path(),
                        names.join(", ")
                    )
                })?;
            Some((p, case))
        }
    };

    // Session: flags, else the golden's, else vudo.toml [run] (only when no
    // world flag was given at all).
    let session = if let Some(n) = args.ticks {
        Some(Session::Ticks(n))
    } else if let Some(s) = &args.script {
        Some(Session::Script(s.clone()))
    } else if let Some((p, case)) = &golden {
        case.session.resolve(&p.dir)?
    } else if !args.world_requested() {
        match &project {
            Some(p) => p.file.run.session.resolve(&p.dir)?,
            None => None,
        }
    } else {
        None
    };
    let Some(session) = session else {
        bail!(
            "{} Pass --ticks N or --script FILE to run it on the node.",
            node::world_spirit_message(&args.spirit)
        );
    };
    let planned = plan(&session)?;

    let expected = match (&args.expect_hash, &golden) {
        (Some(h), _) => Some(Expected {
            tick: None,
            state_hash: parse_hash(h)?,
            from: "--expect-hash".into(),
        }),
        (None, Some((_, case))) => Some(Expected {
            tick: case.tick,
            state_hash: parse_hash(&case.state_hash)?,
            from: format!("golden {}", args.golden.as_deref().unwrap_or_default()),
        }),
        _ => None,
    };

    println!(
        "  {} {} (world run, RFC 0004 N4)",
        "Session:".cyan(),
        planned.describe
    );
    let budget = fuel_budget(args, known.as_ref().map(|k| &k.manifest));

    // Fuel: measured locally with --local-check, else a cube-calibrated
    // estimate. Only a measurement refuses; an estimate warns.
    let local = match (&known, args.local_check) {
        (Some(k), true) => {
            println!(
                "  {} running the session locally with the shared world driver",
                "Local check:".cyan()
            );
            let (manifest, wasm, p) = (k.manifest.clone(), k.wasm.clone(), planned.clone());
            let out = tokio::task::spawn_blocking(move || run_locally(&manifest, &wasm, &p))
                .await
                .context("local run thread failed")?;
            match out {
                Ok(o) => {
                    println!(
                        "  {} tick {}, state hash {}, {} fuel",
                        "Local:".cyan(),
                        fmt_tick(o.tick),
                        o.state_hash_hex(),
                        o.fuel
                    );
                    Some(o)
                }
                Err(e) if args.force => {
                    println!(
                        "  {} the local run failed ({e:#}); sending anyway (--force)",
                        "Warning:".yellow()
                    );
                    None
                }
                Err(e) => bail!(
                    "the local run failed, so the node would fail too: {e:#} (--force sends anyway)"
                ),
            }
        }
        (None, true) => bail!(
            "--local-check needs the package, but it could not be read first: summon a signed package file, or check the name/hash"
        ),
        _ => None,
    };
    if let Some(budget) = budget {
        match &local {
            Some(o) if o.fuel > budget => {
                let msg = format!(
                    "the local run burnt {} fuel but the node budget is {budget}: the node would stop it out of fuel (and charge for the fuel burnt). {}",
                    o.fuel,
                    budget_hint(o.fuel)
                );
                if !args.force {
                    bail!("{msg} (--force sends anyway)");
                }
                println!("  {} {msg}; sending anyway (--force)", "Warning:".yellow());
            }
            Some(_) => {}
            None => {
                let est = estimate(&planned);
                println!(
                    "  {} ≈{est} fuel (cube-calibrated; --local-check measures)",
                    "Estimate:".cyan()
                );
                if est > budget {
                    println!(
                        "  {} the estimate exceeds the node budget {budget}: the run may stop out of fuel. {}",
                        "Warning:".yellow(),
                        budget_hint(est)
                    );
                }
            }
        }
    }

    let result = client
        .summon_world(&WorldSummon {
            source,
            session: planned.session,
            fuel: args.fuel,
        })
        .await?;
    let i = &result.instance;
    println!("  {} {}", "Instance:".cyan(), i.id);
    println!("  {} {}@{}", "Spirit:".cyan(), i.name, i.version);
    println!("  {} {}", "Tick:".green(), fmt_tick(result.tick));
    println!("  {} {}", "State hash:".green(), result.state_hash);
    println!("  {} {}", "Fuel used:".green(), i.fuel_consumed);
    println!("  {} {}", "Credits charged:".green(), i.credits_charged);

    if let Some(o) = &local {
        if o.state_hash_hex() != result.state_hash || o.tick != result.tick {
            bail!(
                "cross-host mismatch: the node reached tick {} hash {}, the local run tick {} hash {}",
                fmt_tick(result.tick),
                result.state_hash,
                fmt_tick(o.tick),
                o.state_hash_hex()
            );
        }
        println!(
            "  {} node and local run agree (local fuel {}, node fuel {})",
            "Local check:".green(),
            o.fuel,
            i.fuel_consumed
        );
    }
    if let Some(e) = &expected {
        if e.state_hash != result.state_hash {
            bail!(
                "state hash mismatch: the node reached {}, {} expects {}",
                result.state_hash,
                e.from,
                e.state_hash
            );
        }
        if let Some(t) = e.tick {
            if result.tick != Some(t) {
                bail!(
                    "tick mismatch: the node committed tick {}, {} expects {t}",
                    fmt_tick(result.tick),
                    e.from
                );
            }
        }
        println!("  {} matches {}", "Expected:".green(), e.from);
    }
    println!("\n{} world ran on the node", "✓".green().bold());
    Ok(())
}

/// The node's budget for this run, printed with its sources, plus warnings
/// for a request the node will lower. `None` when the signed budget is
/// unknown (the package could not be read).
fn fuel_budget(args: &SummonArgs, manifest: Option<&Manifest>) -> Option<u64> {
    if let Some(f) = args.fuel {
        if f > NODE_MAX_FUEL {
            println!(
                "  {} --fuel {f} is above the node cap; the node uses at most {NODE_MAX_FUEL}",
                "Warning:".yellow()
            );
        }
    }
    let m = manifest?;
    let signed = m.resources.as_ref().and_then(|r| r.fuel);
    if let (Some(f), Some(s)) = (args.fuel, signed) {
        if f > s {
            println!(
                "  {} --fuel {f} cannot raise the signed budget {s}; the node uses {s}",
                "Warning:".yellow()
            );
        }
    }
    let budget = node_fuel_budget(signed, args.fuel);
    println!(
        "  {} {budget} fuel for the whole run (signed resources.fuel {}, node cap {NODE_MAX_FUEL})",
        "Budget:".cyan(),
        signed
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("none: node default {}", node::NODE_DEFAULT_FUEL))
    );
    Some(budget)
}

fn budget_hint(needed: u64) -> String {
    if needed > NODE_MAX_FUEL {
        format!("No node runs more than {NODE_MAX_FUEL} fuel: shorten the session")
    } else {
        format!(
            "Sign `[resources] fuel = {needed}` or more in manifest.toml (max {NODE_MAX_FUEL}) and publish again, or shorten the session"
        )
    }
}

/// Turn a local session into what a node runs: ticks or a script.
fn plan(session: &Session) -> Result<Planned> {
    match session {
        Session::Ticks(n) => Ok(Planned {
            describe: session.describe(),
            session: WorldSession::Ticks(*n),
            script: None,
        }),
        Session::Script(p) => {
            let text = fs::read_to_string(p).with_context(|| format!("reading script {p:?}"))?;
            let script =
                WorldScript::from_json(&text).map_err(|e| anyhow::anyhow!("{p:?}: {e}"))?;
            Ok(Planned {
                describe: session.describe(),
                session: WorldSession::Script(serde_json::from_str(&text)?),
                script: Some(script),
            })
        }
        Session::Frames(_) | Session::Replay(_) => bail!(
            "nodes run world sessions as ticks or a script only, not {}: pass --ticks N or --script FILE",
            session.describe()
        ),
    }
}

/// Cube-calibrated fuel estimate for a session.
fn estimate(p: &Planned) -> u64 {
    let n = match &p.script {
        Some(s) => (s.steps.len() as u64).saturating_mul(EST_FUEL_PER_SCRIPT_STEP),
        None => match p.session {
            WorldSession::Ticks(n) => n.saturating_mul(EST_FUEL_PER_TICK),
            WorldSession::Script(_) => 0,
        },
    };
    EST_FUEL_INIT.saturating_add(n)
}

/// Run the session as a node does (RFC 0004 §2.5): the shared driver,
/// headless, render unavailable, the manifest's capabilities, one fuel
/// budget for the whole run. Blocking.
fn run_locally(manifest: &Manifest, wasm: &[u8], p: &Planned) -> Result<Outcome> {
    let caps = requested_capabilities(Some(manifest), &[])?;
    let operator = ed25519_dalek::SigningKey::generate(&mut rand::rngs::OsRng);
    let mut limits = ResourceLimits {
        max_fuel: LOCAL_MEASURE_FUEL,
        ..Default::default()
    };
    if let Some(m) = manifest.resources.as_ref().and_then(|r| r.memory_bytes) {
        limits.memory_bytes = m;
    }
    let config = DriverConfig {
        capabilities: signed_grants(&operator, &caps),
        limits,
        fuel_per_call: None,
        fixed_hz: manifest.world.as_ref().map(|w| w.fixed_hz).unwrap_or(60),
        render: false,
        owner: operator.verifying_key().to_bytes(),
        ..DriverConfig::default()
    };
    let mut driver = WorldDriver::new(wasm, config)?;
    Ok(match (&p.script, &p.session) {
        (Some(s), _) => driver.run_script(s)?,
        (None, WorldSession::Ticks(n)) => driver.run_ticks(*n)?,
        (None, WorldSession::Script(_)) => bail!("script session without a parsed script"),
    })
}

fn parse_hash(h: &str) -> Result<String> {
    let h = h.trim().to_ascii_lowercase();
    if h.len() != 64 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("an expected state hash is 64 hex digits, got {h:?}");
    }
    Ok(h)
}

fn fmt_tick(t: Option<u64>) -> String {
    t.map(|t| t.to_string())
        .unwrap_or_else(|| "unknown (no world_tick export)".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimates_follow_the_cube_calibration() {
        // Measured with the vendored cube.wasm: init + 600 ticks burns
        // 23,870,436 fuel and the full scripted session 25,201,593.
        let ticks = plan(&Session::Ticks(600)).unwrap();
        assert!(estimate(&ticks).abs_diff(23_870_436) < 23_870_436 / 50);
        let script =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("templates/world/tests/session.script.json");
        let p = plan(&Session::Script(script)).unwrap();
        assert!(estimate(&p).abs_diff(25_201_593) < 25_201_593 / 50);
    }

    #[test]
    fn nodes_run_only_ticks_or_scripts() {
        let e = plan(&Session::Frames(10)).unwrap_err();
        assert!(e.to_string().contains("--ticks N"), "{e}");
    }

    #[test]
    fn expected_hashes_are_64_hex() {
        assert_eq!(parse_hash(&"AB".repeat(32)).unwrap(), "ab".repeat(32));
        assert!(parse_hash("abc").is_err());
    }
}
