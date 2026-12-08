// Shared chrome fragments for the module IDE surfaces: page heads, breadcrumb,
// version pairs, status chips, empty/loading states and the dynamic background
// mount. Every fragment is a plain HTML string so the workbench keeps a single
// render path and the host focus/announce helpers stay usable.
import { escape, list, joinClass, versionTag } from './format.js';

export const ICONS = {
  project: '<path d="M4 6h6l2 2h8v11H4z"/>',
  modules: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  conversations: '<path d="M4 5h16v10H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
  execution: '<path d="M4 5h6M4 12h6M4 19h6"/><circle cx="16" cy="5" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="16" cy="19" r="2"/><path d="M10 5h4M10 12h4M10 19h4"/>',
  versions: '<circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><path d="M8 6h7a3 3 0 0 1 0 6h-4a3 3 0 0 0 0 6h5"/>',
  learning: '<path d="M9 18h6M10 21h4"/><path d="M8 14a6 6 0 1 1 8 0c-.8.7-1 1.3-1 2H9c0-.7-.2-1.3-1-2z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="m5 12 4.5 4.5L19 7"/>',
  dot: '<circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.4"/><path d="M20 4v7h-7"/>',
  settings: '<path d="M4 6h4m4 0h8M4 12h9m4 0h3M4 18h2m4 0h10"/><circle cx="10" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="18" r="2"/>',
  drag: '<circle cx="9" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.4" fill="currentColor" stroke="none"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 14v6H4V6h6"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  play: '<path d="M8 5l11 7-11 7z"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
  flow: '<circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="18" r="2"/><path d="M7 6h10M6.5 8l4.5 8M17.5 8 13 16"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M8 5h4a4 4 0 0 1 4 4v1M8 19h4a4 4 0 0 0 4-4v-1"/>',
  ledger: '<path d="M5 4h9l5 5v11H5z"/><path d="M14 4v5h5"/><path d="M8 13h8M8 17h6"/>',
  warning: '<path d="M12 3 2 20h20z"/><path d="M12 9v5M12 17h.01"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>',
  quote: '<path d="M6 5h4v6H7c0 3 1 4 3 4v3c-4 0-6-2.5-6-6zM16 5h4v6h-3c0 3 1 4 3 4v3c-4 0-6-2.5-6-6z"/>',
};

export function icon(name, extra = '') {
  return `<svg class="ide-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" ${extra}>${ICONS[name] ?? ICONS.dot}</svg>`;
}

export function button(label, action, { kind = 'secondary', iconName = null, extra = '', labelAttr = null } = {}) {
  // The shared visual system names its button kinds primary/secondary/tertiary;
  // surfaces may keep using the shorter solid/ghost aliases.
  const visualKind = { solid: 'primary', primary: 'primary', secondary: 'secondary', ghost: 'tertiary', tertiary: 'tertiary' }[kind] ?? 'secondary';
  const aria = labelAttr ? ` aria-label="${escape(labelAttr)}"` : '';
  return `<button type="button" class="ide-btn" data-kind="${visualKind}" data-action="${escape(action)}"${aria} ${extra}>${iconName ? icon(iconName) : ''}<span>${label}</span></button>`;
}

export function actionButton(label, value, options = {}) {
  return button(label, 'module-ide:' + value, options);
}

export function chip(label, tone = 'muted', { title = '', iconName = null, extra = '' } = {}) {
  const visualTone = {
    ok: 'pass', pass: 'pass', verified: 'pass', good: 'pass', bad: 'fail', fail: 'fail', danger: 'fail', error: 'fail',
    warn: 'pending', pending: 'pending', stale: 'pending', active: 'info', info: 'info', muted: 'muted', idle: 'muted',
    review: 'review', adopted: 'adopted', unknown: 'unknown', blocked: 'blocked',
  }[tone] ?? 'muted';
  return `<span class="ide-chip" data-tone="${escape(visualTone)}"${title ? ` title="${escape(title)}"` : ''} ${extra}>${iconName ? icon(iconName) : ''}${escape(label)}</span>`;
}

