import { escape } from './format.js';
import { validLocalImage } from '../mascot/local-image.js';
import { MASCOT_SKINS, readMascotPrefs, resolveMascotSkin } from '../mascot/preferences.js';

function drawing(content) {
  return `<svg viewBox="0 0 400 400" fill="none" stroke="currentColor" aria-hidden="true" focusable="false">${content}</svg>`;
}

const scale = '<path class="plate-scale" d="M44 354v6h80v-6m-60 2v4m20-6v6m20-4v4"/>';

// The animation frame loop owns easing, including the immediate click detent.
function rotationStyle(variable, origin, rest = 0) {
  return `style="transform: rotate(var(${variable}, ${rest}deg)); transform-origin: ${origin}; transition: none !important"`;
}

function astrolabe() {
  const ticks = Array.from({ length: 120 }, (_, i) => {
    const length = i % 10 === 0 ? 12 : i % 5 === 0 ? 8 : 4;
    return `<path d="M0 -154v${length}" transform="rotate(${3 * i})"/>`;
  }).join('');
  const nodes = [[-89, -55], [61, -86], [92, 52], [-48, 94]];
  return drawing(`<g transform="translate(200 200)">
    <g class="plate-axis"><path d="M-178 0h356M0 -178v356"/><circle r="161"/><circle r="134"/><circle r="80"/></g>
    <g class="plate-instrument" ${rotationStyle('--plate-ring', '0 0')}><g class="plate-ticks">${ticks}</g>
      <circle r="140"/><circle r="105" class="plate-axis"/>
      <path d="M-89 -55L61 -86 92 52 -48 94Z M-89 -55L92 52" stroke-dasharray="3 5"/>
      ${nodes.map(([x,y]) => `<g transform="translate(${x} ${y})"><circle r="7" class="plate-node"/><circle r="2" fill="currentColor"/></g>`).join('')}
    </g>
    <g class="plate-sight" ${rotationStyle('--plate-needle', '0 0', 31)}><path d="m0 -126 5 126 -5 115 -5 -115Z"/><path d="M0 -126v241"/></g>
    <g class="plate-hub"><circle r="14"/><path d="M-23 0h46M0 -23v46"/><circle r="3" fill="currentColor"/></g>
  </g>${scale}`);
}

function pelican() {
  return drawing(`<g class="plate-axis"><circle cx="199" cy="183" r="125" stroke-dasharray="4 6"/>
    <path d="M40 280h320M202 38v273M66 159h268M72 276v9m258-9v9"/></g>
    <g class="plate-bird" stroke-linejoin="round"><path d="m91 220 42-48q23-26 51-24l45 5 14 30q-9 48-54 58-39 8-75-10l-33 4Z"/>
      <g class="plate-wing" ${rotationStyle('--plate-wing', '182px 164px')}><path class="plate-specimen" d="M186 158q-39 3-72 42l-28 27q55-2 93-39l19-23Z"/>
        <path d="m108 215 51-37m-32 39 42-35m-21 28 28-25"/></g>
      <g class="plate-head" ${rotationStyle('--plate-lift', '221px 151px')}><path class="plate-specimen" d="M182 152q24-10 23-38 1-32 23-40 21-7 33 10l3 8 74 15-68 31q-19 6-28-12l-4-17q-9 10-6 24 8 37-4 50"/>
        <path d="m254 94 83 13-72 9q-13 0-22-9"/><circle cx="249" cy="88" r="2.8" fill="currentColor"/></g>
      <path d="m173 244-5 32-14 4h25m20-39-5 34 15 5h-25"/></g>
    ${scale}`);
}

function portrait({ customImage, mascotUrl, mascotLabel }) {
  const builtIn = mascotUrl && Object.values(MASCOT_SKINS).some(skin => skin.images?.happy === mascotUrl);
  const hasCustom = validLocalImage(customImage);
  const welcome = builtIn || validLocalImage(mascotUrl) ? mascotUrl : MASCOT_SKINS.xiaobai.images.happy;
  const src = hasCustom ? customImage : welcome;
  const caption = hasCustom ? '自选图像' : (mascotLabel || MASCOT_SKINS.xiaobai.label);
  return `<span class="plate-portrait"><img src="${escape(src)}" alt="" decoding="async"><small>${escape(caption)}</small></span>`;
}

