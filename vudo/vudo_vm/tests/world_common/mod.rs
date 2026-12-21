//! Shared harness for the `vudo_world_v1` tests: the vendored ABI TOML
//! model, WAT guests generated from it, VM host instances, and the runner
//! for the shared fixtures (`fixtures.json`, vendored from univrs-dol).
//!
//! Ported from univrs-dol `worlds/host/native/src/abi.rs` and
//! `worlds/host/native/tests/common/mod.rs`. The fixture runner follows
//! `worlds/conformance/abi/README.md` step by step; only the host behind
//! it differs (the VUDO VM linker and `HostState`).

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::Value;
use vudo_vm::host::{InMemoryCreditLedger, InMemoryStorage, MockNetworkBackend};
use vudo_vm::linker::{create_linker, HostState};
use vudo_vm::world::{
    AssetSource, Clock, Decision, Family, InputEvent, ManualClock, Surface, WorldConfig, WorldHost,
    MODULE,
};
use vudo_vm::{CapabilityGrant, CapabilityScope, CapabilitySet};
use wasmtime::{Config, Engine, Instance, Linker, Memory, Module, Store, Val};

// ---------------------------------------------------------------------------
// Vendored ABI files
// ---------------------------------------------------------------------------

/// The world ABI file. univrs-dol owns it (`worlds/abi/vudo-world-v1.toml`);
/// vudo keeps one vendored copy, in the abi-conformance demo, whose
/// `vendor.lock.json` records its source and SHA-256 and whose runner fails
/// in CI when it drifts from univrs-dol main (`DEMOS_STRICT_DRIFT=1`).
/// Resync with `node demos/revendor.mjs abi-conformance`.
pub const ABI_TOML: &str =
    include_str!("../../../../demos/abi-conformance/vendor/vudo-world-v1.toml");

/// The shared fixtures (univrs-dol `worlds/conformance/abi/fixtures.json`),
/// vendored beside the ABI file.
pub const FIXTURES: &str = include_str!("../../../../demos/abi-conformance/vendor/fixtures.json");

/// The vendored copies' lock file (source paths and SHA-256).
pub const VENDOR_LOCK: &str = include_str!("../../../../demos/abi-conformance/vendor.lock.json");

/// The whole ABI file.
#[derive(Debug, Deserialize)]
pub struct AbiFile {
    /// `[legacy]`, the frozen `vudo` namespace.
    pub legacy: Legacy,
    /// `[world_v1]`.
    pub world_v1: WorldV1,
}

/// `[legacy]`.
#[derive(Debug, Deserialize)]
pub struct Legacy {
    pub module: String,
    pub count: usize,
    pub functions: Vec<LegacyFn>,
}

/// One `[[legacy.functions]]` entry.
#[derive(Debug, Deserialize)]
pub struct LegacyFn {
    pub name: String,
    pub params: Vec<String>,
    pub result: String,
}

/// `[world_v1]` and everything under it.
#[derive(Debug, Deserialize)]
pub struct WorldV1 {
    pub module: String,
    pub status: String,
    pub count: usize,
    pub families: Vec<FamilySpec>,
    pub capability_states: Vec<CapStateSpec>,
    pub validation: Vec<ValidationStep>,
    pub handles: HandleSpec,
    pub handle_families: Vec<HandleFamilySpec>,
    #[serde(rename = "async")]
    pub async_ops: AsyncSpec,
    pub limits: BTreeMap<String, u64>,
    pub records: Vec<RecordSpec>,
    pub functions: Vec<FnSpec>,
    pub status_codes: Vec<StatusSpec>,
}

#[derive(Debug, Deserialize)]
pub struct FamilySpec {
    pub name: String,
    pub query_name: String,
    pub version: u32,
    pub deniable: u32,
}

#[derive(Debug, Deserialize)]
pub struct CapStateSpec {
    pub code: u32,
    pub name: String,
    pub call_status: String,
}

#[derive(Debug, Deserialize)]
pub struct ValidationStep {
    pub step: u32,
    pub check: String,
    pub status: String,
}

#[derive(Debug, Deserialize)]
pub struct HandleSpec {
    pub width: u32,
    pub fields: Vec<String>,
    pub null: u32,
    pub max_generation: u32,
    pub max_index: u32,
}

#[derive(Debug, Deserialize)]
pub struct HandleFamilySpec {
    pub code: u32,
    pub name: String,
    pub family: String,
}

