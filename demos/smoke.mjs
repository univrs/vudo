#!/usr/bin/env node
// Browser smoke test for every demo (CI job `demos`).
//
//   node demos/smoke.mjs [--out DIR] [--headed] [page ...]   (page: catalog or a demo id)
//
// Serves demos/ over HTTP, then loads the catalog page and each demo's
// `entry` (from demo.json) in headless Chromium with WebGL2 on SwiftShader.
// Demo pages get `?backend=webgl2` (pages that pick a GPU backend must honour
// it; others ignore it). Each page is checked in the dark theme and again
// after clicking `.theme-toggle` (light). A page fails on:
//   - any console error or uncaught page error,
//   - any failed request or HTTP status >= 400, except Google Fonts and
//     shine.univrs.io (allowed to be offline),
//   - any `.badge.bad`, any badge still in a transient state ("running",
//     "loading", ...) after the settle timeout, or no `.badge.ok` at all.
// Screenshots go to DIR (default demos/.smoke/), uploaded as a CI artifact.
//
// `godseye-worlds` loads each God's Eye world (orrery, cube, hello-dol)
// through the page's world picker, plays its scripted session in the page
// to the world's golden, and hello-dol's ticks session to the recorded
// nexus run ("matches nexus").
//
// World player pages (`window.__player`, demos/player and `vudo serve`)
// must also finish their autoplayed vudo.toml session at its golden tick
// and state hash with a GPU backend rendering. The `vudo-serve` page is the
// real server: a world-template project with the vendored cube.wasm as its
// build output, served by the `vudo` binary from $VUDO_BIN or
// vudo/target/{debug,release}/vudo. `vudo-serve-dol` is the same server on
// the vendored hello-dol.wasm, a DOL-only world with no time-travel exports,
// which the player must play without them. Without a binary these are skipped
// (SMOKE_REQUIRE_VUDO=1 makes that a failure).
//
// Playwright: `playwright` or `playwright-core` from demos/node_modules
// (`npm --prefix demos ci`), else $PLAYWRIGHT_DIR, else the shared install
// at ~/repos/tools/playwright (local machines only).

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { DEMOS_DIR, demoDirs, loadDemo } from './build-catalog.mjs';

const args = process.argv.slice(2);
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : join(DEMOS_DIR, '.smoke');
const headed = args.includes('--headed');
const only = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--out');
const SETTLE_MS = 30_000;
const ALLOWED_OFFLINE = /^https?:\/\/(fonts\.googleapis\.com|fonts\.gstatic\.com|shine\.univrs\.io)\//;
const TRANSIENT = /^(running|loading|checking|pending|not loaded|no run|starting|-)$/i;

/** @returns {Promise<any>} the playwright `chromium` browser type */
async function loadChromium() {
  const candidates = [join(DEMOS_DIR, 'package.json')];
  if (process.env.PLAYWRIGHT_DIR) candidates.push(join(process.env.PLAYWRIGHT_DIR, 'package.json'));
  candidates.push(join(homedir(), 'repos/tools/playwright/package.json'));
  for (const base of candidates) {
    if (!existsSync(base)) continue;
    const req = createRequire(base);
    for (const name of ['playwright', 'playwright-core']) {
      try {
        const m = req(name);
        console.log(`playwright: ${name} via ${base}`);
        return m.chromium;
      } catch { /* next */ }
    }
  }
  throw new Error('playwright not found: run `npm --prefix demos ci` (or set PLAYWRIGHT_DIR)');
}

const MIME = /** @type {Record<string,string>} */ ({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.toml': 'text/plain; charset=utf-8', '.hex': 'text/plain', '.wat': 'text/plain',
});

/** Static server rooted at demos/. @returns {Promise<{url:string, close:() => void}>} */
function serve() {
  const server = createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    let file = normalize(join(DEMOS_DIR, p));
    if (file !== DEMOS_DIR && !file.startsWith(DEMOS_DIR + sep)) { res.writeHead(403).end(); return; }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(readFileSync(file));
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => {
    const a = /** @type {import('node:net').AddressInfo} */ (server.address());
    ok({ url: `http://127.0.0.1:${a.port}/`, close: () => server.close() });
  }));
}

/**
 * `vudo serve` on a world-template project whose build output is the
 * vendored cube.wasm, or with `dol` the vendored hello-dol.wasm: a DOL-only
 * world that exports the core contract and no time-travel exports.
 * @param {boolean} [dol] @returns {Promise<{url:string, close:() => void}|string>} a reason string when skipped
 */
