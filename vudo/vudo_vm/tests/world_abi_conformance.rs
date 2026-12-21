//! RFC 0.2.2 §21.4 ABI conformance for the VUDO VM `vudo_world_v1` host
//! (Phase P3b), one test per item.
//!
//! Ported from univrs-dol `worlds/host/native/tests/abi_conformance.rs`.
//! Items 3–8 and 10 run the shared fixtures (`fixtures.json`, vendored from univrs-dol)
//! (filtered by `item`, unmodified) and then the native-only checks the
//! fixture format cannot express: a guest without memory, two instances
//! (cross-instance handles), budgets, policy changes between calls, and
//! recorded-packet inspection after the guest scribbles over its packet.
//! Items 1–2 are in `world_abi_signatures.rs`.
//!
//! Policy here goes through the VM's `CapabilitySet` (see
//! `world_common::set_policy`), not a separate world policy object.

mod world_common;

use std::collections::BTreeSet;

use vudo_vm::world::handles::{self, decode};
use vudo_vm::world::status::*;
use vudo_vm::world::{CapState, Clock, Decision, Family, WorldConfig};
use world_common::*;

const HELLO_SHA256: &str = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

/// Writes a 3-vertex, 3-index MeshDesc v1 at 1024 and creates it; the
/// handle lands at `out`.
fn create_triangle(run: &mut Run, out: i32) -> u32 {
    run.header(1024, 1, 0, 72);
    for (i, v) in [1u32, 3, 3, 0].iter().enumerate() {
        run.write(1032 + 4 * i, &v.to_le_bytes());
    }
    for (i, v) in [0u32, 1, 2].iter().enumerate() {
        run.write(1084 + 4 * i, &v.to_le_bytes());
    }
    assert_eq!(run.call("host_gpu_create_mesh", &[1024, 72, out]), 0);
    run.u32(out as usize)
}

fn create_material(run: &mut Run, out: i32) -> u32 {
    run.write(1536, &[0; 24]);
    run.header(1536, 1, 0, 24);
    assert_eq!(run.call("host_gpu_create_material", &[1536, 24, out]), 0);
    run.u32(out as usize)
}

// ---------------------------------------------------------------------------
// 3. Invalid pointers are rejected.
// ---------------------------------------------------------------------------

#[test]
fn a03_invalid_pointers_rejected() {
    run_item(3);

    // A guest that exports no memory: every pointer-taking import returns
    // OUT_OF_BOUNDS; pointer-free imports still work.
    let (config, clock) = fixture_config();
    let mut run = Run::new(
        &guest_wat(false, ""),
        policy(Decision::Granted),
        config,
        clock,
    );
    assert!(run.memory.is_none());
    assert_eq!(
        run.call("host_surface_info", &[0, 24]),
        i64::from(OUT_OF_BOUNDS)
    );
    assert_eq!(
        run.call("host_gpu_submit", &[0, 184]),
        i64::from(OUT_OF_BOUNDS)
    );
    assert_eq!(
        run.call("host_capability_query", &[0, 4, 1, 64, 24]),
        i64::from(OUT_OF_BOUNDS)
    );
    assert_eq!(run.call("host_time_monotonic_us", &[]), 0);
    assert_eq!(run.call("host_gpu_destroy", &[0]), i64::from(STALE_HANDLE));

    // A rejected handle_out pointer creates nothing.
    let mut run = Run::granted();
    run.header(1024, 1, 0, 24);
    assert_eq!(
        run.call("host_gpu_create_material", &[1024, 24, -4]),
        i64::from(OUT_OF_BOUNDS)
    );
    assert_eq!(
        run.call("host_gpu_create_material", &[1024, 24, 131072]),
        i64::from(OUT_OF_BOUNDS)
    );
    assert_eq!(run.world().live_gpu_resources(), (0, 0, 0));
    run.write(2048, &unhex(HELLO_SHA256));
    assert_eq!(
        run.call("host_asset_request", &[2048, 32, -4]),
        i64::from(OUT_OF_BOUNDS)
    );
    assert_eq!(run.world().live_asset_requests(), 0);
}

