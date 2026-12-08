import { escape as e, encode, list, modulePathText, pendingHostTodo } from './format.js';
import { renderHonestGapRow } from './components.js';
import { cleanBusinessTitle, readBoundModuleConversationRows, readModuleConversationRows } from './vm.js';
import { renderSessionHandoff, renderConversationTools } from './conversations.js';
import { governanceLabels } from './governance.js';
import { renderModuleProposals } from './module-proposals.js';
import { renderActivationProposal } from './activation.js';
import { conversationScopeAttrs } from './execution.js';
import { icon } from './shell.js';
import { NATIVE_REPLY_LIMIT } from './native-conversation.js';
import { homeActionWritable, maintenanceArchitecture, maintenanceTitle, registeredProjectPage } from './home.js';
import { APPEARANCE_PRESETS } from './appearance-pack.js';
import { FIRST_SHEET_PLATES } from './first-sheet-plate.js';
import { MASCOT_SKINS, readMascotPrefs } from '../mascot/preferences.js';

export const ontologyViews = { versions: 'project-versions', skills: 'project-skills', errors: 'project-errors' };
const releaseProjectMenuClick = new WeakMap();
const button = (label, action, attrs = '') => `<button type="button" data-action="module-ide:ide:${e(action)}" ${attrs}>${e(label)}</button>`;
const nativeStateText = {
  unauthenticated:'宿主会话需要重新认证。',
  denied:'当前会话无查看权限。',
  missing:'宿主暂时无法提供这段原生记录。',
  'read-only':'当前连接无法使用这段会话的原生编辑器。',
  'already-open':'这段会话已在宿主对话区打开。',
  'scope-changed':'当前宿主连接已变化。',
};

export function deskScope(ui) {
  const { state, data } = ui;
  const governed = Object.values(ontologyViews).includes(state.surface);
  const workId = state.surface === 'project-versions' ? state.versionWorkId :
    state.focus.level === 'conversation' ? state.focus.workId : state.focus.level === 'work' ? state.focus.id : null;
  const work = state.surface !== 'overview' && workId ? data.workOf(workId) : null;
  const sceneModule = state.surface !== 'overview' && (work?.moduleId || (state.focus.level === 'conversation' && state.focus.moduleId) || (state.focus.level === 'module' && state.focus.id) || state.execModuleFilter);
  const moduleId = (governed ? state.lensModuleId : sceneModule) || null;
  return { governed, moduleId, module: data.moduleOf(moduleId), work: governed && work?.moduleId !== moduleId ? null : work };
}

export function deskSessions(ui, scene = deskScope(ui)) {
  const { data, ctx, state } = ui;
  if (scene.moduleId) {
    const rows = readModuleConversationRows(ui, scene.moduleId);
    const scoped = scene.work ? rows.filter(row => row.workId === scene.work.id) : rows;
    if (!ui.nativeEnabled && state?.surface === 'conversations' && state.selectedSessionId &&
        !scoped.some(row => row.sessionId === state.selectedSessionId)) {
      const native = data.availableNativeSessions?.().find(row => row.sessionId === state.selectedSessionId);
      if (native) return [...scoped, { ...native, title: native.displayTitle }];
    }
    return scoped;
  }
  const rows = data.sessionIndex().filter(item => item.sessionId === ctx.currentConversationId ||
    (!item.moduleIds.length && !item.works.length && !item.workIds.length));
  const known = new Map(rows.map(row => [row.sessionId, row]));
  for (const native of data.availableNativeSessions?.() ?? []) {
    if (known.has(native.sessionId)) continue;
    if (native.isCurrentHost || native.sessionId === state?.selectedSessionId ||
        (!native.boundModuleIds.length && !native.boundWorkIds.length)) {
      known.set(native.sessionId, { ...native, title: native.displayTitle });
    }
  }
  if (ctx.currentConversationId && !known.has(ctx.currentConversationId)) {
    known.set(ctx.currentConversationId, { sessionId:ctx.currentConversationId, title:'当前项目对话' });
  }
  return [...known.values()];
}

export function dockSession(ui, scene, sessions) {
  const slot = JSON.stringify([scene.moduleId, scene.work?.id ?? null]);
  if (ui.state.surface === 'conversations' && ui.state.selectedSessionId) {
    return sessions.find(row => row.sessionId === ui.state.selectedSessionId) ?? null;
  }
  const requested = ui.state.dockSelections.get(slot);
  return sessions.find(s => s.sessionId === requested) ?? sessions.find(s => !s.attemptId) ?? sessions[0] ?? null;
}

export function scopedDockSessions(ui, scene) {
  return scene.moduleId ? readBoundModuleConversationRows(ui, scene.moduleId, scene.work) : deskSessions(ui, scene);
}

export function defaultNativeSession(sessions) {
  const primary = sessions.filter(row => !row.attemptId);
  if (primary.length === 1) return primary[0];
  return sessions.length === 1 ? sessions[0] : null;
}

export function desktopDock(ui, scene = deskScope(ui)) {
  const { state } = ui;
  const conversation = state.surface === 'conversations' && state.focus.level === 'conversation';
  const module = state.surface === 'modules' && state.focus.level === 'module';
  if ((conversation || state.surface === 'overview' && state.focus.workspaceDiscussion) && state.focus.projectIntake) {
    if (!ui.nativeEnabled || !state.selectedSessionId || state.selectedSessionId !== state.focus.id) return null;
    const session = { sessionId: state.selectedSessionId, title: '项目对话' };
    return { sessions: [session], session, native: true, projectIntake: true };
  }
  if (ui.nativeEnabled && (conversation || module)) {
    const sessions = scopedDockSessions(ui, scene);
    const choice = state.dockSelections.get(JSON.stringify([scene.moduleId, scene.work?.id ?? null]));
    const session = conversation ? dockSession(ui, scene, sessions) :
      sessions.find(row => row.sessionId === choice);
    if (session || (!conversation && sessions.length)) return { sessions, session, native: true };
    return null;
  }
  if (module) {
    const sessions = scopedDockSessions(ui, scene);
    if (sessions.length) return { sessions, session: null, native: false };
  }
  if (conversation) {
    const sessions = deskSessions(ui, scene);
    const session = dockSession(ui, scene, sessions);
    if (session) return { sessions, session, native: false };
  }
  return null;
}

const attentionKinds = {
  approval: { label: '待审批', glyph: 'check' },
  error: { label: '执行错误', glyph: 'warning' },
  skill: { label: 'Skill 使用', glyph: 'learning' },
};

function attentionToggle({ available, items, open }) {
  if (!available) return '';
  const count = items.length;
  const label = `后台提醒${count ? `，${count} 项` : ''}`;
  return `<button type="button" class="desk-attention-toggle" data-action="module-ide:ide:attention-toggle" data-ide-attention-toggle data-ide-attention-control
    aria-label="${label}" title="${label}" aria-expanded="${open}" aria-controls="desk-attention-list">
    ${icon('bell')}${count ? `<span aria-hidden="true">${count > 99 ? '99+' : count}</span>` : ''}</button>`;
}

function attentionSource(item, modules) {
  if (!item.moduleId) return '';
  const source = modules.byId.get(item.moduleId);
  if (!source) return '源模块待核对';
  if (!modules.duplicates.has(source.name)) return cleanBusinessTitle(source.name, '未命名模块');
  return modulePathText(source, modules.byId).split(' › ').map(name => cleanBusinessTitle(name, '未命名模块')).join(' › ');
}