export function breadcrumb(items, { label = '当前位置' } = {}) {
  const rows = list(items).filter(Boolean);
  return `<nav class="ide-breadcrumb" aria-label="${escape(label)}">${rows.map((item, index) => {
    const current = index === rows.length - 1;
    const text = escape(item.label);
    const body = item.action && !current
      ? `<button type="button" class="ide-crumb" data-action="${escape(item.action)}">${text}</button>`
      : `<span class="ide-crumb" ${current ? 'aria-current="page"' : ''}>${text}</span>`;
    return (index ? '<span class="ide-crumb-sep" aria-hidden="true">›</span>' : '') + body;
  }).join('')}</nav>`;
}

export function revisionPair({ fixed, current, action = null, changed = false, labels = ['工作固定', '项目现行'] } = {}) {
  const inner = `<span class="ide-revision-pair__cell ide-rev"><small>${escape(labels[0])}</small><b>${escape(fixed ?? '待核对')}</b></span>
    <span class="ide-revision-pair__slash ide-rev-sep" aria-hidden="true">/</span>
    <span class="ide-revision-pair__cell ide-revision-pair__cell--current ide-rev"><small>${escape(labels[1])}</small><b>${escape(current ?? '待核对')}</b></span>
    ${changed ? '<span class="ide-rev-alert" aria-label="两版不同"></span>' : ''}`;
  if (!action) return `<div class="ide-revision-pair" ${changed ? 'data-changed="true"' : ''}>${inner}</div>`;
  return `<button type="button" class="ide-revision-pair" data-action="${escape(action)}" ${changed ? 'data-changed="true"' : ''} title="对照两版依据">${inner}</button>`;
}

export function revisionTag(ref, { label = '依据', action = null } = {}) {
  if (!ref) return chip(label + '待核对', 'warn');
  const text = `${label} ${versionTag(ref)}`;
  if (!action) return chip(text, 'muted', { title: ref.digest ?? '' });
  return `<button type="button" class="ide-chip ide-chip-button" data-tone="muted" data-action="${escape(action)}">${escape(text)}</button>`;
}

export function statusChip(state, label = null) {
  return chip(label ?? state.label, state.tone);
}

export function pageHead({ title, lead = '', crumbs = [], revision = null, actions = [], chips = [], meta = null, eyebrow = null, tabIndex = -1 } = {}) {
  return `<header class="ide-page-head studio-page-head">
    <div class="ide-page-head__main ide-page-head-main">
      ${crumbs.length ? breadcrumb(crumbs) : ''}
      ${eyebrow ? `<p class="ide-overline ide-eyebrow">${escape(eyebrow)}</p>` : ''}
      <div class="ide-title-row">
        <h1 class="ide-page-title" tabindex="${tabIndex}">${escape(title)}</h1>
        ${revision ? revisionPair(revision) : ''}
      </div>
      ${lead ? `<p class="ide-lead">${escape(lead)}</p>` : ''}
      ${chips.length ? `<div class="ide-page-chips">${chips.map(item => typeof item === 'string' ? item : chip(item.label, item.tone ?? 'muted', item)).join('')}</div>` : ''}
    </div>
    <div class="ide-page-head__aside ide-page-head-side">
      ${meta ? `<div class="ide-page-meta">${meta}</div>` : ''}
      ${actions.length ? `<div class="ide-action-row ide-page-actions">${actions.join('')}</div>` : ''}
    </div>
  </header>`;
}

export function sectionHeader(title, { id = '', count = null, hint = '', actions = [], level = 2 } = {}) {
  const safeId = id ? ` id="${escape(id)}"` : '';
  return `<header class="ide-section-head">
    <div class="ide-section-title">
      <h${level}${safeId}>${escape(title)}</h${level}>
      ${count != null ? `<span class="ide-count">${escape(count)}</span>` : ''}
      ${hint ? `<span class="ide-section-hint">${escape(hint)}</span>` : ''}
    </div>
    ${actions.length ? `<div class="ide-section-actions">${actions.join('')}</div>` : ''}
  </header>`;
}

export function section(title, body, options = {}) {
  return `<section class="ide-section${options.className ? ' ' + options.className : ''}">${sectionHeader(title, options)}${body}</section>`;
}

