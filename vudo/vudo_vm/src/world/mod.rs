//! The `vudo_world_v1` host ABI (RFC 0.2.2 §10, §11, §14.2), Phase P3b.
//!
//! The VM registers these 16 imports beside the 16 legacy `vudo` ones; the
//! legacy namespace is unchanged (§10.2). The semantics are a port of the
//! native reference host (`worlds/host/native` in univrs-dol, P3a): same
//! validation order, status codes, record layouts, handle encoding,
//! capability states, async asset lifecycle, packet copy and monotonic
//! clock. The source of truth is univrs-dol `worlds/abi/vudo-world-v1.toml`,
//! vendored once into `demos/abi-conformance/vendor/`;
//! `tests/world_abi_signatures.rs` checks the registrations and every
//! constant here against it, and `tests/world_abi_conformance.rs` runs the
//! shared fixtures unmodified. See `src/world/README.md`.
//!
//! * [`linker::add_to_linker`] registers the imports (called by
//!   [`crate::linker::create_linker`]).
//! * [`WorldHost`] is the per-instance state, stored as
//!   [`crate::linker::HostState::world`].
//! * Capability policy comes from the sandbox's existing
//!   [`crate::CapabilitySet`]: see [`capability`].
//! * [`driver::WorldDriver`] is the one world driver (RFC 0004 §2.5):
//!   `init`, frames/ticks, scripted input, VCIL replay, state hash.
//!
//! Divergences from the native host are listed in `src/world/README.md`.

pub mod capability;
pub mod driver;
pub mod guest;
pub mod handles;
pub mod host;
pub mod linker;
pub mod manifest;
pub mod record;
pub mod records;
pub mod status;

pub use capability::{CapState, Decision, Family};
pub use driver::{
    DriverConfig, DriverError, Outcome, ScriptEvent, ScriptStep, WorldDriver, WorldModuleInfo,
    WorldScript,
};
pub use host::{
    AssetSource, Clock, InputEvent, ManualClock, RecordedPacket, Surface, WorldConfig, WorldHost,
};
pub use manifest::CapabilityManifest;

/// Import module name.
pub const MODULE: &str = "vudo_world_v1";

/// Fuel each `host_rule_check` call gives one rule check (roadmap V3). An
/// ABI constant, so every host stops a looping check at the same point and
/// records the same rule_failure; the fuel it uses counts toward the run.
pub const RULE_CHECK_FUEL: u64 = 10_000_000;

/// Export-name prefix of a world's rule checks, `() -> i32` each. Their
/// rule index is their position in byte order of the full export names.
pub const RULE_EXPORT_PREFIX: &str = "dol_rule.";

/// `host_rule_check` result: the rule holds.
pub const RULE_HOLDS: i32 = 1;
/// `host_rule_check` result: the rule is violated; the world logs the
/// rule_violation itself, with the rule index as its subject.
pub const RULE_VIOLATED: i32 = 0;
/// `host_rule_check` result: the check trapped, ran out of
/// [`RULE_CHECK_FUEL`] or returned neither 0 nor 1, and the VM has already
/// logged the rule_failure; the world logs nothing and keeps running.
pub const RULE_FAILED: i32 = 2;

/// ABI maxima and async constants from `[world_v1.limits]` and
/// `[world_v1.async]`. Checked against the TOML by
/// `tests/world_abi_signatures.rs`.
pub mod limits {
    /// Longest capability name passed to `host_capability_query`.
    pub const MAX_CAPABILITY_NAME: usize = 64;
    /// Most RenderItems in one RenderPacket.
    pub const MAX_RENDER_ITEMS: u32 = 65_536;
    /// Most RenderLights in one RenderPacket.
    pub const MAX_RENDER_LIGHTS: u32 = 256;
    /// Most vertices in one mesh.
    pub const MAX_MESH_VERTICES: u32 = 1_048_576;
    /// Most indices in one mesh.
    pub const MAX_MESH_INDICES: u32 = 3_145_728;
    /// Largest texture width or height.
    pub const MAX_TEXTURE_DIM: u32 = 8192;
    /// Longest `host_crypto_verify` context.
    pub const MAX_CRYPTO_CONTEXT: usize = 255;
    /// SHA-256 content hash length.
    pub const CONTENT_HASH_LEN: usize = 32;
    /// WorldId length.
    pub const WORLD_ID_LEN: usize = 32;
    /// Ed25519 public key length.
    pub const ED25519_KEY_LEN: usize = 32;
    /// Ed25519 signature length.
    pub const ED25519_SIG_LEN: usize = 64;
    /// Default asset request deadline.
    pub const DEFAULT_TIMEOUT_US: i64 = 5_000_000;
    /// ResultRecord header flag that cancels an asset request.
    pub const CANCEL_FLAG: u16 = 1;
}