function attentionItem(item, modules, { cue = false, hidden = false } = {}) {
  const kind = attentionKinds[item.kind];
  const source = attentionSource(item, modules);
  const actionLabel = [item.actionLabel, item.title, source].filter(Boolean).join(' · ');
  const detail = [source, item.detail].filter(Boolean).join(' · ');
  const action = button(item.actionLabel, 'attention-open:' + encode(item.key), `class="desk-attention-open" data-ide-attention-open data-ide-attention-control aria-label="${e(actionLabel)}"`);
  return `${cue ? '<div' : '<li'} class="desk-attention-item${cue ? ' desk-attention-cue' : ''}" ${cue ? 'data-ide-attention-cue' : 'data-ide-attention-item'} data-kind="${e(item.kind)}" data-alert-key="${e(item.key)}"${hidden ? ' hidden' : ''}>
    <span class="desk-attention-glyph">${icon(kind.glyph)}</span>
    <div class="desk-attention-text">
      <div class="desk-attention-subject"><span class="desk-attention-kind">${kind.label}</span><strong${cue ? ` title="${e(item.title)}"` : ''}>${e(item.title)}</strong></div>
      ${detail ? `<p${cue ? ` title="${e(detail)}"` : ''}>${e(detail)}</p>` : ''}
    </div>
    ${action}${cue ? `<button type="button" class="desk-attention-dismiss" data-action="module-ide:ide:attention-dismiss" data-ide-attention-dismiss data-ide-attention-control aria-label="收起本次提醒" title="收起本次提醒">${icon('close')}</button>` : ''}
  ${cue ? '</div>' : '</li>'}`;
}

function attentionSurface({ available, items, cue, open }, data) {
  if (!available) return '';
  const modules = items.length ? data.moduleIndex() : null;
  return `<section id="desk-attention-list" class="desk-attention-list" aria-label="后台提醒" data-ide-attention-list${open ? '' : ' hidden'}>
    <h2>后台提醒</h2>
    ${items.length ? `<ul role="list">${items.map(item => attentionItem(item, modules)).join('')}</ul>` : '<p>当前没有后台提醒。</p>'}</section>
    ${cue ? attentionItem(cue, modules, { cue: true, hidden: open }) : ''}`;
}

export function captureProjectMenu(shell, active) {
  const menu = shell?.querySelector?.('[data-desk-project-menu]');
  if (!menu?.open) return null;
  const popover = menu.querySelector('.desk-project-popover');
  return { owner: popover.dataset.menuOwner, scrollTop: popover.scrollTop,
    focused: menu.contains(active), action: active?.dataset?.action };
}

export function restoreProjectMenu(shell, saved) {
  if (!saved) return;
  const menu = shell.querySelector('[data-desk-project-menu]');
  const popover = menu?.querySelector('.desk-project-popover');
  if (!popover || popover.dataset.menuOwner !== saved.owner || shell.querySelector('.dialog')) return;
  menu.open = true;
  if (saved.focused) {
    const choice = [...menu.querySelectorAll('button:not([disabled])')].find(button => button.dataset.action === saved.action);
    (choice ?? menu.querySelector('summary')).focus({ preventScroll: true });
  }
  popover.scrollTop = saved.scrollTop;
}

function renderProjectSwitcher(ui) {
  const projects = ui.ctx.switchProject ? list(ui.ctx.hostProjects).filter(project => project?.directory) : [];
  const currentDir = ui.ctx.hostProject?.directory ?? '';
  const hasPicker = Boolean(ui.ctx.openProjectPicker);
  const hasConn = Boolean(ui.ctx.showHostProjectConnection);
  if (!projects.length && !hasPicker && !hasConn) return '';
  if (!projects.length) {
    const action = hasPicker ? 'open-project-picker' : 'host-connection';
    const label = hasPicker ? '切换项目' : '项目连接';
    return `<button type="button" class="desk-project-trigger" data-action="module-ide:ide:${action}">${icon('project')}<span>${label}</span></button>`;
  }
  const items = projects.map(project => {
    const current = Boolean(currentDir && project.directory === currentDir);
    const label = cleanBusinessTitle(project.name || project.directory, '项目');
    return `<li><button type="button" class="desk-project-choice" data-action="module-ide:ide:switch-project:${encode(project.directory)}" title="${e(project.directory)}"${current ? ' aria-current="true" disabled' : ''}>
      <span class="desk-project-label"><strong>${e(label)}</strong><small>${e(project.directory)}</small></span>
      ${current ? `<span class="desk-project-current" aria-hidden="true">${icon('check')}当前</span>` : ''}
    </button></li>`;
  }).join('');
  const footer = [
    hasPicker ? button('全部项目列表', 'open-project-picker', 'class="desk-project-popover-util"') : '',
    hasConn ? button('管理宿主项目连接', 'host-connection', 'class="desk-project-popover-util"') : '',
  ].filter(Boolean).join('');
  const scope = ui.data.scope();
  const owner = JSON.stringify([currentDir, scope?.projectId ?? null, scope?.storeId ?? null]);
  return `<details class="desk-project-menu" data-desk-project-menu>
    <summary>${icon('project')}<span>切换项目</span></summary>
    <div class="desk-project-popover" data-menu-owner="${e(owner)}" role="group" aria-label="切换项目">
      <ul class="desk-project-popover-list" role="list">${items}</ul>
      ${footer ? `<div class="desk-project-popover-foot">${footer}</div>` : ''}
    </div></details>`;
}

