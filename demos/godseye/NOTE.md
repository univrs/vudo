# God's Eye: demo note

This is the authoritative version of the God's Eye demo note. It was checked against the code and by running the oracles on 2026-12-05. Every claim carries its evidence. Links into univrs-dol that show what runs (the `world.dol`, the Spirit, the ABI) are pinned to the commit the vendored wasm was built from. `node demos/godseye/run.mjs` fails if any univrs-dol link here stops resolving.

- **Demo:** https://vudo.univrs.io/demos/godseye/ (source `demos/godseye/`, shared host `demos/_shared/`).
- **Contract:** [RFC 0003](https://github.com/univrs/dol/blob/main/worlds/RFC/0003-correctness-execution-contract.md) v0.2.2 ("Correctness and Execution Contract", Version 0.2.2).
- **Baseline:** DOL 0.8.3. This is the RFC's "Baseline compiler", the univrs-dol crate version, and `[meta] dol_version` in the ABI TOML.
- **Steps:** IDs such as D0 and N4 refer to [RFC 0004 §3, "Steps and owners"](https://github.com/univrs/dol/blob/main/worlds/RFC/0004-spirit-developer-path.md#3-steps-and-owners).
- **What runs:**
  - the orrery Spirit: [`world.dol`](https://github.com/univrs/dol/blob/07d24ebf71ef6df4314dcd61c7d476020b0d13c0/worlds/spirits/orrery/world.dol) and [Rust](https://github.com/univrs/dol/tree/07d24ebf71ef6df4314dcd61c7d476020b0d13c0/worlds/spirits/orrery) at univrs-dol `07d24eb`;
  - the ABI [`vudo-world-v1.toml`](https://github.com/univrs/dol/blob/07d24ebf71ef6df4314dcd61c7d476020b0d13c0/worlds/abi/vudo-world-v1.toml) at the same commit.

  `build-info.json` records that commit, the DOL version, the build id and the wasm SHA-256. `demos/revendor.mjs` writes it, and the page shows it in the Provenance panel.

## Claims

### 1. On-screen numbers come from the guest's exports

**Original claim:** every on-screen number (tick, entities, state hash, camera sector/local) is read from the guest exports `state_hash_ptr`, `inspect`, `snapshot` and `set_replay`, and the page never computes them.

**Accurate:** these values come from guest exports, and the page only formats them:

| value | export |
|---|---|
| tick | `world_tick` (missing from the original list) |
| state hash | `state_hash_ptr` (32 bytes, hex-encoded) |
| entities and camera sector/local | the guest's InspectorFrame from `inspect` |
| WorldId (new) | `world_id_ptr` |

`snapshot`, `restore` and `set_replay` are inputs to time travel, not readouts. Other numbers are the page's own measurements: fps, zoom (log₁₀ and distance), the f32 precision readout, frame timings, and, new, the SHA-256 of the fetched wasm and the oracle verdicts. The page's lede claimed "Every number on this page is read from the guest's own exports". It now says which numbers come from the guest and which from the page.

### 2. Pipeline

**Original claim:** "DOL `world.dol` → VUDO VM → vudo CLI".

**Accurate:**

1. `world.dol` declares the world's data: the manifest, budgets, the planet catalogue and the look tables. `build.rs` turns it into Rust consts (D0 ✅).
2. The behaviour is Rust (Track A), until D2/D3 let it move into DOL.
3. `worlds/spirits/orrery/build.sh` builds `orrery.wasm` reproducibly with cargo and toolchain 1.99.1. The vudo CLI does not build it.
4. The vudo repo vendors the wasm (`demos/revendor.mjs`).
5. The page runs it on the browser `vudo_world_v1` host (`demos/_shared/vudo-host.js`), not on the VUDO VM. The VUDO VM runs the same wasm headless to the same golden in `vudo/vudo_vm/tests/world_driver.rs`, and `vudo run` can run it (D1b ✅).

### 3. Nexus

**Original claim:** "The world also runs on the nexus cluster (http://nexus.univrs.io)."

**Accurate:** this is false for the orrery.

- N4 is live (tag `prod-2026-12-05-n4`). Nodes run world Spirits headless through `POST /api/spirits` with `kind: "world"` and either `ticks` or `script`, with rendering off. Each run has a fuel budget, capped at 50,000,000.
- An orrery frame peaks at about 2.4·10⁸ fuel. That is far over the cap, so the orrery cannot run meaningfully on a node today.
- Cube-sized worlds are feasible: the cube uses about 260k fuel to initialise plus about 39k per tick, 25.2M for its full script ([`world.dol`](https://github.com/univrs/dol/blob/07d24ebf71ef6df4314dcd61c7d476020b0d13c0/worlds/spirits/cube/world.dol) at `07d24eb`).
- Cross-host agreement with a node is pending a `vudo summon` world mode, which is in progress separately.
- No orrery package is published, and the page never calls nexus.

### 4. Deployment

The live site serves the current `page.js` and `index.html`. Its `vendor/orrery.wasm`, however, was SHA-256 `7d11088b…`, built from univrs-dol `5e982a3` (lock `ced6623`, before D0), checked on 2026-12-05. It was not the `c2b3bf0e…` that vudo main vendored at the time (#19, built from univrs-dol `420e819`). The state hash is the same, but the provenance differs. The Provenance panel now makes this kind of drift visible: its badge turns red when sha256(loaded wasm) ≠ `build-info.json`.

## Table

| feature | RFC | status | evidence |
|---|---|---|---|
| Deny render keeps ticking and the hash advancing | I1 ([§1.3](https://github.com/univrs/dol/blob/main/worlds/RFC/0003-correctness-execution-contract.md)), §11.2, §14.3 | ✅ | `page.js` `applyCaps` and the render toggle; `run.mjs`: render denied, unavailable and toggled each give the same hash. §14.3: "Rendering denial MUST NOT stop authoritative simulation." |
| Backend selector: WebGPU, WebGL2 or none | §14.3 | ✅ | `page.js` `makeBackend` (WebGPU preferred, WebGL2 loaded lazily); `index.html` `#backend` |
| Replay headless, and the headless oracle `run.mjs` | I1, §21.1 | ✅ | The page's Replay button runs both the host-results replay and the guest's own VCIL `set_replay`. `run.mjs` runs both. |
| Time travel: −60, −1, +1, Play, Return to live. Snapshot, restore and replay reach the same final hash | §8.2–8.3, §21.1 test 8 | ✅ | `_shared/timeline.js` `travelTo`; `run.mjs`: random-tick travel, restore into a dirty instance, a tampered log and a tampered snapshot are rejected |
| Inspector: `set_focus(index, generation)` does not change the hash | §3.3, §21.1 tests 6 and 10 | ✅ | `run.mjs`: `set_focus` + `inspect` + `frame()` ×40 leave the hash; stale ids are rejected (test 6); look variants 1–3 and the new no-camera variant (C) all give the same hash |
| Readouts come from guest exports | §2.2 | ✅ with the scope in claim 1 | Provenance panel: "From the guest" vs "From the build" vs "Computed by this page" |
| i64 sectors of 1,024 m, camera-relative rendering | §12.2 | ✅ | `_shared/inspector.js` `deltaM` and `relToSector` (integer first); `run.mjs` overlay checks: deltas exact past 2^53 m, f32 budget held |
| **New:** provenance. WorldId from the guest, build facts from the build, and a check of the loaded wasm | §9.2 | ✅ | `world_id_ptr` (univrs/dol#78); `build-info.json`; `run.mjs`: `world_id_ptr` = VCIL header, build-info = lock = wasm, every link resolves |
| **New:** matches headless oracle | I10 | ✅ | `oracle.json`, `oracle.js`, the HUD "agrees" badge |
| **New:** matches nexus | I10 | ⏳ disabled | Pending a `vudo summon` world mode, and the orrery exceeds the per-run fuel cap (see claim 3) |

The RFC 0003 sections are in [the RFC](https://github.com/univrs/dol/blob/main/worlds/RFC/0003-correctness-execution-contract.md). Its section titles are plain lines, not markdown headings, so GitHub has no anchors for them: §1.3 (with I1 and I10), §2.2, §3.3, §8.2, §8.3, §9.2, §11.2, §12.2, §14.3 and §21.1.

## Suggested next steps: status

### (A) Provenance ✅

- univrs/dol#78 adds the optional `world.core.v1` export `world_id_ptr() -> i32`, which returns the 32 raw WorldId bytes of §9.2 and 0 before `init`. The ABI TOML notes declare it as OPTIONAL: hosts must not require it. The cube and orrery export it, and the goldens are unchanged.
- `demos/revendor.mjs` writes `build-info.json` (DOL version, dol commit, build id, toolchain, wasm SHA-256, and source paths) in the same step as `vendor.lock.json`. `_shared/vendor-check.mjs` fails if the two disagree.
- The page's Provenance panel has three parts:
  - **From the guest:** the WorldId, checked against the VCIL header and `oracle.json`.
  - **From the build:** DOL, the commit, the build id, and links to `world.dol`, the Spirit, the ABI and the RFCs, all pinned to that commit.
  - **Computed by this page:** sha256 of the wasm the page actually loaded, compared with the build value.

### (B) Cross-host hash agreement

**Headless oracle ✅.** `oracle.json` records the hash at every tick of two sessions:

- **scripted:** `orreryScript(0)`, ticks 1–739;
- **idle:** no authoritative input, ticks 1–600.

`run.mjs` recomputes the fixture on every run and fails on any difference. `--write-oracle` regenerates it on purpose.

The badge next to the hash says "matches headless oracle @ tick N" whenever the tick the page reaches is a fixture tick. That can be the live tick, a time-travel tick or a replay. It turns red on a mismatch. In the live session it compares only while the VCIL log has no command, that is, until someone walks. `?session=oracle` plays the scripted session in the page, with browser input to the guest switched off, and matches all the way to tick 739.

**Matches nexus ⏳.** The slot is disabled, with the reason in claim 3.

### (C) Presentation invariance ✅

`run.mjs` check "(C) no camera input, no inspector calls" runs the scripted session without the 109 camera-only events and without any `set_focus` or `inspect`. It gets the same hash and VCIL log as the session with them and as look variants 1–3. Those variants add `set_focus`, `inspect`, wheel, God view and drags. The hashes are recorded in `oracle.json` `presentation`.

## Pending (RFC 0004)

- **N4 follow-up:** a `vudo summon` world mode for comparing hashes with a node. In progress separately.
- **Orrery on a node:** needs the per-run fuel cap or the orrery's per-frame cost to change. Cube-sized worlds fit today.
- **D2/D3:** world behaviour in DOL. Today only `world.dol` data is DOL.
- **N5/D5:** Imaginarium listing.
- **Redeploy:** deploy vudo.univrs.io so the live wasm matches `build-info.json`.
