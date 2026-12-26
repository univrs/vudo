//! The one world driver (RFC 0004 §2.5): the `vudo_world_v1` lifecycle loop
//! shared by `vudo run`, `vudo test`, `vudo serve` and mycelial-node.
//!
//! A [`WorldDriver`] owns one [`Sandbox`] running a world Spirit under the
//! `world.core.v1` export convention (`memory`, `init`, `tick`, `frame`,
//! mandatory `state_hash_ptr`). It drives the guest headless on a manual
//! clock, feeds scripted input, replays the guest's own `VCIL` kernel-input
//! log, and reads the committed state hash.
//!
//! Streaming log (RFC 0010 §3): when the guest exports
//! `input_log_drain(count)`, the driver drains the guest's VCIL log after
//! `init()`, every `frame()` and every `tick()` (replay ticks included),
//! keeping the drained records itself, so the guest's window never fills.
//! [`WorldDriver::input_log`] still returns the whole narrative: the drained
//! records followed by the guest's current window, under the guest's latest
//! header with `record_count` covering both.
//!
//! Host norms (RFC 0008 §9, roadmap V4): a module that carries a
//! `dol.capabilities.v1` section runs with the intersection of its
//! `host_caps` and the host's grants. It is not refused at load for an
//! ungranted family: those calls return CAPABILITY_DENIED, and the driver
//! records one `norm_refusal` (0x8003) per (committed tick, ABI function)
//! after the call that made them, before the log drains. A replay feeds the
//! original run's refusals back from the log, like input: replay drives
//! `tick()` alone and consumes no clock, input or render, so the calls a
//! live `frame()` made are not repeated. The state hashes still check that
//! the denials changed nothing else. A module without the section keeps
//! the load-time refusal below.
//!
//! Determinism contract (RFC 0004 §2.6): the state hash does not depend on
//! rendering. By default the driver runs with `world.render.v1`
//! UNAVAILABLE ([`DriverConfig::render`] = false), exactly like a node, and
//! reaches the same hash as the browser host (`demos/_shared/spirit-run.js`)
//! and the native reference host (univrs-dol `worlds/host/native`).
//!
//! ```ignore
//! use vudo_vm::world::driver::{DriverConfig, WorldDriver, WorldScript};
//!
//! let mut d = WorldDriver::new(&wasm, DriverConfig::granting(&WorldDriver::world_capabilities()))?;
//! let out = d.run_script(&WorldScript::from_json(&json)?)?;   // or run_ticks(600), replay_vcil(&log)
//! println!("tick {} hash {}", out.tick, out.state_hash_hex());
//! ```

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use wasmtime::{ExternType, Val};

use super::capability::{decision, CapState, Decision, Family};
use super::host::{Clock, InputEvent, ManualClock, Surface, WorldConfig, WorldHost};
use super::manifest::{self, CapabilityManifest};
use super::status::CAPABILITY_DENIED;
use super::MODULE;
use crate::capability::{CapabilityGrant, CapabilityScope, CapabilitySet, CapabilityType};
use crate::host::{InMemoryCreditLedger, InMemoryStorage, MockNetworkBackend};
use crate::sandbox::{ResourceLimits, Sandbox, SandboxState};

/// Script file format tag accepted by [`WorldScript::from_json`].
pub const SCRIPT_FORMAT: &str = "vudo-world-script/1";

/// `VCIL` kernel-input log header size (spirit-runtime README).
pub const VCIL_HEADER: usize = 48;

/// VCIL v3 (roadmap V2): a record whose `kind` has this bit set is an
/// *event*, never kernel input.
pub const EVENT_BIT: u16 = 0x8000;
/// A rule check returned 0 (V3).
pub const EVENT_RULE_VIOLATION: u16 = 0x8001;
/// A rule check trapped, ran out of fuel or returned neither 0 nor 1 (V3).
pub const EVENT_RULE_FAILURE: u16 = 0x8002;
/// A prohibited host call was refused (V4).
pub const EVENT_NORM_REFUSAL: u16 = 0x8003;
/// An obligation passed its deadline (V4).
pub const EVENT_OBLIGATION_MISSED: u16 = 0x8004;
/// A value the Spirit or host chose to observe.
pub const EVENT_OBSERVABLE: u16 = 0x8005;

/// One event record of a VCIL v3 log, at the committed tick it belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorldEvent {
    /// The committed tick the event belongs to (0 before the first one).
    pub tick: u64,
    /// `EVENT_*` (bit 15 set).
    pub kind: u16,
    /// Kind-specific: rule failure reason, refusal status; else 0.
    pub aux: u16,
    /// Rule index, ABI function index or observable id.
    pub subject: u32,
    /// Observable payload; else 0.
    pub value: [i32; 3],
}

impl std::fmt::Display for WorldEvent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let name = match self.kind {
            EVENT_RULE_VIOLATION => "rule_violation".to_string(),
            EVENT_RULE_FAILURE => "rule_failure".to_string(),
            EVENT_NORM_REFUSAL => "norm_refusal".to_string(),
            EVENT_OBLIGATION_MISSED => "obligation_missed".to_string(),
            EVENT_OBSERVABLE => "observable".to_string(),
            k => format!("event {k:#06x}"),
        };
        write!(
            f,
            "{name} (aux {}, subject {}, value {:?}) at tick {}",
            self.aux, self.subject, self.value, self.tick
        )
    }
}

/// An event for the guest to record at its current committed tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NewEvent {
    /// `EVENT_*` (bit 15 set).
    pub kind: u16,
    /// Kind-specific; see [`WorldEvent::aux`].
    pub aux: u16,
    /// See [`WorldEvent::subject`].
    pub subject: u32,
    /// See [`WorldEvent::value`].
    pub value: [i32; 3],
}

impl NewEvent {
    /// An event of `kind` (which must have [`EVENT_BIT`] set).
    pub fn new(kind: u16, aux: u16, subject: u32, value: [i32; 3]) -> Self {
        Self {
            kind,
            aux,
            subject,
            value,
        }
    }
}

/// Called after each committed tick with that tick; the events it returns
/// are recorded at it. Must be deterministic: replay calls it again and the
/// events must match. Roadmap V3's rule checks run here.
type EventSource = Box<dyn FnMut(u64) -> Vec<NewEvent> + Send>;

