import { initSoul } from '../_shared/soul.js';
import { WorldHost, CapabilityPolicy, defaultConfig, systemClock } from '../_shared/vudo-host.js';
import { attachBrowserIO } from '../_shared/browser-io.js';
import { cssColor } from '../_shared/gpu-common.js';
import { SpiritRun, emptyLog } from '../_shared/spirit-run.js';
import { DAYS, GOALS, SETTINGS, configure, liveWithoutScreen, rulesOf, scoreOf, seedOf } from './city.js';

initSoul();
const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
const want = new URLSearchParams(location.search).get('backend') ?? 'auto';

let canvas = $('view'), lost = false, stopped = false;
/** @type {any} */ let backend = null;
/** @type {any} */ let io = null;

const clear = () => cssColor(getComputedStyle(document.documentElement).getPropertyValue('--bg-soft'));
new MutationObserver(() => backend?.setClearColor(clear())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

/** WebGPU first, then WebGL2 (RFC 0003 §14.3). @param {boolean} [webgpu] */
async function makeBackend(webgpu = want === 'auto' || want === 'webgpu') {
  let b = null;
  if (webgpu) {
    const { createWebGPUBackend } = await import('../_shared/gpu-webgpu.js');
    b = await createWebGPUBackend(canvas, { onLost }).catch(() => null);
  }
  if (!b && (want === 'auto' || want === 'webgl2')) {
    const { createWebGL2Backend } = await import('../_shared/gpu-webgl2.js');
    try { b = createWebGL2Backend(canvas, { onLost }); } catch { /* the city lives on undrawn */ }
  }
  b?.setClearColor(clear());
  return b;
}
async function onLost() {
  const wasWebGPU = backend?.name === 'WebGPU';
  backend = null;
  if (want === 'auto' && wasWebGPU) {
    const fresh = canvas.cloneNode();
    canvas.replaceWith(fresh);
    canvas = fresh;
    io.detach();
    io = attachBrowserIO(host, canvas);
    backend = await makeBackend(false);
    if (backend) host.setGpuBackend(backend);
  }
  lost = !backend;
}

const [bytes, golden] = await Promise.all([
  fetch('vendor/city.wasm').then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b)),
  fetch('vendor/golden.json').then((r) => r.json()),
]);
backend = await makeBackend();

const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: systemClock() }));
if (backend) host.setGpuBackend(backend);
const run = await SpiritRun.create(bytes, { host });
io = attachBrowserIO(host, canvas);
run.init();

for (const s of SETTINGS) {
  const label = document.createElement('label'), pick = document.createElement('select');
  label.htmlFor = pick.id = s.id;
  label.textContent = s.label;
  s.options.forEach((o, i) => pick.append(new Option(o, String(i))));
  pick.addEventListener('change', () => start(seedOf(run)));
  $('set').append(label, pick);
}
const chosen = () => SETTINGS.map((s) => Number($(s.id).value));
/** @param {number} seed @param {number[]} [rules] */
const start = (seed, rules = chosen()) => configure(run, rules, seed);
start(0, [1, 2, 1, 1, 3, 1]); // the closest a bystander city has come

$('again').onclick = () => start(seedOf(run));
$('people').onclick = () => start(seedOf(run) + 1);
$('skip').onclick = () => { while (run.worldTick() < DAYS) run.tick(); };
$('dark').onclick = () => {
  stopped = !stopped;
  $('dark').textContent = stopped ? 'Draw again' : 'Stop drawing';
  $('dark').setAttribute('aria-pressed', String(stopped));
};
$('check').onclick = async () => {
  const rules = rulesOf(run), seed = seedOf(run);
  $('check').disabled = true;
  $('blind').textContent = 'living 1,000 days';
  await new Promise((r) => setTimeout(r, 30)); // let the text show
  const r = await liveWithoutScreen(bytes, [...rules].map(Number), seed);
  if (which === `${rules} ${seed}`) blind = r.hash;
  $('check').disabled = false;
  shown = '';
};

let which = '', shown = '', /** @type {string|null} */ blind = null;
function show() {
  const day = run.worldTick(), rules = rulesOf(run), seed = seedOf(run), over = day >= DAYS;
  if (which !== `${rules} ${seed}`) { // new rules, from this page or from the keys
    which = `${rules} ${seed}`;
    blind = null;
    shown = '';
    SETTINGS.forEach((s, i) => { $(s.id).value = rules[i]; });
  }
  $('day').textContent = day.toLocaleString('en');
  if (shown === `${which} ${over}`) return;
  shown = `${which} ${over}`;
  const hash = over ? run.stateHash() : null, score = over ? scoreOf(run) : null;
  const published = seed === 0 ? golden.runs[rules][0] : null;
  $('seed').textContent = seed + 1;
  $('skip').disabled = over;
  $('score').innerHTML = GOALS.map((g, i) => `<tr><td>${g.label}</td><td>${g.goal}</td><td${score ? ` class="${g.ok(score[i]) ? 'yes' : 'no'}"` : ''}>${score ? `${g.ok(score[i]) ? '✓' : '✗'} ${g.show(score[i])}` : 'day 1,000'}</td></tr>`).join('');
  const held = score?.every((v, i) => GOALS[i].ok(v));
  $('held').textContent = !score ? 'living' : held ? 'held' : 'did not hold';
  $('held').className = `badge ${score && !held ? 'idle' : 'ok'}`;
  $('hash').textContent = hash ?? 'at day 1,000';
  $('study').textContent = published ?? 'published for people no. 1 only';
  const checks = hash ? [published, blind].filter(Boolean).map((h) => h === hash) : [];
  $('study-badge').textContent = !hash ? 'at day 1,000' : !checks.length ? 'not published' : checks.every(Boolean) ? 'identical' : 'different';
  $('study-badge').className = `badge ${!checks.length ? 'idle' : checks.every(Boolean) ? 'ok' : 'bad'}`;
  if (!$('check').disabled) $('blind').textContent = blind ?? 'not run';
}

function frame() {
  const off = stopped || lost || !backend;
  host.setPolicy('world.render', stopped ? 'denied' : 'granted');
  host.setUnavailable('world.render', lost || !backend);
  run.frame();
  run.log = emptyLog(); // this page doesn't replay its input, so don't keep it
  $('stage').classList.toggle('frozen', off);
  $('gpu').textContent = backend ? backend.name : 'none here, so the city is not drawn';
  show();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
