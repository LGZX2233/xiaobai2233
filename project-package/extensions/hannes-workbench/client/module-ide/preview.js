// Preview harness for the module IDE surfaces. It builds the same paper/indigo
// frame the installed workbench uses, feeds the deterministic design fixture
// through the production controller, and exposes a tiny event bridge so the
// surfaces can be operated in a browser. This file is not part of the product
// asset list.
import { createModuleIde } from './index.js';
import { createPreviewContext } from './preview-adapter.js';
import { mountWhale } from '../mascot/whale.js';

const params = new URLSearchParams(location.search);
const viewParam = params.get('view');
const themeParam = params.get('theme');
const motionParam = params.get('motion');
const densityParam = params.get('density');
const whaleScene = params.get('whale');

const SURFACES = [
  ['overview', '项目'], ['modules', '模块'], ['conversations', '对话'],
  ['execution', '执行'], ['project-versions', '版本'], ['project-skills','Skill'], ['project-errors','Error'],
];

const fixture = typeof window.createIdeFixture === 'function' ? window.createIdeFixture() : null;
if (!fixture) throw new Error('fixtures.js did not expose createIdeFixture()');

const viewHost = document.getElementById('view');
const app = document.getElementById('app');
const nativePreview = document.querySelector('.preview-native');

const dialog = document.getElementById('ide-dialog');
const dialogTitle = document.getElementById('ide-dialog-title');
const dialogBody = document.getElementById('ide-dialog-body');
const dialogFooter = document.getElementById('ide-dialog-footer');
const toastHost = document.getElementById('toast');

let currentView = SURFACES.some(([id]) => id === viewParam) ? viewParam : 'overview';
let toastTimer = null;
let applyHandler = null;
let panelOpen = whaleScene !== 'eating';
let attached = panelOpen;

function toast(message) {
  if (!message) return;
  toastHost.textContent = message;
  toastHost.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastHost.hidden = true; }, 3600);
}

function closeDialog() {
  applyHandler = null;
  if (dialog.open) dialog.close();
}

function openDialog(title, body, apply) {
  dialogTitle.textContent = title ?? '项目对话框';
  dialogBody.innerHTML = body ?? '';
  applyHandler = apply ?? null;
  dialogFooter.innerHTML = apply ? '<button type="button" class="ide-btn" data-kind="solid" data-ide-dialog-apply>确认</button>' : '';
  if (!dialog.open) dialog.showModal();
  return dialogBody.firstElementChild;
}

const ctx = createPreviewContext(fixture, {
  render: () => renderAll(),
  toast,
  dialog: openDialog,
  closeDialog,
  toggleTools: () => toast('预览没有旧版工具菜单；生产工作台保留「更多项目工具」。'),
  setMotion: enabled => {
    document.querySelector('.studio-product')?.setAttribute('data-motion', enabled ? 'on' : 'off');
  },
  navigate: view => setView(view, { record: false, fromIde: true }),
  openSession: sessionId => toast(`预览不打开真实宿主会话；目标会话 ${String(sessionId).slice(0, 12)}…`),
  createConversation: () => {
    toast('预览不创建真实宿主会话。');
    return null;
  },
});
ctx.toggleTheme = toggleTheme;
ctx.shell = document.body;
ctx.root = document;
ctx.container = document.documentElement;

const ide = createModuleIde(ctx);

function setPanelOpen(open) {
  panelOpen = open;
  app.hidden = !open;
  nativePreview.hidden = open;
  if (!open) closeDialog();
}

mountWhale(document.body, {
  storageKey: 'xiaobai-preview-module-whale',
  getStatus: () => ({
    connected: attached, panelOpen, preview: true,
    project: attached ? fixture.project.name : null,
    seq: attached ? fixture.project.asOf : null,
    drift: attached && whaleScene === 'confused',
    pendingReview: attached && whaleScene === 'candidate',
    fault: attached && whaleScene === 'panicked',
    connection: '本地示例', message: '此控制使用预览数据。',
  }),
  onAction(action) {
    if (action === 'disconnect') { attached = false; setPanelOpen(false); return; }
    if (action === 'toggle') { setPanelOpen(!panelOpen); return; }
    if (action === 'connect' || action === 'open') { attached = true; setPanelOpen(true); return; }
    setPanelOpen(true);
    setView({ version: 'project-versions', candidate: 'execution', diagnostics: 'project-errors' }[action]);
  },
});
setPanelOpen(panelOpen);

