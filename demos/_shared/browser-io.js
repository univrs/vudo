// Browser surface, input and pointer lock for a WorldHost (RFC 0003 P4).
// DOM events run between guest calls (JS is single-threaded and guest calls
// are synchronous), so every change here lands at a §11.3 boundary.
//
// Encoding (vudo-world-v1.toml InputEvent v1). Where the TOML is silent this
// module picks a convention; demos/README.md lists them as open questions.
//   kind     1 key_down, 2 key_up, 3 pointer_move, 4 button_down,
//            5 button_up, 6 wheel, 7 focus
//   code     keys: USB HID usage ID (keyboard page 0x07) from
//            KeyboardEvent.code, 0 if unmapped; buttons: MouseEvent.button
//            (0 primary, 1 middle, 2 secondary)
//   modifiers bit 0 shift, 1 ctrl, 2 alt, 3 meta
//   x, y     pointer_move / buttons: canvas-relative physical pixels; while
//            the guest holds the pointer lock (host.pointerLocked, i.e.
//            host_pointer_lock(1) returned SUCCESS) pointer_move carries the
//            delta (movementX/Y x DPR) instead. wheel: 1/1000 line, DOM sign
//            (+y = scroll down), 100/3 CSS px per line for pixel deltas.
//            focus: x = 1 gained, 0 lost. Keys: 0, 0.
//   Key auto-repeat is not forwarded (only the first key_down).
// sequence and timestamp_us are assigned by WorldHost.pushInput from the
// host monotonic clock.

import { STATUS } from './vudo-host.js';

/** DOM KeyboardEvent.code -> USB HID usage (page 0x07). */
export const HID = (() => {
  /** @type {Record<string, number>} */
  const m = {};
  for (let i = 0; i < 26; i++) m[`Key${String.fromCharCode(65 + i)}`] = 0x04 + i;
  for (let i = 1; i <= 9; i++) m[`Digit${i}`] = 0x1e + i - 1;
  m.Digit0 = 0x27;
  Object.assign(m, {
    Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
    BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35,
    Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39,
    PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48, Insert: 0x49, Home: 0x4a, PageUp: 0x4b,
    Delete: 0x4c, End: 0x4d, PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
    NumLock: 0x53, NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56, NumpadAdd: 0x57, NumpadEnter: 0x58,
    Numpad0: 0x62, NumpadDecimal: 0x63, IntlBackslash: 0x64, ContextMenu: 0x65,
    ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
    ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
  });
  for (let i = 1; i <= 12; i++) m[`F${i}`] = 0x3a + i - 1;
  for (let i = 1; i <= 9; i++) m[`Numpad${i}`] = 0x59 + i - 1;
  return Object.freeze(m);
})();

export const KIND = Object.freeze({ KEY_DOWN: 1, KEY_UP: 2, POINTER_MOVE: 3, BUTTON_DOWN: 4, BUTTON_UP: 5, WHEEL: 6, FOCUS: 7 });
const LINE_PX = 100 / 3;

/** @param {KeyboardEvent|MouseEvent} e */
const mods = (e) => (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);

/**
 * Wires `canvas` to `host`: surface size (physical px, DPR), input queue and
 * Pointer Lock adapter. The canvas should have tabindex=0 for key focus.
 * @param {import('./vudo-host.js').WorldHost} host
 * @param {HTMLCanvasElement} canvas
 * @param {{onResize?: () => void, onLock?: (browserLocked: boolean) => void}} [opts]
 * @returns {{setHost(h: import('./vudo-host.js').WorldHost): void, detach(): void, lockState(): {browser: boolean, error: string|null}}}
 */
