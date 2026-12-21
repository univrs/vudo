//! `vudo_world_v1` signature and source-of-truth checks (RFC 0.2.2 §20.1,
//! §21.4 items 1–2).
//!
//! * Every `vudo_world_v1` import the VM linker registers matches the
//!   vendored `abi/vudo-world-v1.toml`: no differing, missing or extra
//!   function.
//! * The 16 legacy `vudo` imports still match `[legacy]` (§10.2).
//! * The VM's Rust constants (status codes, records, handle layout,
//!   capability states, async codes, ABI maxima) match the TOML.
//! * The vendored TOML and fixtures are byte-identical to the univrs-dol
//!   copies they were taken from (recorded SHA-256). See `abi/README.md`
//!   for how to resync.

mod world_common;

use sha2::{Digest, Sha256};
use vudo_vm::linker::create_linker;
use vudo_vm::world::handles::{self};
use vudo_vm::world::host::lifecycle;
use vudo_vm::world::status::{self, RESOURCE_UNAVAILABLE, SUCCESS};
use vudo_vm::world::{limits, records, CapState, Decision, Family, WorldConfig, MODULE};
use wasmtime::{Linker, Module, Store};
use world_common::*;

/// SHA-256 of univrs-dol `worlds/abi/vudo-world-v1.toml` after univrs/dol#103
/// (the header says `vudo_world_v1` was first released in dol 0.8.4; notes
/// only; recorded in `abi/README.md`).
const DOL_ABI_TOML_SHA256: &str =
    "b45f6e2059ceab2ab9733b3028c763642e07181c1501cb72763b3c54c7c53b21";
/// SHA-256 of univrs-dol `worlds/conformance/abi/fixtures.json` (unchanged
/// since `4309d71`, `feat/world-abi-v1-revisions`).
const DOL_FIXTURES_SHA256: &str =
    "6c92ca6c40fb4db5765497f55d5a4b2b47a5ebda4de93e820e157605f4ac5fb8";

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn scratch_store(engine: &wasmtime::Engine) -> Store<vudo_vm::HostState> {
    Store::new(
        engine,
        host_state(policy(Decision::Granted), WorldConfig::default()),
    )
}

/// The demos vendor the same file, and the demos CI job checks their copies
/// against univrs-dol `main` (`DEMOS_STRICT_DRIFT`). Keeping this copy equal
/// to theirs extends that check to the VM.
#[test]
fn vm_abi_file_matches_the_demo_copies() {
    for demo in ["cube", "abi-conformance"] {
        let path = format!(
            "{}/../../demos/{demo}/vendor/vudo-world-v1.toml",
            env!("CARGO_MANIFEST_DIR")
        );
        let copy = std::fs::read_to_string(&path).expect(&path);
        assert!(
            copy == ABI_TOML,
            "abi/vudo-world-v1.toml differs from {path}; resync both from univrs-dol (abi/README.md)"
        );
    }
}

#[test]
fn vendored_abi_files_match_recorded_dol_sha256() {
    assert_eq!(
        sha256_hex(ABI_TOML.as_bytes()),
        DOL_ABI_TOML_SHA256,
        "abi/vudo-world-v1.toml drifted from the recorded univrs-dol copy; see abi/README.md"
    );
    assert_eq!(
        sha256_hex(FIXTURES.as_bytes()),
        DOL_FIXTURES_SHA256,
        "abi/fixtures.json drifted from the recorded univrs-dol copy; see abi/README.md"
    );

    // Optional upstream check: with VUDO_DOL_REPO pointing at a univrs-dol
    // checkout, the live files there must still have the recorded hashes.
    if let Ok(repo) = std::env::var("VUDO_DOL_REPO") {
        let root = std::path::Path::new(&repo);
        for (rel, want) in [
            ("worlds/abi/vudo-world-v1.toml", DOL_ABI_TOML_SHA256),
            ("worlds/conformance/abi/fixtures.json", DOL_FIXTURES_SHA256),
        ] {
            let bytes = std::fs::read(root.join(rel))
                .unwrap_or_else(|e| panic!("VUDO_DOL_REPO: cannot read {rel}: {e}"));
            assert_eq!(
                sha256_hex(&bytes),
                want,
                "univrs-dol {rel} changed upstream; resync per abi/README.md"
            );
        }
    }
}

