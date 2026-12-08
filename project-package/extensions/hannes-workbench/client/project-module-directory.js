const escape = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const list = value => Array.isArray(value) ? value : [];
const key = encodeURIComponent;
const button = (label, action, style = 'text-button', attributes = '') =>
  `<button type="button" class="${style}" data-action="${escape(action)}"${attributes ? ' ' + attributes : ''}>${escape(label)}</button>`;
const studioButton = (label, action, style, attributes) => button(label, 'project-studio:' + action, style, attributes);
const caption = message => `<p class="studio-caption">${escape(message)}</p>`;
const reference = ref => `<code title="${escape(ref.digest)}">${escape(ref.revision_id)}</code>`;
const section = (title, content, actions = '') => `<section class="studio-section"><header class="studio-section-heading">
  <h2>${escape(title)}</h2>${actions}</header>${content}</section>`;
const moduleName = module => module?.name || module?.title || module?.id;

export function modulePath(module, byId) {
  const path = [module];
  const seen = new Set([module.id]);
  let parentId = module.parentId;
  while (parentId && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    seen.add(parentId);
    path.unshift(parent ?? { id: parentId, unavailable: true });
    parentId = parent?.parentId;
  }
  return path;
}

function workspaceTree(modules, current, path) {
  const byId = new Map(modules.map(item => [item.id, item]));
  const children = new Map();
  const pathIds = new Set(path.map(item => item.id));
  const visited = new Set();
  for (const item of modules) {
    const parentId = byId.has(item.parentId) ? item.parentId : '';
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(item);
  }
  function branch(item) {
    if (visited.has(item.id)) return '';
    visited.add(item.id);
    const selected = item.id === current.id;
    const name = moduleName(item);
    const peers = modules.filter(other => moduleName(other) === name);
    const shortId = item.id.slice(-8);
    const label = peers.length > 1 ? `${name} · ${peers.some(peer => peer.id !== item.id && peer.id.endsWith(shortId)) ? item.id : shortId}` : name;
    const nested = list(children.get(item.id)).map(branch).join('');
    const link = studioButton(label, 'module:' + key(item.id), 'module-tree-link',
      selected ? 'aria-current="page"' : `title="${escape(item.id)}"`);
    return `<li${selected ? ' data-selected' : ''}>${nested ?
      `<details class="module-tree-branch"${pathIds.has(item.id) ? ' open' : ''}><summary>${escape(label)}</summary>
        <div class="module-tree-children">${link}<ul>${nested}</ul></div></details>` : link}</li>`;
  }
  return list(children.get('')).map(branch).join('') + modules.map(branch).join('');
}

export function renderModuleWorkspace({ data, module, tab, tabs = '', actions = '', management = '',
  before = '', basis = '', body = '', projectName, directories = '' } = {}) {
  if (!module?.id) return '';
  const modules = list(data?.businessModules).filter(item => !item.archived || item.id === module.id);
  if (!modules.some(item => item.id === module.id)) modules.push(module);
  const byId = new Map(modules.map(item => [item.id, item]));
  const path = modulePath(module, byId);
  const title = moduleName(module);
  const tree = workspaceTree(modules, module, path);
  const treeContent = `<nav aria-label="当前已读取模块"><ul class="module-tree-list">${tree}</ul>
    ${button('搜索完整模块目录', 'navigate:modules', 'text-button module-workspace-directory-link')}</nav>${directories}`;
  const project = projectName || data?.projectName || '项目';
  return `<div class="project-workbench-page studio-module-detail module-workspace" data-module-workspace>
    <nav class="module-workspace-path" aria-label="模块路径"><ol>
      <li>${button(project, 'navigate:overview')}</li>
      ${path.slice(0, -1).map(item => `<li>${item.unavailable ?
          '<span>上级暂不可读</span>' :
          studioButton(moduleName(item), 'module:' + key(item.id))}</li>`).join('')}
    </ol></nav>
    <div class="module-workspace-grid">
      <aside class="module-workspace-nav">
        <details class="module-workspace-desktop-tree" open><summary>业务模块</summary>${treeContent}</details>
        <details class="module-workspace-mobile-tree"><summary>选择模块</summary>${treeContent}</details>
      </aside>
      <div class="module-workspace-main">
        <header class="studio-page-head module-workspace-heading">
          <div><h1 tabindex="-1">${escape(title)}</h1>
            ${module.responsibility ? `<p>${escape(module.responsibility)}</p>` : ''}
            ${module.archived ? caption('已归档 · 可查看历史工作和依据。') : ''}</div>
          ${actions ? `<div class="studio-panel-actions">${actions}</div>` : ''}
        </header>
        ${management}${before}${basis}${tabs}
        <div id="studio-tab-panel"${tab ? ` role="tabpanel" aria-labelledby="studio-tab-${escape(tab)}"` : ''}>${body}</div>
      </div>
    </div></div>`;
}

function sameReference(left, right) {
  return Boolean(left?.digest && right?.digest && ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'].every(
    field => left[field] === right[field]));
}

function isPartial(data, ...fields) {
  const truncated = data?.coverage?.truncated;
  return truncated === true || fields.some(field => list(truncated).includes(field));
}

function localModulePage(modules, filter, pageIndex, archived) {
  const source = modules.filter(item => Boolean(item.archived) === archived);
  const query = filter.trim().toLocaleLowerCase();
  const byId = new Map(source.map(item => [item.id, item]));
  const children = new Map();
  for (const item of source) {
    const parent = byId.has(item.parentId) ? item.parentId : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(item);
  }
  const ordered = [];
  const visited = new Set();
  function visit(items, depth) {
    for (const item of items) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      if (!query || [item.id, item.name, item.responsibility].some(value => String(value ?? '').toLocaleLowerCase().includes(query))) {
        ordered.push({ item, detail: item, hierarchy: item, depth });
      }
      visit(children.get(item.id) ?? [], Math.min(depth + 1, 3));
    }
  }
  visit(children.get(null) ?? [], 0);
  visit(source, 0);
  const size = 20;
  const index = Math.max(0, Math.min(pageIndex, Math.ceil(ordered.length / size) - 1));
  return { rows: ordered.slice(index * size, (index + 1) * size), index, count: ordered.length,
    previous: index > 0, next: (index + 1) * size < ordered.length };
}

