// The Nexus Polis Commons city, shared by the page and run.mjs. No DOM, no Node.
// vendor/city.wasm is the Spirit: 400 people, 1,000 days, written entirely in DOL.
import { SpiritRun } from '../_shared/spirit-run.js';

export const DAYS = 1000;
export const PEOPLE = 400;

/** The six settings, in the order of configure() and of the digits of rules(). */
export const SETTINGS = [
  { id: 'keep', label: 'Makers keep what they earn', options: ['No', 'Yes'] },
  { id: 'memory', label: 'People remember', options: ['Nothing', 'Who they dealt with', 'Each piece of work'] },
  { id: 'entry', label: 'Easy to start and to leave', options: ['No', 'Yes'] },
  { id: 'cheap', label: 'Creating is cheaper than extracting', options: ['No', 'Yes'] },
  { id: 'harm', label: 'Who gets hurt', options: ['Nobody', 'The user', 'The user, and it is addictive', 'Bystanders'] },
  { id: 'bill', label: 'Makers pay for harm', options: ['No', 'Yes, collected', 'Yes, to the people hurt'] },
];

/** The study's goal, fixed before it was run. */
export const GOALS = [
  { label: 'Harm against good', goal: '20% or less', ok: (/** @type {number} */ v) => v <= 0.2, show: (/** @type {number} */ v) => `${(v * 100).toFixed(1)}%` },
  { label: 'The commons', goal: '50% or more', ok: (/** @type {number} */ v) => v >= 0.5, show: (/** @type {number} */ v) => `${(v * 100).toFixed(1)}%` },
  { label: 'Worst-off 40 people', goal: '50 or more', ok: (/** @type {number} */ v) => v >= 50, show: (/** @type {number} */ v) => v.toFixed(1) },
  { label: 'Good beats harm', goal: 'all 500 days', ok: (/** @type {number} */ v) => v >= 500, show: (/** @type {number} */ v) => `${v} days` },
];

/** Starts a new city. Returns false if the Spirit refuses the rules. @param {SpiritRun} run @param {number[]} rules @param {number} seed */
export const configure = (run, rules, seed) => /** @type {any} */ (run.exports).configure(...rules.map(BigInt), BigInt(seed)) === 0;

/** The rules in force, as six digits. @param {SpiritRun} run */
export const rulesOf = (run) => String(/** @type {any} */ (run.exports).rules()).padStart(6, '0');

/** @param {SpiritRun} run */
export const seedOf = (run) => Number(/** @type {any} */ (run.exports).seed());

/** The four goal numbers; they are set on day 1,000. @param {SpiritRun} run */
export function scoreOf(run) {
  const x = /** @type {any} */ (run.exports);
  return [...new Float64Array(x.memory.buffer, x.score_ptr() + 56, 4)];
}

/** A whole city with no screen: the hash and score at day 1,000. @param {Uint8Array} bytes @param {number[]} rules @param {number} seed */
export async function liveWithoutScreen(bytes, rules, seed) {
  const run = await SpiritRun.create(bytes);
  run.init();
  if (!configure(run, rules, seed)) throw new Error('the Spirit refused these rules');
  while (run.worldTick() < DAYS) run.tick();
  const out = { hash: /** @type {string} */ (run.stateHash()), score: scoreOf(run) };
  run.dispose();
  return out;
}