export function renderDesktop(ui, markup) {
  const { state } = ui;
  const scene = deskScope(ui);
  const conversation = state.surface === 'conversations' && state.focus.level === 'conversation';
  const home = state.surface === 'overview';
  const registered = home && state.maintenanceDocument?.registered
    ? registeredProjectPage(ui, maintenanceArchitecture(ui.data)) : null;
  const dock = home ? null : desktopDock(ui, scene);
  const session = dock?.session;
  const moduleContinue = dock && !session && state.surface === 'modules';
  const modulePath = scene.module ? modulePathText(scene.module, ui.data.moduleIndex().byId).split(' › ').map(name => cleanBusinessTitle(name,'模块')).join(' › ') : '';
  const kind = Object.keys(ontologyViews).find(key => ontologyViews[key] === state.surface);
  const caption = registered ? (registered.selected.kind === 'registry' ? '依赖依据' : maintenanceTitle(registered.node)) :
    kind ? governanceLabels[kind] : conversation && !session ? '当前对话' : '';
  const actionableReview = scene.work?.disposition === 'open' && ui.ctx.canConfirmResult &&
    ui.data.workOutcome?.(scene.work)?.reviewable;
  let primary;
  if (home && ui.data.requirement() && ui.canDiscussProject) primary = ['项目对话', 'workspace-discussion'];
  else if (home && ui.data.requirement() && homeActionWritable(ui, 'publish-basis')) primary = ['手动修订需求', 'studio:basis'];
  else if (home && ui.data.requirement()) primary = ['查看项目需求','open-requirement'];
  else if (conversation && session) {
    if (dock.projectIntake) primary = null;
    else if (scene.work) primary = ['核对成果','focus-section:confirmation'];
    else primary = ['复制交接摘要','dock-copy'];
  } else if (!scene.governed && scene.moduleId) {
    primary = ui.ctx.canCreateWork ? ['新建工作','start-work:' + encode(scene.moduleId)] : ['查看模块信息','studio:edit-module:' + encode(scene.moduleId)];
  }
  const advances = primary && (['studio:basis', 'workspace-discussion'].includes(primary[1]) && Boolean(ui.data.requirement()) || primary[1] === 'focus-section:confirmation' && actionableReview ||
    primary[1].startsWith('start-work:'));
  const control = (name, glyph, action, attrs = '') => `<button type="button" data-action="module-ide:ide:${action}" aria-label="${name}" title="${name}" ${attrs}>${glyph}</button>`;
  const crumb = (text, action) => button(text, action);
  const attentionReturn = ui.ctx.hasAttentionReturn?.();
  const returnKind = state.sourceReturn && Object.keys(ontologyViews).find(kind => ontologyViews[kind] === state.sourceReturn.surface);
  const returnLabel = returnKind ? '← 返回' + governanceLabels[returnKind]
    : scene.governed && state.sceneOrigin?.returnControl?.region === '.desk-settings' ? '← 返回工作台设置'
    : scene.governed && state.sceneOrigin?.surface === 'overview' ? '← 返回项目主页' : '← 返回';
  const back = registered ? button('← 返回', 'maintenance-close', 'class="desk-return"')
    : attentionReturn ? '<button type="button" class="desk-return" data-action="nav-back" data-ide-attention-return>← 返回原页</button>'
    : ui.ctx.hasFinderReturn?.() && !scene.governed
    ? '<button type="button" class="desk-return" data-action="nav-back">← 返回查找前</button>'
    : conversation && !returnKind && ui.ctx.hasBranchConversationReturn?.()
    ? '<button type="button" class="desk-return" data-action="nav-back">← 返回原对话</button>'
    : (!scene.governed || state.sourceReturn?.returnControl?.region === '.desk-module-impact') &&
      !returnKind && ui.ctx.hasBusinessReturn?.()
    ? '<button type="button" class="desk-return" data-action="nav-back">← 返回</button>'
    : button(returnLabel,'desk-back','class="desk-return"');
  return `<header class="desk-bar"><div class="desk-location">
    ${home && !attentionReturn && !registered ? '' : back}
    <nav aria-label="当前位置">${crumb(cleanBusinessTitle(ui.identity(),'项目'), registered ? 'maintenance-overview' : 'surface:overview')}
    ${modulePath ? '<span class="desk-crumb"><i aria-hidden="true">›</i>' + crumb(modulePath, 'open-module:' + encode(scene.moduleId)) + '</span>' : ''}
    ${caption ? '<span class="desk-crumb"><i aria-hidden="true">›</i><strong aria-current="page">' + e(cleanBusinessTitle(caption,'当前对象')) + '</strong></span>' : ''}</nav>${renderProjectSwitcher(ui)}
    </div><div class="desk-controls">${primary ? button(primary[0],primary[1],advances ? 'class="desk-primary"' : 'class="desk-utility-action"') : ''}
    ${control('搜索（Ctrl / ⌘ K）', icon('search'), 'find', 'aria-keyshortcuts="Control+K Meta+K"')}${control('刷新当前视图', icon('refresh'), 'refresh')}${ui.attention ? attentionToggle(ui.attention) : ''}
    ${control('切换明暗主题', icon('sun'), 'theme')}${control('设置', icon('settings'), 'settings')}</div></header>
    ${ui.data.readState().stale ? '<div class="desk-read-notice" role="status">连接中断，正在显示上次读取的内容。' + button('重新加载','refresh') + '</div>' : ''}
    ${!conversation && !home ? renderActivationProposal(ui, 'toolbar') : ''}
    ${ui.attention ? attentionSurface(ui.attention, ui.data) : ''}
    <div class="desk-field" data-layout="${moduleContinue ? 'module-continue' : dock ? 'conversation' : scene.governed ? 'ontology' : 'scene'}"${dock ? ' data-ide-scroll="conversation"' : ''}>
    ${dock && !moduleContinue ? renderDock(ui, scene, dock) : ''}<div class="desk-scroll" data-ide-scroll="canvas">${markup}
      ${moduleContinue && dock.native ? `<div class="desk-module-picker">${renderDockSessionPicker(ui, dock.sessions, null, '在模块内打开原对话')}</div>` : ''}
      ${moduleContinue ? renderModuleContinue(ui, scene, dock.sessions, dock.native) : ''}</div></div>${state.settingsOpen ? settings(ui) : ''}`;
}

// Small drawings stay legible in the drawer even when the full plate is animated.
const settingGlyphs = {
  system: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M9 21h6m-3-4v4"/>',
  comfortable: '<rect x="4" y="4" width="16" height="5" rx="1"/><rect x="4" y="15" width="16" height="5" rx="1"/>',
  compact: '<path d="M4 5h16M4 10h16M4 15h16M4 20h16"/>',
  astrolabe: '<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="5.5" opacity=".5"/><path d="m16.5 5.5-3.2 8-5.8 4.9 3.2-8ZM12 1v3m0 16v3M1 12h3m16 0h3"/>',
  pelican: '<path d="m2 17 6-4q3-3 6 0l1-5q0-4.2 3.3-3.5L22 9l-5.4 1q4.4 4-1.6 7.8-4.5 3-10-.3Zm5-.6 6-1.8M11 19l-1 2m3-2-1 2"/><circle cx="17" cy="6.8" r=".5" fill="currentColor"/>',
  minimal: '<g transform="rotate(-24 12 12)"><rect x="2" y="8" width="20" height="8" rx="1"/><path d="M6 8v4m4-4v2.5m4-2.5v4m4-4v2.5"/></g>',
  custom: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-4 3 2 4-5 5 6"/>',
  hidden: '<path d="M3 3l18 18M9.6 5.7a11 11 0 0 1 2.4-.3c5.4 0 9 6.6 9 6.6a18 18 0 0 1-3 3.8M6.3 7.3A18 18 0 0 0 3 12s3.6 6.6 9 6.6c1.6 0 3.1-.5 4.4-1.2M10 10a2.8 2.8 0 0 0 4 4"/>',
};
function settingGlyph(name) {
  return settingGlyphs[name]
    ? `<svg class="ide-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${settingGlyphs[name]}</svg>`
    : icon(name);
}

function segmentedSetting(label, key, choices, current) {
  return `<section class="desk-setting-group"><h4 id="desk-pref-${key}">${label}</h4>
    <div class="desk-segmented" role="radiogroup" aria-labelledby="desk-pref-${key}">${choices.map(([value, name, glyph]) => {
      const active = value === current;
      return `<button type="button" role="radio" aria-checked="${active}" tabindex="${active ? 0 : -1}"
        data-action="module-ide:ide:appearance-choice:${key}:${value}">${settingGlyph(glyph)}<span>${name}</span></button>`;
    }).join('')}</div></section>`;
}

const plateNames = { astrolabe: '工程星盘', pelican: '线性鹈鹕', mascot: 'AI 娘欢迎卡', minimal: '极简标尺' };
const mascotNames = { xiaobai: '小白', cat: '极其猫', whale: '大肥鱼', custom: '自定义', hidden: '隐藏' };
const thumbnail = src => `<img src="${e(src)}" alt="" decoding="async">`;

function presetCard({ id, name, pack }, prefs) {
  const active = prefs.presetId === id || (prefs.presetId === undefined && !prefs.packName && id === 'default');
  const light = pack?.light ?? { background: '#f7f6f0', surface: '#fffef8', accent: '#00675d' };
  const dark = pack?.dark ?? { background: '#141b1b', surface: '#192221', accent: '#87d2be' };
  const pane = mode => `<span class="desk-preset-pane" data-mode="${mode}"><span class="desk-mini-header"></span><span class="desk-mini-body"><span class="desk-mini-pill"></span></span></span>`;
  return `<button type="button" data-appearance-preset="${id}" data-action="module-ide:ide:appearance-preset:${id}" aria-pressed="${active}">
    <span class="desk-preset-preview" aria-hidden="true" style="--swatch-light:${light.background};--swatch-dark:${dark.background};--swatch-light-sheet:${light.surface};--swatch-dark-sheet:${dark.surface};--swatch-accent:${light.accent};--swatch-dark-accent:${dark.accent}">${pane('light')}${pane('dark')}</span>
    <span class="desk-preset-caption"><span>${e(name)}</span><span class="desk-choice-check" aria-hidden="true">${icon('check')}</span></span></button>`;
}

