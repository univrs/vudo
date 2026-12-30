//! Signed run records (roadmap V5).
//!
//! A record is a hashed [`RunCore`] inside a signed [`RunRecord`] envelope.
//! The core holds what makes a run reproducible: schema version; DOL source,
//! module and ABI hashes; compiler version and VM commit; seed, parameters
//! and the VCIL log; checkpoint state hashes, recorded events and
//! observables; and `checked_by`. The envelope holds the signer, host node,
//! wall-clock time and replay attestations, so two nodes that replay one run
//! produce identical cores.
//!
//! The core's content address is the SHA-256 of its canonical JSON: fields
//! in declaration order, integers and lowercase hex only, maps sorted. A
//! published core can never gain a field, so every field the roadmap names
//! is present from schema 1, empty or `unspecified` until its step lands
//! (observable units with L7, `checked_by` results with C2 and C3).
//!
//! The one exception is [`RunCore::fork`] (roadmap V6): a branch of a run
//! names the parent core, tick and state hash it left from. The field is
//! left out of the canonical JSON when it is empty, so a core that is not a
//! fork serializes, and hashes, exactly as before V6.

use std::collections::BTreeMap;

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::capability::Family;
use super::driver::{
    local_grants, DriverConfig, DriverError, Outcome, WorldDriver, WorldModuleInfo, EVENT_BIT,
    VCIL_HEADER,
};
use super::MODULE;

/// The core's schema tag. A new tag is a new schema; old cores keep theirs.
pub const CORE_SCHEMA: &str = "vudo.run.core/1";
/// The tag of a core that carries any field added after `/1`: today
/// `capabilities` (RFC 0008 §9) and `segment` (RFC 0010 §3.4). A core that sets none of them stays `/1`, byte for byte, so its
/// address does not change, and a host that knows only `/1` refuses a `/2`
/// core by its tag.
pub const CORE_SCHEMA_V2: &str = "vudo.run.core/2";
/// The envelope's format tag.
pub const RECORD_FORMAT: &str = "vudo.run.record/1";

/// The world ABI file this VM implements, vendored from univrs-dol (the
/// abi-conformance demo's drift check keeps it equal to dol main).
const ABI_TOML: &[u8] =
    include_bytes!("../../../../demos/abi-conformance/vendor/vudo-world-v1.toml");

const SIGN_DOMAIN: &[u8] = b"vudo.run.record/1\0";
const ATTEST_DOMAIN: &[u8] = b"vudo.run.attest/1\0";

/// Why a record could not be made, verified or replayed.
#[derive(Debug, thiserror::Error)]
pub enum RecordError {
    /// The record names a VM commit other than the running VM's. Checked
    /// before anything is instantiated.
    #[error("record was made on VM {recorded}, this VM is {running}")]
    VmMismatch { recorded: String, running: String },
    /// The module given for replay is not the recorded one.
    #[error("module sha256 {actual} is not the recorded {recorded}")]
    ModuleMismatch { recorded: String, actual: String },
    /// The record's world ABI is not the one this VM implements.
    #[error("record ABI {recorded} is not this VM's {running}")]
    AbiMismatch { recorded: String, running: String },
    /// A replayed state hash differs from the recorded checkpoint.
    #[error("checkpoint at tick {tick}: recorded {recorded}, replay gave {actual}")]
    Checkpoint {
        tick: u64,
        recorded: String,
        actual: String,
    },
    /// The replay's events differ from the recorded ones.
    #[error("replayed events differ from the record")]
    Events,
    /// The run could not be replayed (also: a world without replay exports).
    #[error("replay: {0}")]
    Replay(#[from] DriverError),
    /// Malformed record or inputs.
    #[error("invalid record: {0}")]
    Invalid(String),
    /// A signature or the core address does not verify.
    #[error("verification failed: {0}")]
    Signature(String),
}

/// The world ABI a run used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AbiRef {
    /// The import module (`vudo_world_v1`).
    pub module: String,
    /// SHA-256 of the ABI file (`vudo-world-v1.toml`), lowercase hex.
    pub toml_sha256: String,
}

/// A committed state hash at a tick.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Checkpoint {
    pub tick: u64,
    /// Lowercase hex, 64 characters.
    pub state_hash: String,
}

/// One event from the run's VCIL v3 log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordedEvent {
    pub tick: u64,
    pub kind: u16,
    pub aux: u16,
    pub subject: u32,
    pub value: [i32; 3],
}

/// An observable the run reports, with its unit and precision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observable {
    pub name: String,
    /// `unspecified` until L7 gives DOL units.
    pub unit: String,
    /// `unspecified` until L7.
    pub precision: String,
}

/// One checking backend and its result (Lean, SMT, simulation).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckResult {
    pub backend: String,
    pub result: String,
}

