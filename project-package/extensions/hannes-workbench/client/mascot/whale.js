import { MASCOT_SKINS, readMascotPrefs, resolveMascotSkin, saveMascotPrefs } from './preferences.js';
import { readLocalImage } from './local-image.js';
export { MASCOT_SKINS, readMascotPrefs, resolveMascotSkin, saveMascotPrefs };

const expressions = {
  eating: ['未接入', '可以打开工作台查看当前项目。'],
  happy: ['已接入', '当前项目已连接。'],
  confused: ['请核对', '当前项目有需要核对的事项。'],
  panicked: ['连接异常', '当前连接有异常，可打开诊断。'],
};

const actions = {
  connect: '接入当前项目', open: '打开工作台', disconnect: '退出接入，返回对话',
  version: '查看版本', candidate: '查看待审候选', diagnostics: '查看诊断',
};

const scales = [0.75, 1, 1.25, 1.5];
const margin = 12;
const moduleUrl = new URL(import.meta.url);

function asset(name) {
  const url = new URL(name, moduleUrl);
  url.search = moduleUrl.search;
  return url.href;
}

export function deriveWhaleState(status = {}) {
  if (status.fault || status.pendingSyncTimedOut) return { state: 'panicked', issue: 'diagnostics' };
  if (!status.connected) return { state: 'eating', issue: null };
  if (status.state === 'panicked') return { state: 'panicked', issue: 'diagnostics' };
  if (status.drift || status.issue === 'version') return { state: 'confused', issue: 'version' };
  if (status.pendingReview || status.issue === 'candidate' || status.state === 'confused') {
    return { state: 'confused', issue: 'candidate' };
  }
  return { state: 'happy', issue: null };
}

const list = value => Array.isArray(value) ? value : [];

export function pendingWhaleSync(data, sessionId) {
  return list(data?.gaps).some(gap => gap?.status === 'pending_sync' && gap.escalated === true &&
    (sessionId === undefined || gap.sessionKey == null || gap.sessionKey === sessionId));
}

function differs(fixed, current) {
  return fixed?.revision_id && current?.revision_id && fixed.project_id === current.project_id &&
    fixed.object_type === current.object_type && fixed.object_id === current.object_id &&
    (fixed.revision_id !== current.revision_id || Boolean(fixed.digest && current.digest && fixed.digest !== current.digest));
}

function reviewPending(work, tasks) {
  if (work?.disposition !== 'open') return false;
  if (work.formalBinding?.phase === 'approval_pending') return true;
  const taskId = work.formalBinding?.taskRef?.object_id;
  return Boolean(taskId && tasks.some(task => task.id === taskId &&
    (task.activeDelivery?.approval ?? task.approval)?.state === 'pending'));
}

export function whaleWorkspaceStatus(data, sessionId) {
  if (!/^(0|[1-9][0-9]*)$/.test(String(data?.asOf ?? ''))) return {};
  const fact = { seq: data.asOf, pendingSyncTimedOut: pendingWhaleSync(data, sessionId ?? null) };
  const tasks = list(data.tasks);
  const projectReview = () => tasks.some(task => (task.activeDelivery?.approval ?? task.approval)?.state === 'pending');
  const projection = data.projectContinuity;
  if (projection?.schema !== 'project-continuity/1' || projection.asOf !== data.asOf ||
      projection.projectId !== data.projectId || projection.storeId !== data.storeId) {
    return { ...fact, pendingReview: projectReview() };
  }

  const works = list(projection.works);
  const modules = list(projection.businessModules);
  const work = sessionId ? works.find(row => list(row.boundSessions).some(binding => binding.sessionId === sessionId)) : null;
  const module = modules.find(row => row.id === work?.moduleId);
  const current = projection.requirement?.ref;
  const workDiffers = row => differs(row?.documentRefs?.projectRequirementRef ?? row?.basisRef, current);
  const moduleDiffers = row => differs(row?.requirementRef, current);
  const drift = list(projection.impacts).some(item => !item.decision && (
    !work || (item.kind === 'module' && item.id === work.moduleId) ||
    (['work', 'work-input'].includes(item.kind) && item.id === work.id)
  ));
  if (!work) return { ...fact,
    drift: drift || works.some(workDiffers) || modules.some(moduleDiffers),
    pendingReview: projectReview() || works.some(row => reviewPending(row, tasks)),
  };
  return { ...fact, module: module?.name ?? work.moduleId, workId: work.id,
    drift: Boolean(drift || workDiffers(work) || moduleDiffers(module)), pendingReview: reviewPending(work, tasks) };
}