#[derive(Debug, Deserialize)]
pub struct AsyncSpec {
    pub states: Vec<String>,
    pub state_codes: Vec<u32>,
    pub transitions: Vec<String>,
    pub default_timeout_us: i64,
    pub timeout_status: String,
    pub cancel_flag: u16,
}

#[derive(Debug, Deserialize)]
pub struct RecordSpec {
    pub name: String,
    pub version: u16,
    pub size: usize,
    pub align: usize,
    pub variable: u32,
    pub direction: String,
    pub fields: Vec<String>,
}

/// One parsed record field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Field {
    pub name: String,
    pub ty: String,
    pub count: usize,
    pub offset: usize,
}

impl Field {
    /// Size and alignment of one element of this field's type.
    pub fn elem_size_align(&self) -> Option<(usize, usize)> {
        Some(match self.ty.as_str() {
            "u8" => (1, 1),
            "u16" => (2, 2),
            "u32" | "i32" | "f32" => (4, 4),
            "u64" | "i64" => (8, 8),
            "Header" => (8, 4),
            _ => return None,
        })
    }
}

impl RecordSpec {
    /// Parses the `name:type@offset` field strings.
    pub fn parsed_fields(&self) -> Result<Vec<Field>, String> {
        self.fields
            .iter()
            .map(|f| {
                let (name, rest) = f.split_once(':').ok_or(format!("{f}: no `:`"))?;
                let (ty, off) = rest.split_once('@').ok_or(format!("{f}: no `@`"))?;
                let (ty, count) = match ty.split_once('[') {
                    Some((t, n)) => {
                        let n = n.strip_suffix(']').ok_or(format!("{f}: bad array"))?;
                        (t, n.parse().map_err(|_| format!("{f}: bad count"))?)
                    }
                    None => (ty, 1),
                };
                Ok(Field {
                    name: name.to_string(),
                    ty: ty.to_string(),
                    count,
                    offset: off.parse().map_err(|_| format!("{f}: bad offset"))?,
                })
            })
            .collect()
    }

