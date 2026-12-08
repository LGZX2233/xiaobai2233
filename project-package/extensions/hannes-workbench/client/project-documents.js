import { productDeclarationExample, reviseProductDeclaration } from './module-ide/product-declaration.js';

const SAVE = 'save-project-document';
const REBASE = 'rebase-business-module';
const BODY_LIMIT = 12000;
const TITLE_LIMIT = 160;
const kinds = { requirement: '需求', architecture: '架构', 'module-definition': '模块说明', 'module-presentation': '模块目录', decision: '决定' };
const sources = { 'business-requirement': '项目说明', 'business-module': '模块登记',
  'project-document': '项目留存文档', 'semantic-record': '已发布语义记录' };
const recordNames = {
  business_requirement: '项目需求', business_requirement_draft: '项目需求草案', business_requirement_intake: '需求整理材料',
  business_module: '业务模块说明', business_module_presentation: '业务模块目录', project_document: '项目留存文档',
  semantic_record: '已发布语义记录', project_work: '工作安排', project_work_send_intent: '会话交接记录',
  project_work_formal_binding: '正式任务绑定', project_work_formal_preparation: '正式任务准备',
  project_work_native_binding: '原生会话绑定', project_work_source: '工作回合来源', project_outcome_review: '成果确认记录',
  business_basis_impact_decision: '影响处置记录', project_module_package: '模块包',
  project_combination_candidate: '项目组合候选', project_combination_lock: '项目组合锁',
  project_combination_decision: '项目组合采用决定', module_adoption: '模块采用记录',
};
const refKinds = { business_requirement: 'requirement', business_module: 'module-definition',
  business_module_presentation: 'module-presentation', project_business_requirement: 'requirement', project_business_module: 'module-definition' };
const refFields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'];
const copyableTypes = new Set(['business_requirement', 'business_module', 'business_module_presentation', 'project_document']);
const stamp = ref => ref?.digest ? JSON.stringify([ref.project_id, ref.object_type, ref.object_id, ref.revision_id, ref.digest]) : '';
const equalRef = (a, b) => stamp(a) === stamp(b);
const exactRef = (ref, projectId) => ref && Object.keys(ref).length === refFields.length &&
  refFields.every(key => Object.hasOwn(ref, key) && typeof ref[key] === 'string' && ref[key]) &&
  ref.project_id === projectId && Object.hasOwn(recordNames, ref.object_type) && /^[0-9a-f]{64}$/.test(ref.digest) &&
  JSON.stringify(ref).length <= 2048;
const sameObject = (a, b) => a && b && a.project_id === b.project_id &&
  a.object_type === b.object_type && a.object_id === b.object_id;
const objectKey = ref => JSON.stringify([ref.project_id, ref.object_type, ref.object_id]);
const recordTypeRank = ['business_requirement', 'project_document', 'business_module', 'business_module_presentation'];
const watermark = value => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
const atLeast = (a, b) => watermark(a) && watermark(b) && BigInt(a) >= BigInt(b);
const count = text => Array.from(text).length;
const keyFor = (kind, moduleId) => JSON.stringify([kind, moduleId || null]);
const workPins = [
  ['projectRequirementRef', '固定项目需求'], ['projectArchitectureRef', '固定项目架构'],
  ['moduleArchitectureRef', '固定模块架构'], ['moduleRequirementRef', '固定模块需求'],
];

const splitLines = text => text === '' ? [] : text.split(/\r\n?|\n/);

function changedRanges(before, after) {
  let start = 0;
  let end = before.length;
  let afterEnd = after.length;
  while (start < end && start < afterEnd && before[start] === after[start]) ++start;
  while (end > start && afterEnd > start && before[end - 1] === after[afterEnd - 1]) { --end; --afterEnd; }
  if (start === end && start === afterEnd) return [];
  const width = afterEnd - start + 1;
  const cells = (end - start + 1) * width;
  // Bound the line matching work for long pasted documents. The fallback keeps
  // the exact changed span and the common prefix and suffix.
  if (start === end || start === afterEnd || cells > 1_000_000) {
    return [{ start, end, lines: after.slice(start, afterEnd) }];
  }
  const lengths = new Uint32Array(cells);
  const offset = (row, column) => (row - start) * width + column - start;
  for (let row = end - 1; row >= start; --row) {
    for (let column = afterEnd - 1; column >= start; --column) {
      lengths[offset(row, column)] = before[row] === after[column] ? 1 + lengths[offset(row + 1, column + 1)] :
        Math.max(lengths[offset(row + 1, column)], lengths[offset(row, column + 1)]);
    }
  }
  const changes = [];
  let row = start;
  let column = start;
  while (row < end || column < afterEnd) {
    if (row < end && column < afterEnd && before[row] === after[column]) { ++row; ++column; continue; }
    const first = row;
    const afterFirst = column;
    while (row < end || column < afterEnd) {
      if (row < end && column < afterEnd && before[row] === after[column]) break;
      if (row < end && (column === afterEnd || lengths[offset(row + 1, column)] >= lengths[offset(row, column + 1)])) ++row;
      else ++column;
    }
    changes.push({ start: first, end: row, lines: after.slice(afterFirst, column) });
  }
  return changes;
}

function threeWayChanges(base, current, edited) {
  const ranges = [current, edited].flatMap((lines, side) => changedRanges(base, lines).map(change => ({ ...change, side })));
  const groups = [];
  for (const change of ranges.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const prior = groups.at(-1);
    if (!prior || change.start > prior.end) groups.push({ start: change.start, end: change.end, changes: [change] });
    else {
      prior.changes.push(change);
      prior.end = Math.max(prior.end, change.end);
    }
  }
  return groups.map(({ start, end, changes }) => [base.slice(start, end), ...[0, 1].map(side => {
    const result = [];
    let offset = start;
    for (const change of changes.filter(change => change.side === side)) {
      result.push(...base.slice(offset, change.start), ...change.lines);
      offset = change.end;
    }
    return result.concat(base.slice(offset, end));
  })]);
}

