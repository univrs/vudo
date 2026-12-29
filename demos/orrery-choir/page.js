// Plays vendor/orrery_choir.wasm (compiled from vendor/orrery_choir.dol) on
// the browser world host, with sound. The world draws the choir in 3D and
// writes every note into its own log; this page hands those sound events to
// the SoundHost (RFC 0010 §4–§6). The buttons press the same keys the
// keyboard does: the world reads them as input and records each act.
import { WorldHost, CapabilityPolicy, defaultConfig, systemClock } from '../_shared/vudo-host.js';
import { SpiritRun } from '../_shared/spirit-run.js';
import { attachBrowserIO } from '../_shared/browser-io.js';
import { createWebGL2Backend } from '../_shared/gpu-webgl2.js';
import { SoundHost } from '../_shared/sound.js';
import { play } from './room.js';

const $ = (id) => document.getElementById(id);
const fail = (text) => { $('fail').textContent = text; $('fail').hidden = false; };

async function start() {
  const r = await fetch(new URL('./vendor/orrery_choir.wasm', import.meta.url));
  if (!r.ok) return fail(`orrery_choir.wasm: HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const canvas = $('room');
  const backend = createWebGL2Backend(canvas, { onLost: () => fail('The graphics context was lost. Reload to enter the room again.') });
  if (!backend) return fail('This room needs WebGL 2, which this browser does not offer.');
  backend.setDeferred(true);
  backend.setClearColor([8 / 255, 8 / 255, 8 / 255, 1]);
  backend.setLook({ ambient: 0.22 });

  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: systemClock() }));
  const run = await SpiritRun.create(bytes, { host });
  run.keepLog = false;
  host.setGpuBackend(backend);
  attachBrowserIO(host, canvas);
  run.init();

  const tickUs = Number(run.exports.world_tick_us?.() ?? 0);
  const sound = new SoundHost({ tickUs });
  run.onRecords((recs) => sound.feed(recs));
  const hear = () => { if (!sound.started) sound.start(); $('hear').hidden = true; };
  $('hear').onclick = hear;
  canvas.addEventListener('pointerdown', hear, { once: true });
  for (const b of document.querySelectorAll('#acts button')) {
    b.addEventListener('click', () => {
      hear();
      const code = Number(b.dataset.key);
      host.pushInput({ kind: 1, modifiers: 0, code, x: 0, y: 0 });
      host.pushInput({ kind: 2, modifiers: 0, code, x: 0, y: 0 });
    });
  }

  let on = true;
  document.addEventListener('visibilitychange', () => { on = !document.hidden; if (on) requestAnimationFrame(loop); });
  const loop = () => {
    if (!on) return;
    run.frame();
    backend.present();
    $('badge').textContent = sound.started ? `${sound.stats.played} notes` : '';
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  globalThis.__room = { run, host, sound };

  // Proof: replay the first recorded narrative headless, as run.mjs and the
  // VUDO VM do, and compare with its golden state and sound hashes.
  const [golden, story] = await Promise.all(['./vendor/golden.json', './narratives.json']
    .map(async (f) => (await fetch(new URL(f, import.meta.url))).json()));
  const n = story.narratives[0];
  const g = golden.narratives.find((/** @type {any} */ x) => x.name === n.name);
  const got = await play(bytes, n, story.keys);
  const same = !!g && got.hash === g.state_hash && got.tick === g.tick && got.sound.sha256 === g.sound_sha256;
  $('same').className = `badge ${same ? 'ok' : 'bad'}`;
  $('same').textContent = same ? `"${n.name}" replays to its golden state and sound` : `"${n.name}" replayed to another state or sound`;
}
start().catch((e) => fail(String(e?.message ?? e)));
