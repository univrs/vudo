// world.sound.v1 for browser hosts (RFC 0010 §4–§6; music_specs §7).
//
// A world records what sounds as VCIL v3 events in its own log. This host
// reads them (SpiritRun.onRecords) and plays them through Web Audio. It
// never writes into the world and never answers it, so a world sounds the
// same, and hashes the same, whether or not anyone hears it.
//
//   0x8101 envelope  subject = id 0..255, aux = sustain ‰, v0 attack µs, v1 decay µs, v2 release µs
//   0x8102 voice     subject = id 0..255, v0 = timbre (0 sine 1 triangle 2 saw 3 square 4 noise), v1 = envelope id
//   0x8103 note      subject = voice id, aux = loudness ‰, v0 pitch mHz, v1 offset µs after its tick, v2 length µs
//
// Timing (music_specs §7 requirement 4): a note plays at
//   anchor + (tick − anchor_tick) · tick_us + offset_us + lookahead,
// where tick_us is the world's world_tick_us() export, read once at load.
// A note already in the past is dropped, so a tab that returns from the
// background does not play a burst; past a larger gap the anchor moves.
// No tick length means no sound. Notes before start() (the first Act: an
// AudioContext may only start inside a user gesture) are silent, but
// voice and envelope definitions are always kept.

import { sha256, hex } from './sha256.js';

export const SOUND_FIRST = 0x8100;
export const SOUND_LAST = 0x81ff;
export const ENVELOPE = 0x8101;
export const VOICE = 0x8102;
export const NOTE = 0x8103;
export const TIMBRES = Object.freeze(['sine', 'triangle', 'sawtooth', 'square', 'noise']);

/** @param {number} kind */
export const isSoundKind = (kind) => kind >= SOUND_FIRST && kind <= SOUND_LAST;

/**
 * @typedef {{tick: number, kind: number, aux: number, subject: number, v0: number, v1: number, v2: number}} VcilRecord
 */

/**
 * Decodes 32-byte VCIL records (no header). @param {Uint8Array} bytes
 * @returns {VcilRecord[]}
 */
export function parseRecords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  /** @type {VcilRecord[]} */
  const out = [];
  for (let at = 0; at + 32 <= bytes.byteLength; at += 32) {
    out.push({
      tick: Number(dv.getBigUint64(at, true)),
      kind: dv.getUint16(at + 8, true),
      aux: dv.getUint16(at + 10, true),
      subject: dv.getUint32(at + 12, true),
      v0: dv.getInt32(at + 20, true),
      v1: dv.getInt32(at + 24, true),
      v2: dv.getInt32(at + 28, true),
    });
  }
  return out;
}

/**
 * The sound hash: SHA-256 over the 32-byte encodings of the sound-range
 * records (0x8100–0x81FF), in log order. Other records don't count, so a
 * narrative's sound hash changes only when what it sounds like changes.
 * @param {Uint8Array} records 32-byte VCIL records, no header
 * @returns {{count: number, sha256: string}}
 */
export function soundHash(records) {
  const keep = [];
  for (let at = 0; at + 32 <= records.byteLength; at += 32) {
    const kind = records[at + 8] | (records[at + 9] << 8);
    if (isSoundKind(kind)) keep.push(records.subarray(at, at + 32));
  }
  const all = new Uint8Array(keep.length * 32);
  keep.forEach((r, i) => all.set(r, i * 32));
  return { count: keep.length, sha256: hex(sha256(all)) };
}

/**
 * @typedef {{
 *   tickUs: number | null,
 *   createContext?: () => AudioContext,
 *   lookaheadS?: number,
 *   reanchorS?: number,
 *   gain?: number,
 * }} SoundOptions
 */

/**
 * Connects a SoundHost to a run when its world may sound: `world.sound` is
 * granted and the guest exports a valid `world_tick_us()` (RFC 0010 §4).
 * Call it before init(), so definitions the world records in init are kept.
 * The host only listens to records; it never calls into the guest again, so
 * a granted run and a denied run reach the same state.
 * @param {{has(name: string): boolean, call(name: string, ...a: any[]): any, onRecords(f: (b: Uint8Array) => void): void}} run
 * @param {boolean} granted
 * @param {Omit<SoundOptions, 'tickUs'>} [opts]
 * @returns {{host: SoundHost | null, reason: 'ready' | 'not granted' | 'no tick length' | 'bad tick length'}}
 */
export function soundFor(run, granted, opts = {}) {
  if (!granted) return { host: null, reason: 'not granted' };
  if (!run.has('world_tick_us')) return { host: null, reason: 'no tick length' };
  let tickUs = null;
  try { tickUs = Number(run.call('world_tick_us')); } catch { /* a trapping getter: silent */ }
  const host = new SoundHost({ ...opts, tickUs });
  if (!host.audible) return { host: null, reason: 'bad tick length' };
  run.onRecords((b) => host.feed(b));
  return { host, reason: 'ready' };
}

