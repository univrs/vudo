# VUDO demos: primitive Spirits

Local, build-free browser checks that each DOL / DOLOS / VUDO VM step works. Each directory here is one **primitive Spirit**. Every value a page shows comes from real code running in the browser: hashes, status codes, pass/fail. Nothing is mocked.

```bash
python3 -m http.server -d demos 8080   # then open http://localhost:8080/
```

| Spirit | Proves | Headless runner |
|--------|--------|-----------------|
| [`world-kernel/`](world-kernel/) | RFC 0.2.2 §21.1, §21.5, Appendix A. The Track A kernel compiled to `wasm32-unknown-unknown` reproduces every committed native golden hash. | `node demos/world-kernel/run.mjs` |
| [`abi-conformance/`](abi-conformance/) | RFC 0.2.2 §21.4 (the browser half of item 9), §10, §11, §14.2. The browser `vudo_world_v1` host passes all shared fixtures and the ported native-only checks. | `node demos/abi-conformance/run.mjs` |
| [`cube/`](cube/) | RFC 0003 P4 (§3.5, §11.2, §12.1, §14). The DOL cube Spirit (`univrs-dol worlds/spirits/cube/cube.wasm`) renders through real WebGPU or WebGL2 behind `host_gpu_*`. With rendering denied or unavailable it keeps ticking to the same hash. A headless replay of the recorded input reproduces the live hash and the guest's `VCIL` kernel-input log, and the scripted session reaches the univrs-dol golden. | `node demos/cube/run.mjs` |
| [`godseye/`](godseye/) | RFC 0003 P5 (§3.5, §8, §11.2, §12, §14). A seeded star system from a 1 m avatar to 10^10 m in i64 sectors. Instanced rendering of every RenderPacket item, Profile B overlays (sector grid, orbit trails, labels, scale bar, top-down minimap) drawn from the guest's InspectorFrame, an entity inspector, and time travel: guest snapshots plus `set_replay` of the guest's VCIL log reproduce the hash recorded live at any past tick. Camera input, `set_focus` and `inspect` never move the hash. | `node demos/godseye/run.mjs` |
| [`player/`](player/) | RFC 0004 D1c; RFC 0003 §3.5, §8, §11.2, §14. The world player that `vudo serve` embeds (`include_bytes!` of `player/` and the `_shared` files it imports). It plays any world Spirit with WebGPU or WebGL2, live input, a HUD with the committed state hash, inspector and timeline, and replays the `vudo.toml` sessions rendered and headless against their goldens. Here it plays `project.json`: the vendored cube and the world template's sessions, kept identical to what `vudo serve` generates by `vudo/vudo_cli/tests/serve.rs`. | `node demos/player/run.mjs` |
| [`nexus-polis/`](nexus-polis/) | RFC 0003 §3.5, §11.2, §14. The Nexus Polis Commons city (400 people, 1,000 days), written entirely in DOL. 23 of the 288 published rule sets reach the final hash and score of the original Rust study (`--all` runs every one); drawing it, denying drawing and setting the rules by key never change the hash. The page draws with `draw.js`, the same file npc.univrs.io uses, because the gold lines, red lines and fading dots carry meaning. | `node demos/nexus-polis/run.mjs` |
| [`principle-zero/`](principle-zero/) | RFC 0003 §3.5, §11.2, §14; DOL rule checks (RFC 0007). "The only constant is natural change": one object that is a thing from the front and that thing over time from the side. Three rules run inside the world after every tick, and each break is an event in its log at the exact tick. Turning the room or denying drawing never changes the hash. | `node demos/principle-zero/run.mjs` |
| [`principle-one/`](principle-one/) | As above, with four rules. "A form holds while everything in it changes": 64 lights on the Lorenz attractor (ρ = 28, σ = 10, β = 8/3) in 64-bit integers, so chaos, which magnifies any rounding difference, still ends in the VUDO VM's hash. | `node demos/principle-one/run.mjs` |

Each runner exits non-zero on any failure and writes `last-run.json`. The catalog page (`index.html`) shows that file as the Spirit's status badge.

## Layout

