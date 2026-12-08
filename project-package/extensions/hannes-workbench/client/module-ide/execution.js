import { escape, list, modulePath, sameRef, truncate, formatTime, exactRef } from './format.js';
import { branchTitles, buildWorkVm, businessVersion, cleanBusinessTitle, readModuleConversationRows } from './vm.js';
import { readModuleVersionRows, selectVersionImpact } from './versions.js';
import { renderHonestGapRow, renderSemanticButton } from './components.js';
import { actionButton, loadingState, unavailableState } from './shell.js';
import { canAttachModuleSession, hasModuleSessionHost } from './module-session.js';
import { businessModuleRelations } from './map.js';
import { maintenanceArchitecture, registeredBusinessMatches } from './home.js';
import { renderMarkdown } from '../project-records.js';
import { branchDecisionActions, canEnableBranchAdoption, canReadBranchDecisions, decisionChoices, scopedBranchDecision } from './branch-decisions.js';
import { renderStrategyComparison } from './strategy-comparison.js';
import { crossPlatformHandoffs, renderCrossPlatformHandoffs } from './cross-platform-handoff.js';

const ide = action => 'module-ide:ide:' + action;
const enc = encodeURIComponent;
const bodyOf = read => read?.status === 'available' ? read.record?.record ?? read.record?.payload ?? read.record : null;
const timeOf = row => row.updatedAt ?? row.changedAt ?? row.effectiveAt ?? row.publishedAt ??
  row.observedAt ?? row.createdAt ?? row.at ?? row.timestamp;
const newest = (a, b) => (Date.parse(timeOf(b)) || Number(timeOf(b)) || 0) - (Date.parse(timeOf(a)) || Number(timeOf(a)) || 0);

export function renderExecution(ui) {
  const moduleId = ui.state.execModuleFilter || ui.data.workOf(ui.state.execWorkId)?.moduleId;
  if (moduleId) return renderModuleLanes(ui, moduleId, { surface: 'execution' });
  const read = ui.data.readState();
  if (read.loading && !ui.data.projection()) return loadingState('正在读取项目工作…');
  const works = ui.data.works();
  return `<div class="ide-surface desk-canvas" data-surface="execution">
    <header class="desk-panel-title" data-component="WorkStageHeader"><h1 tabindex="-1">项目工作</h1></header>
    ${works.length ? `<ul class="desk-work-directory">${works.map(work => `<li>${renderSemanticButton({
      label: cleanBusinessTitle(work.title, '未命名工作'), action: ide('open-work:' + enc(work.id)),
    })}</li>`).join('')}</ul>` : renderHonestGapRow({fact:'暂无已登记的工作',reasonCode:'未登记'})}
  </div>`;
}

function targetRows(ui, module, works) {
  const rows = module.goal ? [{kind:'模块需求',value:module.goal,id:module.goalId}] : [];
  const documents = ui.data.documentsOfModule?.(module.id) ?? [];
  for (const doc of documents.filter(doc => ['requirement', 'module-requirement', 'acceptance', 'module-acceptance'].includes(doc.kind ?? doc.type))) {
    const read = doc.ref ? ui.data.record(doc.ref) : null;
    const record = read?.status === 'available' ? read.record : null;
    const body = record?.record ?? record?.payload ?? record;
    for (const goal of [body?.goal, ...list(body?.clauses), body?.body ?? body?.source_text]) {
      const value = typeof goal === 'string' ? goal : goal?.text ?? goal?.title;
      if (value) rows.push({ kind: '模块需求', value, id: goal?.id ?? doc.id });
    }
    for (const item of list(body?.acceptance_items ?? body?.acceptanceItems ?? body?.criteria)) {
      const value = typeof item === 'string' ? item : item?.criterion ?? item?.text;
      if (value) rows.push({ kind: '验收标准', value, id: item?.id ?? item?.item_id });
    }
  }
  for (const item of list(module.acceptanceItems ?? module.criteria)) {
    const value = typeof item === 'string' ? item : item?.criterion ?? item?.text;
    if (value) rows.push({ kind: '验收标准', value, id: item?.id ?? item?.item_id });
  }
  for (const work of works) {
    for (const item of list(work.track.evidence?.acceptance)) {
      const body = item.payload ?? item;
      for (const criterion of list(body.items ?? body.acceptance_items ?? body.acceptanceItems)) {
        if (criterion?.criterion) rows.push({ kind: '工作验收条件', value: criterion.criterion, id: criterion.id ?? criterion.item_id });
      }
    }
  }
  return [...new Map(rows.map(row => [row.kind + row.value, row])).values()];
}

export function renderModuleLanes(ui, moduleId, { surface = 'module', includeWorkDetail = false } = {}) {
  if (includeWorkDetail && ui.renderWork) return ui.renderWork();
  let module = ui.data.moduleOf(moduleId);
  if (!module) return unavailableState('模块暂不可读', {
    reason: '当前项目快照没有返回这项模块的记录。',
    action: actionButton('返回项目主页', 'ide:surface:overview', { kind: 'secondary' }),
  });
  const fromDirectory = !Object.hasOwn(module, 'responsibility') &&
    !list(ui.data.projection?.()?.businessModules).some(item => item.id === moduleId);
  let detailStatus = '';
  if (fromDirectory) {
    const page = ui.data.directory?.({kind:'module-context', moduleId});
    const detail = page?.items?.[0];
    if (page?.status === 'available' && page.moduleId === moduleId && detail?.id === moduleId &&
        exactRef(module.ref, ui.data.scope()?.projectId, 'business_module') && sameRef(module.ref, detail.ref) &&
        (!module.presentationRef || sameRef(module.presentationRef, detail.presentationRef))) {
      module = {...module, ...detail, name:detail.title || module.name};
    }
    detailStatus = page?.status === 'loading' ? '正在读取模块职责。' : '模块职责尚待核对。';
  }
  const request = moduleRecordsRequest(module, ui.data);
  const details = moduleWorkspaceDetails(ui, module, request);
  const { works } = details;
  const parentPath = modulePath(module, ui.data.moduleIndex().byId).slice(0, -1);
  const targets = targetRows(ui, module, works);
  const current = ui.data.requirement()?.ref;
  const oldWorks = works.filter(work => work.work.disposition === 'open' && work.view.version.changed);
  const pendingWorks = oldWorks.filter(work => !selectVersionImpact(ui.data, work.work)?.decision);
  const moduleChanged = Boolean(module.requirementRef && current && !sameRef(module.requirementRef, current));
  const editAction = ide('studio:edit-module:' + enc(moduleId));
  return `<div class="ide-surface desk-canvas desk-module-canvas" data-surface="${escape(surface)}" data-module-id="${escape(moduleId)}">
    <div class="desk-module-overview">
      <section class="desk-module-targets" aria-label="模块需求与验收">
        <header class="desk-panel-title" data-component="WorkStageHeader">
          <div>${parentPath.length ? `<p>${parentPath.map(parent => escape(cleanBusinessTitle(parent.name, '上级模块'))).join(' › ')}</p>` : ''}
            <h1 tabindex="-1">${escape(cleanBusinessTitle(module.name, '模块'))}</h1></div>
          <div class="desk-panel-actions">
            ${module.archived ? '<span class="desk-module-rev">已归档</span>' : ''}
            ${ui.canDiscussProject ? renderSemanticButton({label:'项目对话',action:ide('project-discussion'),semantic:'subtle'}) : ''}
            ${renderSemanticButton({label:'查看模块版本',action:ide('ontology:versions:' + enc(moduleId)),semantic:'subtle'})}
            ${!module.archived ? renderSemanticButton({label:'编辑模块信息',action:editAction,semantic:'subtle'}) : ''}
          </div>
        </header>
        ${module.responsibility ? `<p class="desk-responsibility" data-canvas-requirement="${escape(module.id)}">${escape(module.responsibility)}</p>` :
          detailStatus ? `<p class="desk-module-empty" role="status">${detailStatus}</p>` : ''}
        ${moduleChanged || pendingWorks.length ? `<div class="desk-module-impact" role="status">
          <p>项目总体需求已更新至${escape(businessVersion(current, '新版'))}。${oldWorks.length ? `本模块有 ${oldWorks.length} 项工作仍按旧版推进。` : ''}</p>
          ${pendingWorks.length ? renderSemanticButton({label:'对照并处理变更',action:ide('open-work-diff:' + enc(pendingWorks[0].id)),
            semantic:'subtle',iconName:'versions'}) : ''}
        </div>` : ''}
        ${targets.length ? `<ol class="desk-module-criteria">${targets.map((row, index) => `<li data-canvas-requirement="${escape(row.id)}">
          <span class="desk-criterion-number" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span>
          <div><small>${escape(row.kind)}</small><span>${escape(row.value)}</span></div></li>`).join('')}</ol>` :
          `<p class="desk-module-empty">${fromDirectory ? '尚未读到本模块的需求或验收条件。' : '还没有模块需求或验收条件。可通过「编辑模块信息」补充。'}</p>`}
      </section>
      ${details.changes}
    </div>
    ${surface === 'module' ? businessModuleRelations(ui, module) + details.documents : ''}
    ${details.conversations}
  </div>`;
}

const recordKinds = [
  ['specs', '规范与设计原件'],
  ['records', '最近执行与决策记录'],
  ['errors', '关联错误与工作便笺'],
];

const recordAction = key => ide('module-record-open:' + enc(key));
const recordKey = row => row.path || (row.ref && JSON.stringify(row.ref));