// ---------------------------------------------------------------------------
// 4. Invalid lengths are rejected.
// ---------------------------------------------------------------------------

#[test]
fn a04_invalid_lengths_rejected() {
    run_item(4);

    // Texture: dimensions above the ABI maximum, and w*h*4 that disagrees
    // with the length.
    let mut run = Run::granted();
    run.header(1024, 1, 0, 28);
    run.write(1032, &[0x01, 0x20, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]); // w = 8193
    assert_eq!(
        run.call("host_gpu_create_texture", &[1024, 28, 4096]),
        i64::from(INVALID_ARGUMENT)
    );
    run.write(1032, &[2, 0, 0, 0]); // w = 2 -> needs 32 bytes
    assert_eq!(
        run.call("host_gpu_create_texture", &[1024, 28, 4096]),
        i64::from(INVALID_ARGUMENT)
    );
    assert_eq!(run.world().live_gpu_resources(), (0, 0, 0));
}

// ---------------------------------------------------------------------------
// 5. Unsupported record versions are rejected.
// ---------------------------------------------------------------------------

#[test]
fn a05_unsupported_record_versions_rejected() {
    run_item(5);

    // Every versioned input record family rejects v2 with VERSION_MISMATCH,
    // even when the rest of the record would be valid for v1.
    let mut run = Run::granted();
    create_triangle(&mut run, 4096);
    run.header(1024, 2, 0, 72);
    assert_eq!(
        run.call("host_gpu_create_mesh", &[1024, 72, 4100]),
        i64::from(VERSION_MISMATCH)
    );
    assert_eq!(run.world().live_gpu_resources(), (1, 0, 0));
    for out_fn in ["host_input_poll", "host_world_fetch"] {
        run.header(2048, 3, 0, 24);
        let args: &[i32] = if out_fn == "host_input_poll" {
            &[8192, 64, 2048, 24]
        } else {
            &[1024, 32, 8192, 64, 2048, 24]
        };
        assert_eq!(
            run.call(out_fn, args),
            i64::from(VERSION_MISMATCH),
            "{out_fn}"
        );
    }
}

// ---------------------------------------------------------------------------
// 6. Capability denial is distinguishable from unavailability.
// ---------------------------------------------------------------------------

#[test]
fn a06_denial_distinguishable_from_unavailability() {
    run_item(6);

    // Native-specific: physics, identity and storage are REGISTERED (no
    // implementation) and return RESOURCE_UNAVAILABLE even when granted.
    // A denial still wins: DENIED / CAPABILITY_DENIED.
    let mut run = Run::granted();
    assert_eq!(
        run.call("host_physics_move_character", &[1024, 64, 2048, 56]),
        i64::from(RESOURCE_UNAVAILABLE)
    );
    assert_eq!(
        run.call("host_physics_raycast", &[1024, 64, 2048, 32]),
        i64::from(RESOURCE_UNAVAILABLE)
    );
    assert_eq!(
        run.call("host_crypto_verify", &[0, 32, 0, 1, 0, 0, 0, 64]),
        i64::from(RESOURCE_UNAVAILABLE)
    );
    let st = run.store.data();
    for fam in [Family::Physics, Family::Identity, Family::Storage] {
        assert_eq!(
            st.world.capability_state(&st.capabilities, fam),
            CapState::Registered,
            "{fam:?}"
        );
    }
    let query = |run: &mut Run, name: &str| -> (i64, u32) {
        run.write(1024, name.as_bytes());
        run.header(3072, 1, 0, 24);
        let s = run.call(
            "host_capability_query",
            &[1024, name.len() as i32, 1, 3072, 24],
        );
        (s, run.u32(3080))
    };
    assert_eq!(
        query(&mut run, "world.physics"),
        (0, CapState::Registered as u32)
    );
    assert_eq!(
        query(&mut run, "world.identity"),
        (0, CapState::Registered as u32)
    );
    assert_eq!(
        query(&mut run, "world.storage"),
        (0, CapState::Registered as u32)
    );

    // §11.3: the embedder changes policy between calls; the next call sees
    // it. Denied (-1) and Unavailable (-3) stay distinct throughout.
    run.header(2048, 1, 0, 24);
    assert_eq!(run.call("host_surface_info", &[2048, 24]), 0);
    run.set_policy(Family::Render, Decision::Denied);
    assert_eq!(
        run.call("host_surface_info", &[2048, 24]),
        i64::from(CAPABILITY_DENIED)
    );
    assert_eq!(
        query(&mut run, "world.render"),
        (0, CapState::Denied as u32)
    );
    run.set_policy(Family::Render, Decision::Granted);
    run.world_mut().set_unavailable(Family::Render, true);
    assert_eq!(
        run.call("host_surface_info", &[2048, 24]),
        i64::from(RESOURCE_UNAVAILABLE)
    );
    assert_eq!(
        query(&mut run, "world.render"),
        (0, CapState::Unavailable as u32)
    );
    run.world_mut().set_unavailable(Family::Render, false);
    assert_eq!(run.call("host_surface_info", &[2048, 24]), 0);

    // Every family reports one of the five §11.1 states, never UNKNOWN.
    for fam in Family::ALL {
        let (s, state) = query(&mut run, fam.query_name());
        assert_eq!(s, 0);
        assert!((1..=5).contains(&state), "{fam:?}: {state}");
    }
}