function serverModuleRows(directory, data, byId, archived) {
  return list(directory.items).filter(item => !archived || item.archived).map(item => {
    const module = byId.get(item.id);
    const matching = directory.asOf != null && String(directory.asOf) === String(data?.asOf);
    const hierarchy = matching && sameReference(item.presentationRef, module?.presentationRef) ? module : null;
    const detail = matching && sameReference(item.ref, module?.semanticRef ?? module?.ref) ? module : null;
    return { item, detail, hierarchy };
  });
}

function orderDirectoryRows(rows) {
  const byId = new Map(rows.map(row => [row.item.id, row]));
  const children = new Map();
  for (const row of rows) {
    const parentId = row.hierarchy?.parentId;
    if (!parentId || !byId.has(parentId)) continue;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(row);
  }
  const visited = new Set();
  const ordered = [];
  function visit(row, depth) {
    if (visited.has(row.item.id)) return;
    visited.add(row.item.id);
    ordered.push({ ...row, depth });
    for (const child of list(children.get(row.item.id))) visit(child, Math.min(depth + 1, 3));
  }
  for (const row of rows) {
    if (!byId.has(row.hierarchy?.parentId)) visit(row, 0);
  }
  // Cycles have no root. Keep all affected rows reachable without suggesting a tree order.
  for (const row of rows) {
    if (!visited.has(row.item.id)) ordered.push({ ...row, depth: 0, hierarchyGap: true });
  }
  return ordered;
}

function directoryRowFacts({ item, detail, hierarchy, hierarchyGap }, byId) {
  const parentId = hierarchy?.parentId;
  const parent = parentId ? byId.get(parentId) : null;
  const context = hierarchyGap ? '层级待核对' : parentId ? '上级 · ' + (moduleName(parent) || '暂不可读') :
    hierarchy ? '项目顶层' : '层级待核对';
  const definition = item.semanticRef ?? item.ref;
  const version = definition?.object_type === 'business_module' && definition?.object_id === item.id && definition?.digest ?
    definition.revision_id : '';
  const requirement = detail?.requirementRef;
  const fixedVersion = requirement?.object_type === 'business_requirement' && requirement?.digest ?
    requirement.revision_id : '';
  return { name: item.title || detail?.name || item.id, context, version, fixedVersion,
    parentId: hierarchy && !hierarchyGap ? parentId ?? null : undefined, responsibility: detail?.responsibility || '' };
}

function moduleRow({ item, detail, depth, facts }, { peers, workCount, selectedId, server, readReference }) {
  const id = key(item.id);
  const { name, context, version, fixedVersion, parentId, responsibility } = facts;
  const businessPeers = peers.filter(peer => peer.facts.context === context &&
    peer.facts.version === version && peer.facts.fixedVersion === fixedVersion);
  const normalize = value => value.trim().replace(/\s+/gu, ' ');
  const equivalent = businessPeers.filter(peer => normalize(peer.facts.responsibility) === normalize(responsibility));
  const suffix = item.id.slice(-8);
  const shortId = equivalent.some(peer => peer.item.id !== item.id && peer.item.id.endsWith(suffix)) ? item.id : suffix;
  const sameParent = parentId !== undefined && equivalent.some(peer => peer.item.id !== item.id && peer.facts.parentId === parentId);
  const secondaryId = sameParent ? shortId : '';
  const accessibleName = peers.length > 1 ? [name, context, fixedVersion && '固定项目需求 ' + fixedVersion,
    version && '模块说明版本 ' + version, businessPeers.length > 1 && responsibility,
    equivalent.length > 1 && 'ID ' + shortId]
    .filter(Boolean).join(' · ') : '';
  const sources = server && readReference ? [
    [item.ref, '模块说明', '查看说明版本'], [item.presentationRef, '模块目录', '查看目录版本'],
  ].filter(([ref]) => ref?.digest).map(([ref, title, label]) => readReference({ ref, title }, label,
    { label: '返回模块目录' })).join('') : '';
  const inspect = detail ? studioButton('查看概要', 'inspect-module:' + id, 'text-button atlas-directory-inspect') : '';
  return `<li data-module-directory-row style="--studio-depth:${depth}"${depth ? ' data-module-child' : ''}${selectedId === item.id ? ' data-atlas-selected' : ''}>
    <div class="atlas-directory-copy"><h3>${studioButton(name, 'module:' + id, 'studio-row-link module-directory-open',
      accessibleName ? `aria-label="${escape(accessibleName)}"` : '')}</h3>
      ${responsibility ? `<p class="atlas-directory-responsibility">${escape(responsibility)}</p>` : ''}
      <div class="atlas-directory-meta"><span class="module-directory-parent">${escape(context)}</span>
        ${fixedVersion ? `<span class="module-directory-version" data-module-requirement-version>固定项目需求 <code>${escape(fixedVersion)}</code></span>` :
          server ? '<span>固定项目需求待核对</span>' : ''}
        ${version ? `<span class="module-directory-version" data-module-definition-version>模块说明 <code>${escape(version)}</code></span>` : ''}
        ${item.archived ? '<span class="studio-state">已归档</span>' : ''}
        ${secondaryId ? `<small class="module-directory-short-id">ID ${escape(secondaryId)}</small>` : ''}
        ${workCount ? `<span>已读 ${workCount} 项开放工作</span>` : ''}
        ${server && !item.ref ? '<span>说明版本暂不可读</span>' : ''}
      </div></div>
    <div class="module-directory-row-actions">
      ${studioButton('查看层级', 'module-relations:' + id, 'text-button', `aria-label="查看层级 · ${escape(name)}"`)}
      <details class="module-directory-id" data-studio-focus-disclosure><summary>查证资料</summary>
        <div>${fixedVersion ? `<p class="module-directory-fixed-pin">固定项目需求 ${reference(detail.requirementRef)}</p>` : ''}
          <code>${escape(item.id)}</code>
          ${studioButton('复制 ID', 'module-directory-copy:' + id, 'text-button', `aria-label="复制模块 ID · ${escape(name)}"`)}
          ${inspect || sources ? `<div class="module-directory-reference-actions">${inspect}${sources}</div>` : ''}
        </div>
      </details>
    </div></li>`;
}

