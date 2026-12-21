# Vendored `vudo_world_v1` ABI files

These two files are byte-for-byte copies from univrs-dol. Do not edit them here.

| file | univrs-dol source | SHA-256 |
|------|-------------------|---------|
| `vudo-world-v1.toml` | `worlds/abi/vudo-world-v1.toml` | `b45f6e2059ceab2ab9733b3028c763642e07181c1501cb72763b3c54c7c53b21` |
| `fixtures.json` | `worlds/conformance/abi/fixtures.json` | `6c92ca6c40fb4db5765497f55d5a4b2b47a5ebda4de93e820e157605f4ac5fb8` |

They were copied from univrs-dol branch `feat/world-abi-v1-revisions` at commit `8f01c7ecc54150ac480c7de007e0c9bd5ae11059`, the ABI review revision: handle layout `index:u16 | generation:u10 | family:u6` with host-wide owner-tracked slot tables, `-11 SIGNATURE_INVALID`, `host_frame_reset` excluded for good, and 83 fixtures. The TOML was then resynced from branch `feat/p4-presentation` at commit `8545342ff5a47ed4691e5735915b44d70b70e99f`. That commit changes notes only: the P4 conventions for InputEvent (HID key codes, absolute pointer pixels, DOM button numbering) and RenderPacket (clip z in [0, 1], right-handed column vectors, translations relative to `camera_sector`, colour byte 0 = R). No layout or signature changed. `fixtures.json` is unchanged.

The TOML was resynced again from branch `feat/p5-spatial` at commit `8b717df` (RFC 0003 P5 ABI decisions). Notes only again: world.core.v1 gains the guest-owned frame loop (the guest runs the §3.5 accumulator inside `frame()`; no alpha crosses the ABI) and the mandatory `state_hash_ptr() -> i32` export; InputEvent pins physical-pixel pointer units, modifier bits (1 Shift, 2 Ctrl, 4 Alt, 8 Meta), the 100/3 px-per-line wheel conversion and no key auto-repeat; RenderLight pins the directional vector as the travel direction (glTF) and makes point-light shading optional; `host_pointer_lock` documents the asynchronous platform lock. No layout, signature, status or constant changed.

The TOML was resynced again from univrs-dol commit `07d24eb` (univrs/dol#78). Notes only: world.core.v1 declares the OPTIONAL guest export `world_id_ptr() -> i32` (the 32-byte WorldId of RFC 0003 §9.2, 0 before `init`; hosts must not require it). No import, layout, signature, status or constant changed.

The TOML was resynced again after univrs/dol#103. Notes only: the header says the `vudo_world_v1` imports were first released in dol 0.8.4 (it said the released 0.8.3 crate rejects them). No import, layout, signature, status or constant changed.

## What uses them

- `tests/world_abi_signatures.rs`:
  - parses the TOML;
  - fails if any registered `vudo_world_v1` import differs from it, is missing from it, or is not declared in it;
  - checks that the 16 legacy `vudo` imports still match `[legacy]`;
  - checks every constant in `src/world/` against the TOML: status codes, record layouts, handle layout, capability states, async codes and ABI maxima.
- `vm_abi_file_matches_the_demo_copies` fails if the TOML here differs from `demos/cube/vendor` or `demos/abi-conformance/vendor`. The demos CI job checks those copies against univrs-dol `main`, so this copy is checked too.
- `tests/world_abi_conformance.rs` runs `fixtures.json` unmodified against the VM host, then the native-only checks (§21.4 items 3–10).
- `vendored_abi_files_match_recorded_dol_sha256` fails if either file here differs from the SHA-256 above. If `VUDO_DOL_REPO` is set to a univrs-dol checkout, it also fails when the upstream files no longer have those hashes:

  ```bash
  VUDO_DOL_REPO=~/repos/univrs-dol cargo test -p vudo_vm --test world_abi_signatures
  ```

## Resync after the ABI changes in univrs-dol

1. Copy both files over the vendored ones:

   ```bash
   cp ~/repos/univrs-dol/worlds/abi/vudo-world-v1.toml vudo/vudo_vm/abi/
   cp ~/repos/univrs-dol/worlds/conformance/abi/fixtures.json vudo/vudo_vm/abi/
   sha256sum vudo/vudo_vm/abi/vudo-world-v1.toml vudo/vudo_vm/abi/fixtures.json
   ```

2. Put the new hashes in `DOL_ABI_TOML_SHA256` and `DOL_FIXTURES_SHA256` in `tests/world_abi_signatures.rs`, and in the table above. Also record the univrs-dol commit.
3. Run `cargo test -p vudo_vm --test world_abi_signatures --test world_abi_conformance`. Any signature, constant or fixture failure is a real divergence. Fix it by porting the change from `worlds/host/native` into `src/world/`. Do not edit the fixtures.

## Divergences from the native reference host

All 83 shared fixtures pass. The differences below cannot be observed through the fixtures:

1. **Policy comes from the existing `CapabilitySet`.** There is no separate world policy object. Each deniable family maps to one `CapabilityType` (`WorldTime`, `WorldInput`, `WorldRender`, `WorldPhysics`, `WorldAsset`, `WorldStorage`, `WorldIdentity`, `WorldNetwork`), appended to the enum so existing grant signatures are unchanged. The decision is derived as follows:

   | grants | decision |
   |--------|----------|
   | a valid grant, or `Unrestricted` | Granted |
   | no valid grant but a revoked one | Denied |
   | no grant, or only expired grants | Undecided |

   - `world.core.v1` needs no grant.
   - Legacy capabilities do not imply world families. For example, `SensorTime` does not grant `world.time.v1`.
   - `CapabilitySet::clean_expired` also drops revoked grants. That turns a family's query state from DENIED (4) into IMPLEMENTED (2). Calls return `CAPABILITY_DENIED` either way.
2. **The TOML is checked by tests, not at link time.** The native `new_linker` checks against the TOML at runtime. The VM's `create_linker` stays infallible and does not embed the TOML. The same check runs in `tests/world_abi_signatures.rs`.

The function-by-function behaviour is the same as in the native host README:

- physics and `host_crypto_verify` are REGISTERED (`RESOURCE_UNAVAILABLE`);
- `world.storage.v1` is REGISTERED;
- the GPU functions are headless fakes that copy and validate;
- assets and worlds come from in-memory stores that the embedder seeds through `HostState::world`.