/// Errors from the world driver. Every guest failure is reported, never
/// retried, so a broken or starved guest cannot make a caller loop forever.
#[derive(Debug, thiserror::Error)]
pub enum DriverError {
    /// The module is not a world Spirit (missing a `world.core.v1` export).
    #[error("not a vudo_world_v1 world Spirit: missing export {0}")]
    NotAWorld(&'static str),
    /// The module imports a world family whose capability is not granted.
    #[error("CAPABILITY_DENIED: the guest imports {} but the capability is not granted (grant {})",
        .0.iter().map(|m| format!("{} ({})", m.family, m.import)).collect::<Vec<_>>().join(", "),
        .0.iter().map(|m| m.grant).collect::<Vec<_>>().join(", "))]
    CapabilityDenied(Vec<MissingCapability>),
    /// A live run started outside its manifest's `[nbf, exp]` window (RFC
    /// 0008 §9). Replay and fork never check the window.
    #[error(
        "the module's {} grant is valid from {nbf} until {exp}, not at {now}",
        manifest::SECTION
    )]
    OutsideWindow {
        /// The host's clock, Unix seconds.
        now: u64,
        /// Not valid before.
        nbf: u64,
        /// Not valid after.
        exp: u64,
    },
    /// The wasm could not be parsed, compiled or instantiated.
    #[error("invalid module: {0}")]
    InvalidModule(String),
    /// An export returned a non-zero `§10.5` status.
    #[error("{export}() returned status {status}")]
    Status {
        /// Export name.
        export: &'static str,
        /// Returned status.
        status: i32,
    },
    /// The guest trapped.
    #[error("{export}() trapped: {message}")]
    Trap {
        /// Export name.
        export: &'static str,
        /// Trap message.
        message: String,
    },
    /// The per-call fuel budget ran out.
    #[error("{export}() ran out of fuel ({budget} per call)")]
    OutOfFuel {
        /// Export name.
        export: &'static str,
        /// The budget that ran out.
        budget: u64,
    },
    /// A malformed script or log, or a replay that did not reach its end.
    #[error("{0}")]
    Input(String),
    /// A replay recorded different events from the original run (V2).
    #[error("replay diverged: {0}")]
    ReplayDiverged(String),
}

/// One imported world family without a grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissingCapability {
    /// ABI family name, e.g. `world.time.v1`.
    pub family: String,
    /// First import of that family the guest declares.
    pub import: String,
    /// The manifest/CLI capability that grants it, e.g. `world_time`.
    pub grant: &'static str,
}

/// Driver configuration.
#[derive(Debug, Clone)]
pub struct DriverConfig {
    /// Capability grants (the host's signed policy). The driver refuses a
    /// guest that imports an ungranted, implemented family other than
    /// render (see [`WorldDriver::new`]).
    pub capabilities: CapabilitySet,
    /// Sandbox limits. `max_fuel` is the session budget unless
    /// [`DriverConfig::fuel_per_call`] is set.
    pub limits: ResourceLimits,
    /// Refill fuel to this amount before every export call, so each call
    /// is metered and bounded on its own (node billing per tick).
    pub fuel_per_call: Option<u64>,
    /// Headless surface reported by `host_surface_info`.
    pub surface: Surface,
    /// Display rate for [`WorldDriver::run_frames`] (manifest `fixed_hz`).
    pub fixed_hz: u32,
    /// Keep `world.render.v1` available (fake GPU, packets recorded). Off by
    /// default: render UNAVAILABLE, which must not change the hash.
    pub render: bool,
    /// Sandbox owner (credit account). Irrelevant to world state.
    pub owner: [u8; 32],
    /// The host's clock (Unix seconds) when a live run starts: a module's
    /// `dol.capabilities.v1` window is checked against it. `None` skips the
    /// check, as replay and fork must (RFC 0008 §9).
    pub now_unix: Option<u64>,
}

impl Default for DriverConfig {
    fn default() -> Self {
        Self {
            capabilities: CapabilitySet::new(),
            limits: ResourceLimits::default(),
            fuel_per_call: Some(DEFAULT_FUEL_PER_CALL),
            surface: WorldConfig::default().surface,
            fixed_hz: 60,
            render: false,
            owner: [0; 32],
            now_unix: None,
        }
    }
}

/// Default per-call fuel budget (one `init`, `tick` or `frame`).
pub const DEFAULT_FUEL_PER_CALL: u64 = 1_000_000_000;

impl DriverConfig {
    /// Default config with unsigned local grants for `caps` at the scope the
    /// world gate checks (`Global`). For local tools; a node passes its own
    /// signed [`CapabilitySet`].
    pub fn granting(caps: &[CapabilityType]) -> Self {
        Self {
            capabilities: local_grants(caps),
            ..Self::default()
        }
    }
}

/// Unsigned `Global` grants for `caps` (local runs and tests).
pub fn local_grants(caps: &[CapabilityType]) -> CapabilitySet {
    let mut set = CapabilitySet::new();
    for (i, cap) in caps.iter().enumerate() {
        set.add_grant(CapabilityGrant::new(
            i as u64 + 1,
            *cap,
            CapabilityScope::Global,
            [0; 32],
            [0; 32],
            0,
            None,
            [0; 64],
        ));
    }
    set
}

/// What a wasm module declares, read without compiling it.
#[derive(Debug, Clone, Default)]
pub struct WorldModuleInfo {
    /// Names imported from `vudo_world_v1`.
    pub world_imports: Vec<String>,
    /// Exported names (functions and memories).
    pub exports: Vec<String>,
    /// The module's `dol.capabilities.v1` manifest, if it carries one.
    pub manifest: Option<CapabilityManifest>,
}

impl WorldModuleInfo {
    /// Parses the import and export sections.
    pub fn inspect(wasm: &[u8]) -> Result<Self, DriverError> {
        let mut info = Self::default();
        for payload in wasmparser::Parser::new(0).parse_all(wasm) {
            match payload.map_err(|e| DriverError::InvalidModule(e.to_string()))? {
                wasmparser::Payload::ImportSection(r) => {
                    for imp in r {
                        let imp = imp.map_err(|e| DriverError::InvalidModule(e.to_string()))?;
                        if imp.module == MODULE {
                            info.world_imports.push(imp.name.to_string());
                        }
                    }
                }
                wasmparser::Payload::CustomSection(c) if c.name() == manifest::SECTION => {
                    if info.manifest.is_some() {
                        return Err(DriverError::InvalidModule(format!(
                            "more than one {} section",
                            manifest::SECTION
                        )));
                    }
                    info.manifest = Some(
                        CapabilityManifest::parse(c.data()).map_err(DriverError::InvalidModule)?,
                    );
                }
                wasmparser::Payload::ExportSection(r) => {
                    for exp in r {
                        let exp = exp.map_err(|e| DriverError::InvalidModule(e.to_string()))?;
                        info.exports.push(exp.name.to_string());
                    }
                }
                _ => {}
            }
        }
        Ok(info)
    }