    /// Fields are in order, naturally aligned, gap-free, end at `size`, and
    /// every non-element record starts with a Header.
    pub fn check_layout(&self) -> Result<(), String> {
        let fields = self.parsed_fields()?;
        let mut end = 0;
        let mut max_align = 1;
        for f in &fields {
            let (size, align) = f
                .elem_size_align()
                .ok_or(format!("{}.{}: unknown type {}", self.name, f.name, f.ty))?;
            if f.offset != end {
                return Err(format!(
                    "{}.{} at {} but previous field ends at {end}",
                    self.name, f.name, f.offset
                ));
            }
            if f.offset % align != 0 {
                return Err(format!("{}.{} misaligned", self.name, f.name));
            }
            max_align = max_align.max(align);
            end = f.offset + size * f.count;
        }
        if end != self.size {
            return Err(format!(
                "{}: fields end at {end}, size {}",
                self.name, self.size
            ));
        }
        if !self.size.is_multiple_of(max_align)
            || self.align < max_align
            || !self.size.is_multiple_of(self.align)
        {
            return Err(format!("{}: size/align inconsistent", self.name));
        }
        let element = ["Header", "InputEvent", "RenderItem", "RenderLight"];
        if !element.contains(&self.name.as_str())
            && fields.first().map(|f| f.ty.as_str()) != Some("Header")
        {
            return Err(format!("{}: does not start with Header", self.name));
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
pub struct FnSpec {
    pub name: String,
    pub family: String,
    pub status: String,
    pub params: Vec<String>,
    pub result: String,
    pub param_names: Vec<String>,
    pub records_in: Vec<String>,
    pub records_out: Vec<String>,
    pub statuses: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct StatusSpec {
    pub code: i32,
    pub name: String,
}

impl WorldV1 {
    pub fn record(&self, name: &str) -> Option<&RecordSpec> {
        self.records.iter().find(|r| r.name == name)
    }

    pub fn function(&self, name: &str) -> Option<&FnSpec> {
        self.functions.iter().find(|f| f.name == name)
    }
}

/// The vendored ABI, parsed once.
pub fn abi() -> &'static AbiFile {
    static ABI: std::sync::OnceLock<AbiFile> = std::sync::OnceLock::new();
    ABI.get_or_init(|| toml::from_str(ABI_TOML).expect("abi/vudo-world-v1.toml parses"))
}

/// The `[world_v1]` namespace.
pub fn spec() -> &'static WorldV1 {
    &abi().world_v1
}

/// Parsed fixtures.
pub fn fixtures() -> Value {
    serde_json::from_str(FIXTURES).expect("abi/fixtures.json parses")
}

// ---------------------------------------------------------------------------
// Signature check (§20.1)
// ---------------------------------------------------------------------------

/// One registered import: (name, params, results) as wasm type names.
pub type Signature = (String, Vec<String>, Vec<String>);

/// Every function `linker` has in `module`, with the types Wasmtime reports.
pub fn registered_signatures(
    linker: &Linker<HostState>,
    store: &mut Store<HostState>,
    module: &str,
) -> Vec<Signature> {
    let externs: Vec<(String, wasmtime::Extern)> = linker
        .iter(&mut *store)
        .filter(|(m, _, _)| *m == module)
        .map(|(_, n, e)| (n.to_string(), e))
        .collect();
    externs
        .into_iter()
        .map(|(name, e)| {
            let ty = e.into_func().expect("only functions").ty(&*store);
            (
                name,
                ty.params().map(|p| p.to_string()).collect(),
                ty.results().map(|r| r.to_string()).collect(),
            )
        })
        .collect()
}

/// Compares registrations with TOML `(name, params, result)` triples.
/// Returns every mismatch: a differing signature, a TOML function that is
/// not registered, or a registered function the TOML does not declare.
pub fn diff_signatures(registered: &[Signature], toml: &[(&str, &[String], &str)]) -> Vec<String> {
    let mut problems = Vec::new();
    for (name, params, result) in toml {
        let want_results = vec![result.to_string()];
        match registered.iter().find(|(n, _, _)| n == name) {
            None => problems.push(format!("{name}: in TOML, not registered")),
            Some((_, p, r)) if p.as_slice() != *params || *r != want_results => {
                problems.push(format!(
                    "{name}: registered ({p:?}) -> {r:?}, TOML ({params:?}) -> {want_results:?}"
                ))
            }
            Some(_) => {}
        }
    }
    for (n, _, _) in registered {
        if !toml.iter().any(|(name, _, _)| name == n) {
            problems.push(format!("{n}: registered, not in TOML"));
        }
    }
    problems
}

/// [`diff_signatures`] against `[[world_v1.functions]]`.
pub fn diff_against_world_v1(registered: &[Signature]) -> Vec<String> {
    let toml: Vec<(&str, &[String], &str)> = spec()
        .functions
        .iter()
        .map(|f| (f.name.as_str(), f.params.as_slice(), f.result.as_str()))
        .collect();
    diff_signatures(registered, &toml)
}

// ---------------------------------------------------------------------------
// VM host instances
// ---------------------------------------------------------------------------

/// `(param ...) ` or nothing for an empty list.
pub fn param_clause(params: &[String]) -> String {
    if params.is_empty() {
        String::new()
    } else {
        format!("(param {}) ", params.join(" "))
    }
}

/// A WAT guest importing every `vudo_world_v1` function with its TOML
/// signature, re-exporting each as `call_<name>`, plus `extra` items.
pub fn guest_wat(with_memory: bool, extra: &str) -> String {
    let pages = fixtures()["memory_pages"].as_u64().expect("memory_pages");
    let mut wat = String::from("(module\n");
    for f in &spec().functions {
        let params = param_clause(&f.params);
        wat += &format!(
            "  (import \"{MODULE}\" \"{0}\" (func ${0} {params}(result {1})))\n",
            f.name, f.result
        );
    }
    if with_memory {
        wat += &format!("  (memory (export \"memory\") {pages})\n");
    }
    for f in &spec().functions {
        let params = param_clause(&f.params);
        let gets: String = (0..f.params.len())
            .map(|i| format!("local.get {i} "))
            .collect();
        wat += &format!(
            "  (func (export \"call_{0}\") {params}(result {1}) {gets}call ${0})\n",
            f.name, f.result
        );
    }
    wat += extra;
    wat += ")\n";
    wat
}

/// The engine configuration the VM sandbox uses (fuel metering on).
pub fn engine() -> Engine {
    let mut config = Config::new();
    config.consume_fuel(true);
    Engine::new(&config).expect("engine")
}

/// Shared engine and the VM's real linker (legacy + world imports).
pub fn engine_and_linker() -> (Engine, Linker<HostState>) {
    let engine = engine();
    let linker = create_linker(&engine);
    (engine, linker)
}

fn grant(id: u64, family: Family) -> CapabilityGrant {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs();
    CapabilityGrant::new(
        id,
        family.capability_type().expect("deniable family"),
        CapabilityScope::Global,
        [0u8; 32],
        [1u8; 32],
        now,
        None,
        [0u8; 64],
    )
}

/// Sets `family`'s policy decision through the VM's capability machinery:
/// Granted adds a valid grant, Denied revokes every grant (adding a revoked
/// one if there were none), Undecided removes every grant. Callers only
/// run this between guest calls (the §11.3 boundary).
pub fn set_policy(caps: &mut CapabilitySet, family: Family, decision: Decision) {
    let Some(ty) = family.capability_type() else {
        return;
    };
    let next_id = caps.grants.values().map(Vec::len).sum::<usize>() as u64 + 1;
    match decision {
        Decision::Granted => {
            caps.grants.remove(&ty);
            caps.add_grant(grant(next_id, family));
        }
        Decision::Denied => {
            let grants = caps.grants.entry(ty).or_default();
            if grants.is_empty() {
                grants.push(grant(next_id, family));
            }
            grants.iter_mut().for_each(|g| g.revoke());
        }
        Decision::Undecided => {
            caps.grants.remove(&ty);
        }
    }
}

/// A capability set with `default` for every world family.
pub fn policy(default: Decision) -> CapabilitySet {
    let mut caps = CapabilitySet::new();
    for f in Family::ALL {
        set_policy(&mut caps, f, default);
    }
    caps
}

/// A VM `HostState` with in-memory backends, `caps`, and a world `config`.
pub fn host_state(caps: CapabilitySet, config: WorldConfig) -> HostState {
    let mut st = HostState::new(
        Arc::new(InMemoryStorage::new()),
        Arc::new(InMemoryCreditLedger::new()),
        Arc::new(MockNetworkBackend::new()),
        caps,
        Duration::from_secs(30),
        [1u8; 32],
    );
    st.world = WorldHost::new(config);
    st
}

/// One guest instance on the VM host.
pub struct Run {
    pub store: Store<HostState>,
    pub instance: Instance,
    pub memory: Option<Memory>,
    pub clock: ManualClock,
}

/// Fixture host configuration (mirrors `host_config` in fixtures.json).
pub fn fixture_config() -> (WorldConfig, ManualClock) {
    let (clock, handle) = Clock::manual();
    let config = WorldConfig {
        surface: Surface {
            width_px: 1280,
            height_px: 720,
            scale_milli: 1000,
            refresh_mhz: 60_000,
        },
        clock,
        asset_latency_polls: 1,
        asset_timeout_us: 5_000_000,
        ..WorldConfig::default()
    };
    (config, handle)
}

impl Run {
    /// Instantiates `wat` with `caps` and `config` on a fresh engine.
    pub fn new(wat: &str, caps: CapabilitySet, config: WorldConfig, clock: ManualClock) -> Run {
        let (engine, linker) = engine_and_linker();
        Self::with(&engine, &linker, wat, caps, config, clock)
    }

    /// Instantiates on an existing engine/linker.
    pub fn with(
        engine: &Engine,
        linker: &Linker<HostState>,
        wat: &str,
        caps: CapabilitySet,
        config: WorldConfig,
        clock: ManualClock,
    ) -> Run {
        let module = Module::new(engine, wat).expect("guest compiles");
        let mut store = Store::new(engine, host_state(caps, config));
        store.set_fuel(u64::MAX / 2).expect("fuel");
        let instance = linker.instantiate(&mut store, &module).expect("links");
        let memory = instance.get_memory(&mut store, "memory");
        Run {
            store,
            instance,
            memory,
            clock,
        }
    }

    /// A default guest with every import, granted policy, fixture config.
    pub fn granted() -> Run {
        let (config, clock) = fixture_config();
        Run::new(
            &guest_wat(true, ""),
            policy(Decision::Granted),
            config,
            clock,
        )
    }

    /// Changes one family's policy between guest calls.
    pub fn set_policy(&mut self, family: Family, decision: Decision) {
        set_policy(&mut self.store.data_mut().capabilities, family, decision);
    }

    /// Calls `call_<name>` with i32 args; returns the result widened to i64.
    pub fn call(&mut self, name: &str, args: &[i32]) -> i64 {
        let f = self
            .instance
            .get_func(&mut self.store, &format!("call_{name}"))
            .unwrap_or_else(|| panic!("no export call_{name}"));
        let params: Vec<Val> = args.iter().map(|a| Val::I32(*a)).collect();
        let mut out = [Val::I32(0)];
        f.call(&mut self.store, &params, &mut out)
            .expect("call traps");
        match out[0] {
            Val::I32(v) => i64::from(v),
            Val::I64(v) => v,
            ref v => panic!("unexpected result {v:?}"),
        }
    }

    /// Guest memory bytes.
    pub fn mem(&self) -> &[u8] {
        self.memory.expect("memory").data(&self.store)
    }

    /// Writes bytes into guest memory.
    pub fn write(&mut self, at: usize, bytes: &[u8]) {
        let m = self.memory.expect("memory");
        m.data_mut(&mut self.store)[at..at + bytes.len()].copy_from_slice(bytes);
    }

    /// Reads a u32.
    pub fn u32(&self, at: usize) -> u32 {
        u32::from_le_bytes(self.mem()[at..at + 4].try_into().unwrap())
    }

    /// Writes a record header.
    pub fn header(&mut self, at: usize, version: u16, flags: u16, size: u32) {
        let mut b = Vec::new();
        b.extend_from_slice(&version.to_le_bytes());
        b.extend_from_slice(&flags.to_le_bytes());
        b.extend_from_slice(&size.to_le_bytes());
        self.write(at, &b);
    }

    /// The world state of this instance.
    pub fn world(&self) -> &WorldHost {
        &self.store.data().world
    }

    /// Mutable world state (embedder side, between calls).
    pub fn world_mut(&mut self) -> &mut WorldHost {
        &mut self.store.data_mut().world
    }
}

// ---------------------------------------------------------------------------
// Fixture runner (worlds/conformance/abi/README.md)
// ---------------------------------------------------------------------------

pub fn unhex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2), "odd hex {s}");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
        .collect()
}

