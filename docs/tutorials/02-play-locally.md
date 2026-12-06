# 2. Play it in your browser

From your project directory:

```bash
vudo serve
```
```
Player: hello-world (hello-world.wasm, 148764 bytes)
  session run (script) golden b4bffdcbd52d42c1…
  session scripted-session (script) golden b4bffdcbd52d42c1…
  session idle-600-ticks (ticks) golden a3c13a1817f94adc…
Serving http://127.0.0.1:8686/  (127.0.0.1 only; Ctrl-C to stop)
```

Open <http://127.0.0.1:8686/> (or run `vudo serve --open`). `vudo serve` rebuilds first if your sources changed.

What you see:

- **The world**, rendered with WebGPU, or WebGL2 when WebGPU is not available.
- **The HUD**: tick, frames per second and the live state hash.
- **Sessions**: on load, every session in `vudo.toml` is replayed headless (the browser version of `vudo test`), then the first one plays rendered and ends with **GOLDEN MATCH** or **MISMATCH**.
- **PLAY LIVE**: click the view and drive the cube with W A S D or the arrow keys; drag to orbit, scroll to zoom.
- **DENY RENDER**: turns rendering off. The state hash keeps advancing exactly as before.
- **Timeline and inspector**, when the world provides them.

Options: `--port 0` picks a free port, `--wasm FILE` plays any world `.wasm` without a project. The server only listens on 127.0.0.1.

After editing `world.dol` or `src/`, run `vudo build` (or just reload: `vudo serve` rebuilds stale output on start) and reload the page.

Next: [publish to nexus.univrs.io](03-publish-to-nexus.md).
