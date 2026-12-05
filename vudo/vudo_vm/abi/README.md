# Vendored `vudo_world_v1` ABI files

These two files are byte-for-byte copies from univrs-dol. Do not edit them here.

| file | univrs-dol source | SHA-256 |
|------|-------------------|---------|
| `vudo-world-v1.toml` | `worlds/abi/vudo-world-v1.toml` | `880ab64009e8cf0fd64d4dcffaac4949b75133b824fa31bf82960e78691eb752` |
| `fixtures.json` | `worlds/conformance/abi/fixtures.json` | `b7c7463a91dfda459c1a6577ddbba3592e5c85df1dcb8cfb32de973b6007b79f` |

They were copied from univrs-dol branch `feat/world-kernel-v1` at commit `abc33137a14891348c1c5883e2f5cd2b7b57dce5`. Both files were last changed there in `e58eef7`, the RFC 0.2.2 P3a native reference host.

## What uses them

- `tests/world_abi_signatures.rs`:
  - parses the TOML;
  - fails if any registered `vudo_world_v1` import differs from it, is missing from it, or is not declared in it;
  - checks that the 16 legacy `vudo` imports still match `[legacy]`;
  - checks every constant in `src/world/` against the TOML: status codes, record layouts, handle layout, capability states, async codes and ABI maxima.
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

All 79 shared fixtures pass. The differences below cannot be observed through the fixtures:

1. **Instance tags are acquired lazily.**
   - The native host takes a tag (1–63) when `HostState` is created, and fails instantiation when 63 instances are live.
   - The VM takes a tag on the first handle allocation (`host_gpu_create_*` or `host_asset_request`). If none is free, that call returns `RESOURCE_LIMIT` (validation step 14).
   - This keeps legacy-only Spirits, which never use world handles, from counting against the 63-tag limit.
   - Handle encoding and cross-instance rejection are unchanged.
2. **Policy comes from the existing `CapabilitySet`.** There is no separate world policy object. Each deniable family maps to one `CapabilityType` (`WorldTime`, `WorldInput`, `WorldRender`, `WorldPhysics`, `WorldAsset`, `WorldStorage`, `WorldIdentity`, `WorldNetwork`), appended to the enum so existing grant signatures are unchanged. The decision is derived as follows:

   | grants | decision |
   |--------|----------|
   | a valid grant, or `Unrestricted` | Granted |
   | no valid grant but a revoked one | Denied |
   | no grant, or only expired grants | Undecided |

   - `world.core.v1` needs no grant.
   - Legacy capabilities do not imply world families. For example, `SensorTime` does not grant `world.time.v1`.
   - `CapabilitySet::clean_expired` also drops revoked grants. That turns a family's query state from DENIED (4) into IMPLEMENTED (2). Calls return `CAPABILITY_DENIED` either way.
3. **The TOML is checked by tests, not at link time.** The native `new_linker` checks against the TOML at runtime. The VM's `create_linker` stays infallible and does not embed the TOML. The same check runs in `tests/world_abi_signatures.rs`.

The function-by-function behaviour is the same as in the native host README:

- physics and `host_crypto_verify` are REGISTERED (`RESOURCE_UNAVAILABLE`);
- `world.storage.v1` is REGISTERED;
- the GPU functions are headless fakes that copy and validate;
- assets and worlds come from in-memory stores that the embedder seeds through `HostState::world`.