export function moduleRecordsRequest(module, data) {
  const portable = module.portableSource;
  const catalog = data && maintenanceArchitecture(data);
  const node = catalog?.schema === 'project-architecture/1' && catalog.nodes.find(row => row.id === portable?.moduleId);
  const matches = node ? registeredBusinessMatches(data, catalog, node) : [];
  const registered = matches.length === 1 && matches[0].id === module.id;
  const binding = data?.projection()?.portableProject;
  const linked = binding?.id && binding.structureId && binding.id === portable?.projectId;
  const path = (linked && (portable.doc?.path ?? list(portable.sources).find(row => row.doc?.path)?.doc.path)) ||
    module.doc?.path || module.docPath || (typeof module.document === 'string' ? module.document : null);
  return {nodeId:registered ? node.id : module.id, moduleNamespace:registered ? 'registered' : 'business',
    moduleName:module.name ?? module.title, docPath:registered ? node.document :
      catalog?.nodes.some(row => row.document === path) ? null : path};
}

function moduleDocumentRows(ui, module, request, primary, works) {
  const read = ui.readModuleRecords?.(request);
  const groups = {specs:[], records:[], errors:[]};
  for (const [kind] of recordKinds) {
    for (const row of list(read?.[kind])) {
      if (!row || typeof row.path !== 'string' || !row.path) continue;
      groups[kind].push({...row, title:row.title || row.path, action:recordAction(row.path)});
    }
  }
  for (const doc of list(module && ui.data.documentsOfModule?.(module.id))) {
    if (!doc?.ref) continue;
    const kind = doc.kind ?? doc.type ?? '';
    const group = /error|note/i.test(kind) ? 'errors' : /record|decision|execution/i.test(kind) ? 'records' : 'specs';
    const row = {...doc, title:doc.title || doc.label || '模块文档'};
    groups[group].push({...row, action:recordAction(recordKey(row))});
  }
  if (primary) {
    groups.specs = [primary, ...groups.specs.filter(row => row.path !== primary.path)];
  } else if (request.moduleNamespace === 'registered' && request.docPath &&
      !groups.specs.some(row => row.path === request.docPath) && ui.ctx.readProjectMarkdown) {
    groups.specs.unshift({path:request.docPath, title:'模块主文档', action:recordAction(request.docPath)});
  }
  for (const work of works) {
    if (work.note?.trim()) groups.errors.push({
      title:work.stage.title + ' · 工作便笺', summary:work.note, action:ide('open-work-details:' + enc(work.id)),
    });
  }
  for (const [key] of recordKinds) {
    groups[key] = [...new Map(groups[key].map(row => [row.action, row])).values()];
    if (key !== 'specs') groups[key].sort(newest);
  }
  return {groups, partial:read?.partial, loading:read?.loading, failed:read?.failed,
    crossPlatform:read?.crossPlatformConversations};
}

function renderModuleRecords(ui, model, fallback) {
  const { groups, partial, loading, failed } = model;
  const reader = ui.moduleRecordReader?.();
  const renderRows = rows => `<ul>${rows.map(row => {
    const at = timeOf(row);
    return `<li>
      ${row.action ? renderSemanticButton({label:row.title, action:row.action, semantic:'subtle'}) : `<strong>${escape(row.title)}</strong>`}
      ${at ? `<time>${escape(formatTime(at))}</time>` : ''}
      ${row.summary ? `<p>${escape(truncate(row.summary, 180))}</p>` : ''}
      ${row.path ? `<code>${escape(row.path)}</code>` : ''}
    </li>`;
  }).join('')}</ul>`;
  return `<section class="desk-module-records" aria-label="模块文档与记录">
    <h2>模块文档与记录</h2>
    ${loading || partial || failed ? `<p class="desk-module-empty" role="status">${loading ? '正在读取宿主记录…' :
      failed ? '宿主记录暂不可读，以下为已知资料。' : '宿主记录仅返回当前可读范围。'}</p>` : ''}
    <div class="desk-module-record-groups">${recordKinds.map(([kind, title]) => `<section><h3>${title}</h3>
      ${groups[kind].length ? renderRows(groups[kind].slice(0, 3)) :
        kind !== 'specs' || !fallback ? '<p class="desk-module-empty">暂无已读资料。</p>' : ''}
      ${groups[kind].length > 3 ? `<details data-ide-details="module-records:${kind}">
        <summary>查看其余 ${groups[kind].length - 3} 条</summary>${renderRows(groups[kind].slice(3))}</details>` : ''}
      ${kind === 'specs' ? fallback : ''}
    </section>`).join('')}</div>
    ${reader ? `<article class="desk-module-record-reader" data-module-record-reader tabindex="-1">
      <header><h3>${escape(reader.title)}</h3>${renderSemanticButton({label:'收起原文', action:ide('module-record-close'), semantic:'subtle'})}</header>
      ${reader.path ? `<p><code>${escape(reader.path)}</code></p>` : ''}
      ${reader.loading ? '<p role="status">正在读取原文…</p>' : reader.failed ? '<p role="alert">原文暂不可读。可再次打开重试。</p>' :
        `<div class="record-body">${renderMarkdown('# 原文\n\n' + (reader.body ?? '')) || '<p>原件为空。</p>'}</div>`}
    </article>` : ''}
  </section>`;
}

function normalizedDirectory(value) {
  if (typeof value !== 'string') return '';
  const path = value.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return /^[a-z]:\//i.test(path) || path.startsWith('//') ? path.toLowerCase() : path;
}

export function recentModuleHostSessions(ui, sessions = []) {
  let hostRows;
  try { hostRows = typeof ui.ctx.hostSessions === 'function' ? ui.ctx.hostSessions() : ui.ctx.hostSessions; }
  catch { return []; }
  const scope = ui.data.scope();
  if (!scope) return [];
  const directory = normalizedDirectory(ui.ctx.hostProject?.directory);
  const bound = new Set(sessions.map(row => row.sessionId));
  for (const row of ui.data.availableNativeSessions?.() ?? []) {
    if (row.boundModuleIds?.length || row.boundWorkIds?.length) bound.add(row.sessionId);
  }
  const rows = new Map();
  for (const host of list(hostRows)) {
    const sessionId = host?.sessionId ?? host?.id;
    if (typeof sessionId !== 'string' || !sessionId || bound.has(sessionId) || host.archived || host.deleted || host.subagent) continue;
    const hostDir = normalizedDirectory(host.workspaceDirectory ?? host.directory ?? host.cwd ?? host.workspacePath ?? host.workspace?.path);
    if (hostDir && hostDir !== directory || host.projectId && host.projectId !== scope.projectId || host.storeId && host.storeId !== scope.storeId) continue;
    if (!directory && host.projectId !== scope.projectId) continue;
    if (host.boundModuleIds?.length || host.boundWorkIds?.length) continue;
    rows.set(sessionId, {...host, sessionId, displayTitle:cleanBusinessTitle(host.title ?? host.name, '未命名对话')});
  }
  return [...rows.values()].sort(newest).slice(0, 8);
}