async function vudoServe(dol = false) {
  const root = join(DEMOS_DIR, '..');
  const bins = process.env.VUDO_BIN ? [process.env.VUDO_BIN]
    : ['debug', 'release'].map((p) => join(root, 'vudo/target', p, 'vudo')).filter((b) => existsSync(b)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const bin = bins[0];
  if (!bin || !existsSync(bin)) return 'no vudo binary (set VUDO_BIN or `cargo build -p vudo_cli` in vudo/)';
  const tmp = mkdtempSync(join(tmpdir(), 'vudo-serve-smoke-'));
  const env = { ...process.env, HOME: tmp };
  if (spawnSync(bin, ['serve', '--help'], { env }).status !== 0) return `${bin} has no \`serve\` command (stale build?)`;
  const made = spawnSync(bin, ['new', 'served-world', '--template', 'world'], { cwd: tmp, env, encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`vudo new failed: ${made.stderr}`);
  const proj = join(tmp, 'served-world');
  copyFileSync(join(DEMOS_DIR, dol ? 'godseye/vendor/hello.wasm' : 'cube/vendor/cube.wasm'), join(proj, 'served-world.wasm'));
  if (dol) {
    const golden = readFileSync(join(DEMOS_DIR, 'godseye/vendor/hello_ticks_600_state_hash.hex'), 'utf8').trim();
    writeFileSync(join(proj, 'vudo.toml'), `[build]\ntrack = "rust"\noutput = "served-world.wasm"\n\n[[test.golden]]\nname = "idle-600-ticks"\nticks = 600\ntick = 600\nstate_hash = "${golden}"\n`);
  }
  const child = spawn(bin, ['serve', '--port', '0'], { cwd: proj, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise((ok, fail) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = /http:\/\/127\.0\.0\.1:\d+\//.exec(out);
      if (m) ok(m[0]);
    });
    child.on('exit', (c) => fail(new Error(`vudo serve exited (${c}):\n${out}`)));
  });
  console.log(`vudo-serve: ${bin} serving ${proj} at ${url}`);
  return { url, close: () => { child.kill(); rmSync(tmp, { recursive: true, force: true }); } };
}

const chromium = await loadChromium();
mkdirSync(outDir, { recursive: true });
const srv = await serve();
const browser = await chromium.launch({
  headless: !headed,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});

/** @type {{name:string, url:string}[]} */
const pages = [{ name: 'catalog', url: srv.url }];
for (const dir of demoDirs()) {
  const { meta, errors } = loadDemo(dir);
  if (!meta || errors.length) { pages.push({ name: dir, url: '' }); continue; }
  pages.push({ name: dir, url: `${srv.url}${dir}/${meta.entry}?backend=webgl2` });
}
/** @type {{url:string, close:() => void}[]} */
const served = [];
for (const [name, dol] of /** @type {[string, boolean][]} */ ([['vudo-serve', false], ['vudo-serve-dol', true]])) {
  if (only.length && !only.includes(name)) continue;
  const v = await vudoServe(dol);
  if (typeof v === 'string') {
    console.log(`SKIP  ${name}: ${v}`);
    if (process.env.SMOKE_REQUIRE_VUDO === '1') pages.push({ name, url: '' });
  } else {
    served.push(v);
    pages.push({ name, url: `${v.url}?backend=webgl2` });
  }
}

/** @type {{name:string, ok:boolean, badges:string, problems:string[]}[]} */
const results = [];
for (const pg of pages.filter((p) => !only.length || only.includes(p.name))) {
  /** @type {string[]} */
  const problems = [];
  if (!pg.url) {
    results.push({ name: pg.name, ok: false, badges: '-', problems: [pg.name.startsWith('vudo-serve') ? 'no vudo binary (SMOKE_REQUIRE_VUDO=1)' : 'invalid or missing demo.json (see build-catalog --check)'] });
    continue;
  }
  const pageT0 = Date.now();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
  // The animated SVG grain (soul.css, pure CSS, no JS) is an feTurbulence
  // layer at 200% of the viewport. Under SwiftShader its first raster blocks
  // the page for 20-40 s, so the smoke test hides it. Nothing else changes.
  await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const s = document.createElement('style');
    s.textContent = '.grain-overlay{display:none!important}';
    document.head.append(s);
  }));
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (ALLOWED_OFFLINE.test(m.location()?.url ?? '')) return;
    problems.push(`console error: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('requestfailed', (r) => {
    if (!ALLOWED_OFFLINE.test(r.url())) problems.push(`request failed: ${r.url()} (${r.failure()?.errorText})`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400 && !ALLOWED_OFFLINE.test(r.url())) problems.push(`HTTP ${r.status()}: ${r.url()}`);
  });

  /** @returns {Promise<{cls:string, text:string, id:string}[]>} */
  const badges = () => page.$$eval('.badge', (els) => els.map((e) => ({
    cls: [...e.classList].filter((c) => c !== 'badge').join(' '),
    text: (e.textContent ?? '').trim(),
    id: e.id || e.closest('h2')?.textContent?.trim().split(/\s+/)[0] || '',
  })));
  const settled = async () => {
    const t0 = Date.now();
    let last = '';
    let stableSince = Date.now();
    for (;;) {
      const b = await badges();
      const key = JSON.stringify(b);
      if (key !== last) { last = key; stableSince = Date.now(); }
      const busy = b.some((x) => TRANSIENT.test(x.text) && !x.cls.includes('ok') && !x.cls.includes('bad'));
      if (!busy && Date.now() - stableSince > 1500) return b;
      if (Date.now() - t0 > SETTLE_MS) return b;
      await page.waitForTimeout(250);
    }
  };
  /** @param {string} theme */
  const judge = async (theme) => {
    const b = await settled();
    for (const x of b) {
      if (x.cls.includes('bad')) problems.push(`[${theme}] badge ${x.id || '?'} is bad: "${x.text}"`);
      else if (TRANSIENT.test(x.text) && !x.cls.includes('ok')) problems.push(`[${theme}] badge ${x.id || '?'} never settled: "${x.text}"`);
    }
    if (!b.some((x) => x.cls.includes('ok'))) problems.push(`[${theme}] no badge reads ok/pass`);
    // The screenshot is a review artifact, not the oracle (the badges are).
    // On CPU-only runners (SwiftShader) a full-page raster of a long page can
    // exceed any sane timeout, which made CI fail intermittently even though
    // every badge passed. So: viewport only, and a slow shot is a warning.
    try {
      await page.screenshot({ path: join(outDir, `${pg.name}-${theme}.png`), animations: 'disabled', timeout: 30_000 });
    } catch (e) {
      console.warn(`  warning: ${pg.name} [${theme}] screenshot skipped: ${String(e.message ?? e).split('\n')[0]}`);
    }
    return b;
  };

  try {
    const resp = await page.goto(pg.url, { waitUntil: 'load', timeout: 30_000 });
    if (!resp || !resp.ok()) problems.push(`entry returned ${resp?.status()}`);
    const b = await judge('dark');
    // World player: the autoplayed session ends on its golden, rendered.
    const pl = await page.evaluate(() => {
      const p = /** @type {any} */ (window).__player;
      if (!p) return null;
      const s = p.session;
      return { session: s, golden: p.project.sessions.find((/** @type {any} */ x) => x.name === s?.name)?.golden ?? null, backend: p.backend, headless: p.headless };
    });
    if (pl) {
      const s = pl.session, g = pl.golden;
      if (!s || !s.done) problems.push('player: autoplayed session did not finish');
      else if (!g) problems.push(`player: session ${s.name} has no golden`);
      else if (s.hash !== g.state_hash || (g.tick != null && s.tick !== g.tick)) problems.push(`player: ${s.name} reached ${s.hash} @ ${s.tick}, golden ${g.state_hash} @ ${g.tick}`);
      if (pl.backend === 'none') problems.push('player: no GPU backend; the session must replay with rendering on');
      if (!pl.headless.length || pl.headless.some((/** @type {any} */ h) => !h.ok)) problems.push(`player: headless goldens ${JSON.stringify(pl.headless)}`);
      if (s?.done) console.log(`${pg.name}: session ${s.name} -> ${s.hash.slice(0, 16)} @ tick ${s.tick} on ${pl.backend}; headless ${pl.headless.map((/** @type {any} */ h) => `${h.name} ${h.ok ? 'ok' : 'FAIL'}`).join(', ')}`);
    }
    if (await page.$('.theme-toggle')) {
      await page.click('.theme-toggle');
      await page.waitForTimeout(400);
      const theme = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
      if (theme !== 'light') problems.push(`theme toggle did not switch to light (data-theme="${theme}")`);
      await judge('light');
    }
    console.log(`${pg.name}: ${((Date.now() - pageT0) / 1000).toFixed(1)} s`);
    results.push({ name: pg.name, ok: problems.length === 0, badges: b.map((x) => `${x.cls}:${x.text}`).join(', '), problems });
  } catch (e) {
    problems.push(`exception: ${/** @type {Error} */ (e).message.split('\n')[0]}`);
    results.push({ name: pg.name, ok: false, badges: '-', problems });
  }
  await ctx.close();
}

// God's Eye worlds: load each world through the page's world picker
// (#guest) and play its sessions in the page until they reach the world's
// golden: the scripted session (?session=oracle) for every world, and the
// ticks session for hello-dol, whose recorded nexus run must then show as
// "matches nexus". Every badge must stay free of `.badge.bad`.
if (!only.length || only.includes('godseye-worlds')) {
  const WORLDS = [
    { id: 'orrery', golden: 'vendor/script_state_hash.hex', tick: 739, session: 'oracle', nexus: 'none' },
    { id: 'cube', golden: 'vendor/cube_script_state_hash.hex', tick: 634, session: 'oracle', nexus: 'match' },
    { id: 'hello-dol', golden: 'vendor/hello_script_state_hash.hex', tick: 621, session: 'oracle', nexus: 'none' },
    { id: 'hello-dol', golden: 'vendor/hello_ticks_600_state_hash.hex', tick: 600, session: 'ticks', nexus: 'match' },
  ];
  // "matches nexus" only if a recorded run is for the vendored wasm; an
  // older build's run with the same hash shows as "other-wasm", any other
  // as history ("no node run for this build yet").
  const nx = JSON.parse(readFileSync(join(DEMOS_DIR, 'godseye/nexus-runs.json'), 'utf8'));
  // The same holds for every world: expect "match" exactly when a run of its
  // vendored wasm in that session is recorded.
  const wasmOf = { orrery: 'orrery.wasm', cube: 'cube.wasm', 'hello-dol': 'hello.wasm' };
  for (const w of WORLDS) {
    const sha = createHash('sha256').update(readFileSync(join(DEMOS_DIR, 'godseye/vendor', wasmOf[/** @type {'orrery'|'cube'|'hello-dol'} */ (w.id)]))).digest('hex');
    const session = w.session === 'oracle' ? 'scripted' : 'ticks';
    const golden = readFileSync(join(DEMOS_DIR, 'godseye', w.golden), 'utf8').trim();
    const runs = nx.runs.filter((/** @type {any} */ r) => r.world === w.id && r.session === session);
    if (runs.some((/** @type {any} */ r) => r.wasm_sha256 === sha)) w.nexus = 'match';
    // A run of another build that reached the same hash at the same tick
    // shows as "same hash, other wasm build" (oracle.js `other-wasm`).
    else if (runs.some((/** @type {any} */ r) => r.tick === w.tick && r.state_hash === golden)) w.nexus = 'other-wasm';
    else w.nexus = 'none';
  }
  /** @type {string[]} */
  const problems = [];
  const t0 = Date.now();
  // A small window: CI draws every frame in software, and at 1280x900 the
  // orrery alone could pass its 300 s limit. Hashes don't depend on the size.
  const ctx = await browser.newContext({ viewport: { width: 640, height: 480 }, colorScheme: 'dark' });
  await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const s = document.createElement('style');
    s.textContent = '.grain-overlay{display:none!important}';
    document.head.append(s);
  }));
  const page = await ctx.newPage();
  let where = 'godseye';
  page.on('console', (m) => { if (m.type() === 'error' && !ALLOWED_OFFLINE.test(m.location()?.url ?? '')) problems.push(`[${where}] console error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${where}] page error: ${e.message}`));
  page.on('response', (r) => { if (r.status() >= 400 && !ALLOWED_OFFLINE.test(r.url())) problems.push(`[${where}] HTTP ${r.status()}: ${r.url()}`); });
  /** Picks `value` in a select that reloads the page. @param {string} sel @param {string} value */
  const pick = async (sel, value) => {
    if (await page.$eval(sel, (/** @type {HTMLSelectElement} */ e, v) => e.value === v, value)) return;
    await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.selectOption(sel, value)]);
  };
  /** @type {string[]} */
  const summary = [];
  try {
    await page.goto(`${srv.url}godseye/index.html?backend=webgl2`, { waitUntil: 'load', timeout: 30_000 });
    for (const w of WORLDS) {
      where = `${w.id}/${w.session}`;
      await page.waitForFunction(() => !!(/** @type {any} */ (window).__godseye), null, { timeout: 60_000 });
      await pick('#session', w.session);
      await page.waitForFunction(() => !!(/** @type {any} */ (window).__godseye), null, { timeout: 60_000 });
      await pick('#guest', w.id);
      await page.waitForFunction(() => /** @type {any} */ (window).__godseye?.session?.done === true, null, { timeout: 300_000, polling: 500 });
      await page.waitForTimeout(600); // let the HUD repaint
      const got = await page.evaluate(() => { const g = /** @type {any} */ (window).__godseye; return { world: g.world.id, tick: g.tick, hash: g.hash, session: g.session, nexus: g.nexus, oracle: g.oracle, backend: g.backend, missing: g.world.missing }; });
      const want = readFileSync(join(DEMOS_DIR, 'godseye', w.golden), 'utf8').trim();
      const b = await page.$$eval('.badge', (els) => els.map((e) => ({ id: e.id, cls: [...e.classList].filter((c) => c !== 'badge').join(' '), text: (e.textContent ?? '').trim() })));
      const ok = got.world === w.id && got.tick === w.tick && got.hash === want;
      if (!ok) problems.push(`[${where}] reached ${got.world} ${got.hash.slice(0, 16)} @ ${got.tick}, golden ${want.slice(0, 16)} @ ${w.tick}`);
      if (got.oracle?.mismatch || got.oracle?.match === 0) problems.push(`[${where}] headless oracle: ${JSON.stringify(got.oracle)}`);
      if (got.nexus.state !== w.nexus) problems.push(`[${where}] nexus verdict ${got.nexus.state}, want ${w.nexus} (${got.nexus.reason})`);
      if (got.backend === 'none') problems.push(`[${where}] no GPU backend`);
      for (const x of b) if (x.cls.includes('bad')) problems.push(`[${where}] badge ${x.id || '?'} is bad: "${x.text}"`);
      const nb = b.find((x) => x.id === 'nexus-badge');
      if (w.nexus === 'match' && !nb?.cls.split(' ').includes('ok')) problems.push(`[${where}] nexus badge not ok: "${nb?.text}"`);
      if (w.id === 'hello-dol' && !b.some((x) => x.id === 'tl-badge' && /not exported/.test(x.text))) problems.push(`[${where}] time travel does not say "not exported by this world"`);
      summary.push(`${w.id}/${w.session}: ${got.hash.slice(0, 16)} @ ${got.tick} ${ok ? '= golden' : 'MISMATCH'}, oracle ${got.oracle?.match ?? 0} matched, nexus ${got.nexus.state}; "${nb?.text}"`);
      try {
        await page.screenshot({ path: join(outDir, `godseye-${w.id}-${w.session}.png`), animations: 'disabled', timeout: 30_000 });
      } catch (e) { console.warn(`  warning: godseye ${where} screenshot skipped: ${String(/** @type {any} */ (e).message ?? e).split('\n')[0]}`); }
    }
  } catch (e) {
    problems.push(`[${where}] exception: ${/** @type {Error} */ (e).message.split('\n')[0]}`);
  }
  for (const l of summary) console.log(`godseye-worlds: ${l}`);
  console.log(`godseye-worlds: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  results.push({ name: 'godseye-worlds', ok: problems.length === 0, badges: summary.map((l) => l.split(':')[0]).join(', '), problems });
  await ctx.close();
}

await browser.close();
srv.close();
for (const v of served) v.close();

const w = Math.max(...results.map((r) => r.name.length));
console.log(`\n${'page'.padEnd(w)}  result  badges`);
for (const r of results) {
  console.log(`${r.name.padEnd(w)}  ${r.ok ? 'PASS  ' : 'FAIL  '}  ${r.badges}`);
  for (const p of [...new Set(r.problems)]) console.log(`${''.padEnd(w)}    - ${p}`);
}
const bad = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - bad}/${results.length} pages pass; screenshots in ${outDir}`);
if (bad) process.exit(1);
