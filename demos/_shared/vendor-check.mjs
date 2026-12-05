// Node-only: verifies a demo's vendored files against its vendor.lock.json
// and against the sibling univrs-dol checkout (drift check).
//
// The sibling repo is found at $UNIVRS_DOL_DIR, else ../../../univrs-dol
// relative to the demos/<demo>/ directory (i.e. next to this repo).
//
// If the checkout's working tree does not match the lock (it may be on an
// older or unrelated branch), the file is also read from the lock's
// `source_commit` with `git show`. A match there passes with a WARN detail,
// because it proves the vendored copy came from that commit but says
// nothing about the checked-out branch. A mismatch at the recorded commit
// always fails.

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { sha256, hex } from './sha256.js';

/**
 * @typedef {{vendored:string, source:string, sha256:string}} LockEntry
 * @typedef {{file:string, ok:boolean, detail:string}} DriftRow
 */

/**
 * @param {string} demoDir absolute path of demos/<demo>
 * @returns {{rows: DriftRow[], dolDir: string, dolFound: boolean}}
 */
export function checkVendored(demoDir) {
  const lock = JSON.parse(readFileSync(join(demoDir, 'vendor.lock.json'), 'utf8'));
  const dolDir = process.env.UNIVRS_DOL_DIR
    ? resolve(process.env.UNIVRS_DOL_DIR)
    : resolve(demoDir, '../../../univrs-dol');
  const dolFound = existsSync(join(dolDir, 'worlds'));
  /** @type {DriftRow[]} */
  const rows = [];
  for (const /** @type {LockEntry} */ e of lock.files) {
    const local = hex(sha256(readFileSync(join(demoDir, e.vendored))));
    rows.push({
      file: e.vendored,
      ok: local === e.sha256,
      detail: local === e.sha256 ? `sha256 ${local}` : `vendored sha256 ${local} != lock ${e.sha256}`,
    });
    if (dolFound) {
      const p = join(dolDir, e.source);
      const src = existsSync(p) ? hex(sha256(readFileSync(p))) : 'missing';
      if (src === e.sha256) {
        rows.push({ file: `univrs-dol:${e.source}`, ok: true, detail: 'matches lock' });
        continue;
      }
      const atCommit = lock.source_commit ? gitShowSha(dolDir, lock.source_commit, e.source) : null;
      rows.push({
        file: `univrs-dol:${e.source}`,
        ok: atCommit === e.sha256,
        detail: atCommit === e.sha256
          ? `WARN checkout has ${src === 'missing' ? 'no such file' : `sha256 ${src.slice(0, 16)}…`}; matches lock at ${lock.source_commit.slice(0, 7)}`
          : `univrs-dol sha256 ${src} != lock ${e.sha256}${atCommit ? ` (at ${lock.source_commit.slice(0, 7)}: ${atCommit})` : ''} (re-vendor deliberately)`,
      });
    }
  }
  return { rows, dolDir, dolFound };
}

/** SHA-256 hex of `path` at `commit` in the repo at `dir`, or null. @param {string} dir @param {string} commit @param {string} path */
function gitShowSha(dir, commit, path) {
  try {
    const bytes = execFileSync('git', ['-C', dir, 'show', `${commit}:${path}`], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
    return hex(sha256(new Uint8Array(bytes)));
  } catch {
    return null;
  }
}