export function renderModuleDirectory({ data, filter = '', pageIndex = 0, archived = false, directory = null,
  selectedId = '', readNotice = '', actions = '', readReference } = {}) {
  const modules = list(data?.businessModules);
  const byId = new Map(modules.map(item => [item.id, item]));
  const server = directory && directory.status !== 'unsupported';
  const busy = directory?.status === 'loading';
  const denied = directory?.status === 'denied';
  const missing = directory?.status === 'missing';
  const failed = directory?.status === 'error' || directory?.status === 'failed' || missing;
  const hasSnapshot = !denied && !missing && directory?.asOf != null;
  const partial = !Array.isArray(data?.businessModules) || isPartial(data, 'businessModules');
  const rawCount = hasSnapshot ? list(directory.items).length : 0;
  const page = server ? {
    rows: hasSnapshot ? serverModuleRows(directory, data, byId, archived) : [], index: directory.pageIndex ?? 0, count: rawCount,
    previous: !denied && (directory.canGoBack ?? (directory.pageIndex > 0)), next: hasSnapshot && Boolean(directory.nextCursor),
  } : localModulePage(modules, filter, pageIndex, archived);
  const workCounts = new Map();
  for (const work of list(data?.works)) {
    if (work.disposition === 'open') workCounts.set(work.moduleId, (workCounts.get(work.moduleId) ?? 0) + 1);
  }
  const matchingSummary = !server || (directory.asOf != null && String(directory.asOf) === String(data?.asOf));
  const directoryParents = new Map(matchingSummary ? byId : []);
  const names = new Map();
  for (const { item } of page.rows) directoryParents.set(item.id, item);
  const rows = orderDirectoryRows(page.rows).map(entry => ({ ...entry, facts: directoryRowFacts(entry, directoryParents) }));
  for (const row of rows) {
    if (!names.has(row.facts.name)) names.set(row.facts.name, []);
    names.get(row.facts.name).push(row);
  }
  const rowMarkup = rows.map(entry => moduleRow(entry, {
    selectedId, server, readReference, peers: names.get(entry.facts.name),
    workCount: entry.detail && workCounts.get(entry.item.id),
  })).join('');
  const state = [];
  if (server && hasSnapshot) {
    state.push(`水位 #${directory.asOf} · 第 ${page.index + 1} 页 · 已读取 ${rawCount} 项`);
    if (archived) state.push(`其中 ${page.rows.length} 个已归档模块`);
  } else if (!server && data) {
    state.push(`当前读取范围内 ${page.count} 项`);
    if (partial) state.push('模块资料只读取到一部分');
  }
  if (busy) state.push(directory.asOf == null ? '正在读取模块目录。' : '正在读取目录，暂显示上次读取的页面。');
  if (failed) state.push(directory.error || '模块目录暂不可读。');
  if (denied) state.push('当前连接无法读取模块目录。');
  const noResults = server ? (archived && rawCount ? '此页未读取到已归档模块。' :
    filter ? '目录中没有匹配的模块。' : '此项目尚未登记业务模块。') :
    filter ? '当前读取范围没有匹配的模块。' : archived ? '当前读取范围内未见已归档模块。' :
      partial ? '当前读取范围内未见可用的业务模块。' : '此项目尚未登记可用的业务模块。';
  const pageButton = (label, index) => studioButton(label, 'module-page:' + index, 'btn', busy ? 'disabled' : '');
  const pager = page.previous || page.next ? `<nav class="module-directory-pager" aria-label="模块目录分页">
    ${page.previous ? pageButton('上一页', page.index - 1) : ''}${page.next ? pageButton('下一页', page.index + 1) : ''}</nav>` : '';
  return `<div class="project-workbench-page module-directory-page"><header class="project-workbench-heading studio-page-head">
    <div><h1 tabindex="-1">业务模块</h1></div>${actions ? `<div class="studio-panel-actions">${actions}</div>` : ''}</header>
    ${readNotice}<div class="studio-index-controls module-directory-controls"><form data-studio-form="filter">
      <label>${server ? '按模块名称或 ID 搜索' : '筛选当前已读取模块'}<input type="search" name="query" value="${escape(filter)}" maxlength="160"></label>
      <button class="btn" type="submit">${server ? '搜索' : '筛选'}</button></form>
      <div class="module-directory-tools">${studioButton(server ? '本页仅看已归档' : '仅看已归档', 'module-archive-filter', 'btn', `aria-pressed="${archived}"`)}
        ${button('查看项目层级与依赖', 'navigate:project-relations', 'btn')}
        ${denied ? button('查看连接', 'navigate:capabilities', 'btn') : ''}
        ${failed ? studioButton('从最新水位重新读取', 'module-directory-refresh', 'btn') : ''}</div></div>
    ${state.length ? `<p class="studio-caption module-directory-state" role="status">${escape(state.join(' · '))}</p>` : ''}
    ${rowMarkup ? `<ul class="atlas-directory" role="list" aria-label="业务模块目录">${rowMarkup}</ul>` : !busy && !failed && (server ? directory.status === 'available' : data) ? caption(noResults) : ''}
    ${pager}<details class="studio-secondary module-directory-technical"><summary>技术目录</summary>
      ${button('内核模块目录', 'navigate:project-kernel')}</details></div>`;
}

