// Guests the cube page and runner can load. Pure data, no DOM, no Node.
//
// `cube` is the DOL cube Spirit from univrs-dol (worlds/spirits/cube, RFC
// 0003 P4), vendored with a SHA-256 lock. It runs §3.5 itself inside
// frame() from host_time_monotonic_us (guest-driven loop).
//
// `dev` is the DEV STAND-IN guest (hand-written WAT, dev-guest/), not the
// real Spirit. It was written to prove the renderer and the host-driven
// §3.5 loop before the DOL Spirit existed, and stays selectable.

/**
 * @typedef {{id:string, label:string, path:string, loop:'guest'|'host',
 *   stand_in?:boolean, golden?:{file:string, tick:number}}} Guest
 */

/** @type {Guest[]} */
export const GUESTS = [
  {
    id: 'cube',
    label: 'cube.wasm (DOL cube Spirit, univrs-dol worlds/spirits/cube)',
    path: 'vendor/cube.wasm',
    loop: 'guest',
    golden: { file: 'vendor/script_state_hash.hex', tick: 634 },
  },
  { id: 'dev', label: 'DEV stand-in guest (WAT, dev-guest/cube-dev.wasm)', path: 'dev-guest/cube-dev.wasm', loop: 'host', stand_in: true },
];

/** The guest loaded when none is chosen. */
export const DEFAULT_GUEST = 'cube';
