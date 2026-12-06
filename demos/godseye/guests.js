// Guests the God's Eye page and runner can load. Pure data, no DOM, no Node.
//
// `orrery` is the real DOL Spirit (univrs-dol worlds/spirits/orrery,
// vendored with vendor.lock.json). Its scripted session must end on the dol
// golden hash, and its InspectorFrame at tick 121 on the dol frame digest.
//
// `dev` is the DEV STAND-IN (Rust, dev-guest/, built by dev-guest/build.sh):
// a small seeded star system that implements the orrery export contract so
// the page, overlays, inspector and time travel could be built before the
// DOL orrery Spirit existed. It is not the real Spirit and has no golden.

/**
 * @typedef {{id:string, label:string, path:string, stand_in?:boolean,
 *   script:'orrery'|'godseye', golden?:{file:string, tick:number},
 *   inspectorGolden?:{file:string, tick:number},
 *   buildInfo?:string, oracle?:string}} Guest
 *   buildInfo: build facts written by demos/revendor.mjs (Provenance panel);
 *   oracle: the headless-oracle fixture run.mjs checks (oracle.js).
 */

/** @type {Guest[]} */
export const GUESTS = [
  {
    id: 'orrery', label: 'orrery Spirit (DOL, vendor/orrery.wasm)', path: 'vendor/orrery.wasm', script: 'orrery',
    golden: { file: 'vendor/script_state_hash.hex', tick: 739 },
    inspectorGolden: { file: 'vendor/inspector_frame_t121_sha256.hex', tick: 121 },
    buildInfo: 'build-info.json',
    oracle: 'oracle.json',
  },
  { id: 'dev', label: 'DEV stand-in guest (Rust, dev-guest/orrery-dev.wasm)', path: 'dev-guest/orrery-dev.wasm', script: 'godseye', stand_in: true },
];

/** The guest loaded when none is chosen. */
export const DEFAULT_GUEST = 'orrery';
