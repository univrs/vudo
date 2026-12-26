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
  const full = /** @type {Uint8Array} */ (run.kernelLog()).slice();
  const log = full.subarray(48);
  const out = { hash: run.stateHash(), tick: run.worldTick(), records: parseRecords(log), sound: soundHash(log), log: full };
  run.dispose();
  return out;
}

/**
 * The same session as play() in the VUDO VM's input format
 * (`vudo-world-script/1`): one step per frame, its presses as button-down events.
 * @param {{frames:number, at:Record<string,string[]>}} n @param {Record<string, number[]>} buttons
 */
export function scriptOf(n, buttons) {
  const steps = [];
  for (let f = 0; f < n.frames; f++) {
    const events = (n.at[String(f)] ?? []).map((b) => ({ kind: 4, x: buttons[b][0], y: buttons[b][1] }));
    steps.push(events.length ? { dt_us: TICK_US, events } : { dt_us: TICK_US });
  }
  return { format: 'vudo-world-script/1', steps };
}

/**
 * Replays a recorded VCIL v3 log (RFC 0010 §3.5): a fresh world after init(),
 * the log in its scratch buffer, set_replay, then tick() to the log's last
 * input tick. The frame path never runs; each tick applies its recorded
 * command. Returns set_replay's status, and on success what play() returns.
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