fn hash32(s: &str) -> [u8; 32] {
    unhex(s).try_into().expect("32-byte hex")
}

/// Resolves a fixture number or `"u32@OFFSET"` reference.
fn resolve(run: &Run, v: &Value) -> i64 {
    match v {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_u64().map(|u| u as i64))
            .expect("integer"),
        Value::String(s) => {
            let at: usize = s.strip_prefix("u32@").expect("u32@N").parse().unwrap();
            i64::from(run.u32(at))
        }
        other => panic!("bad value {other}"),
    }
}

/// Encodes one typed memory entry (`{"at": N, "<kind>": [...]}`).
fn encode_entry(run: &Run, e: &Value) -> (usize, Vec<u8>) {
    let at = e["at"].as_u64().expect("at") as usize;
    let obj = e.as_object().unwrap();
    let (kind, vals) = obj
        .iter()
        .find(|(k, _)| *k != "at")
        .expect("one value kind");
    if kind == "hex" {
        return (at, unhex(vals.as_str().unwrap()));
    }
    let vals = vals.as_array().expect("array");
    let mut out = Vec::new();
    match kind.as_str() {
        "header" => {
            out.extend_from_slice(&(resolve(run, &vals[0]) as u16).to_le_bytes());
            out.extend_from_slice(&(resolve(run, &vals[1]) as u16).to_le_bytes());
            out.extend_from_slice(&(resolve(run, &vals[2]) as u32).to_le_bytes());
        }
        "f32" => {
            for v in vals {
                out.extend_from_slice(&(v.as_f64().unwrap() as f32).to_le_bytes());
            }
        }
        k => {
            for v in vals {
                let x = resolve(run, v);
                match k {
                    "u8" => out.push(x as u8),
                    "u16" => out.extend_from_slice(&(x as u16).to_le_bytes()),
                    "u32" | "i32" => out.extend_from_slice(&(x as u32).to_le_bytes()),
                    "u64" | "i64" => out.extend_from_slice(&x.to_le_bytes()),
                    _ => panic!("unknown kind {k}"),
                }
            }
        }
    }
    (at, out)
}

