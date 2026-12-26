//! Capability families, the five §11.1 states, and how they are derived
//! from the VM's existing [`CapabilitySet`].
//!
//! The VM has no separate world policy object. Each `world.*.v1` family
//! maps to one [`CapabilityType`] (`WorldTime`, `WorldRender`, ...), and the
//! policy decision for a family is read from the sandbox's grants:
//!
//! | grants for the family's `CapabilityType` | decision  |
//! |------------------------------------------|-----------|
//! | a valid grant (or `Unrestricted`)        | Granted   |
//! | no valid grant, at least one revoked     | Denied    |
//! | none (or only expired ones)              | Undecided |
//!
//! A revoked grant is the VM's existing record of "policy or user has
//! rejected it" (§11.1 Denied). An expired grant has not been rejected; it
//! needs renewing, so it reads as Undecided. Both Denied and Undecided make
//! a call return CAPABILITY_DENIED; only `host_capability_query` tells them
//! apart.

use crate::capability::{CapabilityScope, CapabilitySet, CapabilityType};

use super::status::{Status, CAPABILITY_DENIED, NOT_FOUND, RESOURCE_UNAVAILABLE};

/// A `vudo_world_v1` capability family (§10.3 plus `world.core.v1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Family {
    /// `world.core.v1`: discovery. Always granted.
    Core,
    /// `world.time.v1`.
    Time,
    /// `world.input.v1`.
    Input,
    /// `world.render.v1`.
    Render,
    /// `world.physics.v1`.
    Physics,
    /// `world.asset.v1`.
    Asset,
    /// `world.storage.v1`.
    Storage,
    /// `world.identity.v1`.
    Identity,
    /// `world.network.v1`.
    Network,
    /// `world.sound.v1` (RFC 0010): playback of recorded sound events.
    Sound,
}

impl Family {
    /// All families, in ABI TOML order.
    pub const ALL: [Family; 10] = [
        Family::Core,
        Family::Time,
        Family::Input,
        Family::Render,
        Family::Physics,
        Family::Asset,
        Family::Storage,
        Family::Identity,
        Family::Network,
        Family::Sound,
    ];

    /// The name passed to `host_capability_query` (no version suffix).
    pub fn query_name(self) -> &'static str {
        match self {
            Family::Core => "world.core",
            Family::Time => "world.time",
            Family::Input => "world.input",
            Family::Render => "world.render",
            Family::Physics => "world.physics",
            Family::Asset => "world.asset",
            Family::Storage => "world.storage",
            Family::Identity => "world.identity",
            Family::Network => "world.network",
            Family::Sound => "world.sound",
        }
    }

    /// The versioned family name used in the ABI TOML.
    pub fn abi_name(self) -> String {
        format!("{}.v1", self.query_name())
    }

    /// Parses a versioned (`world.render.v1`) or query (`world.render`) name.
    pub fn from_name(name: &str) -> Option<Family> {
        let stem = name.strip_suffix(".v1").unwrap_or(name);
        Family::ALL.into_iter().find(|f| f.query_name() == stem)
    }

    /// The VM capability that grants this family. `None` for
    /// `world.core.v1`, which cannot be denied.
    pub fn capability_type(self) -> Option<CapabilityType> {
        Some(match self {
            Family::Core => return None,
            Family::Time => CapabilityType::WorldTime,
            Family::Input => CapabilityType::WorldInput,
            Family::Render => CapabilityType::WorldRender,
            Family::Physics => CapabilityType::WorldPhysics,
            Family::Asset => CapabilityType::WorldAsset,
            Family::Storage => CapabilityType::WorldStorage,
            Family::Identity => CapabilityType::WorldIdentity,
            Family::Network => CapabilityType::WorldNetwork,
            Family::Sound => CapabilityType::WorldSound,
        })
    }

    /// Whether the VUDO VM implements the family.
    ///
    /// Same answer as the native reference host: physics and identity are
    /// registered but not implemented; storage has no v1 functions yet; the
    /// VM plays no sound (browser hosts do, RFC 0010 §6).
    pub fn vm_implements(self) -> bool {
        !matches!(
            self,
            Family::Physics | Family::Storage | Family::Identity | Family::Sound
        )
    }
}

/// A §11.1 capability state, with its wire code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum CapState {
    /// Only written by a failed query.
    Unknown = 0,
    /// Known to the ABI; no implementation on this host.
    Registered = 1,
    /// Implemented; policy undecided.
    Implemented = 2,
    /// Guest may use it.
    Granted = 3,
    /// Policy rejected it.
    Denied = 4,
    /// Implemented, but the host cannot currently provide it.
    Unavailable = 5,
}

impl CapState {
    /// Every state with its ABI name.
    pub const ALL: [(CapState, &'static str); 6] = [
        (CapState::Unknown, "UNKNOWN"),
        (CapState::Registered, "REGISTERED"),
        (CapState::Implemented, "IMPLEMENTED"),
        (CapState::Granted, "GRANTED"),
        (CapState::Denied, "DENIED"),
        (CapState::Unavailable, "UNAVAILABLE"),
    ];

    /// What a call in this state returns: `Ok` = proceed.
    pub fn gate(self) -> Status<()> {
        match self {
            CapState::Granted => Ok(()),
            CapState::Implemented | CapState::Denied => Err(CAPABILITY_DENIED),
            CapState::Registered | CapState::Unavailable => Err(RESOURCE_UNAVAILABLE),
            CapState::Unknown => Err(NOT_FOUND),
        }
    }
}

/// A policy decision for one family.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Not decided (no grant yet).
    Undecided,
    /// Allowed.
    Granted,
    /// Rejected.
    Denied,
}

/// The policy decision for `family`, read from the sandbox's grants (see
/// the module docs). Grants are checked at `Global` scope, like every
/// other non-storage VM capability.
pub fn decision(caps: &CapabilitySet, family: Family) -> Decision {
    let Some(ty) = family.capability_type() else {
        return Decision::Granted;
    };
    if caps.has_capability(ty, CapabilityScope::Global) {
        return Decision::Granted;
    }
    let revoked = caps
        .grants
        .get(&ty)
        .is_some_and(|g| g.iter().any(|g| g.revoked));
    if revoked {
        Decision::Denied
    } else {
        Decision::Undecided
    }
}

/// Effective state, using the precedence documented in the ABI TOML:
/// not implemented, then denied, then unavailable, then granted.
pub fn effective_state(
    family: Family,
    implemented: bool,
    unavailable: bool,
    decision: Decision,
) -> CapState {
    if family == Family::Core {
        return CapState::Granted;
    }
    if !implemented {
        return CapState::Registered;
    }
    match decision {
        Decision::Denied => CapState::Denied,
        _ if unavailable => CapState::Unavailable,
        Decision::Granted => CapState::Granted,
        Decision::Undecided => CapState::Implemented,
    }
}