/// Where a branch leaves its parent run (roadmap V6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForkPoint {
    /// The parent core's content address, lowercase hex.
    pub parent_core_sha256: String,
    /// The parent checkpoint tick the branch starts from.
    pub tick: u64,
    /// The parent's state hash at that tick, lowercase hex.
    pub state_hash: String,
    /// The branch id the host gave the fork.
    pub branch: String,
}

/// What a host supplies to fork a run.
#[derive(Debug, Clone)]
pub struct ForkSpec {
    /// A tick the parent checkpointed. The fork replays the parent to here.
    pub at_tick: u64,
    /// The branch's own VCIL input records (32 bytes each), every one after
    /// `at_tick`, in tick order. Event records are the world's to make.
    pub tail: Vec<u8>,
    pub branch: String,
}

/// Where a segment of a longer run starts (RFC 0010 §3.4): the end of the
/// previous segment. The snapshot it restores travels beside the core, named
/// here by its SHA-256 (Ardeshir, 2026-12-26), so a core stays small and a
/// node may keep or drop snapshots on its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SegmentStart {
    /// The previous segment's core address, lowercase hex.
    pub previous_core_sha256: String,
    /// The tick the segment starts after: the previous segment's last tick.
    pub tick: u64,
    /// The state hash at that tick, lowercase hex: the previous segment's
    /// last checkpoint, and the restored snapshot's.
    pub state_hash: String,
    /// SHA-256 of the snapshot bytes the segment restores, lowercase hex.
    pub snapshot_sha256: String,
}

/// One segment of a recorded run: its core, and for every segment but the
/// first the snapshot it starts from.
///
/// Sound after a cut (RFC 0010): a segment's events may play notes (0x8103)
/// on an envelope (0x8101) or voice (0x8102) defined before its start. A host
/// that plays a segment alone carries over, for each envelope and voice id,
/// the last definition recorded in the earlier segments; the world and its
/// hashes are unchanged. `tests/world_segments_principle_two.rs` checks it
/// with an offline render.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub core: RunCore,
    pub snapshot: Option<Vec<u8>>,
}

/// The hashed core of a run record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunCore {
    /// [`CORE_SCHEMA`].
    pub schema: String,
    /// SHA-256 of the DOL source, if the world was compiled from DOL.
    pub dol_source_sha256: Option<String>,
    /// SHA-256 of the wasm module.
    pub module_sha256: String,
    pub abi: AbiRef,
    /// The DOL compiler the host was built with (`vudo version --full`).
    pub compiler: String,
    /// The VM commit (`vudo version --full`).
    pub vm_commit: String,
    /// The world's seed, as the manifest states it.
    pub seed: Option<String>,
    /// Run parameters that are not in the module (sorted by key).
    pub parameters: BTreeMap<String, String>,
    /// Ticks between checkpoints; the last tick is always a checkpoint.
    pub checkpoint_every: u64,
    /// The VCIL log, lowercase hex.
    pub vcil_log: String,
    pub checkpoints: Vec<Checkpoint>,
    pub events: Vec<RecordedEvent>,
    pub observables: Vec<Observable>,
    pub checked_by: Vec<CheckResult>,
    /// Set only on a branch of another run (V6); absent from the JSON
    /// otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork: Option<ForkPoint>,
    /// The families the module's `dol.capabilities.v1` manifest left
    /// granted (RFC 0008 §9), as sorted ABI names (`world.time.v1`);
    /// absent for a module without one. A replay or fork runs with exactly
    /// this grant, so it meets the same refusals. Makes the core `/2`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    /// Set only on a segment after the first of a longer run (RFC 0010
    /// §3.4); absent from the JSON otherwise. Makes the core `/2`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment: Option<SegmentStart>,
}

/// What a host supplies to record a run.
#[derive(Debug, Clone)]
pub struct RunInputs {
    /// The DOL source the module was compiled from, if any.
    pub dol_source: Option<Vec<u8>>,
    pub compiler: String,
    pub vm_commit: String,
    pub seed: Option<String>,
    pub parameters: BTreeMap<String, String>,
    pub checkpoint_every: u64,
}

impl RunCore {
    /// Records a finished run: replays its own VCIL log on a fresh driver,
    /// taking a checkpoint every `checkpoint_every` ticks and at the last
    /// tick. The replay must end where the live run did, so a run that does
    /// not replay never gets a record.
    pub fn from_run(
        wasm: &[u8],
        log: &[u8],
        live: &Outcome,
        inputs: &RunInputs,
        config: DriverConfig,
    ) -> Result<Self, RecordError> {
        Self::record(
            wasm,
            log,
            None,
            (live.tick, live.state_hash),
            inputs,
            config,
        )
    }

