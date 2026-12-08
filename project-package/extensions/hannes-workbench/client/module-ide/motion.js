/**
 * xiaobai · 模块 IDE —— 动效、入场与焦点辅助
 *
 * 无依赖 ESM。所有导出在 SSR（无 window/document）与旧浏览器下安全降级：
 *   - 没有 DOM        → 返回无操作函数 / 立即落终态；
 *   - 没有 rAF / IO   → 直接显示终态，不隐藏内容；
 *   - prefers-reduced-motion: reduce 或 [data-motion="off"] → 只落终态，不播动画。
 *
 * 动效预算（与 visual.css、visual-design.md 对齐）：
 *   页面切换 180ms 4px 轻移；列表错峰 30–40ms/项；短反馈 420–900ms。
 *   只动 transform / opacity / stroke-dashoffset，配合 60fps。
 *
 * 宿主约定：
 *   - enterView 默认把焦点放到 [data-ide-title]、其后 h1、其后 h2。
 *   - revealOnScroll 只给带 [data-armed] 的元素隐藏，JS 失效时内容仍可见。
 *   - flashEdge 读取 path 的 getTotalLength() 写入 --ide-edge-length，
 *     供 visual.css 的描线流光使用；非 SVG 元素退化为短暂高亮。
 */

export const MOTION_TIMING = Object.freeze({
  view: 170,
  reveal: 260,
  feedback: 170,
  edgeFlash: 160,
  numberRoll: 520,
});

const noop = () => {};

const hasDom = () =>
  typeof window !== 'undefined' && typeof document !== 'undefined';

function elementOf(value) {
  if (!value) return null;
  if (value.nodeType === 1) return value; // Element
  if (value.nodeType === 9) return value.documentElement; // Document
  if (value.current && value.current.nodeType === 1) return value.current; // React ref
  return null;
}

let reducedQuery = null;

function getReducedQuery() {
  if (!hasDom() || typeof window.matchMedia !== 'function') return null;
  if (!reducedQuery) {
    try {
      reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    } catch {
      reducedQuery = null;
    }
  }
  return reducedQuery;
}

/** 系统是否要求减弱动态效果。无 matchMedia 时视为否。 */
export function prefersReducedMotion() {
  const query = getReducedQuery();
  return Boolean(query && query.matches);
}

/**
 * 当前上下文是否可以播动效。
 * 条件：有 DOM、系统未要求减弱、root 自身或祖先上没有 [data-motion="off"]。
 * @param {Element|Document|null} [target]
 */
export function motionEnabled(target) {
  if (!hasDom()) return false;
  if (prefersReducedMotion()) return false;
  const element = elementOf(target) || document.body || document.documentElement;
  if (!element || typeof element.closest !== 'function') return true;
  try {
    if (element.closest('[data-motion="off"]')) return false;
  } catch {
    /* 极端环境忽略 */
  }
  const html = document.documentElement;
  if (html && html.getAttribute && html.getAttribute('data-motion') === 'off') {
    return false;
  }
  return true;
}

function safeFocus(element, options) {
  if (!element || typeof element.focus !== 'function') return false;
  try {
    element.focus(options);
  } catch {
    try {
      element.focus();
    } catch {
      return false;
    }
  }
  return true;
}

function requestFrame(callback) {
  if (hasDom() && typeof window.requestAnimationFrame === 'function') {
    return window.requestAnimationFrame(callback);
  }
  if (hasDom() && typeof window.setTimeout === 'function') {
    return window.setTimeout(() => callback(Date.now()), 16);
  }
  return 0;
}

function cancelFrame(id) {
  if (!id) return;
  if (hasDom() && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(id);
  } else if (hasDom() && typeof window.clearTimeout === 'function') {
    window.clearTimeout(id);
  }
}

function timingNow() {
  if (!hasDom()) return 0;
  if (window.performance && typeof window.performance.now === 'function') {
    return window.performance.now();
  }
  return Date.now();
}

