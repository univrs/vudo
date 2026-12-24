// Shared by page.js and run.mjs: a world without a screen, its recorded
// sessions and its own event log. No DOM and no Node built-ins.
import { SpiritRun } from '../_shared/spirit-run.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig } from '../_shared/vudo-host.js';

/** @param {Uint8Array} bytes @param {'granted'|'denied'} [render] */
export async function world(bytes, render = 'granted') {
  const clock = new ManualClock();
  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
  host.setPolicy('world.render', render);
  host.packetHistory = 1;
  const run = await SpiritRun.create(bytes, { host });
  run.init();
  return { run, host, clock };
}

/** @param {WorldHost} host @param {number} code HID usage */
export const press = (host, code) => host.pushInput({ kind: 1, modifiers: 0, code, x: 0, y: 0 });

/**
 * Plays a vudo-world-script/1 session.
 * @param {Uint8Array} bytes @param {{steps: {dt_us:number, events?:any[]}[]}} script
 * @param {{render?: 'granted'|'denied', extra?: number, pause?: () => Promise<unknown>}} [opts]
 *   extra: a key also pressed every 97 frames; pause: awaited every 40 frames
 */
export async function replay(bytes, script, { render, extra, pause } = {}) {
  const { run, host, clock } = await world(bytes, render);
  for (const [i, s] of script.steps.entries()) {
    if (pause && i % 40 === 39) await pause();
    clock.advance(s.dt_us);
    for (const e of s.events ?? []) host.pushInput({ ...e });
    if (extra && i % 97 === 5) press(host, extra);
    run.frame();
  }
  const out = { hash: run.stateHash(), tick: run.worldTick(), events: events(run) };
  run.dispose();
  return out;
}

/** Rule and observable events in the world's log (VCIL v3): [tick, kind, subject]. @param {SpiritRun} run */
export function events(run) {
  const x = /** @type {any} */ (run.exports);
  const log = x.input_log_ptr();
  const dv = new DataView(x.memory.buffer);
  /** @type {[number, number, number][]} */
  const out = [];
  for (let i = 0, n = dv.getUint32(log + 8, true); i < n; i++) {
    const r = log + 48 + i * 32;
    const kind = dv.getUint16(r + 8, true);
    if (kind & 0x8000) out.push([Number(dv.getBigUint64(r, true)), kind, dv.getUint32(r + 12, true)]);
  }
  return out;
}