    /// True if the module imports anything from `vudo_world_v1`.
    pub fn imports_world(&self) -> bool {
        !self.world_imports.is_empty()
    }

    /// True if it exports the driven `world.core.v1` set: `memory`, `init`,
    /// `frame`, `state_hash_ptr` (`tick` is optional for frame-only use).
    pub fn is_world_spirit(&self) -> bool {
        self.missing_core_export().is_none()
    }

    fn missing_core_export(&self) -> Option<&'static str> {
        ["memory", "init", "frame", "state_hash_ptr"]
            .into_iter()
            .find(|e| !self.exports.iter().any(|x| x == e))
    }

    fn has(&self, name: &str) -> bool {
        self.exports.iter().any(|x| x == name)
    }
}

/// The family an import belongs to (ABI TOML order).
pub fn import_family(name: &str) -> Option<Family> {
    Some(match name {
        "host_capability_query" => Family::Core,
        "host_time_monotonic_us" => Family::Time,
        "host_input_poll" | "host_pointer_lock" => Family::Input,
        "host_surface_info"
        | "host_gpu_create_mesh"
        | "host_gpu_create_texture"
        | "host_gpu_create_material"
        | "host_gpu_destroy"
        | "host_gpu_submit" => Family::Render,
        "host_physics_move_character" | "host_physics_raycast" => Family::Physics,
        "host_asset_request" | "host_asset_poll" => Family::Asset,
        "host_world_fetch" => Family::Network,
        "host_crypto_verify" => Family::Identity,
        _ => return None,
    })
}

/// Manifest / CLI capability name for a family.
fn grant_name(f: Family) -> &'static str {
    match f {
        Family::Core => "none",
        Family::Time => "world_time",
        Family::Input => "world_input",
        Family::Render => "world_render",
        Family::Physics => "world_physics",
        Family::Asset => "world_asset",
        Family::Storage => "world_storage",
        Family::Identity => "world_identity",
        Family::Network => "world_network",
        Family::Sound => "world_sound",
    }
}

/// One input event in a script.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScriptEvent {
    /// Event kind (1 key down, 2 key up, 3 pointer move, 4 button down,
    /// 5 button up, 6 wheel, 7 focus).
    pub kind: u16,
    /// Modifier bitmask.
    #[serde(default)]
    pub modifiers: u16,
    /// HID usage or button code.
    #[serde(default)]
    pub code: u32,
    /// X value.
    #[serde(default)]
    pub x: i32,
    /// Y value.
    #[serde(default)]
    pub y: i32,
}

impl From<ScriptEvent> for InputEvent {
    fn from(e: ScriptEvent) -> Self {
        InputEvent {
            kind: e.kind,
            modifiers: e.modifiers,
            code: e.code,
            x: e.x,
            y: e.y,
        }
    }
}

/// One display frame of a script.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScriptStep {
    /// Microseconds the manual clock advances before the frame.
    pub dt_us: i64,
    /// Events queued after the clock advance, before `frame()`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<ScriptEvent>,
    /// Also call `tick()` after `frame()`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tick: bool,
}

/// A scripted input session (`vudo-world-script/1`), the format of
/// `vudo run --script` and `vudo.toml [[test.golden]] script`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorldScript {
    /// Must be [`SCRIPT_FORMAT`].
    pub format: String,
    /// Where the session came from (informational).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// The frames.
    pub steps: Vec<ScriptStep>,
}

impl WorldScript {
    /// Parses and checks the format tag.
    pub fn from_json(text: &str) -> Result<Self, DriverError> {
        let s: WorldScript = serde_json::from_str(text)
            .map_err(|e| DriverError::Input(format!("invalid world script: {e}")))?;
        if s.format != SCRIPT_FORMAT {
            return Err(DriverError::Input(format!(
                "unsupported world script format {:?} (want {SCRIPT_FORMAT:?})",
                s.format
            )));
        }
        if let Some(st) = s.steps.iter().find(|st| st.dt_us < 0) {
            return Err(DriverError::Input(format!(
                "negative dt_us {} in world script",
                st.dt_us
            )));
        }
        Ok(s)
    }
}

/// Result of one export call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StepReport {
    /// Fuel the call consumed.
    pub fuel: u64,
}

/// Where a session ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    /// Committed world tick (`world_tick()`), if the guest exports it.
    pub tick: Option<u64>,
    /// Committed state hash (`state_hash_ptr()`).
    pub state_hash: [u8; 32],
    /// Fuel consumed since the driver was created.
    pub fuel: u64,
    /// The event records in the guest's VCIL log, in log order (V2); empty
    /// when the guest keeps no log or its log has no events.
    pub events: Vec<WorldEvent>,
}

impl Outcome {
    /// Lower-case hex of the state hash.
    pub fn state_hash_hex(&self) -> String {
        self.state_hash.iter().map(|b| format!("{b:02x}")).collect()
    }
}

/// One world Spirit instance driven headless. See the module docs.
pub struct WorldDriver {
    sandbox: Sandbox,
    clock: ManualClock,
    info: WorldModuleInfo,
    frame_takes_alpha: bool,
    fuel_per_call: Option<u64>,
    fixed_hz: u32,
    frames_run: u64,
    initialized: bool,
    fuel: u64,
    event_source: Option<EventSource>,
    /// Records drained from the guest's log (RFC 0010 §3); `None` until the
    /// first drain, and always for a guest without `input_log_drain`.
    drained: Option<Vec<u8>>,
    /// The families a manifest leaves granted (RFC 0008 §9), sorted; `None`
    /// for a module without one.
    norm_grant: Option<Vec<Family>>,
    /// The committed tick of the latest recorded refusal, and the ABI
    /// functions refused at it: one `norm_refusal` per (tick, function).
    refused_at: (u64, HashSet<u32>),
    /// During a replay: the original run's refusals still to feed back, by
    /// tick.
    replay_refusals: Option<BTreeMap<u64, Vec<WorldEvent>>>,
}

impl WorldDriver {
    /// Every `world_*` capability the VM implements a family for (time,
    /// input, render, asset, network). What a local run grants by default.
    pub fn world_capabilities() -> Vec<CapabilityType> {
        Family::ALL
            .into_iter()
            .filter(|f| f.vm_implements())
            .filter_map(Family::capability_type)
            .collect()
    }