export function renderModuleBasis({ data, module, readReference, expanded = false } = {}) {
  if (!module) return '';
  const fixed = module.requirementRef;
  const current = data?.requirement?.ref;
  const differs = Boolean(fixed?.digest && current?.digest && !sameReference(fixed, current));
  const summary = fixed?.digest && current?.digest ?
    sameReference(fixed, current) ? `本组与项目现行需求一致 · ${reference(fixed)}` :
      `本组固定 ${reference(fixed)} · 项目现行 ${reference(current)}` :
    fixed?.digest ? `本组固定 ${reference(fixed)} · 项目现行待核对` : '本组固定需求与项目现行版本待核对';
  const basis = [
    [module.semanticRef ?? module.ref, '本组说明（L1）', '阅读本组说明'],
    [fixed, '本组固定的项目需求（L0）', '阅读固定项目需求'],
    [current, '项目现行需求（L0）', '阅读项目现行需求'],
  ];
  return `<section class="module-basis-disclosure" aria-label="小组依据">
    <div class="module-basis-summary"${differs ? ' data-basis-difference' : ''}>
      <p>${differs ? '<span class="kw-inline-state" data-tone="review">需核对项目需求</span> ' : ''}${summary}</p>
      ${studioButton(expanded ? '收起小组依据' : '展开小组依据', 'module-basis-toggle', 'text-button',
        `aria-expanded="${expanded}" aria-controls="module-basis-content"`)}
    </div>
    <div id="module-basis-content"${expanded ? '' : ' hidden'}>${expanded ? `
      <dl class="module-group-basis" aria-label="模块与项目依据">${basis.map(([ref, label, action]) => `<div>
        <dt>${label}</dt><dd>${ref?.revision_id ? reference(ref) : '待核对'}
          ${ref?.digest ? readReference?.({ ref, title: label }, action,
            { key: 'module-basis:' + module.id + ':' + action, label: '返回模块小组' }) ?? '' : ''}</dd></div>`).join('')}</dl>
      <p class="studio-caption">模块 ID <code>${escape(module.id)}</code></p>` : ''}</div>
    </section>`;
}

export function renderModuleWorkList(works, workNextStep) {
  const nameOf = work => work.title || work.goal || work.id;
  const idsByName = new Map();
  for (const work of works) {
    const name = nameOf(work);
    if (!idsByName.has(name)) idsByName.set(name, []);
    idsByName.get(name).push(work.id);
  }
  const hasVersion = ref => Boolean(ref?.digest && ref.revision_id);
  const basisEntry = (role, label, ref) =>
    `<div data-work-basis-role="${role}"><dt>${label}</dt><dd>${reference(ref)}</dd></div>`;
  return `<ul class="module-group-works" role="list">${works.map(work => {
    const next = workNextStep?.(work);
    const pinned = work.documentRefs?.projectRequirementRef;
    const origin = work.basisRef;
    const id = key(work.id);
    const titleId = 'studio-module-work-' + id;
    const name = nameOf(work);
    const sameNames = idsByName.get(name);
    const duplicateName = sameNames.length > 1;
    const suffix = work.id.slice(-8);
    const displayId = sameNames.some(other => other !== work.id && other.endsWith(suffix)) ? work.id : suffix;
    const goalLines = String(work.goal ?? '').trim().split(/\r?\n/);
    if (goalLines[0] === name) goalLines.shift();
    const goal = goalLines.join('\n').trim();
    const excerpt = Array.from(goal.replace(/\s+/gu, ' '));
    const direct = next?.action?.startsWith('project-studio:tab:') && next.label;
    const action = direct ? 'module-work-next:' + id : 'work:' + id;
    const label = direct || '打开工作';
    const goalHint = duplicateName && excerpt.length ? excerpt.slice(0, 64).join('') + (excerpt.length > 64 ? '…' : '') : '';
    const accessibleName = [label, name, goalHint, duplicateName ? work.id : ''].filter(Boolean).join(' · ');
    const snapshots = [
      ['fixed', '项目需求', pinned],
      ['module', '小组说明', work.moduleRef],
    ].filter(([, , ref]) => hasVersion(ref));
    const showOrigin = hasVersion(origin) && !sameReference(pinned, origin);
    return `<li data-module-work-id="${escape(work.id)}" aria-labelledby="${escape(titleId)}">
      <div class="module-group-work-copy"><h3 id="${escape(titleId)}">${escape(name)}
        ${duplicateName ? `<code title="${escape(work.id)}">${escape(displayId)}</code>` : ''}</h3>
        ${goal ? `<p class="module-group-work-goal">${escape(excerpt.slice(0, 128).join(''))}${excerpt.length > 128 ? '…' : ''}</p>` : ''}
        ${snapshots.length ? `<div class="module-group-work-pins"><span aria-hidden="true">固定版本</span>
          <dl class="module-group-work-basis" aria-label="固定版本">${snapshots.map(([role, title, ref]) =>
            basisEntry(role, title, ref)).join('')}</dl></div>` : ''}
        ${showOrigin ? `<dl class="module-group-work-basis">${basisEntry('origin', '创建时需求', origin)}</dl>` : ''}
        ${!hasVersion(pinned) && !hasVersion(origin) ? caption('工作需求版本待核对。') : ''}</div>
      <div class="module-group-next" data-module-work-next data-tone="${escape(next?.tone)}">
        <strong>${escape(next?.title || '下一步待核对')}</strong>
        ${next?.reason ? `<p>${escape(next.reason)}</p>` : ''}
      </div>
      ${studioButton(label, action, 'text-button module-group-work-action',
        `aria-label="${escape(accessibleName)}"`)}</li>`;
  }).join('')}</ul>`;
}

const workDisposition = { open: '开放', completed: '已完成', abandoned: '已结束' };
const attemptMode = { test: '测试', production: '生产' };

function directoryStatus(page, kind, title, emptyMessage) {
  if (page?.status === 'denied') return caption('当前连接没有读取' + title + '的权限。');
  if (page?.status === 'unsupported') return caption('当前宿主未提供' + title + '目录。');
  if (['error', 'failed', 'missing'].includes(page?.status)) {
    return `<div class="module-directory-message">${caption(page.error || title + '暂不可读。')}
      ${studioButton('重新读取', 'module-group-retry:' + kind, 'btn')}</div>`;
  }
  if (!page || page.status === 'loading') return `<p class="studio-caption" role="status">正在读取${title}${
    list(page?.items).length ? '下一页，已读记录仍可查看' : ''}。</p>`;
  if (page.status === 'available' && !list(page.items).length) return caption(emptyMessage);
  return '';
}

function directoryContinue(page, kind, title) {
  if (page?.status !== 'available' || !page.nextCursor) return '';
  return studioButton('继续读取' + title, 'module-group-more:' + kind, 'btn module-group-continue');
}

function comparisonWidth(value) {
  const width = Number(value);
  return Number.isFinite(width) ? Math.min(64, Math.max(36, width)) : 50;
}

export function applyModuleComparisonWidth(field) {
  const width = comparisonWidth(field.value);
  const panel = field.closest('[data-module-comparison]');
  panel?.style.setProperty('--module-compare-width', width + '%');
  const current = panel?.querySelector('[data-module-compare-width]');
  if (current) current.textContent = width + '%';
  return width;
}