export function moduleWorkspaceDetails(ui, module, request, {primary, responsibility = module?.responsibility, documentVersion} = {}) {
  const moduleId = module?.id;
  const works = moduleId ? ui.data.worksOfModule(moduleId, { includeArchived:true }).map(work => buildWorkVm(ui, work.id)).filter(Boolean) : [];
  const directory = moduleId ? ui.data.chain?.({kind:'module-conversations', moduleId, limit:24}) : null;
  const sessions = moduleId ? readModuleConversationRows(ui, moduleId, directory) : [];
  const exchange = moduleId ? readCollaboration(ui, moduleId, sessions, sessions.find(row => row.sessionId === ui.ctx.currentConversationId)) : {rows:[]};
  const drafts = moduleId ? readDrafts(ui, moduleId, works, sessions) : [];
  const recordModel = moduleDocumentRows(ui, module, request, primary, works);
  const fallback = !primary && moduleId && !recordModel.groups.specs.some(row => row.path)
    ? ui.renderModuleDocuments?.(moduleId, {responsibility}) || '' : '';
  const entries = crossPlatformHandoffs(recordModel.crossPlatform, request);
  const currentVersion = {
    project:businessVersion(ui.data.requirement()?.ref),
    document:documentVersion ?? recordModel.groups.specs.find(row => row.kind === 'module-doc' && row.version)?.version,
  };
  ui.setModuleEvidence?.({moduleId, request, responsibility, recordModel, sessions, entries, currentVersion});
  const records = [...recordModel.groups.records, ...recordModel.groups.specs.filter(row => timeOf(row))];
  const capacity = moduleId ? ui.data.moduleConversationCapacity?.(moduleId) : null;
  const pending = moduleId && ui.personal.get().moduleIntents?.has(moduleId);
  const canCreate = module && !module.archived && ui.capability('prepare-module-conversation') &&
    ui.ctx.isWriteScopeCurrent?.() !== false && hasModuleSessionHost(ui, module);
  const candidates = recentModuleHostSessions(ui, sessions);
  const attach = module && ui.nativeEnabled && canAttachModuleSession(ui, module);
  const attachableWorks = ui.nativeEnabled && ui.ctx.run && ui.ctx.isWriteScopeCurrent?.() !== false &&
    ui.capability('bind-work-conversation')
    ? works.filter(work => work.work.disposition === 'open') : [];
  return {
    works,
    changes:renderChangePulse(ui, module ?? {id:request.nodeId, responsibility}, works, sessions, exchange, drafts, records, !moduleId),
    documents:renderModuleRecords(ui, recordModel, fallback),
    conversations:`<section class="desk-module-tree" id="desk-module-tree" tabindex="-1" aria-label="模块对话">
      <header class="desk-panel-title"><h2>模块对话</h2><div class="desk-panel-actions">
        ${canCreate ? renderSemanticButton({
          label:pending ? '核对上次建会' : '新建模块对话', action:ide('module-session-new:' + enc(moduleId)), semantic:'subtle',
          iconName:'plus', disabled:capacity?.reached && !pending,
          extra:capacity?.reached ? 'aria-describedby="desk-module-session-limit"' : '',
        }) : moduleId ? `<small class="desk-module-readonly">${ui.capability('prepare-module-conversation') &&
          ui.ctx.isWriteScopeCurrent?.() !== false && !module.archived ? '当前宿主未连接原生建会功能' : '当前连接未开放建会权限'}。可继续已有对话或复制模块上下文。</small>` : ''}</div></header>
      ${capacity?.reached ? `<p class="desk-limit" id="desk-module-session-limit" role="status">已达独立模块对话上限（${capacity.active}/${capacity.limit}）</p>` : ''}
      ${renderConversationTree(ui, works, sessions, exchange.rows, drafts)}
      ${renderCrossPlatformHandoffs(ui, {entries, status:recordModel.crossPlatform?.status, currentVersion,
        canSave:ui.canSaveCrossPlatformHandoff?.(ui.ctx.currentConversationId)})}
      <details class="desk-module-session-inbox" data-ide-details="module-sessions:${escape(request.nodeId)}">
        <summary>接入本工作区已有对话${candidates.length ? `（${candidates.length}）` : ''}</summary>
        ${candidates.length ? `<ul>${candidates.map(row => {
          const at = timeOf(row);
          return `<li><div><strong>${escape(row.displayTitle)}</strong>${at ? `<time>${escape(formatTime(at))}</time>` : ''}</div><div class="desk-module-session-actions">
            ${ui.nativeEnabled || ui.ctx.host?.openSession ? renderSemanticButton({label:'打开查看', action:ide('module-native-open:' + enc(row.sessionId)), semantic:'subtle'}) : ''}
            ${attach ? renderSemanticButton({label:'关联到本模块', action:ide('module-native-link:' + enc(row.sessionId)), semantic:'subtle'}) : ''}
            ${attachableWorks.length ? `<label>关联到工作 <select data-module-native-work><option value="">选择工作</option>${attachableWorks.map(work =>
              `<option value="${escape(work.id)}">${escape(work.stage.title)}</option>`).join('')}</select></label>
              ${renderSemanticButton({label:'关联到所选工作', action:ide('module-native-link-work:' + enc(row.sessionId)), semantic:'subtle'})}` : ''}
          </div></li>`;
        }).join('')}</ul>` : '<p class="desk-module-empty">暂无可选的同工作区未关联对话。</p>'}
      </details>
      <section class="desk-module-context" aria-label="带入本模块上下文继续">
        <h3>带入本模块上下文继续</h3>
        <div class="desk-panel-actions">
          ${renderSemanticButton({label:'复制本模块上下文', action:ide('module-context-copy'), semantic:'subtle'})}
          ${ui.canDiscussProject || ui.ctx.openProjectManagementSession ? renderSemanticButton({label:'复制并打开项目对话', action:ide('module-context-discuss'), semantic:'subtle'}) : ''}
          ${!moduleId && ui.hasProjectImport?.() ? renderSemanticButton({label:'导入为可办工作模块',
            action:ide('project-import-module:' + enc(request.nodeId)), semantic:'subtle'}) : ''}
        </div>
      </section>
      ${exchange.denied ? `<details class="desk-module-access"><summary>协查与交接的查看权限</summary>
        ${renderCollaborationDenial(ui, sessions, true)}</details>` : ''}
    </section>`,
  };
}

function sessionEntry(row, level, tone, badge, {work, branchLabel, draft, collaboration, selected} = {}) {
  const hasFormal = work?.track.mode === 'formal' || Boolean(row.attemptId);
  const handoff = [...list(row.handoff?.items).map(item => item.kind), ...list(collaboration?.handoffKinds)]
    .filter(Boolean).map(kind => contextCategory(kind).label);
  const summary = row.latest?.conclusion ?? row.latest?.answerText ?? list(row.latest?.quotes).find(quote => quote.text)?.text ?? row.requestText ?? '';
  const at = timeOf(row) ?? timeOf(row.latest ?? {});
  const status = ['closed', 'archived'].includes(row.state) ? '已归档' : row.state === 'inactive' ? '已停用' : '';
  return `<button type="button" class="desk-session-row" data-module-session="${escape(row.sessionId)}"
    data-circuit-session="${escape(row.sessionId)}" data-level="${level}" data-tone="${tone}"
    ${conversationScopeAttrs(row)}${selected ? ' aria-current="true"' : ''}
    data-action="${ide('open-conversation:' + enc(row.sessionId))}">
    <span class="desk-tree-branch" aria-hidden="true"></span>
    <span class="desk-session-row-main"><span class="desk-session-line"><span class="desk-session-kind">${escape(badge)}</span><strong>${escape(row.displayTitle)}</strong></span>
      <span class="desk-session-detail">
        ${branchLabel ? `<span>${escape(branchLabel)}</span>` : ''}
        ${at ? `<time>${escape(formatTime(at))}</time>` : ''}
        ${level === 0 && (row.handoff?.workId || collaboration?.packetAvailable) ? '<span>已登记工作交接</span>' : ''}
        ${handoff.length ? `<span>${escape([...new Set(handoff)].join(' · '))}</span>` : ''}
        ${draft ? `<span class="desk-local-note">本机草稿 · ${draft.count} 字</span>` : ''}
      </span>
      ${summary ? `<span class="desk-session-summary">${escape(truncate(summary, 138))}</span>` : ''}
    </span><span class="desk-session-open"><span class="desk-session-status">${status ? `<small>${status}</small>` : ''}${hasFormal && level === 1 ? '<small>含执行泳道</small>' : ''}</span>
      <span class="desk-session-arrow" aria-hidden="true">→</span></span>
  </button>`;
}

export function conversationScopeAttrs({moduleId, workId, attemptId} = {}) {
  return [moduleId && `data-module-id="${escape(moduleId)}"`,
    workId && `data-work-id="${escape(workId)}"`,
    attemptId && `data-attempt-id="${escape(attemptId)}"`].filter(Boolean).join(' ');
}

export function renderWorkReceiptButton(receipt, attemptId) {
  return renderSemanticButton({label:'读取原始回执',
    action:ide('work-receipt:' + [receipt.object_id, receipt.revision_id, attemptId].map(enc).join(':')), semantic:'subtle'});
}

export function attemptRowStatus(attempt) {
  if (attempt?.verdict === 'pass') return { tone: 'green', label: '检查通过' };
  if (attempt?.verdict === 'fail') return { tone: 'red', label: '检查未通过' };
  if (['running', 'executing', 'dispatched'].includes(attempt?.status)) return { tone: 'teal', label: '执行中' };
  return { tone: 'amber', label: '等待检查' };
}

