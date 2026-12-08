import { validLocalImage } from './local-image.js';

const key = 'xiaobai-mascot-skin';
const local = new WeakMap();
const poses = ['eating', 'happy', 'confused', 'panicked'];

function assetUrl(path) {
  const url = new URL(path, import.meta.url);
  url.search = new URL(import.meta.url).search;
  return url.href;
}

function portraits(id) {
  return Object.fromEntries(poses.map(pose => [pose, assetUrl(`./${id}-${pose}.png`)]));
}

function strips(id, framesByPose = {}) {
  return Object.fromEntries(poses.map(pose => [pose, {
    src: assetUrl(`./${id}-${pose}-strip.png`),
    frames: framesByPose[pose] ?? 2,
  }]));
}

export const MASCOT_SKINS = Object.freeze({
  xiaobai: {
    id: 'xiaobai',
    label: '小白 · 制图助手',
    shortLabel: '小白',
    images: portraits('xiaobai'),
    greeting: assetUrl('./xiaobai-look-strip.png'),
    carry: assetUrl('./xiaobai-carry-strip.png'),
    strips: strips('xiaobai', { happy: 4 }),
  },
  cat: { id: 'cat', label: '极其猫 · 异瞳猫娘', shortLabel: '极其猫', images: portraits('cat'), strips: strips('cat'),
    carry: assetUrl('./cat-carry-strip.png') },
  whale: { id: 'whale', label: '大肥鱼 · 经典鲸鱼娘', shortLabel: '大肥鱼', images: portraits('whale'),
    carry: assetUrl('./whale-carry-strip.png') },
  custom: { id: 'custom', label: '自定义 AI 娘', shortLabel: '自定义' },
  hidden: { id: 'hidden', label: '隐藏角落角色', shortLabel: '隐藏' },
});

function normalize(value) {
  return {
    skin: Object.hasOwn(MASCOT_SKINS, value?.skin) ? value.skin : 'xiaobai',
    customImage: validLocalImage(value?.customImage) ? value.customImage : '',
  };
}

export function resolveMascotSkin(id, customImage) {
  if (id === 'custom' && validLocalImage(customImage)) {
    return { ...MASCOT_SKINS.custom, images: Object.fromEntries(poses.map(pose => [pose, customImage])) };
  }
  return Object.hasOwn(MASCOT_SKINS, id) && MASCOT_SKINS[id].images ? MASCOT_SKINS[id] : MASCOT_SKINS.xiaobai;
}

export function readMascotPrefs(win = globalThis.window) {
  if (local.has(win)) return local.get(win);
  try { return normalize(JSON.parse(win.localStorage.getItem(key))); }
  catch { return normalize(null); }
}

export function saveMascotPrefs(change, win = globalThis.window) {
  const next = normalize({ ...readMascotPrefs(win), ...change });
  if (!win) return next;
  try { win.localStorage.setItem(key, JSON.stringify(next)); local.delete(win); }
  catch { local.set(win, next); }
  win.dispatchEvent(new CustomEvent('xiaobai:mascot-pref-changed', { detail: next }));
  return next;
}