    /// Loads `wasm` into a fresh sandbox with a manual clock at 0.
    ///
    /// Fails fast, before any guest code runs, if the module is not a world
    /// Spirit, or if it imports an implemented family (time, input, asset,
    /// network) whose capability `config` does not grant: such a guest
    /// would otherwise spin on CAPABILITY_DENIED (no clock means `frame()`
    /// never ticks). `world.render.v1` is exempt: rendering is optional and
    /// never changes the hash.
    pub fn new(wasm: &[u8], config: DriverConfig) -> Result<Self, DriverError> {
        let info = WorldModuleInfo::inspect(wasm)?;
        if let Some(missing) = info.missing_core_export() {
            return Err(DriverError::NotAWorld(missing));
        }

        let (clock, manual) = Clock::manual();
        let mut world = WorldHost::new(WorldConfig {
            surface: config.surface,
            clock,
            ..WorldConfig::default()
        });
        world.set_unavailable(Family::Render, !config.render);

        let mut config = config;
        let norm_grant = match &info.manifest {
            None => None,
            Some(m) => {
                if let (Some(now), Some(nbf), Some(exp)) = (config.now_unix, m.nbf, m.exp) {
                    if !m.valid_at(now) {
                        return Err(DriverError::OutsideWindow { now, nbf, exp });
                    }
                }
                if let Some(max) = m.fuel_max {
                    match config.fuel_per_call.as_mut() {
                        Some(per_call) => *per_call = (*per_call).min(max),
                        None => config.limits.max_fuel = config.limits.max_fuel.min(max),
                    }
                }
                let mut granted: Vec<Family> = m
                    .families()
                    .into_iter()
                    .filter(|f| {
                        *f != Family::Core
                            && decision(&config.capabilities, *f) == Decision::Granted
                    })
                    .collect();
                granted.sort_by_key(|f| f.abi_name());
                world.set_norm_grant(granted.iter().copied());
                Some(granted)
            }
        };

        let mut missing: Vec<MissingCapability> = Vec::new();
        // With a manifest, an ungranted family links to the denying gate and
        // its calls are recorded, instead of the module being refused.
        let imports: &[String] = if norm_grant.is_some() {
            &[]
        } else {
            &info.world_imports
        };
        for name in imports {
            let Some(f) = import_family(name) else {
                continue;
            };
            if matches!(f, Family::Core | Family::Render)
                || missing.iter().any(|m| m.family == f.abi_name())
            {
                continue;
            }
            if matches!(
                world.capability_state(&config.capabilities, f),
                CapState::Implemented | CapState::Denied
            ) {
                missing.push(MissingCapability {
                    family: f.abi_name(),
                    import: name.clone(),
                    grant: grant_name(f),
                });
            }
        }
        if !missing.is_empty() {
            return Err(DriverError::CapabilityDenied(missing));
        }

        let mut sandbox = Sandbox::new(
            wasm,
            config.owner,
            config.limits,
            Arc::new(InMemoryStorage::new()),
            Arc::new(InMemoryCreditLedger::new()),
            Arc::new(MockNetworkBackend::new()),
            config.capabilities,
        )
        .map_err(|e| DriverError::InvalidModule(e.to_string()))?;
        *sandbox.world_mut() = world;
        sandbox
            .initialize()
            .map_err(|e| DriverError::InvalidModule(e.to_string()))?;
        sandbox
            .instantiate()
            .map_err(|e| DriverError::InvalidModule(e.to_string()))?;

        let frame_takes_alpha = sandbox
            .module()
            .and_then(|m| m.get_export("frame"))
            .and_then(|e| match e {
                ExternType::Func(f) => Some(f.params().len() == 1),
                _ => None,
            })
            .unwrap_or(false);

        Ok(Self {
            sandbox,
            clock: manual,
            info,
            frame_takes_alpha,
            fuel_per_call: config.fuel_per_call,
            fixed_hz: config.fixed_hz.max(1),
            frames_run: 0,
            initialized: false,
            fuel: 0,
            event_source: None,
            drained: None,
            norm_grant,
            refused_at: (0, HashSet::new()),
            replay_refusals: None,
        })
    }

    /// The families a `dol.capabilities.v1` manifest left granted, as ABI
    /// names (`world.time.v1`), sorted; `None` for a module without one.
    /// `world.core.v1` is always granted and never listed. A run record
    /// carries this, and a replay runs with exactly it (RFC 0008 §9).
    pub fn norm_grant(&self) -> Option<Vec<String>> {
        self.norm_grant
            .as_ref()
            .map(|g| g.iter().map(|f| f.abi_name()).collect())
    }

    /// The module's imports and exports.
    pub fn module_info(&self) -> &WorldModuleInfo {
        &self.info
    }

    /// The sandbox (world host state: packets, pointer lock, resources).
    pub fn sandbox(&self) -> &Sandbox {
        &self.sandbox
    }

    /// Mutable sandbox, e.g. to change grants between calls (§11.3).
    pub fn sandbox_mut(&mut self) -> &mut Sandbox {
        &mut self.sandbox
    }

    /// Whether `init()` has run.
    pub fn is_initialized(&self) -> bool {
        self.initialized
    }

    /// Fuel consumed since creation.
    pub fn fuel_consumed(&self) -> u64 {
        self.fuel
    }

    /// Calls `init()` once (the genesis tick).
    pub fn init(&mut self) -> Result<StepReport, DriverError> {
        let r = self.call_status("init", &[])?;
        self.initialized = true;
        // An init that commits a tick (the runtime Spirits commit tick 1)
        // records at it; one that commits none records at tick 0.
        self.after_commit(None)?;
        self.record_refusals()?;
        self.drain_log()?;
        Ok(r)
    }

    /// Records `event` in the guest's VCIL log at its current committed
    /// tick, through the guest's `vcil_record_event` export (V2). Fails,
    /// and records nothing, when the kind lacks [`EVENT_BIT`], the guest
    /// has no such export, or its log cannot hold events (v1/v2 or full).
    pub fn record_event(&mut self, event: &NewEvent) -> Result<(), DriverError> {
        if event.kind & EVENT_BIT == 0 {
            return Err(DriverError::Input(format!(
                "event kind {:#06x} lacks the event bit {EVENT_BIT:#06x}",
                event.kind
            )));
        }
        if !self.info.has("vcil_record_event") {
            return Err(DriverError::Input(
                "guest cannot record events: missing export vcil_record_event".into(),
            ));
        }
        let [v0, v1, v2] = event.value;
        self.call_status(
            "vcil_record_event",
            &[
                Val::I32(i32::from(event.kind)),
                Val::I32(i32::from(event.aux)),
                Val::I32(event.subject as i32),
                Val::I32(v0),
                Val::I32(v1),
                Val::I32(v2),
            ],
        )
        .map(|_| ())
    }