function renderConversationTree(ui, works, sessions, exchange, drafts) {
  const draftOf = row => drafts.find(draft => draft.sessionId === row.sessionId && draft.workId === row.workId);
  const showSession = (row, level, tone, badge, options) => sessionEntry(row, level, tone, badge, {
    ...options, draft: draftOf(row), selected: row.sessionId === ui.state.dockSessionId && row.moduleId === ui.state.focus.id,
  });
  const localById = new Map(sessions.map(row => [row.sessionId, row]));
  const collaboration = new Map(exchange.filter(item => item.sessionId && item.crossModule).map(item => [item.sessionId, item]));
  const context = new Map(exchange.filter(item => item.sessionId && item.handoffKinds?.length).map(item => [item.sessionId, item]));
  const groups = [];
  for (const row of sessions.filter(row => !row.workId && !collaboration.has(row.sessionId))) {
    groups.push(`<li>${showSession(row, 0, 'sky', '模块讨论',
      {collaboration:context.get(row.sessionId)})}</li>`);
  }
  for (const [sessionId, row] of collaboration) {
    const local = localById.get(sessionId);
    if (local?.workId) continue;
    const external = ui.data.sessionOf(sessionId);
    const scope = external?.moduleIds?.length === 1 ? external.moduleIds[0] : null;
    const session = row.sessionTarget ?? local ??
      (scope ? {...external,moduleId:scope,displayTitle:cleanBusinessTitle(ui.personal.label(sessionId) || external.title, '协查对话')} : null);
    if (!session) continue;
    groups.push(`<li>${showSession(session, 1, 'violet', '跨组协查', {collaboration:context.get(sessionId) ?? row})}</li>`);
  }
  for (const work of works) {
    const titles = branchTitles(work.track.strategies);
    const attempts = work.track.strategies.flatMap(lane => lane.attempts.map(attempt => ({ ...attempt, lane })));
    const belongsToAttempt = row => row.attemptId || attempts.some(attempt => attempt.sessionId === row.sessionId);
    const main = sessions.filter(row => row.workId === work.id && !belongsToAttempt(row));
    const workStatus = work.work.disposition !== 'open' ? work.view.dispositionLabel :
      work.view.reviewable ? '待确认成果' : work.track.phase === 'approval_pending' ? '交付审批中' :
        work.view.version.changed && !selectVersionImpact(ui.data, work.work)?.decision ? '有新版待核对' : work.view.dispositionLabel;
    const statusId = 'desk-tree-work-status-' + escape(enc(work.id));
    const mainRows = main.map(row => {
      const collab = collaboration.get(row.sessionId);
      return showSession(row, 1, 'teal', collab ? '跨组协查' : '主对话',
        {work,collaboration:context.get(row.sessionId) ?? collab});
    }).join('');
    const workSessions = mainRows || `<div class="desk-unbound-work">
      <span>暂无已绑定的主线对话</span>
      ${ui.ctx.canCreateConversation && work.work.disposition === 'open' ? renderSemanticButton({
        label:'新建工作对话',action:ide('studio:conversation-new:' + enc(work.id)),semantic:'subtle',iconName:'plus',
      }) : ''}</div>`;
    const children = sessions.filter(row => row.workId === work.id && belongsToAttempt(row)).map(row => {
      const matches = attempts.filter(attempt => row.attemptId ? attempt.id === row.attemptId &&
        (!attempt.sessionId || row.sessionId === attempt.sessionId) : row.sessionId === attempt.sessionId);
      const attempt = matches.length === 1 ? matches[0] : null;
      const { tone, label } = attemptRowStatus(attempt);
      const laneTitle = attempt?.lane && !attempt.lane.unlinked ? titles.get(attempt.lane.id) : '分支归属待核对';
      const attemptId = attempt?.id ?? row.attemptId;
      const branchLabel = laneTitle + (attemptId ? ' · 尝试 ' + attemptId : '');
      return `<li>${showSession(row, 2, tone, label, {work,branchLabel})}</li>`;
    }).join('');
    groups.push(`<li data-canvas-work="${escape(work.id)}"><div class="desk-tree-work-head">
      <small class="desk-tree-work-tag">工作</small>
      <button type="button" class="desk-tree-work-link" data-module-work="${escape(work.id)}"
        aria-label="${escape(work.stage.title)}" aria-describedby="${statusId}"
        ${conversationScopeAttrs({moduleId:work.work.moduleId, workId:work.id})} data-action="${ide('open-work-details:' + enc(work.id))}">${escape(work.stage.title)}</button>
      <span class="desk-tree-work-meta"><small id="${statusId}">${escape(workStatus)}</small>
        <button type="button" class="desk-tree-work-detail" data-action="${ide('open-work-details:' + enc(work.id))}"
          ${conversationScopeAttrs({moduleId:work.work.moduleId, workId:work.id})}>工作详情 <span aria-hidden="true">→</span></button>
      </span></div>
      ${workSessions}${children ? `<ul>${children}</ul>` : ''}</li>`);
  }
  return groups.length ? `<ul class="desk-conversation-tree">${groups.join('')}</ul>` : `<p class="desk-module-empty">暂无已同步的具名对话。</p>`;
}

function readDrafts(ui, moduleId, works, sessions) {
  const store = ui.personal.get();
  const localSessions = new Map(sessions.map(row => [row.sessionId, row]));
  const workById = new Map(works.map(work => [work.id, work]));
  const summary = new Map();
  for (const row of sessions) {
    const text = ui.personal.draft('native-reply', [moduleId, row.workId ?? null, row.sessionId]);
    if (text.trim()) summary.set(row.sessionId, { ...row, count:Array.from(text).length,
      action:ide('open-conversation:' + enc(row.sessionId)), attrs:conversationScopeAttrs(row) });
  }
  for (const entries of [store.drafts,store.notes]) {
    for (const [key, value] of Object.entries(entries ?? {})) {
      let scope;
      try { scope = JSON.parse(key); } catch { continue; }
      if (!Array.isArray(scope) || scope.length !== 4) continue;
      const [mod, workId, sessionId] = scope;
      if (mod !== moduleId || typeof value !== 'string' || !value.trim()) continue;
      const row = localSessions.get(sessionId);
      const count = Array.from(value).length;
      if (row && (row.workId ?? null) === (workId ?? null)) {
        const group = summary.get(sessionId);
        summary.set(sessionId, { ...row, count:(group?.count ?? 0) + count, action:ide('open-conversation:' + enc(sessionId)),
          attrs:conversationScopeAttrs(row) });
      } else if (workById.has(workId)) {
        const work = workById.get(workId);
        const group = summary.get(workId);
        summary.set(workId, { workId, displayTitle:work.stage.title, count:(group?.count ?? 0) + count, action:ide('open-work-details:' + enc(workId)) });
      }
    }
  }
  return [...summary.values()];
}

function renderChangePulse(ui, module, works, sessions, exchange, drafts, records, registered) {
  const moduleId = module.id;
  const versionAction = ide('ontology:versions:' + enc(moduleId));
  const entries = [];
  function add(category, title, summary, row, action, session, label) {
    const origin = JSON.stringify([category, row.ref?.object_id ?? row.id ?? row.sessionId ?? null, title, label ?? summary]);
    entries.push({ category, title, summary, at:timeOf(row), action, session, label, origin });
  }
  for (const row of records.slice().sort(newest).slice(0, 4)) {
    add('module', row.title, row.summary ? truncate(row.summary, 180) : '', row, row.action, undefined, '阅读原文');
  }
  for (const row of (registered ? [] : readModuleVersionRows(ui.data, moduleId)).filter(row => row.summary).slice().sort(newest).slice(0, 4)) {
    const requirement = /requirement|acceptance/i.test(row.kind);
    const definition = ['module', 'module-presentation'].includes(row.kind);
    if (definition) {
      const repeated = row.summary === module.responsibility;
      add('module', row.kindLabel + ' · ' + businessVersion(row.ref, '已登记'),
        repeated ? '' : row.summary, row, versionAction, undefined, '查看模块版本');
    } else {
      add(requirement ? 'needs' : 'progress', row.title, row.summary, row, versionAction);
    }
  }
  for (const work of works) {
    const workAction = ide('open-work-details:' + enc(work.id));
    const workScope = {moduleId, workId:work.id};
    if (timeOf(work.work)) {
      add('progress', work.stage.title, work.view.dispositionLabel, work.work, workAction, workScope, '查看工作详情');
    }
    if (work.work.disposition === 'open' && work.view.version.changed && !selectVersionImpact(ui.data, work.work)?.decision) {
      add('decision', work.stage.title, '工作使用的项目需求已有新版。', work.work, ide('open-work-diff:' + enc(work.id)), undefined, '对照工作版本');
    }
    if (work.work.disposition === 'open' && work.view.reviewable) {
      add('decision', work.stage.title, '有结果等你确认。', work.work, workAction, workScope, '查看待确认成果');
    }
    if (work.work.disposition === 'open' && work.track.phase === 'approval_pending') {
      add('decision', work.stage.title, '交付已进入审批阶段。', work.work, workAction, workScope, '查看交付审批');
    }
    for (const outcome of work.view.outcomes) {
      add('progress', cleanBusinessTitle(outcome.label, work.stage.title), '已确认工作成果。', outcome, workAction, workScope, '查看工作成果');
    }
    const titles = branchTitles(work.track.strategies);
    for (const lane of work.track.strategies) {
      for (const attempt of lane.attempts.filter(row => row.verdict === 'fail' ||
        ['failed', 'interrupted', 'cancelled', 'unknown'].includes(row.status))) {
        const branch = sessions.find(row => row.workId === work.id && row.attemptId === attempt.id && row.sessionId === attempt.sessionId);
        const title = (lane.unlinked ? '分支归属待核对' : titles.get(lane.id)) + ' · 尝试 ' + attempt.id;
        const summary = attempt.verdict === 'fail' ? '独立检查未通过。请核对检查回执。' : '执行有待核对。请查看本次尝试的记录。';
        add('decision', title, summary, work.work, branch ? ide('open-conversation:' + enc(branch.sessionId)) : workAction,
          branch ?? workScope, branch ? '打开分支对话' : '查看工作记录');
      }
    }
  }
  for (const row of sessions.filter(row => ['closed', 'archived'].includes(row.state))) {
    add('progress', row.displayTitle, '对话已归档。', row, ide('open-conversation:' + enc(row.sessionId)), row);
  }
  const packages = registered ? null : ui.data.modulePackages(moduleId);
  for (const row of list(packages?.items).slice().sort(newest).slice(0, 2)) {
    add('progress', cleanBusinessTitle(row.title ?? row.label, '模块成果包'), '已保存成果包。', row, versionAction);
  }
  for (const row of exchange.rows.slice(0, 4)) {
    const work = ui.data.workOf(row.workId);
    const session = row.sessionTarget ?? sessions.find(item => item.sessionId === row.sessionId);
    const action = session ? ide('open-conversation:' + enc(session.sessionId)) :
      work ? ide('open-work-details:' + enc(work.id)) : null;
    const text = [row.caption,row.status].filter(Boolean).join(' · ');
    add(['blocked','returned','recheck','open'].includes(row.state) ? 'decision' : 'progress',
      cleanBusinessTitle(row.title, row.category), text, row, action, session, session ? '查看相关对话' : '');
    if (session && work && work.moduleId !== moduleId) {
      add('progress', cleanBusinessTitle(work.title, '主责工作'), text, row, ide('open-work-details:' + enc(work.id)));
    }
  }
  for (const draft of drafts) {
    add('progress', draft.displayTitle, '有本机草稿 · ' + draft.count + ' 字', draft, draft.action, draft);
  }
  const labels = {module:'模块资料',needs:'需求变更',progress:'进展与成果',decision:'待决策提醒'};
  const visible = entries.map((row,index) => ({ ...row, index })).sort((a, b) =>
    newest(a,b) || Number(b.category === 'decision') - Number(a.category === 'decision') || a.index - b.index).slice(0, 12);
  function renderChange(row) {
    return `<li data-change-type="${row.category}" data-change-origin="${escape(row.origin)}">
      <div class="desk-change-meta"><small>${labels[row.category]}</small>${row.at ? `<time>${escape(formatTime(row.at))}</time>` : ''}</div>
      <strong>${escape(row.title)}</strong>
      ${row.summary ? `<p>${escape(row.summary)}</p>` : ''}
      ${row.action ? renderSemanticButton({label:row.label || (row.category === 'needs' ? '查看版本' : '查看详情'),
        action:row.action,semantic:'subtle',extra:conversationScopeAttrs(row.session)}) : ''}
    </li>`;
  }
  const featured = ['decision', 'progress', 'module'].map(kind => visible.find(row => row.category === kind)).filter(Boolean);
  const recent = [...featured, ...visible.filter(row => !featured.includes(row))].slice(0, 3).sort(newest);
  const earlier = visible.filter(row => !recent.includes(row));
  return `<details open class="desk-change-pulse" data-ide-details="module-timeline:${escape(moduleId)}" aria-label="模块内最近变动">
    <summary class="desk-panel-title"><h2>模块内最近变动</h2></summary>
    ${recent.length ? `<ol class="desk-change-list">${recent.map(renderChange).join('')}</ol>` :
      `<p class="desk-module-empty">${exchange.loading ? '正在读取模块记录…' : '暂无已读的模块变动。'}</p>`}
    ${earlier.length ? `<details class="desk-change-history"><summary>其余 ${earlier.length} 条变动</summary>
      <ol class="desk-change-list" start="${recent.length + 1}">${earlier.map(renderChange).join('')}</ol></details>` : ''}
  </details>`;
}