    /// Records `log` on a fresh driver: from `init`, or from `start`'s
    /// snapshot, whose state hash must be the start's. Checkpoints every
    /// `checkpoint_every` ticks and at the last; the replay must end at
    /// `end` (tick and state hash).
    fn record(
        wasm: &[u8],
        log: &[u8],
        start: Option<(&[u8], SegmentStart)>,
        end: (Option<u64>, [u8; 32]),
        inputs: &RunInputs,
        config: DriverConfig,
    ) -> Result<Self, RecordError> {
        if inputs.checkpoint_every == 0 {
            return Err(RecordError::Invalid(
                "checkpoint_every must be at least 1".into(),
            ));
        }
        let every = inputs.checkpoint_every;
        let mut checkpoints = Vec::new();
        let mut driver = WorldDriver::new(wasm, config)?;
        if let Some((snapshot, s)) = &start {
            restore_checked(&mut driver, snapshot, s)?;
        }
        let out = driver.replay_vcil_each(log, |d, tick| {
            if tick.is_multiple_of(every) {
                checkpoints.push(Checkpoint {
                    tick,
                    state_hash: hex(&d.state_hash()?),
                });
            }
            Ok(())
        })?;
        if out.tick != end.0 || out.state_hash != end.1 {
            return Err(RecordError::Replay(DriverError::Input(format!(
                "replaying the run's own log ends at tick {:?} hash {}, the run ended at {:?} {}",
                out.tick,
                out.state_hash_hex(),
                end.0,
                hex(&end.1)
            ))));
        }
        let last = out.tick.unwrap_or(0);
        if checkpoints.last().map(|c| c.tick) != Some(last) {
            checkpoints.push(Checkpoint {
                tick: last,
                state_hash: out.state_hash_hex(),
            });
        }
        let capabilities = driver.norm_grant();
        let mut core = Self {
            schema: String::new(),
            dol_source_sha256: inputs.dol_source.as_deref().map(sha256_hex),
            module_sha256: sha256_hex(wasm),
            abi: running_abi(),
            compiler: inputs.compiler.clone(),
            vm_commit: inputs.vm_commit.clone(),
            seed: inputs.seed.clone(),
            parameters: inputs.parameters.clone(),
            checkpoint_every: every,
            vcil_log: hex(log),
            checkpoints,
            events: out
                .events
                .iter()
                .map(|e| RecordedEvent {
                    tick: e.tick,
                    kind: e.kind,
                    aux: e.aux,
                    subject: e.subject,
                    value: e.value,
                })
                .collect(),
            observables: Vec::new(),
            checked_by: Vec::new(),
            fork: None,
            capabilities,
            segment: start.map(|(_, s)| s),
        };
        core.schema = core.schema_for().into();
        Ok(core)
    }

    /// The schema tag this core's fields call for: `/2` when it carries a
    /// field added after `/1`, else `/1`.
    pub fn schema_for(&self) -> &'static str {
        if self.capabilities.is_some() || self.segment.is_some() {
            CORE_SCHEMA_V2
        } else {
            CORE_SCHEMA
        }
    }

    /// The canonical JSON the content address is computed over.
    pub fn to_canonical_json(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("a RunCore always serializes")
    }

    /// Parses a core; unknown fields and other schemas are refused.
    pub fn from_json(bytes: &[u8]) -> Result<Self, RecordError> {
        let core: Self =
            serde_json::from_slice(bytes).map_err(|e| RecordError::Invalid(e.to_string()))?;
        if core.schema != CORE_SCHEMA && core.schema != CORE_SCHEMA_V2 {
            return Err(RecordError::Invalid(format!(
                "unknown core schema {}",
                core.schema
            )));
        }
        if core.schema != core.schema_for() {
            return Err(RecordError::Invalid(format!(
                "a {} core must be tagged {}",
                core.schema,
                core.schema_for()
            )));
        }
        Ok(core)
    }

    /// SHA-256 of [`RunCore::to_canonical_json`]: the record's address.
    pub fn content_hash(&self) -> [u8; 32] {
        Sha256::digest(self.to_canonical_json()).into()
    }
}

/// Replays a recorded run and checks every checkpoint hash and the events.
/// A record from another VM commit, another module or another ABI is
/// refused before the module is instantiated.
pub fn replay_record(
    wasm: &[u8],
    core: &RunCore,
    config: DriverConfig,
    running_vm_commit: &str,
) -> Result<Outcome, RecordError> {
    check_runnable(wasm, core, running_vm_commit)?;
    if core.segment.is_some() {
        return Err(RecordError::Invalid(
            "a later segment starts from a snapshot: replay it with replay_segment".into(),
        ));
    }
    let log = unhex(&core.vcil_log)?;
    let mut expected: BTreeMap<u64, &str> = core
        .checkpoints
        .iter()
        .map(|c| (c.tick, c.state_hash.as_str()))
        .collect();
    // A branch also replays to the hash it says it left its parent at.
    if let Some(f) = &core.fork {
        match expected.get(&f.tick) {
            Some(h) if *h != f.state_hash => {
                return Err(RecordError::Checkpoint {
                    tick: f.tick,
                    recorded: f.state_hash.clone(),
                    actual: (*h).to_string(),
                })
            }
            _ => {
                expected.insert(f.tick, f.state_hash.as_str());
            }
        }
    }
    let config = with_recorded_grant(wasm, config, core)?;
    replay_checked(wasm, core, &log, None, &expected, config)
}