function sameWatermark(page, asOf) {
  return page && !['denied', 'unsupported'].includes(page.status) &&
    (asOf == null || String(page.asOf) === String(asOf));
}

function participationCoverage(page, rowCount, asOf) {
  if (!sameWatermark(page, asOf) || page.status !== 'available') return '';
  const coverage = page.coverage;
  const scope = coverage?.state === 'complete' ? '' : '其他协作关系待核对。';
  const statement = page.nextCursor || coverage?.verifiedInputs === 'partial' ?
    '还有已核验集成输入待读取。' :
    coverage?.verifiedInputs === 'complete' ?
      rowCount ? '已读完整个已核验集成输入范围。' : '该水位没有查到本组包参与其他组工作且已核验的集成输入。' :
      '已核验集成输入的覆盖范围待核对。';
  return caption(statement + scope);
}

function moduleSessionDetails({ sessions, work, workId, asOf, comparison, readReference, canOpenSession,
  sessionDetail, workDetail, formalDetail }) {
  const kind = 'work-sessions';
  const pageMatches = sameWatermark(sessions, asOf);
  const entries = pageMatches ? list(sessions.items).filter(item => item?.sessionId).map((item, index) => {
    const detail = sessionDetail?.(item.sessionId);
    const source = detail && list(work.sources).find(source => source.sessionId === item.sessionId && source.title?.trim());
    const title = source?.title?.trim();
    const clue = title ? '已关联 · ' + (title.length > 48 ? title.slice(0, 48) + '…' : title) :
      '标识末段 ' + item.sessionId.slice(-6);
    return { item, label: `绑定会话 ${index + 1}`, clue, detail };
  }) : [];
  const selected = list(comparison?.ids).map(id => entries.find(({ item }) => item.sessionId === id)).filter(Boolean).slice(0, 2);
  const hasComparedSource = selected.some(entry => entry.detail);
  const width = comparisonWidth(comparison?.width ?? 50);
  const refButton = (ref, title, label) => ref?.digest ?
    readReference?.({ ref, title }, label, { label: '返回同一项工作' }) ?? '' : '';
  const open = ({ item, label }) => {
    if (typeof canOpenSession === 'function' ? canOpenSession(item, workId) : canOpenSession) {
      return studioButton('打开原生会话', 'module-group-session:' + key(workId) + ':' + key(item.sessionId), 'text-button',
        `aria-label="打开原生会话 · ${label}"`);
    }
    return '<span class="studio-caption">当前连接无法打开原生会话</span>';
  };
  const binding = ({ item }) => refButton(item.ref, '原生会话绑定', '阅读绑定记录');
  return `<div class="module-work-preview" id="module-work-preview-${key(workId)}">
    ${work?.goal && work.goal.trim() !== work.title?.trim() ? `<div class="module-work-preview-goal"><h4>工作目标</h4><p>${escape(work.goal)}</p></div>` : ''}
    ${formalDetail}
    <div class="module-work-preview-head"><h4>已绑定对话</h4></div>
    ${directoryStatus(sessions, kind, '原生会话', '该水位没有已绑定的原生会话。')}
    ${entries.length ? `<ul class="module-session-list" role="list">${entries.map(entry => {
      const { item, label, detail } = entry;
      const checked = selected.includes(entry);
      return `<li data-module-session-id="${escape(item.sessionId)}"><div class="module-session-id"><strong>${label}</strong>
          <small>${escape(entry.clue)}${item.workRef?.revision_id ? ` · 绑定时工作 ${reference(item.workRef)}` : ''}</small></div>
        <div class="module-session-actions">${open(entry)}
          ${entries.length > 1 ? `<label class="module-compare-pick"><input type="checkbox" data-module-compare-pick
            value="${escape(item.sessionId)}"${checked ? ' checked' : selected.length >= 2 ? ' disabled' : ''}
            aria-label="加入对照 · ${label}">加入对照</label>` : ''}</div>
        <details data-studio-focus-disclosure><summary aria-label="会话依据 · ${label}">会话依据</summary>
          <p class="studio-caption">会话 ID <code>${escape(item.sessionId)}</code></p>
          ${binding(entry)}${detail || caption('当前未读到关联片段。')}</details></li>`;
    }).join('')}</ul>` : ''}
    ${directoryContinue(sessions, kind, '原生会话')}
    ${selected.length ? `<section class="module-comparison" data-module-comparison style="--module-compare-width:${width}%"
      aria-label="会话对照"><header><div class="module-work-context-heading"><h4>会话对照</h4>
          <span class="module-work-owner">所属工作 · <span data-comparison-work-title>${escape(work.title?.trim() || workId)}</span></span></div>
        ${selected.length === 2 ? `<div class="module-compare-adjust">
          <label>左栏宽度 <output data-module-compare-width>${width}%</output>
            <input type="range" data-module-compare-range aria-label="左栏宽度" min="36" max="64" value="${width}"></label>
          ${studioButton('等宽', 'module-group-compare-reset', 'text-button')}</div>` : '<p class="studio-caption">再选一条会话并排核对。</p>'}
        </header>${!hasComparedSource ? '<p class="studio-caption module-compare-source-note">当前未读到所选会话的关联片段。</p>' : ''}
      <div class="module-compare-columns"${selected.length === 2 ? ' data-two-sources' : ''}>
        ${selected.map(entry => `<section aria-label="${entry.label}"><h5>${entry.label}</h5>
          <p class="studio-caption">${escape(entry.clue)}${entry.item.workRef?.revision_id ? ` · 绑定时工作 ${reference(entry.item.workRef)}` : ''}</p>
          ${entry.detail || (hasComparedSource ? caption('当前未读到关联片段。') : '')}${binding(entry)}${open(entry)}</section>`).join('')}
      </div></section>` : ''}
    <details class="module-work-identity" data-studio-focus-disclosure><summary aria-label="工作 ID 与版本">工作 ID</summary>
      <code>${escape(workId)}</code>${refButton(work?.ref, '目录中的工作版本', '查看本次读取的工作版本')}</details>
    ${workDetail}</div>`;
}

