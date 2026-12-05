#!/usr/bin/env node
// Writes demos/catalog.json from every demos/<id>/demo.json plus that demo's
// last-run.json, sorted by `order`. The catalog is what vudo.univrs.io
// publishes; it is a generated file, so never hand-edit or hand-merge it.
//
//   node demos/build-catalog.mjs           # (re)write catalog.json
//   node demos/build-catalog.mjs --check   # exit 1 if stale or any demo is invalid
//
// A demo directory is any direct subdirectory of demos/ whose name does not
// start with `_` or `.` and is not `node_modules`. Each one MUST have a
// demo.json that validates against demo.schema.json, and the runner and
// entry files it names MUST exist.

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEMOS_DIR = dirname(fileURLToPath(import.meta.url));
export const CATALOG = join(DEMOS_DIR, 'catalog.json');
const SCHEMA = JSON.parse(readFileSync(join(DEMOS_DIR, 'demo.schema.json'), 'utf8'));

/** Directory names under demos/ that are demos. @returns {string[]} */
export function demoDirs() {
  return readdirSync(DEMOS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !/^[_.]/.test(d.name) && d.name !== 'node_modules')
    .map((d) => d.name)
    .sort();
}

/**
 * Minimal JSON Schema check covering the keywords demo.schema.json uses.
 * @param {any} v @param {any} s @param {string} at @param {string[]} errs
 */
function validate(v, s, at, errs) {
  const types = s.type === undefined ? null : [].concat(s.type);
  if (types) {
    const t = v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) {
      errs.push(`${at}: expected ${types.join('|')}, got ${t}`);
      return;
    }
  }
  if (typeof v === 'string') {
    if (s.minLength !== undefined && v.length < s.minLength) errs.push(`${at}: shorter than ${s.minLength}`);
    if (s.maxLength !== undefined && v.length > s.maxLength) errs.push(`${at}: longer than ${s.maxLength}`);
    if (s.pattern && !new RegExp(s.pattern, 'u').test(v)) errs.push(`${at}: ${JSON.stringify(v)} does not match ${s.pattern}`);
  }
  if (typeof v === 'number' && s.minimum !== undefined && v < s.minimum) errs.push(`${at}: below ${s.minimum}`);
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) errs.push(`${at}: fewer than ${s.minItems} items`);
    if (s.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) errs.push(`${at}: items not unique`);
    if (s.items) v.forEach((x, i) => validate(x, s.items, `${at}[${i}]`, errs));
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of s.required ?? []) if (!(k in v)) errs.push(`${at}: missing "${k}"`);
    for (const [k, x] of Object.entries(v)) {
      if (s.properties?.[k]) validate(x, s.properties[k], `${at}.${k}`, errs);
      else if (s.additionalProperties === false) errs.push(`${at}: unknown property "${k}"`);
    }
  }
}

/**
 * Load and validate demos/<dir>/demo.json.
 * @param {string} dir
 * @returns {{meta: any, errors: string[]}}
 */
export function loadDemo(dir) {
  const base = join(DEMOS_DIR, dir);
  const p = join(base, 'demo.json');
  if (!existsSync(p)) return { meta: null, errors: [`${dir}/demo.json is missing`] };
  /** @type {any} */
  let meta;
  try {
    meta = JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    return { meta: null, errors: [`${dir}/demo.json: ${/** @type {Error} */ (e).message}`] };
  }
  /** @type {string[]} */
  const errors = [];
  validate(meta, SCHEMA, `${dir}/demo.json`, errors);
  if (meta && typeof meta === 'object') {
    if (meta.id !== dir) errors.push(`${dir}/demo.json: id "${meta.id}" must equal the directory name "${dir}"`);
    for (const k of ['runner', 'entry']) {
      if (typeof meta[k] === 'string' && !(existsSync(join(base, meta[k])) && statSync(join(base, meta[k])).isFile())) {
        errors.push(`${dir}/demo.json: ${k} "${meta[k]}" does not exist`);
      }
    }
  }
  return { meta, errors };
}

/**
 * The catalog view of a demo's last-run.json. Runners report counts under
 * different names; the first present pair wins.
 * @param {string} dir
 */
export function lastRun(dir) {
  const p = join(DEMOS_DIR, dir, 'last-run.json');
  if (!existsSync(p)) return { status: 'none', timestamp: null, passed: null, total: null, node: null };
  const j = JSON.parse(readFileSync(p, 'utf8'));
  /** @type {[number|null, number|null]} */
  let pt = [null, null];
  if (Number.isInteger(j.passed) && Number.isInteger(j.total)) pt = [j.passed, j.total];
  else if (Number.isInteger(j.checks_passed) && Number.isInteger(j.checks_total)) pt = [j.checks_passed, j.checks_total];
  else if (Array.isArray(j.checks)) pt = [j.checks.filter((/** @type {any} */ c) => c.ok).length, j.checks.length];
  return { status: j.ok === true ? 'pass' : 'fail', timestamp: j.timestamp ?? null, passed: pt[0], total: pt[1], node: j.node ?? null };
}

/** Build the catalog. @returns {{text: string, errors: string[]}} */
export function buildCatalog() {
  /** @type {string[]} */
  const errors = [];
  /** @type {any[]} */
  const demos = [];
  for (const dir of demoDirs()) {
    const { meta, errors: e } = loadDemo(dir);
    errors.push(...e);
    if (!e.length) demos.push({ ...meta, path: `${dir}/`, last_run: lastRun(dir) });
  }
  demos.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const orders = demos.map((d) => d.order);
  for (const o of new Set(orders)) {
    if (orders.filter((x) => x === o).length > 1) errors.push(`order ${o} is used by more than one demo (${demos.filter((d) => d.order === o).map((d) => d.id).join(', ')})`);
  }
  const catalog = {
    note: 'GENERATED by `node demos/build-catalog.mjs` from demos/*/demo.json and demos/*/last-run.json. Do not edit or hand-merge; regenerate.',
    schema: 'demo.schema.json',
    demos,
  };
  return { text: JSON.stringify(catalog, null, 2) + '\n', errors };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes('--check');
  const { text, errors } = buildCatalog();
  for (const e of errors) console.error(`ERROR  ${e}`);
  if (check) {
    const current = existsSync(CATALOG) ? readFileSync(CATALOG, 'utf8') : null;
    if (current !== text) {
      console.error(`ERROR  demos/catalog.json is ${current === null ? 'missing' : 'stale'}: run \`node demos/build-catalog.mjs\` and commit the result`);
      process.exit(1);
    }
    if (errors.length) process.exit(1);
    console.log(`catalog.json up to date (${JSON.parse(text).demos.length} demos)`);
  } else {
    if (errors.length) process.exit(1);
    writeFileSync(CATALOG, text);
    console.log(`wrote demos/catalog.json (${JSON.parse(text).demos.length} demos)`);
  }
}
