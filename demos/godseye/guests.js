// Worlds the God's Eye page and runner can load. Pure data, no DOM, no Node.
//
// The three primitive worlds, all vendored from univrs-dol with
// vendor.lock.json (build facts in build-info*.json):
//   `orrery`    world.dol + Rust (worlds/spirits/orrery). Its scripted
//               session must end on the dol golden hash, and its
//               InspectorFrame at tick 121 on the dol frame digest.
//   `cube`      world.dol + Rust (worlds/spirits/cube). Scripted session to
//               the dol golden at tick 634.
//   `hello-dol` written entirely in DOL (worlds/spirits/hello-dol/hello.dol,
//               compiled by dol straight to wasm, no Rust). It exports only
//               the core contract (init, frame, tick, state_hash_ptr,
//               world_tick): no inspect, snapshot, set_replay or VCIL log,
//               so the inspector and time travel say "not exported by this
//               world". Goldens: scripted session at tick 621, and
//               init + tick() x 600 at tick 600.
//
// `dev` is the DEV STAND-IN (Rust, dev-guest/, built by dev-guest/build.sh):
// a small seeded star system that implements the orrery export contract so
// the page, overlays, inspector and time travel could be built before the
// DOL orrery Spirit existed. It is not the real Spirit and has no golden.

/**
 * @typedef {{id:string, label:string, path:string, stand_in?:boolean,
 *   script:'orrery'|'cube'|'hello'|'godseye',
 *   golden?:{file:string, tick:number}, ticksGolden?:{file:string, tick:number},
 *   inspectorGolden?:{file:string, tick:number},
 *   buildInfo?:string, oracle?:string, idleBy?:'vcil'|'keys',
 *   look?:{background:'space'|'clear', ambient:number}}} Guest
 *   golden: the scripted session's final hash; ticksGolden: init + tick() x N.
 *   buildInfo: build facts written by demos/revendor.mjs (Provenance panel);
 *   oracle: the headless-oracle fixture run.mjs checks (oracle.js);
 *   idleBy: how the live page knows there was no authoritative input yet:
 *     'vcil' = the guest's own kernel-input log; 'keys' = no key event
 *     reached the guest (hello-dol's state only changes on keys).
 *   look: renderer background and ambient light.
 */

/** @type {Guest[]} */
export const GUESTS = [
  {
    id: 'orrery', label: 'orrery (world.dol + Rust)', path: 'vendor/orrery.wasm', script: 'orrery',
    golden: { file: 'vendor/script_state_hash.hex', tick: 739 },
    inspectorGolden: { file: 'vendor/inspector_frame_t121_sha256.hex', tick: 121 },
    buildInfo: 'build-info.json',
    oracle: 'oracle.json',
    idleBy: 'vcil',
    look: { background: 'space', ambient: 0.045 },
  },
  {
    id: 'cube', label: 'cube (world.dol + Rust)', path: 'vendor/cube.wasm', script: 'cube',
    golden: { file: 'vendor/cube_script_state_hash.hex', tick: 634 },
    buildInfo: 'build-info-cube.json',
    oracle: 'oracle-cube.json',
    idleBy: 'vcil',
    look: { background: 'clear', ambient: 0.14 },
  },
  {
    id: 'hello-dol', label: 'hello-dol (written entirely in DOL)', path: 'vendor/hello.wasm', script: 'hello',
    golden: { file: 'vendor/hello_script_state_hash.hex', tick: 621 },
    ticksGolden: { file: 'vendor/hello_ticks_600_state_hash.hex', tick: 600 },
    buildInfo: 'build-info-hello-dol.json',
    oracle: 'oracle-hello-dol.json',
    idleBy: 'keys',
    look: { background: 'clear', ambient: 0.14 },
  },
  { id: 'dev', label: 'DEV stand-in guest (Rust, dev-guest/orrery-dev.wasm)', path: 'dev-guest/orrery-dev.wasm', script: 'godseye', stand_in: true, look: { background: 'space', ambient: 0.045 } },
];

/** The world loaded when none is chosen. */
export const DEFAULT_GUEST = 'orrery';

/** Recorded nexus node runs (oracle.js nexusVerdict). */
export const NEXUS_RUNS = 'nexus-runs.json';