function settings(ui) {
  const profile = ui.state.profile;
  const claims = list(profile?.claims).filter(claim => claim.kind === 'knowledge_state');
  const reasonCode = profile?.code === 'PERMISSION_DENIED' || profile?.status === 'denied' ? '权限不足'
    : profile?.status === 'unavailable' ? '暂未接入'
    : profile?.status === 'error' ? '读取失败'
    : profile?.schema ? '未登记' : '暂未同步';
  const reason = (profile?.status === 'error' || profile?.status === 'unavailable' || profile?.status === 'denied')
    ? (profile?.message || profile?.reason || '学习画像暂不可读，请核对当前项目连接与权限。')
    : '项目中登记的熟悉主题会显示在这里。';
  const gap = renderHonestGapRow({ fact: '尚无可读的主题熟悉度记录', reasonCode, reason, actionLabel: '核对连接', action: 'module-ide:ide:host-connection' });
  const prefs = ui.ctx.appearance?.();
  const personal = ui.personal.get();
  const mascot = readMascotPrefs(ui.ctx.shell?.ownerDocument?.defaultView);
  const imageTypes = 'image/png,image/webp,image/jpeg,image/svg+xml';
  return `<aside class="desk-settings" role="dialog" aria-label="工作台设置" data-ide-scroll="settings"><header><h2>工作台设置</h2>${button('×', 'settings', 'aria-label="关闭设置"')}</header>
    ${prefs ? `<h3>阅读外观</h3><div class="desk-reading-preferences">
      ${segmentedSetting('主题', 'theme', [['system','跟随系统','system'],['light','浅色','sun'],['dark','深色','moon']], prefs.theme ?? 'system')}
      ${segmentedSetting('列表密度', 'density', [['comfortable','舒适','comfortable'],['compact','紧凑','compact']], prefs.density ?? 'comfortable')}
      <section class="desk-setting-group"><h4 id="desk-plate-heading">首屏展示模块</h4>
        <div class="desk-plate-grid" role="group" aria-labelledby="desk-plate-heading">${Object.values(FIRST_SHEET_PLATES).map(({ id }) =>
          `<button type="button" data-desk-plate-choice="${id}" data-action="module-ide:ide:plate-choice:${id}" aria-pressed="${personal.firstSheetPlate === id}">
            <span class="desk-plate-thumb" aria-hidden="true">${id === 'mascot' ? thumbnail(MASCOT_SKINS.xiaobai.images.happy) : settingGlyph(id)}</span><span>${plateNames[id]}</span></button>`).join('')}</div>
      <div class="desk-image-choice" data-desk-plate-controls${personal.firstSheetPlate === 'mascot' ? '' : ' hidden'}>
        <label>欢迎卡图片（最多 512 KB）<input type="file" data-desk-plate-image accept="${imageTypes}"></label>
        ${button('恢复角色立绘', 'plate-image-clear', 'data-plate-clear' + (personal.firstSheetCustomImage ? '' : ' hidden'))}</div></section>
      <section class="desk-setting-group"><h4 id="desk-mascot-heading">伴侣与通知</h4>
        <div class="desk-mascot-grid" role="group" aria-labelledby="desk-mascot-heading">${Object.values(MASCOT_SKINS).map(({ id, images }) =>
          `<button type="button" data-mascot-skin-choice="${id}" data-action="module-ide:ide:mascot-skin-choice:${id}" aria-pressed="${mascot.skin === id}">
            <span class="desk-avatar-thumb" aria-hidden="true">${images ? thumbnail(images.happy) : settingGlyph(id)}</span><span>${mascotNames[id]}</span></button>`).join('')}</div>
        <div class="desk-image-choice" data-desk-mascot-controls${mascot.skin === 'custom' ? '' : ' hidden'}>
          <label>角色图片（最多 512 KB）<input type="file" data-mascot-custom accept="${imageTypes}"></label></div></section>
      <section class="desk-setting-group"><h4 id="desk-preset-heading">主题配色预设</h4><div class="desk-preset-grid" role="group" aria-labelledby="desk-preset-heading">
        ${APPEARANCE_PRESETS.map(preset => presetCard(preset, prefs)).join('')}</div></section></div>
      ${ui.ctx.openAppearanceImport ? `<p>个人外观 · <strong data-personal-pack-name>${e(prefs.packName || '内置外观')}</strong></p>
      <small>自定义配置文件</small><div class="desk-tools">${button('导入个人外观', 'appearance-import')}${button('恢复内置外观', 'appearance-reset', 'data-personal-pack-reset')}</div>` : ''}` : ''}
    <h3>已确认的学习记录</h3>${claims.length ? claims.map(row => '<p><strong>' + e(row.topic) + '</strong> ' + e(row.statement) + '</p>').join('') : gap}
    ${ui.data.scope?.() ? `<h3>项目记录</h3><nav class="desk-tools" aria-label="项目记录">${Object.entries(governanceLabels).map(([kind, label]) => button(label, 'ontology:' + kind)).join('')}</nav>` : ''}
    <h3>项目工具</h3><div class="desk-tools">${button('查找对象', 'find')}${ui.hasProjectImport?.() ? button('工程导入与资料', 'project-import') : ''}${ui.ctx.openProjectPicker ? button('切换项目', 'open-project-picker') : ''}${ui.ctx.showHostProjectConnection ? button('管理宿主项目连接', 'host-connection') : ''}${button('重新读取', 'refresh')}${button(ui.state.motionOff ? '开启动效' : '暂停动效','motion')}${button('更多项目工具','legacy-menu')}${ui.ctx.openGeneralWorkbench ? button('打开通用工作台','general-workbench') : ''}</div></aside>`;
}

export function renderHomeProjectDiscussion(ui) {
  if (ui.state.surface !== 'overview') return '';
  if (!ui.state.focus.workspaceDiscussion) {
    if (ui.homeDiscussionStatus === 'opening') return '<p role="status">正在打开这个项目的原生对话…</p>';
    if (ui.homeDiscussionStatus === 'failed') return '<p role="status">暂时无法打开这个项目的原生对话。</p>' +
      button('重新打开项目对话', 'workspace-discussion');
    return '';
  }
  const scene = deskScope(ui);
  const dock = desktopDock(ui, scene);
  return dock?.projectIntake ? renderDock(ui, scene, dock) : '';
}

