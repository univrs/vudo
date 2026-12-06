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
  for (const bi of lock.build_info ? [lock.build_info].flat() : []) rows.push(checkBuildInfo(demoDir, lock, bi));
  return { rows, dolDir, dolFound };
}

/**
 * A build-info file (written by revendor.mjs) must agree with the lock: same
 * dol commit, and a wasm SHA-256 equal to the lock entry and to the file.
 * `bi` is one `build_info` entry of the lock (one entry, or one per world).
 * @param {string} demoDir @param {any} lock @param {any} [bi] @returns {DriftRow}
 */
export function checkBuildInfo(demoDir, lock, bi = lock.build_info) {
  const file = bi.out;
  const p = join(demoDir, file);
  if (!existsSync(p)) return { file, ok: false, detail: 'missing: run node demos/revendor.mjs' };
  const info = JSON.parse(readFileSync(p, 'utf8'));
  const entry = lock.files.find((/** @type {LockEntry} */ f) => f.vendored === bi.wasm);
  const wasm = entry ? hex(sha256(readFileSync(join(demoDir, entry.vendored)))) : null;
  const problems = [];
  if (info.dol_commit !== lock.source_commit) problems.push(`dol_commit ${String(info.dol_commit).slice(0, 7)} != lock ${String(lock.source_commit).slice(0, 7)}`);
  if (!entry || info.wasm?.sha256 !== entry.sha256) problems.push(`wasm.sha256 != lock entry ${bi.wasm}`);
  if (info.wasm?.sha256 !== wasm) problems.push(`wasm.sha256 != sha256(${bi.wasm})`);
  if (info.wasm?.path !== bi.wasm) problems.push('wasm.path differs from the lock build_info wasm');
  if (!info.dol_version || !info.build_id) problems.push('dol_version / build_id missing');
  if (!info.repo || !info.sources?.world_dol || !info.sources?.abi) problems.push('repo / sources missing');
  return {
    file,
    ok: problems.length === 0,
    detail: problems.length ? `${problems.join('; ')} (re-vendor; never edit by hand)` : `dol ${info.dol_version} @ ${info.dol_commit.slice(0, 7)}, build ${info.build_id}`,
  };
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

/**
 * @typedef {{ref:string, path:string, anchor?:string, text?:string}} DolLink
 *   A link into univrs-dol: https://github.com/univrs/dol/(blob|tree)/<ref>/<path>[#anchor].
 */

const DOL_LINK = /https:\/\/github\.com\/univrs\/dol\/(?:blob|tree)\/([^/\s)]+)\/([^\s)#?]+)(?:\?[^\s)#]*)?(?:#([^\s)]+))?/g;

/** Every univrs-dol blob/tree link in `text` (markdown or plain). @param {string} text @returns {DolLink[]} */
export function dolLinksIn(text) {
  return [...text.matchAll(DOL_LINK)].map((m) => ({ ref: m[1], path: m[2].replace(/\/$/, ''), anchor: m[3] }));
}

/** GitHub's heading anchor for a markdown heading line's text. @param {string} h */
export function githubSlug(h) {
  return h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

/**
 * Checks that each link resolves in the univrs-dol checkout: the path exists
 * at `ref` (`git cat-file -e`; `main` is tried as origin/main, then main),
 * and a `#anchor` is a markdown heading of that file at that ref. A shallow
 * checkout may lack `ref`: then the path must exist in the working tree and
 * the row says WARN.
 * @param {string} dolDir @param {DolLink[]} links @returns {DriftRow[]}
 */
export function checkDolLinks(dolDir, links) {
  /** @type {DriftRow[]} */
  const rows = [];
  const seen = new Set();
  for (const l of links) {
    const key = `${l.ref}:${l.path}#${l.anchor ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const refs = l.ref === 'main' ? ['origin/main', 'main'] : [l.ref];
    let found = null;
    for (const r of refs) {
      try {
        execFileSync('git', ['-C', dolDir, 'cat-file', '-e', `${r}:${l.path}`], { stdio: 'ignore' });
        found = r;
        break;
      } catch { /* next */ }
    }
    const file = `univrs-dol ${l.ref.slice(0, 12)}:${l.path}${l.anchor ? `#${l.anchor}` : ''}`;
    if (!found) {
      const wt = existsSync(join(dolDir, l.path));
      rows.push({ file, ok: wt && !l.anchor, detail: wt ? (l.anchor ? `${l.ref} not in the checkout; cannot check #${l.anchor}` : `WARN ${l.ref} not in the checkout (shallow?); path exists in the working tree`) : `${l.path} not found at ${l.ref} nor in the working tree` });
      continue;
    }
    if (l.anchor) {
      let text = '';
      try { text = execFileSync('git', ['-C', dolDir, 'show', `${found}:${l.path}`], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 }).toString(); } catch { /* empty */ }
      const lineAnchor = /^L(\d+)$/.exec(l.anchor);
      const ok = lineAnchor
        ? Number(lineAnchor[1]) <= text.split('\n').length
        : text.split('\n').some((ln) => /^#{1,6}\s/.test(ln) && githubSlug(ln.replace(/^#{1,6}\s+/, '')) === l.anchor);
      rows.push({ file, ok, detail: ok ? `exists at ${found}` : `#${l.anchor} is not a heading of ${l.path} at ${found}` });
      continue;
    }
    rows.push({ file, ok: true, detail: `exists at ${found}` });
  }
  return rows;
}
