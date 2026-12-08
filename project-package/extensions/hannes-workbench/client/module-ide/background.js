/** Static by default. The desktop opts into a short, input-driven drafting motion. */
export const defaultBackgroundOptions = Object.freeze({ intensity: 0.04, maxDpr: 2, maxPixels: 4200000 });
export const backgroundRegistry = new Set();

const TAU = 2 * Math.PI;
const MAGNET_RADIUS = 145;
const RIPPLE_MS = 520;
const rgba = (rgb, alpha) => `rgba(${rgb},${alpha})`;
const clamp = value => Math.max(0, Math.min(1, value));

function readPalette(win, surface, dark) {
  let style;
  try { style = win?.getComputedStyle?.(surface); } catch { /* Detached preview surface. */ }
  const fallback = dark ? ['135,210,190', '160,200,222', '232,189,119'] : ['0,103,93', '45,97,125', '135,84,7'];
  return ['--desk-accent', '--desk-blue', '--desk-amber'].map((key, i) => {
    const hex = style?.getPropertyValue?.(key)?.trim();
    if (!/^#[\da-f]{6}$/i.test(hex)) return fallback[i];
    const n = Number.parseInt(hex.slice(1), 16);
    return [n >> 16, (n >> 8) & 255, n & 255].join(',');
  });
}

function makeParticles() {
  // Stratified pairs give even coverage and a few visible links even on a large desk.
  let seed = 731;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 0x100000000;
  }
  const points = [];
  for (let i = 0; i < 16; i++) {
    const x = ((i % 4) + .24 + random() * .52) / 4;
    const y = (Math.floor(i / 4) + .24 + random() * .52) / 4;
    for (let j = 0; j < 2; j++) {
      const direction = random() * TAU, speed = 2 + random() * 5;
      points.push({ u: x + j * (.025 + random() * .028), v: y + j * (random() - .5) * .09,
        x: 0, y: 0, near: 0,
        vx: Math.cos(direction) * speed, vy: Math.sin(direction) * speed,
        r: .7 + random() * .9, alpha: .13 + random() * .09 });
    }
  }
  return points;
}

function wash(ctx, x, y, radius, center, edge, alpha) {
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, rgba(center, alpha));
  gradient.addColorStop(.48, rgba(edge, alpha * .48));
  gradient.addColorStop(1, rgba(edge, 0));
  ctx.fillStyle = gradient;
  ctx.fillRect(x - radius, y - radius, 2 * radius, 2 * radius);
}

function paintWashes(ctx, width, height, palette, dark, gain) {
  const [accent, blue, amber] = palette, span = Math.max(width, height);
  wash(ctx, width * .87, height * .08, span * .79, accent, blue, (dark ? .15 : .10) * gain);
  wash(ctx, width * .09, height * .91, span * .66, amber, blue, (dark ? .11 : .075) * gain);
}

function paintCorners(ctx, width, height, palette, gain) {
  const radius = Math.min(120, width * .15, height * .19);
  for (const [x, y, start, color] of [
    [width - 12, 12, Math.PI / 2, palette[0]], [12, height - 12, -Math.PI / 2, palette[2]],
  ]) {
    ctx.beginPath();
    ctx.lineWidth = .75;
    ctx.strokeStyle = rgba(color, .09 * gain);
    for (const r of [radius, radius * .89]) {
      ctx.moveTo(x + Math.cos(start) * r, y + Math.sin(start) * r);
      ctx.arc(x, y, r, start, start + Math.PI / 2);
    }
    for (let i = 0; i <= 24; i++) {
      const a = start + i * Math.PI / 48, c = Math.cos(a), s = Math.sin(a);
      const inner = radius - (i % 4 === 0 ? 8 : 3);
      ctx.moveTo(x + inner * c, y + inner * s);
      ctx.lineTo(x + radius * c, y + radius * s);
    }
    ctx.stroke();
  }
}

