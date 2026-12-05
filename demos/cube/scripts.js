// Scripted input sessions for the headless runner. Pure, no DOM, no Node.
//
// cubeScript(look) is a line-by-line port of `script()` in univrs-dol
// worlds/host/native/tests/spirit_cube.rs (the session behind the golden
// worlds/conformance/spirit_cube/script_state_hash.hex). devScript() drives
// the dev stand-in guest through the host-driven loop.

/** @typedef {{kind:number, modifiers:number, code:number, x:number, y:number}} Ev */
/** @typedef {{dt_us:number, events:Ev[], extraTick:boolean}} Step */

export const KEY_DOWN = 1, KEY_UP = 2, POINTER_MOVE = 3, BUTTON_DOWN = 4, BUTTON_UP = 5, WHEEL = 6, FOCUS = 7;
/** HID usage IDs (keyboard page 0x07). */
export const HID = Object.freeze({ W: 0x1a, A: 0x04, S: 0x16, D: 0x07, LEFT: 0x50, RIGHT: 0x4f, UP: 0x52, DOWN: 0x51, SPACE: 0x2c });

/** @returns {Ev} */
const ev = (/** @type {number} */ kind, /** @type {number} */ code, x = 0, y = 0) => ({ kind, modifiers: 0, code, x, y });

/** Frames in the cube script and the committed tick it ends on. */
export const CUBE_FRAMES = 600;
export const CUBE_FINAL_TICK = 634;

/**
 * spirit_cube.rs `script(look)`. `look` > 0 adds camera-only events
 * (orbit drags, wheel) that must not change the hash.
 * @param {number} look @returns {Step[]}
 */
export function cubeScript(look) {
  const dts = [16_667, 16_666, 8_000, 33_334, 16_667, 25_000, 4_000];
  const { W, A, S, D, LEFT, RIGHT } = HID;
  /** @type {Record<number, [number, number][]>} */
  const keys = {
    30: [[KEY_DOWN, W]], 120: [[KEY_DOWN, D]], 200: [[KEY_UP, W]], 260: [[KEY_UP, D]],
    300: [[KEY_DOWN, S], [KEY_DOWN, LEFT]], 420: [[KEY_UP, S], [KEY_UP, LEFT]],
    450: [[KEY_DOWN, RIGHT]], 520: [[KEY_DOWN, A]], 590: [[KEY_UP, A]],
  };
  return Array.from({ length: CUBE_FRAMES }, (_, i) => {
    /** @type {Ev[]} */
    const events = (keys[i] ?? []).map(([k, c]) => ev(k, c));
    if (i === 500) events.push(ev(FOCUS, 0)); // focus lost: keys released
    if (look > 0) {
      const k = look;
      if (i % 40 === 5) events.unshift(ev(BUTTON_DOWN, 0));
      events.unshift(ev(POINTER_MOVE, 0, 400 + ((i * 13 * k) % 300), 300 - ((i * 7 * k) % 200)));
      if (i % 40 === 25) events.push(ev(BUTTON_UP, 0));
      if (i % 17 === 3) events.push(ev(WHEEL, 0, 0, 1000 * (k - 2)));
    }
    return { dt_us: i === 333 ? 300_000 : dts[i % dts.length], events, extraTick: i % 50 === 49 };
  });
}

/**
 * Dev stand-in session: steady 60 Hz with jitter, a 300 ms and a 1 s
 * hitch, keys, a pointer drag (which requests the pointer lock), wheel,
 * Space, focus loss and an unlocked absolute pointer burst.
 * @returns {Step[]}
 */
export function devScript() {
  const FRAMES = 600;
  /** @type {Map<number, Ev[]>} */
  const at = new Map();
  const push = (/** @type {number} */ f, /** @type {Ev} */ e) => { if (!at.has(f)) at.set(f, []); /** @type {Ev[]} */ (at.get(f)).push(e); };
  const { RIGHT, LEFT, W, DOWN, SPACE } = HID;
  push(10, ev(KEY_DOWN, RIGHT)); push(50, ev(KEY_UP, RIGHT));
  push(60, { ...ev(KEY_DOWN, W), modifiers: 1 }); push(75, { ...ev(KEY_UP, W), modifiers: 1 });
  push(90, ev(BUTTON_DOWN, 0, 640, 360));
  for (let f = 91; f <= 120; f++) push(f, ev(POINTER_MOVE, 0, 3, -1));
  push(121, ev(BUTTON_UP, 0, 700, 330));
  push(140, ev(WHEEL, 0, 0, 3000));
  push(160, ev(KEY_DOWN, SPACE)); push(161, ev(KEY_UP, SPACE));
  push(200, ev(FOCUS, 0, 0)); push(201, ev(FOCUS, 0, 1));
  push(220, ev(KEY_DOWN, LEFT)); push(400, ev(KEY_UP, LEFT));
  for (let i = 0; i < 12; i++) push(450, ev(POINTER_MOVE, 0, 100 + i * 7, 200 - i));
  push(500, ev(KEY_DOWN, DOWN)); push(530, ev(KEY_UP, DOWN));
  const dts = [16_700, 16_600, 16_700, 33_400, 8_300, 16_700, 20_100, 13_300];
  return Array.from({ length: FRAMES }, (_, i) => ({
    dt_us: i === 150 ? 300_000 : i === 300 ? 1_000_000 : dts[i % dts.length],
    events: at.get(i) ?? [],
    extraTick: false,
  }));
}