/// `config` with exactly the world-family grant `core` recorded (RFC 0008
/// §9): a replay or fork meets the run's refusals, whatever the replaying
/// host would grant. A module with a manifest needs a recorded grant, and
/// a recorded grant needs a module with a manifest.
fn with_recorded_grant(
    wasm: &[u8],
    mut config: DriverConfig,
    core: &RunCore,
) -> Result<DriverConfig, RecordError> {
    let manifest = WorldModuleInfo::inspect(wasm)?.manifest.is_some();
    let names =
        match (&core.capabilities, manifest) {
            (None, false) => return Ok(config),
            (Some(names), true) => names,
            (None, true) => return Err(RecordError::Invalid(
                "the module carries a dol.capabilities.v1 manifest, but the record has no grant"
                    .into(),
            )),
            (Some(_), false) => return Err(RecordError::Invalid(
                "the record has a grant, but the module carries no dol.capabilities.v1 manifest"
                    .into(),
            )),
        };
    let mut types = Vec::new();
    for name in names {
        let ty = Family::from_name(name)
            .filter(|f| name.ends_with(".v1") && *f != Family::Core)
            .and_then(Family::capability_type)
            .ok_or_else(|| RecordError::Invalid(format!("unknown granted family {name}")))?;
        types.push(ty);
    }
    for f in Family::ALL {
        if let Some(ty) = f.capability_type() {
            config.capabilities.grants.remove(&ty);
        }
    }
    for (ty, grants) in local_grants(&types).grants {
        config
            .capabilities
            .grants
            .entry(ty)
            .or_default()
            .extend(grants);
    }
    Ok(config)
}

/// Refuses a record from another VM commit, module or ABI before anything
/// is instantiated.
fn check_runnable(wasm: &[u8], core: &RunCore, running_vm_commit: &str) -> Result<(), RecordError> {
    if core.vm_commit != running_vm_commit {
        return Err(RecordError::VmMismatch {
            recorded: core.vm_commit.clone(),
            running: running_vm_commit.into(),
        });
    }
    let actual = sha256_hex(wasm);
    if actual != core.module_sha256 {
        return Err(RecordError::ModuleMismatch {
            recorded: core.module_sha256.clone(),
            actual,
        });
    }
    let abi = running_abi();
    if core.abi != abi {
        return Err(RecordError::AbiMismatch {
            recorded: format!("{} {}", core.abi.module, core.abi.toml_sha256),
            running: format!("{} {}", abi.module, abi.toml_sha256),
        });
    }
    Ok(())
}

/// Replays `log`, checking the state hash at every tick in `expected` and
/// then the events.
fn replay_checked(
    wasm: &[u8],
    core: &RunCore,
    log: &[u8],
    start: Option<(&[u8], &SegmentStart)>,
    expected: &BTreeMap<u64, &str>,
    config: DriverConfig,
) -> Result<Outcome, RecordError> {
    let mut seen = 0usize;
    let mut mismatch = None;
    let mut driver = WorldDriver::new(wasm, config)?;
    if let Some((snapshot, s)) = start {
        restore_checked(&mut driver, snapshot, s)?;
    }
    let result = driver.replay_vcil_each(log, |d, tick| {
        if let Some(want) = expected.get(&tick) {
            seen += 1;
            let got = hex(&d.state_hash()?);
            if got != *want {
                mismatch = Some(RecordError::Checkpoint {
                    tick,
                    recorded: (*want).to_string(),
                    actual: got,
                });
                return Err(DriverError::Input(format!(
                    "checkpoint mismatch at tick {tick}"
                )));
            }
        }
        Ok(())
    });
    if let Some(m) = mismatch {
        return Err(m);
    }
    let out = result?;
    if seen != expected.len() {
        let missed = expected
            .keys()
            .copied()
            .find(|t| *t > out.tick.unwrap_or(0))
            .unwrap_or(0);
        return Err(RecordError::Checkpoint {
            tick: missed,
            recorded: expected.get(&missed).unwrap_or(&"").to_string(),
            actual: "never reached".into(),
        });
    }
    let events: Vec<RecordedEvent> = out
        .events
        .iter()
        .map(|e| RecordedEvent {
            tick: e.tick,
            kind: e.kind,
            aux: e.aux,
            subject: e.subject,
            value: e.value,
        })
        .collect();
    if events != core.events {
        return Err(RecordError::Events);
    }
    Ok(out)
}