fn decision(s: &str) -> Decision {
    match s {
        "granted" => Decision::Granted,
        "denied" => Decision::Denied,
        "undecided" => Decision::Undecided,
        _ => panic!("bad decision {s}"),
    }
}

/// Builds a VM host instance for a fixture case's `setup`.
pub fn setup_case(case: &Value) -> Run {
    let setup = &case["setup"];
    let (mut config, clock) = fixture_config();
    if let Some(n) = setup["asset_latency_polls"].as_u64() {
        config.asset_latency_polls = n as u32;
    }
    if let Some(n) = setup["input_queue_cap"].as_u64() {
        config.input_queue_cap = n as usize;
    }
    let mut caps = policy(
        setup["policy_default"]
            .as_str()
            .map(decision)
            .unwrap_or(Decision::Granted),
    );
    if let Some(p) = setup["policy"].as_object() {
        for (fam, d) in p {
            set_policy(
                &mut caps,
                Family::from_name(fam).expect("family"),
                decision(d.as_str().unwrap()),
            );
        }
    }
    for fam in setup["unavailable"].as_array().into_iter().flatten() {
        config
            .unavailable
            .insert(Family::from_name(fam.as_str().unwrap()).expect("family"));
    }
    let mut run = Run::new(&guest_wat(true, ""), caps, config, clock);
    let w = run.world_mut();
    for a in setup["assets"].as_array().into_iter().flatten() {
        w.insert_asset(&unhex(a.as_str().unwrap()));
    }
    for h in setup["stalled_assets"].as_array().into_iter().flatten() {
        w.insert_asset_raw(hash32(h.as_str().unwrap()), AssetSource::Stalled);
    }
    for r in setup["raw_assets"].as_array().into_iter().flatten() {
        w.insert_asset_raw(
            hash32(r["hash"].as_str().unwrap()),
            AssetSource::Bytes(unhex(r["hex"].as_str().unwrap())),
        );
    }
    for wd in setup["worlds"].as_array().into_iter().flatten() {
        w.insert_world(
            hash32(wd["id"].as_str().unwrap()),
            unhex(wd["hex"].as_str().unwrap()),
        );
    }
    for e in setup["input"].as_array().into_iter().flatten() {
        let v: Vec<i64> = e
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_i64().unwrap())
            .collect();
        w.push_input(InputEvent {
            kind: v[0] as u16,
            modifiers: v[1] as u16,
            code: v[2] as u32,
            x: v[3] as i32,
            y: v[4] as i32,
        });
    }
    run
}

