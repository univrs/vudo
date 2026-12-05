// Node-only: verifies a demo's vendored files against its vendor.lock.json
// and against the sibling univrs-dol checkout (drift check).
//
// The sibling repo is found at $UNIVRS_DOL_DIR, else ../../../univrs-dol
// relative to the demos/<demo>/ directory (i.e. next to this repo).

import { readFileSync, existsSync } from 'node:fs';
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
      rows.push({
        file: `univrs-dol:${e.source}`,
        ok: src === e.sha256,
        detail: src === e.sha256 ? 'matches lock' : `univrs-dol sha256 ${src} != lock ${e.sha256} (re-vendor deliberately)`,
      });
    }
  }
  return { rows, dolDir, dolFound };
}
