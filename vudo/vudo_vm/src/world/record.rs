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

use std::collections::BTreeMap;

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::driver::{DriverConfig, DriverError, Outcome, WorldDriver};
use super::MODULE;

/// The core's schema tag. A new tag is a new schema; old cores keep theirs.
pub const CORE_SCHEMA: &str = "vudo.run.core/1";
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
        if inputs.checkpoint_every == 0 {
            return Err(RecordError::Invalid(
                "checkpoint_every must be at least 1".into(),
            ));
        }
        let every = inputs.checkpoint_every;
        let mut checkpoints = Vec::new();
        let mut driver = WorldDriver::new(wasm, config)?;
        let out = driver.replay_vcil_each(log, |d, tick| {
            if tick.is_multiple_of(every) {
                checkpoints.push(Checkpoint {
                    tick,
                    state_hash: hex(&d.state_hash()?),
                });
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
        let last = out.tick.unwrap_or(0);
        if checkpoints.last().map(|c| c.tick) != Some(last) {
            checkpoints.push(Checkpoint {
                tick: last,
                state_hash: out.state_hash_hex(),
            });
        }
        Ok(Self {
            schema: CORE_SCHEMA.into(),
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
        })
    }

    /// The canonical JSON the content address is computed over.
    pub fn to_canonical_json(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("a RunCore always serializes")
    }

    /// Parses a core; unknown fields and other schemas are refused.
    pub fn from_json(bytes: &[u8]) -> Result<Self, RecordError> {
        let core: Self =
            serde_json::from_slice(bytes).map_err(|e| RecordError::Invalid(e.to_string()))?;
        if core.schema != CORE_SCHEMA {
            return Err(RecordError::Invalid(format!(
                "unknown core schema {}",
                core.schema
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
    let log = unhex(&core.vcil_log)?;
    let expected: BTreeMap<u64, &str> = core
        .checkpoints
        .iter()
        .map(|c| (c.tick, c.state_hash.as_str()))
        .collect();
    let mut seen = 0usize;
    let mut mismatch = None;
    let mut driver = WorldDriver::new(wasm, config)?;
    let result = driver.replay_vcil_each(&log, |d, tick| {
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
        let missed = core
            .checkpoints
            .iter()
            .map(|c| c.tick)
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
