#!/usr/bin/env node
// Regenerates the world-driver script fixtures from the demo runners'
// canonical sessions (demos/cube/scripts.js, demos/godseye/scripts.js), so
// the Rust driver replays exactly what the browser host replays.
//
//   node vudo/vudo_vm/tests/fixtures/gen-scripts.mjs
//
// Format "vudo-world-script/1" (vudo_vm::world::driver::WorldScript): one
// step per display frame. Advance the manual clock by dt_us, queue events
// (modifiers, x, y default to 0), call frame(), then tick() if "tick".

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cubeScript } from '../../../../demos/cube/scripts.js';
import { orreryScript } from '../../../../demos/godseye/scripts.js';

const here = dirname(fileURLToPath(import.meta.url));

const event = (e) => {
  const o = { kind: e.kind, code: e.code };
  if (e.modifiers) o.modifiers = e.modifiers;
  if (e.x) o.x = e.x;
  if (e.y) o.y = e.y;
  return o;
};

const write = (file, source, steps) => {
  const lines = steps.map((st) => {
    if (st.focus || st.inspect) throw new Error(`${file}: presentation-only steps are not part of the format`);
    const o = { dt_us: st.dt_us };
    if (st.events.length) o.events = st.events.map(event);
    if (st.extraTick) o.tick = true;
    return '    ' + JSON.stringify(o);
  });
  const text = `{\n  "format": "vudo-world-script/1",\n  "source": ${JSON.stringify(source)},\n  "steps": [\n${lines.join(',\n')}\n  ]\n}\n`;
  writeFileSync(join(here, file), text);
  console.log(`${file}: ${steps.length} steps`);
};

write('cube.script.json', 'demos/cube/scripts.js cubeScript(0)', cubeScript(0));
write('orrery.script.json', 'demos/godseye/scripts.js orreryScript(0)', orreryScript(0));