const questionLabels = { open:'待回复', queued:'待认领', claimed:'已认领', replied:'已回复', closed:'已关闭', retracted:'已撤回' };
const deliverableLabels = { assigned:'已指派', claimed:'已认领', 'in-progress':'进行中', blocked:'受阻',
  submitted:'待验收', accepted:'已验收', returned:'已退回', recheck:'待复验' };

export function readCollaboration(ui, moduleId, sessions, session, { onlySession = false } = {}) {
  const { data } = ui;
  if (!moduleId) return {rows:[],packets:[],denied:false,loading:false,complete:false};
  const moduleQuestions = onlySession ? null : data.chain({kind:'module-questions',moduleId});
  const directQuestions = session?.conversationId ? data.chain({kind:'conversation-questions',conversationId:session.conversationId}) : null;
  const deliverables = onlySession ? null : data.chain({kind:'work-deliverables',moduleId});
  const participation = onlySession ? null : data.chain({kind:'participations',moduleId});
  const reads = [moduleQuestions,directQuestions,deliverables,participation].filter(Boolean);
  const privateReads = [moduleQuestions,directQuestions].filter(Boolean);
  const denied = privateReads.some(page => ['denied','missing'].includes(page.status));
  const entries = new Map();
  const packets = new Map();
  const moduleSessions = new Map([[moduleId,sessions]]);
  function sessionsIn(scope) {
    if (!scope || onlySession) return sessions;
    if (!moduleSessions.has(scope)) moduleSessions.set(scope,readModuleConversationRows(ui,scope));
    return moduleSessions.get(scope);
  }
  function findSession(scope, ref, sessionId) {
    if (!ref && !sessionId) return null;
    const known = sessionsIn(scope);
    return known.find(row => sameRef(row.ref,ref)) ?? (sessionId ? known.find(row => row.sessionId === sessionId) : null);
  }
  for (const row of [...list(moduleQuestions?.items), ...list(directQuestions?.items)]) {
    const detail = row.ref ? bodyOf(data.record(row.ref)) : null;
    const sender = findSession(detail?.senderModuleId,detail?.senderConversationRef,detail?.senderSessionId);
    const from = sender?.displayTitle ?? data.sessionOf(detail?.senderSessionId)?.title;
    const recipient = findSession(detail?.recipientModuleId,detail?.recipientConversationRef ?? detail?.claimedConversationRef,
      detail?.recipientSessionId ?? detail?.claimedSessionId);
    const sessionTarget = recipient ?? sender;
    const entry = {...row,
      title:row.question ?? detail?.question, category:row.kind === 'objection' || detail?.kind === 'objection' ? '异议' : '协查问题',
      kind:row.kind ?? detail?.kind, crossModule:Boolean(detail?.senderModuleId && detail?.recipientModuleId && detail.senderModuleId !== detail.recipientModuleId),
      branchId:detail?.attemptRef?.object_id ?? detail?.branchRef?.object_id,
      status:questionLabels[row.state], caption:[from,row.packetAvailable ? '附交接包' : null].filter(Boolean).join(' · '),
      sessionTarget,sessionId:sessionTarget?.sessionId ?? detail?.recipientSessionId ?? detail?.claimedSessionId,
      workId:detail?.workRef?.object_id ?? recipient?.workId ?? sender?.workId};
    entries.set(row.id,entry);
    if (detail?.packetRef) {
      const body = bodyOf(data.record(detail.packetRef));
      if (!body) continue;
      const packetEntries = list(body.entries ?? body.items);
      packets.set(detail.packetRef.object_id, packetEntries);
      entries.set(detail.packetRef.object_id,{...entry,id:detail.packetRef.object_id,title:body.title ?? row.question,
        category:'上下文交接包',status:'已共享',caption:from,
        packetAvailable:true,handoffKinds:packetEntries.map(item => item.kind)});
    }
  }
  for (const row of list(deliverables?.items)) {
    const responsibleModuleId = row.responsibleModuleRef?.object_id;
    const primaryModuleId = row.primaryModuleRef?.object_id;
    const members = row.actorRef && responsibleModuleId ? data.chain({kind:'module-members',moduleId:responsibleModuleId}) : null;
    const term = list(members?.items).find(item => sameRef(item.ref,row.actorRef));
    const recipient = findSession(responsibleModuleId,row.recipientConversationRef);
    const actorSession = findSession(responsibleModuleId,null,term?.sessionId);
    const actor = term ? actorSession?.displayTitle ?? data.sessionOf(term.sessionId)?.title : null;
    const sessionTarget = actorSession ?? recipient;
    const claimant = row.actorRef ? cleanBusinessTitle(actor,'认领人待核对') : recipient?.displayTitle;
    const reason = ['returned','recheck','blocked'].includes(row.state) ? row.reason : null;
    entries.set(row.id,{...row,category:'协作交付项',status:deliverableLabels[row.state],
      crossModule:Boolean(primaryModuleId && responsibleModuleId && primaryModuleId !== responsibleModuleId),
      workId:row.workRef?.object_id,sessionTarget,sessionId:sessionTarget?.sessionId ?? term?.sessionId,caption:[claimant,reason].filter(Boolean).join(' · ')});
  }
  for (const row of list(participation?.items).filter(item => item.evidence?.kind === 'verified-integration-input')) {
    entries.set('participation:' + row.id,{...row,category:'跨组参与',status:'整合输入已核验',workId:row.id,caption:data.moduleOf(row.primaryModuleId)?.name});
  }
  return {rows:[...entries.values()].sort(newest),packets:[...packets.values()].flat(),denied,
    loading:reads.some(page => page.loading || page.status === 'loading'),complete:reads.length > 0 && reads.every(page => page.status === 'available')};
}

export function renderCollaborationDenial(ui, sessions, denied) {
  if (!denied) return '';
  const { ctx } = ui;
  const registered = sessions.filter(session => session.conversationId && session.sessionId !== ctx.currentConversationId);
  const moduleSession = registered.find(session => !session.workId) ?? registered[0];
  const recovery = moduleSession && ctx.host?.openSession
    ? {label:'打开模块专属会话查看',action:ide('native-session:' + enc(moduleSession.sessionId)),iconName:'external'}
    : ctx.openProjectManagementSession
      ? {label:'打开项目管理会话',action:ide('project-management-session'),iconName:'external'}
      : ctx.showHostProjectConnection
        ? {label:'核对项目连接与权限',action:ide('host-connection')}
        : null;
  return `<div class="desk-collaboration-denied" data-collaboration-denied role="status">
    <p><strong>当前会话无查看权限</strong>。请在有权限的模块对话中查看协查问答和交接包。</p>
    ${recovery ? renderSemanticButton({...recovery,semantic:'subtle'}) : ''}</div>`;
}

export function contextCategory(kind) {
  if (kind === 'claim' || kind === '主张') return { label:'主张',tone:'teal' };
  if (kind === 'exception' || kind === '例外') return { label:'例外',tone:'amber' };
  if (kind === 'objection' || ['异议','未决异议','待解异议'].includes(kind)) return { label:'待解异议',tone:'violet' };
  return {label:'待确认',tone:'sky'};
}

export function circuitWorkMode(track) {
  return track.wfData?.completionKind === 'design_only' || track.wfData?.terminalOutcome === 'scoped_complete' ||
    track.task?.terminalOutcome === 'scoped_complete' ? 'design' : track.mode;
}

// A branch conversation shows its own lane and retains the work-wide comparison.
export function renderCircuitWork(ui, vm, scene = {}) {
  const { track } = vm;
  const mode = circuitWorkMode(track);
  const strategies = list(track.strategies);
  const lanes = scene.attemptId ? strategies.filter(lane => lane.attempts.some(attempt => attempt.id === scene.attemptId)) : strategies;
  return `<article class="desk-circuit-work" data-canvas-work="${escape(vm.id)}" data-mode="${escape(mode)}">
    ${mode === 'formal' ? renderHeavyTrack(ui, vm, scene, lanes) : renderLightTrack(ui, vm, mode, scene)}
  </article>`;
}

