#!/usr/bin/env node
// Dev step (not needed to serve): regenerates the WAT guests from the
// vendored ABI TOML exactly as the native harness does
// (worlds/host/native/tests/common/mod.rs::guest_wat) and assembles them
// to .wasm with `wasm-tools parse` (or WAT2WASM=wat2wasm). The .wat and
// .wasm outputs are committed; run.mjs fails if they drift from the TOML.
//
//   node demos/abi-conformance/build-guests.mjs

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAbiToml, allGuestWats } from '../_shared/abi-toml.js';

const here = dirname(fileURLToPath(import.meta.url));
const abi = parseAbiToml(readFileSync(join(here, 'vendor/vudo-world-v1.toml'), 'utf8'));
const guests = allGuestWats(abi.world_v1.functions);
const dir = join(here, 'guests');
mkdirSync(dir, { recursive: true });
for (const [name, wat] of Object.entries(guests)) {
  const watPath = join(dir, `${name}.wat`);
  writeFileSync(watPath, wat);
  const out = join(dir, `${name}.wasm`);
  if (process.env.WAT2WASM) execFileSync(process.env.WAT2WASM, [watPath, '-o', out]);
  else execFileSync('wasm-tools', ['parse', watPath, '-o', out]);
}
writeFileSync(join(dir, 'index.json'), JSON.stringify(Object.keys(guests), null, 2) + '\n');
console.log(`${Object.keys(guests).length} guests written to ${dir}`);