export function emptyState(message, { hint = '', action = null, kind = 'empty' } = {}) {
  return `<div class="ide-empty" data-kind="${escape(kind)}">
    <p class="ide-empty__title ide-empty-message">${escape(message)}</p>
    ${hint ? `<p class="ide-empty__text ide-empty-hint">${escape(hint)}</p>` : ''}
    ${action ? `<div class="ide-empty__actions ide-empty-action">${action}</div>` : ''}
  </div>`;
}

export function loadingState(message = '正在读取项目记录…', { hint = '', entry = false } = {}) {
  return `<div class="ide-loading"${entry ? ' data-entry-loading' : ''} role="status" aria-atomic="true">
    <span class="ide-loading-track" aria-hidden="true"><i></i></span>
    <div><span>${escape(message)}</span>${hint ? `<small>${escape(hint)}</small>` : ''}</div>
    ${entry ? '<section class="ide-loading-blueprint" aria-hidden="true"><span></span><span></span><span></span></section>' : ''}
  </div>`;
}

export function unavailableState(message, { reason = '', action = null } = {}) {
  return `<div class="ide-unavailable" role="status">
    <div class="ide-unavailable-mark" aria-hidden="true">${icon('warning')}</div>
    <div><strong>${escape(message)}</strong>${reason ? `<p>${escape(reason)}</p>` : ''}</div>
    ${action ? `<div>${action}</div>` : ''}
  </div>`;
}

export function notice(message, { tone = 'info', action = null, dismiss = null } = {}) {
  return `<div class="ide-notice" data-tone="${escape(tone)}" role="${tone === 'bad' ? 'alert' : 'status'}">
    <span>${escape(message)}</span>${action ?? ''}${dismiss ?? ''}
  </div>`;
}

export function metaRow(entries) {
  return `<dl class="ide-meta-row">${entries.filter(Boolean).map(([key, value]) => `<div><dt>${escape(key)}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
}

export function countLabel(count, singular, plural = singular) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function objectTabs(tabs, currentKey, { arranging = false, closedTab = null } = {}) {
  if (!tabs.length && !closedTab) return '';
  const canArrange = tabs.length > 1;
  const actions = [
    canArrange ? actionButton(arranging ? '完成排序' : '调整顺序', 'ide:arrange-tabs', {
      kind: 'ghost', iconName: 'drag',
      extra: `aria-expanded="${arranging}" aria-controls="ide-open-object-list"`,
    }) : '',
    closedTab ? actionButton('撤销关闭', 'ide:undo-close-tab', {
      kind: 'ghost', iconName: 'back',
      labelAttr: `撤销关闭 ${closedTab.label || closedTab.id}`,
      extra: `title="${escape(closedTab.label || closedTab.id)}"`,
    }) : '',
  ].filter(Boolean);
  const kindNames = { work: '工作', module: '模块', conversation: '对话', document: '文档' };
  return `<nav class="ide-objectbar" aria-label="已打开的对象">
    <div id="ide-open-object-list" class="ide-object-tabs">${tabs.map((tab, index) => {
    const current = tab.key === currentKey;
    const label = tab.label || tab.id;
    const kind = kindNames[tab.kind];
    const detail = tab.detail || '归属待核对';
    const name = [label, kind, detail].join(' · ');
    const key = encodeURIComponent(tab.key);
    const moveButton = (direction, title, glyph, disabled) =>
      `<button type="button" class="ide-object-tab-move" data-action="module-ide:ide:move-tab:${direction}:${escape(key)}" title="${title}"
        aria-label="${title} ${escape(name)}" ${disabled ? 'disabled' : ''}>${icon(glyph)}</button>`;
    return `<div class="ide-object-tab" data-key="${escape(tab.key)}" ${canArrange ? 'draggable="true"' : ''} ${current ? 'data-current="true"' : ''}>
      <button type="button" class="ide-object-tab-main" data-action="module-ide:ide:open-tab:${escape(key)}" aria-label="${escape(name)}" title="${escape(name)}"
        ${current ? 'aria-current="page"' : ''} ${canArrange ? 'aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"' : ''}>
        <span class="ide-object-tab-label">${escape(label)}</span>
        <span class="ide-object-tab-meta"><span class="ide-object-tab-detail">${escape(kind + ' · ' + detail)}</span></span>
      </button>
      ${arranging && canArrange ? `<span class="ide-object-tab-order">
        ${moveButton('previous', '前移', 'back', index === 0)}
        ${moveButton('next', '后移', 'arrow', index === tabs.length - 1)}
      </span>` : ''}
      <button type="button" class="ide-object-tab-close" data-action="module-ide:ide:close-tab:${escape(key)}" aria-label="关闭 ${escape(name)}" title="关闭">${icon('close')}</button>
    </div>`;
    }).join('')}</div>
    ${actions.length ? `<div class="ide-objectbar-tools">${actions.join('')}</div>` : ''}
  </nav>`;
}