- `_shared/vudo-host.js`: the browser `vudo_world_v1` host. It is a plain ES module with JSDoc types and needs no bundler. It uses only the `WebAssembly` API, so it runs unmodified in browsers and in Node. It mirrors `univrs-dol/worlds/host/native` operation by operation. By default `host_gpu_*` is the headless fake: it validates, keeps the handles and records the packets. `setGpuBackend()` attaches a real renderer, and `setPointerLockAdapter()` attaches the Pointer Lock API (see "Rendering backends" below).
- `_shared/gpu-webgpu.js` and `_shared/gpu-webgl2.js`: the real renderers. WebGPU is preferred. The page loads WebGL2 lazily with a dynamic `import()`, only when WebGPU is missing or its device is lost. `_shared/gpu-common.js` holds the shared record decoding and matrix math; it is pure and tested by `cube/run.mjs`.
- `_shared/browser-io.js`: surface size and DPR for `host_surface_info`, keyboard, pointer, wheel and focus events as InputEvent v1 records, and the pointer-lock adapter.
- `_shared/spirit-run.js`: the world runtime every world page and runner shares (moved from `cube/cube.js`, which re-exports it). `SpiritRun` wraps one guest instance on a `WorldHost`, records the host-results log for headless replay, and exposes the optional P5 exports (`takeSnapshot`, `restore`, `setReplay`, `inspect`, `setFocus`).
- `_shared/inspector.js`: InspectorFrame v1 parsing and the integer-first position math (`deltaM`, `relToSector`, parent chains).
- `_shared/overlay.js`: the Profile B overlays drawn on a 2D canvas above the GPU canvas, plus their pure math (camera from the packet, projection, grid steps, f32 error budget).
- `_shared/timeline.js`: live hash recording, periodic guest snapshots, and `travelTo` (restore the nearest snapshot, `set_replay` the VCIL log, tick forward, compare with the recorded hash).
- `_shared/gpu-shaders.js`: the WGSL and GLSL sources of the instanced pipeline and the sky, side by side.
- `_shared/sha256.js`: synchronous SHA-256. Host imports are synchronous, and WebCrypto is async-only.
- `_shared/abi-toml.js`: a parser for the TOML subset used by the ABI file, plus the guest WAT generator, which matches the native harness.
- `_shared/soul.css` and `_shared/soul.js`: the Univrs visual soul. `soul.js` contains the theme code and the mycelium canvas, ported from `univrs.io/js/main.js`.
- `_shared/vendor-check.mjs`: the Node drift check. It compares vendored files with `vendor.lock.json` and with the sibling `univrs-dol` checkout.

## Sibling-repo assumption

`univrs-dol` is expected next to this repo, for example `~/repos/univrs-dol` and `~/repos/univrs-vudo`. It must be on a branch that has `worlds/` (`feat/world-kernel-v1` or later). Set `UNIVRS_DOL_DIR` to override the location.

- **Serving and the runners do not need it.** The built `.wasm`, the guests and the vendored fixtures and goldens are all committed. If the sibling repo is missing, the runners print `SKIP` for the source-drift half and still check the vendored copies against their lock.
- **Rebuilding `world-kernel/world_kernel.wasm` (`world-kernel/build.sh`) needs it.** The shim crate has a path dependency on `../../../../univrs-dol/worlds/kernel`.

If the checkout's working tree does not match a lock entry (for example, it is on a branch that predates the file), `vendor-check.mjs` also reads the file at the lock's `source_commit` with `git show`. A match there passes with a `WARN` detail.

Vendored files are never re-blessed here. A drift failure means re-vendor on purpose: copy the file, update `vendor.lock.json` (`sha256` and `source_commit`), and review the diff.

`nexus-polis/` is the exception: its Spirit is not in `univrs-dol`, so it has no `vendor.lock.json`. `nexus-polis/vendor/golden.json` pins the SHA-256 of `city.wasm`, and the runner checks it.

## How to add a demo (Spirit)

1. Make a directory `demos/<name>/` with a plain name. Do not invent a namespace.
2. Add `index.html`. Copy the head and ambient layers from an existing page: `soul.css`, the canvas, grain and vignette, and the `initSoul()` module call. Keep the UI to dense data panels and use no marketing copy. Put the page background on `html` only.
3. Put the logic in an ES module (for example `<name>.js`) that the page and the runner share. It may use only the `WebAssembly` API and plain JS, with no DOM and no Node built-ins, so both can import it unchanged.
4. Add `run.mjs` as the headless oracle. It runs the same module under Node, prints PASS/FAIL lines, writes `last-run.json` with at least `{ ok, node }`, and exits non-zero on failure. Include negative oracles, meaning things that must be rejected.
5. Vendor every upstream fixture or golden under `demos/<name>/vendor/` and record each one in `vendor.lock.json` (`vendored`, `source`, `sha256`). Call `checkVendored()` from `run.mjs`.
6. Commit build outputs (`.wasm`) so serving needs no build. Add a `build.sh` or `build-*.mjs` that regenerates them, and have the runner detect drift between the sources and the outputs.
7. Add a card to the `SPIRITS` array in `demos/index.html` with the name, a one-line purpose, the RFC sections it proves, and a summary taken from `last-run.json`.
8. Add a row to the table above.
9. Verify the work: run the runner, serve the directory, and load the page in a browser. Check that there are no console errors in either the dark or the light theme.

