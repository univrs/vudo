#!/usr/bin/env node
// Re-vendor a demo's upstream files from univrs-dol, on purpose.
//
//   node demos/revendor.mjs <demo> [dol-commit]
//
// For every entry in demos/<demo>/vendor.lock.json, copies `source` as it is
// at <dol-commit> (default: HEAD of the univrs-dol checkout) to `vendored`,
// then rewrites the lock's sha256 values, source_commit and source_branch.
// The univrs-dol checkout is $UNIVRS_DOL_DIR, else ../univrs-dol next to
// this repo. Files are read with `git show`, so uncommitted edits in the
// checkout are never vendored.
//
// Afterwards: review `git diff demos/<demo>`, regenerate any derived files
// the runner complains about (for example abi-conformance/build-guests.mjs),
// and run `node demos/test-all.mjs`. Re-vendoring is a reviewed change; do
// it because upstream changed on purpose, never just to turn CI green.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, hex } from './_shared/sha256.js';

const here = dirname(fileURLToPath(import.meta.url));
const [demo, ref = 'HEAD'] = process.argv.slice(2);
if (!demo) {
  console.error('usage: node demos/revendor.mjs <demo> [dol-commit]');
  process.exit(2);
}
const demoDir = join(here, demo);
const lockPath = join(demoDir, 'vendor.lock.json');
if (!existsSync(lockPath)) {
  console.error(`demos/${demo}/vendor.lock.json not found`);
  process.exit(2);
}
const dolDir = process.env.UNIVRS_DOL_DIR ? resolve(process.env.UNIVRS_DOL_DIR) : resolve(here, '../../univrs-dol');
const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-C', dolDir, ...args], { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });

let commit;
try {
  commit = git('rev-parse', '--verify', `${ref}^{commit}`).toString().trim();
} catch {
  console.error(`cannot resolve "${ref}" in univrs-dol at ${dolDir}`);
  process.exit(2);
}
/** Branch name for the lock: the ref itself if it is a name, else HEAD's branch if it is that commit. */
let branch = ref;
if (ref === 'HEAD' || /^[0-9a-f]{7,40}$/.test(ref)) {
  const headBranch = git('rev-parse', '--abbrev-ref', 'HEAD').toString().trim();
  const head = git('rev-parse', 'HEAD').toString().trim();
  branch = head === commit && headBranch !== 'HEAD' ? headBranch : 'detached';
}

const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
let changed = 0;
for (const e of lock.files) {
  /** @type {Buffer} */
  let bytes;
  try {
    bytes = git('show', `${commit}:${e.source}`);
  } catch {
    console.error(`univrs-dol ${commit.slice(0, 7)} has no ${e.source}; fix the lock entry by hand and review`);
    process.exit(1);
  }
  const sha = hex(sha256(new Uint8Array(bytes)));
  const same = sha === e.sha256;
  if (!same) changed++;
  console.log(`${same ? 'same   ' : 'CHANGED'}  ${e.vendored.padEnd(40)} ${e.sha256.slice(0, 12)} -> ${sha.slice(0, 12)}`);
  mkdirSync(dirname(join(demoDir, e.vendored)), { recursive: true });
  writeFileSync(join(demoDir, e.vendored), bytes);
  e.sha256 = sha;
}
lock.source_branch = branch;
lock.source_commit = commit;
writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
console.log(`\ndemos/${demo}: ${changed} of ${lock.files.length} file(s) changed; lock now at univrs-dol ${commit.slice(0, 7)} (${branch}).`);
console.log(`Next: git diff demos/${demo}  ->  node demos/test-all.mjs`);
