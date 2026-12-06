// Scripted input sessions for the God's Eye runner. Pure data, no DOM.
//
// Each step is one display frame: advance the manual clock by dt_us, queue
// the events, optionally call set_focus, then call frame() once (the guest
// owns the §3.5 loop). Codes are USB HID usages (W 0x1A, A 0x04, S 0x16,
// D 0x07, F 0x09, G 0x0A); pointer x, y are physical px; wheel is 1/1000
// line (vudo-world-v1.toml InputEvent notes).

export const KEY = Object.freeze({ W: 0x1a, A: 0x04, S: 0x16, D: 0x07, F: 0x09, G: 0x0a });
const ev = (kind, code = 0, x = 0, y = 0, modifiers = 0) => ({ kind, modifiers, code, x, y });
const down = (k) => ev(1, k), up = (k) => ev(2, k);

/**
 * @typedef {{kind:number, modifiers:number, code:number, x:number, y:number}} Ev
 * @typedef {{dt_us:number, events:Ev[], focus?:[number, number], camera?:boolean}} Step
 *   camera: true marks a step whose events are camera-only (presentation)
 */

/**
 * The scripted session. Movement keys (authoritative) end at frame 300;
 * everything after is camera-only input, focus changes and a 400 ms hitch.
 * @param {{cameraAfterMove?: boolean, extraCamera?: boolean}} [o]
 *   cameraAfterMove=false drops every camera-only step after frame 300;
 *   extraCamera=true adds more camera input there. Neither may change the hash.
 * @returns {Step[]}
 */
export function godseyeScript(o = {}) {
  const cam = o.cameraAfterMove ?? true;
  /** @type {Step[]} */
  const s = Array.from({ length: 620 }, () => ({ dt_us: 16667, events: [] }));
  const at = (f, ...e) => s[f].events.push(...e);
  const camAt = (f, ...e) => { if (cam) { s[f].events.push(...e); s[f].camera = true; } };
  at(60, down(KEY.W)); at(150, up(KEY.W));
  at(160, down(KEY.D)); at(200, up(KEY.D));
  // Orbit drag before more movement: changes the heading WASD is relative to.
  at(220, ev(4, 0, 640, 360));
  for (let f = 221; f < 250; f++) at(f, ev(3, 0, 640 + (f - 220) * 6, 360 + (f - 220) * 2));
  at(250, ev(5, 0, 820, 420));
  at(270, down(KEY.W), down(KEY.A)); at(300, up(KEY.W), up(KEY.A));
  // Camera-only from here on.
  camAt(320, down(KEY.G)); camAt(322, up(KEY.G));
  for (let f = 340; f < 380; f += 4) camAt(f, ev(6, 0, 0, -3000));
  camAt(400, ev(4, 2, 600, 300));
  for (let f = 401; f < 430; f++) camAt(f, ev(3, 0, 600 - (f - 400) * 5, 300 + (f - 400) * 3));
  camAt(430, ev(5, 2, 450, 390));
  camAt(450, down(KEY.F)); camAt(452, up(KEY.F));
  if (cam) { s[530].focus = [3, 1]; s[530].camera = true; }
  for (let f = 506; f < 526; f += 2) camAt(f, ev(6, 0, 0, 2000));
  if (cam) { s[540].focus = [0xffffffff, 0]; s[540].camera = true; }
  if (o.extraCamera) {
    for (let f = 560; f < 600; f++) camAt(f, ev(6, 0, 0, f % 2 ? 1500 : -1200));
    camAt(565, ev(4, 0, 100, 100));
    for (let f = 566; f < 590; f++) camAt(f, ev(3, 0, 100 + f, 100 - f));
    camAt(590, ev(5, 0, 700, 0));
    if (cam) s[595].focus = [12, 1];
  }
  s[520].dt_us = 400_000; // hitch: §3.5 clamp + at most 4 catch-up steps
  return s;
}

// ---------------------------------------------------------------------------
// The orrery's normative session: a line-for-line port of `script(look)` in
// univrs-dol worlds/host/native/tests/spirit_orrery.rs. With look = 0 its
// final hash at tick 739 is the dol golden (script_state_hash.hex).
// look > 0 adds presentation-only activity (wheel, God view, pitch drags,
// yaw drags while standing, set_focus, inspect) that must not change the
// hash. Each step may also call tick() after frame() (extraTick).
// ---------------------------------------------------------------------------

const SHIFT = 0xe1;
/** Orrery entity ids (index, generation): genesis order ground, avatar, star. */
export const ORRERY = Object.freeze({ GROUND: [0, 0], AVATAR: [1, 0], STAR: [2, 0], FRAMES: 700, FINAL_TICK: 739, ENTITIES: 1064, DRAWN: 1025 });

/**
 * @param {number} [look]
 * @returns {(Step & {extraTick?: boolean, inspect?: boolean})[]}
 */