// ---------------------------------------------------------------------------
// 7. Stale handles are rejected.
// ---------------------------------------------------------------------------

#[test]
fn a07_stale_handles_rejected() {
    run_item(7);

    // Handles from another VM instance (§10.8). The slot tables are shared
    // host-wide and each slot records its owner, so B presenting A's live
    // handle (index, generation and family all match a live slot) is
    // rejected exactly.
    let (engine, linker) = engine_and_linker();
    let wat = guest_wat(true, "");
    let mk = || {
        let (config, clock) = fixture_config();
        Run::with(
            &engine,
            &linker,
            &wat,
            policy(Decision::Granted),
            config,
            clock,
        )
    };
    let (mut a, mut b) = (mk(), mk());
    assert_ne!(a.world().instance_id(), b.world().instance_id());
    let ha = create_triangle(&mut a, 4096);
    let hb = create_triangle(&mut b, 4096);
    let (pa, pb) = (decode(ha), decode(hb));
    assert_eq!(pa.family, pb.family);
    assert_ne!(pa.index, pb.index, "one index space per family per host");
    assert_eq!(
        b.call("host_gpu_destroy", &[ha as i32]),
        i64::from(STALE_HANDLE)
    );
    assert_eq!(b.world().live_gpu_resources(), (1, 0, 0));
    assert_eq!(a.world().live_gpu_resources(), (1, 0, 0));
    // A packet in B naming A's mesh is rejected too.
    let mb = create_material(&mut b, 4100);
    b.header(8192, 1, 0, 232);
    b.write(8200, &1u32.to_le_bytes());
    b.write(8376, &ha.to_le_bytes());
    b.write(8380, &mb.to_le_bytes());
    assert_eq!(
        b.call("host_gpu_submit", &[8192, 232]),
        i64::from(STALE_HANDLE)
    );
    // So is a material in B naming A's texture.
    a.header(1024, 1, 0, 28);
    for (i, v) in [1u32, 1, 1, 0, u32::MAX].iter().enumerate() {
        a.write(1032 + 4 * i, &v.to_le_bytes());
    }
    assert_eq!(a.call("host_gpu_create_texture", &[1024, 28, 4104]), 0);
    let ta = a.u32(4104);
    b.write(1536, &[0; 24]);
    b.header(1536, 1, 0, 24);
    b.write(1544, &ta.to_le_bytes());
    assert_eq!(
        b.call("host_gpu_create_material", &[1536, 24, 4108]),
        i64::from(STALE_HANDLE)
    );
    assert_eq!(a.call("host_gpu_destroy", &[ta as i32]), 0);
    // Asset request handles too.
    a.write(1024, &unhex(HELLO_SHA256));
    assert_eq!(a.call("host_asset_request", &[1024, 32, 4200]), 0);
    let req = a.u32(4200) as i32;
    b.header(2048, 1, 0, 24);
    assert_eq!(
        b.call("host_asset_poll", &[req, 8192, 64, 2048, 24]),
        i64::from(STALE_HANDLE)
    );
    // B's own handles still work.
    assert_eq!(b.call("host_gpu_destroy", &[hb as i32]), 0);
    assert_eq!(a.call("host_gpu_destroy", &[ha as i32]), 0);

    // Forged generation: flip each generation bit of a live handle,
    // including bits 22..25, which held the instance tag before.
    let h = create_triangle(&mut a, 4096);
    for bit in 0..10 {
        let forged = h ^ (1 << (handles::GENERATION_SHIFT + bit));
        assert_eq!(
            a.call("host_gpu_destroy", &[forged as i32]),
            i64::from(STALE_HANDLE),
            "generation bit {bit}"
        );
    }
    assert_eq!(a.call("host_gpu_destroy", &[h as i32]), 0);

    // A stale handle never aliases a live one, however often slots are
    // reused (past the 1023-generation retirement point).
    let mut seen = std::collections::HashSet::new();
    let mut old = Vec::new();
    for _ in 0..2100 {
        let h = create_triangle(&mut a, 4096);
        assert!(seen.insert(h), "handle {h:#x} issued twice");
        assert_eq!(a.call("host_gpu_destroy", &[h as i32]), 0);
        old.push(h);
    }
    let live = create_triangle(&mut a, 4096);
    assert!(seen.insert(live));
    for h in old {
        assert_eq!(
            a.call("host_gpu_destroy", &[h as i32]),
            i64::from(STALE_HANDLE),
            "{h:#x} aliases"
        );
    }
    assert_eq!(a.world().live_gpu_resources(), (1, 0, 0));
    assert_eq!(a.call("host_gpu_destroy", &[live as i32]), 0);

    // Instances no longer consume handle bits: far more than the old 63
    // instances can be live at once, each with a live handle.
    let many: Vec<(Run, u32)> = (0..100)
        .map(|_| {
            let mut r = mk();
            let h = create_triangle(&mut r, 4096);
            (r, h)
        })
        .collect();
    for (r, h) in &many {
        assert_eq!(r.world().live_gpu_resources(), (1, 0, 0));
        assert_eq!(
            b.call("host_gpu_destroy", &[*h as i32]),
            i64::from(STALE_HANDLE)
        );
    }
}