export function toolbar(items, { label = '筛选与视图' } = {}) {
  return `<div class="ide-toolbar" role="group" aria-label="${escape(label)}">${items.filter(Boolean).join('')}</div>`;
}

export function toggleButton(label, value, current, options = {}) {
  return button(label, 'module-ide:' + value, { ...options, kind: current ? 'solid' : 'ghost', extra: `aria-pressed="${Boolean(current)}"` });
}

export function kv(listEntries) {
  return `<dl class="ide-kv">${listEntries.filter(Boolean).map(([key, value]) => `<dt>${escape(key)}</dt><dd>${value}</dd>`).join('')}</dl>`;
}

export function exactRefBlock(ref, { label = '精确来源', fields = ['object_type', 'object_id', 'revision_id', 'digest'] } = {}) {
  if (!ref) return `<p class="ide-caption">${escape(label)}未提供。</p>`;
  const names = { object_type: '类型', object_id: '对象', revision_id: '版本', digest: '摘要', project_id: '项目' };
  return `<details class="ide-exact"><summary>${escape(label)}</summary><dl>${fields.map(field =>
    `<div><dt>${names[field] ?? field}</dt><dd><code>${escape(ref[field] ?? '未提供')}</code></dd></div>`).join('')}</dl></details>`;
}

export function citation(text, { source = '', action = null } = {}) {
  const body = `<q>${escape(text)}</q>${source ? `<cite>${escape(source)}</cite>` : ''}`;
  if (!action) return `<span class="ide-citation">${body}</span>`;
  return `<button type="button" class="ide-citation" data-action="${escape(action)}">${body}</button>`;
}

export function listRow({ title, detail = '', meta = '', actions = [], leading = '', tone = null, current = false, id = '' } = {}) {
  return `<article class="ide-row" ${id ? `id="${escape(id)}"` : ''} ${tone ? `data-tone="${escape(tone)}"` : ''} ${current ? 'aria-current="true" data-current="true"' : ''}>
    ${leading ? `<div class="ide-row__lead ide-row-leading">${leading}</div>` : ''}
    <div class="ide-row__main ide-row-main">
      <div class="ide-row__title ide-row-title">${title}</div>
      ${detail ? `<div class="ide-row__sub ide-row-detail">${detail}</div>` : ''}
      ${meta ? `<div class="ide-row__meta ide-row-meta">${meta}</div>` : ''}
    </div>
    ${actions.length ? `<div class="ide-row__aside ide-row-actions">${actions.join('')}</div>` : ''}
  </article>`;
}

export function fmt(value, fallback = '未提供') {
  return value == null || value === '' ? fallback : escape(value);
}

// Paint the static surface once and refresh it on theme or size changes.
export async function mountBackground(container) {
  if (!container || container.querySelector?.(':scope > .ide-dynamic-bg')) return null;
  try {
    const { createDynamicBackground } = await import('./background.js');
    const canvas = document.createElement('canvas');
    canvas.className = 'ide-dynamic-bg';
    canvas.setAttribute('aria-hidden', 'true');
    container.insertBefore(canvas, container.firstChild);
    return createDynamicBackground(canvas);
  } catch {
    return null;
  }
}

export function sketchBox(label, { tone = 'muted' } = {}) {
  return `<span class="ide-sketch" data-tone="${escape(tone)}">${escape(label)}</span>`;
}

export { joinClass };
