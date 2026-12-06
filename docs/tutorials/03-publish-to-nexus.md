# 3. Publish to nexus.univrs.io

Publishing signs your world with your author key and uploads it to a node of the mesh. The node checks both signatures, stores the package under its content hash, and announces it to the other nodes.

## You need

- Write access to the node: a `user:password` account for nexus.univrs.io. The public read-only account cannot publish.
- Your author key (`vudo keygen`, tutorial 1). Projects made with `vudo new` already use it as `author`.

## Configure the project

In `vudo.toml`, uncomment the `[publish]` section:

```toml
[publish]
node = "https://nexus.univrs.io"
auth = { env = "NEXUS_AUTH" }
```

`auth` names an **environment variable**; the password never goes into `vudo.toml`. vudo refuses to read a password written there.

## Check first, then publish

```bash
vudo publish --dry-run
```

This builds, signs and writes `hello-world.signed.spirit` without sending anything. Check it with `vudo sign --verify hello-world.signed.spirit`.

```bash
export NEXUS_AUTH=user:password
vudo publish
```
```
  Content hash: f94002ad…2e40f9
  DHT name: /dolos/spirit-name/<your public key>/hello-world@0.1.0
  Play URL: https://vudo.univrs.io/play/<your public key>/hello-world@0.1.0
  Play URL: https://vudo.univrs.io/play/f94002ad…2e40f9
✓ <your public key>/hello-world@0.1.0 published on https://nexus.univrs.io
```

The **content hash** is the SHA-256 of the package bytes: it names this exact build forever. The **name** `author/name@version` points to it. To publish a change, bump `version` in `manifest.toml`.

## Fetch it back

Anyone can fetch a published package, no account needed. vudo verifies the signatures before writing anything:

```bash
vudo fetch <your public key>/hello-world@0.1.0
```
```
✓ Signatures verified; wrote "…"
```

Errors you may see: **401/403**, missing or read-only credentials; **429**, too many requests, wait and retry; a world Spirit sent to `vudo summon` without a session is refused: give it one with `--ticks N` or `--script FILE` (tutorial 5), or play it in the browser.

Next: [play and share](04-play-and-share.md).
