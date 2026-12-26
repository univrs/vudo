//! Registers every `vudo_world_v1` import on the VM linker.
//!
//! The signatures are checked against the vendored ABI TOML by
//! `tests/world_abi_signatures.rs` (§20.1: no silent divergence): a
//! differing, missing or extra function fails that test.

use wasmtime::{Caller, Extern, Linker, Trap};

use super::capability::Family;
use super::driver::EVENT_RULE_FAILURE;
use super::guest::Guest;
use super::host::WorldHost;
use super::status::{
    Status, INTERNAL_ERROR, INVALID_ARGUMENT, OUT_OF_BOUNDS, RESOURCE_UNAVAILABLE, SUCCESS,
};
use super::{MODULE, RULE_CHECK_FUEL, RULE_FAILED, RULE_HOLDS, RULE_VIOLATED};
use crate::capability::CapabilitySet;
use crate::linker::HostState;

/// World ABI function indices: each function's position among the
/// `[[world_v1.functions]]` entries of the ABI TOML, counted from 0. That
/// list is append-only (RFC 0008 §9), so an index never changes meaning; it
/// is the subject of a `norm_refusal` event. `tests/world_norms.rs` checks
/// these against the TOML.
pub mod index {
    pub const HOST_CAPABILITY_QUERY: u32 = 0;
    pub const HOST_RULE_CHECK: u32 = 1;
    pub const HOST_TIME_MONOTONIC_US: u32 = 2;
    pub const HOST_INPUT_POLL: u32 = 3;
    pub const HOST_POINTER_LOCK: u32 = 4;
    pub const HOST_SURFACE_INFO: u32 = 5;
    pub const HOST_GPU_CREATE_MESH: u32 = 6;
    pub const HOST_GPU_CREATE_TEXTURE: u32 = 7;
    pub const HOST_GPU_CREATE_MATERIAL: u32 = 8;
    pub const HOST_GPU_DESTROY: u32 = 9;
    pub const HOST_GPU_SUBMIT: u32 = 10;
    pub const HOST_PHYSICS_MOVE_CHARACTER: u32 = 11;
    pub const HOST_PHYSICS_RAYCAST: u32 = 12;
    pub const HOST_ASSET_REQUEST: u32 = 13;
    pub const HOST_ASSET_POLL: u32 = 14;
    pub const HOST_WORLD_FETCH: u32 = 15;
    pub const HOST_CRYPTO_VERIFY: u32 = 16;

    /// The index of the world ABI function `name`, if it is one.
    pub fn of(name: &str) -> Option<u32> {
        Some(match name {
            "host_capability_query" => HOST_CAPABILITY_QUERY,
            "host_rule_check" => HOST_RULE_CHECK,
            "host_time_monotonic_us" => HOST_TIME_MONOTONIC_US,
            "host_input_poll" => HOST_INPUT_POLL,
            "host_pointer_lock" => HOST_POINTER_LOCK,
            "host_surface_info" => HOST_SURFACE_INFO,
            "host_gpu_create_mesh" => HOST_GPU_CREATE_MESH,
            "host_gpu_create_texture" => HOST_GPU_CREATE_TEXTURE,
            "host_gpu_create_material" => HOST_GPU_CREATE_MATERIAL,
            "host_gpu_destroy" => HOST_GPU_DESTROY,
            "host_gpu_submit" => HOST_GPU_SUBMIT,
            "host_physics_move_character" => HOST_PHYSICS_MOVE_CHARACTER,
            "host_physics_raycast" => HOST_PHYSICS_RAYCAST,
            "host_asset_request" => HOST_ASSET_REQUEST,
            "host_asset_poll" => HOST_ASSET_POLL,
            "host_world_fetch" => HOST_WORLD_FETCH,
            "host_crypto_verify" => HOST_CRYPTO_VERIFY,
            _ => return None,
        })
    }
}

/// The capability gate for the function at `index`; a call a manifest's
/// grant refuses is queued as a refusal (RFC 0008 §9).
fn gate(caller: &mut Caller<'_, HostState>, family: Family, index: u32) -> Status<()> {
    let st = caller.data_mut();
    st.world.gate_call(&st.capabilities, family, index)
}

