# VUDO demos: primitive Spirits

Local, build-free browser checks that each DOL / DOLOS / VUDO VM step works. Each directory here is one **primitive Spirit**. Every value a page shows comes from real code running in the browser: hashes, status codes, pass/fail. Nothing is mocked.

```bash
python3 -m http.server -d demos 8080   # then open http://localhost:8080/
```

| Spirit | Proves | Headless runner |
|--------|--------|-----------------|
| [`world-kernel/`](world-kernel/) | RFC 0.2.2 §21.1, §21.5, Appendix A. The Track A kernel compiled to `wasm32-unknown-unknown` reproduces every committed native golden hash. | `node demos/world-kernel/run.mjs` |
| [`abi-conformance/`](abi-conformance/) | RFC 0.2.2 §21.4 (the browser half of item 9), §10, §11, §14.2. The browser `vudo_world_v1` host passes all shared fixtures and the ported native-only checks. | `node demos/abi-conformance/run.mjs` |

Each runner exits non-zero on any failure and writes `last-run.json`. The catalog page (`index.html`) shows that file as the Spirit's status badge.

## Layout

- `_shared/vudo-host.js`: the browser `vudo_world_v1` host. It is a plain ES module with JSDoc types and needs no bundler. It uses only the `WebAssembly` API, so it runs unmodified in browsers and in Node. It mirrors `univrs-dol/worlds/host/native` operation by operation.
- `_shared/sha256.js`: synchronous SHA-256. Host imports are synchronous, and WebCrypto is async-only.
- `_shared/abi-toml.js`: a parser for the TOML subset used by the ABI file, plus the guest WAT generator, which matches the native harness.
- `_shared/soul.css` and `_shared/soul.js`: the Univrs visual soul. `soul.js` contains the theme code and the mycelium canvas, ported from `univrs.io/js/main.js`.
- `_shared/vendor-check.mjs`: the Node drift check. It compares vendored files with `vendor.lock.json` and with the sibling `univrs-dol` checkout.

## Sibling-repo assumption

`univrs-dol` is expected next to this repo, for example `~/repos/univrs-dol` and `~/repos/univrs-vudo`. It must be on a branch that has `worlds/` (`feat/world-kernel-v1` or later). Set `UNIVRS_DOL_DIR` to override the location.

- **Serving and the runners do not need it.** The built `.wasm`, the guests and the vendored fixtures and goldens are all committed. If the sibling repo is missing, the runners print `SKIP` for the source-drift half and still check the vendored copies against their lock.
- **Rebuilding `world-kernel/world_kernel.wasm` (`world-kernel/build.sh`) needs it.** The shim crate has a path dependency on `../../../../univrs-dol/worlds/kernel`.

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

## Known divergences from the native host

These are browser platform differences. All of them are handled, and none changes a fixture result.

- **Untyped JS imports.** WebAssembly links a guest that imports `host_gpu_destroy` as `(i64) -> i32` against a JS function. `instantiate()` in `vudo-host.js` therefore parses the guest's type and import sections first and rejects unknown names and wrong signatures with `LinkError`. This is the browser form of the native linker's TOML check. The `a01` checks record that raw `WebAssembly.instantiate` would have linked the bad guests.
- **No `Drop`.** Handle slot tables are realm-wide, one per family, and each slot records its owning instance. `WorldHost.dispose()` frees the slots an instance still owns. An instance that is never disposed keeps its slots until the realm ends; it does not limit how many instances can be live.
- **SHA-256 is computed at insert time** for raw or integrity-failure assets, not at poll time. The bytes are a host-owned copy, so the result is identical.
- **The real clock is `performance.now()`** in microseconds, clamped to be non-decreasing. Fixtures use a manual clock.
- **`world.physics`, `world.identity` and `world.storage` are REGISTERED**, the same as native. `host_crypto_verify` stays unimplemented until §10.5 gains a signature-invalid status.
