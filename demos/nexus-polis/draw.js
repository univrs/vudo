// How the city is drawn. npc.univrs.io and the VUDO gallery use this same file.
// Gold line: someone used work that helps. Red line: they used work that takes.
// A dot is a person. It shrinks and fades as their life gets worse.
export const SIDE = 20, LINK_LIFE = 700, LINK_EVERY = 50;

// Slightly off the grid, the same way every visit.
export const homes = Array.from({ length: SIDE * SIDE }, (_, i) => {
  const r = (k) => { const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return x - Math.floor(x) - 0.5; };
  return [((i % SIDE) + 0.5 + r(1) * 0.5) / SIDE, (Math.floor(i / SIDE) + 0.5 + r(2) * 0.5) / SIDE];
});

export function fit(c) {
  const d = Math.min(devicePixelRatio || 1, 2), w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) { c.width = Math.round(w * d); c.height = Math.round(h * d); }
  const g = c.getContext("2d");
  g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h);
  return [g, w, h];
}

// `links` is a list of [maker, user, took, when it was used]. Returns the ones still showing.
export function drawCity(canvas, well, links, { now, playing, chosen = null }) {
  const [g, w] = fit(canvas);
  const at = (i) => [homes[i][0] * w, homes[i][1] * w];
  if (playing) links = links.filter((l) => now - l[3] < LINK_LIFE);
  for (const [from, to, takes, born] of links) {
    g.globalAlpha = playing ? Math.max(0, 0.75 * (1 - (now - born) / LINK_LIFE)) : 0.45;
    g.strokeStyle = takes ? "#A12C2C" : "#B07A12"; g.lineWidth = takes ? 2 : 1.4;
    g.beginPath(); g.moveTo(...at(from)); g.lineTo(...at(to)); g.stroke();
  }
  for (let i = 0; i < well.length; i++) {
    const v = well[i] / 100, [x, y] = at(i);
    g.globalAlpha = 0.18 + 0.82 * v; g.fillStyle = "#0B1F44";
    g.beginPath(); g.arc(x, y, (w / SIDE) * (0.1 + 0.17 * v), 0, 7); g.fill();
  }
  g.globalAlpha = 1;
  if (chosen !== null) {
    const [x, y] = at(chosen);
    g.strokeStyle = "#C9B37E"; g.lineWidth = 4; g.beginPath(); g.arc(x, y, (w / SIDE) * 0.42, 0, 7); g.stroke();
  }
  return links;
}