## The cube demo (P4)

- **Guests.** `cube/vendor/cube.wasm` is the DOL cube Spirit and the default. `cube/dev-guest/cube-dev.wasm` is a DEV STAND-IN written in WAT (generated by `dev-guest/gen.js`, assembled by `dev-guest/build.mjs`). It proved the renderer before the Spirit existed and stays selectable (`?guest=dev`). Choose the backend with `?backend=auto|webgpu|webgl2|none`.
- **Loop (§3.5).** The cube is guest-driven: the page calls `frame()` once per `requestAnimationFrame`, and the Spirit runs the 60 Hz accumulator itself from `host_time_monotonic_us` (250 ms clamp, at most 4 catch-up steps, backlog dropped on overload). The dev guest is host-driven: `cube.js` `FrameLoop` runs the same accumulator, calls `tick()` n times, then calls `frame(alpha_q16)`.
- **Replay.** `SpiritRun` records the order of export calls and every nondeterministic host result the guest consumed: input snapshots, clock readings and pointer-lock statuses. "Replay headless" re-issues them on a fresh instance with the fake GPU and every capability granted, then compares the state hash. For the cube it also compares the guest's own `VCIL` kernel-input log byte for byte. Render statuses are not replayed, so a Spirit whose state depended on rendering would fail.
- **Golden.** `cube/scripts.js` ports the scripted session from univrs-dol `worlds/host/native/tests/spirit_cube.rs`. `run.mjs` requires the final hash to equal `vendor/script_state_hash.hex` at tick 634.

## The God's Eye demo (P5)