// ---------------------------------------------------------------------------
// 8. Asynchronous operations complete or fail according to contract.
// ---------------------------------------------------------------------------

#[test]
fn a08_async_operations_follow_contract() {
    run_item(8);

    // Budget: outstanding requests are capped (RESOURCE_LIMIT), no handle
    // written; consuming one frees a slot.
    let (mut config, clock) = fixture_config();
    config.max_pending_assets = 2;
    let mut run = Run::new(
        &guest_wat(true, ""),
        policy(Decision::Granted),
        config,
        clock,
    );
    run.world_mut().insert_asset(b"hello");
    run.write(1024, &unhex(HELLO_SHA256));
    assert_eq!(run.call("host_asset_request", &[1024, 32, 4096]), 0);
    assert_eq!(run.call("host_asset_request", &[1024, 32, 4100]), 0);
    assert_eq!(
        run.call("host_asset_request", &[1024, 32, 4104]),
        i64::from(RESOURCE_LIMIT)
    );
    assert_eq!(run.u32(4104), 0);
    run.header(2048, 1, 1, 24); // cancel the first
    let h0 = run.u32(4096) as i32;
    assert_eq!(run.call("host_asset_poll", &[h0, 8192, 64, 2048, 24]), 0);
    assert_eq!(run.call("host_asset_request", &[1024, 32, 4104]), 0);

    // A capability change mid-request does not lose the request: denied
    // polls return CAPABILITY_DENIED without touching state.
    let h1 = run.u32(4100) as i32;
    run.header(2048, 1, 0, 24);
    assert_eq!(
        run.call("host_asset_poll", &[h1, 8192, 64, 2048, 24]),
        i64::from(PENDING)
    );
    run.set_policy(Family::Asset, Decision::Denied);
    assert_eq!(
        run.call("host_asset_poll", &[h1, 8192, 64, 2048, 24]),
        i64::from(CAPABILITY_DENIED)
    );
    run.set_policy(Family::Asset, Decision::Granted);
    assert_eq!(run.call("host_asset_poll", &[h1, 8192, 64, 2048, 24]), 0);
    assert_eq!(&run.mem()[8192..8197], b"hello");

    // The monotonic clock never goes backwards, even if the source does.
    run.clock.set_us(1_000);
    assert_eq!(run.call("host_time_monotonic_us", &[]), 1_000);
    run.clock.set_us(10);
    assert_eq!(run.call("host_time_monotonic_us", &[]), 1_000);
    // And on the real clock.
    let mut real = {
        let config = WorldConfig::default();
        let (_, clock) = Clock::manual();
        Run::new(
            &guest_wat(true, ""),
            policy(Decision::Granted),
            config,
            clock,
        )
    };
    let mut last = 0;
    for _ in 0..1000 {
        let t = real.call("host_time_monotonic_us", &[]);
        assert!(t >= last, "{t} < {last}");
        last = t;
    }
}

