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
