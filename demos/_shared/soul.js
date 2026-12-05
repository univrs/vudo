// Univrs Visual Soul runtime: theme (data-theme on <html>, localStorage,
// system-preference fallback, dark default) and the mycelial network
// canvas. Both are ported from univrs.io js/main.js (the canonical source);
// the drawing loop, node density, link distance and colours are unchanged.

/** Applies the stored or system theme and wires `.theme-toggle`. */
export function initTheme() {
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
  const toggle = document.querySelector('.theme-toggle');
  const getTheme = () => localStorage.getItem('theme') ?? (prefersDark.matches ? 'dark' : 'light');
  const setTheme = (/** @type {string} */ theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);
    if (toggle) {
      toggle.textContent = theme === 'dark' ? 'Light' : 'Dark';
      toggle.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`);
    }
  };
  setTheme(getTheme());
  toggle?.addEventListener('click', () => {
    setTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });
  prefersDark.addEventListener('change', (e) => {
    if (!localStorage.getItem('theme')) setTheme(e.matches ? 'dark' : 'light');
  });
}

/**
 * Starts the mycelial network on `#mycelium-canvas`: drifting gold nodes
 * linked by distance-faded lines, paused while the page is hidden.
 */
export function initMycelium() {
  const canvas = /** @type {HTMLCanvasElement|null} */ (document.getElementById('mycelium-canvas'));
  if (!canvas) return;
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  /** @type {number} */
  let animationId = 0;
  /** @type {{x:number,y:number,vx:number,vy:number,radius:number,pulsePhase:number}[]} */
  let nodes = [];

  const initNodes = () => {
    nodes = [];
    const nodeCount = Math.floor((canvas.width * canvas.height) / 25000);
    for (let i = 0; i < nodeCount; i++) {
      nodes.push({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        vx: (Math.random() - 0.5) * 0.3,
        vy: (Math.random() - 0.5) * 0.3,
        radius: Math.random() * 2 + 1,
        pulsePhase: Math.random() * Math.PI * 2,
      });
    }
  };

  const resize = () => {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    initNodes();
  };

  const getThemeColors = () => {
    const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
    return {
      node: isDark ? 'rgba(232, 194, 90, 0.6)' : 'rgba(185, 160, 108, 0.6)',
      connection: isDark ? 'rgba(232, 194, 90, 0.15)' : 'rgba(185, 160, 108, 0.15)',
    };
  };

  const draw = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const colors = getThemeColors();
    const time = Date.now() * 0.001;
    const maxDist = 150;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      a.x += a.vx;
      a.y += a.vy;
      if (a.x < 0 || a.x > canvas.width) a.vx *= -1;
      if (a.y < 0 || a.y > canvas.height) a.vy *= -1;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < maxDist) {
          const alpha = (1 - dist / maxDist) * 0.3;
          ctx.strokeStyle = colors.connection.replace('0.15', alpha.toFixed(2));
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
      const pulse = Math.sin(time * 2 + a.pulsePhase) * 0.3 + 0.7;
      ctx.fillStyle = colors.node;
      ctx.beginPath();
      ctx.arc(a.x, a.y, a.radius * pulse, 0, Math.PI * 2);
      ctx.fill();
    }
    animationId = requestAnimationFrame(draw);
  };

  resize();
  draw();
  window.addEventListener('resize', () => {
    cancelAnimationFrame(animationId);
    resize();
    draw();
  });
  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(animationId);
    if (!document.hidden) draw();
  });
}

/** Both, for a page's module script. */
export function initSoul() {
  initTheme();
  initMycelium();
}

/** Shared page chrome markup (canvas, grain, vignette) for `<body>` start. */
export const AMBIENT = '<canvas id="mycelium-canvas" aria-hidden="true"></canvas><div class="grain-overlay" aria-hidden="true"></div><div class="vignette" aria-hidden="true"></div>';
