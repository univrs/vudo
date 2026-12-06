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

// Build facts for the page's Provenance panel, written in the same step as
// the lock so they cannot drift from it (vendor-check.mjs verifies them).
// `build_info` is one entry or an array (one per vendored world, godseye).
for (const bi of lock.build_info ? [lock.build_info].flat() : []) {
  const info = buildInfo(lock, bi, commit);
  writeFileSync(join(demoDir, bi.out), JSON.stringify(info, null, 2) + '\n');
  console.log(`wrote demos/${demo}/${bi.out}: dol ${info.dol_version} @ ${commit.slice(0, 7)}, build ${info.build_id}`);
}
console.log(`\ndemos/${demo}: ${changed} of ${lock.files.length} file(s) changed; lock now at univrs-dol ${commit.slice(0, 7)} (${branch}).`);
console.log(`Next: git diff demos/${demo}  ->  node demos/test-all.mjs`);

/**
 * Build facts for one `build_info` entry = {out, wasm, spirit_dir, track?,
 * dol_source?}: the DOL version (univrs-dol Cargo.toml at `commit`), the
 * commit, the toolchain, and the vendored wasm's SHA-256. The wasm is
 * byte-reproducible (`build.sh --check` in univrs-dol CI), so the build id
 * is derived from the commit and the bytes.
 *   track 'rust' (default): world.dol data + Rust, built with the Spirit's
 *     pinned rust-toolchain.toml;
 *   track 'dol': the whole Spirit is DOL (`dol_source`, e.g. hello.dol),
 *     compiled to wasm by dol itself; there are no Rust sources.
 * @param {any} lock @param {any} bi @param {string} commit
 */
function buildInfo(lock, bi, commit) {
  const track = bi.track ?? 'rust';
  const entry = lock.files.find((/** @type {any} */ f) => f.vendored === bi.wasm);
  if (!entry) throw new Error(`build_info.wasm ${bi.wasm} is not a lock entry`);
  const cargo = git('show', `${commit}:Cargo.toml`).toString();
  const version = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/ms.exec(cargo)?.[1];
  if (!version) throw new Error('univrs-dol Cargo.toml has no [package] version');
  const toolchain = track === 'rust'
    ? /^channel\s*=\s*"([^"]+)"/m.exec(git('show', `${commit}:${bi.spirit_dir}/rust-toolchain.toml`).toString())?.[1] ?? 'unknown'
    : `dol ${version}`;
  const spirit = bi.spirit_dir.split('/').at(-1);
  // Sources the page links to, pinned to `commit` (they must exist there).
  // `world_dol` is the Spirit's .dol source (world.dol, or the whole Spirit
  // for track 'dol'); `rust` is absent when the Spirit has no Rust.
  /** @type {Record<string, string>} */
  const sources = {
    world_dol: `${bi.spirit_dir}/${bi.dol_source ?? 'world.dol'}`,
    spirit: bi.spirit_dir,
    ...(track === 'rust' ? { rust: `${bi.spirit_dir}/src` } : {}),
    abi: 'worlds/abi/vudo-world-v1.toml',
    rfc_0003: 'worlds/RFC/0003-correctness-execution-contract.md',
    rfc_0004: 'worlds/RFC/0004-spirit-developer-path.md',
  };
  for (const p of Object.values(sources)) git('cat-file', '-e', `${commit}:${p}`);
  return {
    note: 'Generated by demos/revendor.mjs together with vendor.lock.json. Do not edit: vendor-check.mjs fails if it disagrees with the lock or the vendored wasm.',
    spirit,
    dol_version: version,
    dol_commit: commit,
    build_id: `${spirit}-${commit.slice(0, 12)}-${entry.sha256.slice(0, 12)}`,
    track,
    toolchain,
    build: track === 'rust'
      ? `${bi.spirit_dir}/build.sh (reproducible; univrs-dol CI runs build.sh --check)`
      : `${bi.spirit_dir}/build.sh (dol compiles ${bi.dol_source ?? 'world.dol'} straight to wasm; univrs-dol tests/wasm_execution.rs checks it)`,
    wasm: { path: bi.wasm, source: entry.source, sha256: entry.sha256 },
    repo: 'https://github.com/univrs/dol',
    sources,
  };
}
