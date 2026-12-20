import { initSoul } from '../_shared/soul.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig } from '../_shared/vudo-host.js';
import { HID, KIND } from '../_shared/browser-io.js';
import { SpiritRun, emptyLog } from '../_shared/spirit-run.js';
import { DAYS, GOALS, PEOPLE, SETTINGS, configure, liveWithoutScreen, rulesOf, scoreOf, seedOf } from './city.js';
import { LINK_EVERY, drawCity } from './draw.js';

initSoul();
const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
const canvas = $('view');

const [bytes, golden] = await Promise.all([
  fetch('vendor/city.wasm').then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b)),
  fetch('vendor/golden.json').then((r) => r.json()),
]);
// The page sets the pace, one tick() a day, and draws what the Spirit reports:
// who used whose work today, and how well each person lives. The Spirit's clock
// stands still, so frame() only reads the keys.
const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock: new ManualClock() }));
host.packetHistory = 1;
const run = await SpiritRun.create(bytes, { host });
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
/** @type {number[][]} */ let links = [];
let playing = true, stopped = false, owed = 0, last = performance.now(), linked = 0;

/** @param {number} seed @param {number[]} [rules] */
const start = (seed, rules = chosen()) => { configure(run, rules, seed); fresh(); };
function fresh() { links = []; owed = 0; linked = 0; playing = true; }
start(0, [1, 1, 1, 1, 3, 0]); // where npc.univrs.io starts

/** @param {number} days @param {number} now */
function live(days, now) {
  for (let i = 0; i < days && run.worldTick() < DAYS; i++) run.tick();
  run.log = emptyLog(); // this page doesn't replay its input, so don't keep it
  if (now - linked >= LINK_EVERY) {
    linked = now;
    const x = /** @type {any} */ (run.exports), l = new Int32Array(x.memory.buffer, x.links_ptr(), Number(x.links_count()) * 3);
    for (let i = 0; i < l.length; i += 3) if (l[i] !== l[i + 1]) links.push([l[i], l[i + 1], l[i + 2], now]);
  }
  if (run.worldTick() >= DAYS) playing = false;
}
/** Wellbeing of every person, 0 to 100. */
function wellbeing() {
  const x = /** @type {any} */ (run.exports), each = 144, v = new BigInt64Array(x.memory.buffer, x.people_ptr(), PEOPLE * each);
  return Float32Array.from({ length: PEOPLE }, (_, i) => Number(v[i * each]) / 1e6);
}
const draw = (/** @type {number} */ now) => { if (!stopped) links = drawCity(canvas, wellbeing(), links, { now, playing }); };

$('again').onclick = () => start(seedOf(run));
$('people').onclick = () => start(seedOf(run) + 1);
$('pause').onclick = () => { playing = !playing; draw(performance.now()); };
$('skip').onclick = () => { links = []; linked = 0; live(DAYS, performance.now()); draw(performance.now()); };
$('dark').onclick = () => {
  stopped = !stopped;
  $('dark').textContent = stopped ? 'Draw again' : 'Stop drawing';
  $('dark').setAttribute('aria-pressed', String(stopped));
  $('stage').classList.toggle('frozen', stopped);
  draw(performance.now());
};
canvas.onkeydown = (/** @type {KeyboardEvent} */ e) => {
  if (!/^Digit[1-7]$/.test(e.code)) return;
  host.pushInput({ kind: KIND.KEY_DOWN, modifiers: 0, code: HID[e.code], x: 0, y: 0 });
  run.frame();
  fresh();
};
addEventListener('resize', () => draw(performance.now()));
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
  $('pause').textContent = playing || over ? 'Pause' : 'Continue';
  $('pause').disabled = over;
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

function frame(/** @type {number} */ now) {
  const dt = Math.min(now - last, 250);
  last = now;
  if (playing) {
    owed += (dt / 1000) * $('speed').value;
    const n = Math.floor(owed);
    owed -= n;
    if (n) live(n, now);
    draw(now);
  }
  show();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