function paintConstellation(ctx, particles, width, height, palette, gain, cursor, seconds) {
  const reach = Math.max(44, Math.min(143, Math.min(width, height) * .23));
  const [accent, blue, amber] = palette;
  for (const p of particles) {
    const x = p.u * width, y = p.v * height;
    const dx = cursor ? cursor.x - x : 0, dy = cursor ? cursor.y - y : 0;
    const near = cursor ? Math.max(0, 1 - Math.hypot(dx, dy) / MAGNET_RADIUS) * cursor.strength : 0;
    p.u += (p.vx + dx * near * .46) * seconds / width;
    p.v += (p.vy + dy * near * .46) * seconds / height;
    p.u -= Math.floor(p.u);
    p.v -= Math.floor(p.v);
    p.x = p.u * width;
    p.y = p.v * height;
    p.near = near;
  }
  function link(a, b, color, alpha) {
    ctx.strokeStyle = rgba(color, Math.min(.22, alpha * gain));
    ctx.lineWidth = .65;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  for (let i = 0; i < particles.length; i++) {
    const a = particles[i];
    for (let j = i + 1; j < particles.length; j++) {
      const b = particles[j];
      const d2 = (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
      if (d2 < reach * reach) link(a, b, blue, .19 * (1 - d2 / (reach * reach)));
    }
    if (a.near > 0) link(a, cursor, accent, .22 * a.near);
  }
  for (let i = 0; i < particles.length; i++) {
    const { x, y, near, r: radius, alpha } = particles[i];
    const color = i % 7 === 0 ? amber : i % 3 === 0 ? blue : accent;
    const r = radius + near * .55;
    ctx.beginPath();
    if (typeof ctx.fill === 'function') {
      ctx.arc(x, y, r * 2.7, 0, TAU);
      ctx.fillStyle = rgba(color, (.045 + near * .10) * gain);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fillStyle = rgba(color, (alpha + near * .34) * gain);
      ctx.fill();
    } else {
      ctx.arc(x, y, r, 0, TAU);
      ctx.strokeStyle = rgba(color, (alpha + near * .34) * gain);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
}

export function createDynamicBackground(container, options = {}) {
  const doc = container?.ownerDocument, win = doc?.defaultView;
  const supplied = container?.tagName?.toLowerCase() === 'canvas';
  const canvas = supplied ? container : doc?.createElement?.('canvas');
  const surface = options.surface ?? (supplied ? canvas?.parentElement : container);
  const context = canvas?.getContext?.('2d');
  const ambient = options.ambient === true && Boolean(context && surface);
  const shadowHost = ambient && surface.getRootNode?.()?.host;
  const particles = ambient ? makeParticles() : null;
  const reduced = ambient && win?.matchMedia?.('(prefers-reduced-motion: reduce)');
  const coarse = ambient && win?.matchMedia?.('(pointer: coarse)');
  let opacity = Math.max(0, Math.min(.05, options.intensity ?? defaultBackgroundOptions.intensity));
  let width = 0, height = 0, dark = false, palette, washLayer, last = '';
  let frame = null, awakeUntil = 0, lastPaint = 0, lastPress = -Infinity;
  let pendingPointer, pendingPress, target, cursor;
  const ripples = [];
  let paused = false, motion = true, disposed = false, frames = 0;
  if (canvas) {
    if (!supplied) {
      canvas.className = options.className ?? 'ide-background';
      surface?.prepend?.(canvas);
    }
    canvas.setAttribute('aria-hidden', 'true');
    Object.assign(canvas.style, { position:'absolute', inset:'0', pointerEvents:'none', zIndex:'0' });
  }

  function paint(now = 0, seconds = 0) {
    if (!width || !height) return;
    context.clearRect(0, 0, width, height);
    if (ambient) {
      const gain = opacity / defaultBackgroundOptions.intensity;
      if (washLayer) context.drawImage(washLayer, 0, 0, width, height);
      else paintWashes(context, width, height, palette, dark, gain);
      paintCorners(context, width, height, palette, gain);
      if (cursor) {
        wash(context, cursor.x, cursor.y, Math.min(225, .65 * Math.max(width, height)),
          palette[0], palette[1], (dark ? .15 : .10) * gain * cursor.strength);
      }
      paintConstellation(context, particles, width, height, palette, gain, cursor, seconds);
      while (ripples.length && now - ripples[0].time >= RIPPLE_MS) ripples.shift();
      for (const ring of ripples) {
        const progress = clamp((now - ring.time) / RIPPLE_MS);
        context.beginPath();
        context.arc(ring.x, ring.y, 9 + 54 * (1 - (1 - progress) ** 2), 0, TAU);
        context.strokeStyle = rgba(palette[2], .68 * (1 - progress) * gain);
        context.lineWidth = 1;
        context.stroke();
      }
    } else {
      const gradient = context.createRadialGradient(width * .25, 0, 0, width * .25, 0, Math.max(width, height));
      const pigment = dark ? '145,169,188' : '154,123,79';
      gradient.addColorStop(0, rgba(pigment, opacity));
      gradient.addColorStop(1, rgba(pigment, 0));
      context.fillStyle = gradient;
      context.fillRect(0, 0, width, height);
    }
    frames++;
    if (canvas.dataset) canvas.dataset.frames = String(frames);
  }

  function refresh() {
    if (!context || !surface || disposed) return;
    width = surface.clientWidth || 0;
    height = surface.clientHeight || 0;
    if (!width || !height) return;
    const scale = Math.min(win?.devicePixelRatio || 1, defaultBackgroundOptions.maxDpr,
      Math.sqrt(defaultBackgroundOptions.maxPixels / (width * height)));
    dark = surface.closest?.('[data-theme]')?.getAttribute('data-theme') === 'dark';
    if (ambient) palette = readPalette(win, surface, dark);
    const signature = [width, height, scale, dark, opacity, palette].join('/');
    if (signature === last) return;
    last = signature;
    const pixelsWide = Math.max(1, Math.round(width * scale)), pixelsHigh = Math.max(1, Math.round(height * scale));
    if (canvas.width !== pixelsWide) canvas.width = pixelsWide;
    if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh;
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    context.setTransform(scale, 0, 0, scale, 0, 0);
    // The stationary washes need very little resolution. Rasterize them once per layout/palette.
    if (ambient && win?.OffscreenCanvas && context.drawImage) {
      const ratio = Math.min(.5, 768 / Math.max(width, height));
      const layer = new win.OffscreenCanvas(Math.max(1, Math.ceil(width * ratio)), Math.max(1, Math.ceil(height * ratio)));
      const ctx = layer.getContext('2d');
      if (ctx) paintWashes(ctx, layer.width, layer.height, palette, dark, opacity / defaultBackgroundOptions.intensity);
      washLayer = ctx && layer;
    }
    paint(win?.performance?.now?.());
  }

  const enabled = () => ambient && Boolean(win?.requestAnimationFrame) && width > 0 && height > 0 &&
    !disposed && !paused && motion && !doc.hidden && !surface.hidden && !reduced?.matches && !coarse?.matches &&
    !surface.closest?.('[data-motion="off"]') && !shadowHost?.closest?.('[data-motion="off"]');

  function sleep() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    const hadOverlay = Boolean(cursor || ripples.length);
    pendingPointer = pendingPress = target = cursor = null;
    ripples.length = 0;
    if (ambient) {
      surface.style.removeProperty('--desk-mx');
      surface.style.removeProperty('--desk-my');
    }
    if (hadOverlay && !disposed) paint();
  }
  function tick(now) {
    frame = null;
    if (!enabled() || now >= awakeUntil) { sleep(); return; }
    const elapsed = Math.min(64, Math.max(0, now - lastPaint));
    const received = Boolean(pendingPointer || pendingPress);
    if (received) {
      const rect = surface.getBoundingClientRect();
      const local = p => ({ x: clamp((p.clientX - rect.left) / (rect.width || width)) * width,
        y: clamp((p.clientY - rect.top) / (rect.height || height)) * height });
      if (pendingPointer) {
        target = local(pendingPointer);
        cursor ??= { ...target, strength: 1 };
      }
      if (pendingPress) ripples.push({ ...local(pendingPress), time: lastPress });
      pendingPointer = pendingPress = null;
    }
    if (received || ripples.length || now - lastPaint >= 32) {
      if (cursor) {
        const follow = 1 - Math.exp(-elapsed / 64);
        cursor.x += (target.x - cursor.x) * follow;
        cursor.y += (target.y - cursor.y) * follow;
        cursor.strength = clamp((awakeUntil - now) / 420);
        const mx = (100 * cursor.x / width).toFixed(1) + '%';
        const my = (100 * cursor.y / height).toFixed(1) + '%';
        if (cursor.mx !== mx) surface.style.setProperty('--desk-mx', mx);
        if (cursor.my !== my) surface.style.setProperty('--desk-my', my);
        cursor.mx = mx;
        cursor.my = my;
      }
      paint(now, elapsed / 1000);
      lastPaint = now;
    }
    frame = win.requestAnimationFrame(tick);
  }
  function wake(now) {
    awakeUntil = now + 2600;
    if (frame === null) {
      lastPaint = now - 32;
      frame = win.requestAnimationFrame(tick);
    }
  }
  function pulse() {
    if (enabled()) wake(win.performance.now());
  }
  function pointer(event) {
    if (event.pointerType === 'touch' || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY) || !enabled()) return;
    const now = win.performance.now();
    if (event.type === 'pointerdown') {
      if (event.isPrimary === false || (event.button ?? 0) !== 0 || now - lastPress < 140) return;
      lastPress = now;
      pendingPress = event;
    }
    pendingPointer = event;
    wake(now);
  }
  function sync() {
    if (!enabled()) sleep();
    refresh();
  }
  if (ambient) {
    surface.addEventListener('pointermove', pointer, { passive: true });
    surface.addEventListener('pointerdown', pointer, { passive: true });
    doc.addEventListener('visibilitychange', sync);
    reduced?.addEventListener?.('change', sync);
    coarse?.addEventListener?.('change', sync);
  }
  const resize = win?.ResizeObserver && surface ? new win.ResizeObserver(refresh) : null;
  resize?.observe(surface);
  if (!resize) win?.addEventListener?.('resize', refresh);
  const theme = win?.MutationObserver && surface ? new win.MutationObserver(sync) : null;
  if (theme) {
    const attributeFilter = ambient ? ['data-theme', 'data-appearance-pack', 'data-motion', 'hidden'] : ['data-theme'];
    for (let el = surface; el; el = el.parentElement ?? el.getRootNode?.()?.host) {
      theme.observe(el, { attributes: true, attributeFilter });
    }
  }
  const handle = {
    element: canvas, refresh, pulse,
    pause() { paused = true; sleep(); }, resume() { paused = false; refresh(); },
    setMotion(on) { motion = on !== false; sync(); },
    setIntensity(value) {
      if (Number.isFinite(value)) { opacity = Math.max(0, Math.min(.05, value)); refresh(); }
    },
    get running() { return frame !== null; }, get enabled() { return enabled(); }, get frames() { return frames; },
    destroy() {
      if (disposed) return;
      disposed = true;
      sleep();
      if (ambient) {
        surface.removeEventListener('pointermove', pointer);
        surface.removeEventListener('pointerdown', pointer);
        doc.removeEventListener('visibilitychange', sync);
        reduced?.removeEventListener?.('change', sync);
        coarse?.removeEventListener?.('change', sync);
      }
      resize?.disconnect(); theme?.disconnect();
      if (!resize) win?.removeEventListener?.('resize', refresh);
      if (!supplied) canvas?.remove?.();
      backgroundRegistry.delete(handle);
    },
  };
  refresh();
  if (canvas) backgroundRegistry.add(handle);
  return handle;
}
