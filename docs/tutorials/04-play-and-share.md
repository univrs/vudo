# 4. Play and share

Open the Play URL that `vudo publish` printed:

```
https://vudo.univrs.io/play/<author>/<name>@<version>
https://vudo.univrs.io/play/<content hash>
```

Anyone can open it. Before running anything, the page checks the package **in the browser**:

1. **Package address**: the SHA-256 of the downloaded bytes equals the content hash.
2. **Signed package**: the bytes are a well-formed signed package.
3. **Spirit name**: the signed manifest really is `<author>/<name>@<version>`.
4. **Manifest signature**: Ed25519 by the author over the manifest.
5. **WASM signature**: Ed25519 by the author over the code.
6. **World Spirit**: the ABI is `vudo_world_v1`.

All six pass: the page shows **VERIFIED** and plays the world, with the same HUD, state hash and live controls as `vudo serve`. Any check fails: the page shows **UNVERIFIED** and runs nothing.

The world only gets the capabilities its signed manifest declares.

You can also open <https://vudo.univrs.io/play> and paste a name or content hash.

**Known limitation:** the list of published Spirits on <https://vudo.univrs.io/play> does not yet show packages published directly to nexus itself; open them by link instead.