// ---------------------------------------------------------------------------
// 9. Browser and native hosts return equivalent results for shared fixtures.
// ---------------------------------------------------------------------------

/// VUDO VM half: every shared fixture passes on the VM host, unmodified,
/// and the fixture set covers every host-observable §21.4 item. The native
/// reference host (univrs-dol) passes the same file, so the VM and native
/// hosts return equivalent results for all of it.
#[test]
fn a09_vm_host_passes_all_shared_fixtures() {
    let fx = fixtures();
    assert_eq!(fx["abi"], "vudo-world-v1");
    let cases = fx["cases"].as_array().unwrap();
    let mut ids = BTreeSet::new();
    let mut items = BTreeSet::new();
    for c in cases {
        let id = c["id"].as_str().unwrap();
        let item = c["item"].as_u64().unwrap();
        assert!(ids.insert(id), "duplicate fixture id {id}");
        assert!(
            id.starts_with(&format!("a{item:02}_")),
            "{id} vs item {item}"
        );
        items.insert(item);
        for s in c["steps"].as_array().unwrap() {
            if let Some(name) = s["call"].as_str() {
                let f = spec()
                    .function(name)
                    .unwrap_or_else(|| panic!("{id}: {name}"));
                assert_eq!(
                    s["args"].as_array().unwrap().len(),
                    f.params.len(),
                    "{id}: {name}"
                );
            }
        }
    }
    assert_eq!(items, BTreeSet::from([3, 4, 5, 6, 7, 8, 9, 10]));
    let failures: Vec<String> = cases.iter().filter_map(|c| run_case(c).err()).collect();
    assert!(
        failures.is_empty(),
        "fixture failures:\n{}",
        failures.join("\n")
    );
    assert!(cases.len() >= 70, "{} fixtures", cases.len());
    eprintln!(
        "vudo_world_v1 fixtures: {} of {} pass",
        cases.len(),
        cases.len()
    );
}

// ---------------------------------------------------------------------------
// 10. Host packet copying is verified.
// ---------------------------------------------------------------------------