/// Forks a recorded run (roadmap V6): replays the parent's VCIL log to
/// `spec.at_tick`, where the state hash must equal the parent's checkpoint,
/// then runs `spec.tail` on branch `spec.branch`. The child is recorded like
/// any run (its own log is replayed and checkpointed) and names its parent.
pub fn fork_run(
    wasm: &[u8],
    parent: &RunCore,
    spec: &ForkSpec,
    inputs: &RunInputs,
    config: DriverConfig,
    running_vm_commit: &str,
) -> Result<RunCore, RecordError> {
    check_runnable(wasm, parent, running_vm_commit)?;
    if parent.segment.is_some() {
        return Err(RecordError::Invalid(
            "forking from a later segment is not supported yet".into(),
        ));
    }
    let config = with_recorded_grant(wasm, config, parent)?;
    let at = spec.at_tick;
    let Some(start) = parent.checkpoints.iter().find(|c| c.tick == at) else {
        return Err(RecordError::Invalid(format!(
            "tick {at} is not one of the parent's checkpoints"
        )));
    };
    if spec.tail.is_empty() || !spec.tail.len().is_multiple_of(VCIL_RECORD) {
        return Err(RecordError::Invalid(
            "the tail must be whole 32-byte VCIL records".into(),
        ));
    }
    let mut last = at;
    for r in spec.tail.as_chunks::<VCIL_RECORD>().0 {
        let (tick, kind) = (record_tick(r), record_kind(r));
        if tick <= at || tick < last {
            return Err(RecordError::Invalid(format!(
                "tail record at tick {tick}: the tail starts after tick {at}, in tick order"
            )));
        }
        if kind & EVENT_BIT != 0 {
            return Err(RecordError::Invalid(format!(
                "tail record at tick {tick} is an event; a tail holds inputs only"
            )));
        }
        last = tick;
    }
    let parent_log = unhex(&parent.vcil_log)?;
    let (header, records) = split_log(&parent_log)?;
    let mut draft = header.to_vec();
    draft.extend(records.iter().filter(|r| record_tick(*r) <= at).flatten());
    draft.extend_from_slice(&spec.tail);
    set_record_count(&mut draft);
    let mut at_hash = None;
    let mut driver = WorldDriver::new(wasm, config.clone())?;
    let out = driver.replay_vcil_unchecked_each(&draft, |d, tick| {
        if tick == at {
            at_hash = Some(hex(&d.state_hash()?));
        }
        Ok(())
    })?;
    if at_hash.as_deref() != Some(start.state_hash.as_str()) {
        return Err(RecordError::Checkpoint {
            tick: at,
            recorded: start.state_hash.clone(),
            actual: at_hash.unwrap_or_else(|| "never reached".into()),
        });
    }
    let Some(child_log) = driver.input_log()? else {
        return Err(RecordError::Replay(DriverError::Input(
            "world has no input log to record a branch from".into(),
        )));
    };
    let mut core = RunCore::from_run(wasm, &child_log, &out, inputs, config)?;
    core.fork = Some(ForkPoint {
        parent_core_sha256: hex(&parent.content_hash()),
        tick: at,
        state_hash: start.state_hash.clone(),
        branch: spec.branch.clone(),
    });
    Ok(core)
}

/// Checks a branch against its parent without running anything: the
/// parent's address, its checkpoint at the fork tick, and a shared past
/// (every VCIL record up to the fork tick) that is the parent's own.
pub fn verify_fork(child: &RunCore, parent: &RunCore) -> Result<(), RecordError> {
    let Some(f) = &child.fork else {
        return Err(RecordError::Invalid("the core is not a fork".into()));
    };
    let address = hex(&parent.content_hash());
    if f.parent_core_sha256 != address {
        return Err(RecordError::Invalid(format!(
            "fork names parent {}, this parent is {address}",
            f.parent_core_sha256
        )));
    }
    if (&child.module_sha256, &child.abi) != (&parent.module_sha256, &parent.abi) {
        return Err(RecordError::Invalid(
            "a branch runs its parent's module and ABI".into(),
        ));
    }
    match parent.checkpoints.iter().find(|c| c.tick == f.tick) {
        Some(c) if c.state_hash == f.state_hash => {}
        _ => {
            return Err(RecordError::Checkpoint {
                tick: f.tick,
                recorded: f.state_hash.clone(),
                actual: "not the parent's checkpoint".into(),
            })
        }
    }
    let past = |core: &RunCore| -> Result<Vec<u8>, RecordError> {
        let log = unhex(&core.vcil_log)?;
        let (_, records) = split_log(&log)?;
        Ok(records
            .iter()
            .filter(|r| record_tick(*r) <= f.tick)
            .flatten()
            .copied()
            .collect())
    };
    if past(child)? != past(parent)? {
        return Err(RecordError::Invalid(format!(
            "the branch's log up to tick {} is not its parent's",
            f.tick
        )));
    }
    let shared = |core: &RunCore| -> Vec<Checkpoint> {
        core.checkpoints
            .iter()
            .filter(|c| c.tick <= f.tick)
            .cloned()
            .collect()
    };
    if shared(child) != shared(parent) {
        return Err(RecordError::Invalid(format!(
            "the branch's checkpoints up to tick {} are not its parent's",
            f.tick
        )));
    }
    Ok(())
}

