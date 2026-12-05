// Guests the God's Eye page and runner can load. Pure data, no DOM, no Node.
//
// `dev` is the DEV STAND-IN (Rust, dev-guest/, built by dev-guest/build.sh):
// a small seeded star system that implements the orrery export contract so
// the page, overlays, inspector and time travel could be built before the
// DOL orrery Spirit existed. It is not the real Spirit and has no golden.

/**
 * @typedef {{id:string, label:string, path:string, stand_in?:boolean,
 *   golden?:{file:string, tick:number}, inspectorGolden?:{file:string}}} Guest
 */

/** @type {Guest[]} */
export const GUESTS = [
  { id: 'dev', label: 'DEV stand-in guest (Rust, dev-guest/orrery-dev.wasm)', path: 'dev-guest/orrery-dev.wasm', stand_in: true },
];

/** The guest loaded when none is chosen. */
export const DEFAULT_GUEST = 'dev';
