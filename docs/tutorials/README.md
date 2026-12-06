# Tutorials: world Spirits, from your machine to the mesh

A **world Spirit** is a deterministic WebAssembly world: the same input always produces the same committed **state hash**, on your laptop, in any browser, and on any node of the mesh. You describe the world in DOL (`world.dol`), build it with `vudo`, and share it through nexus.univrs.io.

| # | Tutorial | You end with |
|---|---|---|
| 1 | [Your first world](01-your-first-world.md) | A world built, tested and run on your machine |
| 2 | [Play it in your browser](02-play-locally.md) | `vudo serve` rendering your world locally |
| 3 | [Publish to nexus.univrs.io](03-publish-to-nexus.md) | A signed package on the mesh |
| 4 | [Play and share](04-play-and-share.md) | A link anyone can open at vudo.univrs.io/play |
| 5 | [Run your world on nexus](05-run-on-nexus.md) | Your world run by a node, its state hash checked against your machine's |

Every command in these tutorials was run verbatim on 2026-12-06 with vudo at `c70415b`. The design behind them is [RFC 0004](https://github.com/univrs/dol/blob/main/worlds/RFC/0004-spirit-developer-path.md).

Tutorial 5 has also been run live against nexus.univrs.io (2026-12-06): cube@0.1.1 reached the same tick, state hash and fuel (25,201,638) on the node as on the author's machine.

**Worlds written in DOL:** a world's behaviour can be written in DOL alone (RFC 0004 D2, D3a). [hello-dol](https://github.com/univrs/dol/tree/main/worlds/spirits/hello-dol) has no Rust at all: its tick, input and SHA-256 state hash are DOL, and it is published and run on nexus.univrs.io like any other world.

**Not yet available:**
- `vudo new` / `vudo build` for a DOL-only world. Build one with the univrs-dol compiler, as hello-dol's `build.sh` does.
- Richer worlds in DOL. Arrays, u16/u32 types, `as` casts and multi-file imports are still missing (RFC 0004 D3), so worlds like cube keep their behaviour in Rust.