/// Runs `f` after the capability gate, with the guest's exported memory.
/// A guest without a `memory` export gets OUT_OF_BOUNDS (step 2).
fn with_guest(
    caller: &mut Caller<'_, HostState>,
    family: Family,
    index: u32,
    f: impl FnOnce(&mut WorldHost, &CapabilitySet, &mut Guest<'_>) -> Status<i32>,
) -> i32 {
    if let Err(s) = gate(caller, family, index) {
        return s;
    }
    let Some(memory) = caller.get_export("memory").and_then(Extern::into_memory) else {
        return OUT_OF_BOUNDS;
    };
    let (bytes, state) = memory.data_and_store_mut(&mut *caller);
    let mut guest = Guest { bytes };
    f(&mut state.world, &state.capabilities, &mut guest).unwrap_or_else(|s| s)
}

/// Runs `f` after the capability gate, for imports without pointers.
fn gated(
    caller: &mut Caller<'_, HostState>,
    family: Family,
    index: u32,
    f: impl FnOnce(&mut WorldHost) -> Status<i32>,
) -> i32 {
    match gate(caller, family, index) {
        Ok(()) => f(&mut caller.data_mut().world).unwrap_or_else(|s| s),
        Err(s) => s,
    }
}

/// Families the VM registers but does not implement: the gate always
/// fails (REGISTERED -> RESOURCE_UNAVAILABLE), so the body never runs.
fn unimplemented_family(caller: &mut Caller<'_, HostState>, family: Family, index: u32) -> i32 {
    gated(caller, family, index, |_| Err(INTERNAL_ERROR))
}

/// `host_rule_check(index)` (roadmap V3, decision 6): runs the guest's
/// rule check `index` as a nested call with its own [`RULE_CHECK_FUEL`]
/// budget, so a check that traps or loops cannot abort the tick that asked
/// for it. Returns [`RULE_HOLDS`] or [`RULE_VIOLATED`]; on a trap (aux 1),
/// fuel exhaustion (aux 2) or a result other than 0 or 1, or the wrong
/// signature (aux 3), logs a rule_failure through the guest's
/// `vcil_record_event` and returns [`RULE_FAILED`]. INVALID_ARGUMENT for an
/// index with no rule; RESOURCE_UNAVAILABLE when a failure cannot be logged.
fn rule_check(caller: &mut Caller<'_, HostState>, index: i32) -> i32 {
    if let Err(s) = gate(caller, Family::Core, index::HOST_RULE_CHECK) {
        return s;
    }
    let Some(name) = caller.data().world.rule(index).map(str::to_owned) else {
        return INVALID_ARGUMENT;
    };
    let Some(check) = caller.get_export(&name).and_then(Extern::into_func) else {
        return INVALID_ARGUMENT;
    };
    // The check's budget comes out of the run's fuel, never on top of it.
    let remaining = caller.get_fuel().ok();
    let budget = remaining.map(|r| r.min(RULE_CHECK_FUEL));
    if let Some(b) = budget {
        if caller.set_fuel(b).is_err() {
            return INTERNAL_ERROR;
        }
    }
    let result = check
        .typed::<(), i32>(&*caller)
        .map_err(|_| 3)
        .and_then(|f| {
            f.call(&mut *caller, ()).map_err(|e| {
                if e.downcast_ref::<Trap>() == Some(&Trap::OutOfFuel) {
                    2
                } else {
                    1
                }
            })
        });
    if let (Some(r), Some(b)) = (remaining, budget) {
        let used = b - caller.get_fuel().unwrap_or(0);
        if caller.set_fuel(r - used).is_err() {
            return INTERNAL_ERROR;
        }
    }
    let aux = match result {
        Ok(RULE_HOLDS) => return RULE_HOLDS,
        Ok(RULE_VIOLATED) => return RULE_VIOLATED,
        Ok(_) => 3,
        Err(aux) => aux,
    };
    let Some(record) = caller
        .get_export("vcil_record_event")
        .and_then(Extern::into_func)
    else {
        return RESOURCE_UNAVAILABLE;
    };
    let args = (i32::from(EVENT_RULE_FAILURE), aux, index, 0, 0, 0);
    match record
        .typed::<(i32, i32, i32, i32, i32, i32), i32>(&*caller)
        .and_then(|f| f.call(&mut *caller, args))
    {
        Ok(SUCCESS) => RULE_FAILED,
        Ok(s) if s < 0 => s,
        _ => INTERNAL_ERROR,
    }
}

/// Adds all 17 `vudo_world_v1` functions to `linker`.
///
/// # Errors
///
/// Fails if a name is already defined in the `vudo_world_v1` namespace.
pub fn add_to_linker(linker: &mut Linker<HostState>) -> wasmtime::Result<()> {
    linker.func_wrap(
        MODULE,
        "host_capability_query",
        |mut c: Caller<'_, HostState>, np: i32, nl: i32, v: i32, rp: i32, rl: i32| -> i32 {
            with_guest(
                &mut c,
                Family::Core,
                index::HOST_CAPABILITY_QUERY,
                |w, caps, g| w.op_capability_query(caps, g, np, nl, v, rp, rl),
            )
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_rule_check",
        |mut c: Caller<'_, HostState>, index: i32| -> i32 { rule_check(&mut c, index) },
    )?;
    linker.func_wrap(
        MODULE,
        "host_time_monotonic_us",
        |mut c: Caller<'_, HostState>| -> i64 {
            match gate(&mut c, Family::Time, index::HOST_TIME_MONOTONIC_US) {
                Ok(()) => c.data_mut().world.op_time_monotonic_us(),
                Err(s) => i64::from(s),
            }
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_input_poll",
        |mut c: Caller<'_, HostState>, bp: i32, bc: i32, rp: i32, rl: i32| -> i32 {
            with_guest(&mut c, Family::Input, index::HOST_INPUT_POLL, |w, _, g| {
                w.op_input_poll(g, bp, bc, rp, rl)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_pointer_lock",
        |mut c: Caller<'_, HostState>, enable: i32| -> i32 {
            gated(&mut c, Family::Input, index::HOST_POINTER_LOCK, |w| {
                w.op_pointer_lock(enable)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_surface_info",
        |mut c: Caller<'_, HostState>, p: i32, l: i32| -> i32 {
            with_guest(
                &mut c,
                Family::Render,
                index::HOST_SURFACE_INFO,
                |w, _, g| w.op_surface_info(g, p, l),
            )
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_create_mesh",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(
                &mut c,
                Family::Render,
                index::HOST_GPU_CREATE_MESH,
                |w, _, g| w.op_gpu_create_mesh(g, p, l, o),
            )
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_create_texture",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(
                &mut c,
                Family::Render,
                index::HOST_GPU_CREATE_TEXTURE,
                |w, _, g| w.op_gpu_create_texture(g, p, l, o),
            )
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_create_material",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(
                &mut c,
                Family::Render,
                index::HOST_GPU_CREATE_MATERIAL,
                |w, _, g| w.op_gpu_create_material(g, p, l, o),
            )
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_destroy",
        |mut c: Caller<'_, HostState>, h: i32| -> i32 {
            gated(&mut c, Family::Render, index::HOST_GPU_DESTROY, |w| {
                w.op_gpu_destroy(h)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_submit",
        |mut c: Caller<'_, HostState>, p: i32, l: i32| -> i32 {
            with_guest(&mut c, Family::Render, index::HOST_GPU_SUBMIT, |w, _, g| {
                w.op_gpu_submit(g, p, l)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_physics_move_character",
        |mut c: Caller<'_, HostState>, _: i32, _: i32, _: i32, _: i32| -> i32 {
            unimplemented_family(&mut c, Family::Physics, index::HOST_PHYSICS_MOVE_CHARACTER)
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_physics_raycast",
        |mut c: Caller<'_, HostState>, _: i32, _: i32, _: i32, _: i32| -> i32 {
            unimplemented_family(&mut c, Family::Physics, index::HOST_PHYSICS_RAYCAST)
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_asset_request",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(
                &mut c,
                Family::Asset,
                index::HOST_ASSET_REQUEST,
                |w, _, g| w.op_asset_request(g, p, l, o),
            )
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_asset_poll",
        |mut c: Caller<'_, HostState>, h: i32, bp: i32, bc: i32, rp: i32, rl: i32| -> i32 {
            with_guest(&mut c, Family::Asset, index::HOST_ASSET_POLL, |w, _, g| {
                w.op_asset_poll(g, h, bp, bc, rp, rl)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_world_fetch",
        |mut c: Caller<'_, HostState>,
         ip: i32,
         il: i32,
         bp: i32,
         bc: i32,
         rp: i32,
         rl: i32|
         -> i32 {
            with_guest(
                &mut c,
                Family::Network,
                index::HOST_WORLD_FETCH,
                |w, _, g| w.op_world_fetch(g, ip, il, bp, bc, rp, rl),
            )
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_crypto_verify",
        |mut c: Caller<'_, HostState>,
         _: i32,
         _: i32,
         _: i32,
         _: i32,
         _: i32,
         _: i32,
         _: i32,
         _: i32|
         -> i32 {
            unimplemented_family(&mut c, Family::Identity, index::HOST_CRYPTO_VERIFY)
        },
    )?;
    Ok(())
}