/// Runs one fixture case on the VM host. `Err` describes the first mismatch.
pub fn run_case(case: &Value) -> Result<(), String> {
    let id = case["id"].as_str().unwrap_or("?");
    let mut run = setup_case(case);
    for (i, step) in case["steps"].as_array().expect("steps").iter().enumerate() {
        if let Some(us) = step["advance_us"].as_i64() {
            run.clock.advance_us(us);
            continue;
        }
        for e in step["write"].as_array().into_iter().flatten() {
            let (at, bytes) = encode_entry(&run, e);
            run.write(at, &bytes);
        }
        let name = step["call"].as_str().expect("call");
        let args: Vec<i32> = step["args"]
            .as_array()
            .expect("args")
            .iter()
            .map(|a| resolve(&run, a) as i32)
            .collect();
        let before = run.mem().to_vec();
        let got = run.call(name, &args);
        let want = step["status"].as_i64().expect("status");
        if got != want {
            return Err(format!(
                "{id} step {i} {name}{args:?}: status {got}, want {want}"
            ));
        }
        if step["no_write"].as_bool() == Some(true) && run.mem() != before.as_slice() {
            let at = before
                .iter()
                .zip(run.mem())
                .position(|(a, b)| a != b)
                .unwrap();
            return Err(format!("{id} step {i}: wrote guest memory at {at}"));
        }
        for e in step["expect"].as_array().into_iter().flatten() {
            let (at, bytes) = encode_entry(&run, e);
            let actual = &run.mem()[at..at + bytes.len()];
            if actual != bytes.as_slice() {
                return Err(format!(
                    "{id} step {i}: memory at {at} = {actual:?}, want {bytes:?}"
                ));
            }
        }
    }
    Ok(())
}

/// Runs every fixture for §21.4 `item`; panics listing all failures.
/// Returns how many cases ran.
pub fn run_item(item: u64) -> usize {
    let fx = fixtures();
    let cases: Vec<&Value> = fx["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["item"].as_u64() == Some(item))
        .collect();
    assert!(!cases.is_empty(), "no fixtures for item {item}");
    let failures: Vec<String> = cases.iter().filter_map(|c| run_case(c).err()).collect();
    assert!(
        failures.is_empty(),
        "fixture failures:\n{}",
        failures.join("\n")
    );
    cases.len()
}