/// Restores `snapshot` in `driver` for a segment starting at `start`: the
/// committed tick and state hash after the restore must be the start's.
fn restore_checked(
    driver: &mut WorldDriver,
    snapshot: &[u8],
    start: &SegmentStart,
) -> Result<(), RecordError> {
    driver.restore(snapshot)?;
    let tick = driver.world_tick()?;
    let hash = hex(&driver.state_hash()?);
    if tick != Some(start.tick) || hash != start.state_hash {
        return Err(RecordError::Checkpoint {
            tick: start.tick,
            recorded: start.state_hash.clone(),
            actual: format!("{hash} at tick {tick:?} after restoring the snapshot"),
        });
    }
    Ok(())
}

/// Records a finished run as segments (RFC 0010 §3.4), cut after every
/// `segment_ticks` committed ticks. The whole log is replayed once to take
/// a snapshot at each cut; then each segment is recorded on its own fresh
/// driver, from `init` or from its snapshot, so a segment that does not
/// replay alone never gets a core. The first segment is a plain core; each
/// later one names the previous core's address, its start tick and state
/// hash, and its snapshot's SHA-256. One segment over the whole run is
/// exactly [`RunCore::from_run`]'s core.
pub fn record_segments(
    wasm: &[u8],
    log: &[u8],
    live: &Outcome,
    inputs: &RunInputs,
    config: DriverConfig,
    segment_ticks: u64,
) -> Result<Vec<Segment>, RecordError> {
    if segment_ticks == 0 {
        return Err(RecordError::Invalid(
            "segment_ticks must be at least 1".into(),
        ));
    }
    let last = live.tick.unwrap_or(0);
    let mut cuts: BTreeMap<u64, (Vec<u8>, [u8; 32])> = BTreeMap::new();
    let mut driver = WorldDriver::new(wasm, config.clone())?;
    let out = driver.replay_vcil_each(log, |d, tick| {
        if tick.is_multiple_of(segment_ticks) && tick < last {
            let snapshot = d.snapshot()?;
            cuts.insert(tick, (snapshot, d.state_hash()?));
        }
        Ok(())
    })?;
    if out.tick != live.tick || out.state_hash != live.state_hash {
        return Err(RecordError::Replay(DriverError::Input(format!(
            "replaying the run's own log ends at tick {:?} hash {}, the run ended at {:?} {}",
            out.tick,
            out.state_hash_hex(),
            live.tick,
            live.state_hash_hex()
        ))));
    }
    let (header, records) = split_log(log)?;
    let mut segments: Vec<Segment> = Vec::new();
    let mut from: Option<(u64, Vec<u8>, [u8; 32])> = None;
    let ends = cuts
        .iter()
        .map(|(t, (_, h))| (*t, *h))
        .chain([(last, live.state_hash)])
        .collect::<Vec<_>>();
    for (end, end_hash) in ends {
        let after = from.as_ref().map_or(0, |(t, _, _)| *t);
        let mut sub = header.to_vec();
        sub.extend(
            records
                .iter()
                .filter(|r| {
                    let t = record_tick(*r);
                    (after < t || (after == 0 && t == 0)) && t <= end
                })
                .flatten(),
        );
        set_record_count(&mut sub);
        let start = match (&from, segments.last()) {
            (Some((tick, snapshot, hash)), Some(prev)) => Some((
                snapshot.as_slice(),
                SegmentStart {
                    previous_core_sha256: hex(&prev.core.content_hash()),
                    tick: *tick,
                    state_hash: hex(hash),
                    snapshot_sha256: sha256_hex(snapshot),
                },
            )),
            _ => None,
        };
        let core = RunCore::record(
            wasm,
            &sub,
            start,
            (Some(end), end_hash),
            inputs,
            config.clone(),
        )?;
        segments.push(Segment {
            core,
            snapshot: from.as_ref().map(|(_, s, _)| s.clone()),
        });
        from = cuts.get(&end).map(|(s, h)| (end, s.clone(), *h));
    }
    Ok(segments)
}