function findTitle(host, selector) {
  if (!host || typeof host.querySelector !== 'function') return null;
  try {
    return host.querySelector(selector) || host.querySelector('h1') || host.querySelector('h2');
  } catch {
    return host.querySelector('h1');
  }
}

/**
 * 给新插入的“面”加入场：180ms 轻移（visual.css 的 .is-entering）。
 * 同时把焦点交给面标题，尊重 reduced-motion（直接落终态，焦点照常）。
 * 重复调用安全：先移除旧类再重触发。
 *
 * @param {Element|Document|null} target
 * @param {{duration?:number, focus?:boolean, className?:string, titleSelector?:string}} [options]
 * @returns {() => void} 清理函数
 */
export function enterView(target, options = {}) {
  const element = elementOf(target);
  if (!element) return noop;
  const {
    duration = MOTION_TIMING.view,
    focus = true,
    className = 'is-entering',
    titleSelector = '[data-ide-title], [data-focus-title]',
  } = options;

  let timer = 0;
  const cleanup = () => {
    element.classList.remove(className);
    element.removeEventListener('animationend', onAnimationEnd);
    if (timer) {
      if (hasDom()) window.clearTimeout(timer);
      timer = 0;
    }
  };
  const onAnimationEnd = (event) => {
    if (event.target === element) cleanup();
  };

  if (!motionEnabled(element)) {
    element.classList.remove(className);
  } else {
    element.classList.remove(className);
    // 强制一次样式计算，让同一元素重复入场也能重播。
    void element.offsetWidth;
    element.classList.add(className);
    if (typeof element.addEventListener === 'function') {
      element.addEventListener('animationend', onAnimationEnd);
    }
    if (hasDom() && typeof window.setTimeout === 'function') {
      timer = window.setTimeout(cleanup, duration + 240);
    }
  }

  if (focus) {
    const title = findTitle(element, titleSelector);
    if (title) {
      if (!title.hasAttribute('tabindex')) title.setAttribute('tabindex', '-1');
      requestFrame(() => safeFocus(title, { preventScroll: true }));
    }
  }
  return cleanup;
}

/**
 * 滚动进入视野时揭示一次。
 * 只在 JS 生效时给元素加 [data-armed]（CSS 才会先隐藏），减少动态或无 IO 时直接显示。
 *
 * @param {Element|Document|null} scope
 * @param {string} [selector]
 * @param {{rootMargin?:string, threshold?:number, className?:string, step?:number}} [options]
 * @returns {(() => void) & {revealAll: () => void}}
 */
export function revealOnScroll(scope, selector = '.ide-reveal', options = {}) {
  const host = elementOf(scope) || (hasDom() ? document : null);
  if (!host || typeof host.querySelectorAll !== 'function') {
    const empty = () => {};
    empty.revealAll = noop;
    return empty;
  }
  const {
    rootMargin = '0px 0px -6% 0px',
    threshold = 0.08,
    className = 'is-revealed',
    step = 30,
  } = options;

  const items = Array.from(host.querySelectorAll(selector));
  const reveal = (element) => {
    element.classList.add(className);
    element.removeAttribute('data-armed');
  };

  const cleanup = () => {
    if (observer) observer.disconnect();
    observer = null;
  };
  cleanup.revealAll = () => items.forEach(reveal);

  let observer = null;
  if (
    !motionEnabled(host) ||
    typeof window.IntersectionObserver !== 'function'
  ) {
    items.forEach(reveal);
    return cleanup;
  }

  items.forEach((element, index) => {
    if (element.classList.contains(className)) return;
    element.setAttribute('data-armed', '');
    if (!element.style.getPropertyValue('--stagger')) {
      element.style.setProperty('--stagger', String(Math.min(index, 14)));
      element.style.setProperty('--stagger-delay', `${Math.min(index, 14) * step}ms`);
    }
  });

  try {
    observer = new window.IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          reveal(entry.target);
          if (observer) observer.unobserve(entry.target);
        }
      },
      { root: null, rootMargin, threshold },
    );
    items.forEach((element) => {
      if (element.hasAttribute('data-armed')) observer.observe(element);
    });
  } catch {
    items.forEach(reveal);
  }
  return cleanup;
}