    /// Calls `source` after `init` and after every committed tick, and
    /// records the events it returns at that tick. Replay calls it the same
    /// way, so the events must follow from the world alone. A `frame()`
    /// that commits more than one tick is refused while a source is set:
    /// the source would see only the last of them, and replay, which
    /// commits one tick per call, would see each.
    pub fn set_event_source(&mut self, source: impl FnMut(u64) -> Vec<NewEvent> + Send + 'static) {
        self.event_source = Some(Box::new(source));
    }

    /// The committed tick, for [`Self::after_commit`]; `None` (and no call
    /// into the guest, so no fuel) when no event source is set.
    fn tick_for_events(&mut self) -> Result<Option<u64>, DriverError> {
        if self.event_source.is_none() {
            return Ok(None);
        }
        Ok(Some(self.world_tick()?.unwrap_or(0)))
    }

    /// Runs the event source for the tick just committed. `before` is the
    /// committed tick before the call (`None` after `init`).
    fn after_commit(&mut self, before: Option<u64>) -> Result<(), DriverError> {
        let Some(now) = self.tick_for_events()? else {
            return Ok(());
        };
        if let Some(before) = before {
            match now.saturating_sub(before) {
                0 => return Ok(()),
                1 => {}
                n => {
                    return Err(DriverError::Input(format!(
                        "an event source needs one committed tick per call, but the \
                         call committed {n} (ticks {} to {now}); drive the world with tick()",
                        before + 1
                    )))
                }
            }
        }
        let mut source = self.event_source.take().expect("checked above");
        let events = source(now);
        self.event_source = Some(source);
        for e in &events {
            self.record_event(e)?;
        }
        Ok(())
    }

    /// Records the calls the manifest's grant refused during the last guest
    /// call, as `norm_refusal` events at the committed tick: aux is the
    /// status (CAPABILITY_DENIED, as its low 16 bits), subject the ABI
    /// function index. At most one per (tick, function). During a replay
    /// the refusals come from the original log instead (see module docs).
    fn record_refusals(&mut self) -> Result<(), DriverError> {
        if self.norm_grant.is_none() {
            return Ok(());
        }
        let refused = self.sandbox.world_mut().take_refusals();
        if let Some(pending) = self.replay_refusals.as_mut() {
            if pending.is_empty() {
                return Ok(());
            }
            let now = self.world_tick()?.unwrap_or(0);
            let mut due = self.replay_refusals.take().expect("checked above");
            let later = due.split_off(&(now + 1));
            self.replay_refusals = Some(later);
            for e in due.into_values().flatten() {
                self.record_refusal(e.tick, e.aux, e.subject)?;
            }
            return Ok(());
        }
        if refused.is_empty() {
            return Ok(());
        }
        let now = self.world_tick()?.unwrap_or(0);
        for index in refused {
            self.record_refusal(now, CAPABILITY_DENIED as u16, index)?;
        }
        Ok(())
    }

    fn record_refusal(&mut self, tick: u64, aux: u16, index: u32) -> Result<(), DriverError> {
        if self.refused_at.0 != tick {
            self.refused_at = (tick, HashSet::new());
        }
        if self.refused_at.1.insert(index) {
            self.record_event(&NewEvent::new(EVENT_NORM_REFUSAL, aux, index, [0; 3]))?;
        }
        Ok(())
    }

    fn ensure_init(&mut self) -> Result<(), DriverError> {
        if !self.initialized {
            self.init()?;
        }
        Ok(())
    }

    /// Advances the manual clock.
    pub fn advance_clock_us(&mut self, dt_us: i64) {
        self.clock.advance_us(dt_us);
    }

    /// Queues an input event (timestamped with the current clock).
    pub fn push_input(&mut self, event: InputEvent) {
        self.sandbox.world_mut().push_input(event);
    }

    /// One display frame: the guest runs its own §3.5 loop from the clock
    /// and may commit 0..=max_catchup ticks.
    pub fn frame(&mut self) -> Result<StepReport, DriverError> {
        let args: &[Val] = if self.frame_takes_alpha {
            &[Val::I32(0)]
        } else {
            &[]
        };
        let before = self.tick_for_events()?;
        let r = self.call_status("frame", args)?;
        self.frames_run += 1;
        if before.is_some() {
            self.after_commit(before)?;
        }
        self.record_refusals()?;
        self.drain_log()?;
        Ok(r)
    }

    /// One authoritative tick (host-driven; `tick()` export).
    pub fn tick(&mut self) -> Result<StepReport, DriverError> {
        if !self.info.has("tick") {
            return Err(DriverError::NotAWorld("tick"));
        }
        let before = self.tick_for_events()?;
        let r = self.call_status("tick", &[])?;
        if before.is_some() {
            self.after_commit(before)?;
        }
        self.record_refusals()?;
        self.drain_log()?;
        Ok(r)
    }

    /// `init` if needed, then `tick()` × `n` (RFC 0004 N4).
    pub fn run_ticks(&mut self, n: u64) -> Result<Outcome, DriverError> {
        self.ensure_init()?;
        for _ in 0..n {
            self.tick()?;
        }
        self.outcome()
    }

    /// `init` if needed, then `n` frames at `fixed_hz` on the manual clock
    /// (integer microsecond steps that sum exactly to `n / fixed_hz` s).
    pub fn run_frames(&mut self, n: u64) -> Result<Outcome, DriverError> {
        self.ensure_init()?;
        let hz = u64::from(self.fixed_hz);
        for _ in 0..n {
            let k = self.frames_run;
            let dt = ((k + 1) * 1_000_000 / hz - k * 1_000_000 / hz) as i64;
            self.advance_clock_us(dt);
            self.frame()?;
        }
        self.outcome()
    }

    /// `init` if needed, then the script: per step advance the clock, queue
    /// the events, `frame()`, and `tick()` if the step asks for it. Same
    /// order as the demo runners and the native host tests.
    pub fn run_script(&mut self, script: &WorldScript) -> Result<Outcome, DriverError> {
        self.ensure_init()?;
        for step in &script.steps {
            self.advance_clock_us(step.dt_us);
            for e in &step.events {
                self.push_input((*e).into());
            }
            self.frame()?;
            if step.tick {
                self.tick()?;
            }
        }
        self.outcome()
    }

    /// `init` if needed, then replays a `VCIL` v1/v2 kernel-input log in the
    /// guest: `scratch_ptr(len)`, copy, `set_replay(len)`, then `tick()`
    /// until the committed tick reaches the log's last record. No clock,
    /// input or render is consumed.
    pub fn replay_vcil(&mut self, log: &[u8]) -> Result<Outcome, DriverError> {
        self.replay_vcil_each(log, |_, _| Ok(()))
    }

