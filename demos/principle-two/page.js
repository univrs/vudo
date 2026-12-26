// Plays vendor/principle_two.wasm (compiled from vendor/principle_two.dol) on the
// browser world host, with sound. The world draws everything, its buttons
// included, and writes every note into its own log; this page only hands
// those sound events to the SoundHost (RFC 0010 §4–§6).
import { WorldHost, CapabilityPolicy, defaultConfig, systemClock } from '../_shared/vudo-host.js';
import { SpiritRun } from '../_shared/spirit-run.js';
import { attachBrowserIO } from '../_shared/browser-io.js';
import { createWebGL2Backend } from '../_shared/gpu-webgl2.js';
import { SoundHost } from '../_shared/sound.js';

const $ = (id) => document.getElementById(id);
const fail = (text) => { $('fail').textContent = text; $('fail').hidden = false; };

async function start() {
  const r = await fetch(new URL('./vendor/principle_two.wasm', import.meta.url));
  if (!r.ok) return fail(`principle_two.wasm: HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const canvas = $('room');
  const backend = createWebGL2Backend(canvas, { onLost: () => fail('The graphics context was lost. Reload to enter the room again.') });
  if (!backend) return fail('This room needs WebGL 2, which this browser does not offer.');
  backend.setDeferred(true);
  backend.setClearColor([7 / 255, 13 / 255, 36 / 255, 1]);

  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: systemClock() }));
  const run = await SpiritRun.create(bytes, { host });
  run.keepLog = false;
  host.setGpuBackend(backend);
  attachBrowserIO(host, canvas);
  run.init();

  // Sound: the world's tick length, read once; audio starts on a gesture.
  const tickUs = Number(run.exports.world_tick_us?.() ?? 0);
  const sound = new SoundHost({ tickUs });
  run.onRecords((recs) => sound.feed(recs));
  const hear = () => { sound.start(); $('hear').hidden = true; };
  $('hear').onclick = hear;
  canvas.addEventListener('pointerdown', () => { if (!sound.started) hear(); }, { once: true });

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
}
start().catch((e) => fail(String(e?.message ?? e)));
