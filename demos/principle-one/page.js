// Plays vendor/principle_one.wasm (compiled from vendor/one_principe_lorenz.dol) on the browser
// world host. Everything shown is read out of the world: this page draws
// nothing itself and decides nothing about the rules.
import { WorldHost, CapabilityPolicy, defaultConfig, systemClock } from '../_shared/vudo-host.js';
import { SpiritRun } from '../_shared/spirit-run.js';
import { attachBrowserIO } from '../_shared/browser-io.js';
import { createWebGL2Backend } from '../_shared/gpu-webgl2.js';
import { replay } from './room.js';

const $ = (id) => document.getElementById(id);
const FIELDS = ['tick', 'rho', 'hair', 'still', 'form', 'distinct', 'was', 'apart', 'nudges', 'gathers', 'spread', 'since', 'took', 'drawn'];
const calm = matchMedia('(prefers-reduced-motion: reduce)');

function fail(text) {
  $('fail').textContent = text;
  $('fail').hidden = false;
}

async function start() {
  const get = async (/** @type {string} */ f) => {
    const r = await fetch(new URL(f, import.meta.url));
    if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
    return r;
  };
  const golden = await (await get('./vendor/golden.json')).json();
  const bytes = new Uint8Array(await (await get(`./vendor/${golden.wasm}`)).arrayBuffer());
  const canvas = $('room');
  const backend = createWebGL2Backend(canvas, { onLost: () => fail('The graphics context was lost. Reload to enter the room again.') });
  if (!backend) return fail('This room needs WebGL 2, which this browser does not offer.');
  backend.setDeferred(true);
  backend.setClearColor([11 / 255, 13 / 255, 22 / 255, 1]);
  backend.setLook({ ambient: 0.4 });

  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: systemClock() }));
  const run = await SpiritRun.create(bytes, { host });
  host.setGpuBackend(backend);
  attachBrowserIO(host, canvas);
  run.init();
  const x = run.exports;

  const press = (code) => {
    host.pushInput({ kind: 1, modifiers: 0, code, x: 0, y: 0 });
    host.pushInput({ kind: 2, modifiers: 0, code, x: 0, y: 0 });
  };
  const state = () => {
    const at = x.state_bytes_ptr() + 32;
    const dv = new DataView(x.memory.buffer);
    return Object.fromEntries(FIELDS.map((f, i) => [f, Number(dv.getBigInt64(at + i * 8, true))]));
  };
  // 0 = facing the form, 1 = a full quarter turn, across time.
  const side = () => {
    const q = Math.abs(Number(x.view_milliquarter()) / 1000) % 2;
    return q > 1 ? 2 - q : q;
  };

  $('turn').onclick = () => press(side() < 0.5 ? 0x4f : 0x50);
  $('gather').onclick = () => press(0x0a);
  $('rho').onclick = () => press(0x15);
  $('nudge').onclick = () => press(0x2c);
  $('hair').onclick = () => press(0x0b);

  // The world's own event log (VCIL v3), read as it grows.
  const broken = [0, 0, 0, 0];
  let read = 0;
  let news = null;
  function events() {
    const log = x.input_log_ptr();
    const dv = new DataView(x.memory.buffer);
    const total = dv.getUint32(log + 8, true);
    for (; read < total; read++) {
      const r = log + 48 + read * 32;
      const kind = dv.getUint16(r + 8, true);
      if (!(kind & 0x8000)) continue;
      const tick = Number(dv.getBigUint64(r, true));
      const subject = dv.getUint32(r + 12, true);
      if (kind === 0x8001 && subject < 4) {
        broken[subject]++;
        // Rules are numbered by name: change, form, lights, same.
        if (subject === 1) say('The form is gone', 'For 20 seconds nothing has drawn both wings. No rule brings them back; waking the world does.');
        if (subject === 0) say('The world is at rest', `At tick ${tick} change was owed. The law is the same; it is only driven less.`);
        if (subject === 2) say('A difference is lost', 'Two lights reached the same point. They share one path now, even if you wake the world. Nudge or gather them to part them.');
        if (subject === 3) say('Same start, another path', `At tick ${tick} the echo left its light.`);
      }
    }
  }
  function say(title, text) { news = { title, text, until: performance.now() + 6000 }; }

  const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  const gap = (s) => (s.hair > 1000 ? '1/100' : '1/10,000');
  const width = (n) => { const v = n / 2 ** 24; return v < 0.01 ? v.toFixed(5) : v < 1 ? v.toFixed(3) : v.toFixed(1); };
  let seen = 0;
  let nextText = 0;
  let nextDraw = 0;
  function show(now) {
    if (now < nextText) return;
    nextText = now + 150;
    const s = state();
    const q = side();
    if (news && now > news.until) news = null;
    const secs = (n) => (n / 60).toFixed(0);
    if (s.took && s.took !== seen) { seen = s.took; say('Apart again', `${secs(s.took)} seconds from one light to the whole form. Starting closer only delays it.`); }
    const [title, text] = news ? [news.title, news.text]
      : s.rho < 28 ? ['Calmed', 'The same law, driven less. Every light is sinking to one of two points.']
      : s.since > 0 ? ['Sixty-four lights, almost one', `They began less than ${gap(s)} apart. The widest gap is now ${width(s.spread)}.`]
      : s.distinct < 64 ? ['Fewer paths', `Awake again, but only ${s.distinct} different paths are left. Nudge them to part them.`]
      : q < 0.12 ? ['A form', 'No light repeats its path. Everything you see is under 20 seconds old, except the shape.']
      : q > 0.88 ? ['Its paths, over time', 'Four of the lights, from 20 seconds ago to now. No pattern repeats. Gather them to see one path become four.']
      : ['One object', 'The wings and the paths are the same trails.'];
    put($('says').children[0], title);
    put($('says').children[1], text);
    put($('turn'), q < 0.5 ? 'See it over time' : 'See it as a form');
    put($('rho'), s.rho === 28 ? 'Calm the world' : 'Wake the world');
    put($('hair'), gap(s));
    broken.forEach((n, i) => {
      $(`r${i}`).classList.toggle('broken', n > 0);
      put($(`r${i}`).lastElementChild, n === 0 ? 'kept' : n === 1 ? 'broken once' : `broken ${n} times`);
    });
    put($('proof').children[0], `${s.distinct} different paths, driven at ρ = ${s.rho}. State hash at tick ${s.tick.toLocaleString()}: ${run.stateHash().slice(0, 16)}`);
  }

  function loop(now) {
    run.frame();
    events();
    if (!calm.matches || now >= nextDraw) {
      nextDraw = now + 400;
      backend.present();
    }
    show(now);
    requestAnimationFrame(loop);
  }
  // For checks: the live run and its state.
  window.room = { run, host, backend, state, side, broken };
  requestAnimationFrame(loop);

  // Replay the recorded session without a screen, a few steps per frame, and
  // compare its last state with the one the VUDO VM reached.
  const want = golden.sessions.find((/** @type {any} */ s) => s.name === golden.page_session);
  const script = await (await get(`./${want.script}`)).json();
  const same = (await replay(bytes, script, { pause: () => new Promise(requestAnimationFrame) })).hash === want.state_hash;
  $('same').className = `badge ${same ? 'ok' : 'bad'}`;
  $('same').textContent = same ? 'A recorded session ends in the same state here as in the VUDO VM.' : 'A recorded session ended in another state than in the VUDO VM.';
}

start().catch((e) => fail(`The room could not open: ${e.message}`));