function renderDock(ui, scene, { sessions, session, native, projectIntake }) {
  const id = session?.sessionId;
  const projectDiscussion = projectIntake && ui.nativeProjectPanel;
  const embedded = native && ui.nativeEmbedded;
  const historyPage = ui.state.dialoguePage;
  const unique = new Map();
  if (id) {
    for (const turn of [...(ui.data.latestTurns().get(id) ?? []), ...list(historyPage?.items).filter(turn => turn.sessionId === id)]) {
      const key = turn.endSeq ?? turn.turn;
      unique.set(key, {...unique.get(key), ...turn});
    }
  }
  const turns = [...unique.values()];
  const draft = ui.personal.draft('dock');
  const latest = turns.slice().sort((a, b) => Number(a.turn ?? 0) - Number(b.turn ?? 0));
  const refs = [];
  const reference = (ref, title) => {
    if (!ref || !(ref.object_id || ref.id)) return '';
    refs.push(ref);
    return button(cleanBusinessTitle(title,'查看引用'), 'dock-ref:' + (refs.length - 1), 'class="desk-ref"');
  };
  const history = latest.map(turn => {
    const question = turn.request?.text || turn.requestText;
    const answer = turn.answerText || turn.answer?.text;
    return `<article data-history-turn="${e(turn.turn ?? '')}"><small>第 ${e(turn.turn ?? '—')} 回合</small>${question ? '<p><b>提问</b>' + e(question) + '</p>' : ''}${answer ? '<p><b>回复</b>' + e(answer) + '</p>' : ''}${list(turn.quotes).map(q => '<p><b>引用</b>' + e(q.text) + ' ' + reference(q.ref, q.kind || '定位引用') + '</p>').join('')}${list(turn.references).map(r => reference(r.ref ?? r,r.label)).join('')}</article>`;
  }).join('');
  ui.state.dockRefs = refs;
  const title = cleanBusinessTitle(session?.displayTitle || session?.title || session?.name, scene.moduleId ? '模块对话' : '项目对话');
  const heading = ui.state.surface === 'conversations' ? 'h1' : 'h2';
  const toolsMenu = id ? `<details class="desk-tool-menu"${ui.personal.objectState('conversation:' + id).focusKey === 'session-label:' + id ? ' open' : ''}>
        <summary aria-label="对话工具" title="对话工具"><span aria-hidden="true">···</span></summary>
        ${renderConversationTools(ui, {...scene, session})}
      </details>` : '';
  const isDirectHost = Boolean(id && id === ui.ctx.currentConversationId);
  const canReveal = Boolean(!embedded && id && (isDirectHost || !native) &&
    (ui.ctx.host?.revealConversation || ui.ctx.showHostConversation || ui.ctx.host?.openSession));
  const canRetryEmbed = native && !embedded && id && !isDirectHost && typeof ui.ctx.nativeConversation?.mount === 'function';
  const embedError = ['already-open', 'denied', 'error'].includes(ui.nativeEmbedStatus);
  const bridgeStatus = isDirectHost
    ? '已直连当前原生对话 · 在原对话输入后可随时同步回合'
    : '已接入原生对话';
  const activityLabels = {
    running: '运行中',
    waiting: '等待输入',
    approval: '等待审批',
    question: '等待回答',
    'plan-review': '等待审阅方案',
  };
  const activityPill = ui.ctx.hostActivity && (!native || isDirectHost)
    ? `<span class="desk-host-activity" data-host-activity="${e(ui.ctx.hostActivity)}">${e(activityLabels[ui.ctx.hostActivity] ?? ui.ctx.hostActivity)}</span>`
    : '';
  const openNativeBtn = !native && id && ui.ctx.host?.openSession
    ? button('直达原生对话输入', 'native-session:' + encode(id), 'class="desk-native-go"')
    : '';
  const attachBtn = scene.work?.disposition === 'open' && ui.capability('attach-work-source')
    ? button('关联回合到本工作', 'studio:attach:' + encode(scene.work.id), 'class="desk-native-attach"')
    : '';
  const drawerOpen = Boolean(draft || (id && ui.personal.objectState('conversation:' + id).focusKey === 'dock-editor'));
  const requestedTurn = Boolean(id && ui.state.sourceTurn?.sessionId === id);
  const receipts = native && (history || requestedTurn) ? `<details class="desk-observed-turns"${requestedTurn ? ' open' : ''}>
    <summary>已登记回合</summary>
    ${history || '<p>尚未找到这条回合记录。</p>'}
    ${requestedTurn || historyPage?.nextCursor || historyPage?.status === 'error'
      ? button(historyPage?.status === 'error' ? '重读回合记录' : '读取较早回合', 'dock-older') : ''}
    ${historyPage?.status === 'error' ? '<p role="status">' + e(historyPage.error) + '</p>' : ''}</details>` : '';
  return `<section class="desk-dock desk-transcript" role="region" aria-label="对话记录与续写" data-session="${e(id)}"${native ? ' data-native-dock' : ''}${projectIntake ? ' data-project-talk' : ''}>
    <header data-desk-reading-region><div><${heading} tabindex="-1" data-desk-reading-target="transcript">${e(title)}</${heading}>
      ${id && !ui.state.focus.workspaceDiscussion ? '<button type="button" class="desk-reading-jump" data-desk-reading-jump="context">查看工作上下文 <span aria-hidden="true">↓</span></button>' : ''}</div>
      ${toolsMenu}</header>
    ${projectDiscussion ? '' : `<div class="desk-sessionbar">${!projectIntake && sessions.length ? renderDockSessionPicker(ui, sessions, id) : ''}
      ${button('+ 接入原生对话', 'pick-native-session:' + encode(scene.work?.id ?? ''), 'class="desk-session-pick"')}
      ${canReveal ? button('同框展开原对话', 'dock-reveal-native:' + encode(id), 'class="desk-session-reveal"') : ''}
      ${canRetryEmbed ? button('重试原生直嵌', 'native-embed-retry', ui.nativeEmbedFor?.(id) ? '' : 'disabled') : ''}
      ${native && !embedded && ui.canCreateIndependent && !scene.moduleId ? button('新建独立原生对话', 'native-new-project') : ''}
      ${embedded && (ui.ctx.nativeConversation?.presentation !== 'embedded' || ui.nativeEmbedStatus === 'ready') ? attachBtn : ''}
      ${native && !embedded ? `<span role="status" data-native-bridge>${embedError ? '原生直嵌暂不可用，已切换到桥接。' : ui.nativeView?.status === 'ready' ? '已接入原生对话' : '原生对话'}</span>` : ''}</div>`}
    ${session && ui.state.surface !== 'overview' ? renderActivationProposal(ui, 'conversation', session.sessionId) : ''}
    ${ui.activationDiscoveryNotice ? `<p class="desk-activation-notice" role="status">${e(ui.activationDiscoveryNotice)}</p>` : ''}
    ${renderModuleProposals(ui, session)}
    ${projectIntake ? renderProjectSeed(ui, id) : ''}
    ${projectDiscussion && ui.nativeView?.status === 'ready' && ui.nativeView.canSend && !ui.nativeView.running &&
      !ui.nativeView.sending && !ui.nativeView.blocked && ui.nativeView.historyComplete && ui.nativeView.messages?.length === 0
      ? '<p class="desk-discussion-intro">可以先说一件遇到的事，或者说说想改哪里。</p>' : ''}
    ${embedded ? renderNativeEmbed(ui, scene, id) : native ? renderNativeHistory(ui.nativeView, id, ui.personal.get().activityDisclosures) : `<div class="desk-history" role="region" aria-label="对话回合" tabindex="0" data-ide-scroll="dock-history">${history || renderHonestGapRow({fact:'暂无可读回合',reasonCode:id?'暂未同步':'尚未绑定',reason:'可打开原对话查看已保存的消息。',action:id && ui.ctx.host?.openSession?'module-ide:ide:native-session:' + encode(id):'module-ide:ide:find',actionLabel:id && ui.ctx.host?.openSession?'打开原对话':'查找会话'})}
    ${latest.some(turn => turn.answerTruncated || turn.textDigest && !turn.answerText || turn.request?.truncated) ?
      '<p class="desk-native-history">此处显示当前可读的回合内容。' + (ui.ctx.host?.openSession ? button('到原对话阅读完整回复','native-session:' + encode(id)) : '请在有权限的原对话中查看全文。') + '</p>' : ''}
    ${historyPage?.status === 'error' ? '<p role="status">' + e(historyPage.error || '对话记录暂未加载，请检查连接后重试。') + '</p>' : ''}
    ${id && (historyPage?.nextCursor || historyPage?.status === 'error') ? button(historyPage.status === 'error' ? '重读对话记录' : '读取较早回合', 'dock-older') : ''}</div>`}
    ${!native ? `<div class="desk-session-context" data-ide-scroll="dock-context">
      ${id ? renderSessionHandoff(ui, {...scene, session}) : ''}
    </div>` : ''}
    ${id && !embedded ? `<div class="desk-compose"${native ? ' data-inline-composer' : ''}>
      ${native ? renderNativeReply(ui, scene, id, attachBtn) : `
      <div class="desk-native-bridge" role="status">
        <div class="desk-native-bridge-meta">
          <span class="desk-native-status">${e(bridgeStatus)}</span>
          ${activityPill}
        </div>
        ${(openNativeBtn || attachBtn) ? `<div class="desk-native-bridge-actions">${openNativeBtn}${attachBtn}</div>` : ''}
      </div>`}
      ${projectIntake && !draft ? '' : `<details class="desk-handoff-drawer"${drawerOpen ? ' open' : ''}>
        <summary>跨窗口交接草稿${draft ? ' · 已暂存' : ''}</summary>
        <label>对话草稿<textarea aria-label="对话草稿" rows="2" maxlength="12000" placeholder="写下问题或要交接的内容…" data-ide-draft="dock" data-ide-focus-key="dock-editor">${e(draft)}</textarea></label>
        <footer>${button(!native && ui.ctx.host?.openSession ? '复制交接摘要并在原对话继续' : '复制交接摘要',!native && ui.ctx.host?.openSession ? 'dock-handoff' : 'dock-copy')}</footer>
      </details>`}
    </div>` : ''}
    ${native && id ? `<div class="desk-session-context" data-ide-scroll="dock-context">${receipts}${renderSessionHandoff(ui, {...scene, session})}</div>` : ''}
    </section>`;
}