/** 数字滚动：读旧文本的前后缀，只对数字本体做 520ms 缓动。 */
export function animateNumber(target, value, options = {}) {
  const element = elementOf(target);
  const next = Number(value);
  if (!element) return noop;
  if (!Number.isFinite(next)) {
    element.textContent = String(value == null ? '' : value);
    return noop;
  }
  const {
    duration = MOTION_TIMING.numberRoll,
    decimals,
    prefix,
    suffix,
    from,
  } = options;
  const format = typeof options.format === 'function'
    ? options.format
    : (input) => {
        const digits = decimals == null
          ? (Number.isInteger(next) ? 0 : 1)
          : Math.max(0, Math.min(6, decimals));
        try {
          return new Intl.NumberFormat('zh-CN', {
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
          }).format(input);
        } catch {
          return input.toFixed(digits);
        }
      };

  const settle = () => {
    element.textContent = format(next);
    element.classList.remove('is-counting');
    element.removeAttribute('data-counting');
  };

  if (!motionEnabled(element) || duration <= 0) {
    settle();
    return noop;
  }

  const currentText = element.textContent == null ? '' : element.textContent;
  const match = currentText.match(/^([^0-9+\-]*)([-+]?[\d.,\s]*\d)(.*)$/);
  const startValue = from != null
    ? Number(from)
    : match
      ? Number(match[2].replace(/[,\s]/g, ''))
      : 0;
  const lead = prefix != null ? String(prefix) : match ? match[1] : '';
  const trail = suffix != null ? String(suffix) : match ? match[3] : '';
  const safeStart = Number.isFinite(startValue) ? startValue : 0;

  element.classList.add('is-counting');
  element.setAttribute('data-counting', '');
  const started = timingNow();
  let frameId = 0;

  const tick = (now) => {
    const progress = Math.min(1, Math.max(0, (now - started) / duration));
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = safeStart + (next - safeStart) * eased;
    element.textContent = lead + format(current) + trail;
    if (progress < 1) {
      frameId = requestFrame(tick);
    } else {
      settle();
    }
  };
  frameId = requestFrame(() => tick(timingNow()));
  return () => {
    cancelFrame(frameId);
    settle();
  };
}

/**
 * 边上流光反馈：SVG path 会描线；普通元素退化为 600ms 高亮类。
 * @returns {() => void} 提前清理
 */
export function flashEdge(target, options = {}) {
  const element = elementOf(target);
  if (!element) return noop;
  const {
    duration = MOTION_TIMING.edgeFlash,
    className = 'is-flashing',
    quietClassName = 'is-flashed',
  } = options;
  let length = 0;
  try {
    if (typeof element.getTotalLength === 'function') {
      length = element.getTotalLength() || 0;
    }
  } catch {
    length = 0;
  }
  if (length > 0) element.style.setProperty('--ide-edge-length', String(length));
  element.classList.remove(className, quietClassName);
  const animated = motionEnabled(element) && length > 0;
  element.classList.add(animated ? className : quietClassName);
  let timer = 0;
  if (hasDom() && typeof window.setTimeout === 'function') {
    timer = window.setTimeout(
      () => {
        element.classList.remove(className, quietClassName);
        element.removeEventListener('animationend', onAnimationEnd);
      },
      animated ? duration + 120 : 640,
    );
  }
  const onAnimationEnd = (event) => {
    if (event.target === element) {
      element.classList.remove(className);
      if (hasDom()) window.clearTimeout(timer);
    }
  };
  if (animated) element.addEventListener('animationend', onAnimationEnd);
  return () => {
    if (hasDom() && timer) window.clearTimeout(timer);
    element.classList.remove(className, quietClassName);
    element.removeEventListener('animationend', onAnimationEnd);
  };
}