    /// [`WorldDriver::replay_vcil`], calling `after_tick(driver, tick)` each
    /// time the replay commits a tick (run records capture and check their
    /// checkpoint hashes here). An error from `after_tick` stops the replay.
    pub fn replay_vcil_each(
        &mut self,
        log: &[u8],
        after_tick: impl FnMut(&mut Self, u64) -> Result<(), DriverError>,
    ) -> Result<Outcome, DriverError> {
        self.replay_log(log, true, after_tick)
    }

    /// [`WorldDriver::replay_vcil_each`] without comparing the log's events
    /// to the replay's: for a fork's draft log (roadmap V6), whose events
    /// after the fork point are not known until it runs. The guest's own log
    /// ([`WorldDriver::input_log`]) then holds the events it produced.
    pub fn replay_vcil_unchecked_each(
        &mut self,
        log: &[u8],
        after_tick: impl FnMut(&mut Self, u64) -> Result<(), DriverError>,
    ) -> Result<Outcome, DriverError> {
        self.replay_log(log, false, after_tick)
    }

    fn replay_log(
        &mut self,
        log: &[u8],
        check_events: bool,
        mut after_tick: impl FnMut(&mut Self, u64) -> Result<(), DriverError>,
    ) -> Result<Outcome, DriverError> {
        let last = vcil_last_tick(log)?;
        for e in ["scratch_ptr", "set_replay", "world_tick", "tick"] {
            if !self.info.has(e) {
                return Err(DriverError::Input(format!(
                    "guest cannot replay a VCIL log: missing export {e}"
                )));
            }
        }
        if self.norm_grant.is_some() {
            let mut by_tick: BTreeMap<u64, Vec<WorldEvent>> = BTreeMap::new();
            for e in vcil_events(log)?
                .into_iter()
                .filter(|e| e.kind == EVENT_NORM_REFUSAL)
            {
                by_tick.entry(e.tick).or_default().push(e);
            }
            self.replay_refusals = Some(by_tick);
        }
        let result = self.replay_log_inner(log, last, check_events, &mut after_tick);
        self.replay_refusals = None;
        result
    }

    fn replay_log_inner(
        &mut self,
        log: &[u8],
        last: u64,
        check_events: bool,
        after_tick: &mut impl FnMut(&mut Self, u64) -> Result<(), DriverError>,
    ) -> Result<Outcome, DriverError> {
        self.ensure_init()?;
        let len = i32::try_from(log.len())
            .map_err(|_| DriverError::Input("VCIL log too large".into()))?;
        let ptr = self.call_i32("scratch_ptr", &[Val::I32(len)])?;
        if ptr == 0 {
            return Err(DriverError::Input(format!("scratch_ptr({len}) returned 0")));
        }
        self.write_memory(ptr, log)?;
        self.call_status("set_replay", &[Val::I32(len)])?;
        loop {
            let tick = self.world_tick()?.unwrap_or(0);
            if tick >= last {
                break;
            }
            self.tick()?;
            let now = self.world_tick()?.unwrap_or(0);
            if now <= tick {
                return Err(DriverError::Input(format!(
                    "replay stalled at tick {tick} (log ends at {last})"
                )));
            }
            after_tick(self, now)?;
        }
        let out = self.outcome()?;
        if check_events {
            compare_events(&vcil_events(log)?, &out.events)?;
        }
        Ok(out)
    }

    /// The world's canonical snapshot of its committed state (RFC 0003 §8,
    /// RFC 0009): `snapshot()` for the length, then `snapshot_ptr()`.
    /// `init` runs first if it has not.
    pub fn snapshot(&mut self) -> Result<Vec<u8>, DriverError> {
        for e in ["snapshot", "snapshot_ptr"] {
            if !self.info.has(e) {
                return Err(DriverError::Input(format!(
                    "guest cannot snapshot: missing export {e}"
                )));
            }
        }
        self.ensure_init()?;
        let len = self.call_i32("snapshot", &[])?;
        if len < 0 {
            return Err(DriverError::Status {
                export: "snapshot",
                status: len,
            });
        }
        let ptr = self.call_i32("snapshot_ptr", &[])?;
        self.read_memory(ptr, len as usize)
    }

    /// Restores a snapshot taken by [`WorldDriver::snapshot`]: `init` if
    /// needed, `scratch_ptr(len)`, copy, `restore(len)`. All or nothing in
    /// the guest. The guest's log restarts after the restored tick, so the
    /// records this driver drained before are dropped with it: the outcome
    /// then holds only what happens after the restored tick.
    pub fn restore(&mut self, snapshot: &[u8]) -> Result<(), DriverError> {
        for e in ["scratch_ptr", "restore"] {
            if !self.info.has(e) {
                return Err(DriverError::Input(format!(
                    "guest cannot restore: missing export {e}"
                )));
            }
        }
        self.ensure_init()?;
        let len = i32::try_from(snapshot.len())
            .map_err(|_| DriverError::Input("snapshot too large".into()))?;
        let ptr = self.call_i32("scratch_ptr", &[Val::I32(len)])?;
        if ptr == 0 {
            return Err(DriverError::Input(format!("scratch_ptr({len}) returned 0")));
        }
        self.write_memory(ptr, snapshot)?;
        self.call_status("restore", &[Val::I32(len)])?;
        self.drained = None;
        Ok(())
    }

    /// The committed state hash (`state_hash_ptr()`, 32 bytes).
    pub fn state_hash(&mut self) -> Result<[u8; 32], DriverError> {
        let p = self.call_i32("state_hash_ptr", &[])?;
        let bytes = self.read_memory(p, 32)?;
        Ok(bytes.try_into().expect("32 bytes"))
    }

    /// The committed tick, if the guest exports `world_tick() -> i64`.
    pub fn world_tick(&mut self) -> Result<Option<u64>, DriverError> {
        if !self.info.has("world_tick") {
            return Ok(None);
        }
        let v = self.call("world_tick", &[])?;
        Ok(match v.first() {
            Some(Val::I64(t)) => u64::try_from(*t).ok(),
            Some(Val::I32(t)) => u64::try_from(*t).ok(),
            _ => None,
        })
    }