function renderDockSessionPicker(ui, sessions, selected, label = '切换会话') {
  const titleOf = row => cleanBusinessTitle(row.displayTitle || row.title || row.name, '具名会话');
  const counts = new Map();
  for (const row of sessions) counts.set(titleOf(row), (counts.get(titleOf(row)) ?? 0) + 1);
  const items = sessions.map(row => {
    const title = titleOf(row);
    const suffix = counts.get(title) > 1 ? ' · ' + (row.attemptId || row.sessionId) : '';
    const current = row.sessionId === ui.ctx.currentConversationId ? ' [当前原生窗口]' : '';
    return `<button type="button" data-action="module-ide:ide:dock-session:${encode(row.sessionId)}"${row.sessionId === selected ? ' aria-current="true"' : ''}>
      <span>${e(title + suffix)}</span>${current ? '<small>当前原生窗口</small>' : ''}</button>`;
  }).join('');
  return `<details class="desk-project-menu desk-session-menu" data-dock-session>
    <summary data-ide-focus-key="dock-session-picker">${e(label)}</summary>
    <div class="desk-project-popover" role="group" aria-label="选择会话">
      <div class="desk-project-popover-list">${items}</div>
    </div></details>`;
}

function renderProjectSeed(ui, id) {
  const seed = ui.projectNativeSeed;
  const recovery = ui.projectProposalSendNotice;
  if (!seed || seed.sent) return recovery ? `<p class="desk-project-seed" role="status">${e(recovery)}</p>` : '';
  const view = ui.nativeView;
  const enabled = Boolean(view?.canSend && !view.running && !view.sending && !view.blocked && !seed.pending);
  const status = recovery || seed.notice || view?.sendError || (seed.pending || view?.sending ? '正在发送…' :
    seed.auto ? '正在准备并发送本次提议…' : view?.running ? '等待当前回复结束。' : '');
  const label = seed.label ?? '梳理任务';
  return `<div class="desk-project-seed" data-project-native-seed>
    <details data-project-seed-preview${ui.state.projectSeedPreviewOpen ? ' open' : ''}><summary>${e('查看' + (seed.label ?? '项目梳理任务'))}</summary><pre>${e(seed.text)}</pre></details>
    ${!seed.auto || seed.retry ? button((seed.auto ? '重试发送' : '发送') + label, 'native-send-project-seed:' + encode(id), enabled ? '' : 'disabled') : ''}
    ${status ? `<small role="status">${e(status)}</small>` : ''}
  </div>`;
}

function renderModuleContinue(ui, scene, sessions, native) {
  const read = ui.data.readState();
  const readOnly = !native || ui.ctx.isWriteScopeCurrent?.() === false;
  const workSignals = new Map();
  const hasDraft = scope => ['native-reply', 'native-reply-quote', 'dock'].some(key => ui.personal.draft(key, scope).trim());
  const ranked = sessions.map(row => {
    const work = ui.data.workOf(row.workId);
    if (work?.disposition === 'open' && !workSignals.has(work.id)) {
      const outcome = ui.data.workOutcome(work);
      const signal = work.waitingOn?.label || (outcome.phase === 'approval_pending' ? '待交付审批' :
        outcome.reviewable ? '待核对成果' : outcome.version.changed ? '有新版待核对' : '');
      workSignals.set(work.id, signal);
    }
    const draft = hasDraft([scene.moduleId, row.workId ?? null, row.sessionId]);
    const moduleDraft = Boolean(native && row.workId && hasDraft([scene.moduleId, null, row.sessionId]));
    const signal = workSignals.get(row.workId) || '';
    const closed = scene.module?.archived || (work && work.disposition !== 'open') || ['archived', 'closed', 'inactive'].includes(row.state);
    const activity = row.lastAt ?? row.latest?.endedAt ?? row.updatedAt ?? row.createdAt;
    const time = typeof activity === 'number' ? activity : Date.parse(activity) || 0;
    const next = !row.attemptId && (work?.waitingOn?.label || work?.nextStep?.label);
    const todo = pendingHostTodo(row.latest);
    return {row, work, draft, moduleDraft, signal, closed, time, next, todo};
  }).filter(item => item.draft || item.moduleDraft || (!item.closed && (item.next || item.todo)))
    .sort((a, b) => Number(b.draft || b.moduleDraft) - Number(a.draft || a.moduleDraft) ||
    Number(Boolean(b.signal)) - Number(Boolean(a.signal)) || Number(Boolean(a.closed)) - Number(Boolean(b.closed)) ||
    Number(Boolean(a.row.attemptId)) - Number(Boolean(b.row.attemptId)) || b.time - a.time);
  if (!ranked.length) return '';
  return `<section class="desk-dock desk-transcript" aria-label="可继续的工作" data-module-continue>
    <header><div><h2 tabindex="-1">可继续的工作</h2></div></header>
    ${native ? '' : '<p class="desk-continue-caption">可以在工作台查看这些对话的已登记回合。</p>'}
    <ul class="desk-continue-list" data-ide-scroll="continue-list">${ranked.map(({row, work, draft, moduleDraft, signal, closed, next, todo}) => {
      const purpose = row.purpose || (row.attemptId ? '执行尝试' : work ? '工作对话' : '模块讨论');
      const wait = work?.waitingOn;
      const step = work?.nextStep;
      const owner = wait?.label ? wait.owner ?? ui.data.moduleOf(wait.moduleId)?.name : step?.owner;
      const note = next ? [owner, next].filter(Boolean).join(' · ') : todo;
      const open = moduleDraft && !draft ? 'dock-session:' : 'open-conversation:';
      return `<li><button type="button" data-action="module-ide:ide:${open}${e(encode(row.sessionId))}"
        ${conversationScopeAttrs(row)} data-ide-focus-key="continue:${e(row.sessionId)}" data-ide-retain-selection class="desk-continue-row">
        <span><strong>${e(row.displayTitle)}</strong>
          <span>${e([row.attemptId ? '尝试 ' + row.attemptId : work?.title, purpose].filter(Boolean).join(' · '))}</span>
          ${note ? `<span>${next ? '' : '上次回合待办 · '}${e(note)}</span>` : ''}
          ${signal && signal !== next ? `<span>${e(signal)}</span>` : ''}
          ${draft || moduleDraft ? '<span class="desk-local-note">你的草稿</span>' : ''}
          ${closed || readOnly ? '<span>可回看</span>' : ''}
          ${read.stale ? '<span>上次读取</span>' : ''}
        </span><span aria-hidden="true">→</span>
      </button>${draft && moduleDraft ? button('继续模块草稿', 'dock-session:' + encode(row.sessionId), 'class="desk-continue-jump"') : ''}</li>`;
    }).join('')}</ul>
  </section>`;
}

function composerContext(scene, label) {
  const objectName = scene.work?.title || scene.module?.name;
  const kind = scene.work ? '工作' : '模块';
  return `<div class="desk-composer-context">
    <span class="desk-composer-mode">${label}</span>
    ${objectName ? `<span class="desk-composer-scope">${kind} · <strong>${e(cleanBusinessTitle(objectName, kind))}</strong></span>` : ''}
  </div>`;
}