export function renderLightTrack(ui, vm, mode, scene = {}) {
  const work = vm?.work;
  const id = enc(work?.id ?? '');
  const title = mode === 'design' ? '方案设计已完成' : mode === 'preparing' ? '已准备多方案验证' : '轻量直接推进';
  const canPrepare = work ? vm.track.canPrepare : scene.module && !scene.module.archived &&
    ['create-work', 'bind-work-conversation', 'prepare-formal-work'].every(action => ui.capability(action));
  const feedback = mode === 'light' && scene.session ? ui.upgradeFeedback : null;
  const upgrade = canPrepare ? (scene.session ? ide('conversation-upgrade:' + enc(scene.session.sessionId)) :
    ide('upgrade-formal:' + id)) : '';
  const sessionId = scene.session?.sessionId;
  const embedded = ui.ctx?.nativeConversation?.presentation === 'embedded';
  const canReplyHere = sessionId && sessionId === ui.state?.nativeTarget?.sessionId &&
    (embedded ? ui.nativeEmbedStatus === 'ready' : (ui.nativeView?.canSend || ui.nativeEmbedStatus === 'ready'));
  const guidance = canReplyHere ? '在本页对话中推进工作。需要比较多个方案时，可开启执行泳道。'
    : '这里可以查阅工作目标与依据。需要比较多个方案时，可开启执行泳道。';
  return `<section class="desk-light-track" data-mode="${escape(mode)}">
    <div class="desk-panel-title"><h2>${title}</h2></div>
    <p>${escape(mode === 'design' ? '保留已完成的方案设计和原始依据。'
      : mode === 'preparing' ? '已保存当前目标、对话与需求版本。确认后即可进入多方案并行验证。'
      : guidance)}</p>
    <div class="desk-panel-actions">
      ${mode === 'preparing' ? [
        {label:'建立正式执行流',action:ide('create-formal:' + id),semantic:'primary',disabled:!vm.track.canCreateFormal},
        {label:'退回轻量推进',action:ide('discard-formal:' + id),semantic:'subtle',disabled:!vm.track.canDiscardPrep},
      ].map(renderSemanticButton).join('') : mode === 'light' && upgrade ? renderSemanticButton({
        label:'开启执行泳道',action:upgrade,semantic:'subtle',iconName:'branch',
        disabled: Boolean(feedback),
        extra:[scene.moduleId ? `data-module-id="${escape(scene.moduleId)}"` : '',
          feedback ? 'aria-describedby="desk-upgrade-error"' : ''].filter(Boolean).join(' '),
      }) : mode === 'light' && scene.session ? '<span class="desk-module-empty">当前连接可查看讨论。如需开启执行泳道，请切换到具备该权限的连接。</span>' : ''}
    </div>
    ${feedback ? `<div class="desk-incomparable">
      <p id="desk-upgrade-error" role="alert">${escape(feedback.message)}</p>
      ${feedback.refresh ? renderSemanticButton({label:'重新加载',action:ide('refresh'),semantic:'subtle',iconName:'refresh'}) : ''}
    </div>` : ''}
  </section>`;
}

function renderHeavyTrack(ui, vm, scene, lanes) {
  const { track } = vm;
  // A task summary can precede the directory that identifies its dispatch branches.
  // A temporary attempt/form id cannot restore a branch control once the genuine branch arrives.
  const incompleteGroups = !lanes.length || lanes.some(lane => lane.unlinked || lane.ref?.object_type !== 'execution_flow_dispatch_branch');
  if (track.evidence?.groupingPending && incompleteGroups) {
    const samples = collectSamples(vm, []);
    return '<section class="desk-flow-panel desk-swimlane"><header class="desk-panel-title"><h2>执行泳道</h2></header>' +
      '<p role="status">正在核对方案与已登记尝试的归属…</p></section>' +
      (samples.size ? renderSamples(vm, samples, scene.session?.sessionId, null, new Map(), true) : '');
  }
  const { axes } = track;
  const strategies = list(track.strategies);
  const titles = branchTitles(strategies);
  const samples = collectSamples(vm, strategies);
  const fixed = vm.view?.version?.fixed;
  const main = businessVersion(fixed, '查看起始依据');
  const active = new Set(['basis','checks','adoption',...lanes.map(lane => lane.id)]).has(vm.savedState?.circuitNode)
    ? vm.savedState.circuitNode : lanes.find(lane => lane.attempts.length)?.id ?? 'basis';
  const activeBranch = lanes.find(lane => lane.id === active)?.id;
  const checkSummary = attemptChecks(strategies.flatMap(lane => lane.attempts));
  const showAttemptChecks = checkSummary.unresolved || axes?.verdict?.incomparable;
  const verdict = scene.attemptId ? attemptChecks(lanes.flatMap(lane => attemptsInScene(lane, scene))).label
    : showAttemptChecks ? checkSummary.label : axes?.verdict?.value ?? checkSummary.label;
  const decisions = canReadBranchDecisions(ui, vm.work, scene.session?.sessionId) && lanes.some(lane => lane.attempts.length)
    ? ui.data.branchDecisions(vm.id, scene.session.sessionId) : null;
  const selected = lanes.some(lane => attemptsInScene(lane, scene).some(attempt =>
    scopedBranchDecision(decisions, vm.work, lane, attempt)?.selected));
  const delivery = track.evidence?.deliveryCandidate;
  const chosenLane = delivery && strategies.find(lane => lane.attempts.some(attempt =>
    sameRef(attempt.ref, delivery.attemptRef) && sameRef(attempt.candidateRef, delivery.candidateRef)));
  const chosenId = delivery?.attemptRef.object_id;
  const approvalText = {approved:'该快照已获批准。', rejected:'该快照的审批结论为拒绝。', pending:'该快照尚待审批。'}[axes?.humanDecision?.state] ?? '';
  const choice = chosenId && (!scene.attemptId || scene.attemptId === chosenId)
    ? `<p data-delivery-selected-attempt="${escape(chosenId)}">交付快照已选定${chosenLane && !chosenLane.unlinked ? '「' + escape(titles.get(chosenLane.id)) + '」的' : ''}尝试 ${escape(chosenId)} 作为交付候选。${approvalText}</p>` : '';
  const adoption = selected || !scene.attemptId && axes?.adoption?.adopted ? '已采用' : '人工采用与封包';
  const enableAdoption = scene.session && canEnableBranchAdoption(ui) ? renderSemanticButton({
    label:'启用人工采用', action:ide('enable-branch-adoption'), semantic:'subtle', extra:'data-branch-adoption-enable',
  }) : '';
  const controls = (key, title, extra = '', badge = '') => `<button type="button" class="desk-track-node" data-circuit-pick="${escape(key)}"
    aria-pressed="${key === active}" ${extra}>${badge ? '' : '<i class="desk-stop-mark" aria-hidden="true"></i>'}<span class="desk-track-name">${escape(title)}</span>${badge}</button>`;
  const detail = (key, title, markup) => `<div data-circuit-detail="${escape(key)}" ${key === active ? '' : 'hidden'}>
    <h3>${escape(title)}</h3>${markup}</div>`;
  const versionAction = ide('open-work-diff:' + enc(vm.id));
  const handoff = type => ide('formal-handoff:' + enc(vm.id) + ':' + type);
  const groupingFailed = incompleteGroups && [track.evidence?.branches,track.evidence?.attempts]
    .some(page => ['error','unavailable','unverified','unknown'].includes(page?.status));
  return `<section class="desk-flow-panel desk-swimlane">
    <header class="desk-panel-title"><h2>执行泳道</h2>
      ${track.phaseLabel ? `<span class="desk-module-rev">${escape(track.phaseLabel)}</span>` : ''}</header>
    ${groupingFailed ? `<p role="status">尚未核对全部方案归属。${renderSemanticButton({
      label:'重新读取方案与尝试',action:ide('refresh'),semantic:'subtle',
    })}</p>` : ''}
    <div class="desk-track-scroll" tabindex="0" role="region" aria-label="执行泳道图">
    <div class="desk-heavy-track" data-route-selected="${Boolean(activeBranch)}" style="--desk-lane-count:${Math.max(1,lanes.length)}">
      ${['固定依据','方案分支','独立核验','人工采用'].map((label, index) =>
        `<h3 class="desk-track-heading" data-track-step="0${index + 1}">${label}</h3>`).join('')}
      <div class="desk-track-stage" data-track-stage="basis">${controls('basis', main)}</div>
      ${renderRail('split', lanes, activeBranch)}
      <div class="desk-branch-lanes">
        ${lanes.length ? lanes.map(lane => renderBranch(lane, titles.get(lane.id), scene, controls, vm.work, decisions)).join('') :
          '<p class="desk-branch-gap">还没有可读的执行方案。</p>'}
      </div>
      ${renderRail('merge', lanes, activeBranch)}
      <div class="desk-track-stage" data-track-stage="checks">${controls('checks', verdict)}</div>
      ${renderRail('tail', lanes, activeBranch)}
      <div class="desk-track-stage" data-track-stage="adoption">${controls('adoption', adoption)}</div>
    </div></div>
    <section class="desk-track-readout" data-circuit-readout aria-label="执行阶段详情" aria-live="polite">
      ${detail('basis', '起始依据', `<p>${fixed ? '本次执行依据' + escape(businessVersion(fixed, '创建时保存的项目需求')) + '。' :
        '这段对话暂无可核对的需求版本。'}</p>
        ${fixed ? renderSemanticButton({label:'查看需求与变更',action:versionAction,semantic:'subtle',iconName:'versions'}) : ''}`)}
      ${lanes.map(lane => detail(lane.id, titles.get(lane.id), renderBranchDetail(ui, vm, lane, scene, handoff, decisions, titles))).join('')}
      ${detail('checks', '样本核验', `<p>${escape(verdict)}。选择下方样本可查看各方案的期望值、实测值和检查结论。</p>`)}
      ${detail('adoption', '人工采用与封包', `${choice}<p>${escape(selected ? '已确认采用候选' : scene.attemptId
        ? '该尝试的采用结论待核对' : axes?.adoption?.value ?? '尚无可读的采用记录')}。</p>
        ${axes?.adoption?.adopted ? renderSemanticButton({label:'查看采用与归档',action:versionAction,semantic:'subtle'}) :
          !selected && !choice ? '<p>请打开具体方案核对检查结论和可办理的操作。</p>' : ''}
        ${enableAdoption}
        ${vm.work.disposition === 'open' ? renderSemanticButton({label:'准备保留上下文的续谈交接',action:handoff('continue'),semantic:'subtle'}) : ''}`)}
    </section>
  </section>
  ${renderStrategyComparison(ui, vm, scene, strategies, decisions, samples, titles)}
  ${renderSamples(vm, samples, scene.session?.sessionId, activeBranch, titles)}
  ${axes ? `<section class="desk-flow-panel"><header class="desk-panel-title"><h2>工作状态</h2></header>
    <dl class="desk-track-facts" aria-label="执行状态">${Object.values(axes).map(axis => {
      const useCheckSummary = axis.key === 'verdict' && showAttemptChecks;
      const value = axis.key === 'adoption' && selected && !axes.adoption.adopted ? '已确认采用候选' :
        useCheckSummary ? checkSummary.label : axis.value;
      const tone = axis.key === 'adoption' && selected ? 'ok' : useCheckSummary ? checkSummary.tone : axis.tone;
      return `<div data-tone="${escape(tone)}" data-axis="${escape(axis.key)}"><dt>${escape(axis.label)}</dt><dd>${escape(value)}</dd></div>`;
    }).join('')}</dl></section>` : ''}`;
}