    /// The world's `VCIL` log, if the guest exports `input_log_ptr/len`:
    /// the records drained so far (RFC 0010 §3) followed by the guest's
    /// current window, under the guest's latest header with `record_count`
    /// covering both. Without draining this is the guest's log as it is.
    pub fn input_log(&mut self) -> Result<Option<Vec<u8>>, DriverError> {
        let Some(mut window) = self.guest_log()? else {
            return Ok(None);
        };
        let Some(drained) = self.drained.as_ref().filter(|d| !d.is_empty()) else {
            return Ok(Some(window));
        };
        let in_window = vcil_records(&window)?.len();
        let total = u32::try_from(drained.len() / 32 + in_window)
            .map_err(|_| DriverError::Input("VCIL narrative exceeds 2^32 records".into()))?;
        window[8..12].copy_from_slice(&total.to_le_bytes());
        let mut log = Vec::with_capacity(window.len() + drained.len());
        log.extend_from_slice(&window[..VCIL_HEADER]);
        log.extend_from_slice(drained);
        log.extend_from_slice(&window[VCIL_HEADER..]);
        Ok(Some(log))
    }

    /// The guest's own log window (`input_log_ptr/len`), if exported.
    fn guest_log(&mut self) -> Result<Option<Vec<u8>>, DriverError> {
        if !self.info.has("input_log_ptr") || !self.info.has("input_log_len") {
            return Ok(None);
        }
        let p = self.call_i32("input_log_ptr", &[])?;
        let n = self.call_i32("input_log_len", &[])?;
        Ok(Some(self.read_memory(p, n as u32 as usize)?))
    }

    /// RFC 0010 §3.2: keeps the records in the guest's window and tells the
    /// guest to drop them. A no-op for a guest without `input_log_drain`.
    /// A refused drain is an error: the records would otherwise be read
    /// twice or lost.
    fn drain_log(&mut self) -> Result<(), DriverError> {
        if !self.info.has("input_log_drain") {
            return Ok(());
        }
        let Some(window) = self.guest_log()? else {
            return Ok(());
        };
        let count = vcil_records(&window)?.len();
        if count == 0 {
            return Ok(());
        }
        self.drained
            .get_or_insert_with(Vec::new)
            .extend_from_slice(&window[VCIL_HEADER..]);
        let n =
            i32::try_from(count).map_err(|_| DriverError::Input("VCIL window too large".into()))?;
        self.call_status("input_log_drain", &[Val::I32(n)])?;
        Ok(())
    }

    /// The guest's `render_status()` (status of its last render-family
    /// call), if exported.
    pub fn render_status(&mut self) -> Result<Option<i32>, DriverError> {
        if !self.info.has("render_status") {
            return Ok(None);
        }
        self.call_i32("render_status", &[]).map(Some)
    }

    /// Tick and hash now.
    pub fn outcome(&mut self) -> Result<Outcome, DriverError> {
        let events = match self.input_log()? {
            Some(log) if !log.is_empty() => vcil_events(&log)?,
            _ => Vec::new(),
        };
        Ok(Outcome {
            tick: self.world_tick()?,
            state_hash: self.state_hash()?,
            fuel: self.fuel,
            events,
        })
    }

    // ----- internals -----------------------------------------------------

    fn read_memory(&mut self, ptr: i32, len: usize) -> Result<Vec<u8>, DriverError> {
        self.sandbox
            .read_memory(ptr as u32 as usize, len)
            .map_err(|e| DriverError::Input(e.to_string()))
    }

    fn write_memory(&mut self, ptr: i32, bytes: &[u8]) -> Result<(), DriverError> {
        self.sandbox
            .write_memory(ptr as u32 as usize, bytes)
            .map_err(|e| DriverError::Input(e.to_string()))
    }

    fn call_status(
        &mut self,
        export: &'static str,
        args: &[Val],
    ) -> Result<StepReport, DriverError> {
        let before = self.fuel;
        let status = self.call_i32(export, args)?;
        if status != 0 {
            return Err(DriverError::Status { export, status });
        }
        Ok(StepReport {
            fuel: self.fuel - before,
        })
    }

    fn call_i32(&mut self, export: &'static str, args: &[Val]) -> Result<i32, DriverError> {
        match self.call(export, args)?.first() {
            Some(Val::I32(v)) => Ok(*v),
            other => Err(DriverError::InvalidModule(format!(
                "{export}() must return i32, got {other:?}"
            ))),
        }
    }

    fn call(&mut self, export: &'static str, args: &[Val]) -> Result<Vec<Val>, DriverError> {
        if let Some(budget) = self.fuel_per_call {
            self.sandbox
                .set_fuel(budget)
                .map_err(|e| DriverError::InvalidModule(e.to_string()))?;
        }
        let r = self
            .sandbox
            .invoke(export, args)
            .map_err(|e| DriverError::InvalidModule(e.to_string()))?;
        self.fuel += r.fuel_consumed;
        if r.success {
            return Ok(r.return_value.unwrap_or_default());
        }
        if self.sandbox.get_state() == SandboxState::Paused {
            return Err(DriverError::OutOfFuel {
                export,
                budget: self.fuel_per_call.unwrap_or(0),
            });
        }
        Err(DriverError::Trap {
            export,
            message: r.error.unwrap_or_default(),
        })
    }
}

fn bad_log(m: &str) -> DriverError {
    DriverError::Input(format!("invalid VCIL log: {m}"))
}

/// Checks a `VCIL` v1–v3 header; returns the 32-byte records.
fn vcil_records(log: &[u8]) -> Result<std::slice::ChunksExact<'_, u8>, DriverError> {
    if log.len() < VCIL_HEADER || &log[0..4] != b"VCIL" {
        return Err(bad_log("missing VCIL magic"));
    }
    let version = u16::from_le_bytes([log[4], log[5]]);
    let record = usize::from(u16::from_le_bytes([log[6], log[7]]));
    let count = u32::from_le_bytes(log[8..12].try_into().unwrap()) as usize;
    if !(1..=3).contains(&version) {
        return Err(bad_log(&format!("unsupported version {version}")));
    }
    if record != 32 || log.len() != VCIL_HEADER + record * count {
        return Err(bad_log("length does not match record_size x record_count"));
    }
    Ok(log[VCIL_HEADER..].chunks_exact(record))
}

fn record_kind(r: &[u8]) -> u16 {
    u16::from_le_bytes([r[8], r[9]])
}

fn record_tick(r: &[u8]) -> u64 {
    u64::from_le_bytes(r[0..8].try_into().unwrap())
}

/// Checks a `VCIL` header and returns the tick of its last input record
/// (event records, v3, do not move it).
pub fn vcil_last_tick(log: &[u8]) -> Result<u64, DriverError> {
    vcil_records(log)?
        .rev()
        .find(|r| record_kind(r) & EVENT_BIT == 0)
        .map(record_tick)
        .ok_or_else(|| bad_log("no input records"))
}