- **Guests.** `godseye/vendor/orrery.wasm` is the DOL orrery Spirit (univrs-dol `worlds/spirits/orrery`, vendored with `vendor.lock.json`) and the default: 1,064 entities (a star, 8 planets out to 1.3·10⁹ m, 14 moons, 1000 asteroids, a ground patch with an avatar, and 39 invisible frame pivots). `godseye/dev-guest/orrery-dev.wasm` is a DEV STAND-IN written in Rust (`dev-guest/src`, built by `dev-guest/build.sh`, checked for drift by the runner when cargo is present). It let the page be built before the Spirit existed and stays selectable with `?guest=dev`, under a neutral "DEV stand-in guest" badge.
- **Worlds.** The world picker (`?guest=`) also loads the two other primitive worlds, vendored into `godseye/vendor/` by the same lock: the **cube** (`cube.wasm`, `world.dol` + Rust; inspector and time travel work as for the orrery) and **hello-dol** (`hello.wasm`, written entirely in DOL, compiled by dol, no Rust). hello-dol exports only `init`, `frame`, `tick`, `state_hash_ptr` and `world_tick`, so the inspector, time travel, VCIL replay and WorldId say "not exported by this world". Each world has its own `build-info*.json` (written by `revendor.mjs` from the lock's `build_info` array, with `track` `rust` or `dol`) and its own headless-oracle fixture (`oracle.json`, `oracle-cube.json`, `oracle-hello-dol.json`).
- **Sessions.** `live` (your input), `oracle` (`?session=oracle`, the world's scripted session from `scripts.js` on a manual clock, browser input off) and `ticks` (`?session=ticks`: `init`, then one `tick()` per display frame to tick 600, plus a `frame()` on a clock that never advances, which only draws).
- **Controls (orrery).** W/A/S/D walk relative to the camera's quantized heading, Shift runs, the wheel zooms 1 m to 10¹⁰ m, a primary drag orbits, a secondary drag pans across sectors, F follows the avatar, G toggles the God view. The heading is part of the logged `Move` command, so yawing *while walking* changes the hash by design; every other camera input (wheel, pitch, pan, F, G, yaw while standing), `set_focus` and `inspect` never does.
- **Loop.** Guest-owned (vudo-world-v1.toml world.core.v1 notes): the page calls `frame()` once per `requestAnimationFrame` and the guest runs the §3.5 accumulator from `host_time_monotonic_us`.
- **Per frame.** `frame()`; then `inspect()` for the InspectorFrame of the same tick; the selection highlight is matched to its packet item; `present()`; the overlays draw from the packet camera and the InspectorFrame; the timeline records the hash.
- **Interpolation and distance compression.** The InspectorFrame holds committed positions, but the packet draws the state interpolated from tick − 1 with its `interpolation_alpha`. When the page saw tick − 1 (the frame ran one tick or none), `interpolateFrame(prev, frame, alpha)` repeats the guest's interpolation in integers so markers sit on the geometry; after a frame that ran two or more ticks it falls back to the committed positions for that frame. The orrery also draws bodies farther than R = max(1 km, 8 × zoom distance) from the eye at R(1 + ln(d/R)) along the same ray. Projected markers are unaffected because the ray is kept. `matchItem` therefore matches records to items by direction from the eye, not by position.
- **Precision readout.** For every on-screen entity the HUD computes the worst on-screen error of the camera-relative f32 coordinates the GPU gets (|p|·2⁻²⁴ converted to px at its depth) and what a naive global f32 position would cost. It also gives the worst metre error among bodies within 4 km of the eye, which the orrery draws true to scale (f32 error under 1 mm). Bodies farther away may be distance-compressed, so only their direction, and hence the px figure, applies.
- **Time travel.** Every 120 ticks the page calls `snapshot()` and keeps the bytes; after every live frame it records the guest's state hash for the tick it observed (a frame may commit up to 4 ticks; unobserved ticks have no recorded hash and scrub targets snap to observed ones). Clicking the strip pauses the live instance and drives a second instance on a frozen manual clock: `restore(len)` of the nearest snapshot, `set_replay(len)` of the live VCIL log, `tick()` up to the target. The badge is green ("deterministic") when the reached hash equals the recorded one and red ("mismatch") otherwise. "Return to live" disposes the travel instance, re-announces the live resources to the renderer and resumes.
- **Replay headless.** Runs both the host-results replay (`replayHeadless`, as on the cube page) and the guest's own VCIL replay from init, and compares both with the live hash.
- **Runner.** `godseye/run.mjs` runs every guest. For the orrery, `scripts.js` ports `script(look)` from univrs-dol `worlds/host/native/tests/spirit_orrery.rs`: 700 frames, extra `tick()` calls and a 300 ms hitch. The final hash must equal `vendor/script_state_hash.hex` at tick 739, and the InspectorFrame after the o07 session must hash to `vendor/inspector_frame_t121_sha256.hex`. Both goldens are reproduced on this browser host.

  The runner also checks:
  - InspectorFrame parsing: synthetic frames with i64 extremes, a cycle, and malformed frames.
  - Overlay math: BigInt deltas stay exact past 2^53 m, and grid steps adapt. Every drawable entity, interpolated at the packet alpha, lies on its packet item's ray, and markers land within 0.5 px of the geometry.
  - Instanced batching and packet validity.
  - Render denied, unavailable and toggled all give the same hash.
  - Both replays, and snapshot/restore/continue in place and into a dirty instance.
  - Time travel at seeded random ticks.
  - The look variants: wheel, God view, pitch, yaw while standing, `set_focus` and `inspect` leave the hash and the VCIL log unchanged.
  - The same session with no camera input and no inspector calls gives the same hash and VCIL log (C).
  - `world_id_ptr` equals the VCIL header's WorldId. `build-info.json` agrees with the lock and the wasm. Every univrs-dol link in `build-info.json` and `NOTE.md` resolves at the commit it names.
  - `oracle.json` equals a fresh headless run: the hash at every tick of the scripted session (1 to 739) and of an idle session (1 to 600), and the presentation variants. `--write-oracle` regenerates it on purpose.
- **Provenance.** This panel shows three things side by side, without mixing them:
  - **From the guest:** the WorldId from the optional `world_id_ptr` export (RFC 0003 §9.2), checked against the VCIL header.
  - **From the build:** `build-info.json`, written by `revendor.mjs`: DOL version, dol commit, build id, toolchain, the wasm SHA-256, and `world.dol`, ABI and RFC links pinned to that commit.
  - **Computed by this page:** sha256 of the wasm it loaded. The badge is red if that hash differs from `build-info.json`.
- **Headless oracle (I10).** The badge next to the hash compares the reached tick and hash (live, time travel) with `oracle.json`:
  - Live: the idle session, while the VCIL log has no command.
  - `?session=oracle`: plays the scripted session on a manual clock with browser input to the guest off, so every tick matches.

  The "matches nexus" badge compares with recorded node runs in `godseye/nexus-runs.json` (the page never calls nexus). It is green only for the same world, session, tick, wasm SHA-256 and state hash: the cube's oracle session at tick 634 (cube@0.1.1) and hello-dol's ticks session at tick 600 (hello-dol@0.2.0), both runs of the vendored wasm. Runs of earlier builds stay in the fixture as history; a vendored build without its own run shows "no node run for this build yet". The orrery has no run (fuel cap). See `godseye/NOTE.md`.
- **Runner, other worlds.** `run.mjs` section 5 plays the cube and hello-dol scripted sessions to their dol goldens (634 and 621), hello-dol's `init + tick() × 600` to its golden, checks render denied/unavailable, the host-results replay, the export degrade states, and recomputes their oracle fixtures. Every world's ticks session must equal its idle oracle tick by tick. Section 6 checks `nexus-runs.json`: a run of the vendored wasm has the golden and oracle hash at its tick and gives "matches nexus"; a historical run (`dol_commit`) matches the wasm and golden at that dol commit; node fuel is recorded next to the local figure, and the runner does not fail on it.
- **Note.** `godseye/NOTE.md` is the audited demo note: what is true, the evidence, and what is pending.

  Negative oracles:
  - Dropping the orbit before the run changes the hash: the heading is part of the logged command.
  - Removing WASD changes the hash.
  - A tampered VCIL record is a mismatch.
  - Corrupted and truncated snapshots are rejected.
  - `set_focus` rejects unknown and stale ids.

### World Spirits: the export contract and how to plug in

A world Spirit that exports the following gets the shared overlay, inspector and timeline for free. All exports return `i32` unless noted; pointers stay valid until the next call into the guest.

| export | meaning |
|---|---|
| `memory`, `init()`, `tick()`, `frame()` | world.core.v1. `frame()` runs the guest-owned §3.5 loop and presents. |
| `state_hash_ptr()` | pointer to the 32-byte committed state hash (mandatory since univrs-dol `8b717df`). |
| `world_tick() -> i64` | committed tick. |
| `snapshot()`, `snapshot_ptr()` | canonical snapshot length, then its bytes. |
| `scratch_ptr(len)` | a guest buffer of at least `len` bytes, or 0. |
| `restore(len)` | restore from the snapshot in scratch; returns a status. |
| `input_log_ptr()`, `input_log_len()` | the VCIL kernel-input log. |
| `set_replay(len)` | read a VCIL log from scratch; later `tick()` calls consume it. |
| `set_focus(index, generation)` | presentation only; `0xFFFFFFFF` clears. |
| `inspect()`, `inspect_ptr()` | InspectorFrame v1 length, then its bytes (layout in `_shared/inspector.js`). |
| `render_status()` | status of the last render-family call. |

To add a world page:

1. Create the run with `SpiritRun.create(bytes, {host})` from `_shared/spirit-run.js`. Check `missingTravelExports(run)` from `_shared/timeline.js`: time travel is offered only when nothing is missing.
2. Make the backend deferred and set the look: `backend.setDeferred(true)`, `backend.setLook({background: 'space'})`.
3. Each `requestAnimationFrame`:
   - `run.frame()`, then `timeline.observe(run)`.
   - `frame = parseInspectorFrame(run.inspect())`, then `trails.observe(frame)`.
   - Keep the previous frame if it is at tick − 1, and compute `drawn = interpolateFrame(prev, frame, backend.pending.alpha)`.
   - `backend.present({highlight: matchItem(backend.pending, relToSector(drawn.byKey.get(selected).pos, backend.pending.cameraSector))})`.
   - `overlay.draw({packet: backend.pending, frame: drawn, trails, selected, hover, show})`.
4. Selection: `overlay.pick(x, y)` on a click, then `run.setFocus(index, generation)`. The inspector panel needs only the InspectorFrame (`parentChain`, `deltaM`, `kindName`).
5. Time travel: `travelTo(travelRun, timeline, run.kernelLog(), tick)` on a second instance with a `ManualClock` that never advances, so its `frame()` presents without ticking.
6. Copy `godseye/run.mjs` sections 2 to 4 for the runner; they only use the export contract.

Kinds are 1 star, 2 planet, 3 moon, 4 asteroid, 5 avatar, 6 ground and 7 frame (orbit pivots and tilts, never drawn). Kind 0 is a body without a spatial component. Unknown kinds keep their number and get a neutral style. The Spirit side, meaning how to write a world Spirit on the shared runtime, is described in univrs-dol `worlds/spirits/runtime/README.md`.

## The principle rooms

`principle-zero/` and `principle-one/` are design principles as playable worlds, written entirely in DOL (univrs-dol `examples/zero_change.dol` and `examples/one_principe_lorenz.dol`, vendored with `vendor.lock.json`).

- **Norms.** DOL has no syntax for obligation and prohibition yet (roadmap L5), so each "must" and "must not" is a `rule` with `holds { }` checks. The world records a broken rule and does not stop. Principle 0's "the past is erased" can also be enforced: the world then refuses the act and logs an observable event. Rules are numbered in byte order of their names, not in source order.
- **Files.** `page.js` draws the page from the world's state and event log. `room.js` is shared with `run.mjs`: a world without a screen, recorded sessions and the event log. `vendor/golden.json` pins the source, the wasm and the hashes that `vudo test` reached; `vudo.toml` holds the same goldens.
- **The page** keeps its own full-screen look instead of the shared panels, because the room is the content. On load it replays a recorded session without a screen and shows whether it ended in the VUDO VM's state.
- **Building.** `build.sh` needs the `dol` 0.9.0 tool. `vudo build` carries the same compiler, but reads `src/main.dol`, and the source here is vendored in `vendor/`.
- **Publishing to a node.** `manifest.toml` names the univrs author key (`126a7b4e…`), the key `principle_zero` and `principle_one` are published under on nexus.univrs.io; to publish your own copy, put in your public key (`vudo keygen`). Publish with `vudo publish --no-build`, so the published wasm is the vendored DOL 0.9.0 build. A node caps one run at 50 million fuel, so Principle 1 has the shorter `node.script.json` for `vudo summon --golden node-session`.

## The world player (`vudo serve`, RFC 0004 D1c)

- **One source.** `player/index.html`, `player/player.js` and `player/session.js` are the page `vudo serve` serves at `/`, `/player.js` and `/session.js`; the `_shared` files are served at `/_shared/`. Both are embedded in the `vudo` binary with `include_bytes!` (`vudo/vudo_cli/src/commands/serve.rs`), so there is no copy to drift. A unit test there checks that every module the page imports, including the lazy renderer imports, is embedded.
- **Project.** The page loads `project.json` next to itself (`vudo-player-project/1`): the wasm URL and SHA-256, the capabilities to grant (the manifest's plus `[run] capabilities`; every other family is denied), and the sessions (`[run]` first, then each `[[test.golden]]`). `vudo serve` generates it; `player/project.json` is the static one for this catalog demo.
- **Sessions** run on a manual clock exactly as `vudo test` drives them (`session.js` mirrors `vudo_vm::world::driver`): `script`, `frames`, `ticks` and `replay` (VCIL). The page autoplays the first session rendered (`?play=live|<name>`, `?speed=1|4|max`) and replays every golden headless on load. Then **Play live** switches to the system clock and browser input.
- **Smoke.** `smoke.mjs` requires player pages to end their autoplayed session on the golden tick and hash with a GPU backend. With a `vudo` binary (`$VUDO_BIN`, or `vudo/target/{debug,release}/vudo`) it also runs the real `vudo serve` on a world-template project (page `vudo-serve`) and on the vendored hello-dol.wasm, a DOL-only world with no time-travel exports (page `vudo-serve-dol`). Without a binary those pages are skipped, or fail with `SMOKE_REQUIRE_VUDO=1`. CI builds `vudo_cli` and sets it, so in CI they always run.

## Rendering backends (P4, P5)

A backend is a plain object with `createMesh`, `createTexture`, `createMaterial`, `destroy`, `submit` and `reset`. `vudo-host.js` calls it only after the host has validated the call and committed the change, and it passes host-owned copies. It never sees guest memory. Backend exceptions are logged and swallowed, so a backend can never change a status code or skip validation. `cube/run.mjs` checks this with a recording backend and with one that throws on every call. When a backend is attached mid-run, the host re-announces the live resources to it. The page uses this to swap a lost WebGPU device for WebGL2.

- **Resources.** A MeshDesc becomes vertex and index buffers. Both vertex formats are expanded to position, normal and uv. Format 1 has no normals, so the shader uses the flat face normal. A TextureDesc becomes an `rgba8unorm`(-`srgb`) texture. A MaterialDesc becomes a base colour plus a texture binding.
- **Drawing (P5).** Items are batched by (mesh, material) in first-appearance order and drawn with one instanced call per batch (`buildBatches` in `gpu-common.js`): WebGPU `drawIndexed(count, instances, 0, 0, firstInstance)`, WebGL2 `drawElementsInstanced` with the instance attributes re-pointed per batch (WebGL2 has no base instance). Per-instance data is 48 B (translation, emissive flag, rotation, scale, highlight flag); the vertex shader rebuilds T·R·S and uses R·S⁻¹ for normals. Opaque and mask batches go first, then blend batches. Depth testing is `less` with back faces culled (front faces CCW). There are no compute shaders and no indirect draws (RFC 0003 §14.3). 1010 items take 9 instanced draws plus one sky draw.
- **Lighting (P5).** Up to 4 directional lights and 16 point lights, plus ambient. Point lights use the glTF KHR_lights_punctual falloff (intensity / d², with the range window when `range` > 0). An item whose bounding sphere contains a point light is drawn self-lit, so a star mesh around its own light is not black. Shading is done in eye-relative coordinates, so flat normals from screen derivatives stay clean 10⁹ m from the sector origin. Colours pass a soft shoulder above 0.8 instead of a hard clamp.
- **Depth (P5).** Depth is logarithmic in view distance (`frag_depth` / `gl_FragDepth`, coefficient 1 / log2(far + 1) from the packet's projection), so one frame holds a 1 m avatar and a 10¹⁰ m system without z-fighting. Clipping still uses the packet's matrix. An orthographic projection falls back to normal depth.
- **Background (P5).** `setLook({background: 'space'})` makes the host draw a sky: a dark gradient, a faint warm band, and three procedural star layers on a cube-face grid with solid-angle compensation, sized from the screen-space derivative of the view direction so stars stay 1 to 2 px at any zoom. The default stays the plain clear colour (the cube page).
- **Deferred present and highlight (P5).** `setDeferred(true)` keeps the last validated packet and draws it on `present({highlight})`. The God's Eye page reads the InspectorFrame of the same tick first and passes the index of the item that matches the selected entity (`matchItem`), which gets a gold rim. Only validated packets are drawn, and the backend still never sees guest memory or decides a status.
- **No GPU.** If neither WebGPU nor WebGL2 is available, or the device is lost with no fallback, `world.render` becomes UNAVAILABLE. Render calls return `RESOURCE_UNAVAILABLE`, the Spirit keeps ticking, and the page shows it (§11.2).
- **Headless WebGPU.** In headless Chromium under WSL, WebGPU devices work but canvas presentation loses the device ("A valid external Instance reference no longer exists"). The page then falls back to WebGL2 on a fresh canvas. The WebGPU backend was verified by rendering into an offscreen texture and reading it back.

### Conventions

These are in the ABI TOML notes since univrs-dol `8545342` (InputEvent and RenderPacket):

- **Keys.** `code` is the USB HID usage ID (Keyboard/Keypad page 0x07), mapped from `KeyboardEvent.code`, never from `.key`. `browser-io.js` maps every key on a standard 104/105-key keyboard. Unmapped keys send code 0. Key auto-repeat is not forwarded.
- **Pointer.** `x` and `y` are canvas-relative physical pixels (CSS pixels × DPR). While the guest holds the pointer lock (`host_pointer_lock(1)` returned SUCCESS), `pointer_move` carries the delta instead. Buttons use DOM `MouseEvent.button` numbering.
- **Wheel and focus.** The wheel reports 1/1000 line with the DOM sign; pixel deltas count 100/3 CSS pixels per line. Focus is `x` = 1 (gained) or 0 (lost).
- **Clip space and colour.** `projection_matrix` maps clip z to [0, 1]. The WebGL2 backend remaps it with z' = 2z − w. Colour byte 0 is R, and colours are sRGB-encoded.

These were this host's choices in P4. univrs-dol `8b717df` (P5) adopted all three into the ABI TOML notes, unchanged:

- **Modifiers.** Bit 0 = Shift, 1 = Ctrl, 2 = Alt, 3 = Meta.
- **Light direction.** `RenderLight.vector` is the direction the light travels (glTF). Point-light shading is optional for v1 renderers; this one does it.
- **Pointer lock.** `host_pointer_lock` is synchronous, but the Pointer Lock API is asynchronous and needs a user gesture. With no transient user activation the call returns CAPABILITY_DENIED. Otherwise it returns SUCCESS once the request is accepted, and the browser lock follows a frame later. A lock that lands after the guest already released it is dropped.

## Known divergences from the native host

These are browser platform differences. All of them are handled, and none changes a fixture result.

- **Untyped JS imports.** WebAssembly links a guest that imports `host_gpu_destroy` as `(i64) -> i32` against a JS function. `instantiate()` in `vudo-host.js` therefore parses the guest's type and import sections first and rejects unknown names and wrong signatures with `LinkError`. This is the browser form of the native linker's TOML check. The `a01` checks record that raw `WebAssembly.instantiate` would have linked the bad guests.
- **No `Drop`.** Handle slot tables are realm-wide, one per family, and each slot records its owning instance. `WorldHost.dispose()` frees the slots an instance still owns. An instance that is never disposed keeps its slots until the realm ends; it does not limit how many instances can be live.
- **SHA-256 is computed at insert time** for raw or integrity-failure assets, not at poll time. The bytes are a host-owned copy, so the result is identical.
- **The real clock is `performance.now()`** in microseconds, clamped to be non-decreasing. Fixtures use a manual clock.
- **`world.physics`, `world.identity` and `world.storage` are REGISTERED**, the same as native. `host_crypto_verify` stays unimplemented until §10.5 gains a signature-invalid status.

## CI and catalog

Every demo is a permanent, blocking CI gate (job `demos · all runners + browser smoke` in `.github/workflows/ci.yml`). DOL, DOLOS and the VUDO VM may evolve, but they must stay backwards compatible with every demo here. When a demo breaks, fix it; do not delete or skip it.

### `demo.json`

Each `demos/<id>/` directory (any subdirectory not starting with `_` or `.`) must have a `demo.json` that validates against [`demo.schema.json`](demo.schema.json):

```json
{
  "id": "cube",
  "title": "Cube Spirit",
  "summary": "One line: what the demo proves.",
  "spirit": "cube",
  "phase": "P4",
  "rfc": ["§3.5", "§11.2"],
  "entry": "index.html",
  "runner": "run.mjs",
  "order": 30,
  "tags": ["presentation"]
}
```

- `id` equals the directory name. `spirit` is the DOL Spirit the demo runs, or `null` (kernel or conformance harness). `phase` is the RFC 0003 §23 roadmap phase. `rfc` lists RFC 0003 (v0.2.2) sections, as `§N.N` or `Appendix X`.
- `entry` and `runner` are paths relative to the demo directory and must exist. `order` is the catalog sort key and must be unique; existing demos use steps of 10.
- The runner's `last-run.json` must have `ok` (true only on success) and counts as `passed`/`total` (or `checks_passed`/`checks_total`, or a `checks` array of `{ ok }`).

### Commands

| Command | What it does |
|---------|--------------|
| `node demos/test-all.mjs` | Runs `build-catalog --check` against the committed files, then every demo's runner. Stamps `timestamp` into each fresh `last-run.json`, regenerates `catalog.json`, and prints a summary table. Exits non-zero on any failure, missing runner, or missing or invalid `demo.json`. |
| `node demos/build-catalog.mjs [--check]` | Writes `demos/catalog.json` (what vudo.univrs.io publishes) from every `demo.json` plus its `last-run.json`, sorted by `order`. `--check` fails if the file is stale or any demo is invalid. The file is generated, so regenerate it rather than hand-merging a conflict. |
| `node demos/smoke.mjs [page ...]` | Serves `demos/` and loads the catalog page and every demo's `entry` (with `?backend=webgl2`) in headless Chromium on SwiftShader, in the dark and the light theme. Fails on a console error, page error, failed request or HTTP error (Google Fonts and shine.univrs.io excepted), any `.badge.bad`, a badge stuck in `running`/`loading`/..., or a page with no `.badge.ok`. Screenshots go to `demos/.smoke/`. |
| `node demos/revendor.mjs <demo> [dol-commit]` | Re-vendors a demo from univrs-dol (see below). |

Playwright: `npm --prefix demos ci` installs it into `demos/node_modules` (CI then runs `npx playwright install --with-deps chromium`). Locally, `smoke.mjs` falls back to `$PLAYWRIGHT_DIR` and then the shared install at `~/repos/tools/playwright`.

### Vendor drift policy

CI checks out univrs/dol `main` (depth 1) next to this repo and runs `test-all.mjs` with `UNIVRS_DOL_DIR` pointing at it and `DEMOS_STRICT_DRIFT=1`. In strict mode every vendored file must match dol `main` itself: matching only at the lock's `source_commit` (the local `WARN` case) fails, and so does a missing checkout. A drift failure prints `VENDOR DRIFT` and means one of two things:

1. **Upstream changed on purpose.** Re-vendor:
   ```bash
   UNIVRS_DOL_DIR=~/repos/univrs-dol node demos/revendor.mjs <demo> [dol-commit]   # default: HEAD of that checkout
   git diff demos/<demo>              # review every changed vendored file
   node demos/test-all.mjs            # regenerate derived files the runner flags (e.g. abi-conformance/build-guests.mjs)
   ```
   `revendor.mjs` reads each lock `source` with `git show <commit>:<path>` (never uncommitted edits), writes it to `vendored`, and updates `sha256`, `source_commit` and `source_branch` in `vendor.lock.json`. If the lock has a `build_info` entry (`{out, wasm, spirit_dir}`, for example godseye), it also writes the build facts file: DOL version from univrs-dol `Cargo.toml`, the commit, the build id, the pinned toolchain, the wasm SHA-256 and source paths. `vendor-check.mjs` fails when that file disagrees with the lock.
2. **Upstream broke compatibility.** Fix univrs-dol, or fix the demo, so that the demo passes against the new upstream.

Never edit `vendor.lock.json` by hand, and never re-vendor just to turn CI green.

### Adding a demo: CI checklist

These steps come in addition to "How to add a demo (Spirit)" above:

10. Add `demos/<id>/demo.json` (schema above) with an unused `order`.
11. Run `node demos/test-all.mjs` until it passes. It regenerates `catalog.json` and the `last-run.json` timestamps.
12. Run `node demos/smoke.mjs <id> catalog` and look at the screenshots in `demos/.smoke/`.
13. Commit `demo.json`, `last-run.json` and the regenerated `catalog.json` together.
