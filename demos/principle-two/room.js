// Shared by run.mjs (and any page that replays): the world without a screen,
// its recorded narratives and its own event log. No DOM and no Node built-ins.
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

/**
 * Plays one narrative. Returns the state hash, the tick, every record of the
 * log and the sound hash (RFC 0010: sound-range records only, in order).
 * @param {Uint8Array} bytes @param {any} n a narrative @param {Record<string, number[]>} buttons
 * @param {{render?: 'granted'|'denied', extra?: string}} [opts] extra: a button also pressed at frame 250
 */
export async function play(bytes, n, buttons, { render, extra } = {}) {
  const { run, host, clock } = await world(bytes, { render });
  for (let f = 0; f < n.frames; f++) {
    clock.advance(TICK_US);
    const press = [...(n.at[String(f)] ?? []), ...(extra && f === 250 ? [extra] : [])];
    for (const b of press) host.pushInput({ kind: 4, modifiers: 0, code: 0, x: buttons[b][0], y: buttons[b][1] });
    run.frame();
  }
  const log = /** @type {Uint8Array} */ (run.kernelLog()).subarray(48);
  const out = { hash: run.stateHash(), tick: run.worldTick(), records: parseRecords(log), sound: soundHash(log) };
  run.dispose();
  return out;
}