function actionList(status, view) {
  return [
    view.issue,
    !status.connected && status.canConnect !== false && 'connect',
    status.canOpen !== false && (status.panelOpen || status.connected ? 'toggle' : 'open'),
    status.connected && status.canDisconnect !== false && 'disconnect',
  ].filter(Boolean);
}

function restorePreferences(win, key) {
  try {
    const saved = JSON.parse(win.localStorage.getItem(key));
    if (saved && scales.includes(saved.scale) && ['left', 'right'].includes(saved.side) &&
        Number.isFinite(saved.vertical) && saved.vertical >= 0 && saved.vertical <= 1) return saved;
  } catch { /* The control also works without storage. */ }
  return { scale: 1, side: 'right', vertical: 1 };
}

const clamp = (value, lower, upper) => Math.min(Math.max(lower, upper), Math.max(value, lower));

let mountCount = 0;

export function mountWhale(parent, { getStatus, onAction, onInspect, storageKey = 'xiaobai-whale', ...initial } = {}) {
  const doc = parent.ownerDocument;
  const win = doc.defaultView;
  const host = doc.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  const bubbleId = `kw-whale-panel-${++mountCount}`;
  const style = doc.createElement('link');
  style.rel = 'stylesheet';
  style.href = asset('./whale.css');
  root.append(style);
  const wrapper = doc.createElement('div');
  wrapper.hidden = true;
  wrapper.className = 'whale';
  wrapper.innerHTML = `
    <button type="button" class="whale-trigger" aria-controls="${bubbleId}" aria-expanded="false">
      <span class="whale-stage"><img alt="" draggable="false"><img class="whale-greeting" alt="" draggable="false"><img class="whale-carry" alt="" draggable="false"></span>
      <span class="whale-dot" aria-hidden="true"></span><span class="whale-count" aria-hidden="true" hidden></span>
    </button>
    <aside class="whale-toast" aria-label="工作台通知" hidden>
      <button type="button" class="whale-toast-jump"></button>
      <button type="button" data-action="dismiss-cue" aria-label="收起通知提示">×</button>
    </aside>
    <section id="${bubbleId}" class="whale-panel" aria-label="工作台助手" hidden>
      <header><strong></strong><span class="whale-state"></span></header>
      <p class="whale-message"></p>
      <ul class="whale-alerts" aria-label="待关注事项" hidden></ul>
      <dl class="whale-facts" hidden></dl>
      <div class="whale-actions"></div>
      <p class="whale-feedback" role="status" hidden></p>
      <details class="whale-settings">
        <summary>角色与摆放</summary>
        <div class="whale-setting-row"><span id="whale-skin-label">角色</span>
          <div class="whale-skins" role="group" aria-labelledby="whale-skin-label"></div>
        </div>
        <label class="whale-custom" hidden>本地图片（最多 512 KB）<input type="file" data-mascot-custom accept="image/png,image/webp,image/jpeg,image/svg+xml"></label>
        <div class="whale-setting-row">
          <span>大小</span><button type="button" data-scale="-1" aria-label="缩小角色">−</button>
          <output aria-live="polite"></output><button type="button" data-scale="1" aria-label="放大角色">+</button>
        </div>
        <div class="whale-setting-row"><span>贴边</span><button type="button" data-side="left">左侧</button><button type="button" data-side="right">右侧</button></div>
        <label class="whale-setting-row"><span>离底高度</span><input type="range" data-mascot-height min="0" max="100" step="1"></label>
      </details>
    </section>`;
  root.append(wrapper);
  parent.append(host);

  const trigger = root.querySelector('.whale-trigger');
  const image = root.querySelector('img');
  const greeting = root.querySelector('.whale-greeting');
  const carry = root.querySelector('.whale-carry');
  const panel = root.querySelector('.whale-panel');
  const stateLabel = root.querySelector('.whale-state');
  const heading = root.querySelector('header strong');
  const badge = root.querySelector('.whale-dot');
  const count = root.querySelector('.whale-count');
  const toast = root.querySelector('.whale-toast');
  const jump = root.querySelector('.whale-toast-jump');
  const alerts = root.querySelector('.whale-alerts');
  const skinButtons = root.querySelector('.whale-skins');
  for (const { id, shortLabel } of Object.values(MASCOT_SKINS)) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.dataset.mascotSkin = id;
    button.textContent = shortLabel;
    skinButtons.append(button);
  }
  const custom = root.querySelector('.whale-custom');
  const upload = root.querySelector('[data-mascot-custom]');
  const message = root.querySelector('.whale-message');
  const facts = root.querySelector('.whale-facts');
  const controls = root.querySelector('.whale-actions');
  const feedback = root.querySelector('.whale-feedback');
  const scaleOutput = root.querySelector('output');
  const scaleButtons = [...root.querySelectorAll('[data-scale]')];
  const sideButtons = [...root.querySelectorAll('[data-side]')];
  const heightInput = root.querySelector('[data-mascot-height]');
  const pref = restorePreferences(win, storageKey);
  let skinPref = readMascotPrefs(win);
  let skin = resolveMascotSkin(skinPref.skin, skinPref.customImage);
  let ready = false;
  const markReady = () => { ready = true; visibility(); };
  const listeners = new AbortController();
  const listen = (target, type, fn, options = {}) => target.addEventListener(type, fn, { ...options, signal: listeners.signal });
  let status = initial;
  let pinned = false;
  let hovered = false;
  let focused = false;
  let dismissed = false;
  let drag = null;
  let ignoreClick = false;
  let activeAction = null;
  let previousRows = '';
  let previousControls = '';
  let previousAlerts = '';
  let lastScope;
  const pulsedCues = new Set();
  const pulseTimers = new Map();
  let dock = null;
  let lookFrame = null;
  let pointerX, pointerY;
  const reducedMotion = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const resize = win.ResizeObserver ? new win.ResizeObserver(() => position()) : null;
  const composerSelector = '[data-composer-card]';
  let composers = [];
  let layoutFrame = null;

  // DSH mounts its actual editor and send controls together in this light-DOM card,
  // including when the workbench displays the card in a shadow slot.
  function syncComposers() {
    const next = Array.from(doc.querySelectorAll?.(composerSelector) ?? []);
    for (const card of composers) if (!next.includes(card)) resize?.unobserve(card);
    for (const card of next) if (!composers.includes(card)) resize?.observe(card);
    composers = next;
  }

  function schedulePosition() {
    if (!drag?.moving && layoutFrame === null) {
      layoutFrame = win.requestAnimationFrame(() => { layoutFrame = null; position(); });
    }
  }

  const observer = win.MutationObserver && new win.MutationObserver(records => {
    const hasComposer = node => node.matches?.(composerSelector) || node.querySelector?.(composerSelector);
    if (records.some(r => r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].some(hasComposer))) {
      syncComposers();
      schedulePosition();
    } else if (composers.length && records.some(r => r.type === 'attributes')) schedulePosition();
  });

  function save() {
    try { win.localStorage.setItem(storageKey, JSON.stringify(pref)); } catch { /* Storage can be disabled. */ }
  }

  function position() {
    positionAvatar();
    const heightPercent = String(Math.round((1 - pref.vertical) * 100));
    if (heightInput.getAttribute('aria-valuetext') !== heightPercent + '%') {
      heightInput.value = heightPercent;
      heightInput.setAttribute('aria-valuetext', heightPercent + '%');
    }
    if (scaleOutput.value !== `${Math.round(pref.scale * 100)}%`) scaleOutput.value = `${Math.round(pref.scale * 100)}%`;
    scaleButtons[0].disabled = pref.scale === scales[0];
    scaleButtons[1].disabled = pref.scale === scales.at(-1);
    for (const button of sideButtons) button.setAttribute('aria-pressed', String(button.dataset.side === pref.side));
  }

  function bounds() {
    return dock ? dock.getBoundingClientRect() : { left: 0, top: 0, width: win.innerWidth, height: win.innerHeight };
  }

  function positionAvatar() {
    const area = bounds();
    const { width, height } = area;
    const narrow = dock && width <= 520;
    const inset = dock ? (narrow ? 10 : 14) : margin;
    const baseSize = dock ? (narrow ? 50 : 62) : 80;
    const size = Math.max(0, Math.min(baseSize * pref.scale, width - 2 * inset, height - 2 * inset));
    const travel = Math.max(0, height - inset * 2 - size);
    let x = drag?.moving ? clamp(drag.left, inset, width - size - inset) :
      pref.side === 'left' ? inset : Math.max(inset, width - inset - size);
    let y = drag?.moving ? clamp(drag.top, inset, height - size - inset) : inset + pref.vertical * travel;
    const cards = drag?.moving ? [] : composers.map(card => card.getBoundingClientRect()).filter(rect =>
      rect.width && rect.height && rect.bottom > area.top && rect.top < area.top + height &&
      rect.right > area.left && rect.left < area.left + width);
    const intersectsColumn = (rect, left, right) => rect.left - area.left < right && rect.right - area.left > left;
    let hasRoom = true;
    if (cards.length) {
      hasRoom = false;
      // Preserve the requested side and height in storage. The edit surface may
      // move from the centre to the bottom after the first message, or disappear.
      for (const left of [x, width - size - x]) {
        const blocked = cards.filter(rect => intersectsColumn(rect, left, left + size));
        const tops = [y, ...blocked.flatMap(r => [r.top - area.top - size - 8, r.bottom - area.top + 8])];
        const available = tops.filter(top => top >= inset && top <= inset + travel && blocked.every(r =>
          top + size + 8 <= r.top - area.top || top >= r.bottom - area.top + 8));
        if (!available.length) continue;
        x = left;
        y = available.reduce((best, top) => Math.abs(top - y) < Math.abs(best - y) ? top : best);
        hasRoom = true;
        break;
      }
    }
    wrapper.toggleAttribute('data-no-room', !hasRoom);
    const side = x + size / 2 > width / 2 ? 'right' : 'left';
    const panelWidth = Math.min(328, width - 2 * inset);
    const panelLeft = side === 'right' ? x + size - panelWidth : x;
    const column = cards.filter(rect => intersectsColumn(rect, panelLeft, panelLeft + panelWidth));
    const above = Math.min(y - inset, ...column.filter(r => r.top < area.top + y).map(r => area.top + y - r.bottom));
    const below = Math.min(height - inset - y - size, ...column.filter(r => r.bottom > area.top + y + size).map(r => r.top - area.top - y - size));
    const up = above > below;
    wrapper.dataset.side = side;
    wrapper.dataset.up = String(up);
    wrapper.style.setProperty('--whale-size', `${size}px`);
    wrapper.style.setProperty('--whale-x', `${x}px`);
    wrapper.style.setProperty('--whale-y', `${y}px`);
    wrapper.style.setProperty('--whale-space', `${Math.max(0, (up ? above : below) - 10)}px`);
    wrapper.style.setProperty('--whale-inline-space', `${Math.max(0, width - size - 2 * inset - 8)}px`);
  }

  function visibility() {
    const enabled = skinPref.skin !== 'hidden' && !status.overlayOpen;
    wrapper.hidden = !ready || !enabled;
    if (wrapper.hidden || drag?.moving || status.motionOff) clearLook();
    const expanded = enabled && !drag?.moving && !dismissed && (pinned || (!dock && (hovered || focused)));
    const opened = expanded && panel.hidden;
    panel.hidden = !expanded;
    toast.hidden = !enabled || expanded || drag?.moving || !status.cue?.key;
    trigger.setAttribute('aria-expanded', String(expanded));
    if (opened && onInspect) {
      void Promise.resolve().then(() => {
        if (!listeners.signal.aborted) return onInspect();
      }).catch(() => {});
    }
  }

  function setFeedback(value) {
    feedback.hidden = !value;
    feedback.textContent = value || '';
  }

  function stopPulse(name) {
    clearTimeout(pulseTimers.get(name));
    pulseTimers.delete(name);
    delete wrapper.dataset[name];
  }

  function pulse(name, duration) {
    if (pulseTimers.has(name)) {
      stopPulse(name);
      // Commit the removed animation before restarting it on a rapid second input.
      void wrapper.offsetWidth;
    }
    wrapper.dataset[name] = 'true';
    pulseTimers.set(name, setTimeout(() => stopPulse(name), duration));
  }

  function notificationBadge(kind) {
    return kind === 'error' ? '▲' : kind === 'approval' ? '◇' : '◎';
  }

  function showNotifications(items) {
    count.hidden = !items.length;
    count.textContent = items.length > 99 ? '99+' : String(items.length);
    const rows = items.slice(0, 3).map(({key, kind, title, detail, actionLabel}) => [key, kind, title, detail, actionLabel]);
    const fingerprint = JSON.stringify(rows);
    if (fingerprint !== previousAlerts) {
      previousAlerts = fingerprint;
      const focusKey = alerts.contains(root.activeElement) ? root.activeElement.dataset.action : null;
      alerts.replaceChildren(...rows.map(([key, kind, title, detail, actionLabel]) => {
        const row = doc.createElement('li');
        const button = doc.createElement('button');
        const glyph = doc.createElement('b');
        const caption = doc.createElement('span');
        const more = doc.createElement('small');
        button.type = 'button';
        button.dataset.action = 'notification:' + key;
        glyph.dataset.kind = kind;
        glyph.setAttribute('aria-hidden', 'true');
        glyph.textContent = notificationBadge(kind);
        caption.textContent = title;
        more.textContent = [detail, actionLabel].filter(Boolean).join(' · ');
        caption.append(more);
        button.append(glyph, caption);
        row.append(button);
        return row;
      }));
      alerts.hidden = !rows.length;
      if (focusKey) ([...alerts.querySelectorAll('button')].find(button => button.dataset.action === focusKey) ?? trigger)
        .focus({ preventScroll: true });
    }
    if (status.cue?.key) {
      const { key, kind, title, detail, actionLabel } = status.cue;
      toast.dataset.kind = kind;
      jump.dataset.action = 'notification:' + key;
      jump.textContent = notificationBadge(kind) + ' ' + [title, detail].filter(Boolean).join(' · ');
      jump.title = [title, detail, actionLabel].filter(Boolean).join(' · ');
      jump.setAttribute('aria-label', [actionLabel || '查看通知', title, detail].filter(Boolean).join(' · '));
    }
  }

  function render() {
    const view = deriveWhaleState(status);
    const items = list(status.notifications).filter(item => typeof item?.key === 'string' && item.key);
    const error = items.some(item => item.kind === 'error');
    const approval = items.some(item => item.kind === 'approval');
    const pose = error ? 'panicked' : approval && view.state !== 'panicked' ? 'confused' : view.state;
    const [stateTitle, hint] = expressions[view.state];
    const title = view.state === 'panicked' ? stateTitle : error ? '工作报错' : approval ? '等待审批' : stateTitle;
    const scopeChanged = lastScope !== status.scope;
    if (scopeChanged) {
      setFeedback(null);
      stopPulse('cuePulse');
      pulsedCues.clear();
    }
    lastScope = status.scope;
    const cueKey = status.cue?.key;
    if (cueKey && !pulsedCues.has(cueKey)) {
      pulsedCues.add(cueKey);
      pulse('cuePulse', 650);
    }
    const strip = skin.strips?.[pose];
    const spriteSrc = strip?.src ?? skin.images[pose];
    const frames = strip?.frames ?? 1;
    wrapper.dataset.frames = String(frames);
    wrapper.style.setProperty('--whale-frames', String(frames));
    if (image.src !== spriteSrc) image.src = spriteSrc;
    wrapper.dataset.state = pose;
    const canGreet = Boolean(skin.greeting) && (pose === 'happy' || pose === 'eating');
    wrapper.toggleAttribute('data-can-greet', canGreet);
    if (canGreet && greeting.src !== skin.greeting) greeting.src = skin.greeting;
    const showApproval = approval && pose === 'confused';
    wrapper.toggleAttribute('data-approval', showApproval);
    wrapper.dataset.theme = ['dark', 'light'].includes(status.theme) ? status.theme : 'system';
    wrapper.dataset.motion = status.motionOff ? 'off' : 'on';
    if (status.motionOff) clearLook();
    prepareCarry();
    for (const name of ['bg', 'sheet', 'ink', 'muted', 'line', 'item', 'accent', 'green', 'amber', 'red']) {
      const key = '--desk-' + name;
      const color = status.palette?.[key];
      if (typeof color === 'string' && /^#[\da-f]{6}$/i.test(color)) wrapper.style.setProperty(key, color);
      else wrapper.style.removeProperty(key);
    }
    if (status.overlayOpen || skinPref.skin === 'hidden' || scopeChanged) { pinned = false; dismissed = true; }
    trigger.setAttribute('aria-label', `${skin.label} · ${status.preview ? '预览 · ' : ''}${title}${items.length ? ' · ' + items.length + ' 条通知' : ''}`);
    badge.textContent = showApproval ? '审' : { happy: '■', eating: '○', confused: '◇', panicked: '▲' }[pose];
    heading.textContent = skin.label;
    for (const button of skinButtons.children) {
      button.setAttribute('aria-pressed', String(button.dataset.mascotSkin === skinPref.skin));
    }
    custom.hidden = skinPref.skin !== 'custom';
    showNotifications(items);
    stateLabel.textContent = status.preview ? `演练 · ${title}` : title;
    message.textContent = status.message || hint;

    const rows = [
      ['连接', status.connection], ['项目', status.project], ['模块', status.module],
      ['读取水位', status.seq == null || status.seq === '' ? null : `#${status.seq}`],
    ].filter(([, value]) => value != null && value !== '');
    const rowsKey = JSON.stringify(rows);
    if (rowsKey !== previousRows) {
      previousRows = rowsKey;
      facts.replaceChildren(...rows.flatMap(([label, value]) => {
        const term = doc.createElement('dt');
        const detail = doc.createElement('dd');
        term.textContent = label;
        detail.textContent = value;
        return [term, detail];
      }));
      facts.hidden = rows.length === 0;
    }

    const actionKeys = actionList(status, view);
    const controlsKey = JSON.stringify([actionKeys, status.panelOpen, Boolean(status.preview), Boolean(onAction)]);
    if (controlsKey !== previousControls) {
      previousControls = controlsKey;
      const focusedAction = controls.contains(root.activeElement) ? root.activeElement.dataset.action : null;
      controls.replaceChildren(...(onAction ? actionKeys.map(action => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.dataset.action = action;
        button.textContent = action === 'toggle' ? (status.panelOpen ? '收起工作台' : '展开工作台') : actions[action];
        return button;
      }) : []));
      if (focusedAction) (controls.querySelector(`[data-action="${focusedAction}"]`) ?? trigger).focus({ preventScroll: true });
    }
    const busy = activeAction !== null && activeAction.scope === status.scope;
    for (const button of controls.children) button.setAttribute('aria-disabled', String(busy));
    visibility();
  }

  function update(next = getStatus?.() ?? status) {
    if (listeners.signal.aborted) return;
    status = next ?? {};
    render();
  }

  function dismiss(restoreFocus = false) {
    pinned = false;
    dismissed = true;
    if (restoreFocus) trigger.focus({ preventScroll: true });
    visibility();
  }

  function setDock(next = null) {
    if (listeners.signal.aborted || next === dock) return;
    const restoreFocus = Boolean(root.activeElement);
    if (drag && trigger.hasPointerCapture(drag.id)) trigger.releasePointerCapture(drag.id);
    drag = null;
    clearLook();
    ignoreClick = false;
    hovered = false;
    focused = false;
    wrapper.removeAttribute('data-dragging');
    if (dock) resize?.unobserve(dock);
    dock = next;
    host.toggleAttribute('data-whale-docked', Boolean(dock));
    (dock ?? parent).append(host);
    if (dock) resize?.observe(dock);
    position();
    dismiss(restoreFocus);
  }

  function clearLook() {
    if (lookFrame !== null) win.cancelAnimationFrame(lookFrame);
    lookFrame = null;
    delete wrapper.dataset.look;
  }

  function prepareCarry() {
    if (!drag || !skin.carry || status.motionOff || reducedMotion?.matches ||
        !['eating', 'happy'].includes(wrapper.dataset.state)) {
      wrapper.removeAttribute('data-carry-ready');
      return;
    }
    if (carry.src !== skin.carry) carry.src = skin.carry;
    wrapper.toggleAttribute('data-carry-ready', carry.complete && carry.naturalWidth > 0 && carry.currentSrc === skin.carry);
  }

  // React before the pointer reaches the button without enlarging its hit area.
  function facePointer() {
    lookFrame = null;
    const rect = trigger.getBoundingClientRect();
    const dx = pointerX - (rect.left + rect.width / 2);
    const dy = pointerY - (rect.top + rect.height / 2);
    if (Math.hypot(dx, dy) > rect.width / 2 + 36) {
      delete wrapper.dataset.look;
      return;
    }
    const inward = wrapper.dataset.side === 'left' ? 'right' : 'left';
    const direction = Math.abs(dx) < 5 ? wrapper.dataset.look ?? inward : dx < 0 ? 'left' : 'right';
    if (wrapper.dataset.look !== direction) wrapper.dataset.look = direction;
  }

  listen(doc, 'pointermove', event => {
    if (event.pointerType === 'touch' || drag || wrapper.hidden || status.motionOff || reducedMotion?.matches) return;
    pointerX = event.clientX;
    pointerY = event.clientY;
    if (lookFrame === null) lookFrame = win.requestAnimationFrame(facePointer);
  }, { passive: true, capture: true });
  listen(doc, 'pointerout', event => { if (!event.relatedTarget) clearLook(); });
  listen(win, 'blur', clearLook);
  if (reducedMotion) listen(reducedMotion, 'change', () => { clearLook(); prepareCarry(); });
  listen(carry, 'load', prepareCarry);
  listen(greeting, 'load', () => wrapper.setAttribute('data-greeting-ready', ''));
  listen(trigger, 'pointerenter', event => {
    if (event.pointerType === 'touch') return;
    hovered = true;
    dismissed = false;
    visibility();
  });
  listen(wrapper, 'pointerleave', () => { hovered = false; visibility(); });
  listen(wrapper, 'focusin', event => {
    if (toast.contains(event.target)) return;
    if (!focused) dismissed = false;
    focused = true;
    visibility();
  });
  listen(wrapper, 'focusout', event => {
    if (wrapper.contains(event.relatedTarget)) return;
    focused = false;
    if (event.relatedTarget) dismiss();
    else visibility();
  });
  listen(doc, 'pointerdown', event => { if (!event.composedPath().includes(host)) dismiss(); });
  listen(wrapper, 'keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) {
      event.preventDefault();
      event.stopPropagation();
      dismiss(root.activeElement !== trigger);
    }
  });

  function togglePanel() {
    pulse('hop', 280);
    if (pinned) dismiss();
    else { pinned = true; dismissed = false; visibility(); }
  }
  listen(trigger, 'click', event => {
    if (ignoreClick && event.detail !== 0) { ignoreClick = false; return; }
    ignoreClick = false;
    togglePanel();
  });
  listen(trigger, 'pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    clearLook();
    const rect = trigger.getBoundingClientRect();
    const origin = bounds();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left - origin.left, top: rect.top - origin.top,
      direction: wrapper.dataset.side === 'left' ? 'right' : 'left' };
    prepareCarry();
    ignoreClick = false;
    trigger.setPointerCapture(event.pointerId);
  });
  listen(trigger, 'pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    if (!drag.moving && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
    drag.moving = true;
    const dx = event.clientX - drag.x;
    if (dx !== 0) drag.direction = dx < 0 ? 'left' : 'right';
    drag.left += dx;
    drag.top += event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
    wrapper.setAttribute('data-dragging', drag.direction);
    position();
    visibility();
  });
  function endDrag(event) {
    if (drag?.id !== event.pointerId) return;
    const touchTap = event.type === 'pointerup' && event.pointerType === 'touch' && !drag.moving;
    if (drag.moving) {
      const { x, y, width, height } = trigger.getBoundingClientRect();
      if (event.type === 'pointerup') {
        const area = bounds();
        const inset = dock ? (area.width <= 520 ? 10 : 14) : margin;
        pref.side = x - area.left + width / 2 > area.width / 2 ? 'right' : 'left';
        pref.vertical = clamp((y - area.top - inset) / Math.max(1, area.height - height - inset * 2), 0, 1);
        save();
      }
      ignoreClick = true;
      dismiss();
    }
    drag = null;
    wrapper.removeAttribute('data-dragging');
    position();
    // Chromium can omit the compatibility click on the first tap after a drag.
    if (touchTap) {
      ignoreClick = true;
      trigger.focus({ preventScroll: true });
      togglePanel();
    } else visibility();
  }
  listen(trigger, 'pointerup', endDrag);
  listen(trigger, 'pointercancel', endDrag);
  listen(trigger, 'lostpointercapture', endDrag);

  listen(heightInput, 'change', () => {
    pref.vertical = 1 - clamp(Number(heightInput.value), 0, 100) / 100;
    save();
    position();
  });

  listen(wrapper, 'click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { action, side, scale } = button.dataset;
    if (side) { pref.side = side; save(); position(); }
    if (scale && !button.disabled) {
      pref.scale = scales[scales.indexOf(pref.scale) + Number(scale)];
      save();
      position();
      if (button.disabled) (scale === '1' ? scaleButtons[0] : scaleButtons[1]).focus({ preventScroll: true });
    }
    if (!action || (activeAction && activeAction.scope === status.scope) || !onAction) return;
    if (action.startsWith('notification:')) dismiss();
    const scope = status.scope;
    const operation = { scope };
    activeAction = operation;
    setFeedback('正在处理…');
    render();
    try {
      const result = await onAction(action);
      if (listeners.signal.aborted) return;
      update();
      if (scope === status.scope) setFeedback(typeof result === 'string' ? result : null);
    } catch (error) {
      if (listeners.signal.aborted) return;
      update();
      if (scope === status.scope) setFeedback(error?.message || '操作失败，请重试。');
    } finally {
      if (activeAction === operation) activeAction = null;
      if (!listeners.signal.aborted) render();
    }
  });
  let uploadRevision = 0;
  listen(panel, 'click', event => {
    const skin = event.target.closest('[data-mascot-skin]')?.dataset.mascotSkin;
    if (skin) saveMascotPrefs({ skin }, win);
  });
  listen(upload, 'change', async () => {
    const file = upload.files?.[0];
    if (!file) return;
    const revision = ++uploadRevision;
    try {
      const customImage = await readLocalImage(file);
      if (revision === uploadRevision && !listeners.signal.aborted) saveMascotPrefs({ skin: 'custom', customImage }, win);
    } catch (error) {
      if (revision === uploadRevision && !listeners.signal.aborted) setFeedback(error.message);
    } finally { if (revision === uploadRevision) upload.value = ''; }
  });
  listen(win, 'xiaobai:mascot-pref-changed', () => {
    uploadRevision++;
    upload.value = '';
    skinPref = readMascotPrefs(win);
    skin = resolveMascotSkin(skinPref.skin, skinPref.customImage);
    render();
  });
  listen(style, 'load', markReady, { once: true });
  listen(style, 'error', markReady, { once: true });
  if (style.sheet) markReady();
  listen(win, 'resize', position);
  syncComposers();
  observer?.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-content-phase'] });
  listen(win, 'scroll', () => { if (composers.length) schedulePosition(); }, { capture: true, passive: true });
  position();
  update();
  return {
    update, setDock, collapse: dismiss,
    destroy() {
      listeners.abort();
      clearLook();
      resize?.disconnect();
      observer?.disconnect();
      if (layoutFrame !== null) win.cancelAnimationFrame(layoutFrame);
      for (const name of pulseTimers.keys()) stopPulse(name);
      pulsedCues.clear();
      host.remove();
    },
  };
}