#[test]
fn a10_host_copies_render_packet() {
    run_item(10);

    // The guest submits, then scribbles over the packet inside the same
    // wasm call. The host's recorded packet must be the pre-scribble bytes.
    let extra =
        "  (func (export \"submit_and_scribble\") (param i32 i32) (result i32) (local i32)\n\
                 local.get 0 local.get 1 call $host_gpu_submit local.set 2\n\
                 local.get 0 i32.const 170 local.get 1 memory.fill\n\
                 local.get 2)\n";
    let (config, clock) = fixture_config();
    let mut run = Run::new(
        &guest_wat(true, extra),
        policy(Decision::Granted),
        config,
        clock,
    );
    let mesh = create_triangle(&mut run, 4096);
    let mat = create_material(&mut run, 4100);
    run.header(8192, 1, 0, 232);
    run.write(8200, &[1, 0, 0, 0, 0, 0, 0, 0]);
    run.write(8208, &42u64.to_le_bytes());
    run.write(8376, &mesh.to_le_bytes());
    run.write(8380, &mat.to_le_bytes());
    let original = run.mem()[8192..8192 + 232].to_vec();

    let f = run
        .instance
        .get_typed_func::<(i32, i32), i32>(&mut run.store, "submit_and_scribble")
        .unwrap();
    assert_eq!(f.call(&mut run.store, (8192, 232)).unwrap(), 0);
    assert!(
        run.mem()[8192..8192 + 232].iter().all(|b| *b == 0xAA),
        "guest scribbled"
    );

    let packets = run.world().submitted_packets();
    assert_eq!(packets.len(), 1);
    assert_eq!(packets[0].bytes, original);
    assert_eq!(
        (
            packets[0].frame_id,
            packets[0].item_count,
            packets[0].light_count
        ),
        (42, 1, 0)
    );

    // Embedder-side writes after the call, and destroying the resources
    // the packet names, leave the recorded copy unchanged too.
    run.write(8192, &[0xFF; 232]);
    assert_eq!(run.call("host_gpu_destroy", &[mesh as i32]), 0);
    let grow = run.memory.unwrap().grow(&mut run.store, 1).unwrap();
    assert_eq!(grow, 2);
    assert_eq!(run.world().submitted_packets()[0].bytes, original);

    // A rejected packet records nothing.
    run.header(8192, 1, 0, 184);
    run.write(8200, &[0; 176]);
    run.write(8368, &f32::NAN.to_le_bytes());
    assert_eq!(
        run.call("host_gpu_submit", &[8192, 184]),
        i64::from(INVALID_ARGUMENT)
    );
    assert_eq!(run.world().submitted_packets().len(), 1);
}

// ---------------------------------------------------------------------------
// VM-specific: capability states come from the existing CapabilitySet and
// the imports are reachable through a Sandbox.
// ---------------------------------------------------------------------------

fn query_state(run: &mut Run, name: &str) -> (i64, u32) {
    run.write(1024, name.as_bytes());
    run.header(3072, 1, 0, 24);
    let s = run.call(
        "host_capability_query",
        &[1024, name.len() as i32, 1, 3072, 24],
    );
    (s, run.u32(3080))
}

