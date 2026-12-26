# God's Eye: demo note

This is the authoritative version of the God's Eye demo note. It was checked against the code and by running the oracles on 2026-12-05, and updated for the three-world picker and the recorded nexus runs on 2026-12-06. Every claim carries its evidence. Links into univrs-dol that show what runs (the `world.dol`, the Spirit, the ABI) are pinned to the commit the vendored wasm was built from. `node demos/godseye/run.mjs` fails if any univrs-dol link here stops resolving.

- **Demo:** https://vudo.univrs.io/demos/godseye/ (source `demos/godseye/`, shared host `demos/_shared/`).
- **Contract:** [RFC 0003](https://github.com/univrs/dol/blob/main/worlds/RFC/0003-correctness-execution-contract.md) v0.2.2 ("Correctness and Execution Contract", Version 0.2.2).
- **Baseline:** DOL 0.8.3 is the RFC's "Baseline compiler" and `[meta] dol_version` in the ABI TOML. The vendored univrs-dol commit is crate version 0.9.0.
- **Steps:** IDs such as D0 and N4 refer to [RFC 0004 §3, "Steps and owners"](https://github.com/univrs/dol/blob/main/worlds/RFC/0004-spirit-developer-path.md#3-steps-and-owners).
- **What runs:** three primitive worlds, chosen with the world picker (`?guest=orrery|cube|hello-dol`, orrery by default), all vendored from univrs-dol `fec32df` and run on the same browser host:
  - the **orrery**: [`world.dol`](https://github.com/univrs/dol/blob/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/spirits/orrery/world.dol) and [Rust](https://github.com/univrs/dol/tree/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/spirits/orrery/src);
  - the **cube**: [`world.dol`](https://github.com/univrs/dol/blob/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/spirits/cube/world.dol) and [Rust](https://github.com/univrs/dol/tree/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/spirits/cube/src);
  - **hello-dol**, written entirely in DOL: [`hello.dol`](https://github.com/univrs/dol/blob/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/spirits/hello-dol/hello.dol), compiled by dol straight to wasm ([Spirit](https://github.com/univrs/dol/tree/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/spirits/hello-dol)). It has no Rust;
  - the ABI [`vudo-world-v1.toml`](https://github.com/univrs/dol/blob/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/abi/vudo-world-v1.toml) at the same commit.

  `build-info.json` (orrery), `build-info-cube.json` and `build-info-hello-dol.json` record that commit, the DOL version, the build id, the track (`rust` or `dol`) and the wasm SHA-256. `demos/revendor.mjs` writes them, and the page shows the selected world's in the Provenance panel. The orrery and cube wasm were rebuilt for norms (univrs/dol #142): different bytes, the same state hash at every tick of the scripted and idle runs. hello.wasm was rebuilt by the single HIR emitter (univrs/dol #99): different bytes, the same state hash at every tick of the scripted and idle runs. hello.wasm was rebuilt by the single HIR emitter (univrs/dol #99): different bytes, the same state hash at every tick of the scripted and idle runs. hello-dol is 0.2.0 (dol #86/#87, merged as `2ec74ff`): its state hash is now a real SHA-256 written in DOL, and it adds a `state_bytes_ptr` export.
  - hello-dol exports only the core contract (`init`, `frame`, `tick`, `state_hash_ptr`, `world_tick`). The page says "not exported by this world" for the inspector, time travel, the VCIL replay and the WorldId instead of failing. The cube exports everything the orrery does.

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

**Accurate:** true for the cube and hello-dol. Both ran on a node with the exact wasm this page vendors and reached the same state hash. False for the orrery.

- N4 is live. Nodes run world Spirits headless through `vudo summon` (`POST /api/spirits` with `kind: "world"` and either `ticks` or `script`), with rendering off and a per-run fuel budget capped at 50,000,000.
- **Recorded runs** are in `nexus-runs.json`, a committed fixture. The page and the runner never call nexus, because its instance API needs auth. All runs were on nexus.univrs.io on 2026-12-06, author `126a7b4e…`.

  | world | package | session | tick | state hash | node fuel (local) | wasm |
  |---|---|---|---|---|---|---|
  | cube 0.1.1 | [`7f67e09b…`](https://vudo.univrs.io/play/7f67e09bd228cda6011d67162c2e79fe36e45309b9fd8b5214771cf31f862f93) | scripted; tag `prod-2026-12-05-n5a`, instance `f5db3f94-b669-4c11-9b0f-99173ca156d1` | 634 | `b4bffdcb…` | 25,201,863 (25,201,638) | `7959ff19…`, the vendored dol `cube.wasm` |
  | hello-dol 0.2.0 | [`c0e6d269…`](https://vudo.univrs.io/play/c0e6d2699ca2e4a9b4cc8c2c69e895bac2ae20e0d9b6fb577b53fc9d61f3fa93) | `init` + `tick()` × 600; tag `prod-2026-12-05-n5b1`, instance `d05cb4d7-a2c5-483c-8cea-2a422b812808` | 600 | `9a8bfb78…` | 14,224,760 (14,224,697) | `673c8b56…`, the vendored `hello.wasm` |
  | cube 0.1.0 (history) | [`559d6935…`](https://vudo.univrs.io/play/559d693526ecdf76b3fadbae7426047ec9c468d2c13f89c0a55a991fdf36aec1) | scripted; tag `prod-2026-12-05-n4b`, instance `1b5dc9de-97b6-4cda-9045-1067174ad656` | 634 | `b4bffdcb…` | 21,764,988 | `9d7016e1…`, the world template's cube from `vudo new --template world` at vudo `7035c8c`, not the vendored build |
  | hello-dol 0.1.0 (history) | [`87e7d8e2…`](https://vudo.univrs.io/play/87e7d8e2178e4204a8699ec376da7f455570b3a39163508360e77bc2add9b216) | `init` + `tick()` × 600; tag `prod-2026-12-05-n4b`, instance `da7612f4` (only this prefix was reported) | 600 | `4a077a2d…` | 75,955 | `1c67ecad…`, hello-dol 0.1.0 at dol `16edcca` ("digest v0" state hash) |

- **Cross-host agreement on nexus is TRUE for the cube and hello-dol, with the exact vendored builds.**
  - cube@0.1.1 and hello-dol@0.2.0 ran the same wasm bytes this page loads.
  - Each run's state hash equals the univrs-dol golden at that tick and the page's headless oracle (`run.mjs` checks both).
  - The badge reads "matches nexus" when the page's oracle session reaches cube tick 634, or its ticks session reaches hello-dol tick 600.
- **Fuel:** node fuel is 225 (cube) and 63 (hello-dol) above the local VUDO VM run. That is a known metering overhead from per-chunk outcome reads, fixed in univrs/network#58 but not yet deployed. It does not affect the state hash, and the runner does not fail on it.
- **The earlier runs are kept as history.** cube@0.1.0 ran the template build: the same hash, other bytes. hello-dol@0.1.0 ran the 0.1.0 wasm, whose goldens the runner checks at dol `16edcca`.
- **Cross-host agreement is still FALSE for the orrery.** An orrery frame peaks near 2.4·10⁸ fuel, far over the 50M cap, so it has not run on a node and no orrery package is published. The cube needs about 25.2M fuel for its scripted session ([`world.dol`](https://github.com/univrs/dol/blob/fec32df7bf8b493350a0ce70109a904ade01026f/worlds/spirits/cube/world.dol)).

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
| **New:** world picker: orrery, cube, hello-dol | §2.2 | ✅ | `guests.js`; `run.mjs` section 5 reproduces each world's goldens, oracle and render invariance on this host; `smoke.mjs` loads each world through the picker and reaches its golden |
| **New:** matches nexus | I10 | ✅ cube · ✅ hello-dol · ✗ orrery | `nexus-runs.json`, `oracle.js` `nexusVerdict`. cube@0.1.1 and hello-dol@0.2.0 ran the vendored wasm on a node and reached the same hash at the same tick. The orrery is over the fuel cap. See claim 3 |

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

Each world has its own fixture: `oracle.json` (orrery), `oracle-cube.json` and `oracle-hello-dol.json`. hello-dol has no `set_replay`, so its scripted fixture holds the ticks its scripted frames reveal (the page plays the same frames on the same clock), and its live session counts as idle until a key reaches it (only keys change its state). The page also has a **ticks** session (`?session=ticks`): `init`, then `tick()` once per display frame to tick 600, the idle oracle and `vudo summon --ticks 600`.

**Matches nexus ✅ (cube, hello-dol), ✗ (orrery).** The badge compares the page's session, tick, wasm SHA-256 and state hash with `nexus-runs.json`. It is green only when all four agree, links the recorded run (date, tag, instance) and the play page, and otherwise says why not: no node run for this world or session, the run's tick not reached yet, another wasm build, or the orrery's fuel cap.

### (C) Presentation invariance ✅

`run.mjs` check "(C) no camera input, no inspector calls" runs the scripted session without the 109 camera-only events and without any `set_focus` or `inspect`. It gets the same hash and VCIL log as the session with them and as look variants 1–3. Those variants add `set_focus`, `inspect`, wheel, God view and drags. The hashes are recorded in `oracle.json` `presentation`.

## Pending (RFC 0004)

- **Orrery on a node:** needs the per-run fuel cap or the orrery's per-frame cost to change. Cube-sized worlds fit today.
- **D3:** world behaviour in DOL for the orrery and cube. Today their `world.dol` is data and the behaviour is Rust; hello-dol shows the D2 path (a whole world in DOL) works.
- **N5/D5:** Imaginarium listing.
- **Redeploy:** deploy vudo.univrs.io so the live wasm matches `build-info.json`.