/// §21.4 item 1: every import links, alone and all together; a wrong
/// signature, a removed function and a legacy name do not.
#[test]
fn world_v1_every_import_links() {
    let (engine, linker) = engine_and_linker();
    let mut run = Run::granted();
    assert_eq!(spec().functions.len(), 16);
    assert_eq!(run.call("host_pointer_lock", &[1]), 0);

    for f in &spec().functions {
        let wat = format!(
            "(module (import \"{MODULE}\" \"{}\" (func {}(result {}))))",
            f.name,
            param_clause(&f.params),
            f.result
        );
        let module = Module::new(&engine, &wat).unwrap();
        let mut store = scratch_store(&engine);
        linker
            .instantiate(&mut store, &module)
            .unwrap_or_else(|e| panic!("{} does not link: {e}", f.name));
    }

    let bad = [
        "(import \"vudo_world_v1\" \"host_gpu_destroy\" (func (param i64) (result i32)))",
        "(import \"vudo_world_v1\" \"host_time_monotonic_us\" (func (result i32)))",
        "(import \"vudo_world_v1\" \"host_frame_reset\" (func))",
        "(import \"vudo_world_v1\" \"host_time_now\" (func (result i64)))",
        "(import \"vudo\" \"host_time_monotonic_us\" (func (result i64)))",
    ];
    for imp in bad {
        let module = Module::new(&engine, format!("(module {imp})")).unwrap();
        let mut store = scratch_store(&engine);
        assert!(
            linker.instantiate(&mut store, &module).is_err(),
            "linked but must not: {imp}"
        );
    }
}

/// §21.4 item 2 / §20.1: the registered `vudo_world_v1` imports match the
/// TOML exactly, and the diff catches each kind of divergence.
#[test]
fn world_v1_registrations_match_abi_toml() {
    let engine = engine();
    let linker = create_linker(&engine);
    let mut store = scratch_store(&engine);
    let registered = registered_signatures(&linker, &mut store, MODULE);
    assert_eq!(registered.len(), spec().count);
    assert_eq!(diff_against_world_v1(&registered), Vec::<String>::new());

    // Negative oracles: a changed signature, a missing function and an
    // extra function are each reported.
    let mut changed = registered.clone();
    changed[0].1.push("i32".into());
    assert_eq!(diff_against_world_v1(&changed).len(), 1);
    let mut missing = registered.clone();
    missing.pop();
    assert_eq!(diff_against_world_v1(&missing).len(), 1);
    let mut extra = registered.clone();
    extra.push(("host_frame_reset".into(), vec![], vec!["i32".into()]));
    assert_eq!(diff_against_world_v1(&extra).len(), 1);
    let empty: Linker<vudo_vm::HostState> = Linker::new(&engine);
    assert_eq!(
        diff_against_world_v1(&registered_signatures(&empty, &mut store, MODULE)).len(),
        16
    );
}

/// §10.2: the 16 legacy `vudo` imports are still registered exactly as the
/// `[legacy]` table records them. Nothing was added to or repurposed in
/// the legacy namespace.
#[test]
fn legacy_vudo_namespace_unchanged() {
    let engine = engine();
    let linker = create_linker(&engine);
    let mut store = scratch_store(&engine);
    let legacy = &abi().legacy;
    assert_eq!(legacy.module, "vudo");
    assert_eq!(legacy.count, 16);
    let registered = registered_signatures(&linker, &mut store, &legacy.module);
    let toml: Vec<(&str, &[String], &str)> = legacy
        .functions
        .iter()
        .map(|f| (f.name.as_str(), f.params.as_slice(), f.result.as_str()))
        .collect();
    assert_eq!(diff_signatures(&registered, &toml), Vec::<String>::new());
    assert_eq!(registered.len(), 16);
}

