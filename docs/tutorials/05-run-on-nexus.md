# 5. Run your world on nexus

A node of the mesh can run your world itself: headless, with rendering off, through the same world driver that `vudo run` uses. It answers with the committed tick and **state hash**. The hash depends only on the world and its input, so the node's hash must equal the one your machine computes. This is the cross-host check (RFC 0004 §2.6).

> **Tested against a mock node only.** The commands below were run against a local mock that answers like an N4 node (nexus tag `prod-2026-12-05-n4`); the request and answer shapes match mycelial-node's `POST /api/spirits`. They have not yet been run against nexus.univrs.io itself. The sample output comes from that mock run (the node lines echo the mock; the local lines are real).

## You need

- Tutorial 3 done: the world published, and `NEXUS_AUTH=user:password` with write access. Running a world on a node is a write: the node's account pays for the fuel.
- A **fuel budget** signed in `manifest.toml`. Projects made with `vudo new --template world` already have one:

```toml
[resources]
fuel = 50_000_000
```

On a node this is the budget for the **whole run**. You can lower it per run with `--fuel`, never raise it. A node never runs more than 50,000,000 fuel; without a signed budget it allows only 1,000,000. The starter cube burns about 260,000 for `init` and 40,000 per tick, so the scripted session (tick 634) needs about 25.2M and 50M covers about 1,200 ticks. The budget is not part of the state hash, but it is signed: to change it, edit `manifest.toml` and publish again (with a new version).

## Run the scripted session on the node

From your project directory:

```bash
vudo summon <your public key>/hello-world@0.1.0 --golden scripted-session
```

`--golden scripted-session` takes the session (the input script) and the expected tick and hash from `[[test.golden]]` in `vudo.toml`, the same case `vudo test` checks. Output:

```
Summoning Spirit: <your public key>/hello-world@0.1.0
  Node: https://nexus.univrs.io
  Session: script ./tests/session.script.json (world run, RFC 0004 N4)
  Budget: 50000000 fuel for the whole run (signed resources.fuel 50000000, node cap 50000000)
  Estimate: ≈25460000 fuel (cube-calibrated; --local-check measures)
  Instance: …
  Tick: 634
  State hash: b4bffdcbd52d42c174c256d2b644a8ed297a8936099a0171998914e9cb66383d
  Fuel used: 25201593
  Credits charged: …
  Expected: matches golden scripted-session

✓ world ran on the node
```

If the node reaches another hash or tick, `vudo summon` says `state hash mismatch` (or `tick mismatch`) and exits with status 1.

## Other ways to run it

```bash
vudo summon <name or content hash> --ticks 600              # init + tick() x 600
vudo summon <name or content hash> --script tests/session.script.json
vudo summon hello-world.signed.spirit --ticks 600            # the package file, sent inline
vudo summon <name> --ticks 600 --expect-hash a3c13a18…      # compare with a hash you have
vudo summon <name> --ticks 600 --fuel 30000000              # a lower budget for this run
```

Inside a project, `vudo summon <name>` with no session runs the `[run]` session from `vudo.toml`, the same one `vudo run` uses.

## Compare with your machine

Run the same session locally and compare the hashes:

```bash
vudo run --script tests/session.script.json
```
```
  Tick: 634
  State hash: b4bffdcbd52d42c174c256d2b644a8ed297a8936099a0171998914e9cb66383d
```

Or let `vudo summon` do both:

```bash
vudo summon <name> --script tests/session.script.json --local-check
```
```
  Local check: running the session locally with the shared world driver
  Local: tick 634, state hash b4bffdcbd52d42c174c256d2b644a8ed297a8936099a0171998914e9cb66383d, 25201593 fuel
  …
  Local check: node and local run agree (local fuel 25201593, node fuel 25201593)
```

`--local-check` runs the session locally first, exactly as a node does (one budget for the whole run, rendering off, only the manifest's capabilities). If the local run burns more fuel than the node budget, nothing is sent, because the node would stop it and still charge for the fuel burnt. `--force` sends anyway. Without `--local-check`, vudo estimates the fuel from the cube's figures and only warns.

## Errors you may see

| Message | What happened | What to do |
|---|---|---|
| `ran out of fuel … Charged N credits for N fuel burnt` | The run hit its budget. You pay for the fuel it burnt | Shorten the session, or sign a larger `[resources] fuel` (up to 50,000,000) and publish again |
| `refused to run the world before any guest code ran (… not charged)` with `CAPABILITY_DENIED` | The world imports a family its signed manifest does not grant | Add the `world_*` capability (the cube needs `world_time` and `world_input`) and publish again |
| `… not charged` with `world.core.v1` | The module is not a world | Build the world template's crate |
| `legacy one-shot Spirit (abi "vudo")` | A one-shot Spirit, not a world | `vudo summon <name>` without `--ticks`/`--script` |
| `does not support this Spirit's host ABI` | Unknown ABI | Use `abi = "vudo_world_v1"` |
| `predates RFC 0004 N4` | The node is older than N4 | Use an N4 node, or `vudo run` locally |
| `refused the world request (400)` | A malformed session | Pass exactly one of `--ticks` or `--script` |
| 401 / 403 / 429 | Credentials missing or read-only, or rate limited | As in tutorial 3 |

Back to the [tutorials](README.md).