export function renderModuleWorkDirectory({ works, participations, sessions, filter = '', workId = '', asOf,
  workNextStep, readReference, canOpenSession, refreshAvailable, selectedWork, sessionDetail, comparison,
  tab, moduleNameById, currentRequirement, workActionsAvailable = true, workDetail = '', formalDetail = '' } = {}) {
  const available = page => sameWatermark(page, asOf) ? list(page.items).filter(item => item?.id) : [];
  const denied = [works, participations, sessions].some(page => page?.status === 'denied');
  const owned = denied ? [] : available(works);
  const ownedIds = new Set(owned.map(item => item.id));
  const participants = denied ? [] : available(participations).filter(item => !ownedIds.has(item.id));
  const refButton = (ref, title, label) => ref?.digest ?
    readReference?.({ ref, title }, label, { label: '返回同一项工作' }) ?? '' : '';
  const moduleLabel = id => id ? moduleNameById?.(id) || id : '';
  const titleOf = work => work.title?.trim() || '未命名工作';
  const byTitle = new Map();
  const workClues = new Map();
  for (const item of [...owned, ...participants]) {
    const title = titleOf(item);
    const siblings = byTitle.get(title) ?? [];
    siblings.push(item);
    byTitle.set(title, siblings);
    const lines = (item.goal ?? '').trim().split(/\r?\n/);
    if (lines[0] === title) lines.shift();
    const goals = Array.from(lines.join(' ').trim().replace(/\s+/g, ' '));
    const goal = goals.slice(0, 80).join('') + (goals.length > 80 ? '…' : '');
    const owner = item.primaryModuleId ? moduleNameById?.(item.primaryModuleId) : '';
    const revision = item.documentRefs?.projectRequirementRef;
    workClues.set(item.id, [goal, owner && `主责 · ${owner}`,
      revision?.digest && revision.revision_id && `固定项目需求 ${revision.revision_id}`].filter(Boolean).join(' · '));
  }
  const steps = new Map(owned.map(work => [work.id, workNextStep?.(work)]));
  function differingRequirement(work) {
    const pin = work.documentRefs?.projectRequirementRef;
    return pin?.digest && pin.object_type === 'business_requirement' && pin.project_id && pin.object_id &&
      pin.revision_id && currentRequirement?.revision_id && currentRequirement.digest && pin.project_id === currentRequirement.project_id &&
      pin.object_type === currentRequirement.object_type && pin.object_id === currentRequirement.object_id &&
      !sameReference(pin, currentRequirement) ? pin : null;
  }
  const openWorks = owned.filter(work => work.disposition === 'open');
  const priority = openWorks.find(work => steps.get(work.id)?.tone === 'warn' && !steps.get(work.id)?.projectCoverage) ??
    openWorks.find(differingRequirement) ?? openWorks.find(work => steps.get(work.id)?.action && !steps.get(work.id)?.projectCoverage) ??
    openWorks.find(work => list(work.boundSessions).length);
  const sessionsFor = work => moduleSessionDetails({
    sessions, work: selectedWork?.id === work.id ? selectedWork : work, workId, asOf, comparison, readReference,
    canOpenSession, sessionDetail, workDetail, formalDetail,
  });
  const row = (work, participation = false, lead = false) => {
    const active = work.id === workId;
    const id = key(work.id);
    const title = titleOf(work);
    const action = 'module-group-sessions:' + id;
    const next = participation ? null : steps.get(work.id);
    const pin = participation ? null : differingRequirement(work);
    const boundCount = participation ? 0 : list(work.boundSessions).length;
    const nextAction = workActionsAvailable && next?.action?.startsWith('project-studio:tab:') && next.label;
    const tone = participation ? 'contribution' : next?.projectCoverage ? '' : next?.tone || '';
    const fact = participation ? '本组包曾作为已核验集成输入' :
      (!next?.projectCoverage && next?.title) || workDisposition[work.disposition] || '工作状态待核对';
    const evidence = work.evidence;
    const owner = participation && moduleLabel(work.primaryModuleId);
    const siblings = byTitle.get(title);
    const description = siblings.length > 1 ? workClues.get(work.id) : '';
    const matchingClues = siblings.filter(item => item.id !== work.id && workClues.get(item.id) === description);
    let suffixLength = 8;
    while (matchingClues.some(item => item.id.slice(-suffixLength) === work.id.slice(-suffixLength))) suffixLength += 1;
    const clue = [description || (owner && `主责 · ${owner}`), matchingClues.length && work.id.slice(-suffixLength)]
      .filter(Boolean).join(' · ');
    const label = clue ? `${title} · ${clue}` : title;
    const observedOwner = participation && moduleLabel(evidence?.primaryModuleIdAtObservation);
    const observation = [
      /^\d{1,19}$/.test(String(evidence?.observedAt ?? '')) && `候选核验水位 #${evidence.observedAt}`,
      observedOwner && '当时主责 · ' + observedOwner,
      evidence?.mode && '尝试模式 · ' + (attemptMode[evidence.mode] ?? evidence.mode),
    ].filter(Boolean).join(' · ');
    return `<li data-module-work-id="${escape(work.id)}"${active ? ' data-current-work' : ''}${lead ? ' data-leading-work' : ''}>
      <div class="module-work-row">
        <div class="module-work-row-title"><h3>${studioButton(title, action, 'module-work-title module-work-select',
          `aria-expanded="${active}" aria-controls="module-work-preview-${id}" aria-label="${escape(label)}"`)}</h3>
          ${clue ? `<p>${escape(clue)}</p>` : ''}</div>
        <div class="module-work-row-fact" data-tone="${escape(tone)}"><strong>${escape(fact)}</strong>
          ${pin ? `<p class="kw-inline-state" data-tone="review">工作固定 ${reference(pin)} · 项目现行 ${reference(currentRequirement)}</p>` :
            boundCount && next?.projectCoverage ? `<p>已读 ${boundCount} 个绑定会话</p>` : ''}
          ${next?.reason && !next.projectCoverage ? `<p>${escape(next.reason)}</p>` : ''}</div>
        <div class="module-work-row-actions">${nextAction && !next.projectCoverage ? studioButton(nextAction, 'module-work-next:' + id, 'text-button',
            `aria-label="${escape(nextAction)} · ${escape(label)}"`) : ''}
          ${workActionsAvailable ? studioButton('打开工作', 'module-group-work:' + id, 'btn module-work-open',
            `aria-label="打开工作 · ${escape(label)}"`) : ''}
        </div>
      </div>
      <div${active ? '' : ' hidden'}${active ? '' : ` id="module-work-preview-${id}"`}>
        ${active ? `${participation ? `<div class="module-work-participation">
          <h4>为什么列在这里</h4>
          ${observation ? caption(observation) : ''}
          <div>${refButton(evidence?.packageRef, '本组参与集成的包', '查看所用的包')}
            ${refButton(evidence?.candidateRef, '组合候选', '阅读组合候选')}
            ${refButton(evidence?.workBindingRef, '正式工作绑定', '阅读正式工作绑定')}
            ${refButton(evidence?.workRef, '当时工作版本', '阅读当时工作版本')}</div></div>` : ''}
          ${sessionsFor(work)}` : ''}</div></li>`;
  };
  const displayedOpen = priority ? [priority, ...openWorks.filter(work => work !== priority)] : openWorks;
  const openRows = displayedOpen.map(work => row(work, false, work === priority)).join('');
  const historicRows = owned.filter(work => work.disposition !== 'open');
  const contributions = participants.map(work => row(work, true)).join('');
  return `<div class="module-work-directory" data-module-work-directory>
    <section class="module-work-register" aria-labelledby="module-work-register-title">
      <header class="module-work-register-head"><div><h2 id="module-work-register-title">${tab === 'conversations' ? '按工作找对话' : '本组主责'}</h2>
        ${asOf != null ? `<p>截至水位 <code>#${escape(asOf)}</code></p>` : ''}</div>
        <details class="module-work-filter-disclosure"${filter ? ' open' : ''}><summary>搜索工作</summary>
        <form data-studio-form="module-work-filter" class="module-work-search">
          <label>工作名称或 ID<input type="search" name="query" value="${escape(filter)}" maxlength="160"></label>
          <button type="submit" class="btn">搜索</button></form></details></header>
      ${directoryStatus(denied ? { status: 'denied' } : works, 'works', '主责工作',
        filter ? '本组没有符合条件的工作。' : '该水位尚无本组主责工作。')}
      ${openRows ? `<div class="module-work-column-labels" aria-hidden="true"><span>工作</span><span>当前事实</span></div>
        <ul class="module-work-ledger" role="list">${openRows}</ul>` : ''}
      ${historicRows.length ? `<details class="module-work-history"${historicRows.some(work => work.id === workId) || !openRows ? ' open' : ''}>
        <summary>回看其他工作 · ${historicRows.length} 项已读</summary>
        <ul class="module-work-ledger" role="list">${historicRows.map(work => row(work)).join('')}</ul></details>` : ''}
      ${denied ? '' : directoryContinue(works, 'works', '主责工作')}
    </section>
    <section class="module-work-register module-work-contributions" aria-labelledby="module-work-contribution-title">
      <header class="module-work-register-head"><h2 id="module-work-contribution-title">共同工作</h2></header>
      ${denied ? caption('当前连接没有读取历史参与的权限。') :
        participations?.status !== 'available' ? directoryStatus(participations, 'participations', '历史参与', '') : ''}
      ${contributions ? `<ul class="module-work-ledger" role="list">${contributions}</ul>` : ''}
      ${denied ? '' : participationCoverage(participations, participants.length, asOf) +
        directoryContinue(participations, 'participations', '历史参与')}
    </section>
    ${refreshAvailable ? studioButton('回到最新水位', 'module-group-refresh', 'text-button') : ''}</div>`;
}

const RELATION_DIRECTIONS = [['dependents', '下游', '使用本组的模块'], ['dependencies', '上游', '本组依赖的模块']];
const VISIBLE_RELATION_PEERS = 3;

export function renderModuleRelationMap(module, relations = {}, stale = false) {
  const title = module.name || module.title || module.id;
  const groups = RELATION_DIRECTIONS.map(([direction, label, description]) => {
    const page = relations[direction];
    const status = page?.status;
    const available = status === 'available';
    const peers = available ? list(page.items).filter(peer => typeof peer?.id === 'string' && peer.id) : [];
    const covered = page?.coverage?.state;
    const coverage = available && ['complete', 'partial'].includes(covered) ? covered : status === 'loading' ? 'loading' : 'unknown';
    const visible = peers.slice(0, VISIBLE_RELATION_PEERS);
    const names = new Map();
    for (const peer of peers) {
      const name = peer.title || '相邻模块';
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    const rows = visible.map(peer => {
      const peerName = peer.title || '相邻模块';
      const duplicate = names.get(peerName) > 1 || peerName === title || !peer.title;
      const name = duplicate ? `${peerName} · ${peer.id.slice(-8)}` : peerName;
      const identity = direction + ':' + key(peer.id);
      const peerReadable = peer.state !== 'unknown' && Boolean(peer.ref || peer.presentationRef);
      const relation = direction === 'dependencies' ? `${title}依赖${name}` : `${name}依赖${title}`;
      const owner = direction === 'dependencies' ? page.source : peer;
      const ref = owner?.ref;
      const hasBasis = ref?.object_id === owner?.id && ref?.object_type === 'business_module' &&
        ref?.project_id === page.projectId && Boolean(ref?.revision_id && ref?.digest);
      const inspect = hasBasis ? '查看关系依据' : '核对这条关系';
      const archived = peer.archived === true || peer.state === 'archived';
      return `<li data-relation-peer="${escape(peer.id)}"${peerReadable ? '' : ' data-peer-unreadable'}>
        <div class="module-relation-peer">${peerReadable ? studioButton(name, 'module-relation-peer:' + identity, 'module-relation-node') :
          `<span>${escape(name)}</span>`}${archived ? '<small>已归档</small>' : peerReadable ? '' : '<small>模块暂不可读</small>'}</div>
        <button type="button" class="module-relation-edge" data-relation-arrow
          data-action="project-studio:module-relation-evidence:${escape(identity)}"
          aria-label="${inspect} · ${escape(relation)}" title="${inspect}"><span aria-hidden="true"></span></button></li>`;
    });
    const statusText = coverage === 'loading' ? `正在读取${label}` : coverage === 'unknown' ? `${label}范围待核对` :
      coverage === 'partial' || page?.nextCursor ? `还有${label}待读取` : !visible.length ? `没有已登记的${label}模块` : '';
    const retry = ['error', 'missing', 'denied'].includes(status) ?
      studioButton('重读' + label, 'module-relation-retry:' + direction) : '';
    return `<section class="module-relation-branch" data-relation-direction="${direction}" data-coverage="${coverage}"
      ${visible.length ? 'data-connected' : ''}>
      <h3>${description}</h3>
      ${rows.length ? `<ul class="module-relation-peers" role="list">${rows.join('')}</ul>` : ''}
      ${statusText ? `<p class="module-relation-status">${statusText}</p>` : ''}
      ${peers.length > visible.length ? `<p class="module-relation-status">另有 ${peers.length - visible.length} 个已读${label}</p>` : ''}
      ${retry}</section>`;
  });
  const anyEdge = RELATION_DIRECTIONS.some(([direction]) => relations[direction]?.status === 'available' && relations[direction].items?.length);
  return `<section class="studio-section module-relation-map" data-module-relations aria-labelledby="module-relation-map-title">
    <header class="studio-section-heading"><h2 id="module-relation-map-title" tabindex="-1">上下游关系</h2>
      ${studioButton('查看完整关系', 'module-relations:' + key(module.id))}</header>
    <div class="module-relation-stage">${groups[0]}
      <div class="module-relation-center" data-relation-center="${escape(module.id)}"><span>本模块</span><strong>${escape(title)}</strong></div>
      ${groups[1]}</div>
    ${stale || anyEdge ? `<p class="module-relation-legend">${stale ? '上次读取' : ''}${stale && anyEdge ? ' · ' : ''}${
      anyEdge ? '箭头从使用方指向依赖方，点线查看这条关系的依据。' : ''}</p>` : ''}</section>`;
}

export function renderModuleHierarchy(module, relations = {}, asOf) {
  const direction = (kind, label, emptyMessage) => {
    const page = relations[kind];
    const ready = sameWatermark(page, asOf) && page.status === 'available';
    const items = ready ? list(page.items).filter(item => item?.id) : [];
    const notice = ready ? page.coverage?.state !== 'complete' || page.nextCursor ? '还有关系待核对。' :
      items.length ? '' : emptyMessage : page?.status === 'loading' || !page ? '正在读取。' : '当前关系范围待核对。';
    return `<div class="module-hierarchy-direction"><h3>${label}</h3>
      ${items.length ? `<ul role="list">${items.map(item => {
        const name = moduleName(item);
        return `<li>${item.state === 'unknown' || !(item.ref || item.presentationRef) ?
          `<span>模块暂不可读 · <code>${escape(item.id)}</code></span>` :
          studioButton(name, 'module:' + key(item.id), 'text-button', `title="${escape(item.id)}"`)}
          ${item.archived || item.state === 'archived' ? '<small>已归档</small>' : ''}</li>`;
      }).join('')}</ul>` : ''}
      ${notice ? caption(notice) : ''}</div>`;
  };
  return `<section class="module-hierarchy" aria-labelledby="module-hierarchy-title">
    <header class="studio-section-heading"><h2 id="module-hierarchy-title">模块层级</h2>
      ${studioButton('查看完整层级与依赖', 'module-relations:' + key(module.id))}</header>
    <div class="module-hierarchy-grid">${direction('parent', '上级模块', '本模块位于项目顶层。')}
      ${direction('children', '直属子模块', '当前水位没有直属子模块。')}</div></section>`;
}

export function renderModuleOverview({ data, module, openWorks, workNextStep, relations = '', impactAction = '',
  architecture = false, hierarchy = '' } = {}) {
  if (!module) return '';
  const id = key(module.id);
  const open = list(openWorks ?? data?.works).filter(work => work.moduleId === module.id && work.disposition === 'open');
  const workPartial = !Array.isArray(data?.works) || isPartial(data, 'works', 'project_work');
  const fixed = module.requirementRef;
  const current = data?.requirement?.ref;
  const impact = list(data?.impacts).find(item => item.kind === 'module' && item.id === module.id &&
    sameReference(item.basisRef, fixed) && sameReference(item.currentBasisRef, current));
  const differing = fixed?.digest && current?.digest && !sameReference(fixed, current);
  const opened = open.length ? renderModuleWorkList(open, workNextStep) : caption('当前读取范围内没有本组负责的开放工作。');
  const scope = workPartial ? caption('工作只读取到一部分。') : '';
  const decision = impact?.decision;
  const impactText = impact?.reason || (differing ? '本组仍使用固定的项目需求。' :
    fixed?.digest && current?.digest ? '本组固定依据与项目现行需求一致。' : '项目需求的版本关系待核对。');
  const openImpact = impactAction || (impact ? studioButton('查看本组版本影响', 'locate-impact:' + id + ':module') :
    differing ? button('查看项目版本影响', 'navigate:project-impact') : '');
  if (architecture) return `<div class="module-workspace-architecture">${hierarchy}${relations}
    ${section('版本影响', `<p>${escape(impactText)}</p>
      ${decision ? `<p>已记录影响处置${decision.reason ? ` · ${escape(decision.reason)}` : ''}</p>` : ''}
      ${differing && !impact ? caption('对应的影响记录待核对。') : ''}${openImpact}`)}</div>`;
  const work = `<div class="module-group-work-area">${section('开放工作', scope + opened)}</div>`;
  return `<div class="atlas-module-overview module-group-overview"${open.length ? ' data-has-open-work' : ''}>
    ${open.length ? work + relations : relations + work}<div class="module-group-main">
    ${section('职责与边界', module.responsibility ? `<p class="studio-long-text">${escape(module.responsibility)}</p>` : caption('模块职责暂不可读。'),
      module.ref?.digest ? studioButton('查看模块依据', 'inspect-module:' + id) : '')}</div><div class="module-group-references">
    ${section('版本影响', `<p>${escape(impactText)}</p>
      ${decision ? `<p>已记录影响处置${decision.reason ? ` · ${escape(decision.reason)}` : ''}</p>` : ''}
      ${differing && !impact ? caption('对应的影响记录待核对。') : ''}${openImpact}`)}
    ${section('小组成员', caption('当前连接未提供成员与角色任期记录。'))}
    </div></div>`;
}