/// The event records of a `VCIL` log, in log order (none before v3).
pub fn vcil_events(log: &[u8]) -> Result<Vec<WorldEvent>, DriverError> {
    let i32_at = |r: &[u8], at: usize| i32::from_le_bytes(r[at..at + 4].try_into().unwrap());
    Ok(vcil_records(log)?
        .filter(|r| record_kind(r) & EVENT_BIT != 0)
        .map(|r| WorldEvent {
            tick: record_tick(r),
            kind: record_kind(r),
            aux: u16::from_le_bytes([r[10], r[11]]),
            subject: u32::from_le_bytes(r[12..16].try_into().unwrap()),
            value: [i32_at(r, 20), i32_at(r, 24), i32_at(r, 28)],
        })
        .collect())
}

/// Fails at the first event where a replay differs from the original run.
fn compare_events(original: &[WorldEvent], replay: &[WorldEvent]) -> Result<(), DriverError> {
    let diverged = |m: String| Err(DriverError::ReplayDiverged(m));
    for i in 0..original.len().max(replay.len()) {
        match (original.get(i), replay.get(i)) {
            (Some(a), Some(b)) if a == b => {}
            (Some(a), Some(b)) if a.tick == b.tick => {
                return diverged(format!(
                    "at tick {} the original run recorded {a}, the replay {b}",
                    a.tick
                ))
            }
            (Some(a), Some(b)) if b.tick < a.tick => {
                return diverged(format!("{b} is not in the original run"))
            }
            (Some(a), _) => return diverged(format!("{a} is missing from the replay")),
            (None, Some(b)) => return diverged(format!("{b} is not in the original run")),
            (None, None) => unreachable!(),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_rejects_unknown_format_and_negative_dt() {
        assert!(WorldScript::from_json(r#"{"format":"x","steps":[]}"#).is_err());
        let neg = r#"{"format":"vudo-world-script/1","steps":[{"dt_us":-1}]}"#;
        assert!(WorldScript::from_json(neg).is_err());
        let ok = r#"{"format":"vudo-world-script/1","steps":[{"dt_us":5,"events":[{"kind":1,"code":26}],"tick":true}]}"#;
        let s = WorldScript::from_json(ok).unwrap();
        assert_eq!(s.steps[0].events[0].code, 26);
        assert!(s.steps[0].tick);
    }

    fn v3_log(records: &[(u64, u16, u32)]) -> Vec<u8> {
        let mut log = vec![0u8; VCIL_HEADER];
        log[0..4].copy_from_slice(b"VCIL");
        log[4..6].copy_from_slice(&3u16.to_le_bytes());
        log[6..8].copy_from_slice(&32u16.to_le_bytes());
        log[8..12].copy_from_slice(&(records.len() as u32).to_le_bytes());
        for &(tick, kind, subject) in records {
            let mut r = [0u8; 32];
            r[0..8].copy_from_slice(&tick.to_le_bytes());
            r[8..10].copy_from_slice(&kind.to_le_bytes());
            r[12..16].copy_from_slice(&subject.to_le_bytes());
            log.extend_from_slice(&r);
        }
        log
    }

    #[test]
    fn v3_events_do_not_move_the_last_input_tick() {
        let log = v3_log(&[
            (0, EVENT_RULE_VIOLATION, 2),
            (1, 0, 0),
            (2, 1, 0),
            (2, EVENT_OBSERVABLE, 7),
            (2, EVENT_RULE_FAILURE, 0),
        ]);
        assert_eq!(vcil_last_tick(&log).unwrap(), 2);
        let ev = vcil_events(&log).unwrap();
        let got: Vec<(u64, u16, u32)> = ev.iter().map(|e| (e.tick, e.kind, e.subject)).collect();
        assert_eq!(
            got,
            vec![
                (0, EVENT_RULE_VIOLATION, 2),
                (2, EVENT_OBSERVABLE, 7),
                (2, EVENT_RULE_FAILURE, 0)
            ]
        );
        // Events only: no input record to end on.
        assert!(vcil_last_tick(&v3_log(&[(0, EVENT_OBSERVABLE, 1)])).is_err());
        assert!(vcil_events(&v3_log(&[])).unwrap().is_empty());
    }

    #[test]
    fn event_comparison_names_the_first_difference() {
        let e = |tick, subject| WorldEvent {
            tick,
            kind: EVENT_OBSERVABLE,
            aux: 0,
            subject,
            value: [0; 3],
        };
        assert!(compare_events(&[e(1, 1), e(2, 2)], &[e(1, 1), e(2, 2)]).is_ok());
        let m = compare_events(&[e(3, 1)], &[e(3, 2)])
            .unwrap_err()
            .to_string();
        assert!(
            m.contains("at tick 3") && m.contains("subject 1") && m.contains("subject 2"),
            "{m}"
        );
        let m = compare_events(&[e(3, 1)], &[]).unwrap_err().to_string();
        assert!(m.contains("missing from the replay"), "{m}");
        let m = compare_events(&[], &[e(4, 1)]).unwrap_err().to_string();
        assert!(m.contains("not in the original run"), "{m}");
    }

    #[test]
    fn vcil_header_checks() {
        let mut log = vec![0u8; 48 + 64];
        log[0..4].copy_from_slice(b"VCIL");
        log[4] = 1;
        log[6] = 32;
        log[8] = 2;
        log[48 + 32..48 + 40].copy_from_slice(&7u64.to_le_bytes());
        assert_eq!(vcil_last_tick(&log).unwrap(), 7);
        log[4] = 3;
        assert_eq!(vcil_last_tick(&log).unwrap(), 7);
        log[4] = 4;
        assert!(vcil_last_tick(&log).is_err());
        log[4] = 2;
        assert!(vcil_last_tick(&log[..100]).is_err());
        assert!(vcil_last_tick(b"nope").is_err());
    }

    #[test]
    fn every_world_import_has_a_family() {
        for name in [
            "host_capability_query",
            "host_time_monotonic_us",
            "host_input_poll",
            "host_pointer_lock",
            "host_surface_info",
            "host_gpu_create_mesh",
            "host_gpu_create_texture",
            "host_gpu_create_material",
            "host_gpu_destroy",
            "host_gpu_submit",
            "host_physics_move_character",
            "host_physics_raycast",
            "host_asset_request",
            "host_asset_poll",
            "host_world_fetch",
            "host_crypto_verify",
        ] {
            assert!(import_family(name).is_some(), "{name}");
        }
    }
}
