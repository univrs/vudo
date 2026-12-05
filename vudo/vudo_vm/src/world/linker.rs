//! Registers every `vudo_world_v1` import on the VM linker.
//!
//! The signatures are checked against the vendored ABI TOML by
//! `tests/world_abi_signatures.rs` (§20.1: no silent divergence): a
//! differing, missing or extra function fails that test.

use wasmtime::{Caller, Extern, Linker};

use super::capability::Family;
use super::guest::Guest;
use super::host::WorldHost;
use super::status::{Status, INTERNAL_ERROR, OUT_OF_BOUNDS};
use super::MODULE;
use crate::capability::CapabilitySet;
use crate::linker::HostState;

/// Runs `f` after the capability gate, with the guest's exported memory.
/// A guest without a `memory` export gets OUT_OF_BOUNDS (step 2).
fn with_guest(
    caller: &mut Caller<'_, HostState>,
    family: Family,
    f: impl FnOnce(&mut WorldHost, &CapabilitySet, &mut Guest<'_>) -> Status<i32>,
) -> i32 {
    let st = caller.data();
    if let Err(s) = st.world.gate(&st.capabilities, family) {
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
    f: impl FnOnce(&mut WorldHost) -> Status<i32>,
) -> i32 {
    let st = caller.data_mut();
    match st.world.gate(&st.capabilities, family) {
        Ok(()) => f(&mut st.world).unwrap_or_else(|s| s),
        Err(s) => s,
    }
}

/// Families the VM registers but does not implement: the gate always
/// fails (REGISTERED -> RESOURCE_UNAVAILABLE), so the body never runs.
fn unimplemented_family(caller: &mut Caller<'_, HostState>, family: Family) -> i32 {
    gated(caller, family, |_| Err(INTERNAL_ERROR))
}

/// Adds all 16 `vudo_world_v1` functions to `linker`.
///
/// # Errors
///
/// Fails if a name is already defined in the `vudo_world_v1` namespace.
pub fn add_to_linker(linker: &mut Linker<HostState>) -> wasmtime::Result<()> {
    linker.func_wrap(
        MODULE,
        "host_capability_query",
        |mut c: Caller<'_, HostState>, np: i32, nl: i32, v: i32, rp: i32, rl: i32| -> i32 {
            with_guest(&mut c, Family::Core, |w, caps, g| {
                w.op_capability_query(caps, g, np, nl, v, rp, rl)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_time_monotonic_us",
        |mut c: Caller<'_, HostState>| -> i64 {
            let st = c.data_mut();
            match st.world.gate(&st.capabilities, Family::Time) {
                Ok(()) => st.world.op_time_monotonic_us(),
                Err(s) => i64::from(s),
            }
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_input_poll",
        |mut c: Caller<'_, HostState>, bp: i32, bc: i32, rp: i32, rl: i32| -> i32 {
            with_guest(&mut c, Family::Input, |w, _, g| {
                w.op_input_poll(g, bp, bc, rp, rl)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_pointer_lock",
        |mut c: Caller<'_, HostState>, enable: i32| -> i32 {
            gated(&mut c, Family::Input, |w| w.op_pointer_lock(enable))
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_surface_info",
        |mut c: Caller<'_, HostState>, p: i32, l: i32| -> i32 {
            with_guest(&mut c, Family::Render, |w, _, g| w.op_surface_info(g, p, l))
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_create_mesh",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(&mut c, Family::Render, |w, _, g| {
                w.op_gpu_create_mesh(g, p, l, o)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_create_texture",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(&mut c, Family::Render, |w, _, g| {
                w.op_gpu_create_texture(g, p, l, o)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_create_material",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(&mut c, Family::Render, |w, _, g| {
                w.op_gpu_create_material(g, p, l, o)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_destroy",
        |mut c: Caller<'_, HostState>, h: i32| -> i32 {
            gated(&mut c, Family::Render, |w| w.op_gpu_destroy(h))
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_gpu_submit",
        |mut c: Caller<'_, HostState>, p: i32, l: i32| -> i32 {
            with_guest(&mut c, Family::Render, |w, _, g| w.op_gpu_submit(g, p, l))
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_physics_move_character",
        |mut c: Caller<'_, HostState>, _: i32, _: i32, _: i32, _: i32| -> i32 {
            unimplemented_family(&mut c, Family::Physics)
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_physics_raycast",
        |mut c: Caller<'_, HostState>, _: i32, _: i32, _: i32, _: i32| -> i32 {
            unimplemented_family(&mut c, Family::Physics)
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_asset_request",
        |mut c: Caller<'_, HostState>, p: i32, l: i32, o: i32| -> i32 {
            with_guest(&mut c, Family::Asset, |w, _, g| {
                w.op_asset_request(g, p, l, o)
            })
        },
    )?;
    linker.func_wrap(
        MODULE,
        "host_asset_poll",
        |mut c: Caller<'_, HostState>, h: i32, bp: i32, bc: i32, rp: i32, rl: i32| -> i32 {
            with_guest(&mut c, Family::Asset, |w, _, g| {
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
            with_guest(&mut c, Family::Network, |w, _, g| {
                w.op_world_fetch(g, ip, il, bp, bc, rp, rl)
            })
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
         -> i32 { unimplemented_family(&mut c, Family::Identity) },
    )?;
    Ok(())
}
