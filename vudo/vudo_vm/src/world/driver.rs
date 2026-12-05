//! The one world driver (RFC 0004 §2.5): the `vudo_world_v1` lifecycle loop
//! shared by `vudo run`, `vudo test`, `vudo serve` and mycelial-node.
//!
//! A [`WorldDriver`] owns one [`Sandbox`] running a world Spirit under the
//! `world.core.v1` export convention (`memory`, `init`, `tick`, `frame`,
//! mandatory `state_hash_ptr`). It drives the guest headless on a manual
//! clock, feeds scripted input, replays the guest's own `VCIL` kernel-input
//! log, and reads the committed state hash.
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

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use wasmtime::{ExternType, Val};

use super::capability::{CapState, Family};
use super::host::{Clock, InputEvent, ManualClock, Surface, WorldConfig, WorldHost};
use super::MODULE;
use crate::capability::{CapabilityGrant, CapabilityScope, CapabilitySet, CapabilityType};
use crate::host::{InMemoryCreditLedger, InMemoryStorage, MockNetworkBackend};
use crate::sandbox::{ResourceLimits, Sandbox, SandboxState};

/// Script file format tag accepted by [`WorldScript::from_json`].
pub const SCRIPT_FORMAT: &str = "vudo-world-script/1";

/// `VCIL` kernel-input log header size (spirit-runtime README).
pub const VCIL_HEADER: usize = 48;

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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Outcome {
    /// Committed world tick (`world_tick()`), if the guest exports it.
    pub tick: Option<u64>,
    /// Committed state hash (`state_hash_ptr()`).
    pub state_hash: [u8; 32],
    /// Fuel consumed since the driver was created.
    pub fuel: u64,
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

        let mut missing: Vec<MissingCapability> = Vec::new();
        for name in &info.world_imports {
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
        })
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
        Ok(r)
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
        let r = self.call_status("frame", args)?;
        self.frames_run += 1;
        Ok(r)
    }

    /// One authoritative tick (host-driven; `tick()` export).
    pub fn tick(&mut self) -> Result<StepReport, DriverError> {
        if !self.info.has("tick") {
            return Err(DriverError::NotAWorld("tick"));
        }
        self.call_status("tick", &[])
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
        let last = vcil_last_tick(log)?;
        for e in ["scratch_ptr", "set_replay", "world_tick", "tick"] {
            if !self.info.has(e) {
                return Err(DriverError::Input(format!(
                    "guest cannot replay a VCIL log: missing export {e}"
                )));
            }
        }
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
            if self.world_tick()?.unwrap_or(0) <= tick {
                return Err(DriverError::Input(format!(
                    "replay stalled at tick {tick} (log ends at {last})"
                )));
            }
        }
        self.outcome()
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

    /// A copy of the guest's `VCIL` log (`input_log_ptr/len`), if exported.
    pub fn input_log(&mut self) -> Result<Option<Vec<u8>>, DriverError> {
        if !self.info.has("input_log_ptr") || !self.info.has("input_log_len") {
            return Ok(None);
        }
        let p = self.call_i32("input_log_ptr", &[])?;
        let n = self.call_i32("input_log_len", &[])?;
        Ok(Some(self.read_memory(p, n as u32 as usize)?))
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
        Ok(Outcome {
            tick: self.world_tick()?,
            state_hash: self.state_hash()?,
            fuel: self.fuel,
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

/// Checks a `VCIL` header and returns the tick of its last record.
pub fn vcil_last_tick(log: &[u8]) -> Result<u64, DriverError> {
    let bad = |m: &str| DriverError::Input(format!("invalid VCIL log: {m}"));
    if log.len() < VCIL_HEADER || &log[0..4] != b"VCIL" {
        return Err(bad("missing VCIL magic"));
    }
    let version = u16::from_le_bytes([log[4], log[5]]);
    let record = usize::from(u16::from_le_bytes([log[6], log[7]]));
    let count = u32::from_le_bytes(log[8..12].try_into().unwrap()) as usize;
    if !(1..=2).contains(&version) {
        return Err(bad(&format!("unsupported version {version}")));
    }
    if record != 32 || log.len() != VCIL_HEADER + record * count {
        return Err(bad("length does not match record_size x record_count"));
    }
    if count == 0 {
        return Err(bad("no records"));
    }
    let at = VCIL_HEADER + record * (count - 1);
    Ok(u64::from_le_bytes(log[at..at + 8].try_into().unwrap()))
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
