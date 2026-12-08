// Command palette for the Workbench Shadow DOM shell.
//
// Presentation-only: it jumps between already-existing views and toggles shell
// preferences. It never issues kernel queries or commands. The overlay lives on
// the shadow root (not inside the re-rendered shell) so it survives renders.
import { esc } from './ui/shell-html.js';

const KEY_LABEL = (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform ?? '')) ? '⌘K' : 'Ctrl K';
const isEditable = (node) => {
  const tag = node?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node?.isContentEditable === true;
};

export function createCommandPalette({ root, getSections, onSelect, onClose, isPreview = false, keyTarget = document, canOpen = () => true, canOpenFromShortcut = canOpen }) {
  const backdrop = document.createElement('div');
  backdrop.className = 'kw-palette-backdrop';
  backdrop.hidden = true;
  backdrop.innerHTML = `<section class="kw-palette" role="dialog" aria-modal="true" aria-label="命令面板">
    <div class="kw-palette-head">
      <span class="kw-palette-glyph" aria-hidden="true">⌘</span>
      <input class="kw-palette-input" type="text" role="combobox" aria-expanded="true" aria-controls="kw-palette-list" aria-autocomplete="list" placeholder="跳转视图、切换主题或密度…" autocomplete="off" spellcheck="false">
      <kbd class="kw-palette-kbd">ESC</kbd>
    </div>
    <div class="kw-palette-body" id="kw-palette-list" role="listbox" aria-label="命令结果"></div>
    <footer class="kw-palette-foot">
      <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
      <span><kbd>↵</kbd> 打开</span>
      <span><kbd>${KEY_LABEL}</kbd> 开关</span>
      <span class="kw-palette-meta">${isPreview ? '交互预览 · 示例数据' : '只读面板'}</span>
    </footer>
  </section>`;
  root.append(backdrop);
  const dialog = backdrop.querySelector('.kw-palette');
  const input = backdrop.querySelector('.kw-palette-input');
  const list = backdrop.querySelector('.kw-palette-body');
  let open = false;
  let items = [];
  let active = 0;
  let restoreFocus = null;
  let instance = 0;

  function sections() {
    return (getSections?.() ?? []).filter((section) => section.items.length);
  }

  function filterItems(query) {
    const needle = query.trim().toLowerCase();
    const all = [];
    for (const section of sections()) {
      const matched = needle
        ? section.items.filter((item) => `${item.label} ${item.hint ?? ''} ${item.id ?? ''}`.toLowerCase().includes(needle))
        : section.items;
      if (matched.length) all.push({ ...section, items: matched });
    }
    return all;
  }

  function visibleItems() {
    return items.flatMap((section) => section.items);
  }

  function paint() {
    const current = visibleItems();
    if (!current.length) {
      list.innerHTML = '<div class="kw-palette-empty"><strong>没有匹配的命令</strong><span>试试“主题”“看板”“记录”或视图名称。</span></div>';
      input.removeAttribute('aria-activedescendant');
      return;
    }
    if (active >= current.length) active = current.length - 1;
    let index = 0;
    list.innerHTML = items
      .map(
        (section) => `<div class="kw-palette-group" role="group" aria-label="${esc(section.title)}">
          <div class="kw-palette-group-title">${esc(section.title)}<span>${section.items.length}</span></div>
          ${section.items
            .map((item) => {
              const position = index++;
              const selected = position === active;
              return `<button type="button" class="kw-palette-item ${selected ? 'is-active' : ''}" role="option" id="kw-palette-item-${instance}-${position}" aria-selected="${selected}" data-palette-index="${position}">
                <span class="kw-palette-item-icon" aria-hidden="true">${item.icon ?? '→'}</span>
                <span class="kw-palette-item-copy"><strong>${esc(item.label)}</strong>${item.hint ? `<small>${esc(item.hint)}</small>` : ''}</span>
                <span class="kw-palette-item-kind">${esc(item.kind ?? '')}</span>
              </button>`;
            })
            .join('')}
        </div>`,
      )
      .join('');
    input.setAttribute('aria-activedescendant', `kw-palette-item-${instance}-${active}`);
    const activeEl = list.querySelector('.is-active');
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
  }

  function rerender() {
    items = filterItems(input.value);
    active = 0;
    paint();
  }

  function run(index) {
    const item = visibleItems()[index];
    if (!item) return;
    close({ restore: false });
    onSelect?.(item);
  }

  function openPalette(preset = '') {
    if (!canOpen()) return;
    if (open) return;
    open = true;
    instance += 1;
    restoreFocus = root.activeElement;
    input.value = preset;
    rerender();
    backdrop.hidden = false;
    dialog.classList.remove('is-open');
    requestAnimationFrame(() => dialog.classList.add('is-open'));
    const shell = root.querySelector('.product');
    if (shell) shell.setAttribute('inert', '');
    input.focus({ preventScroll: true });
  }

  function close({ restore = true } = {}) {
    if (!open) return;
    open = false;
    backdrop.hidden = true;
    dialog.classList.remove('is-open');
    const shell = root.querySelector('.product');
    if (shell) shell.removeAttribute('inert');
    if (restore && restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
    onClose?.();
  }

  function move(delta) {
    const total = visibleItems().length;
    if (!total) return;
    active = (active + delta + total) % total;
    paint();
  }

  input.addEventListener('input', rerender);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      run(active);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') {
      event.preventDefault();
    }
  });
  list.addEventListener('mousemove', (event) => {
    const target = event.target.closest('[data-palette-index]');
    if (!target) return;
    const index = Number(target.dataset.paletteIndex);
    if (index === active) return;
    active = index;
    paint();
  });
  list.addEventListener('click', (event) => {
    const target = event.target.closest('[data-palette-index]');
    if (!target) return;
    run(Number(target.dataset.paletteIndex));
  });
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) close();
  });

  const onKeydown = (event) => {
    if (event.isComposing) return;
    const command = event.key?.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey);
    if (command) {
      if (!open && !canOpenFromShortcut()) return;
      event.preventDefault();
      if (open) close();
      else openPalette();
      return;
    }
    if (event.key === '/' && !open && canOpen() && !isEditable(event.target) && !isEditable(root.activeElement)) {
      event.preventDefault();
      openPalette();
      return;
    }
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      close();
    }
  };
  keyTarget.addEventListener('keydown', onKeydown, true);

  return {
    open: openPalette,
    close,
    toggle: () => (open ? close() : openPalette()),
    isOpen: () => open,
    refresh: () => {
      if (!open) return;
      rerender();
    },
    dispose() {
      keyTarget.removeEventListener('keydown', onKeydown, true);
      backdrop.remove();
    },
  };
}