function attemptChecks(attempts) {
  const passed = attempts.filter(attempt => attempt.verdict === 'pass').length;
  const failed = attempts.filter(attempt => attempt.verdict === 'fail').length;
  const missing = attempts.filter(attempt => attempt.checkReceipt === 'missing').length;
  const unknown = attempts.length - passed - failed - missing;
  const unresolved = missing + unknown;
  const values = [[passed, '通过'], [failed, '未通过'], [missing, '未见回执'], [unknown, '结论待核对']];
  const parts = values.filter(([count]) => count > 0).map(([count, label]) => count + ' ' + label);
  const label = parts.length ? [attempts.length + ' 次尝试', ...parts].join(' · ') : '核验回执待核对';
  return {label, unresolved, tone:failed ? 'bad' : unresolved && passed ? 'warn' : passed ? 'ok' : 'muted'};
}

function renderRail(kind, lanes, activeBranch) {
  // The equal-height lane rows and SVG share one grid row. These endpoints remain
  // on each card's centerline even when a translated title wraps or the panel resizes.
  const paths = kind === 'tail' ? '<path data-rail-common d="M0 50 H100"/>' : lanes.map((lane, index) => {
    const y = (index + 0.5) * 100 / lanes.length;
    const [start,end] = kind === 'split' ? [50,y] : [y,50];
    return `<path data-rail-branch="${escape(lane.id)}" data-route-active="${lane.id === activeBranch}"
      d="M0 ${start} C48 ${start} 52 ${end} 100 ${end}"/>`;
  }).join('');
  const arrows = kind === 'split' ? lanes.map((lane, index) =>
    `<i class="desk-rail-arrow" data-rail-branch="${escape(lane.id)}" data-route-active="${lane.id === activeBranch}"
      style="--rail-end:${(index + .5) * 100 / lanes.length}%"></i>`).join('') :
    '<i class="desk-rail-arrow" data-rail-common style="--rail-end:50%"></i>';
  return `<div class="desk-rail-slot" data-rail-kind="${kind}" aria-hidden="true"><svg data-circuit-rail="${kind}" viewBox="0 0 100 100"
    preserveAspectRatio="none" focusable="false">${paths}</svg>${arrows}</div>`;
}

const runningStates = new Set(['running', 'executing']);
const settledStates = new Set(['failed', 'completed', 'closed', 'cancelled', 'check_failed', 'checked', 'succeeded', 'verified']);

function attemptsInScene(lane, scene) {
  const attempts = list(lane.attempts);
  return scene.attemptId ? attempts.filter(attempt => attempt.id === scene.attemptId) : attempts;
}

function renderBranch(lane, title, scene, controls, work, decisions) {
  const shown = attemptsInScene(lane, scene);
  const running = shown.length ? shown.some(attempt => runningStates.has(attempt.status))
    : !scene.attemptId && runningStates.has(lane.status);
  const failed = shown.some(attempt => attempt.verdict === 'fail');
  const passed = shown.some(attempt => attempt.verdict === 'pass');
  const confirmedCandidate = shown.some(attempt => scopedBranchDecision(decisions, work, lane, attempt)?.candidateRef);
  const runFailed = shown.some(attempt => attempt.status === 'failed');
  const summary = shown.length > 1 ? attemptChecks(shown) : null;
  let status = running ? '正在运行' : failed ? '检查未通过' : runFailed ? '运行失败' :
    passed ? '方案检查通过' : confirmedCandidate ? '候选验证通过' : lane.status === 'planned' ? '已准备' : '等待检查';
  if (summary) status = [running ? '正在运行' : runFailed ? '运行失败' : '', summary.label].filter(Boolean).join(' · ');
  const tone = running ? 'active' : failed || runFailed ? 'bad' : summary?.tone ?? (passed || confirmedCandidate ? 'ok' : 'muted');
  return `<div class="desk-branch-lane" data-canvas-branch="${escape(lane.id)}"
    data-branch-matches="${escape(JSON.stringify([lane.id,lane.branchId,...shown.map(attempt => attempt.id)].filter(Boolean)))}" data-tone="${tone}">
    ${controls(lane.id, title, 'data-branch-pick', `<span class="desk-branch-status"${running ? ' data-running' : ''}>${status}</span>`)}
  </div>`;
}

function renderBranchDetail(ui, vm, lane, scene, handoff, decisions, titles) {
  const shown = attemptsInScene(lane, scene);
  const projectId = ui.data.scope?.()?.projectId;
  return shown.length ? '<ul class="desk-branch-evidence">' + shown.map(attempt => {
    const session = ui.data.sessionOf(attempt.sessionId);
    const label = cleanBusinessTitle(ui.personal.label(attempt.sessionId) || session?.title || attempt.sessionTitle,
      attempt.isRetry ? '重试记录' : '本次执行');
    const verdict = attempt.verdict === 'pass' ? '独立方案检查通过' : attempt.verdict === 'fail' ? '独立方案检查未通过'
      : attempt.checkReceipt === 'received' ? '已收到独立方案检查回执，结论待核对' : '尚未收到独立方案检查回执';
    const hasReviewEvidence = exactRef(attempt.candidateRef, projectId) && exactRef(attempt.receiptRef, projectId);
    const canPrepareAdoption = hasReviewEvidence && attempt.verdict === 'pass' &&
      vm.track.phase === 'approval_pending' && !vm.track.axes?.verdict?.incomparable && vm.work.disposition === 'open';
    const canPrepareRetry = exactRef(attempt.ref, projectId) && settledStates.has(attempt.status) &&
      (attempt.verdict === 'fail' || attempt.status === 'failed') && vm.work.disposition === 'open';
    const target = `data-branch-id="${escape(lane.id)}" data-attempt-id="${escape(attempt.id)}"`;
    const row = scopedBranchDecision(decisions, vm.work, lane, attempt);
    const conversationId = scene.session?.sessionId;
    const recovery = decisions ? ui.ctx.branchDecisionRecovery?.(vm.id, conversationId, attempt.id) ?? [] : [];
    const actions = [
      ['adopt', '采用方案', canPrepareAdoption, '准备采用确认材料', Boolean(row?.selected)],
      ['retry', '打回重试', canPrepareRetry, '准备打回复验材料', Boolean(row?.retry?.recorded?.length)],
    ].map(([kind, title, canHandoff, handoffTitle, recorded]) => {
      const action = branchDecisionActions[kind];
      const checking = recovery.includes(action);
      const waiting = !recorded && vm.work.disposition === 'open' && decisionChoices(row, kind).length > 0;
      if (checking || waiting && ui.capability(action) && !ui.data.readState().stale && ui.ctx.isWriteScopeCurrent?.() !== false) {
        return renderSemanticButton({label:checking ? '核对原' + title + '操作' : title,
          action:ide('branch-decision:' + enc(vm.id) + ':' + kind),semantic:'subtle',
          extra:`data-branch-decision="${kind}" ${target}`});
      }
      return !recorded && (canHandoff || waiting) ? renderSemanticButton({
        label:handoffTitle,action:handoff(kind),semantic:'subtle',extra:target,
      }) : '';
    }).join('');
    const decisionStatus = (kind, message) => `<p role="status" data-branch-decision-status="${kind}" ${target}>${escape(message)}</p>`;
    const recordedRetry = row?.retry?.recorded?.[0];
    const retryTitle = recordedRetry && titles.get(recordedRetry.branchId);
    const missingBasis = list(decisions?.coverage?.gaps).some(gap => gap.reason === 'retry-target-needs-current-frozen-basis');
    const retryGap = row?.retry?.eligible === true && ui.capability(branchDecisionActions.retry) &&
      (decisions.coverage?.state === 'complete' || missingBasis) && vm.work.disposition === 'open' &&
      !row.retry?.recorded?.length && !row.retry?.choices?.length
      ? '<p>当前没有可选的重试分支。请在本工作的正式任务对话里，用协作工具为同一策略准备独立执行目录，冻结新的分支表单并建立待派发分支，再回到此处登记重试。</p>' : '';
    const tone = attempt.verdict === 'fail' || attempt.status === 'failed' ? 'bad' : attempt.verdict === 'pass' ? 'ok' : 'muted';
    return `<li data-tone="${tone}"><strong>${escape(label)}</strong>
      <span class="desk-branch-attempt">尝试 ${escape(attempt.id)}${attempt.isRetry ? ' · 重试' : ''}${lane.unlinked ? ' · 分支归属待核对' : ''}</span>
      <p><strong>${verdict}。</strong>${attempt.status === 'failed' ? ' 本次运行失败。' : ''}
        ${row?.candidateRef ? ' 此候选的验证已通过。' : attempt.candidateRef ? ' 已保存候选成果。' : ''}</p>
      ${attempt.analystNote ? `<p>${escape(attempt.analystNote)}</p>` : ''}
      ${row?.selected ? decisionStatus('adopted', '已采用此候选。') : ''}
      ${recordedRetry ? decisionStatus('retry-recorded',
        (retryTitle ? '已登记重试至「' + retryTitle + '」。' : '已登记打回重试。') + '派发需另行确认。') : ''}
      ${retryGap}
      <div class="desk-panel-actions">
        ${exactRef(attempt.receiptRef, projectId) && typeof ui.ctx.readRecord === 'function' ?
          renderWorkReceiptButton(attempt.receiptRef, attempt.id) : ''}
        ${attempt.sessionId && attempt.sessionId !== scene.session?.sessionId ? renderSemanticButton({label:'打开分支对话',
          action:ide('open-conversation:' + enc(attempt.sessionId)),semantic:'subtle',extra:conversationScopeAttrs({
            moduleId:vm.work.moduleId,workId:vm.id,attemptId:attempt.id,
          })}) : ''}
        ${actions}
      </div></li>`;
  }).join('') + '</ul>' : '<p>该方案还没有可读的执行回执。</p>';
}