export const FIRST_SHEET_PLATES = Object.freeze({
  astrolabe: { id: 'astrolabe', label: '交互工程星盘 SVG', draw: astrolabe },
  pelican: { id: 'pelican', label: '线性鹈鹕 SVG', draw: pelican },
  mascot: { id: 'mascot', label: 'AI 娘欢迎卡 / 自定义图像', draw: portrait },
  minimal: { id: 'minimal', label: '极简无图', draw: () => drawing(scale) },
});

export function resolveFirstSheetPlate(id) {
  return Object.hasOwn(FIRST_SHEET_PLATES, id) ? FIRST_SHEET_PLATES[id] : FIRST_SHEET_PLATES.astrolabe;
}

export function renderFirstSheetPlate(options = {}) {
  const plate = resolveFirstSheetPlate(options.plate?.id ?? options.plate);
  return plate.draw(options) + '<span class="desk-first-crop"></span>';
}

export function personalPlateOptions(personal, win) {
  const plate = resolveFirstSheetPlate(personal?.firstSheetPlate).id;
  if (plate !== 'mascot') return { plate };
  const prefs = readMascotPrefs(win);
  const skin = resolveMascotSkin(prefs.skin === 'hidden' ? 'xiaobai' : prefs.skin, prefs.customImage);
  return { plate, customImage: personal.firstSheetCustomImage, mascotUrl: skin.images.happy, mascotLabel: skin.label };
}

function rotation(property, rest = 0) {
  return { property, rest, current: rest, target: rest, velocity: 0 };
}

function shortestArc(from, to) {
  return ((to - from + 180) % 360 + 360) % 360 - 180;
}

