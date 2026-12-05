#!/usr/bin/env node
// Dev step (not needed to serve): regenerates cube-dev.wat from gen.js and
// assembles cube-dev.wasm with `wasm-tools parse` (or WAT2WASM=wat2wasm).
// Both outputs are committed; demos/cube/run.mjs fails if they drift.
//
//   node demos/cube/dev-guest/build.mjs

import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { devGuestWat } from './gen.js';

const here = dirname(fileURLToPath(import.meta.url));
const watPath = join(here, 'cube-dev.wat');
const out = join(here, 'cube-dev.wasm');
writeFileSync(watPath, devGuestWat());
if (process.env.WAT2WASM) execFileSync(process.env.WAT2WASM, [watPath, '-o', out]);
else execFileSync('wasm-tools', ['parse', watPath, '-o', out]);
console.log(`wrote ${watPath} and ${out}`);