export function attachBrowserIO(host, canvas, opts = {}) {
  let h = host;
  /** @type {string|null} */
  let lockError = null;
  /** What the guest last asked for; the async browser lock follows it. */
  let wantLock = false;
  const dpr = () => window.devicePixelRatio || 1;
  const push = (/** @type {import('./vudo-host.js').InputEvent} */ e) => h.pushInput(e);

  const resize = () => {
    const r = canvas.getBoundingClientRect();
    const d = dpr();
    const w = Math.max(1, Math.round(r.width * d));
    const ht = Math.max(1, Math.round(r.height * d));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== ht) canvas.height = ht;
    h.config.surface = { width_px: w, height_px: ht, scale_milli: Math.round(d * 1000), refresh_mhz: 0 };
    opts.onResize?.();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();

  /** @param {MouseEvent} e */
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    const d = dpr();
    return { x: Math.round((e.clientX - r.left) * d), y: Math.round((e.clientY - r.top) * d) };
  };

  /** @type {[EventTarget, string, (e: any) => void, any?][]} */
  const listeners = [
    [canvas, 'keydown', (/** @type {KeyboardEvent} */ e) => {
      if (e.code === 'Tab') return;
      e.preventDefault();
      if (!e.repeat) push({ kind: KIND.KEY_DOWN, modifiers: mods(e), code: HID[e.code] ?? 0, x: 0, y: 0 });
    }],
    [canvas, 'keyup', (/** @type {KeyboardEvent} */ e) => {
      if (e.code === 'Tab') return;
      e.preventDefault();
      push({ kind: KIND.KEY_UP, modifiers: mods(e), code: HID[e.code] ?? 0, x: 0, y: 0 });
    }],
    [canvas, 'pointermove', (/** @type {PointerEvent} */ e) => {
      if (h.pointerLocked) {
        const d = dpr();
        const x = Math.round(e.movementX * d), y = Math.round(e.movementY * d);
        if (x || y) push({ kind: KIND.POINTER_MOVE, modifiers: mods(e), code: 0, x, y });
      } else {
        push({ kind: KIND.POINTER_MOVE, modifiers: mods(e), code: 0, ...pos(e) });
      }
    }],
    [canvas, 'pointerdown', (/** @type {PointerEvent} */ e) => {
      canvas.focus();
      push({ kind: KIND.BUTTON_DOWN, modifiers: mods(e), code: e.button, ...pos(e) });
    }],
    [canvas, 'pointerup', (/** @type {PointerEvent} */ e) => {
      push({ kind: KIND.BUTTON_UP, modifiers: mods(e), code: e.button, ...pos(e) });
    }],
    [canvas, 'contextmenu', (/** @type {Event} */ e) => e.preventDefault()],
    [canvas, 'wheel', (/** @type {WheelEvent} */ e) => {
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? canvas.clientHeight / LINE_PX : 1 / LINE_PX;
      push({ kind: KIND.WHEEL, modifiers: mods(e), code: 0, x: Math.round(e.deltaX * scale * 1000), y: Math.round(e.deltaY * scale * 1000) });
    }, { passive: false }],
    [canvas, 'focus', () => push({ kind: KIND.FOCUS, modifiers: 0, code: 0, x: 1, y: 0 })],
    [canvas, 'blur', () => push({ kind: KIND.FOCUS, modifiers: 0, code: 0, x: 0, y: 0 })],
    [document, 'pointerlockchange', () => {
      const locked = document.pointerLockElement === canvas;
      // A lock that lands after the guest already released it is dropped.
      if (locked && !wantLock) document.exitPointerLock();
      opts.onLock?.(locked);
    }],
    [document, 'pointerlockerror', () => { lockError = 'pointerlockerror'; opts.onLock?.(false); }],
  ];
  for (const [t, n, f, o] of listeners) t.addEventListener(n, f, o);

  /**
   * host_pointer_lock adapter. Synchronous import, asynchronous browser
   * API: SUCCESS means the request was accepted (the guest now gets
   * pointer deltas); the browser lock may follow a frame later.
   * @param {boolean} enable
   */
  const adapter = (enable) => {
    if (typeof canvas.requestPointerLock !== 'function') return STATUS.RESOURCE_UNAVAILABLE;
    const locked = document.pointerLockElement === canvas;
    if (!enable) {
      wantLock = false;
      if (locked) document.exitPointerLock();
      return STATUS.SUCCESS;
    }
    if (locked) { wantLock = true; return STATUS.SUCCESS; }
    // The browser only grants a lock inside a user gesture. Without one the
    // request is denied by the user agent: report CAPABILITY_DENIED now
    // instead of a SUCCESS that silently never takes effect.
    const ua = /** @type {any} */ (navigator).userActivation;
    if (ua && !ua.isActive) return STATUS.CAPABILITY_DENIED;
    lockError = null;
    wantLock = true;
    try {
      const p = /** @type {any} */ (canvas.requestPointerLock());
      if (p && typeof p.catch === 'function') p.catch((/** @type {any} */ err) => { lockError = String(err?.name ?? err); opts.onLock?.(false); });
    } catch (err) {
      lockError = String(err);
      wantLock = false;
      return STATUS.CAPABILITY_DENIED;
    }
    return STATUS.SUCCESS;
  };
  h.setPointerLockAdapter(adapter);

  return {
    setHost(nh) {
      h = nh;
      h.setPointerLockAdapter(adapter);
      resize();
    },
    detach() {
      ro.disconnect();
      for (const [t, n, f, o] of listeners) t.removeEventListener(n, f, o);
      h.setPointerLockAdapter(null);
    },
    lockState: () => ({ browser: document.pointerLockElement === canvas, error: lockError }),
  };
}