function renderNativeEmbed(ui, scene, id) {
  if (!id) return '<p class="desk-native-empty">选择模块已关联的对话后即可查看消息。</p>';
  const target = ui.state.nativeTarget;
  const hostPanel = ui.ctx.nativeConversation?.presentation === 'embedded';
  const available = target && ui.nativeEmbedFor?.(id);
  const status = !available && (ui.nativeProjectPanel || hostPanel) ? 'unavailable' : target ? ui.nativeEmbedStatus : 'unavailable';
  const canReveal = ui.ctx.host?.openSession || ui.ctx.host?.revealConversation || ui.ctx.showHostConversation;
  const scope = target ? `data-native-panel-key="${e(target.key)}" data-native-panel-host="${e(ui.ctx.currentConversationId ?? '')}"` : '';
  let fallback = '';
  if (status === 'loading') fallback = '<p role="status">正在加载原生对话…</p>';
  else if (status === 'unavailable') {
    let guidance = '';
    if (ui.nativeProjectPanel && !canReveal && id === ui.ctx.currentConversationId && ui.nativeView?.status === 'ready') {
      guidance = ui.nativeView.canSend ? '请在宿主的当前会话中继续交谈。' : '请在宿主的当前会话中查看消息。';
    }
    fallback = '<p role="status">当前连接无法在这里嵌入这段原生对话。' + guidance + '</p>';
  }
  else if (status !== 'ready') {
    fallback = `<p role="status">${nativeStateText[status] ?? '暂时无法加载原生对话。'}</p>` +
      (hostPanel ? button('重读原生对话', 'native-panel-retry', scope) : button('重试', 'native-embed-retry'));
  }
  if (hostPanel && status === 'already-open' && (id === ui.ctx.currentConversationId ? canReveal : ui.ctx.host?.openSession)) {
    fallback += button('在宿主中查看这段原生对话', 'native-panel-open', scope);
  } else if (!hostPanel && ui.nativeProjectPanel && ['unavailable', 'already-open', 'error'].includes(status) && canReveal) {
    fallback += button('在宿主中打开原生对话', 'dock-reveal-native:' + encode(id));
  }
  const showSlot = target && (!(ui.nativeProjectPanel || hostPanel) || available && ['ready', 'loading'].includes(status));
  return `<div class="desk-native-embed-frame" data-native-embed-status="${e(status)}" aria-label="宿主原生对话">
    ${ui.nativeProjectPanel ? '' : composerContext(scene, '原生对话')}
    <div class="desk-native-seat">
      ${showSlot ? `<slot data-native-embed="${e(id)}" data-native-embed-key="${e(target.sessionKey)}" name="xiaobai-native-${encode(target.sessionKey)}">${fallback}</slot>` : fallback}
    </div></div>`;
}

const activityNames = { tool: '工具调用', summary: '推理摘要', plan: '计划', decision: '决定依据' };
const activityStates = { planned: '待执行', running: '进行中', completed: '已完成', failed: '失败', waiting: '待确认',
  cancelled: '已取消', denied: '已拒绝', unknown: '状态未记录' };
const waitingLabels = { answer: '待你回答', 'plan-review': '待审阅计划' };

function renderActivity(message, sessionId, disclosures) {
  const items = message.activity;
  const key = JSON.stringify([sessionId, message.id]);
  const important = items.filter(item => ['waiting', 'failed', 'denied'].includes(item.status));
  const running = items.find(item => item.status === 'running');
  const nameOf = item => item.kind === 'plan' && item.name ? '计划 · ' + item.name : item.name || activityNames[item.kind];
  const stateOf = item => waitingLabels[item.waitingFor] ?? activityStates[item.status];
  const notice = important.length ? important.map(item => nameOf(item) + ' · ' + stateOf(item)).join('，') :
    running ? nameOf(running) + ' · 进行中' : '';
  const open = disclosures?.get(key) ?? Boolean(important.length);
  return `<details class="desk-native-activity" data-native-activity="${e(message.id)}" data-disclosure-key="${e(key)}"${open ? ' open' : ''}>
    <summary data-ide-retain-selection data-ide-focus-key="activity:${e(message.id)}"><span>执行过程</span><small>${items.length} 项</small>
      ${notice ? `<strong data-activity-notice="${important.length ? 'attention' : 'running'}">${e(notice)}</strong>` : ''}</summary>
    <ol>${items.map(item => `<li data-activity-item="${e(item.id)}" data-activity-status="${e(item.status)}">
      <div class="desk-activity-heading"><b>${e(nameOf(item))}</b>${item.kind !== 'summary' || ['failed','waiting','running'].includes(item.status) ?
        `<small>${stateOf(item)}</small>` : ''}</div>
      ${item.text ? '<p>' + e(item.text) + '</p>' : ''}
      ${item.input || item.result ? `<dl>${item.input ? `<dt>${item.preview ? '输入预览' : '输入'}</dt><dd><pre>${e(item.input)}</pre></dd>` : ''}
        ${item.result ? `<dt>${item.preview ? '结果预览' : '结果'}</dt><dd><pre>${e(item.result)}</pre></dd>` : ''}</dl>` : ''}
    </li>`).join('')}</ol></details>`;
}

function renderNativeHistory(view, id, disclosures) {
  if (!id) return '<p class="desk-native-empty">选择模块已关联的对话后即可查看消息。</p>';
  const { status, messages = [], hasMore, blocked } = view ?? { status:'error' };
  const labels = new Map([['user','你'], ['assistant','助手'], ['system','系统'], ['tool','工具']]);
  const loading = status === 'loading';
  const error = status === 'error' || Object.hasOwn(nativeStateText, status);
  const caption = error ? (nativeStateText[status] ?? '暂时无法读取原生会话。') :
    loading ? '正在读取对话…' : '此对话还没有消息。';
  return `<div class="desk-history" role="region" aria-label="原生对话历史" tabindex="0" data-ide-scroll="dock-history"
    data-native-history-status="${e(status)}"${loading ? ' aria-busy="true"' : ''}>
    ${hasMore ? button('读取更早消息', 'native-older', 'class="desk-native-history-control"') : ''}
    ${messages.length ? messages.map(message => message.role === 'activity' ? renderActivity(message, id, disclosures) : `<article data-native-message="${e(message.id)}" data-native-role="${e(message.role)}">
      <div class="desk-message-source"><small>${e(labels.get(message.role) ?? '消息')}</small>
        ${view?.canSend && ['user', 'assistant'].includes(message.role) && message.text.trim()
          ? button('引用到回复', 'native-quote:' + encode(message.id), 'class="desk-quote-message"') : ''}</div>
      <p>${e(message.text)}</p></article>`).join('') : `<p role="status" class="desk-native-empty">${e(caption)}</p>`}
    ${error || blocked ? button(blocked ? '核对已发送消息' : '重读对话', 'native-refresh', 'class="desk-native-history-control"') : ''}</div>`;
}

function renderNativeControls(view, sessionId) {
  const models = list(view?.models);
  let modelControl = '';
  if (view?.canSetModel && models.length) {
    const current = models.find(option => option.id === view.model);
    const label = view.switchingModel ? '切换中…' : current?.label || '选择模型';
    modelControl = `<details class="desk-model-picker">
      <summary title="选择模型"><span>${e(label)}</span></summary>
      <div class="desk-model-menu" role="group" aria-label="选择模型">
        ${models.map(option => button(option.label, 'native-model:' + encode(option.id),
          `aria-pressed="${option.id === view.model}"${view.switchingModel ? ' disabled' : ''}`)).join('')}
      </div></details>`;
  } else if (view?.model) {
    modelControl = `<span class="desk-model-badge" title="当前模型">${e(view.model)}</span>`;
  }
  return `<div class="desk-native-controls" role="group" aria-label="对话操作">
    ${modelControl}
    ${view?.canCompact ? button(view.compacting ? '压缩中…' : '压缩对话', 'native-compact:' + encode(sessionId),
      `class="desk-native-chip"${!view.canSend || view.sending || view.blocked || view.running || view.compacting ? ' disabled' : ''}`) : ''}
    ${button('沉淀记录', 'native-prefill-records', 'class="desk-native-chip" title="快捷插入 $records 指令并定位输入框"')}
  </div>`;
}