/// Replays one segment alone and checks it like [`replay_record`]: a later
/// segment restores `snapshot`, which must be the one its core names (by
/// SHA-256, checked before anything runs) and must restore to the core's
/// start tick and state hash. The first segment takes no snapshot.
pub fn replay_segment(
    wasm: &[u8],
    core: &RunCore,
    snapshot: Option<&[u8]>,
    config: DriverConfig,
    running_vm_commit: &str,
) -> Result<Outcome, RecordError> {
    check_runnable(wasm, core, running_vm_commit)?;
    let start = match (&core.segment, snapshot) {
        (None, None) => return replay_record(wasm, core, config, running_vm_commit),
        (None, Some(_)) => {
            return Err(RecordError::Invalid(
                "the first segment starts from init and takes no snapshot".into(),
            ))
        }
        (Some(_), None) => {
            return Err(RecordError::Invalid(
                "a later segment needs the snapshot it starts from".into(),
            ))
        }
        (Some(s), Some(bytes)) => {
            let actual = sha256_hex(bytes);
            if actual != s.snapshot_sha256 {
                return Err(RecordError::Invalid(format!(
                    "snapshot sha256 {actual} is not the segment's {}",
                    s.snapshot_sha256
                )));
            }
            (bytes, s)
        }
    };
    let log = unhex(&core.vcil_log)?;
    let expected: BTreeMap<u64, &str> = core
        .checkpoints
        .iter()
        .map(|c| (c.tick, c.state_hash.as_str()))
        .collect();
    let config = with_recorded_grant(wasm, config, core)?;
    replay_checked(wasm, core, &log, Some(start), &expected, config)
}

/// Checks a chain of segment cores without running anything: it starts at
/// `init`; each later segment names the previous core's address and starts
/// at its last checkpoint, tick and state hash; and every segment records
/// the same module, ABI, compiler, VM, seed, parameters, checkpoint cadence
/// and grant.
pub fn verify_chain(cores: &[RunCore]) -> Result<(), RecordError> {
    let Some(first) = cores.first() else {
        return Err(RecordError::Invalid("an empty chain".into()));
    };
    if first.segment.is_some() {
        return Err(RecordError::Invalid(
            "a chain starts with a segment that starts from init".into(),
        ));
    }
    for (i, pair) in cores.windows(2).enumerate() {
        let (prev, next) = (&pair[0], &pair[1]);
        let n = i + 1;
        let Some(s) = &next.segment else {
            return Err(RecordError::Invalid(format!(
                "segment {n} does not name the segment before it"
            )));
        };
        let address = hex(&prev.content_hash());
        if s.previous_core_sha256 != address {
            return Err(RecordError::Invalid(format!(
                "segment {n} names previous core {}, the segment before it is {address}",
                s.previous_core_sha256
            )));
        }
        match prev.checkpoints.last() {
            Some(c) if c.tick == s.tick && c.state_hash == s.state_hash => {}
            _ => {
                return Err(RecordError::Checkpoint {
                    tick: s.tick,
                    recorded: s.state_hash.clone(),
                    actual: format!("not segment {}'s last checkpoint", n - 1),
                })
            }
        }
        #[allow(clippy::type_complexity)]
        fn same(
            c: &RunCore,
        ) -> (
            &String,
            &Option<String>,
            &AbiRef,
            &String,
            &String,
            &Option<String>,
            &BTreeMap<String, String>,
            u64,
            &Option<Vec<String>>,
        ) {
            (
                &c.module_sha256,
                &c.dol_source_sha256,
                &c.abi,
                &c.compiler,
                &c.vm_commit,
                &c.seed,
                &c.parameters,
                c.checkpoint_every,
                &c.capabilities,
            )
        }
        if same(prev) != same(next) {
            return Err(RecordError::Invalid(format!(
                "segment {n} does not run the same module, VM and settings as the segment before it"
            )));
        }
    }
    Ok(())
}

/// The first checkpoint tick both runs recorded with different state
/// hashes: where two branches of one run part.
pub fn first_divergence(a: &RunCore, b: &RunCore) -> Option<u64> {
    let theirs: BTreeMap<u64, &str> = b
        .checkpoints
        .iter()
        .map(|c| (c.tick, c.state_hash.as_str()))
        .collect();
    a.checkpoints
        .iter()
        .find(|c| theirs.get(&c.tick).is_some_and(|h| *h != c.state_hash))
        .map(|c| c.tick)
}

const VCIL_RECORD: usize = 32;

fn record_tick(r: &[u8]) -> u64 {
    u64::from_le_bytes(r[0..8].try_into().expect("8 bytes"))
}

fn record_kind(r: &[u8]) -> u16 {
    u16::from_le_bytes([r[8], r[9]])
}

/// A VCIL log's header and its 32-byte records.
fn split_log(log: &[u8]) -> Result<(&[u8], &[[u8; VCIL_RECORD]]), RecordError> {
    if log.len() < VCIL_HEADER
        || &log[0..4] != b"VCIL"
        || !(log.len() - VCIL_HEADER).is_multiple_of(VCIL_RECORD)
    {
        return Err(RecordError::Invalid("malformed VCIL log".into()));
    }
    Ok((
        &log[..VCIL_HEADER],
        log[VCIL_HEADER..].as_chunks::<VCIL_RECORD>().0,
    ))
}

/// Writes the record count (header bytes 8..12) for the records present.
fn set_record_count(log: &mut [u8]) {
    let count = ((log.len() - VCIL_HEADER) / VCIL_RECORD) as u32;
    log[8..12].copy_from_slice(&count.to_le_bytes());
}