/// Granted = a valid grant (or `Unrestricted`), Denied = a revoked grant,
/// Implemented = no grant or only an expired one. world.core.v1 needs no
/// grant at all.
#[test]
fn vm_capability_states_follow_capability_set() {
    use vudo_vm::{CapabilityGrant, CapabilityScope, CapabilitySet, CapabilityType};

    let grant = |ty, expires_at| {
        CapabilityGrant::new(
            1,
            ty,
            CapabilityScope::Global,
            [0; 32],
            [1; 32],
            0,
            expires_at,
            [0; 64],
        )
    };
    let (config, clock) = fixture_config();
    let mut run = Run::new(&guest_wat(true, ""), CapabilitySet::new(), config, clock);

    // No grants: everything implemented is IMPLEMENTED and returns
    // CAPABILITY_DENIED; discovery still works.
    assert_eq!(
        query_state(&mut run, "world.core"),
        (0, CapState::Granted as u32)
    );
    assert_eq!(
        query_state(&mut run, "world.time"),
        (0, CapState::Implemented as u32)
    );
    assert_eq!(
        run.call("host_time_monotonic_us", &[]),
        i64::from(CAPABILITY_DENIED)
    );

    // An expired grant is not a rejection: still IMPLEMENTED.
    let caps = &mut run.store.data_mut().capabilities;
    caps.add_grant(grant(CapabilityType::WorldTime, Some(1)));
    assert_eq!(
        query_state(&mut run, "world.time"),
        (0, CapState::Implemented as u32)
    );

    // A valid grant: GRANTED.
    let caps = &mut run.store.data_mut().capabilities;
    caps.add_grant(grant(CapabilityType::WorldTime, None));
    assert_eq!(
        query_state(&mut run, "world.time"),
        (0, CapState::Granted as u32)
    );
    assert_eq!(run.call("host_time_monotonic_us", &[]), 0);

    // Revoking it: DENIED, still CAPABILITY_DENIED on call.
    let caps = &mut run.store.data_mut().capabilities;
    caps.grants
        .get_mut(&CapabilityType::WorldTime)
        .unwrap()
        .iter_mut()
        .for_each(|g| g.revoke());
    assert_eq!(
        query_state(&mut run, "world.time"),
        (0, CapState::Denied as u32)
    );
    assert_eq!(
        run.call("host_time_monotonic_us", &[]),
        i64::from(CAPABILITY_DENIED)
    );

    // Legacy capabilities do not leak into world families: SensorTime
    // (legacy wall clock) does not grant world.time.v1.
    let caps = &mut run.store.data_mut().capabilities;
    caps.grants.remove(&CapabilityType::WorldTime);
    caps.add_grant(grant(CapabilityType::SensorTime, None));
    assert_eq!(
        run.call("host_time_monotonic_us", &[]),
        i64::from(CAPABILITY_DENIED)
    );

    // Unrestricted (system Spirits) grants every implemented family, but
    // REGISTERED families stay RESOURCE_UNAVAILABLE.
    let caps = &mut run.store.data_mut().capabilities;
    caps.add_grant(grant(CapabilityType::Unrestricted, None));
    assert_eq!(run.call("host_time_monotonic_us", &[]), 0);
    assert_eq!(
        query_state(&mut run, "world.physics"),
        (0, CapState::Registered as u32)
    );
    assert_eq!(
        run.call("host_physics_raycast", &[1024, 64, 2048, 32]),
        i64::from(RESOURCE_UNAVAILABLE)
    );
}

/// The world imports are reachable through the real `Sandbox`, gated by
/// the sandbox's capability set.
#[test]
fn vm_sandbox_links_world_imports() {
    use std::sync::Arc;
    use vudo_vm::host::{InMemoryCreditLedger, InMemoryStorage, MockNetworkBackend};
    use vudo_vm::sandbox::{ResourceLimits, Sandbox};
    use wasmtime::Val;

    let wasm = wat::parse_str(
        r#"(module
            (import "vudo_world_v1" "host_time_monotonic_us" (func $t (result i64)))
            (import "vudo" "host_time_now" (func $now (result i64)))
            (memory (export "memory") 1)
            (func (export "mono") (result i64) call $t)
            (func (export "wall") (result i64) call $now))"#,
    )
    .unwrap();
    let run = |caps| {
        let mut sb = Sandbox::new(
            &wasm,
            [7; 32],
            ResourceLimits::default(),
            Arc::new(InMemoryStorage::new()),
            Arc::new(InMemoryCreditLedger::new()),
            Arc::new(MockNetworkBackend::new()),
            caps,
        )
        .unwrap();
        sb.initialize().unwrap();
        let r = sb.invoke("mono", &[]).unwrap();
        assert!(r.success, "{:?}", r.error);
        match r.return_value.unwrap()[0] {
            Val::I64(v) => v,
            ref v => panic!("{v:?}"),
        }
    };
    assert_eq!(
        run(policy(Decision::Undecided)),
        i64::from(CAPABILITY_DENIED)
    );
    assert!(run(policy(Decision::Granted)) >= 0);
}
