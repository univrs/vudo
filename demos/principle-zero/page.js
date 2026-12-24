// Plays vendor/principle_zero.wasm (compiled from vendor/zero_change.dol) on the browser
// world host. Everything shown is read out of the world: this page draws
// nothing itself and decides nothing about the rules.
import { WorldHost, CapabilityPolicy, defaultConfig, systemClock } from '../_shared/vudo-host.js';
import { SpiritRun } from '../_shared/spirit-run.js';
import { attachBrowserIO } from '../_shared/browser-io.js';
import { createWebGL2Backend } from '../_shared/gpu-webgl2.js';
import { replay } from './room.js';

const $ = (id) => document.getElementById(id);
const FIELDS = ['tick', 'laid', 'count', 'weight', 'lost', 'still', 'own', 'keep', 'touches', 'refused', 'erased'];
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
  backend.setClearColor([10 / 255, 24 / 255, 51 / 255, 1]);
  backend.setLook({ ambient: 0.16 });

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
  // 0 = facing the thing, 1 = a full quarter turn, across time.
  const side = () => {
    const q = Math.abs(Number(x.view_milliquarter()) / 1000) % 2;
    return q > 1 ? 2 - q : q;
  };

  $('turn').onclick = () => press(side() < 0.5 ? 0x4f : 0x50);
  $('touch').onclick = () => press(0x2c);
  $('still').onclick = () => press(0x16);
  $('erase').onclick = () => press(0x1b);
  $('keep').onclick = () => press(0x0e);
  $('own').onclick = () => press(0x13);

  // The world's own event log (VCIL v3), read as it grows.
  const broken = [0, 0, 0];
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
      if (kind === 0x8001 && subject < 3) {
        broken[subject]++;
        if (subject === 0) say('Stillness cannot last', `At tick ${tick} change was owed. It comes back by itself, and the pause stays as a grey scar.`);
        if (subject === 1) say('The past is broken', `At tick ${tick} the older half was erased. The world cannot get it back.`);
        if (subject === 2) say('The thing came apart', `At tick ${tick} two threads crossed.`);
      }
      if (kind === 0x8005) say('Refused', 'The past is kept. Stop enforcing that rule if you want to see a world without it.');
    }
  }
  function say(title, text) { news = { title, text, until: performance.now() + 6000 }; }

  const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  let nextText = 0;
  let nextDraw = 0;
  function show(now) {
    if (now < nextText) return;
    nextText = now + 150;
    const s = state();
    const q = side();
    if (news && now > news.until) news = null;
    const [title, text] = news ? [news.title, news.text]
      : q < 0.12 && s.laid < 455 ? ['A thing, forming', 'No single moment holds a circle. The slowest one takes half a minute to close.']
      : q < 0.12 ? ['A thing', 'No single moment holds a circle. Drag the room to see why, or tap to touch it.']
      : q > 0.88 ? ['The same thing, over time', 'Every step is one moment, and now is where the light is. Turning it changed only where you stand.']
      : ['One object', 'The circles and the waves are the same steps.'];
    put($('says').children[0], title);
    put($('says').children[1], text);
    put($('turn'), q < 0.5 ? 'See it over time' : 'See it as a thing');
    put($('keep'), s.keep ? 'Enforced' : 'Not enforced');
    $('keep').setAttribute('aria-pressed', String(!!s.keep));
    put($('own'), s.own ? 'True' : 'False');
    $('own').setAttribute('aria-pressed', String(!!s.own));
    broken.forEach((n, i) => {
      $(`r${i}`).classList.toggle('broken', n > 0);
      put($(`r${i}`).lastElementChild, n === 0 ? 'kept' : n === 1 ? 'broken once' : `broken ${n} times`);
    });
    const erased = s.laid - s.weight;
    put($('proof').children[0], `${s.laid.toLocaleString()} moments laid, ${erased ? `${erased.toLocaleString()} lost` : 'none lost'}, ${s.touches} ${s.touches === 1 ? 'touch' : 'touches'}. State hash at tick ${s.tick.toLocaleString()}: ${run.stateHash().slice(0, 16)}`);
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