function renderAll() {
  document.querySelector('.studio-product')?.setAttribute('data-theme', document.documentElement.dataset.theme ?? 'light');
  document.querySelector('.studio-product')?.setAttribute('data-motion', document.documentElement.dataset.motion ?? 'on');
  const markup = ide.view(currentView);
  document.querySelector('.studio-product').dataset.motion = ide.state.motionOff ? 'off' : 'on';
  viewHost.innerHTML = markup ?? '<p class="ide-empty-message">此工作面在预览中不可用。</p>';
  const identity = document.querySelector('.preview-project-name');
  if (identity) identity.textContent = fixture.project.name;
  const watermark = document.querySelector('.preview-watermark');
  if (watermark) watermark.textContent = '当前数据快照 #' + fixture.project.asOf;
  try { ide.afterRender(); } catch (error) { toast('渲染后处理失败：' + error.message); }
}

function setView(view, { focus = true, fromIde = false } = {}) {
  if (!SURFACES.some(([id]) => id === view)) return;
  if (!fromIde) {
    ide.captureFocus?.();
    if (view === 'modules') ide.state.focus = { level: 'project' };
  }
  currentView = view;
  const url = new URL(location.href);
  url.searchParams.set('view', view);
  history.replaceState(null, '', url);
  renderAll();
  if (focus && !ide.didRestoreEditorFocus?.()) {
    viewHost.querySelector('.wsh-title, h1')?.focus({ preventScroll: true });
  }
}

function actionFrom(target) {
  const el = target.closest?.('[data-action]');
  if (!el) return false;
  const [action, ...rest] = el.dataset.action.split(':');
  const value = rest.join(':');
  if (action === 'module-ide') { void ide.act(value, el); return true; }
  if (action === 'navigate') { setView(value); return true; }
  if (action === 'theme') { toggleTheme(); return true; }
  if (action === 'motion') { toggleMotion(); return true; }
  return false;
}

function toggleTheme() {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('kw-studio-theme',root.dataset.theme); } catch {}
  document.querySelector('.studio-product')?.setAttribute('data-theme', root.dataset.theme);
  renderAll();
}

function toggleMotion() {
  const root = document.documentElement;
  root.dataset.motion = root.dataset.motion === 'off' ? 'on' : 'off';
  document.querySelector('.studio-product')?.setAttribute('data-motion', root.dataset.motion);
  ide.state.motionOff = root.dataset.motion === 'off';
  renderAll();
}

document.addEventListener('click', async event => {
  const confirm = event.target.closest?.('[data-ide-dialog-apply]');
  if (confirm) {
    const handler = applyHandler;
    if (!handler || confirm.getAttribute('aria-busy') === 'true') return;
    confirm.setAttribute('aria-busy', 'true');
    try {
      if (await handler(dialogBody) !== false && applyHandler === handler) closeDialog();
    } catch {
      toast('操作暂未完成，请核对当前记录后继续。');
    } finally {
      confirm.removeAttribute('aria-busy');
    }
    return;
  }
  if (event.target.closest?.('[data-ide-dialog-close]') || event.target === dialog) { closeDialog(); return; }
  actionFrom(event.target);
});
document.addEventListener('input', event => { ide.input(event); });
document.addEventListener('submit', event => {
  if (event.target.matches?.('[data-ide-form]')) { ide.submit(event); }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && dialog.open) { event.preventDefault(); closeDialog(); }
});

let initialTheme = themeParam;
try { initialTheme ??= localStorage.getItem('kw-studio-theme'); } catch {}
document.documentElement.dataset.theme = initialTheme === 'light' ? 'light' : 'dark';
document.documentElement.dataset.motion = motionParam === 'off' ? 'off' : 'on';
if (densityParam === 'compact') document.documentElement.dataset.density = 'compact';
if (motionParam === 'off') ide.state.motionOff = true;
renderAll();
window.__preview = {
  ide,
  fixture,
  ctx,
  surfaces: SURFACES,
  setView,
  render: renderAll,
  // Read-only handle for scripted verification of the controller state; the
  // preview harness never changes action semantics through it.
  get state() { return ide.state; },
  get view() { return currentView; },
  toast,
  ready: true,
};