export function createProjectDocuments({ projection, read, readRecord, currentModule, currentModuleContext = currentModule,
  readModuleContext = currentModuleContext, readModuleAfterWrite = readModuleContext, available, canSubmit, limitation, mutate,
  render, focus, dialog, closeDialog, escape, list, studioButton, button, heading, section, rows, row, exact,
  refText, empty, planLabel, readState, activeConversationId, notify }) {
  let scope = '';
  let panel = null;
  let alive = true;
  let revoked = false;
  let readEpoch = 0;
  const drafts = new Map();
  const targets = new Map();
  const comparisons = new Map();
  const reviewed = new Set();
  const deniedRevisions = new Set();
  const latestRead = new Map();
  const catalogFilters = new Map();
  const locations = new Map();
  let catalogScope = '';
  let locationId = 0;
  const mountId = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);

  const bindingFor = data => data ? JSON.stringify([data.projectId, data.storeId,
    typeof activeConversationId === 'function' ? activeConversationId() : activeConversationId]) : '';
  const ready = data => Boolean(data && read().workspaceRead?.status === 'available' && !read().workspaceRead?.stale);
  const readable = data => ready(data) && readRecord && data.capabilities?.['read-record']?.state !== 'unavailable';

  function sync(data) {
    targets.clear();
    comparisons.clear();
    const unavailable = !ready(data);
    if (unavailable && !revoked) {
      ++readEpoch;
      reviewed.clear();
    }
    revoked = unavailable;
    const currentScope = bindingFor(data);
    const denied = read().workspaceRead?.status === 'forbidden' || data?.capabilities?.['read-record']?.state === 'unavailable';
    if (!denied && (!currentScope || currentScope === scope)) return;
    scope = currentScope;
    ++readEpoch;
    panel = null;
    drafts.clear();
    reviewed.clear();
    deniedRevisions.clear();
    latestRead.clear();
    catalogFilters.clear();
    locations.clear();
  }

  const close = () => { panel = null; };
  const deniedSide = side => Boolean(side?.hideIndex || deniedRevisions.has(stamp(side?.item?.ref)));
  const bookmarkAnchor = value => typeof value === 'string' && /^studio-document-(?:section|change)-[1-9]\d{0,4}$/.test(value) ? value : null;

  function readerBookmark(entry, data, withParent = true) {
    if (!entry || entry.page === 'edit' || !readable(data)) return undefined;
    const sides = entry.page === 'read' ? [entry] : entry.sides;
    if (!sides.every(side => visibleResponse(side, data) && !side.hideIndex)) return undefined;
    return { schema: 'workbench-document-location/1', binding: scope, page: entry.page,
      refs: sides.map(side => ({ ...side.item.ref })), workId: entry.origin?.workId ?? null,
      anchor: bookmarkAnchor(entry.lastAnchor ?? entry.origin?.anchor),
      ...(entry.page === 'compare' ? { showAll: Boolean(entry.showAll), swapped: Boolean(entry.swapped),
        affectFrom: Number.isSafeInteger(entry.affectFrom) ? entry.affectFrom : null } : {}),
      ...(withParent && entry.parent?.page === 'compare' ? { parent: readerBookmark(entry.parent, data, false) } : {}) };
  }

  function canRestoreBookmark(mark, data = projection()) {
    if (!mark || mark.schema !== 'workbench-document-location/1' || !readable(data) ||
        mark.binding !== bindingFor(data) || !Array.isArray(mark.refs) ||
        !mark.refs.every(ref => exactRef(ref, data.projectId) && !deniedRevisions.has(stamp(ref)))) return false;
    if (mark.page === 'read') return mark.refs.length === 1;
    return mark.page === 'compare' && mark.refs.length === 2 &&
      sameObject(...mark.refs) && !equalRef(...mark.refs);
  }

  function canListLocation(value) {
    if (value?.kind !== 'document') return false;
    const data = projection();
    if (read().workspaceRead?.status === 'forbidden' || data?.capabilities?.['read-record']?.state === 'unavailable') return false;
    const mark = value.bookmark;
    if (data && mark && mark.binding !== bindingFor(data)) return false;
    const entry = locations.get(value.token);
    if (entry?.page === 'edit') return Boolean(!data || bindingFor(data) === scope) &&
      !deniedRevisions.has(stamp(entry.draft.expectedRef));
    const refs = entry?.page === 'compare' ? entry.sides.map(side => side.item.ref) :
      entry?.page === 'read' ? [entry.item.ref] : mark?.refs;
    return Array.isArray(refs) && refs.length > 0 && refs.every(ref =>
      exactRef(ref, data?.projectId ?? ref?.project_id) && !deniedRevisions.has(stamp(ref)));
  }

  function bookmarkedEntry(mark, data, withParent = true) {
    if (!canRestoreBookmark(mark, data)) return null;
    const work = list(data.works).find(item => item.id === mark.workId);
    const origin = { workId: work?.id, title: work?.title, anchor: bookmarkAnchor(mark.anchor),
      ...(work ? { workRef: work.ref, context: modulePath(work.moduleId), label: '返回工作固定文档' } : {}) };
    const first = { item: { ref: { ...mark.refs[0] } }, state: 'loading' };
    const parent = withParent && mark.parent?.page === 'compare' ? bookmarkedEntry(mark.parent, data, false) : null;
    if (mark.page === 'read') return { ...first, page: 'read', origin, parent };
    const isWorkInput = work && equalRef(work.documentRefs?.projectRequirementRef, mark.refs[0]);
    origin.workVersionRisk = Boolean(isWorkInput && differentVersions(data, mark.refs[0], data.requirement?.ref));
    const isHead = equalRef(data.requirement?.ref, mark.refs[1]);
    return { page: 'compare', parent, origin, showAll: mark.showAll === true, swapped: mark.swapped === true,
      affectFrom: Number.isSafeInteger(mark.affectFrom) && mark.affectFrom >= 0 && mark.affectFrom < 10000 ? mark.affectFrom : null,
      sides: [{ ...first, role: isWorkInput ? '本工作使用' : '先选的版本' },
        { item: { ref: { ...mark.refs[1] } }, role: isHead ? '项目当前' : '后选的版本', state: 'loading' }] };
  }

  function location() {
    const data = projection();
    if (!panel || !ready(data) || bindingFor(data) !== scope || (panel.page !== 'edit' && !readable(data))) return null;
    const { page, draft, sides, origin, item } = panel;
    if (page === 'read' && deniedSide(panel) || sides?.some(deniedSide)) return null;
    const id = JSON.stringify([page, origin?.workId ?? '', ...(page === 'edit' ? [draft.key] : page === 'compare' ?
      sides.map(side => stamp(side.item.ref)) : [stamp(item.ref)])]);
    const record = page === 'read' ? visibleResponse(panel, data)?.record : null;
    const title = page === 'edit' ? `编辑${label(draft)}` : page === 'compare' ?
      (origin?.title ? `${origin.title} · 依据对照` : '依据对照') :
      record?.title || record?.name || (!panel.hideIndex && item.title) || '精确版本';
    const refs = page === 'compare' ? sides.map(side => side.item.ref) : page === 'read' ? [item.ref] : [];
    const detail = refs.length ? (recordNames[refs[0].object_type] || '版本') + ' · ' +
      refs.map(ref => ref.revision_id).join(' ↔ ') : '未提交的编辑';
    panel.location ??= mountId + ':' + (++locationId);
    locations.delete(panel.location);
    locations.set(panel.location, panel);
    if (locations.size > 24) locations.delete(locations.keys().next().value);
    return { token: panel.location, id, label: title, detail, bookmark: readerBookmark(panel, data) };
  }

  function restoreLocation(token, onReady, bookmark) {
    const data = projection();
    if (data && bindingFor(data) !== scope) sync(data);
    const entry = locations.get(token) ?? bookmarkedEntry(bookmark, data);
    if (!entry || !ready(data) || bindingFor(data) !== scope || (entry.page !== 'edit' && !readable(data))) return false;
    if (panel === entry) return true;
    panel = entry;
    if (entry.page === 'edit') return true;
    const sides = entry.page === 'compare' ? entry.sides : [entry];
    for (const side of sides) Object.assign(side, { request: null, epoch: readEpoch, state: 'loading', response: null });
    queueMicrotask(async () => {
      if (!alive || panel !== entry || !ready(projection()) || bindingFor(projection()) !== scope) return;
      if (entry.page === 'compare') await loadComparison(entry);
      else await load(entry);
      if (alive && panel === entry && ready(projection()) && bindingFor(projection()) === scope) {
        if (entry.origin?.anchor) focus('#' + entry.origin.anchor, 'nearest');
        onReady?.();
      }
    });
    return true;
  }

  function captureSelection(selection, container) {
    if (!panel || panel.page === 'edit' || !readable(projection()) || !selection || selection.isCollapsed ||
      selection.rangeCount !== 1 || !container) return false;
    const range = selection.getRangeAt(0);
    const segment = node => (node?.nodeType === 1 ? node : node?.parentElement)?.closest('[data-document-segment]');
    const section = segment(range.startContainer);
    if (!section || section !== segment(range.endContainer) || !container.contains(section)) return false;
    const identity = section.dataset.documentSegment;
    const refs = panel.page === 'compare' ? panel.sides.map(side => side.item.ref) : [panel.item.ref];
    if (!refs.some(ref => identity.startsWith(`${panel.page === 'compare' ? 'compare' : 'document'}:${ref.digest}:`))) return false;
    const body = range.toString();
    if (!body || body.length > BODY_LIMIT) return false;
    const prefix = section.ownerDocument.createRange();
    prefix.selectNodeContents(section);
    prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    panel.selection = { segment: identity, text: body, start, end: start + body.length,
      backwards: selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset };
    return true;
  }

  function restoreSelection(selection, container) {
    const saved = panel?.selection;
    if (!saved || !readable(projection()) || !selection || !container) return false;
    const section = [...container.querySelectorAll('[data-document-segment]')].find(el => el.dataset.documentSegment === saved.segment);
    if (!section || section.textContent.slice(saved.start, saved.end) !== saved.text) return false;
    const walker = section.ownerDocument.createTreeWalker(section, 4);
    let start, end, offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const nextOffset = offset + node.length;
      if (!start && saved.start < nextOffset) start = [node, saved.start - offset];
      if (saved.end <= nextOffset) { end = [node, saved.end - offset]; break; }
      offset = nextOffset;
    }
    if (!start || !end) return false;
    const [anchor, focus] = saved.backwards ? [end, start] : [start, end];
    if (selection.anchorNode === anchor[0] && selection.anchorOffset === anchor[1] &&
      selection.focusNode === focus[0] && selection.focusOffset === focus[1]) return true;
    if (selection.setBaseAndExtent) selection.setBaseAndExtent(...anchor, ...focus);
    else {
      const range = section.ownerDocument.createRange();
      range.setStart(...start);
      range.setEnd(...end);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    return true;
  }

  function clearSelection() {
    if (!panel?.selection) return false;
    delete panel.selection;
    return true;
  }
  const kindOf = item => item.kind || refKinds[item.ref?.object_type] ||
    (item.type === 'module-requirement' ? 'requirement' : item.type);
  const sourceOf = item => item.source || ({ project_document: 'project-document', semantic_record: 'semantic-record',
    business_requirement: 'business-requirement', business_module: 'business-module',
    project_business_requirement: 'business-requirement', project_business_module: 'business-module' })[item.ref?.object_type];
  const sourceLabel = item => sources[sourceOf(item)] || recordNames[item.ref.object_type] || '项目版本记录';
  const label = item => {
    const kind = kindOf(item);
    if (kind === 'module-definition' || kind === 'module-presentation') return kinds[kind];
    return (item.moduleId ? '模块' : '项目') + (kinds[kind] ?? '资料');
  };
  function modulePath(id) {
    const names = [];
    const seen = new Set();
    for (let module = id && currentModule(id); module && !seen.has(module.id); module = currentModule(module.parentId)) {
      seen.add(module.id);
      if (module.name) names.unshift(module.name);
      if (!module.parentId) break;
    }
    return names.join(' / ');
  }
  const itemModule = item => item.moduleId ?? (['business_module', 'business_module_presentation'].includes(item.ref?.object_type) ?
    item.ref.object_id : null);
  const differentVersions = (data, fixed, head) => ready(data) && exactRef(fixed, data.projectId) &&
    exactRef(head, data.projectId) && sameObject(fixed, head) && fixed.revision_id !== head.revision_id;
  function decidedToKeep(data, workRef, fixed, head) {
    return exactRef(workRef, data?.projectId) && list(data.impacts).some(impact => impact.kind === 'work' &&
      equalRef(impact.ref, workRef) && equalRef(impact.basisRef, fixed) && equalRef(impact.currentBasisRef, head) &&
      impact.decision?.disposition === 'continue-pinned');
  }
  const items = data => list(data?.documents);
  const current = (data, kind, moduleId) => items(data).find(item =>
    sourceOf(item) === 'project-document' && item.kind === kind && (item.moduleId ?? null) === (moduleId || null));
  const headFor = (data, ref) => [data?.requirement, ...items(data), ...list(data?.businessModules),
    ...list(data?.businessModules).filter(item => item.presentationRef).map(item => ({ ...item, ref: item.presentationRef })),
    ...list(data?.versions).filter(item => item.current)].find(item => sameObject(item?.ref, ref));
  const partial = (data, field) => data?.coverage?.truncated === true || list(data?.coverage?.truncated).includes(field);
  const catalogPartial = data => partial(data, 'documents');
  const exactSlot = (data, kind, moduleId) => current(data, kind, moduleId)?.ref ?? null;
  const missing = (data, fallback) => empty(!Array.isArray(data.documents) || catalogPartial(data) || !data.capabilities?.[SAVE]
    ? '当前索引未确认此类文档的覆盖范围。' : fallback);
  const writer = (kind, moduleId) => 'doc-edit:' + kind + ':' + encodeURIComponent(moduleId ?? '');
  const canWrite = (data, kind, moduleId) => canSubmit(SAVE, keyFor(kind, moduleId)) &&
    (!moduleId || (currentModule(moduleId)?.ref && !currentModule(moduleId).archived)) &&
    (exactSlot(data, kind, moduleId) || (Array.isArray(data.documents) && !catalogPartial(data)));
  const originSelector = action => action ? `[data-action=${JSON.stringify(action)}]` : '.studio-main h1';
  const backButton = (entry, fallback = '返回来源') => `<nav class="studio-document-return" aria-label="阅读回程">
    ${studioButton(entry.origin?.label || fallback, 'doc-back', 'text-button')}
    ${entry.origin?.direct ? studioButton(entry.origin.direct.label, 'doc-return-origin', 'text-button') : ''}
  </nav>`;

  const revision = ref => ref ? `<bdi class="studio-document-revision">${escape(ref.revision_id)}</bdi>` : '待核对';
  const unavailable = entry => `<div class="project-workbench-page studio-full-document studio-document-reader">${backButton(entry)}
    <header class="project-workbench-heading studio-page-head"><h1 id="studio-document-title" tabindex="-1">此引用当前不可用</h1></header>
    ${readRecord && ready(projection()) ? studioButton('重新读取', 'doc-retry', 'text-button') : ''}</div>`;

  function readButton(item, actionLabel = '阅读正文', origin = {}) {
    if (!exactRef(item.ref, projection()?.projectId)) return '';
    const id = stamp(item.ref);
    const token = encodeURIComponent(JSON.stringify(origin.key ? [origin.key, actionLabel] : [id, item.id ?? item.title, actionLabel]));
    targets.set(token, { item, origin });
    return studioButton(actionLabel, 'doc-open:' + token, 'text-button studio-document-read-action');
  }

  function compareButton(before, after, beforeRole, afterRole, actionLabel, origin = {}) {
    const projectId = projection()?.projectId;
    if (!readable(projection()) || !exactRef(before?.ref, projectId) || !exactRef(after?.ref, projectId) ||
      !sameObject(before.ref, after.ref) || equalRef(before.ref, after.ref)) return '';
    const token = encodeURIComponent(JSON.stringify(origin.key ? [origin.key, actionLabel] :
      [stamp(before.ref), stamp(after.ref), beforeRole, afterRole]));
    comparisons.set(token, { sides: [{ item: before, role: beforeRole }, { item: after, role: afterRole }], origin });
    return studioButton(actionLabel, 'doc-compare:' + token, 'btn studio-document-compare-action');
  }

  function pin(ref, title, missingText = '没有可回读的固定版本。') {
    return row(title, ref ? '' : missingText, ref && readButton({ ref, title }, '阅读此版本'),
      ref ? `<div class="studio-fact-meta">${revision(ref)}</div>` : '');
  }

  function catalogRows(documents) {
    return rows(documents.map(item => row(item.title, item.summary || '', readButton(item),
      `<div class="studio-fact-meta"><span>${escape([modulePath(itemModule(item)), label(item)].filter(Boolean).join(' · '))}</span>${revision(item.ref)}</div>`)).join(''));
  }

  function slot(data, kind, moduleId) {
    const item = current(data, kind, moduleId);
    const draft = drafts.has(keyFor(kind, moduleId));
    const title = label({ kind, moduleId });
    if (item && !draft) return catalogRows([item]);
    const add = canWrite(data, kind, moduleId) ? studioButton(draft ? '继续编辑' : '添加' + title, writer(kind, moduleId), 'btn') : '';
    return (item ? catalogRows([item]) : missing(data, '尚未保存可修订的' + title + '。')) + add;
  }

  function home(data) {
    if (!data) return '';
    const arch = current(data, 'architecture', null) ||
      items(data).find(item => !item.moduleId && item.kind === 'architecture' && item.source === 'semantic-record');
    return section('项目文档', `<div class="studio-document-entry studio-panel-actions">
      ${data.requirement ? button('项目需求', 'navigate:requirements', 'text-button') :
        studioButton('整理项目需求', 'intake', 'text-button')}
      ${arch ? readButton(arch, '阅读项目架构') : ''}
      ${button('全部文档', 'navigate:project-documents', 'text-button')}</div>`);
  }

  function documents(data, module) {
    if (!data) return readState(data, '文档');
    const indexExists = Array.isArray(data.documents);
    const moduleId = module?.id ?? null;
    const own = items(data).filter(item => (item.moduleId ?? null) === moduleId);
    const other = own.filter(item => !['business-requirement', 'project-document'].includes(sourceOf(item)) &&
      kindOf(item) !== 'module-definition' && item.ref);
    const standalone = !readRecord ? empty('当前连接未提供按版本读取的正文。') : '';
    const writeNotice = !available(SAVE) ? empty(limitation(SAVE)) :
      module?.archived ? empty('此模块已归档，现有文档仍可阅读。') : '';
    const standard = !indexExists ? empty('当前连接未提供文档索引。下方仍可打开已读取的项目说明和精确引用。') : '';
    catalogScope = JSON.stringify(['documents', moduleId]);
    const filters = catalogFilters.get(catalogScope) ?? {};
    const query = (filters.query ?? '').trim().toLocaleLowerCase();
    const matches = item => !query || [item.title, item.summary, item.ref?.revision_id, item.ref?.object_id]
      .some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(query));
    const works = list(data.works).filter(work => !moduleId || work.moduleId === moduleId);
    const selected = works.find(work => work.id === filters.work);
    const scopeNotice = catalogPartial(data) ? '<p class="studio-source-notice">文档索引有截断，只显示可读取的一部分文档。</p>' : '';
    const filtersMarkup = `<div class="studio-document-filters" data-studio-form="project-document-catalog">
      <label>查找文档<input type="search" name="query" value="${escape(filters.query ?? '')}" placeholder="标题、版本或对象"></label>
      <label>查看工作固定依据<select name="work"><option value="">${module ? '本模块资料' : '项目资料'}</option>
        ${works.map(work => {
          const title = work.title || work.goal;
          const peers = works.filter(peer => (peer.title || peer.goal) === title);
          const label = peers.length > 1 ? [modulePath(work.moduleId) || '归属待读取', title,
            peers.some(peer => peer.id !== work.id && peer.moduleId === work.moduleId) && work.goal !== title ? work.goal : '']
            .filter(Boolean).join(' · ') : title;
          return `<option value="${escape(work.id)}" ${work === selected ? 'selected' : ''}>${escape(label)}</option>`;
        }).join('')}
      </select></label>
    </div>`;
    const headingText = module ? '本模块文档' : '当前依据';
    const renderCatalog = (content, supplementary = '') => `<div class="studio-document-catalog">
      ${readState(data, '文档')}${scopeNotice}${standard}${standalone}${filtersMarkup}
      <div class="studio-document-index"><div class="studio-document-index-main">
        ${selected ? workBasis(selected, { key: `catalog:${catalogScope}:${selected.id}`, label: '返回资料目录' }) : content}
      </div><aside class="studio-document-index-side" aria-label="版本与相关范围">
        ${section('版本与采用', button(module ? '查看项目版本与采用' : '查看版本与采用', 'navigate:project-versions', 'text-button'))}
        ${supplementary}
      </aside></div>
    </div>`;
    if (query && !selected) {
      const primary = !module && data.requirement && !own.some(item => equalRef(item.ref, data.requirement.ref)) ?
        [{ ...data.requirement, kind: 'requirement', source: 'business-requirement' }] : [];
      const scope = module ? own : items(data);
      const found = [...primary, ...scope].filter(matches);
      return renderCatalog(section('搜索结果', found.length ? catalogRows(found) :
        empty('此范围的已读取索引没有匹配项。')));
    }
    if (!module) {
      const modules = list(data.businessModules).filter(item => !item.archived);
      return renderCatalog(section(headingText, '<h3>项目需求</h3>' +
        (data.requirement ? catalogRows([{ ...data.requirement, kind: 'requirement', source: 'business-requirement' }]) :
          missing(data, '尚未发布项目需求。')) + button(data.requirement ? '打开项目需求页' : '整理项目需求', 'navigate:requirements', 'text-button') +
        '<h3>项目架构</h3>' + slot(data, 'architecture', null) + writeNotice) +
        (other.length ? section('其他已发布资料', catalogRows(other)) : ''),
        (modules.length ? section('模块文档', rows(modules.map(item => {
          const path = modulePath(item.id) || item.name;
          const peers = modules.filter(peer => peer.name === item.name);
          const ref = item.semanticRef || item.ref;
          const responsibility = item.responsibility === item.name ? '' : item.responsibility;
          const identity = [path, responsibility, ref?.revision_id].filter(Boolean).join(' · ');
          return row(path, responsibility,
            studioButton('打开模块文档', 'doc-module:' + encodeURIComponent(item.id), 'text-button',
              peers.length > 1 ? '打开模块文档 · ' + identity : undefined),
            peers.length > 1 && ref?.revision_id ? `<small>模块说明 ${revision(ref)}</small>` : '');
        }).join(''))) : ''));
    }
    const definition = own.find(item => kindOf(item) === 'module-definition') ||
      { ref: module.ref, title: module.name, summary: module.responsibility, kind: 'module-definition', moduleId };
    return renderCatalog(section(headingText, catalogRows([definition]) + '<h3>模块需求</h3>' + slot(data, 'requirement', moduleId) +
      '<h3>模块架构</h3>' + slot(data, 'architecture', moduleId) + writeNotice + (other.length ? catalogRows(other) : '')),
    `<div data-document-module-basis>${moduleBasis(data, module)}</div>`);
  }

  function moduleBasis(data, module) {
    const historical = module.asOf != null && module.asOf !== String(data.asOf);
    const verified = !historical && currentModuleContext(module.id);
    if (verified) module = verified;
    const before = module.requirementRef;
    const after = data.requirement?.ref;
    const differs = after && !equalRef(before, after);
    const allowed = differs && verified?.ref && !module.archived && readRecord && canSubmit(REBASE, module.id);
    const readBoth = reviewed.has(stamp(after)) && (!before || reviewed.has(stamp(before)));
    const review = allowed ? studioButton('复核后采用项目现行需求', 'doc-rebase:' + encodeURIComponent(module.id), 'btn') +
      (!readBoth ? empty(before ? '先阅读本模块使用的版本和项目现行版本。' : '先阅读项目现行版本。') : '') : '';
    const projectArchitecture = current(data, 'architecture', null);
    return section('项目依据', rows(
      pin(before, '本模块使用的项目需求', '模块登记没有可回读的项目需求引用。') +
      pin(after, '项目现行需求', '当前读取范围内没有项目需求版本。')) +
      (before && after ? empty(differs ? '模块仍使用已固定的旧需求。' : '两个入口指向同一版本。') : '') +
      compareButton({ ref: before }, { ref: after }, '本模块使用', '选定的项目现行版本', '比较模块使用与项目现行',
        { key: module.id, label: '返回模块文档' }) +
      review + (differs && !module.archived && !available(REBASE) ? empty(limitation(REBASE)) : '') +
      (projectArchitecture ? rows(pin(projectArchitecture.ref, '项目现行架构')) : ''));
  }

  function workCompareButton(work, actionLabel = '比较工作固定与项目现行', origin = {}) {
    const data = projection();
    const manifest = work.documentRefs;
    const actual = manifest && typeof manifest === 'object' && !Array.isArray(manifest);
    const fixed = actual ? manifest.projectRequirementRef : work.basisRef;
    const current = data?.requirement?.ref;
    return compareButton({ ref: fixed }, { ref: current }, actual ? '本工作使用' : '工作创建时', '项目当前', actionLabel,
      { key: `work-basis:${work.id}:${origin.key ?? 'work'}`, workId: work.id, label: '返回工作固定文档', title: work.title || work.goal,
        context: modulePath(work.moduleId), ...origin, workRef: work.ref, workVersionRisk: actual && differentVersions(data, fixed, current) });
  }

  function versionRisk(fixed, head, { action = '', showVersions = true, kept = false } = {}) {
    return `<div class="studio-version-line"><span ${kept ? 'class="kw-inline-state studio-version-decision"' :
      'class="kw-inline-state studio-version-risk" data-tone="review" data-version-risk="work-basis"'}>${kept ? '已决定沿用工作固定版' : '版本需要核对'}</span>
      ${showVersions ? `<span>工作固定 ${revision(fixed)}</span><span>项目现行 ${revision(head)}</span>` : ''}${action}</div>`;
  }

  function workVersionRisk(work, origin = {}) {
    const data = projection();
    const fixed = work.documentRefs?.projectRequirementRef;
    const head = data?.requirement?.ref;
    if (!differentVersions(data, fixed, head)) return '';
    return versionRisk(fixed, head, { action: workCompareButton(work, '比较工作固定与项目现行', origin),
      showVersions: origin.showVersions !== false, kept: decidedToKeep(data, work.ref, fixed, head) });
  }

  function workBasis(work, origin = {}) {
    const inputs = work.documentRefs;
    const old = !inputs || typeof inputs !== 'object' || Array.isArray(inputs);
    const fixed = !old && inputs.projectRequirementRef;
    const projectHead = projection()?.requirement?.ref;
    const distinctBasis = fixed && work.basisRef && !equalRef(fixed, work.basisRef);
    const refs = old ? '' : workPins.slice(1).map(([key, title]) => pin(inputs[key], title, '工作记录未固定这一项。')).join('');
    const pins = (old ? pin(work.basisRef, '建立工作时的项目需求', '创建记录没有精确的项目需求。') :
      pin(fixed, distinctBasis ? '模块当时使用的项目需求' : '固定项目需求', '工作记录未固定模块采用的项目需求。')) +
      pin(projectHead, '项目当前需求', '当前项目需求版本待核对。');
    const risk = workVersionRisk(work, { ...origin, showVersions: false });
    const additional = (!old ? pin(work.basisRef, '建立工作时的项目需求', '创建记录没有精确的项目需求。') : '') + refs +
      (work.moduleRef ? pin(work.moduleRef, '固定模块说明') : '') +
      (work.modulePresentationRef ? pin(work.modulePresentationRef, '固定模块目录') : '');
    return section('工作固定文档', `<div class="studio-work-document-basis">
      ${origin.title || origin.key ? `<h3>${escape(work.title || work.goal)}</h3>` : ''}
      <div class="studio-work-basis-versions">${rows(pins)}</div>
      ${risk || workCompareButton(work, '比较工作固定与项目现行', origin)}
      ${old ? empty('这项工作没有留存独立架构和模块需求的固定引用。') : ''}
      ${additional ? `<details class="studio-secondary" ${origin.key ? 'open' : ''}
        data-studio-disclosure="work-document-basis"><summary>创建时依据、架构与模块登记</summary>${rows(additional)}</details>` : ''}</div>`);
  }

  function versions(data, module, selectedIds = []) {
    if (!data) return readState(data, '版本记录');
    const valid = list(data.versions).filter(item => exactRef(item.ref, data.projectId) &&
      (!module || item.moduleId === module.id ||
        (item.ref.object_id === module.id && ['business_module', 'business_module_presentation'].includes(item.ref.object_type))));
    const selected = selectedIds.map(id => valid.find(item => item.id === id)).filter(Boolean);
    const groups = new Map();
    for (const item of valid) {
      const key = objectKey(item.ref);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const visibleGroups = [...groups.values()].sort(([left], [right]) =>
      recordTypeRank.indexOf(left.ref.object_type) - recordTypeRank.indexOf(right.ref.object_type));
    const comparison = selected.length === 2 ?
      compareButton(selected[0], selected[1], '先选的版本', '后选的版本', '比较所选的两版',
        { key: `version-picker:${module?.id ?? 'project'}`, label: '返回版本目录' }) ||
      empty(readRecord ? '请选择同一对象的两个可读修订。' : '当前连接尚未提供精确版本比较。') : '';
    const coverage = partial(data, 'versions') ? '项目版本索引有截断。此页仅列本次读到的修订。' :
      '此索引限项目需求、模块登记及保存的项目和模块文档，最多返回项目范围的 80 条修订。';
    return `<div class="studio-document-catalog studio-version-catalog">${readState(data, '版本记录')}
      ${!Array.isArray(data.versions) ? empty('当前连接未提供版本目录。') : ''}
      <div class="studio-version-coverage"><p>${coverage}</p><p>目录水位 ${escape(data.asOf)}</p></div>
      <div class="studio-version-selection" aria-live="polite">${selected.length ?
        `<p>已选 ${selected.map(item => revision(item.ref)).join('、')}</p>` : ''}${comparison}</div>
      ${visibleGroups.length ? visibleGroups.map(group => {
        const latest = group.find(item => item.current) || group[0];
        const type = recordNames[latest.ref.object_type] ?? '项目版本记录';
        const pinned = latest.ref.object_type === 'business_requirement' && list(data.works).filter(work =>
          !module || work.moduleId === module.id).some(work => equalRef(work.documentRefs?.projectRequirementRef, latest.ref));
        const scope = modulePath(itemModule(latest));
        const title = latest.title || scope.split(' / ').at(-1) || type;
        return section(title, `<p class="studio-version-scope">${escape([scope, type].filter(Boolean).join(' · '))} · ${group.length} 版${pinned ? ' · 有工作固定现行版' : ''}</p>` +
          rows(group.map(item => row(item.title && item.title !== title ? item.title : item.current ? '现行版' : '历史版', '',
            readButton(item, '阅读此版本') + (readRecord ? studioButton(selectedIds.includes(item.id) ? '移出比较' : '加入比较',
              'compare:' + encodeURIComponent(item.id), 'text-button studio-version-pick-action') : ''),
            `<div class="studio-fact-meta">${revision(item.ref)}</div>`)).join('')) +
          `<details class="studio-secondary studio-version-identity"><summary>对象标识</summary><code>${escape(latest.ref.object_id)}</code></details>`);
      }).join('') : empty('这一范围的已读取索引未列出版本。')}</div>`;
  }

  const present = value => value != null && value !== '' && (!Array.isArray(value) || value.length > 0);
  const anchorId = index => `studio-document-section-${index + 1}`;
  const bodyField = (title, value, anchor = '', segment = '') => present(value) ?
    `<section class="studio-doc-field"><h2 ${anchor ? `id="${anchor}" tabindex="-1"` : ''}>${escape(title)}</h2>
      <div ${segment ? `data-document-segment="${escape(segment)}"` : ''}>${valueMarkup(value)}</div></section>` : '';

  function valueMarkup(value) {
    if (Array.isArray(value)) return `<ul class="studio-text-list">${value.map(part => `<li>${valueMarkup(part)}</li>`).join('')}</ul>`;
    if (value && typeof value === 'object') return `<dl class="studio-exact">${Object.entries(value).map(([field, part]) =>
      `<div><dt>${escape(field)}</dt><dd>${valueMarkup(part)}</dd></div>`).join('')}</dl>`;
    return `<div class="studio-doc-prose">${escape(value ?? '')}</div>`;
  }

  function textualSections(text) {
    const sections = [{ title: '', blocks: [] }];
    let lines = [];
    let fenced = false;
    const blocks = () => sections.at(-1).blocks;
    const flush = () => {
      if (!lines.length) return;
      blocks().push({ lines, code: fenced });
      lines = [];
    };
    for (const line of text.split(/\r\n?|\n/)) {
      const fence = fenced ? /^ {0,3}```\s*$/.test(line) : /^ {0,3}```[^`]*$/.test(line);
      if (fence) { flush(); fenced = !fenced; continue; }
      const title = !fenced && /^(#{1,6})[ \t]+(.+)$/.exec(line);
      if (title) {
        flush();
        sections.push({ title: title[2], blocks: [] });
      } else if (!fenced && !line.trim()) flush();
      else lines.push(line);
    }
    flush();
    return sections;
  }

  function textMarkup(block) {
    const { lines } = block;
    if (block.code) return `<pre tabindex="0" aria-label="代码"><code>${escape(lines.join('\n'))}</code></pre>`;
    const bullet = /^\s*[-*+]\s+(.+)$/;
    if (lines.every(line => bullet.test(line))) {
      return `<ul class="studio-text-list">${lines.map(line => `<li>${escape(line.match(bullet)[1])}</li>`).join('')}</ul>`;
    }
    return `<p class="studio-doc-prose">${escape(lines.join('\n'))}</p>`;
  }

  function recordFields(record, item) {
    switch (sourceOf(item)) {
      case 'business-requirement':
        return [['目标', record.goal], ['本次范围', record.scope], ['完成标准', record.criteria], ['非目标', record.nonGoals],
          ['安排', list(record.plan).map(planLabel)], ['仍待核对', record.assumptions]];
      case 'business-module':
        return [['职责', record.responsibility], ['直接依赖的模块标识', list(record.dependencies)]];
      case 'semantic-record':
        return [['摘要', record.summary], ...Object.entries(record.sections ?? {}), ['仍待核对', record.unknowns]];
      default:
        return exactRecordFields(record, item.ref.object_type);
    }
  }

  function exactRecordFields(record, type) {
    switch (type) {
      case 'business_module_presentation':
        return [['显示名称', record.name], ['简称', record.shortLabel], ['父模块', record.parentId],
          ['显示顺序', record.order], ['已归档', record.archived == null ? null : record.archived ? '是' : '否']];
      case 'project_module_package':
        return [['包版本', record.version], ['制品摘要', record.artifactDigest], ['依赖包所用版本', record.dependencies]];
      case 'project_combination_candidate':
        return [['提出理由', record.reason], ['依赖检查', record.dependencyStatus], ['组合资格', record.qualification],
          ['独立联验资格', record.evidence && { 状态: record.evidence.state, 原因: record.evidence.reason ?? '—' }],
          ['模块覆盖', record.coverage], ['待处理问题', record.issues]];
      case 'project_combination_lock':
        return [['已纳入模块', Object.keys(record.packages ?? {})],
          ['部署状态', record.deployment?.state === 'unrequested' ? '尚未请求部署' : record.deployment?.state]];
      case 'project_combination_decision':
        return [['采用决定', record.proofSource === 'local-console-confirmation' ? '本地控制台确认' : record.proofSource],
          ['理由', record.packet?.reason], ['目标组合摘要', record.packet?.basisDigest ?? record.packet?.basis_digest]];
      case 'module_adoption':
        return [['决定', record.decision ?? record.disposition], ['理由', record.reason], ['目标组合摘要', record.basisDigest]];
      case 'project_outcome_review':
        return [['确认内容', record.note], ['确认的成果', record.artifactPath], ['状态', record.state]];
      case 'project_work_source':
        return [['来源状态', record.hostState], ['回合', record.turn], ['结束序号', record.endSeq], ['文件', record.artifacts]];
      default:
        return [['名称', record.title ?? record.name], ['目标', record.goal], ['状态', record.state ?? record.phase],
          ['理由', record.reason], ['摘要', record.summary]];
    }
  }

  function exactContent(record, item, withToc = false, query = '') {
    const sections = sourceOf(item) === 'project-document' ? textualSections(typeof record.body === 'string' ? record.body : '') : null;
    const fields = sections ?? recordFields(record, item).filter(([, value]) => present(value)).map(([title, value]) => ({ title, value }));
    const filter = query.trim().toLocaleLowerCase();
    const matching = fields.map((field, index) => ({ field, index })).filter(({ field }) =>
      !filter || [field.title, field.blocks?.map(block => block.lines.join('\n')).join('\n') ?? JSON.stringify(field.value)]
        .some(value => value?.toLocaleLowerCase().includes(filter)));
    const toc = withToc && matching.filter(({ field }) => field.title).length > 1 ?
      `<nav class="studio-doc-toc" aria-label="文档目录"><ul>${matching.map(({ field, index }) => field.title ?
        `<li>${studioButton(field.title, 'doc-section:' + index, 'text-button')}</li>` : '').join('')}</ul></nav>` : '';
    const body = matching.map(({ field, index }) => {
      const anchor = withToc ? anchorId(index) : '';
      const segment = withToc ? `document:${item.ref.digest}:${index}` : '';
      if (!sections) return bodyField(field.title, field.value, anchor, segment);
      const title = field.title ? `<h2 ${anchor ? `id="${anchor}" tabindex="-1"` : ''}>${escape(field.title)}</h2>` : '';
      return title || field.blocks.length ? `<section class="studio-doc-field">${title}<div ${segment ? `data-document-segment="${escape(segment)}"` : ''}>
        ${field.blocks.map(textMarkup).join('')}</div></section>` : '';
    }).join('');
    return body ? toc ? `<div class="studio-doc-content">${toc}<div class="studio-doc-sections">${body}</div></div>` : body :
      empty(filter ? '此版本正文中没有匹配的章节。' : '这条记录没有可读正文。');
  }

  async function readExact(ref, data, epoch = readEpoch) {
    if (!readable(data) || !exactRef(ref, data.projectId)) throw new Error('record unavailable');
    const originalBinding = bindingFor(data);
    const startedAt = data.asOf;
    const response = await readRecord(ref);
    const latest = projection();
    if (!alive || !readable(latest) || originalBinding !== bindingFor(latest) || epoch !== readEpoch ||
      response?.schema !== 'project-continuity-record/1' || response.projectId !== data.projectId ||
      response.storeId !== data.storeId || !exactRef(response.ref, data.projectId) || !equalRef(ref, response.ref) ||
      !atLeast(response.asOf, startedAt) || (response.source?.commitSeq != null && !atLeast(response.asOf, response.source.commitSeq)) ||
      !response.record || typeof response.record !== 'object' || Array.isArray(response.record)) {
      throw new Error('projection mismatch');
    }
    return response;
  }

  function visibleResponse(target, data) {
    const response = target?.response;
    return response && readable(data) && !deniedRevisions.has(stamp(target.item.ref)) && target.epoch === readEpoch && target.state === 'available' &&
      (target.item.ref.object_type !== 'semantic_record' || atLeast(response.asOf, data.asOf)) ? response : null;
  }

  function hasText(record, item) {
    switch (sourceOf(item)) {
      case 'business-requirement': return typeof record.goal === 'string' && record.goal.trim() !== '';
      case 'project-document': return typeof record.body === 'string' && record.body.trim() !== '';
      default: return recordFields(record, item).some(([, value]) => present(value));
    }
  }

  async function readTarget(target, data) {
    const request = {};
    const epoch = readEpoch;
    const key = stamp(target.item.ref);
    latestRead.set(key, request);
    const currentRead = () => alive && epoch === readEpoch && bindingFor(data) === scope && latestRead.get(key) === request;
    Object.assign(target, { request, epoch, state: 'loading', response: null, hideIndex: false });
    try {
      const response = await readExact(target.item.ref, data, epoch);
      if (target.request !== request) return;
      target.response = response;
      target.state = 'available';
      if (currentRead()) deniedRevisions.delete(key);
      if (hasText(response.record, target.item) && visibleResponse(target, projection())) reviewed.add(stamp(target.item.ref));
    } catch (error) {
      if (target.request !== request) return;
      target.state = error?.message === 'projection mismatch' ? 'mismatch' : 'unavailable';
      target.hideIndex = [401, 403, 404].includes(error?.status);
      if (target.hideIndex && currentRead()) deniedRevisions.add(key);
      if (epoch === readEpoch) reviewed.delete(stamp(target.item.ref));
    } finally {
      if (latestRead.get(key) === request) latestRead.delete(key);
    }
  }

  async function load(reader, initial = false) {
    const data = projection();
    const loading = readTarget(reader, data);
    render();
    if (initial) focus('#studio-document-title', true);
    await loading;
    if (alive && panel === reader) {
      render();
      if (initial && reader.origin?.anchor && visibleResponse(reader, projection())) {
        focus(['#' + reader.origin.anchor, '#studio-document-title'], 'nearest');
      }
    }
  }

  function openItem(item, trigger, origin) {
    const data = projection();
    if (!alive || !data || !exactRef(item?.ref, data.projectId)) return false;
    const reader = { page: 'read', item, trigger, origin, parent: panel, state: 'loading' };
    panel = reader;
    return load(reader, true);
  }

  function openReference(ref, origin = {}) {
    const data = projection();
    if (!readable(data) || !exactRef(ref, data.projectId)) return false;
    if (bindingFor(data) !== scope) sync(data);
    return openItem({ ref: { ...ref } }, origin.trigger, origin);
  }

  function recordSources(record, item) {
    const named = [
      ['moduleRef', '保存时固定的模块说明'], ['projectRequirementRef', '保存时固定的项目需求'],
      ['requirementRef', '模块登记固定的项目需求'], ['projectArchitectureRef', '保存时固定的项目架构'],
      ['moduleArchitectureRef', '保存时固定的模块架构'], ['requirementsRef', '固定的项目需求'],
      ['basisRef', '引用的项目需求'], ['checkerRef', '独立检查引用'], ['candidateRef', '采用的组合候选'],
      ['decisionRef', '组合采用决定'], ['previousRef', '前一份组合锁'], ['baseLockRef', '采用前的组合锁'],
      ['artifactRef', '登记的制品引用'],
    ];
    const linked = named.filter(([field]) => Object.hasOwn(record, field)).map(([field, title]) => pin(record[field], title));
    if (item.ref.object_type === 'project_combination_lock' && record.basis?.requirementsRef) {
      linked.push(pin(record.basis.requirementsRef, '组合锁固定的项目需求'));
    }
    if (['project_combination_lock', 'project_combination_candidate'].includes(item.ref.object_type)) {
      for (const [moduleId, packageRef] of Object.entries(record.packages ?? {})) {
        const moduleName = modulePath(moduleId);
        linked.push(pin(packageRef, moduleName ? `${moduleName} 的固定模块包` : '固定模块包'));
      }
    }
    if (item.ref.object_type === 'project_module_package') {
      const lineage = record.integrationLineage;
      const parents = list(lineage?.parentPackageRefs);
      if (!parents.length) linked.push(row('整合谱系', '当前记录没有可回读的整合父包。'));
      for (const [index, ref] of parents.entries()) linked.push(pin(ref, `整合父包 ${index + 1}`));
      if (lineage) linked.push(pin(lineage.attemptRef, '产生整合包的尝试'), pin(lineage.inputManifestRef, '联验所用的输入清单'));
    }
    return linked.join('');
  }

  function architectureRelationships(record, kind, moduleId, item) {
    if (!record || !['architecture', 'module-definition'].includes(kind)) return '';
    const canOpenModule = moduleId && currentModule(moduleId);
    if (item.ref.object_type === 'business_module' && Array.isArray(record.dependencies)) {
      return `<figure class="studio-doc-architecture"><figcaption><h2>本版本声明的直接依赖</h2></figcaption>
        ${record.dependencies.length ? `<ul>${record.dependencies.map(id =>
          `<li><strong>${escape(modulePath(moduleId) || '本模块')}</strong><span>依赖 →</span><strong>${escape(modulePath(id) || '未读到模块名称')}</strong></li>`).join('')}</ul>` :
          '<p>此版本未声明直接依赖。</p>'}
        ${canOpenModule ? studioButton('查看模块当前关系', 'module-relations:' + encodeURIComponent(moduleId), 'text-button') : ''}
      </figure>`;
    }
    return `<section class="studio-doc-architecture"><h2>架构关系</h2><p>此版本未附可复现的关系明细。</p>
      ${canOpenModule ? studioButton('查看模块当前关系', 'module-relations:' + encodeURIComponent(moduleId), 'text-button') :
        button('查看项目当前关系', 'navigate:project-relations', 'text-button')}</section>`;
  }

  function documentPage(data, reader) {
    const item = reader.item;
    if (!ready(data) || !exactRef(item.ref, data.projectId) || deniedSide(reader)) return unavailable(reader);
    const response = visibleResponse(reader, data);
    const record = response && hasText(response.record, item) ? response.record : null;
    const head = headFor(data, item.ref);
    const inIndex = reader.hideIndex ? null : [...items(data), ...list(data.versions)].find(value => equalRef(value.ref, item.ref));
    const kind = record?.kind ?? record?.record_type ?? kindOf(inIndex ?? { ref: item.ref });
    const modulePresentation = item.ref.object_type === 'business_module_presentation';
    const moduleId = record?.moduleId ?? inIndex?.moduleId ?? (kind === 'module-definition' || modulePresentation ? item.ref.object_id : null);
    const scope = moduleId ? modulePath(moduleId) || '模块范围' : '项目范围';
    const own = sourceOf(item) === 'project-document' ? current(data, kind, moduleId) : null;
    const currentKnown = head && (!response || atLeast(data.asOf, response.asOf)) ? equalRef(head.ref, item.ref) : response?.current;
    const revisions = (head ? [head, ...list(data.versions)] : list(data.versions)).filter((value, index, entries) =>
      sameObject(value.ref, item.ref) && !equalRef(value.ref, item.ref) && entries.findIndex(entry => equalRef(entry.ref, value.ref)) === index);
    const draft = drafts.get(keyFor(kind, moduleId));
    const isWritableHead = own && record && equalRef(own.ref, item.ref) && currentKnown;
    const edit = isWritableHead && canWrite(data, kind, moduleId) ?
      studioButton(draft ? '继续编辑' : '修订正文', writer(kind, moduleId), 'btn primary') : '';
    const editNotice = isWritableHead && !available(SAVE) ? empty(limitation(SAVE)) :
      isWritableHead && moduleId && currentModule(moduleId)?.archived ? empty('此模块已归档。') : '';
    const related = response ? recordSources(response.record, item) : '';
    const title = record?.title || inIndex?.title || record?.name || record?.shortLabel || recordNames[item.ref.object_type];
    const source = sourceLabel(item);
    const currentLabel = currentKnown === true ? '当前版本' : currentKnown === false ? '历史版本' : '当前性待核对';
    const loading = reader.state === 'loading' && reader.epoch === readEpoch;
    const readerSearch = record ? `<div class="studio-document-body-search" data-studio-form="project-document-catalog">
      <label>查找正文<input type="search" name="documentQuery" value="${escape(reader.query ?? '')}" placeholder="标题或正文"></label>
    </div>` : '';
    const body = record ? exactContent(record, item, true, reader.query) : loading ? '<p role="status">正在读取精确版本…</p>' :
        (inIndex?.summary ? bodyField('索引摘要', inIndex.summary) : '') +
        empty(response ? '已核对来源，此记录暂无可展示的正文字段。' : !readRecord ? '当前连接未提供按版本读取的正文。' :
          reader.state === 'mismatch' ? '返回记录的范围或版本与请求不一致。' : '此引用当前不可用。') +
        (readRecord ? studioButton('重新读取正文', 'doc-retry', 'btn') : '');
    return `<div class="project-workbench-page studio-full-document studio-document-reader">
      ${backButton(reader)}
      <header class="project-workbench-heading studio-page-head"><div>
        <h1 id="studio-document-title" tabindex="-1">${escape(title)}</h1>
        <p class="studio-document-context">${escape(scope)} · ${escape(label({ kind, moduleId }))}</p>
        <div class="studio-document-status">${revision(item.ref)} <span>${currentLabel}</span>
          ${!record ? `<span role="status">${loading ? '读取中' : '正文不可用'}</span>` : ''}</div></div>
        <div class="studio-panel-actions">${edit}${record && head && !equalRef(item.ref, head.ref) ?
          readButton(head, '查看当前版本') + compareButton(item, head, '所阅版本', '项目当前', '与现行版本比较') : ''}</div></header>
      ${editNotice}
      ${readerSearch}<article class="studio-doc-body" aria-label="文档正文">${body}</article>
      ${architectureRelationships(record, kind, moduleId, item)}
      ${related ? section('保存时采用的依据', rows(related)) : ''}
      <details class="studio-secondary" data-studio-disclosure="document-source"><summary>来源与版本</summary>${exact(item.ref)}
        <p>${escape(source)} · 项目 ${escape(item.ref.project_id)} · 类型 ${escape(item.ref.object_type)}</p>
        ${record && copyableTypes.has(item.ref.object_type) ? studioButton('复制版本引用', 'doc-copy', 'text-button') : ''}
        ${response ? `<p>读取水位 ${escape(response.asOf)}${typeof response.current === 'boolean' ?
          ` · ${response.current ? '该水位的现行版本' : '该水位的历史版本'}` : ''}</p>` : ''}
        ${response?.source?.commitSeq ? `<p>保存水位 ${escape(response.source.commitSeq)}${response.source.principalId ? ` · 保存者 ${escape(response.source.principalId)}` : ''}</p>` : ''}
        ${revisions.length ? rows(revisions.map(revision => row(revision.title || label(revision), equalRef(head?.ref, revision.ref) ? '项目索引现行' : '历史版本',
          readButton(revision, '阅读此版本') + compareButton(item, revision, '所阅版本', '选定的历史或现行版本', '与此版本比较'), refText(revision.ref))).join('')) : ''}
        <p>${partial(data, 'versions') ? '项目版本索引有截断。' : ''}此对象的版本列表来自目录水位 ${escape(data.asOf)}，本次读取 ${revisions.length} 个其他修订。</p></details>
    </div>`;
  }

  const changeId = index => `studio-document-change-${index + 1}`;
  const shownLines = lines => lines.length ? `<div class="studio-doc-prose">${escape(lines.join('\n'))}</div>` : empty('无对应行。');
  const changeLabels = { added: '新增', changed: '修改', removed: '移除', unchanged: '一致' };

  function comparisonFields(record, item) {
    const title = record.title ?? record.name;
    const fields = present(title) ? [{ key: 'record-title', title: '标题', value: title }] : [];
    const indexes = new Map();
    const append = (heading, value, index, blocks = false) => {
      if (!present(value)) return;
      const occurrence = indexes.get(heading) ?? 0;
      indexes.set(heading, occurrence + 1);
      fields.push({ key: JSON.stringify([heading, occurrence]), title: heading, value, index, blocks });
    };
    if (sourceOf(item) === 'project-document') {
      for (const [index, section] of textualSections(record.body ?? '').entries()) append(section.title || '正文', section.blocks, index, true);
    } else {
      for (const [index, [heading, value]] of recordFields(record, item).filter(([, value]) => present(value)).entries()) {
        append(heading, value, index);
      }
    }
    return fields;
  }

  function fieldPairs(left, right) {
    const byKey = new Map(right.map(field => [field.key, field]));
    const shared = left.map(field => [field, byKey.get(field.key)]);
    const leftKeys = new Set(left.map(field => field.key));
    return shared.concat(right.filter(field => !leftKeys.has(field.key)).map(field => [undefined, field]));
  }

  function differenceList(entry, first, second, hasAffectedWorks, controls) {
    const fields = [first, second].map(({ response, item }) => comparisonFields(response.record, item));
    const pairs = fieldPairs(...fields).map(([before, after]) => {
      const type = !before ? 'added' : !after ? 'removed' : JSON.stringify(before.value) === JSON.stringify(after.value) ? 'unchanged' : 'changed';
      return { before, after, title: (before ?? after).title, type };
    });
    const changes = pairs.filter(pair => pair.type !== 'unchanged');
    const visible = entry.showAll ? pairs : changes;
    const sectionMarkup = field => !field ? empty('此版本未提供这一项。') : field.blocks ? field.value.map(textMarkup).join('') : valueMarkup(field.value);
    const blocks = visible.map(({ before, after, title, type }, index) => `<section class="studio-doc-diff-block" data-doc-change="${type}">
      <h2 id="${changeId(index)}" tabindex="-1">${escape(title)} <span class="studio-doc-change-label">${changeLabels[type]}</span></h2>
      <div class="studio-doc-compare-versions">${[before, after].map((field, index) => {
        const side = index === 0 ? first : second;
        const anchor = field?.index == null ? 'studio-document-title' : anchorId(field.index);
        return `<div><h4>${escape(side.role)}</h4>
          <div ${field ? `data-document-segment="${escape(`compare:${side.item.ref.digest}:${field.key}`)}"` : ''}>${sectionMarkup(field)}</div>
          ${field ? readButton({ ref: side.item.ref }, '阅读本节原文', {
            key: `compare-source:${side.item.ref.digest}:${field.key}`, label: '返回这处对照', anchor,
          }) : ''}</div>`;
      }).join('')}</div>
      ${hasAffectedWorks ? studioButton('查看哪些工作固定了这两版', 'doc-affected:' + index, 'text-button') : ''}
    </section>`);
    const outline = visible.length > 1 ? `<nav class="studio-doc-change-index" aria-label="对照章节"><ul>${visible.map(({ title }, index) =>
      `<li>${studioButton(title, `doc-change:${index}`, 'text-button')}</li>`).join('')}</ul></nav>` : '';
    return `<section class="studio-doc-diff" aria-label="正文对照">
      ${blocks[0] ?? empty('已读取的正文和标题一致。')}
      <div class="studio-doc-diff-tools">${controls}${outline}</div>
      ${blocks.slice(1).join('')}</section>`;
  }

  function sideSummary(side, response, index, { showBody, sharedTitle }) {
    const { item, role } = side;
    const title = response?.record.title || response?.record.name;
    const loading = side.state === 'loading' && side.epoch === readEpoch;
    const versionRole = role === '本工作使用' ? '工作固定' : role;
    return `<section class="studio-doc-compare-side" aria-label="${escape(role)}">
      <p class="studio-doc-version-role">${escape(versionRole)}${!side.hideIndex ? revision(item.ref) : ''}</p>
      ${title && title !== sharedTitle ? `<p class="studio-doc-side-title">${escape(title)}</p>` : ''}
      ${response ? readButton({ ref: item.ref }, '阅读此版本', { key: `compare-side-${index}`, label: '返回版本对照' }) :
        `<p class="studio-caption" role="status">${loading ? '正在读取…' : '此引用当前不可用。'}</p>`}
      ${response && showBody ? exactContent(response.record, item) : ''}
    </section>`;
  }

  function comparisonSources(sides, reason) {
    const sources = sides.filter(side => side.response).map(({ role, item, response }) =>
      `<section><h3>${escape(role)} ${revision(item.ref)}</h3>${exact(item.ref)}
      <p>${escape(sourceLabel(item))} · 读取水位 ${escape(response.asOf)}${typeof response.current === 'boolean' ?
        ` · ${response.current ? '该水位的现行版本' : '该水位的历史版本'}` : ''}</p>
      ${response.source?.commitSeq ? `<p>保存水位 ${escape(response.source.commitSeq)}</p>` : ''}</section>`).join('');
    return `<details class="studio-secondary studio-doc-comparison-sources" data-studio-disclosure="comparison-sources">
      <summary>版本与来源</summary>${sources}<h3>修订原因</h3>
      <p>${typeof reason === 'string' && reason.trim() ? escape(reason) : '未记录修订原因'}</p></details>`;
  }

  function comparisonWorks(data, entry, verified) {
    const refs = verified.filter(side => side.response).map(side => side.item.ref);
    const documentPinType = new Set(['business_requirement', 'project_document', 'business_module', 'business_module_presentation']);
    if (!refs.length || !documentPinType.has(refs[0].object_type)) return null;
    const matches = list(data.works).flatMap(work => {
      const workReferences = [...Object.values(work.documentRefs ?? {}), work.moduleRef, work.modulePresentationRef];
      const used = refs.find(ref => workReferences.some(candidate => equalRef(candidate, ref)));
      return used ? [{ work, used }] : [];
    });
    const coverage = !Array.isArray(data.works) || partial(data, 'works') || partial(data, 'project_work') ?
      '工作索引有缺口，本节覆盖已读取的工作。' : '按工作记录中保存的固定引用列出。';
    const workRows = matches.map(({ work, used }) => {
      const title = work.title || work.goal;
      const path = modulePath(work.moduleId) || '归属待读取';
      const description = work.goal && work.goal !== title ? work.goal : currentModule(work.moduleId)?.responsibility;
      return { work, used, title, path, description };
    });
    const content = workRows.length ? rows(workRows.map(({ work, used, title, path, description }) => {
      const peers = workRows.filter(item => item.title === title);
      const samePath = peers.filter(item => item.path === path);
      const uncertain = samePath.filter(item => item.description === description).length > 1;
      const context = samePath.length > 1 && description ? path + ' · ' + description : path;
      const identity = uncertain ? `<details><summary>查证工作身份</summary><code>${escape(work.id)}</code></details>` : '';
      const action = peers.length > 1 ? '打开原工作 · ' + path : '打开原工作';
      const accessible = peers.length > 1 ? '打开原工作 · ' + context + (uncertain ? ' · ' + work.id : '') : undefined;
      return row(title, path, studioButton(action, 'work:' + encodeURIComponent(work.id), 'text-button', accessible),
        (description ? `<p>${escape(description)}</p>` : '') + `<small>工作固定 ${revision(used)}</small>` + identity);
    }).join('')) :
      empty('已读取的工作中未见与这两版匹配的固定引用。');
    const returnLink = entry.affectFrom != null ?
      studioButton('返回刚才的差异', 'doc-change:' + entry.affectFrom, 'text-button') : '';
    return { matches, html: `<section class="studio-doc-affected"><h2 id="studio-doc-affected" tabindex="-1">工作固定的版本</h2>
      <p>${coverage}</p>${content}${returnLink}</section>` };
  }

  function comparisonPage(data, entry) {
    if (!ready(data) || entry.sides.some(side => !exactRef(side.item.ref, data.projectId))) {
      return unavailable(entry);
    }
    const sides = (entry.swapped ? [...entry.sides].reverse() : entry.sides).map(side =>
      deniedSide(side) ? { ...side, hideIndex: true } : side);
    const ordered = sides.map(side => ({ ...side, response: visibleResponse(side, data) }));
    const [left, right] = ordered;
    const both = ordered.every(side => side.response && hasText(side.response.record, side.item));
    const head = headFor(data, entry.sides[1].item.ref)?.ref;
    const headMoved = head && entry.headAtStart && !equalRef(head, entry.headAtStart);
    const availableHead = head && !equalRef(head, entry.sides[1].item.ref) && !equalRef(head, entry.sides[0].item.ref);
    const settled = entry.sides.every(side => side.state !== 'loading' || side.epoch !== readEpoch);
    if (settled && sides.every(side => side.hideIndex)) return unavailable(entry);
    const reason = visibleResponse(entry.sides[1], data)?.record.revisionReason;
    const [leftTitle, rightTitle] = ordered.map(side => side.response?.record.title || side.response?.record.name);
    const sharedTitle = leftTitle && leftTitle === rightTitle ? leftTitle : '';
    const title = entry.origin?.title || sharedTitle || '比较固定版本';
    const context = [entry.origin?.context, sharedTitle].filter((value, index, all) =>
      value && value !== title && all.indexOf(value) === index).map(escape).join(' / ');
    const affected = both ? comparisonWorks(data, entry, ordered) : null;
    const risk = both && entry.origin?.workVersionRisk && differentVersions(data, entry.sides[0].item.ref, head);
    const controls = `<div class="studio-panel-actions studio-doc-compare-controls" aria-label="版本对照选项">
      ${both ? studioButton(entry.showAll ? '只看变化' : '显示全部章节', 'doc-compare-all', 'text-button') +
        studioButton('交换两侧', 'doc-compare-swap', 'text-button') : ''}
      ${availableHead && !sides.some(side => side.hideIndex) ? studioButton('改用项目索引现行版比较', 'doc-compare-current', 'text-button') : ''}
      ${settled && !both ? studioButton('重新读取所选版本', 'doc-retry', 'text-button') : ''}</div>`;
    return `<div class="project-workbench-page studio-full-document studio-document-reader studio-document-comparison">
      <header class="project-workbench-heading studio-page-head"><div>
        <h1 id="studio-document-title" tabindex="-1">${escape(title)}</h1>
        <div class="studio-doc-context-line">${context ? `<p class="studio-doc-context">${context}</p>` : ''}
          ${risk ? versionRisk(entry.sides[0].item.ref, head, { showVersions: false,
            kept: decidedToKeep(data, entry.origin.workRef, entry.sides[0].item.ref, head) }) : ''}</div>
      </div>${backButton(entry)}</header>
      ${headMoved && !sides.some(side => side.hideIndex) ? `<p class="studio-source-notice" role="status">项目现行已推进到 ${refText(head)}，本比较保留原先选定的两个版本。</p>` : ''}
      <div class="studio-doc-compare-summary" ${both ? 'data-compact-compare' : ''}>
        <div class="studio-doc-compare-versions studio-doc-compare-head" aria-label="对照版本">${ordered.map((side, index) =>
          sideSummary(side, side.response, index, { showBody: !both, sharedTitle })).join('')}</div>
      </div>
      ${both && left.response.asOf !== right.response.asOf ? empty('两侧读取水位不同。差异依据固定正文，影响和采用仍需核对现行依据。') : ''}
      ${both ? differenceList(entry, left, right, affected?.matches.length, controls) + comparisonSources(ordered, reason) :
        controls + (settled ? empty('至少一侧正文无法核对，暂不生成差异。') : '<p role="status">正在读取两侧的固定版本…</p>')}
      ${affected?.html ?? ''}
    </div>`;
  }

  async function loadComparison(entry, initial = false) {
    const data = projection();
    const loading = entry.sides.map(side => readTarget(side, data).then(() => { if (alive && panel === entry) render(); }));
    render();
    if (initial) focus('#studio-document-title', true);
    await Promise.all(loading);
  }

  function openComparison(pair, trigger, previous = null) {
    const data = projection();
    if (!pair || !ready(data) || !pair.sides.every(side => exactRef(side.item.ref, data.projectId))) return false;
    const entry = { page: 'compare', trigger, origin: pair.origin, parent: previous ? previous.parent : panel,
      sides: pair.sides.map(side => ({ ...side, item: { ...side.item, ref: { ...side.item.ref } } })),
      headAtStart: headFor(data, pair.sides[1].item.ref)?.ref, showAll: previous?.showAll, swapped: previous?.swapped };
    panel = entry;
    return loadComparison(entry, true);
  }

  function architectureHeads(data, draft) {
    const head = moduleId => {
      const item = current(data, 'architecture', moduleId);
      if (item?.ref) return item.ref;
      return Array.isArray(data?.documents) && !catalogPartial(data) ? null : undefined;
    };
    return { project: head(null), module: draft.kind === 'requirement' ? head(draft.moduleId) : null };
  }

  const samePair = (a, b) => ['project', 'module'].every(key =>
    (a[key] === undefined) === (b[key] === undefined) && equalRef(a[key], b[key]));
  const architectureBase = draft => ({ requirement: draft.requirementRef, module: draft.expectedModuleRef });
  const sameArchitectureBase = (a, b) => equalRef(a.requirement, b.requirement) && equalRef(a.module, b.module);

  async function checkArchitecture(data, draft, first = false) {
    const arch = draft.arch;
    const attempt = { heads: architectureHeads(data, draft), base: architectureBase(draft), state: 'loading', show: !first };
    arch.check = attempt;
    render();
    try {
      const { project, module } = attempt.heads;
      if (project === undefined || module === undefined) {
        attempt.state = 'partial';
        return;
      }
      const readArchitecture = async (ref, moduleId) => {
        if (!ref) return null;
        const { record } = await readExact(ref, data);
        if (ref.object_type !== 'project_document' || record.kind !== 'architecture' ||
          (record.moduleId ?? null) !== moduleId || !Object.hasOwn(record, 'projectRequirementRef') ||
          !record.body?.trim?.() || (moduleId && (!record.moduleRef?.digest ||
          !Object.hasOwn(record, 'projectArchitectureRef')))) throw new Error('architecture unavailable');
        return record;
      };
      const [projectBody, moduleBody] = await Promise.all([
        readArchitecture(project, null), readArchitecture(module, draft.moduleId),
      ]);
      const validProject = body => Boolean(body && equalRef(body.projectRequirementRef, attempt.base.requirement));
      const compatibleProject = validProject(projectBody) ? project : null;
      const compatibleModule = moduleBody && equalRef(moduleBody.projectRequirementRef, attempt.base.requirement) &&
        equalRef(moduleBody.moduleRef, attempt.base.module) ? module : null;
      let inherited = compatibleProject;
      if (compatibleModule) {
        inherited = moduleBody.projectArchitectureRef;
        if (inherited && !validProject(equalRef(inherited, project) ? projectBody : await readArchitecture(inherited, null))) {
          throw new Error('inherited architecture unavailable');
        }
      }
      attempt.primary = { project: inherited ?? null, module: compatibleModule };
      attempt.projectOnly = compatibleProject && !equalRef(compatibleProject, inherited)
        ? { project: compatibleProject, module: null } : null;
      attempt.incompatible = Boolean(project && !compatibleProject || module && !compatibleModule);
      attempt.state = 'available';
      if (first && arch.check === attempt && sameArchitectureBase(attempt.base, architectureBase(draft))) {
        arch.active = { pins: attempt.primary, heads: attempt.heads, base: attempt.base };
      }
    } catch {
      attempt.state = 'failed';
    } finally {
      if (alive && panel?.draft === draft && arch.check === attempt) render();
    }
  }

  function architectureOptions(draft, state) {
    const { active, check, original } = draft.arch;
    if (check?.state !== 'available' || !samePair(check.heads, state.archHeads) ||
      !sameArchitectureBase(check.base, architectureBase(draft))) return [];
    const prior = active ?? original;
    const options = [
      ['current', check.primary, check.primary.project || check.primary.module ? '采用现行兼容架构' : '暂不关联架构'],
      ['project-only', check.projectOnly, '采用项目现行架构，暂不关联模块架构'],
      ['retain', state.archChanged && active?.heads && !samePair(active.pins, check.primary) ? active.pins : null, '保留编辑稿原架构'],
    ];
    return options.filter(([choice, pins]) => pins &&
      (choice === 'retain' || !active || !samePair(active.pins, pins) || state.archChanged)).map(([choice, pins, label]) => {
      const comparison = choice === 'retain' ? check.heads : pins;
      return { choice, pins, label, reviewed: [prior?.pins.project, prior?.pins.module, comparison.project, comparison.module]
        .every(ref => !ref || reviewed.has(stamp(ref))) };
    });
  }

  function architectureEditor(draft, state) {
    const { active, check, original } = draft.arch;
    const prior = active ?? original;
    const pairRows = (pair, prefix) => rows(
      pin(pair.project, prefix + '项目架构', '无固定引用。') +
      (draft.kind === 'requirement' ? pin(pair.module, prefix + '模块架构', '无固定引用。') : ''));
    const options = architectureOptions(draft, state);
    const checkIsCurrent = check && samePair(check.heads, state.archHeads) &&
      sameArchitectureBase(check.base, architectureBase(draft));
    const checked = checkIsCurrent && check.state === 'available';
    const notices = [
      state.archChanged ? '架构版本已变化，编辑稿仍保留。' : '',
      !active ? '保存前请选择架构依据。' : '',
      checkIsCurrent && check.state === 'loading' ? '正在核对架构版本…' : '',
      checkIsCurrent && check.state === 'partial' ? '当前索引未确认架构现行版本。' : '',
      checkIsCurrent && check.state === 'failed' ? '架构或上游版本目前不可读。' : '',
      checked && check.incompatible ? '部分现行架构与本模块固定的要求或说明版本不一致。' : '',
    ].filter(Boolean);
    return `<details class="studio-secondary studio-architecture-basis" ${!active || state.archChanged || check?.show ? 'open' : ''}>
      <summary>关联架构</summary>
      ${prior ? pairRows(prior.pins, active ? '编辑稿固定的' : '原文档固定的') : ''}
      ${notices.map(message => `<p class="studio-caption" role="status">${escape(message)}</p>`).join('')}
      ${!state.changed && !state.blocked && check?.state !== 'loading' ?
        studioButton('核对现行架构', 'doc-check-architecture', 'text-button') : ''}
      ${checked && check.show ? pairRows(check.heads, '当前') : ''}
      ${checked && check.show && !samePair(check.heads, check.primary) ? pairRows(check.primary, '可采用的') : ''}
      ${check?.show && options.length ? `<div class="studio-panel-actions">${options.map(option =>
        option.reviewed ? studioButton(option.label, 'doc-select-architecture:' + option.choice, 'btn') : '').join('')}</div>
        ${options.some(option => !option.reviewed) ? empty('请先打开需要比较的架构正文。') : ''}` : ''}
    </details>`;
  }

  function editState(data, draft) {
    const { kind, moduleId, expectedRef, expectedModuleRef } = draft;
    const module = moduleId ? currentModule(moduleId) : null;
    const item = current(data, kind, moduleId);
    const requirementRef = moduleId ? module?.requirementRef : data?.requirement?.ref;
    const blocked = !ready(data) || (moduleId && (!module || module.archived)) || !canWrite(data, kind, moduleId);
    const textChanged = !equalRef(expectedRef, item?.ref);
    const changed = textChanged || !equalRef(expectedModuleRef, module?.ref) ||
      !equalRef(draft.requirementRef, requirementRef);
    const reviewRequired = [
      [expectedRef, item?.ref],
      [expectedModuleRef, module?.ref],
      [draft.requirementRef, requirementRef],
    ].some(([before, after]) => !equalRef(before, after) && after && !reviewed.has(stamp(after)));
    const archHeads = draft.arch ? architectureHeads(data, draft) : null;
    const selectedHeads = draft.arch?.active?.heads;
    const archChanged = Boolean(selectedHeads && !samePair(selectedHeads, archHeads));
    return { item, module, requirementRef, blocked, changed, textChanged, reviewRequired, archHeads, archChanged,
      archBlocked: Boolean(draft.arch && (!draft.arch.active || archChanged)) };
  }

  function conflictVersions(data, draft, state) {
    return [
      draft.expectedRef ? visibleResponse(draft.base, data) : null,
      equalRef(state.item?.ref, draft.conflictCurrent?.item.ref) ? visibleResponse(draft.conflictCurrent, data) : null,
    ];
  }

  function mayUpdateBase(data, draft, state) {
    if (state.blocked || state.reviewRequired) return false;
    if (!state.textChanged) return true;
    const [base, latest] = conflictVersions(data, draft, state);
    return (!draft.expectedRef || (base && hasText(base.record, draft.base.item))) &&
      latest && hasText(latest.record, draft.conflictCurrent.item);
  }

  function conflictView(data, draft, state) {
    const [base, latest] = conflictVersions(data, draft, state);
    const selected = draft.conflictSide ?? 2;
    const labels = ['编辑基线', '现行正文', '我的修改'];
    const baseKnown = !draft.expectedRef || Boolean(base && hasText(base.record, draft.base.item));
    const latestKnown = Boolean(latest && hasText(latest.record, draft.conflictCurrent.item));
    const loading = draft.conflictCurrent?.state === 'loading' && draft.conflictCurrent.epoch === readEpoch;
    const selectedRecord = [baseKnown && base?.record, latestKnown && latest.record, draft][selected];
    const linesOf = record => [record.title, ...splitLines(record.body)];
    const changes = baseKnown && latestKnown ? threeWayChanges(base ? linesOf(base.record) : [], linesOf(latest.record), linesOf(draft)) : null;
    const versionState = (response, ref, missing) => response ? `${refText(ref)} · 读取水位 ${escape(response.asOf)}` :
      ref ? `${refText(ref)} · 此引用当前不可用。` : missing;
    return `<section class="studio-doc-conflict studio-doc-diff" aria-labelledby="studio-document-conflict-title">
      <h2 id="studio-document-conflict-title" tabindex="-1">核对并发编辑</h2>
      <ul class="studio-doc-conflict-sources"><li>编辑基线 · ${versionState(baseKnown && base, draft.expectedRef, '编辑开始时尚未创建正文。')}</li>
        <li>现行正文 · ${loading ? '正在读取现行版本…' : versionState(latestKnown && latest, state.item?.ref, '当前没有已核对的现行引用。')}</li>
        <li>我的修改 · 编辑稿</li></ul>
      <div class="studio-panel-actions">${!loading && state.item?.ref ? studioButton('核对三方版本', 'doc-review-conflict', 'btn') : ''}
        ${changes ? studioButton('按编辑稿更新差异', 'doc-conflict-refresh', 'text-button') : ''}</div>
      ${changes?.length ? `<ol class="studio-doc-conflict-changes">${changes.map(([before, current, mine], index) => `<li class="studio-doc-diff-block" data-doc-change="changed">
        <h3>差异 ${index + 1}</h3><div class="studio-doc-compare-versions studio-doc-three-way">${[before, current, mine].map((lines, side) =>
          `<div><h4>${labels[side]}</h4>${shownLines(lines)}</div>`).join('')}</div></li>`).join('')}</ol>` :
        empty(changes ? '三方使用同一标题和正文内容。' : '原版或现行正文缺少核对，暂不生成三方差异。')}
      <details class="studio-secondary" ${draft.conflictSide != null ? 'open' : ''}><summary>逐版看正文</summary>
        <div class="studio-panel-actions">${labels.map((label, index) => `<button type="button" class="text-button"
          data-action="project-studio:doc-conflict-side:${index}" aria-pressed="${selected === index}">${label}</button>`).join('')}</div>
        ${selectedRecord ? `<h3>${escape(selectedRecord.title)}</h3>${shownLines(splitLines(selectedRecord.body || ''))}` :
          empty(selected === 0 && !draft.expectedRef ? '编辑开始时尚未创建正文。' : '此引用当前不可用。')}
      </details></section>`;
  }

  async function reviewConflict(data, draft) {
    const state = editState(data, draft);
    if (!ready(data) || !state.textChanged || !state.item?.ref) return;
    const baseline = draft.expectedRef ? { item: { ref: draft.expectedRef } } : null;
    const latest = { item: state.item };
    draft.base = baseline;
    draft.conflictCurrent = latest;
    const loading = [baseline, latest].filter(Boolean).map(target => readTarget(target, data));
    render();
    await Promise.all(loading);
    if (alive && panel?.draft === draft) {
      render();
      focus('#studio-document-conflict-title', 'nearest');
    }
  }

  function editor(data, draft) {
    if (!ready(data)) return `<div class="project-workbench-page studio-full-document">${heading('编辑暂不可访问', '',
      studioButton('返回并保留编辑稿', 'doc-back', 'text-button'))}${readState(data, '文档')}</div>`;
    const state = editState(data, draft);
    const { kind, moduleId, expectedRef, requirementRef } = draft;
    const title = (expectedRef ? '修订' : '添加') + label(draft);
    const conflict = state.changed ? `<div class="studio-source-notice" role="status">已读取的依据有变化，编辑稿仍保留。
      ${state.item && !equalRef(expectedRef, state.item.ref) ? readButton(state.item, '阅读项目索引现行版') : ''}
      ${state.module?.ref && !equalRef(draft.expectedModuleRef, state.module.ref) ?
        readButton(state.module, '阅读变更后的模块说明') : ''}
      ${state.requirementRef && !equalRef(requirementRef, state.requirementRef) ?
        readButton({ ref: state.requirementRef, title: '当前项目需求' }, '阅读变更后的需求') : ''}
      ${mayUpdateBase(data, draft, state) ? studioButton('用已核对依据继续编辑', 'doc-update-base', 'btn') : ''}</div>` : '';
    const imported = draft.imported;
    const blockedMessage = !available(SAVE) ? limitation(SAVE) :
      moduleId && (!state.module || state.module.archived) ? '模块暂不可编辑。' :
        !state.item && catalogPartial(data) ? '当前索引未确认此文档的现行版本。' : '';
    return `<div class="project-workbench-page studio-full-document">${heading(title,
      moduleId ? state.module?.name : '项目范围', studioButton('返回并保留编辑稿', 'doc-back', 'text-button'))}
      ${blockedMessage ? empty(blockedMessage) : ''}${conflict}${state.textChanged ? conflictView(data, draft, state) : ''}
      <form class="studio-form studio-document-editor" data-studio-form="project-document">
        <label>标题<input name="title" required ${draft.submitting ? 'readonly' : ''} value="${escape(draft.title)}"></label>
        <label>正文 <span>最多 ${BODY_LIMIT} 字</span><textarea name="body" rows="16" required ${draft.submitting ? 'readonly' : ''}>
${escape(draft.body)}</textarea></label>
        ${kind === 'architecture' && !moduleId ? `<details class="studio-secondary studio-product-template">
          <summary>插入产品进展声明格式（product-progress/1）</summary>
          <p>每个对象需要唯一的 id 和名称 title。dependsOn 填上游对象 ID，criterionIds 填验收条件 ID，workIds 填关联工作 ID。</p>
          <pre>${escape(productDeclarationExample)}</pre>
          ${studioButton('插入到正文末尾', 'doc-insert-product-template', 'btn')}</details>` : ''}
        <details class="studio-secondary" ${imported || draft.importError ? 'open' : ''}><summary>从文本文件导入</summary>
          <label>选择 UTF-8 编码的 .md 或 .txt 文件<input type="file" name="documentFile" accept=".md,.txt" ${draft.submitting ? 'disabled' : ''}></label>
          ${draft.importError ? `<p role="alert">${escape(draft.importError)}</p>` : ''}
          ${imported ? `<h3 tabindex="-1" id="studio-document-import">预览 ${escape(imported.name)}</h3>
            <div class="studio-doc-import-preview">${valueMarkup(imported.text)}</div>
            ${studioButton('使用此文件正文', 'doc-import-apply', 'btn')}${studioButton('保留原编辑稿', 'doc-import-cancel', 'text-button')}` : ''}</details>
        <div class="studio-document-editor-basis">${expectedRef ? readButton({ ref: expectedRef, kind, moduleId, title: '编辑起始版本' }, '阅读编辑起始版本') : ''}
          ${requirementRef ? readButton({ ref: requirementRef, title: '保存所依据的项目需求' }, '阅读保存所依据的项目需求') :
            empty('当前编辑没有固定的项目需求引用。')}</div>
        ${draft.arch ? architectureEditor(draft, state) : ''}
        ${draft.error ? `<p role="alert" tabindex="-1">${escape(draft.error)}</p>` : ''}
        <button type="submit" class="btn primary" ${state.blocked || state.changed || state.archBlocked ? 'disabled' : ''}>保存为当前版本</button>
      </form>
    </div>`;
  }

  async function startEdit(data, kind, moduleId, trigger) {
    if (!['architecture', 'requirement'].includes(kind) || (kind === 'requirement' && !moduleId) ||
      !ready(data) || !canWrite(data, kind, moduleId)) return;
    const item = current(data, kind, moduleId);
    const key = keyFor(kind, moduleId);
    const record = panel?.page === 'read' ? visibleResponse(panel, data)?.record : null;
    const fromCurrent = item && equalRef(panel?.item?.ref, item.ref) && typeof record?.body === 'string';
    if (!drafts.has(key) && item && !fromCurrent) return openItem(item, trigger);
    const module = moduleId ? currentModule(moduleId) : null;
    const existing = drafts.get(key);
    const draft = existing ?? {
      key, kind, moduleId: moduleId || null, title: fromCurrent ? record.title : '', body: fromCurrent ? record.body : '',
      expectedRef: item?.ref ?? null, expectedModuleRef: module?.ref, requirementRef: moduleId ? module?.requirementRef : data.requirement?.ref,
      base: fromCurrent ? panel : null,
    };
    if (!existing && moduleId) {
      const canPreserve = fromCurrent && Object.hasOwn(record, 'projectArchitectureRef') &&
        Object.hasOwn(record, 'projectRequirementRef') && equalRef(record.projectRequirementRef, draft.requirementRef) &&
        (kind !== 'requirement' || (Object.hasOwn(record, 'moduleArchitectureRef') &&
          (!record.moduleArchitectureRef || equalRef(record.moduleRef, draft.expectedModuleRef))));
      const original = fromCurrent ? { pins: { project: record.projectArchitectureRef ?? null,
        module: record.moduleArchitectureRef ?? null }, heads: null } : null;
      draft.arch = { original, active: canPreserve ? original : null };
    }
    drafts.set(key, draft);
    panel = { page: 'edit', draft, parent: panel, trigger };
    render(); focus('.studio-document-editor input[name="title"]', 'nearest');
    if (!existing && draft.arch && !item) await checkArchitecture(data, draft, true);
  }

  async function importFile(draft, file) {
    if (!file) return;
    const request = {};
    draft.importRequest = request;
    draft.imported = null;
    draft.importError = '';
    try {
      if (!/\.(md|txt)$/i.test(file.name)) throw new Error('请选择 .md 或 .txt 文本文件。');
      if (file.size > BODY_LIMIT * 4 + 3) throw new Error('文件超出正文大小限制，原编辑稿仍保留。');
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).replace(/\r\n?/g, '\n');
      } catch {
        throw new Error('文件无法按 UTF-8 读取，原编辑稿仍保留。');
      }
      if (!text.trim() || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text)) throw new Error('文件为空或包含非文本字符。');
      if (count(text) > BODY_LIMIT) throw new Error('文件超过 12000 字，原编辑稿仍保留。');
      if (draft.importRequest === request) draft.imported = { name: file.name, text };
    } catch (error) {
      if (draft.importRequest === request) draft.importError = error.message;
    }
    if (alive && panel?.draft === draft && draft.importRequest === request) {
      render();
      focus(draft.imported ? '#studio-document-import' : '.studio-document-editor [name="documentFile"]', 'nearest');
    }
  }

  function confirmRebase(data, module) {
    const before = module?.requirementRef;
    const after = data?.requirement?.ref;
    if (!ready(data) || !module?.ref || module.archived || !after || equalRef(before, after) || !canSubmit(REBASE, module.id)) return;
    if (!reviewed.has(stamp(after)) || (before && !reviewed.has(stamp(before)))) {
      focus('[data-document-module-basis] [data-action^="project-studio:doc-open"]', 'nearest');
      return;
    }
    const defaultReason = before ? `本模块采用项目需求 ${before.revision_id} → ${after.revision_id}。` :
      `本模块登记项目需求 ${after.revision_id}。`;
    dialog('采用项目现行需求', `<div class="studio-form"><p>${escape(module.name)} · ${refText(before)} → ${refText(after)}</p>
      <p>为今后的模块工作登记新依据。历史工作和已发布模块文档仍可按原版本回读。</p>
      <label>采用缘由<textarea name="reason" rows="4" maxlength="1600">${escape(defaultReason)}</textarea></label>
      <p data-error role="alert"></p><div class="modal-actions">
      <button type="button" class="btn primary" data-dialog-apply>确认采用</button></div></div>`, async form => {
      const reason = form.querySelector('[name="reason"]').value.trim();
      const error = form.querySelector('[data-error]');
      if (!reason) { error.textContent = '请填写采用缘由。'; return; }
      const current = await readModuleContext(module.id);
      if (!equalRef(current?.ref, module.ref) || current?.archived || !equalRef(projection()?.requirement?.ref, after)) {
        error.textContent = '依据已变化，请返回并重新核对两个版本。';
        return;
      }
      const result = await mutate(REBASE, { moduleRef: module.ref, projectRequirementRef: after, reason },
        { object: module.id, async after(receipt) {
          const updated = await readModuleAfterWrite(module.id, receipt);
          if (!alive) return;
          if (!updated?.ref || !equalRef(updated.requirementRef, after)) {
            error.textContent = '采用已提交，提交水位的模块依据暂不可核对。';
            return;
          }
          closeDialog();
          focus('[data-document-module-basis] h2', true);
        } });
      if (result.error) error.textContent = result.error;
    });
  }

  function back(direct = false) {
    if (!panel) return false;
    const entry = panel;
    const data = projection();
    panel = entry.parent;
    if (panel?.page === 'compare' && panel.sides.every(side => side.state === 'loading' && !side.request) &&
        readable(data)) {
      void loadComparison(panel, true);
      return true;
    }
    if (direct && entry.origin?.direct) {
      entry.origin.direct.dismiss?.();
      render();
      focus([originSelector(entry.origin.direct.trigger), '.studio-main h1', '#kw-main'], 'nearest');
      return true;
    }
    if (entry.page === 'read' && panel?.page === 'edit' && ready(data)) {
      const draft = panel.draft;
      const state = editState(data, draft);
      if (equalRef(state.item?.ref, entry.item.ref) && visibleResponse(entry, data)) draft.conflictCurrent = entry;
      if (equalRef(draft.expectedRef, entry.item.ref) && visibleResponse(entry, data)) draft.base = entry;
    }
    render();
    if (ready(data) && bindingFor(data) === scope && entry.origin?.restore?.()) return true;
    focus([originSelector(entry.trigger), '#studio-document-title', '.studio-main h1'], 'nearest');
    return true;
  }

  async function act(value, trigger, openModule) {
    const [action, parameter = '', module = ''] = value.slice(4).split(':');
    const data = projection();
    if (action === 'back') {
      back();
    } else if (action === 'return-origin' && panel?.origin?.direct) {
      back(true);
    } else if (action === 'open') {
      const target = targets.get(parameter);
      if (target) await openItem(target.item, target.origin.trigger ?? trigger, target.origin);
    } else if (action === 'compare') {
      await openComparison(comparisons.get(parameter), trigger);
    } else if (action === 'compare-current' && panel?.page === 'compare') {
      const [left, right] = panel.sides;
      const head = headFor(data, right.item.ref);
      if (head && !equalRef(head.ref, right.item.ref) && !equalRef(head.ref, left.item.ref)) {
        await openComparison({ sides: [{ item: left.item, role: left.role }, { item: head, role: right.role }], origin: panel.origin },
          panel.trigger, panel);
      }
    } else if ((action === 'compare-all' || action === 'compare-swap') && panel?.page === 'compare') {
      const property = action === 'compare-all' ? 'showAll' : 'swapped';
      panel[property] = !panel[property];
      render();
      focus(originSelector(trigger));
    } else if (action === 'section' && panel?.page === 'read' && /^\d+$/.test(parameter)) {
      panel.lastAnchor = anchorId(Number(parameter));
      render();
      focus('#' + panel.lastAnchor, 'nearest');
    } else if (action === 'change' && panel?.page === 'compare' && /^\d+$/.test(parameter)) {
      panel.lastAnchor = changeId(Number(parameter));
      render();
      focus('#' + panel.lastAnchor, 'nearest');
    } else if (action === 'affected' && panel?.page === 'compare' && /^\d+$/.test(parameter)) {
      panel.affectFrom = Number(parameter);
      render();
      focus('#studio-doc-affected', 'nearest');
    } else if (action === 'retry' && ready(data)) {
      if (panel?.page === 'read') await load(panel);
      else if (panel?.page === 'compare') await loadComparison(panel);
    } else if (action === 'copy' && panel?.page === 'read') {
      const record = visibleResponse(panel, data)?.record;
      const ref = panel.item.ref;
      if (!record || !copyableTypes.has(ref.object_type)) return true;
      const text = [record.title ?? record.name ?? recordNames[ref.object_type], `${ref.object_type}/${ref.object_id}`,
        ref.revision_id, `SHA-256 ${ref.digest}`].join('\n');
      try { await navigator.clipboard.writeText(text); notify?.('已复制版本引用。'); }
      catch { dialog('复制版本引用', `<p>请选择下方内容进行复制。</p><textarea readonly>${escape(text)}</textarea>`); }
    } else if (action === 'module') {
      const id = decodeURIComponent(parameter);
      if (currentModule(id) || await readModuleContext(id)) openModule(id);
    } else if (action === 'edit' && data) {
      await startEdit(data, parameter, decodeURIComponent(module), trigger);
    } else if (action === 'rebase') {
      const current = await readModuleContext(decodeURIComponent(parameter));
      const fresh = projection();
      if (alive && data?.projectId === fresh?.projectId && data?.storeId === fresh?.storeId &&
        equalRef(data?.requirement?.ref, fresh?.requirement?.ref)) confirmRebase(fresh, current);
    } else if (panel?.page === 'edit' && !panel.draft.submitting) {
      const draft = panel.draft;
      if (action === 'check-architecture' && draft.arch) {
        const state = editState(data, draft);
        if (!state.changed && !state.blocked && draft.arch.check?.state !== 'loading') await checkArchitecture(data, draft);
      } else if (action === 'select-architecture' && draft.arch) {
        const state = editState(data, draft);
        if (state.changed || state.blocked) return;
        const option = architectureOptions(draft, state).find(item => item.choice === parameter && item.reviewed);
        if (!option) return;
        draft.arch.active = { pins: option.pins, heads: state.archHeads, base: architectureBase(draft) };
        draft.error = '';
        render(); focus('.studio-document-editor button[type="submit"]', 'nearest');
      } else if (action === 'insert-product-template' && draft.kind === 'architecture' && !draft.moduleId) {
        const body = draft.body || '';
        const newline = body.includes('\r\n') ? '\r\n' : '\n';
        let separator = '';
        if (body && !body.endsWith(newline + newline)) separator = body.endsWith(newline) ? newline : newline + newline;
        const appended = body + separator + productDeclarationExample.replaceAll('\n', newline);
        if (/^```product-progress[ \t]*\r?$/m.test(body)) {
          draft.error = '正文已有产品进展声明，可在原声明中添加对象。';
        } else if (count(appended) > BODY_LIMIT) {
          draft.error = '加入模板会超过正文长度限制。';
        } else {
          draft.body = appended;
          draft.error = '';
        }
        render(); focus('.studio-document-editor textarea', 'nearest');
      } else if (action === 'import-apply' && draft.imported) {
        draft.body = draft.imported.text;
        draft.title ||= draft.imported.name.replace(/\.(md|txt)$/i, '');
        draft.imported = null;
        draft.error = '';
        render(); focus('.studio-document-editor textarea');
      } else if (action === 'import-cancel') {
        draft.imported = null;
        render(); focus('.studio-document-editor [name="documentFile"]');
      } else if (action === 'review-conflict') {
        await reviewConflict(data, draft);
      } else if (action === 'conflict-side' && /^[012]$/.test(parameter)) {
        draft.conflictSide = Number(parameter);
        render(); focus(originSelector(trigger));
      } else if (action === 'conflict-refresh') {
        render(); focus('#studio-document-conflict-title', 'nearest');
      } else if (action === 'update-base') {
        const state = editState(data, draft);
        if (!mayUpdateBase(data, draft, state)) return;
        if (draft.arch && state.changed) {
          draft.arch.original = draft.arch.active ?? draft.arch.original;
          draft.arch.active = null;
          draft.arch.check = null;
        }
        if (state.textChanged) {
          draft.base = draft.conflictCurrent;
          draft.conflictCurrent = null;
          draft.conflictSide = null;
        }
        draft.expectedRef = state.item?.ref ?? null;
        draft.expectedModuleRef = state.module?.ref;
        draft.requirementRef = state.requirementRef;
        draft.error = '';
        render(); focus('.studio-document-editor textarea');
      }
    }
  }

  function input(field) {
    if (panel?.page === 'read' && field.name === 'documentQuery' && visibleResponse(panel, projection())) {
      panel.query = field.value;
      render();
      return;
    }
    if (!panel && ['query', 'work'].includes(field.name) && catalogScope && ready(projection())) {
      const filters = catalogFilters.get(catalogScope) ?? {};
      filters[field.name] = field.value;
      catalogFilters.set(catalogScope, filters);
      render();
      return;
    }
    if (panel?.page !== 'edit' || panel.draft.submitting) return;
    const draft = panel.draft;
    if (field.name === 'documentFile') void importFile(draft, field.files?.[0]);
    else if (field.name === 'title' || field.name === 'body') draft[field.name] = field.value;
  }

  async function updateProductDeclaration(change, { current: stillHere }) {
    const data = projection();
    const expectedRef = change.expectedRef;
    const expectedRequirementRef = change.expectedRequirementRef;
    const key = keyFor('architecture', null);
    const basisCurrent = latest => equalRef(current(latest, 'architecture', null)?.ref, expectedRef) &&
      equalRef(latest?.requirement?.ref, expectedRequirementRef);
    const changed = { conflict: true, error: '项目架构或需求已更新。核对当前版本后可继续保存。' };
    if (!stillHere() || !readable(data)) return { error: '当前连接无法核对项目架构。' };
    if (!basisCurrent(data)) return changed;
    if (!canWrite(data, 'architecture', null)) return { error: limitation(SAVE) };
    let title = '项目架构';
    let body = '';
    if (expectedRef) {
      try {
        const { record } = await readExact(expectedRef, data);
        if (record.kind !== 'architecture' || record.moduleId != null ||
            !Object.hasOwn(record, 'projectRequirementRef') || typeof record.body !== 'string' || !record.title?.trim?.()) {
          return { error: '当前架构正文无法核对，请在项目资料中重新读取。' };
        }
        if (!equalRef(record.projectRequirementRef, expectedRequirementRef)) {
          return { error: '这份架构固定了旧版需求。请先在项目资料中核对并修订架构。' };
        }
        ({ title, body } = record);
      } catch {
        return { error: '当前架构正文暂不可读。已保留输入内容。' };
      }
    }
    if (!stillHere()) return { error: '已离开原工作现场。' };
    if (!basisCurrent(projection())) return changed;
    let revised;
    try {
      revised = reviseProductDeclaration(body, change);
      if (count(revised) > BODY_LIMIT) return { error: '保存后正文将超过 12000 字，请先在项目资料中整理正文。' };
    } catch (error) {
      return { error: error.message };
    }
    if (revised === body) return { unchanged: true };
    const outcome = await mutate(SAVE, { kind: 'architecture', moduleId: null, title, body: revised, expectedRef,
      expectedProjectRequirementRef: expectedRequirementRef }, { object: key, current: stillHere });
    return outcome.status === 409 || ['STALE_REVISION', 'CAS_CONFLICT'].includes(outcome.code) ? changed : outcome;
  }

  async function submit() {
    if (panel?.page !== 'edit' || panel.draft.submitting) return;
    const editorPanel = panel;
    const draft = panel.draft;
    const data = projection();
    const state = editState(data, draft);
    if (state.blocked || state.changed || state.archBlocked) return;
    const { kind, moduleId, title, body, expectedRef, expectedModuleRef, key } = draft;
    if (!title.trim() || !body.trim() || count(title.trim()) > TITLE_LIMIT || count(body) > BODY_LIMIT) {
      draft.error = '请填写标题和正文。标题最多 160 字，正文最多 12000 字。';
      render(); focus('.studio-document-editor [role="alert"]');
      return;
    }
    draft.error = '';
    draft.submitting = true;
    const selected = draft.arch?.active;
    const architectures = selected?.heads ? {
      expectedProjectArchitectureRef: selected.heads.project, projectArchitectureRef: selected.pins.project,
      ...(kind === 'requirement' ? { expectedModuleArchitectureRef: selected.heads.module, moduleArchitectureRef: selected.pins.module } : {}),
    } : {};
    const outcome = await mutate(SAVE, { kind, moduleId, title: title.trim(), body, expectedRef,
      ...(moduleId ? { expectedModuleRef, ...architectures } : { expectedProjectRequirementRef: draft.requirementRef ?? null }) }, { object: key, after(receipt) {
      if (drafts.get(key) !== draft) return;
      drafts.delete(key);
      if (panel !== editorPanel) return;
      const candidate = list(receipt?.object_refs).find(ref => ref.object_type === 'project_document' && ref.digest);
      const item = current(projection(), kind, moduleId);
      const updated = item?.ref && !equalRef(item.ref, expectedRef) ? item : null;
      const trigger = editorPanel.parent?.page === 'read' ? editorPanel.parent.trigger : editorPanel.trigger;
      panel = editorPanel.parent?.page === 'read' ? editorPanel.parent.parent : editorPanel.parent;
      if (candidate || updated) void openItem(updated && (!candidate || equalRef(candidate, updated.ref)) ? updated :
        { ref: candidate, title: title.trim(), kind, moduleId, source: 'project-document' }, trigger);
      else { render(); focus('.studio-main h1'); }
    } });
    draft.submitting = false;
    if (alive && outcome.error && drafts.get(key) === draft) {
      draft.error = outcome.error;
      render();
      if (panel === editorPanel) focus('.studio-document-editor [role="alert"]');
    }
  }

  return { sync, close, location, restoreLocation, canRestoreBookmark, canListLocation, captureSelection, restoreSelection, clearSelection, back, act, input, submit, home, documents, versions, workBasis,
    workCompareButton, workVersionRisk, readButton, openReference, compareButton, updateProductDeclaration,
    hasOpen: () => Boolean(panel),
    view: data => panel?.page === 'read' ? documentPage(data, panel) :
      panel?.page === 'compare' ? comparisonPage(data, panel) :
      panel?.page === 'edit' ? editor(data, panel.draft) : '',
    dispose() { alive = false; close(); drafts.clear(); targets.clear(); comparisons.clear(); reviewed.clear(); catalogFilters.clear(); locations.clear(); },
  };
}
