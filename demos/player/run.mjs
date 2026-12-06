#!/usr/bin/env node
// Headless oracle for the world player (RFC 0004 D1c), the page `vudo serve`
// embeds. Runs demos/player/session.js, the module the page plays sessions
// with, under Node on the browser host (fake GPU, manual clock):
//
//   - the demo project (project.json) is the world template served by
//     `vudo serve`: its session script is byte-identical to the template's
//     and to the vudo_vm fixture, its wasm is the vendored cube, and its
//     goldens are the template vudo.toml goldens;
//   - every session reaches its golden, with and without the presentation
//     frame() the page calls between tick batches, in any batch size, and
//     with the page's timeline snapshots and inspect() calls interleaved;
//   - a VCIL log recorded by the script session replays to the same golden
//     (the `replay` session kind);
//   - negatives: wrong goldens, malformed scripts, projects and VCIL logs,
//     and a project that withholds input from the guest.
//
// Exits non-zero on any failure and writes last-run.json for the catalog.
//
//   node demos/player/run.mjs

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorldHost, ManualClock, defaultConfig } from '../_shared/vudo-host.js';
import { SpiritRun } from '../_shared/spirit-run.js';
import { Timeline } from '../_shared/timeline.js';
import { sha256, hex } from '../_shared/sha256.js';
import { parseProject, parseScript, loadSession, playHeadless, projectPolicy, frameSteps, vcilLastTick, verdict, SessionPlayer } from './session.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../..');