function renderNativeReply(ui, scene, id, attachBtn) {
  const view = ui.nativeView;
  const draft = ui.personal.draft('native-reply');
  const quote = ui.personal.draft('native-reply-quote');
  const usedByQuote = quote ? quote.length + 2 : 0;
  const canSend = Boolean(view?.canSend && !view?.sending && !view?.blocked);
  const tooLong = draft.length + usedByQuote > NATIVE_REPLY_LIMIT;
  const status = view?.sendError || (view?.sending ? '正在发送…' : view?.running ? '助手正在回复' :
    (view?.status === 'ready' && !view.canSend) ? '当前会话为只读。' : '');
  const shortcut = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '') ? '⌘ + Enter' : 'Ctrl + Enter';
  return `<div class="desk-inline-reply">
    ${composerContext(scene, '<label for="desk-native-reply">回复</label>')}
    ${quote ? `<div class="desk-compose-quote"><p id="desk-native-quote">${e(quote.replace(/^> ?/gm, ''))}</p>
      ${button('移除引用', 'native-quote-remove', 'class="desk-quote-remove"')}</div>` : ''}
    <div class="desk-writing-line">
      <textarea id="desk-native-reply" rows="1" maxlength="${NATIVE_REPLY_LIMIT}" placeholder="写下要跟进的内容…" data-native-reply
        data-native-editor-key="${e(ui.state.nativeTarget?.key)}" data-ide-draft="native-reply" data-ide-focus-key="native-reply"
        aria-describedby="desk-native-shortcut desk-native-reply-state desk-native-limit${quote ? ' desk-native-quote' : ''}">
${e(draft)}</textarea>
      ${button(view?.sending ? '发送中…' : '发送', 'native-send:' + encode(id), `data-native-send class="desk-inline-send" data-can-send="${canSend}" data-quote-chars="${usedByQuote}" aria-keyshortcuts="Control+Enter Meta+Enter"${canSend && draft.trim() && !tooLong ? '' : ' disabled'}`)}
    </div>
    ${renderNativeControls(view, id)}
    <div class="desk-inline-reply-actions">
      <span id="desk-native-reply-state" role="status" class="desk-inline-reply-status"${view?.sendError ? ' data-send-error' : ''}>${e(status)}</span>
      <span id="desk-native-limit" role="status" class="desk-inline-reply-status" data-send-error${tooLong ? '' : ' hidden'}>回复和引用合计须在 ${NATIVE_REPLY_LIMIT} 字以内。</span>
      ${attachBtn}<span class="desk-compose-shortcut" id="desk-native-shortcut"><kbd>${shortcut}</kbd> 发送</span>
    </div>
  </div>`;
}

const boundReplies = new WeakSet();
const composingReplies = new WeakSet();
export const nativeReplyIsComposing = editor => composingReplies.has(editor);

function moveSettingChoice(event) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  const choices = Array.from(event.currentTarget.querySelectorAll('[role="radio"]'));
  const current = choices.indexOf(event.target.closest('[role="radio"]'));
  if (current < 0) return;
  let next;
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowUp': next = (current + choices.length - 1) % choices.length; break;
    case 'ArrowRight':
    case 'ArrowDown': next = (current + 1) % choices.length; break;
    case 'Home': next = 0; break;
    case 'End': next = choices.length - 1; break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
  choices[next].focus();
  if (next !== current) choices[next].click();
}

export function bindDesktop(ui, root, act) {
  const seedPreview = root.querySelector('[data-project-seed-preview]');
  if (seedPreview) seedPreview.ontoggle = () => { ui.state.projectSeedPreviewOpen = seedPreview.open; };
  for (const group of root.querySelectorAll?.('.desk-segmented[role="radiogroup"]') ?? []) {
    group.onkeydown = moveSettingChoice;
  }
  for (const details of root.querySelectorAll?.('[data-native-activity]') ?? []) {
    details.querySelector('summary').onclick = event => {
      event.preventDefault();
      details.open = !details.open;
      ui.personal.get().activityDisclosures.set(details.dataset.disclosureKey, details.open);
    };
  }
  const conversation = root.querySelector('.desk-field[data-layout="conversation"]');
  for (const jump of conversation?.querySelectorAll('[data-desk-reading-jump]') ?? []) {
    const target = conversation.querySelector(`[data-desk-reading-target="${jump.dataset.deskReadingJump}"]`);
    if (!target) { jump.hidden = true; continue; }
    jump.addEventListener('click', () => {
      target.focus({preventScroll:true});
      target.closest('[data-desk-reading-region]').scrollIntoView({block:'start',inline:'nearest',behavior:'instant'});
    });
  }
  for (const menu of root.querySelectorAll?.('.desk-tool-menu, .desk-model-picker, .desk-project-menu') ?? []) {
    menu.addEventListener('keydown', event => {
      if (menu.matches('[data-dock-session], [data-desk-project-menu]') && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        const choices = [...menu.querySelectorAll('.desk-project-popover-list button:not([disabled])')];
        const index = choices.indexOf(event.target);
        if (!choices.length) return;
        event.preventDefault();
        event.stopPropagation();
        menu.open = true;
        const next = event.key === 'Home' || index < 0 && event.key === 'ArrowDown' ? 0
          : event.key === 'End' || index < 0 && event.key === 'ArrowUp' ? choices.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
        choices[next].focus();
        return;
      }
      if (event.key !== 'Escape' || !menu.open) return;
      event.preventDefault();
      event.stopPropagation();
      menu.open = false;
      menu.querySelector('summary').focus();
    });
    menu.addEventListener('focusout', event => {
      if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
    });
  }
  releaseProjectMenuClick.get(root)?.();
  releaseProjectMenuClick.delete(root);
  for (const popover of root.querySelectorAll?.('.desk-model-picker, .desk-project-menu') ?? []) {
    const doc = popover.ownerDocument;
    const outsideClick = event => {
      if (event.composedPath().includes(popover)) return;
      popover.open = false;
      doc.removeEventListener('click', outsideClick, true);
    };
    if (popover.matches('[data-desk-project-menu]')) releaseProjectMenuClick.set(root,
      () => doc?.removeEventListener('click', outsideClick, true));
    popover.ontoggle = () => {
      if (popover.open && popover.isConnected) doc.addEventListener('click', outsideClick, true);
      else doc.removeEventListener('click', outsideClick, true);
    };
    popover.onclick = event => {
      if (!event.target.closest('button')) return;
      popover.open = false;
      popover.querySelector('summary').focus();
    };
  }
  const reply = root.querySelector('[data-native-reply]');
  if (!reply) return;
  const sendControl = () => reply.closest('.desk-inline-reply')?.querySelector('[data-native-send]');
  const updateSend = () => {
    const send = sendControl();
    const draft = reply.value.trim();
    const tooLong = reply.value.length + Number(send.dataset.quoteChars) > NATIVE_REPLY_LIMIT;
    reply.closest('.desk-inline-reply').querySelector('#desk-native-limit').hidden = !tooLong;
    send.disabled = nativeReplyIsComposing(reply) || send.dataset.canSend !== 'true' || !draft || tooLong;
    if (!globalThis.CSS?.supports('field-sizing', 'content')) {
      const scroll = reply.scrollTop;
      reply.style.height = 'auto';
      reply.style.height = reply.scrollHeight + 'px';
      reply.scrollTop = scroll;
    }
  };
  updateSend();
  if (boundReplies.has(reply)) return;
  boundReplies.add(reply);
  reply.addEventListener('input', updateSend);
  reply.addEventListener('compositionstart', () => {
    composingReplies.add(reply);
    updateSend();
  });
  reply.addEventListener('compositionend', () => {
    composingReplies.delete(reply);
    updateSend();
  });
  reply.addEventListener('keydown', event => {
    if (event.isComposing || nativeReplyIsComposing(reply) || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.defaultPrevented || event.repeat || event.key !== 'Enter' ||
        !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    const send = sendControl();
    if (send.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    send.click();
  });
}