/// A replayer's statement that it reproduced the core on a VM commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attestation {
    /// Ed25519 public key, lowercase hex.
    pub replayer: String,
    pub host_node: String,
    pub vm_commit: String,
    /// Over the attest domain, the core address, the VM commit and the node.
    pub signature: String,
}

/// The signed envelope around a [`RunCore`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunRecord {
    /// [`RECORD_FORMAT`].
    pub format: String,
    /// The core's content address, lowercase hex.
    pub core_sha256: String,
    pub core: RunCore,
    /// Ed25519 public key of the signer, lowercase hex.
    pub signer: String,
    pub host_node: String,
    /// Wall-clock time the record was signed (RFC 3339), as the host gives it.
    pub created_at: String,
    /// Over the sign domain, the core address, the node and the time.
    pub signature: String,
    pub attestations: Vec<Attestation>,
}

impl RunRecord {
    /// Signs a core with the Spirit runtime's Ed25519 key.
    pub fn sign(core: RunCore, key: &SigningKey, host_node: &str, created_at: &str) -> Self {
        let address = core.content_hash();
        let signature = key.sign(&sign_message(&address, host_node, created_at));
        Self {
            format: RECORD_FORMAT.into(),
            core_sha256: hex(&address),
            core,
            signer: hex(key.verifying_key().as_bytes()),
            host_node: host_node.into(),
            created_at: created_at.into(),
            signature: hex(&signature.to_bytes()),
            attestations: Vec::new(),
        }
    }

    /// Adds an attestation; call it after [`replay_record`] succeeded.
    pub fn attest(&mut self, key: &SigningKey, host_node: &str, vm_commit: &str) {
        let address = self.core.content_hash();
        let signature = key.sign(&attest_message(&address, vm_commit, host_node));
        self.attestations.push(Attestation {
            replayer: hex(key.verifying_key().as_bytes()),
            host_node: host_node.into(),
            vm_commit: vm_commit.into(),
            signature: hex(&signature.to_bytes()),
        });
    }

    /// Checks the format, the core address, the signature and every
    /// attestation.
    pub fn verify(&self) -> Result<(), RecordError> {
        if self.format != RECORD_FORMAT {
            return Err(RecordError::Invalid(format!(
                "unknown record format {}",
                self.format
            )));
        }
        let address = self.core.content_hash();
        if hex(&address) != self.core_sha256 {
            return Err(RecordError::Signature(
                "core does not match core_sha256".into(),
            ));
        }
        check(
            &self.signer,
            &self.signature,
            &sign_message(&address, &self.host_node, &self.created_at),
        )?;
        for a in &self.attestations {
            check(
                &a.replayer,
                &a.signature,
                &attest_message(&address, &a.vm_commit, &a.host_node),
            )?;
        }
        Ok(())
    }
}

fn sign_message(address: &[u8; 32], host_node: &str, created_at: &str) -> Vec<u8> {
    framed(SIGN_DOMAIN, address, &[host_node, created_at])
}

fn attest_message(address: &[u8; 32], vm_commit: &str, host_node: &str) -> Vec<u8> {
    framed(ATTEST_DOMAIN, address, &[vm_commit, host_node])
}

/// Domain, address, then each field length-prefixed (u32 LE), so no two
/// field lists produce the same message.
fn framed(domain: &[u8], address: &[u8; 32], fields: &[&str]) -> Vec<u8> {
    let mut m = domain.to_vec();
    m.extend_from_slice(address);
    for f in fields {
        m.extend_from_slice(&(f.len() as u32).to_le_bytes());
        m.extend_from_slice(f.as_bytes());
    }
    m
}

fn check(key_hex: &str, sig_hex: &str, message: &[u8]) -> Result<(), RecordError> {
    let key: [u8; 32] = unhex(key_hex)?
        .try_into()
        .map_err(|_| RecordError::Signature("public key is not 32 bytes".into()))?;
    let sig: [u8; 64] = unhex(sig_hex)?
        .try_into()
        .map_err(|_| RecordError::Signature("signature is not 64 bytes".into()))?;
    let key = VerifyingKey::from_bytes(&key).map_err(|e| RecordError::Signature(e.to_string()))?;
    key.verify(message, &Signature::from_bytes(&sig))
        .map_err(|e| RecordError::Signature(e.to_string()))
}

fn running_abi() -> AbiRef {
    AbiRef {
        module: MODULE.into(),
        toml_sha256: sha256_hex(ABI_TOML),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Result<Vec<u8>, RecordError> {
    if !s.len().is_multiple_of(2)
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(RecordError::Invalid("expected lowercase hex".into()));
    }
    (0..s.len())
        .step_by(2)
        .map(|i| {
            u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| RecordError::Invalid(e.to_string()))
        })
        .collect()
}