/** @type {{name:string, ok:boolean, detail:string}[]} */
const checks = [];
const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} ${detail}`);
};
const throws = (/** @type {() => any} */ f) => { try { f(); return null; } catch (e) { return /** @type {Error} */ (e).message; } };

const projectText = readFileSync(join(here, 'project.json'), 'utf8');
const project = parseProject(JSON.parse(projectText));
const fetchBytes = async (/** @type {string} */ url) => new Uint8Array(readFileSync(join(here, url)));
const bytes = await fetchBytes(project.wasm.url);

// ---------------------------------------------------------------------------
// 1. The demo project is the world template as `vudo serve` describes it
// ---------------------------------------------------------------------------
{
  // Synced copies (e.g. vudo.univrs.io public/demos) have no univrs-vudo
  // source tree around them: the template drift checks run in this repo only.
  const inRepo = existsSync(join(repo, 'vudo/vudo_cli/templates/world/vudo.toml.tmpl'));
  if (inRepo) {
    const script = readFileSync(join(here, 'session.script.json'));
    const template = readFileSync(join(repo, 'vudo/vudo_cli/templates/world/tests/session.script.json'));
    const fixture = readFileSync(join(repo, 'vudo/vudo_vm/tests/fixtures/cube.script.json'));
    check('drift session.script.json == world template script', Buffer.compare(script, template) === 0, `${script.length} B, sha256 ${hex(sha256(script)).slice(0, 16)}`);
    check('drift session.script.json == vudo_vm cube fixture', Buffer.compare(script, fixture) === 0, 'vudo/vudo_vm/tests/fixtures/cube.script.json');
  } else console.log('SKIP  univrs-vudo source tree not found; template script / goldens drift unchecked');
  const sha = hex(sha256(bytes));
  const lock = JSON.parse(readFileSync(join(here, '../cube/vendor.lock.json'), 'utf8')).files.find((/** @type {any} */ f) => f.vendored === 'vendor/cube.wasm');
  check('drift wasm is the vendored cube (lock + project.json)', sha === lock.sha256 && sha === project.wasm.sha256 && bytes.length === project.wasm.bytes, `${sha.slice(0, 16)}… ${bytes.length} B`);
  if (inRepo) {
    const toml = readFileSync(join(repo, 'vudo/vudo_cli/templates/world/vudo.toml.tmpl'), 'utf8');
    const tomlGoldens = [...toml.matchAll(/\[\[test\.golden\]\]\s*\nname = "([^"]+)"[\s\S]*?tick = (\d+)\s*\nstate_hash = "([0-9a-f]{64})"/g)].map((m) => ({ name: m[1], tick: Number(m[2]), state_hash: m[3] }));
    const mine = project.sessions.filter((s) => s.from === '[[test.golden]]').map((s) => ({ name: s.name, tick: s.golden?.tick, state_hash: s.golden?.state_hash }));
    check('drift goldens == template vudo.toml [[test.golden]]', tomlGoldens.length === 2 && JSON.stringify(mine) === JSON.stringify(tomlGoldens), tomlGoldens.map((g) => `${g.name} ${g.state_hash.slice(0, 8)}@${g.tick}`).join(', '));
  }
  const cubeGolden = readFileSync(join(here, '../cube/vendor/script_state_hash.hex'), 'utf8').trim();
  check('drift [run] golden == univrs-dol spirit_cube golden', project.sessions[0].golden?.state_hash === cubeGolden && project.sessions[0].golden?.tick === 634, cubeGolden.slice(0, 16));
}

// ---------------------------------------------------------------------------
// 2. Every session reaches its golden, however the page batches it
// ---------------------------------------------------------------------------
/** @type {Record<string, {tick:number, hash:string, golden:string|undefined}>} */
const sessions = {};
/** @type {Uint8Array|null} */
let scriptVcil = null;
for (const s of project.sessions) {
  const loaded = await loadSession(project, s, fetchBytes);
  const A = await playHeadless(bytes, project, loaded);
  check(`[${s.name}] ${s.kind} reaches its golden`, A.verdict.ok === true && !A.error && A.initStatus === 0, `${A.hash.slice(0, 16)} @ tick ${A.tick} · ${A.ms.toFixed(0)} ms`);
  const B = await playHeadless(bytes, project, loaded, { present: true, batch: 7 });
  check(`[${s.name}] batches of 7 + presentation frame() == golden`, B.hash === A.hash && B.tick === A.tick, `${B.packets} packets presented`);
  sessions[s.name] = { tick: A.tick, hash: A.hash, golden: s.golden?.state_hash };
  if (s.kind === 'script' && !scriptVcil) scriptVcil = A.kernelLog;

  // The page's loop: variable batches, timeline snapshots and inspect().
  const clock = new ManualClock();
  const host = new WorldHost(projectPolicy(project.capabilities), defaultConfig({ clock }));
  const run = await SpiritRun.create(bytes, { host });
  run.init();
  const tl = new Timeline({ every: 120 });
  tl.observe(run);
  const sp = new SessionPlayer(run, clock, loaded);
  let k = 0, inspected = 0;
  while (!sp.done) {
    sp.advance(1 + (k++ % 13), true);
    tl.observe(run);
    if (run.inspect()) inspected++;
  }
  check(`[${s.name}] page loop (timeline + inspect) == golden`, run.stateHash() === A.hash && run.worldTick() === A.tick, `${tl.snapshots.length} snapshots, ${inspected} inspector frames`);
  run.dispose();
}

// ---------------------------------------------------------------------------
// 3. A VCIL log recorded by the script session replays to the golden
// ---------------------------------------------------------------------------
{
  const vcil = /** @type {Uint8Array} */ (scriptVcil);
  const last = vcilLastTick(vcil);
  check('VCIL of the script session: 48 + 32 x 634 B, last tick 634', vcil.length === 48 + 32 * 634 && last === 634, `${vcil.length} B`);
  const golden = project.sessions[0].golden;
  /** @type {import('./session.js').LoadedSession} */
  const loaded = { spec: { name: 'replay', from: '[run]', kind: 'replay', url: 'x.vcil', golden }, vcil, lastTick: last };
  const R = await playHeadless(bytes, project, loaded, { present: true, batch: 50 });
  check('replay session (set_replay + tick) reaches the golden', R.verdict.ok === true && !R.error, `${R.hash.slice(0, 16)} @ tick ${R.tick}`);
  const bad = vcil.slice();
  bad[0] = 0x58;
  check('negative: VCIL without magic rejected', /magic/.test(throws(() => vcilLastTick(bad)) ?? ''), throws(() => vcilLastTick(bad)) ?? 'accepted');
  check('negative: truncated VCIL rejected', /length/.test(throws(() => vcilLastTick(vcil.slice(0, vcil.length - 1))) ?? ''), '');
}

// ---------------------------------------------------------------------------
// 4. Negatives
// ---------------------------------------------------------------------------
{
  const s0 = project.sessions[0];
  const loaded = await loadSession(project, s0, fetchBytes);
  const wrong = { ...loaded, spec: { ...s0, golden: { tick: 634, state_hash: '0'.repeat(64) } } };
  const W = await playHeadless(bytes, project, wrong);
  check('negative: a wrong golden hash is a mismatch', W.verdict.ok === false, W.verdict.detail);
  const wrongTick = { ...loaded, spec: { ...s0, golden: { tick: 633, state_hash: /** @type {any} */ (s0.golden).state_hash } } };
  const WT = await playHeadless(bytes, project, wrongTick);
  check('negative: a wrong golden tick is a mismatch', WT.verdict.ok === false, WT.verdict.detail);
  check('verdict without a golden is neither pass nor fail', verdict(undefined, 1, 'x').ok === null, '');
  const noInput = parseProject({ ...project, capabilities: ['world_time', 'world_render'] });
  const NI = await playHeadless(bytes, noInput, loaded);
  check('negative: project without world_input -> hash differs', NI.hash !== sessions[s0.name].hash && NI.tick === 634, `${NI.hash.slice(0, 16)} (input CAPABILITY_DENIED)`);
  check('policy grants only the listed families', projectPolicy(['world_time']).decision('world.input') === 'denied' && projectPolicy(['world_time']).decision('world.time') === 'granted', '');
  const e1 = throws(() => parseScript('{"format":"x","steps":[]}'));
  const e2 = throws(() => parseScript('{"format":"vudo-world-script/1","steps":[{"dt_us":-1}]}'));
  check('negative: script with a wrong format or a negative dt rejected', !!e1 && !!e2, `${e1} | ${e2}`);
  const e3 = throws(() => parseProject({ ...project, format: 'nope' }));
  const e4 = throws(() => parseProject({ ...project, capabilities: ['net'] }));
  const e5 = throws(() => parseProject({ ...project, sessions: [{ name: 'x', from: '[run]', kind: 'ticks' }] }));
  check('negative: malformed project.json rejected', !!e3 && !!e4 && !!e5, `${e3} | ${e4} | ${e5}`);
  const fs = frameSteps(60, 60);
  check('frames session: 60 frames at 60 Hz = 1 s of dt', fs.reduce((n, s) => n + s.dt_us, 0) === 1_000_000 && fs[0].dt_us === 16_666, `first dt ${fs[0].dt_us}`);
}

const failed = checks.filter((c) => !c.ok);
const result = {
  runner: 'demos/player/run.mjs',
  node: process.version,
  project: { name: project.name, wasm_sha256: project.wasm.sha256 },
  sessions,
  golden: { expected: project.sessions[0].golden?.state_hash, actual: sessions[project.sessions[0].name]?.hash, tick: sessions[project.sessions[0].name]?.tick },
  passed: checks.length - failed.length,
  total: checks.length,
  ok: failed.length === 0,
  checks,
};
writeFileSync(join(here, 'last-run.json'), JSON.stringify(result, null, 2) + '\n');
console.log(`\n${result.passed}/${result.total} checks passed`);
if (failed.length) {
  console.error('FAILED:', failed.map((f) => f.name).join(', '));
  process.exit(1);
}
