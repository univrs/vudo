# VUDO

**Secure WebAssembly runtime for Spirit packages.**

VUDO provides a capability-based sandbox for executing Spirits - secure, metered WebAssembly programs with cryptographic verification.

> [!CAUTION]
> This project is a research demonstrator. It is in early development and may change significantly. Using permissive Univrs tools in your repository requires careful attention to security considerations and careful human supervision, and even then things can still go wrong. Use it with caution, and at your own risk. See [Disclaimer](#disclaimer).

---

## Quick Start

**Building a world?** Follow the [world Spirit tutorials](docs/tutorials/README.md): create, test and run a world, play it in your browser with `vudo serve`, publish it to nexus.univrs.io and share it at vudo.univrs.io/play.

```bash
# Create a new Spirit
vudo new my-spirit
cd my-spirit

# Build and run
vudo build
vudo run

# Package and sign
vudo pack
vudo sign my-spirit.spirit

# Install to local registry
vudo summon ./my-spirit.spirit
```

---

## Features

| Feature | Description |
|---------|-------------|
| **Sandbox Isolation** | 6-state lifecycle: Initializing → Ready → Running and back to Ready after each call; Paused when fuel runs out (refuel to resume); Terminated, or Failed on a trap |
| **Capability System** | 24 capability types with cryptographic grants |
| **Fuel Metering** | Deterministic execution bounds (default: 1B units) |
| **Ed25519 Signatures** | Full signing and verification for Spirit packages |
| **Local Registry** | Filesystem-based Spirit storage (~/.vudo/registry/) |
| **15+ CLI Commands** | Complete developer workflow |

---

## CLI Commands

```bash
# Project
vudo new <name>         # Create new Spirit project
vudo build              # Compile to WASM
vudo run                # Execute in sandbox
vudo test               # Run Spirit tests
vudo serve              # Play the world Spirit in a local browser player

# Packaging
vudo pack               # Create .spirit package
vudo sign <file>        # Ed25519 signature
vudo check              # Validate manifest

# Registry
vudo summon <source>    # Install Spirit
vudo search <query>     # Search registry
vudo list               # List installed
vudo info <name>        # Show Spirit info
vudo uninstall <name>   # Remove Spirit

# Tools
vudo fmt                # Format manifest
vudo doc                # Generate docs
vudo dol                # DOL REPL (stub, not connected to the DOL compiler)
```

---

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                      vudo CLI                           │
│  new, build, run, test, pack, sign, publish, summon     │
└─────────────────────────┬───────────────────────────────┘
                          │
          ┌───────────────┴───────────────┐
          ▼                               ▼
┌─────────────────────┐       ┌─────────────────────┐
│   spirit_runtime    │       │    Local Registry   │
│                     │◄─────►│                     │
│  Manifest Parsing   │       │  ~/.vudo/registry/  │
│  Ed25519 Signing    │       │  index.json         │
│  Dep Resolution     │       │  spirits/           │
└─────────┬───────────┘       └─────────────────────┘
          │
          ▼
┌─────────────────────────────────────────────────────────┐
│                       vudo_vm                           │
│                                                         │
│  Sandbox Manager ──► Lifecycle (6 states)               │
│  Capability Set  ──► Permission Enforcement             │
│  Fuel Manager    ──► Execution Metering                 │
│  Host Functions  ──► 15 syscalls                        │
└─────────────────────────┬───────────────────────────────┘
                          │
                          ▼
                    ┌───────────┐
                    │  wasmtime │
                    └───────────┘
```

---

## Capability Types

```
Network:    NetworkListen, NetworkConnect, NetworkBroadcast
Storage:    StorageRead, StorageWrite, StorageDelete
Compute:    SpawnSandbox, CrossSandboxCall
Sensor:     SensorTime, SensorRandom, SensorEnvironment
Actuator:   ActuatorLog, ActuatorNotify, ActuatorCredit
Special:    Unrestricted (system Spirits only)
```

---

## Spirit Manifest

```toml
name = "my-spirit"
version = { major = 1, minor = 0, patch = 0 }
author = "<64-char-hex-ed25519-public-key>"
description = "My first Spirit"
license = "MIT"
capabilities = ["sensor_time", "actuator_log"]

[dependencies]
other-spirit = "^1.0"

[pricing]
base_cost = 100
per_fuel_cost = 1
```

---

## Crates

| Crate | Description | Tests |
|-------|-------------|-------|
| `vudo_vm` | WebAssembly sandbox with capabilities | 188+ |
| `spirit_runtime` | Package management and signatures | 98+ |
| `vudo_cli` | Command-line interface | 34+ |

**Total: 362+ tests passing**

---

## Development

```bash
# Build all crates
cargo build --workspace

# Run tests
cargo test --workspace

# Check code quality
cargo clippy --workspace -- -D warnings
cargo fmt --all -- --check
```

---

## Status

**Phase 2: Complete**

- VUDO VM with sandbox lifecycle and fuel metering
- Spirit Runtime with Ed25519 signatures
- Local registry with dependency resolution
- Full CLI with 15+ commands

**DOL Integration: `dol` 0.8.2** (crates.io, `wasm-compile` feature)

| VUDO Command | DOL Component | Status |
|--------------|---------------|--------|
| `vudo build` | Parses `src/main.dol` and compiles it to WASM with the DOL direct WASM backend (no MLIR) | ✅ |
| `vudo run` | Runs the built Spirit; `sex fun` host calls link against the 15 `vudo.host_*` functions in `vudo_vm/src/linker.rs` | ✅ |
| `vudo check` | Only checks that `.dol` files are readable and non-empty; no DOL parsing yet | 🚧 Stub |
| `vudo fmt` | Whitespace/line-ending normalization only; no DOL-aware formatting yet | 🚧 Stub |
| `vudo dol` | REPL scaffold; not connected to the DOL compiler | 🚧 Stub |

CI compiles a DOL `sex fun` Spirit that calls `host_log`, runs it in the VM and checks its output
(`cargo test -p vudo_cli --test e2e_spirit_lifecycle test_h0`).

**World Spirits (`vudo_world_v1`, RFC 0004 D1b)**

```bash
vudo new my-world --template world   # Track A Rust world (univrs-dol cube + world.dol), vudo.toml
cd my-world
vudo build                           # [build] track = "rust": cargo → wasm32 → my-world.wasm
vudo test                            # replays every [[test.golden]] in vudo.toml; non-zero on mismatch
vudo run --ticks 600                 # headless; prints the committed tick and state hash
vudo run --script s.json --save-log s.vcil && vudo run --replay s.vcil
vudo serve [--port 8686] [--open]    # browser player on 127.0.0.1 (rebuilds if src/ is newer)
```

`vudo serve` (RFC 0004 D1c) serves `demos/player/`, embedded in the binary together with the
`demos/_shared` browser host, and the project's wasm. The page renders with WebGPU (WebGL2
fallback), takes live input, shows the tick and the committed state hash, replays the `[run]` and
`[[test.golden]]` sessions rendered and headless against their goldens, and adds the inspector and
timeline when the guest exports them. `--wasm FILE` serves any world wasm without a project.

All of these drive the guest through one shared world driver,
`vudo_vm::world::driver::WorldDriver` (the loop mycelial-node uses too). Rendering is off by
default and never changes the hash. `vudo.toml` is documented in `vudo_cli/src/project.rs`; the
script format (`vudo-world-script/1`) in `vudo_vm/src/world/driver.rs`.

**Next: Phase 3 - Compilation Pipeline**

- DOL type enforcement (type errors are not yet rejected by the compiler)
- Wider language coverage in the DOL WASM backend (e.g. lambdas, tuples, strings in gene layouts)
- Wire `vudo check` / `vudo fmt` / `vudo dol` to the real DOL parser

**Future: Phase 4 - Hyphal Network**

- P2P Spirit distribution
- Imaginarium distributed registry
- Cross-node sandbox migration

---

## Links

- **DOL Language**: [github.com/univrs/dol](https://github.com/univrs/dol)
- **DOL on Crates.io**: [crates.io/crates/dol](https://crates.io/crates/dol)
- **Documentation**: [learn.univrs.io](https://learn.univrs.io)

---

## Disclaimer

> [!IMPORTANT]
> **This is an experimental system. _We break things frequently_.**

- Not accepting contributions
- No stability guarantees
- Pin commits if you need consistency
- This is a learning resource, not production software
- **No support provided** - See [SUPPORT.md](SUPPORT.md)

---

## License

MIT
