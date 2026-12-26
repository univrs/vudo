# The VM's `vudo_world_v1` host

univrs-dol owns the world ABI file, `worlds/abi/vudo-world-v1.toml`, and its shared fixtures, `worlds/conformance/abi/fixtures.json`. vudo keeps one vendored copy of each, in `demos/abi-conformance/vendor/`. That demo's `vendor.lock.json` records their source and SHA-256, and its runner fails in CI when they drift from univrs-dol main (`DEMOS_STRICT_DRIFT=1`).

The VM tests read that copy:

- `tests/world_abi_signatures.rs` checks every registered `vudo_world_v1` import and every constant in this module against the TOML. It also checks that the copy is the one the lock names, and that no second copy exists under `vudo_vm/`.
- `tests/world_abi_conformance.rs` runs the shared fixtures unmodified.

## Resync after the ABI changes in univrs-dol

1. `node demos/revendor.mjs abi-conformance` (and `cube`, which vendors the TOML too).
2. Run `cargo test -p vudo_vm --test world_abi_signatures --test world_abi_conformance`. Any signature, constant or fixture failure is a real divergence. Fix it by porting the change from univrs-dol `worlds/host/native` into this module. Do not edit the fixtures.

## Divergences from the native reference host

All 83 shared fixtures pass. The differences below cannot be observed through the fixtures:

1. **Policy comes from the existing `CapabilitySet`.** There is no separate world policy object. Each deniable family maps to one `CapabilityType` (`WorldTime`, `WorldInput`, `WorldRender`, `WorldPhysics`, `WorldAsset`, `WorldStorage`, `WorldIdentity`, `WorldNetwork`, `WorldSound`), appended to the enum so existing grant signatures are unchanged. The decision is derived as follows:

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