export function orreryScript(look = 0) {
  const dts = [16_667, 16_666, 8_000, 33_334, 16_667, 25_000, 4_000];
  const { STAR, AVATAR } = ORRERY;
  return Array.from({ length: ORRERY.FRAMES }, (_, i) => {
    /** @type {Ev[]} */
    const events = [];
    /** @type {any} */
    const step = { dt_us: i === 333 ? 300_000 : dts[i % dts.length], events, extraTick: i % 50 === 49 };
    const key = (/** @type {number} */ kind, /** @type {number} */ code) => events.push(ev(kind, code));
    if (i === 10) key(1, KEY.W);
    else if (i === 90) key(2, KEY.W);
    else if (i === 99) events.push(ev(3, 0, 400, 300));
    else if (i === 100) events.push(ev(4, 0));
    else if (i >= 101 && i <= 120) events.push(ev(3, 0, 400 + 10 * (i - 100), 300));
    else if (i === 121) events.push(ev(5, 0));
    else if (i === 130) { key(1, SHIFT); key(1, KEY.W); }
    else if (i === 220) key(1, KEY.D);
    else if (i === 300) { key(2, KEY.W); key(2, KEY.D); key(2, SHIFT); }
    else if (i >= 310 && i <= 360) events.push(ev(6, 0, 0, 20_000));
    else if (i === 370) { key(1, KEY.G); key(2, KEY.G); }
    else if (i === 399) events.push(ev(3, 0, 300, 300));
    else if (i === 400) events.push(ev(4, 2));
    else if (i >= 401 && i <= 420) events.push(ev(3, 0, 300 - 15 * (i - 400), 300));
    else if (i === 421) events.push(ev(5, 2));
    else if (i === 430) { key(1, KEY.F); key(2, KEY.F); }
    else if (i >= 440 && i <= 470) events.push(ev(6, 0, 0, -40_000));
    else if (i === 480) key(1, KEY.A);
    else if (i === 560) { key(2, KEY.A); key(1, KEY.S); }
    else if (i === 600) events.push(ev(7, 0)); // focus lost: releases S
    if (look > 0) {
      const k = look;
      // Presentation-only calls run before the step's frame(), as in the dol test.
      if (i % 17 === 3) events.push(ev(6, 0, 0, 1000 * (k - 2)));
      if (i % 97 === 11) key(1, KEY.G);
      if (i % 25 === 0) step.inspect = true;
      if (i === 50) step.focus = STAR;
      else if (i === 60) step.focus = [0xffffffff, 0];
      else if (i === 65) step.focus = AVATAR;
      else if (i === 150) events.push(ev(4, 0));
      else if (i >= 151 && i <= 160) events.push(ev(3, 0, 600, 300 + k * (i - 150)));
      else if (i === 161) events.push(ev(5, 0));
      else if (i === 320) events.push(ev(4, 0));
      else if (i === 321) events.push(ev(3, 0, 600 + 37 * k, 300));
      else if (i === 322) events.push(ev(3, 0, 600, 300));
      else if (i === 323) events.push(ev(5, 0));
      else if (i === 620) events.push(ev(4, 0));
      else if (i >= 621 && i <= 660) events.push(ev(3, 0, 300 + 9 * k * (i - 620), 200 + (i % 7)));
      else if (i === 661) events.push(ev(5, 0));
      else if (i === 670) step.focus = STAR;
      if (step.focus || step.inspect) step.camera = true;
    }
    return step;
  });
}

// ---------------------------------------------------------------------------
// The other primitive worlds. The cube's session is cube/scripts.js
// cubeScript(look) (dol spirit_cube.rs script(look); 600 frames, tick 634).
// helloScript() is a line-for-line port of `run()` in univrs-dol
// worlds/host/native/tests/spirit_hello_dol.rs: 600 frames with uneven
// frame times, one 300 ms hitch, D then A held, a focus loss and an
// unrelated key (W). It ends at tick 621 on the dol golden
// worlds/conformance/spirit_hello_dol/script_state_hash.hex.
// ---------------------------------------------------------------------------

export { cubeScript, CUBE_FRAMES, CUBE_FINAL_TICK } from '../cube/scripts.js';

/** hello-dol scripted session: frames and the committed tick it ends on. */
export const HELLO = Object.freeze({ FRAMES: 600, FINAL_TICK: 621 });

/** @returns {Step[]} */
export function helloScript() {
  const dts = [16_667, 16_666, 8_000, 33_334, 16_667, 25_000, 4_000];
  /** @type {Record<number, Ev[]>} */
  const at = {
    30: [down(KEY.D)],
    200: [up(KEY.D), down(KEY.W)],
    260: [up(KEY.W)],
    300: [down(KEY.A)],
    420: [ev(7, 0)],
    450: [down(KEY.A)],
    520: [up(KEY.A)],
  };
  return Array.from({ length: HELLO.FRAMES }, (_, i) => ({ dt_us: i === 333 ? 300_000 : dts[i % dts.length], events: (at[i] ?? []).map((e) => ({ ...e })) }));
}