export class SoundHost {
  /** @param {SoundOptions} opts */
  constructor(opts) {
    /** Tick length in µs from world_tick_us(); null or out of range: silent. */
    this.tickUs = Number.isInteger(opts.tickUs) && /** @type {number} */ (opts.tickUs) >= 1 && /** @type {number} */ (opts.tickUs) <= 1_000_000 ? opts.tickUs : null;
    this.createContext = opts.createContext ?? (() => new AudioContext());
    this.lookaheadS = opts.lookaheadS ?? 0.08;
    this.reanchorS = opts.reanchorS ?? 0.25;
    this.gain = opts.gain ?? 0.3;
    /** @type {AudioContext | null} */
    this.ctx = null;
    this.started = false;
    /** @type {{time: number, tick: number} | null} */
    this.anchor = null;
    /** @type {Map<number, {sustain: number, attack: number, decay: number, release: number}>} */
    this.envelopes = new Map();
    /** @type {Map<number, {timbre: number, envelope: number}>} */
    this.voices = new Map();
    /** @type {AudioBuffer | null} */
    this.noise = null;
    this.stats = { notes: 0, played: 0, silent: 0, late: 0, undefinedVoice: 0 };
  }

  /** Whether this host can make sound at all. */
  get audible() { return this.tickUs !== null; }

  /** Starts or resumes audio. Call it inside a user gesture (the first Act). */
  start() {
    if (!this.audible) return;
    this.ctx ??= this.createContext();
    // An OfflineAudioContext refuses resume() before it renders; that's fine.
    this.ctx.resume?.()?.catch?.(() => {});
    this.started = true;
  }

  /** Stops scheduling; notes already scheduled finish. */
  stop() { this.started = false; this.anchor = null; }

  /** Feeds new VCIL records (SpiritRun.onRecords). @param {Uint8Array} bytes */
  feed(bytes) {
    for (const r of parseRecords(bytes)) {
      if (r.kind === ENVELOPE) {
        this.envelopes.set(r.subject, { sustain: r.aux, attack: r.v0, decay: r.v1, release: r.v2 });
      } else if (r.kind === VOICE) {
        this.voices.set(r.subject, { timbre: r.v0, envelope: r.v1 });
      } else if (r.kind === NOTE) {
        this.stats.notes++;
        this.note(r);
      }
    }
  }

  /**
   * When a note at `tick` + `offsetUs` plays on the audio clock, or null if
   * it is already past (and is dropped). @param {number} tick @param {number} offsetUs
   */
  timeOf(tick, offsetUs) {
    const ctx = /** @type {AudioContext} */ (this.ctx);
    const tickS = /** @type {number} */ (this.tickUs) / 1e6;
    if (!this.anchor) this.anchor = { time: ctx.currentTime + this.lookaheadS, tick };
    const t = this.anchor.time + (tick - this.anchor.tick) * tickS + offsetUs / 1e6;
    if (t >= ctx.currentTime) return t;
    // Behind the audio clock: drop the note. Far behind (the tab slept),
    // move the anchor so the notes that follow are on time again.
    if (ctx.currentTime - t > this.reanchorS) this.anchor = { time: ctx.currentTime + this.lookaheadS, tick: tick + 1 };
    return null;
  }

  /** @param {VcilRecord} r */
  note(r) {
    if (!this.started || !this.ctx || !this.audible) { this.stats.silent++; return; }
    const voice = this.voices.get(r.subject);
    const env = voice ? this.envelopes.get(voice.envelope) : undefined;
    if (!voice || !env || voice.timbre < 0 || voice.timbre >= TIMBRES.length) { this.stats.undefinedVoice++; return; }
    const t0 = this.timeOf(r.tick, r.v1);
    if (t0 === null) { this.stats.late++; return; }
    const ctx = this.ctx;
    const peak = (r.aux / 1000) * this.gain;
    const a = env.attack / 1e6, d = env.decay / 1e6, rel = env.release / 1e6;
    const held = Math.max(r.v2 / 1e6, a + d);
    const sustain = peak * (env.sustain / 1000);

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0, t0);
    amp.gain.linearRampToValueAtTime(peak, t0 + a);
    amp.gain.linearRampToValueAtTime(sustain, t0 + a + d);
    amp.gain.setValueAtTime(sustain, t0 + held);
    amp.gain.linearRampToValueAtTime(0, t0 + held + rel);
    amp.connect(ctx.destination);

    const src = TIMBRES[voice.timbre] === 'noise' ? this.noiseSource(ctx) : this.oscillator(ctx, voice.timbre, r.v0 / 1000, t0);
    src.connect(amp);
    src.start(t0);
    src.stop(t0 + held + rel);
    this.stats.played++;
  }

  /** @param {AudioContext} ctx @param {number} timbre @param {number} hz @param {number} t0 */
  oscillator(ctx, timbre, hz, t0) {
    const osc = ctx.createOscillator();
    osc.type = /** @type {OscillatorType} */ (TIMBRES[timbre]);
    osc.frequency.setValueAtTime(hz, t0);
    return osc;
  }

  /** One second of white noise, made once per context. @param {AudioContext} ctx */
  noiseSource(ctx) {
    if (!this.noise) {
      this.noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const ch = this.noise.getChannelData(0);
      // A fixed sequence, not Math.random: what a host plays stays the same.
      let x = 0x9e3779b9;
      for (let i = 0; i < ch.length; i++) {
        x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
        ch[i] = ((x >>> 0) / 0xffffffff) * 2 - 1;
      }
    }
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    return src;
  }
}