/** 节点短脉冲：选中定位角闪一下，非动画环境退化为短高亮。 */
export function pulseNode(target, options = {}) {
  const element = elementOf(target);
  if (!element) return noop;
  const {
    duration = MOTION_TIMING.feedback,
    className = 'is-pulsing',
    quietClassName = 'is-pulsed',
  } = options;
  const animated = motionEnabled(element);
  element.classList.remove(className, quietClassName);
  element.classList.add(animated ? className : quietClassName);
  let timer = 0;
  if (hasDom() && typeof window.setTimeout === 'function') {
    timer = window.setTimeout(
      () => element.classList.remove(className, quietClassName),
      animated ? duration + 80 : 560,
    );
  }
  return () => {
    if (hasDom() && timer) window.clearTimeout(timer);
    element.classList.remove(className, quietClassName);
  };
}

/** 给一组元素写入 --stagger / --stagger-delay，配合 CSS 错峰入场。 */
export function stagger(scope, selector = '.ide-stagger > *', options = {}) {
  const host = elementOf(scope) || (hasDom() ? document : null);
  if (!host || typeof host.querySelectorAll !== 'function') return noop;
  const { step = 32, property = '--stagger', delayProperty = '--stagger-delay' } = options;
  const items = Array.from(host.querySelectorAll(selector));
  items.forEach((element, index) => {
    element.style.setProperty(property, String(index));
    element.style.setProperty(delayProperty, `${index * step}ms`);
  });
  return () => {
    items.forEach((element) => {
      element.style.removeProperty(property);
      element.style.removeProperty(delayProperty);
    });
  };
}

function cssEscape(value) {
  const text = String(value);
  if (hasDom() && typeof window.CSS === 'object' && typeof window.CSS.escape === 'function') {
    return window.CSS.escape(text);
  }
  return text.replace(/["\\#.[\]>+~:]/g, '\\$&');
}

/**
 * 记住触发点：返回 { target, selector, scroll, restore() }。
 * 宿主在打开详情前 captureFocus()，关闭后 restoreFocus(handle) 即可回到原触发点；
 * 原元素已移除时按 selector 找回，仍找不到则回落到 fallback。
 */
export function captureFocus(trigger) {
  const active =
    trigger == null
      ? hasDom()
        ? document.activeElement
        : null
      : elementOf(trigger);
  const target =
    active && active !== (hasDom() ? document.body : null) && typeof active.focus === 'function'
      ? active
      : null;
  let selector = '';
  if (target) {
    if (target.id) {
      selector = `#${cssEscape(target.id)}`;
    } else if (typeof target.getAttribute === 'function' && target.getAttribute('data-ide-focus')) {
      selector = `[data-ide-focus="${cssEscape(target.getAttribute('data-ide-focus'))}"]`;
    }
  }
  const scroll = hasDom()
    ? { x: window.scrollX || 0, y: window.scrollY || 0 }
    : { x: 0, y: 0 };
  return {
    target,
    selector,
    scroll,
    restore(options = {}) {
      const { preventScroll = true, fallback = null } = options;
      let candidate = null;
      if (selector && hasDom()) {
        try {
          candidate = document.querySelector(selector);
        } catch {
          candidate = null;
        }
      }
      if (!candidate && target && target.isConnected) candidate = target;
      if (!candidate && fallback) candidate = elementOf(fallback);
      if (!candidate) return null;
      return safeFocus(candidate, { preventScroll }) ? candidate : null;
    },
  };
}

/** captureFocus 的对称操作；handle 可以是 captureFocus 返回值或自定义 restore 函数。 */
export function restoreFocus(handle, options = {}) {
  if (!handle) return null;
  if (typeof handle === 'function') {
    const result = handle(options);
    return elementOf(result) || null;
  }
  if (typeof handle.restore === 'function') {
    return elementOf(handle.restore(options)) || null;
  }
  return null;
}

/** innerText 安全读取（打印/播报辅助）。 */
export function readText(target) {
  const element = elementOf(target);
  if (!element) return '';
  const text = element.innerText == null ? element.textContent : element.innerText;
  return String(text || '').trim();
}