function evidenceValue(value, { expected = false } = {}) {
  if (value == null) return expected ? '尚未记录期望值' : '尚未返回结果（未观测）';
  if (value === 'UNKNOWN_SOURCE') return '来源未知';
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return '见检查的原始记录';
  return truncate(cleanBusinessTitle(String(value), '见检查的原始记录'), 120);
}

function collectSamples(vm, strategies) {
  const samples = new Map(list(vm.samples).map(sample => [sample.id, { ...sample, records: [] }]));
  for (const lane of strategies) {
    for (const attempt of lane.attempts) {
      for (const check of list(attempt.checkItems)) {
        const id = check.sampleId ?? check.itemId ?? check.id;
        if (!id) continue;
        if (!samples.has(id)) samples.set(id, { id, label: cleanBusinessTitle(check.label ?? id, '检查样本'), records: [] });
        samples.get(id).records.push({ lane, attempt, check });
      }
    }
  }
  for (const sample of samples.values()) {
    for (const lane of strategies) {
      for (const attempt of lane.attempts) {
        if (!sample.records.some(row => row.attempt === attempt)) sample.records.push({ lane, attempt, check: null });
      }
    }
  }
  return samples;
}

function renderSamples(vm, samples, sessionId, activeBranch, titles, readingBranches = false) {
  const active = samples.get(vm.selectedSample) ?? [...samples.values()].find(sample => sample.records.length) ?? samples.values().next().value;
  return `<section class="desk-samples desk-flow-panel" aria-label="样本核验矩阵">
    <header class="desk-panel-title"><h2>样本核验矩阵</h2></header>
    ${samples.size ? `<div class="desk-sample-list" aria-label="选择样本">${[...samples.values()].map(sample =>
      `<button type="button" class="desk-sample-btn" aria-pressed="${sample.id === active?.id}" data-sample-id="${escape(sample.id)}"
        data-canvas-sample="${escape(sample.id)}" data-work-id="${escape(vm.id)}" data-session-id="${escape(sessionId)}">${escape(cleanBusinessTitle(sample.label, '检查样本'))}</button>`).join('')}</div>
      ${[...samples.values()].map(sample => `<div class="desk-sample-readout" data-sample-readout="${escape(sample.id)}" ${sample.id === active?.id ? '' : 'hidden'}>
        ${sample.records.length ? `<table><thead><tr><th scope="col">执行方案</th><th scope="col">期望值</th><th scope="col">实测值</th><th scope="col">检查</th></tr></thead>
          <tbody>${sample.records.map(({lane,attempt,check}) => {
            const status = check?.status ?? check?.verdict;
            const tone = ['pass','passed'].includes(status) ? 'ok' : ['fail','failed'].includes(status) ? 'bad' : 'muted';
            return `<tr data-sample-branch="${escape(lane.id)}" data-route-active="${lane.id === activeBranch}"
              data-sample-attempt="${escape(attempt.id)}" tabindex="-1"><th scope="row">${escape(titles.get(lane.id))}${lane.attempts.length > 1 || attempt.isRetry
                ? `<small>${escape('尝试 ' + attempt.id + (attempt.isRetry ? ' · 重试' : ''))}</small>` : ''}</th>
              <td>${escape(evidenceValue(check?.expected,{expected:true}))}</td><td>${escape(evidenceValue(check?.observed))}</td>
              <td><span data-tone="${tone}">${tone === 'ok' ? '通过' : tone === 'bad' ? '未通过' : '待检查'}</span>
                ${check?.reason ? `<small class="desk-sample-reason">${escape(check.reason)}</small>` : ''}</td></tr>`;
          }).join('')}</tbody></table>` : readingBranches ? '<p>正在读取这个样本的方案和检查结果。</p>' : '<p>尚未返回这个样本的检查结果。</p>'}
      </div>`).join('')}` : '<p>暂无可读的验收样本。</p>'}
  </section>`;
}

const boundCircuits = new WeakSet();

export function bindAfterRender(ui, root) {
  const canvas = root?.querySelector?.('[data-circuit-canvas]');
  if (!canvas || boundCircuits.has(canvas)) return;
  boundCircuits.add(canvas);
  canvas.addEventListener('click', event => {
    const link = event.target.closest('[data-strategy-sample]');
    if (link) {
      const section = link.closest('.desk-circuit-work')?.querySelector('.desk-samples');
      const button = [...(section?.querySelectorAll('[data-canvas-sample]') ?? [])].find(node =>
        node.dataset.canvasSample === link.dataset.strategySample);
      if (!button) return;
      button.click();
      const readout = [...section.querySelectorAll('[data-sample-readout]')].find(node =>
        node.dataset.sampleReadout === link.dataset.strategySample);
      const target = [...(readout?.querySelectorAll('[data-sample-attempt]') ?? [])].find(row =>
        row.dataset.sampleAttempt === link.dataset.strategyAttempt) ?? button;
      target.focus();
      return;
    }
    const sample = event.target.closest('[data-canvas-sample][data-work-id]');
    if (sample) {
      pickCircuitSample(sample);
      const key = sample.dataset.sessionId ? 'conversation:' + sample.dataset.sessionId : 'work:' + sample.dataset.workId;
      ui.personal.patchObjectState(key, { selectedSample: sample.dataset.canvasSample });
    }
    const node = event.target.closest('[data-circuit-pick]');
    if (node) {
      const key = canvas.dataset.conversationSession ? 'conversation:' + canvas.dataset.conversationSession : null;
      pickCircuitStage(node);
      if (key) ui.personal.patchObjectState(key, { circuitNode: node.dataset.circuitPick });
    }
  });
}

export function pickCircuitStage(button) {
  const section = button.closest('.desk-flow-panel');
  if (!section) return;
  for (const node of section.querySelectorAll('[data-circuit-pick]')) node.setAttribute('aria-pressed', String(node === button));
  for (const detail of section.querySelectorAll('[data-circuit-detail]')) detail.hidden = detail.dataset.circuitDetail !== button.dataset.circuitPick;
  const work = section.closest('.desk-circuit-work');
  const activeBranch = button.hasAttribute('data-branch-pick') ? button.dataset.circuitPick : null;
  section.querySelector('.desk-heavy-track').dataset.routeSelected = String(Boolean(activeBranch));
  for (const path of section.querySelectorAll('[data-rail-branch]')) path.dataset.routeActive = String(path.dataset.railBranch === activeBranch);
  for (const row of work.querySelectorAll('[data-sample-branch]')) row.dataset.routeActive = String(row.dataset.sampleBranch === activeBranch);
}

export function pickCircuitSample(button) {
  const section = button.closest('.desk-samples');
  if (!section) return;
  for (const other of section.querySelectorAll('[data-canvas-sample]')) other.setAttribute('aria-pressed', String(other === button));
  for (const readout of section.querySelectorAll('[data-sample-readout]')) readout.hidden = readout.dataset.sampleReadout !== button.dataset.canvasSample;
}
