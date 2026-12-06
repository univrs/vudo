# 1. Your first world

## Prerequisites

- Rust via [rustup](https://rustup.rs). The world template pins its own toolchain (Rust 1.99.1 with the `wasm32-unknown-unknown` target); rustup downloads it on the first build.
- git.

## Install vudo

```bash
cargo install --git https://github.com/univrs/vudo vudo_cli --locked
vudo --version
```

To install exactly the version these tutorials were tested with, add `--rev c70415b`.

## Create your author key

Every Spirit is signed by its author. Create your key once:

```bash
vudo keygen
```

```
  Public key: 1b333f09…e354e878

✓ Use the public key as `author` in manifest.toml. Keep the key file private and backed up; never commit it.
```

The key lives in `~/.config/vudo/keys/default.key` (readable only by you), never inside a project. `vudo new` also creates it if it does not exist yet.

## Create a world

```bash
vudo new hello-world --template world
cd hello-world
```

| File | What it is |
|---|---|
| `world.dol` | **The world definition, in DOL**: name and version, tick rate, exports, capabilities, budgets, component shapes and all content values. The build turns it into Rust constants |
| `src/` | The world's behaviour in Rust, for now |
| `manifest.toml` | The Spirit manifest that gets signed: ABI `vudo_world_v1`, `[world]`, capabilities, `[resources] fuel` (the budget for a run on a node, tutorial 5), `[presentation]` |
| `vudo.toml` | The project file every `vudo` command reads |
| `tests/session.script.json` | A scripted input session |

## Build, test, run

```bash
vudo build
```
```
✓ Built world Spirit: "./hello-world.wasm" (148764 bytes)
```

```bash
vudo test
```
```
Running world golden tests (./vudo.toml) against "./hello-world.wasm"
  golden scripted-session (script ./tests/session.script.json) ... ok (tick 634, b4bffdcbd52d42c1)
  golden idle-600-ticks (init + tick() x 600) ... ok (tick 601, a3c13a1817f94adc)
Test result: ok. 2 passed, 0 failed, 2 total
```

A **golden** is a known-good state hash at a given tick. `vudo test` replays each session headless on a fresh instance and fails if any hash differs.

```bash
vudo run
```
```
  Session: script ./tests/session.script.json
  Tick: 634
  State hash: b4bffdcbd52d42c174c256d2b644a8ed297a8936099a0171998914e9cb66383d
```

Other sessions: `vudo run --ticks 600`, `--frames N`, `--script FILE`, `--replay LOG.vcil`, and `--save-log LOG.vcil` to record one. `--render` runs with rendering on; the state hash does not change.

## Change the world

Open `world.dol` and double the cube's speed:

```
  has speed_raw: i32 = 16384
```

```bash
vudo build
vudo test           # scripted-session now FAILS: the cube moves differently
vudo test --bless   # accept the new behaviour: re-pins the goldens in vudo.toml
vudo test           # 2 passed
```

The idle session still passes before blessing, because nothing moves without input. A mistake in `world.dol` stops the build and says where, for example:

```
world.dol:97:3: cube.motion.speed_raw: expected an integer, found string "fast"
```

Next: [play it in your browser](02-play-locally.md).