export function bindFirstSheetPlate(container, { isMotionEnabled = () => true } = {}) {
  const plate = container?.matches?.('.desk-first-plate') ? container : container?.querySelector?.('.desk-first-plate');
  const kind = plate?.dataset?.plateKind;
  const win = plate?.ownerDocument?.defaultView;
  if (!['astrolabe', 'pelican'].includes(kind) || !win?.requestAnimationFrame ||
      !plate.style?.setProperty || !plate.addEventListener) return () => {};

  const spread = plate.closest?.('.desk-first-spread') ?? plate;
  const field = plate.closest?.('.desk-first-sheet')?.querySelector?.('#desk-intake, .desk-first-form textarea');
  const hub = plate.querySelector?.('.plate-hub');
  const reduced = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const motionOff = '[data-motion="off"]';
  const enabled = () => isMotionEnabled() && !reduced?.matches &&
    !plate.closest?.(motionOff) && !plate.getRootNode?.()?.host?.closest?.(motionOff);
  const needle = rotation('--plate-needle', 31), ring = rotation('--plate-ring');
  const head = rotation('--plate-lift'), wing = rotation('--plate-wing');
  const parts = kind === 'astrolabe' ? [needle, ring] : [head, wing];
  let pointer = null, frame = null, lastTime = null, bearing = 0;

  function clearTilt() {
    plate.style.removeProperty?.('--plate-rx');
    plate.style.removeProperty?.('--plate-ry');
  }
  function reset() {
    if (frame !== null) win.cancelAnimationFrame?.(frame);
    frame = lastTime = pointer = null;
    bearing = 0;
    clearTilt();
    for (const part of parts) {
      part.current = part.target = part.rest;
      part.velocity = 0;
      plate.style.removeProperty?.(part.property);
    }
    delete plate.dataset.plateTyping;
  }
  function follow({ clientX, clientY }) {
    const rect = plate.getBoundingClientRect?.();
    if (!rect?.width || !rect.height) return;
    const pivot = hub?.getBoundingClientRect?.();
    const bounds = pivot?.width && pivot.height ? pivot : rect;
    const dx = clientX - (bounds.left + bounds.width / 2);
    const dy = clientY - (bounds.top + bounds.height / 2);
    const x = Math.max(-1, Math.min(1, dx / (rect.width / 2)));
    const y = Math.max(-1, Math.min(1, dy / (rect.height / 2)));
    plate.style.setProperty('--plate-rx', (-2.5 * y).toFixed(2) + 'deg');
    plate.style.setProperty('--plate-ry', (2.5 * x).toFixed(2) + 'deg');
    if (kind === 'astrolabe') {
      if (dx === 0 && dy === 0) return;
      const angle = Math.atan2(dy, dx) * 180 / Math.PI + 90;
      // Unwrap successive bearings so the ring also moves continuously across north.
      bearing += shortestArc(bearing, angle);
      needle.target = bearing;
      ring.target = -0.18 * bearing;
    } else {
      head.target = 5 * y + 2 * x;
      wing.target = 4 - 2 * y + x;
    }
  }
  function schedule() {
    if (frame === null) frame = win.requestAnimationFrame(animate);
  }
  function paint(part) {
    plate.style.setProperty(part.property, part.current.toFixed(3) + 'deg');
  }
  function animate(time) {
    frame = null;
    if (!enabled()) return reset();
    if (pointer) {
      follow(pointer);
      pointer = null;
    }
    const elapsed = lastTime === null || !Number.isFinite(time) ? 16 : Math.max(1, time - lastTime);
    // Exact critically damped spring step. Keep angular velocity between pointer samples.
    const frequency = .022, decay = Math.exp(-frequency * elapsed);
    let moving = false;
    for (const part of parts) {
      const delta = part === needle ? shortestArc(part.current, part.target) : part.target - part.current;
      const impulse = (part.velocity - frequency * delta) * elapsed;
      const remaining = (delta - impulse) * decay;
      if (Math.abs(remaining) <= 0.15) {
        part.current += delta;
        part.velocity = 0;
      } else {
        part.current += delta - remaining;
        part.velocity = (part.velocity - frequency * impulse) * decay;
        moving = true;
      }
      paint(part);
    }
    lastTime = moving && Number.isFinite(time) ? time : null;
    if (moving) schedule();
  }
  function move(event) {
    if (!enabled()) return reset();
    if (event.pointerType === 'touch' || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    pointer = event;
    schedule();
  }
  function leave() {
    if (!enabled()) return reset();
    pointer = null;
    bearing = 0;
    clearTilt();
    for (const part of parts) part.target = part.rest;
    schedule();
  }
  function turn() {
    if (!enabled()) return reset();
    const part = kind === 'astrolabe' ? needle : wing;
    part.current += kind === 'astrolabe' ? 36 : 14;
    part.velocity = 0;
    paint(part);
    schedule();
  }
  function wake() {
    if (!enabled()) return reset();
    plate.dataset.plateTyping = 'true';
  }
  function rest() { delete plate.dataset.plateTyping; }
  function motionChanged() { if (!enabled()) reset(); }
  const observer = win.MutationObserver && new win.MutationObserver(motionChanged);
  if (observer) {
    for (let node = plate; node; node = node.parentElement ?? node.getRootNode?.()?.host) {
      observer.observe(node, { attributes: true, attributeFilter: ['data-motion'] });
    }
  }
  spread.addEventListener('pointermove', move);
  spread.addEventListener('pointerleave', leave);
  plate.addEventListener('click', turn);
  field?.addEventListener?.('focus', wake);
  field?.addEventListener?.('input', wake);
  field?.addEventListener?.('blur', rest);
  reduced?.addEventListener?.('change', motionChanged);
  return () => {
    observer?.disconnect();
    reset();
    spread.removeEventListener('pointermove', move);
    spread.removeEventListener('pointerleave', leave);
    plate.removeEventListener('click', turn);
    field?.removeEventListener?.('focus', wake);
    field?.removeEventListener?.('input', wake);
    field?.removeEventListener?.('blur', rest);
    reduced?.removeEventListener?.('change', motionChanged);
  };
}
