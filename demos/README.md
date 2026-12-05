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

Each runner exits non-zero on any failure and writes `last-run.json`. The catalog page (`index.html`) shows that file as the Spirit's status badge.

## Layout

- `_shared/vudo-host.js`: the browser `vudo_world_v1` host. It is a plain ES module with JSDoc types and needs no bundler. It uses only the `WebAssembly` API, so it runs unmodified in browsers and in Node. It mirrors `univrs-dol/worlds/host/native` operation by operation. By default `host_gpu_*` is the headless fake: it validates, keeps the handles and records the packets. `setGpuBackend()` attaches a real renderer, and `setPointerLockAdapter()` attaches the Pointer Lock API (see "Rendering backends" below).
- `_shared/gpu-webgpu.js` and `_shared/gpu-webgl2.js`: the real renderers. WebGPU is preferred. The page loads WebGL2 lazily with a dynamic `import()`, only when WebGPU is missing or its device is lost. `_shared/gpu-common.js` holds the shared record decoding and matrix math; it is pure and tested by `cube/run.mjs`.
- `_shared/browser-io.js`: surface size and DPR for `host_surface_info`, keyboard, pointer, wheel and focus events as InputEvent v1 records, and the pointer-lock adapter.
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

## Rendering backends (P4)

A backend is a plain object with `createMesh`, `createTexture`, `createMaterial`, `destroy`, `submit` and `reset`. `vudo-host.js` calls it only after the host has validated the call and committed the change, and it passes host-owned copies. It never sees guest memory. Backend exceptions are logged and swallowed, so a backend can never change a status code or skip validation. `cube/run.mjs` checks this with a recording backend and with one that throws on every call. When a backend is attached mid-run, the host re-announces the live resources to it. The page uses this to swap a lost WebGPU device for WebGL2.

- **Resources.** A MeshDesc becomes vertex and index buffers. Both vertex formats are expanded to position, normal and uv. Format 1 has no normals, so the shader uses the flat face normal. A TextureDesc becomes an `rgba8unorm`(-`srgb`) texture. A MaterialDesc becomes a base colour plus a texture binding.
- **Drawing.** `submit` draws the packet immediately. It uses depth testing (`less`) and culls back faces (front faces are CCW). Opaque and mask items are drawn first, then blend items. One directional light (the first in the packet) and a small ambient term are used; point lights are ignored. There are no compute shaders and no indirect draws (RFC 0003 §14.3).
- **No GPU.** If neither WebGPU nor WebGL2 is available, or the device is lost with no fallback, `world.render` becomes UNAVAILABLE. Render calls return `RESOURCE_UNAVAILABLE`, the Spirit keeps ticking, and the page shows it (§11.2).
- **Headless WebGPU.** In headless Chromium under WSL, WebGPU devices work but canvas presentation loses the device ("A valid external Instance reference no longer exists"). The page then falls back to WebGL2 on a fresh canvas. The WebGPU backend was verified by rendering into an offscreen texture and reading it back.

### Conventions

These are in the ABI TOML notes since univrs-dol `8545342` (InputEvent and RenderPacket):

- **Keys.** `code` is the USB HID usage ID (Keyboard/Keypad page 0x07), mapped from `KeyboardEvent.code`, never from `.key`. `browser-io.js` maps every key on a standard 104/105-key keyboard. Unmapped keys send code 0. Key auto-repeat is not forwarded.
- **Pointer.** `x` and `y` are canvas-relative physical pixels (CSS pixels × DPR). While the guest holds the pointer lock (`host_pointer_lock(1)` returned SUCCESS), `pointer_move` carries the delta instead. Buttons use DOM `MouseEvent.button` numbering.
- **Wheel and focus.** The wheel reports 1/1000 line with the DOM sign; pixel deltas count 100/3 CSS pixels per line. Focus is `x` = 1 (gained) or 0 (lost).
- **Clip space and colour.** `projection_matrix` maps clip z to [0, 1]. The WebGL2 backend remaps it with z' = 2z − w. Colour byte 0 is R, and colours are sRGB-encoded.

These are this host's choices, not ABI decisions:

- **Modifiers.** Bit 0 = Shift, 1 = Ctrl, 2 = Alt, 3 = Meta.
- **Light direction.** `RenderLight.vector` is taken as the direction the light travels (glTF).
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
   `revendor.mjs` reads each lock `source` with `git show <commit>:<path>` (never uncommitted edits), writes it to `vendored`, and updates `sha256`, `source_commit` and `source_branch` in `vendor.lock.json`.
2. **Upstream broke compatibility.** Fix univrs-dol, or fix the demo, so that the demo passes against the new upstream.

Never edit `vendor.lock.json` by hand, and never re-vendor just to turn CI green.

### Adding a demo: CI checklist

These steps come in addition to "How to add a demo (Spirit)" above:

10. Add `demos/<id>/demo.json` (schema above) with an unused `order`.
11. Run `node demos/test-all.mjs` until it passes. It regenerates `catalog.json` and the `last-run.json` timestamps.
12. Run `node demos/smoke.mjs <id> catalog` and look at the screenshots in `demos/.smoke/`.
13. Commit `demo.json`, `last-run.json` and the regenerated `catalog.json` together.
