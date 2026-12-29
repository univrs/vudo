// Shared by run.mjs and the page: the choir without a screen, its recorded
// narratives and its own event log. Acts are key presses (key down, then key
// up), the same events the keyboard and the page's buttons send. No DOM and
// no Node built-ins.
import { SpiritRun } from '../_shared/spirit-run.js';
import { WorldHost, CapabilityPolicy, ManualClock, defaultConfig } from '../_shared/vudo-host.js';
import { parseRecords, soundHash } from '../_shared/sound.js';

export const TICK_US = 16667;

/** @param {Uint8Array} bytes @param {{render?: 'granted'|'denied'}} [opts] */
export async function world(bytes, { render = 'granted' } = {}) {
  const clock = new ManualClock();
  const host = new WorldHost(new CapabilityPolicy('granted'), defaultConfig({ clock }));
  host.setPolicy('world.render', render);
  host.packetHistory = 1;
  const run = await SpiritRun.create(bytes, { host });
  run.init();
  return { run, host, clock };
}

/** A key press: down, then up. @param {number} code HID usage */
const press = (code) => [{ kind: 1, modifiers: 0, code, x: 0, y: 0 }, { kind: 2, modifiers: 0, code, x: 0, y: 0 }];

/**
 * Plays one narrative. Returns the state hash, the tick, every record of the
 * log and the sound hash (RFC 0010: sound-range records only, in order).
 * @param {Uint8Array} bytes @param {any} n a narrative @param {Record<string, number>} keys
 * @param {{render?: 'granted'|'denied', extra?: string}} [opts] extra: a key also pressed at frame 250
 */
export async function play(bytes, n, keys, { render, extra } = {}) {
  const { run, host, clock } = await world(bytes, { render });
  for (let f = 0; f < n.frames; f++) {
    clock.advance(TICK_US);
    for (const k of [...(n.at[String(f)] ?? []), ...(extra && f === 250 ? [extra] : [])]) {
      for (const e of press(keys[k])) host.pushInput(e);
    }
    run.frame();
  }
  const full = /** @type {Uint8Array} */ (run.kernelLog()).slice();
  const log = full.subarray(48);
  const out = { hash: run.stateHash(), tick: run.worldTick(), records: parseRecords(log), sound: soundHash(log), log: full };
  run.dispose();
  return out;
}

/**
 * The same session in the VUDO VM's input format (`vudo-world-script/1`):
 * one step per frame, its key presses as key-down and key-up events.
 * @param {{frames:number, at:Record<string,string[]>}} n @param {Record<string, number>} keys
 */
export function scriptOf(n, keys) {
  const steps = [];
  for (let f = 0; f < n.frames; f++) {
    const events = (n.at[String(f)] ?? []).flatMap((k) => [{ kind: 1, code: keys[k] }, { kind: 2, code: keys[k] }]);
    steps.push(events.length ? { dt_us: TICK_US, events } : { dt_us: TICK_US });
  }
  return { format: 'vudo-world-script/1', steps };
}

/**
 * Replays a recorded VCIL v3 log (RFC 0010 §3.5): a fresh world after init(),
 * the log in its scratch buffer, set_replay, then tick() to the log's last
 * input tick. The frame path never runs. Returns set_replay's status, and on
 * success what play() returns.
 * @param {Uint8Array} bytes @param {Uint8Array} vcil a whole log, header included
 */
export async function replay(bytes, vcil) {
  const { run } = await world(bytes);
  const x = /** @type {any} */ (run.exports);
  new Uint8Array(x.memory.buffer).set(vcil, x.scratch_ptr());
  const status = x.set_replay(vcil.length);
  if (status !== 0) { run.dispose(); return { status }; }
  const d = new DataView(vcil.buffer, vcil.byteOffset, vcil.length);
  let last = 0;
  for (let at = 48; at < vcil.length; at += 32) {
    if (!(d.getUint16(at + 8, true) & 0x8000)) last = Number(d.getBigUint64(at, true));
  }
  while (run.worldTick() < last) {
    const before = run.worldTick();
    run.tick();
    if (run.worldTick() <= before) break; // a stalled replay is reported, not looped
  }
  const full = /** @type {Uint8Array} */ (run.kernelLog()).slice();
  const out = { status, hash: run.stateHash(), tick: run.worldTick(), sound: soundHash(full.subarray(48)), log: full };
  run.dispose();
  return out;
}