/// The VM's constants match every non-signature table in the TOML.
#[test]
fn world_v1_constants_match_abi_toml() {
    let abi = spec();
    assert_eq!(abi.module, MODULE);
    assert_eq!(abi.status, "proposed");
    assert_eq!(abi.count, abi.functions.len());

    // Status codes.
    let toml: Vec<(i32, &str)> = abi
        .status_codes
        .iter()
        .map(|s| (s.code, s.name.as_str()))
        .collect();
    assert_eq!(toml, status::ALL.to_vec());
    for f in &abi.functions {
        assert_eq!(f.param_names.len(), f.params.len(), "{}", f.name);
        assert!(Family::from_name(&f.family).is_some(), "{}: family", f.name);
        for s in &f.statuses {
            assert!(status::by_name(s).is_some(), "{}: status {s}", f.name);
        }
        for r in f.records_in.iter().chain(&f.records_out) {
            assert!(
                matches!(r.as_str(), "bytes" | "u32slot") || abi.record(r).is_some(),
                "{}: unknown record {r}",
                f.name
            );
        }
    }

    // Records: offset tables tile exactly and match the VM's layouts.
    assert_eq!(abi.records.len(), records::ALL.len());
    for (t, r) in abi.records.iter().zip(records::ALL) {
        t.check_layout().unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            (t.name.as_str(), t.version, t.size, t.align, t.variable == 1),
            (r.name, r.version, r.size, r.align, r.variable)
        );
    }

    // Handle layout.
    assert_eq!(
        abi.handles.fields,
        ["index:u16@0", "generation:u10@16", "family:u6@26"]
    );
    assert_eq!((abi.handles.width, abi.handles.null), (32, 0));
    assert_eq!(handles::GENERATION_SHIFT, 16);
    assert_eq!(handles::FAMILY_SHIFT, 26);
    assert_eq!(
        abi.handles.max_generation,
        u32::from(handles::MAX_GENERATION)
    );
    assert_eq!(abi.handles.max_index, handles::MAX_INDEX);
    let fams: Vec<(u32, &str, &str)> = abi
        .handle_families
        .iter()
        .map(|f| (f.code, f.name.as_str(), f.family.as_str()))
        .collect();
    assert_eq!(
        fams,
        [
            (u32::from(handles::FAMILY_MESH), "mesh", "world.render.v1"),
            (
                u32::from(handles::FAMILY_TEXTURE),
                "texture",
                "world.render.v1"
            ),
            (
                u32::from(handles::FAMILY_MATERIAL),
                "material",
                "world.render.v1"
            ),
            (
                u32::from(handles::FAMILY_ASSET_REQUEST),
                "asset_request",
                "world.asset.v1"
            ),
            (
                u32::from(handles::FAMILY_PHYSICS_BODY),
                "physics_body",
                "world.physics.v1"
            ),
        ]
    );

    // Capability families and states. Every deniable family has its own VM
    // CapabilityType; world.core.v1 has none.
    let families: Vec<&str> = abi.families.iter().map(|f| f.name.as_str()).collect();
    let ours: Vec<String> = Family::ALL.iter().map(|f| f.abi_name()).collect();
    assert_eq!(families, ours);
    for f in &abi.families {
        let fam = Family::from_name(&f.name).unwrap();
        assert_eq!(f.query_name, fam.query_name());
        assert_eq!(f.version, 1);
        assert_eq!(
            f.deniable == 0,
            fam.capability_type().is_none(),
            "{}",
            f.name
        );
    }
    for (t, (state, name)) in abi.capability_states.iter().zip(CapState::ALL) {
        assert_eq!((t.code, t.name.as_str()), (state as u32, name));
        let want = match state.gate() {
            Ok(()) => SUCCESS,
            Err(s) => s,
        };
        assert_eq!(status::by_name(&t.call_status), Some(want), "{name}");
    }

    // Async lifecycle.
    let a = &abi.async_ops;
    assert_eq!(
        a.states,
        [
            "NONE",
            "REQUESTED",
            "PENDING",
            "READY",
            "FAILED",
            "CONSUMED"
        ]
    );
    assert_eq!(
        a.state_codes,
        [
            lifecycle::NONE,
            lifecycle::REQUESTED,
            lifecycle::PENDING,
            lifecycle::READY,
            lifecycle::FAILED,
            lifecycle::CONSUMED
        ]
    );
    assert_eq!(
        status::by_name(&a.timeout_status),
        Some(RESOURCE_UNAVAILABLE)
    );
    assert_eq!(a.cancel_flag, limits::CANCEL_FLAG);
    assert_eq!(a.default_timeout_us, limits::DEFAULT_TIMEOUT_US);
    assert_eq!(
        WorldConfig::default().asset_timeout_us,
        limits::DEFAULT_TIMEOUT_US
    );

    // ABI maxima: every TOML limit has a VM constant with the same value.
    let ours: Vec<(&str, u64)> = vec![
        ("content_hash_len", limits::CONTENT_HASH_LEN as u64),
        ("ed25519_key_len", limits::ED25519_KEY_LEN as u64),
        ("ed25519_sig_len", limits::ED25519_SIG_LEN as u64),
        ("max_capability_name", limits::MAX_CAPABILITY_NAME as u64),
        ("max_crypto_context", limits::MAX_CRYPTO_CONTEXT as u64),
        ("max_mesh_indices", u64::from(limits::MAX_MESH_INDICES)),
        ("max_mesh_vertices", u64::from(limits::MAX_MESH_VERTICES)),
        ("max_render_items", u64::from(limits::MAX_RENDER_ITEMS)),
        ("max_render_lights", u64::from(limits::MAX_RENDER_LIGHTS)),
        ("max_texture_dim", u64::from(limits::MAX_TEXTURE_DIM)),
        ("world_id_len", limits::WORLD_ID_LEN as u64),
    ];
    let toml: Vec<(&str, u64)> = abi.limits.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    assert_eq!(toml, ours);

    // Validation steps are numbered 1..n and name real statuses.
    for (i, v) in abi.validation.iter().enumerate() {
        assert_eq!(v.step as usize, i + 1);
        assert!(!v.check.is_empty());
        assert!(
            v.status.split(' ').any(|w| status::by_name(w).is_some()),
            "step {}: {}",
            v.step,
            v.status
        );
    }
}
