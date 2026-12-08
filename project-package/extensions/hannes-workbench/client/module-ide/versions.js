import { escape, list, versionTag, encode, sameRef, exactRef, modulePathText, truncate, lineDiff, planItemText } from './format.js';
import { buildBasisDiff } from './vm.js';
import { renderMachineIdCapsule, renderSemanticButton, signalLabel } from './components.js';
import { maintenanceArchitecture, maintenanceTitle } from './home.js';

const recordKinds = {
  requirement: '项目需求', architecture: '架构', module: '模块定义',
  'module-presentation': '模块目录', 'module-requirement': '局部需求', 'module-architecture':'模块架构',
};

function cleanDisplay(value) {
  return String(value ?? '').replace(/\bbm_[0-9a-z_-]+\b|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b(?:sha256:)?[\da-f]{64}\b/giu, '（查看技术编号）');
}

const show = value => escape(cleanDisplay(value));
const idOf = ref => ref?.object_id;
const recordType = ref => ref?.object_type;
const recordGroup = ref => JSON.stringify([ref?.project_id, recordType(ref), idOf(ref)]);
const pinned = (ref, projectId) => exactRef(ref, projectId) && /^[a-f0-9]{64}$/u.test(ref.digest);
const timelineDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });

function section(title, content, area = '') {
  return '<section class="ide-gov-section' + (area ? ' ide-version-review-' + area : '') + '"><h2>' + title + '</h2>' + content + '</section>';
}

function gap(fact, reason, reasonCode = '暂未同步', exit = {}) {
  return '<p class="ide-gov-meta">' + show(fact + '。' + (reason ?? '')) + '</p>' +
    (exit.action ? renderSemanticButton({ label: exit.actionLabel, action: exit.action }) : '');
}

function rawRecord(read) {
  if (read?.status !== 'available') return null;
  const entry = read.record ?? {};
  return entry.record ?? entry.payload ?? entry;
}

function titleText(row, kind) {
  const title = cleanDisplay(row?.title ?? row?.name);
  return title && title !== cleanDisplay(idOf(row?.ref)) ? title : recordKinds[kind] ?? '版本记录';
}

function versionsFor(data, moduleId) {
  const scoped = data.versions().filter(row => {
    if (!pinned(row?.ref, data.scope()?.projectId)) return false;
    if (moduleId) {
      if (row.moduleId === moduleId) return true;
      return ['module', 'module-presentation'].includes(row.type) && idOf(row.ref) === moduleId;
    }
    return !row.moduleId && ['requirement', 'architecture'].includes(row.type ?? row.kind);
  });
  const current = moduleId ? data.moduleOf(moduleId) : data.requirement();
  const fallback = current?.semanticRef ?? current?.ref;
  if (pinned(fallback, data.scope()?.projectId)) {
    const index = scoped.findIndex(row => sameRef(row.ref, fallback));
    if (index >= 0) scoped[index] = { ...scoped[index], current: true };
    else scoped.unshift({ ref: fallback, type: moduleId ? 'module' : 'requirement', title: current.title ?? current.name,
      summary: current.responsibility ?? current.goal, current: true });
  }
  const documents = moduleId ? list(data.documentsOfModule?.(moduleId)) :
    data.documents().filter(document => !document.moduleId && document.kind === 'architecture');
  for (const document of documents) {
    if (!pinned(document.ref, data.scope()?.projectId)) continue;
    const index = scoped.findIndex(row => sameRef(row.ref, document.ref));
    if (index >= 0) scoped[index] = { ...scoped[index], current: true };
    else scoped.push({ ...document, type: document.kind === 'requirement' ? 'module-requirement' : document.kind, current: true });
  }
  return scoped;
}

export function registeredVersionOptions(data) {
  const catalog = maintenanceArchitecture(data);
  if (catalog?.schema !== 'project-architecture/1') return [];
  const byId = data.moduleIndex().byId;
  const usedIds = new Set([...byId.keys(), ...catalog.nodes.map(node => node.id)]);
  return catalog.nodes.map(node => {
    let id = node.id;
    if (byId.has(id)) {
      do { id = 'registered:' + id; } while (usedIds.has(id));
      usedIds.add(id);
    }
    const title = typeof node.title === 'string' ? maintenanceTitle(node) : node.id;
    return { id, label: title === node.id ? title : title + '（' + node.id + '）', node, catalog };
  });
}

function registeredWorkModule(data, entry) {
  const index = data.moduleIndex();
  const projectId = data.projection()?.portableProject?.id;
  const { node, catalog } = entry;
  const matches = index.rows.filter(module => {
    const source = module.portableSource;
    return !module.archived && source?.moduleId === node.id && (!projectId || source.projectId === projectId) &&
      (source.doc?.path === node.document || list(source.sources).some(item =>
        item.doc?.path === node.document || catalog.source?.path && item.doc?.path === catalog.source.path));
  });
  return { module: matches.length === 1 ? matches[0] : null, uncertain: matches.length > 1 || index.truncated };
}

export function readModuleVersionRows(data, moduleId) {
  const rows = versionsFor(data, moduleId);
  const module = data.moduleOf(moduleId);
  const modulePath = module ? modulePathText(module, data.moduleIndex().byId) : null;
  const currentDocs = list(data.documentsOfModule?.(moduleId));
  return rows.map(row => {
    const currentDoc = currentDocs.find(item => sameRef(item.ref, row.ref));
    const isModuleHead = sameRef(module?.semanticRef ?? module?.ref, row.ref);
    return {
      ref: row.ref, kind: row.type ?? row.kind, kindLabel:recordKinds[row.type ?? row.kind] ?? '版本记录',
      title: titleText(row, row.type ?? row.kind),
      modulePath,
      effectiveAt: row.effectiveAt,
      publishedAt: row.publishedAt,
      changedAt: row.changedAt ?? row.updatedAt ?? row.createdAt,
      summary: cleanDisplay(row.changeSummary ?? row.summary ?? (isModuleHead ? module?.responsibility : currentDoc?.summary)),
      current: row.current === true,
    };
  });
}

export function selectVersionImpact(data, work) {
  if (!work) return null;
  const version = data.workVersion(work);
  if (!version.changed) return null;
  return data.impacts().find(impact => ['work-input', 'work'].includes(impact.kind) &&
    impact.id === work.id && sameRef(impact.ref, work.ref) &&
    sameRef(impact.basisRef, version.fixed) && sameRef(impact.currentBasisRef, version.current)) ?? null;
}

export function versionDecisionInput(impact, disposition, reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!impact || !hasDecisionRefs(impact, impact.ref?.project_id) ||
      !['work-input', 'work'].includes(impact.kind) ||
      !['continue-pinned', 'prepare-recheck'].includes(disposition) ||
      !text || Array.from(text).length > 1600) return null;
  return {
    targetRef: impact.ref,
    basisRef: impact.currentBasisRef,
    ...(impact.kind === 'work-input' ? { fixedInputRef: impact.basisRef } : {}),
    expectedRef: impact.decision?.ref ?? null,
    disposition, reason: text,
  };
}

function hasDecisionRefs(impact, projectId) {
  return [impact?.ref, impact?.basisRef, impact?.currentBasisRef, ...(impact?.decision ? [impact.decision.ref] : [])]
    .every(ref => pinned(ref, projectId));
}

function moduleSelection(ui, data, moduleId, model) {
  let selected = model.modules[moduleId ?? ''];
  if (!selected) selected = model.modules[moduleId ?? ''] = {};
  const origin = ui.state?.ontologyWorkId ?? ui.state?.versionWorkId ?? ui.state?.focus?.workId;
  if (origin && (selected.origin !== origin || selected.sceneOrigin !== ui.state?.sceneOrigin)) {
    selected.origin = origin;
    selected.sceneOrigin = ui.state?.sceneOrigin;
    selected.workId = origin;
    selected.mode = 'work';
  }
  selected.decisions ??= new Map();
  return selected;
}

export function humanVersion(ref) {
  const tag = versionTag(ref);
  const revision = /^rev-(\d+)$/u.exec(tag)?.[1];
  return revision ? '第 ' + revision + ' 版' : tag;
}

function chronological(left, right) {
  const leftVersion = versionTag(left.ref);
  const rightVersion = versionTag(right.ref);
  if (/^rev-\d+$/u.test(leftVersion) && /^rev-\d+$/u.test(rightVersion) && leftVersion !== rightVersion) {
    return leftVersion.localeCompare(rightVersion, 'en', { numeric: true });
  }
  const leftTime = new Date(left.effectiveAt ?? left.publishedAt ?? left.changedAt ?? undefined).getTime();
  const rightTime = new Date(right.effectiveAt ?? right.publishedAt ?? right.changedAt ?? undefined).getTime();
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return leftTime - rightTime;
  return leftVersion.localeCompare(rightVersion, 'en', { numeric: true });
}

function timelineGroup(model, titleRow, items, pair = false) {
  const { data, fixed, current } = model;
  const title = titleRow.modulePath
    ? titleRow.modulePath + ' · ' + (titleRow.kindLabel ?? recordKinds[titleRow.kind])
    : titleRow.title;
  return '<section class="ide-gov-version-group' + (pair ? ' ide-version-pair' : '') +
    '"><h3>' + show(title) + '</h3><ol class="ide-gov-version-track">' +
    items.map(([row, index]) => {
      const relevant = sameRef(row.ref, fixed) || sameRef(row.ref, current);
      const isCurrent = pair ? sameRef(row.ref, current) : row.current;
      const raw = relevant ? rawRecord(data.record(row.ref)) : null;
      const summary = row.changeSummary || row.summary || raw?.changeSummary || raw?.summary || raw?.goal ||
        (row.current && row.kind === 'requirement' ? data.requirement()?.goal : null);
      const published = row.effectiveAt ?? row.publishedAt ?? raw?.effectiveAt ?? raw?.publishedAt;
      const updated = published ?? row.changedAt ?? row.updatedAt ?? row.createdAt;
      const when = updated == null ? null : new Date(updated);
      const date = when && Number.isFinite(when.getTime()) ? '<time datetime="' + when.toISOString() + '">' +
        (published ? '生效于 ' : '记录更新于 ') + show(timelineDate.format(when)) + '</time>' :
        isCurrent && row.kind === 'requirement' ? '<small>生效时间待核对</small>' : '';
      return '<li><button type="button" class="ide-gov-link" data-governance-version="' + index +
        '" aria-pressed="' + (sameRef(model.activeVersion, row.ref) && !model.work) + '">' +
        '<strong>' + show(humanVersion(row.ref)) + '</strong>' + (isCurrent ? ' ' + signalLabel('当前版', 'active') :
          sameRef(row.ref, fixed) && model.work ? ' ' + signalLabel('工作使用', 'info') : '') + '</button>' +
        (summary ? '<p>' + show(truncate(summary, 145)) + '</p>' : '') + date + '</li>';
    }).join('') + '</ol></section>';
}

function timeline(model) {
  const { rows, fixed, current, work } = model;
  const pair = work && !sameRef(fixed, current) ? [fixed, current].map(ref =>
    rows.findIndex(row => sameRef(row.ref, ref))) : [];
  const hasPair = pair.length === 2 && pair.every(index => index >= 0);
  const first = hasPair ? timelineGroup(model, rows[pair[1]], pair.map(index => [rows[index], index]), true) : '';
  const groups = new Map();
  for (const [index, row] of rows.entries()) {
    if (hasPair && pair.includes(index)) continue;
    const key = recordGroup(row.ref);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([row, index]);
  }
  if (!groups.size) return first;
  return first + (hasPair ? '<p class="ide-version-other-title">其他已读版本</p>' : '') +
    '<div class="ide-gov-version-groups">' + [...groups.values()].map(items => {
    const title = items.find(([row]) => row.current)?.[0] ?? items[0][0];
    return timelineGroup(model, title, items.toSorted(([left], [right]) => chronological(left, right)));
  }).join('') + '</div>';
}

function renderRevisionRef(ref, label) {
  return renderMachineIdCapsule({ ref, label, exact: true });
}

function lockHistory(combination, data, selected) {
  if (!combination) return '';
  const lock = combination.lock;
  const rows = [...(lock ? [lock.ref] : []), ...list(combination.lockHistory)];
  const open = rows.find(ref => sameRef(ref, selected.lockRef));
  const read = open ? (sameRef(open, lock?.ref) ? { status: 'available', record: lock } : data.record(open)) : null;
  const record = rawRecord(read);
  const history = rows.length ? '<ol class="ide-gov-timeline">' + rows.map((ref, index) =>
    '<li class="ide-gov-timeline-row"><button type="button" class="ide-gov-link" data-governance-lock="' + index +
    '" aria-pressed="' + sameRef(ref, selected.lockRef) + '">' +
    (sameRef(ref, lock?.ref) ? '当前已锁定发布版 (' + show(versionTag(ref)) + ')' : show(versionTag(ref)) + ' · 历史采用') + '</button>' +
    renderRevisionRef(ref, '查看发布版本编号') + '</li>').join('') + '</ol>'
    : combination.legacyAdoption ? '<p class="ide-gov-meta">当前仅有历史采用记录。</p>' +
      list(combination.legacyAdoptionRefs).map(ref => renderRevisionRef(ref, '历史采用依据')).join('') : '';
  return history + (open ? '<div class="ide-gov-lock-detail">' +
    (record ? (record.basis?.requirementsRef ? '<p>采用项目需求 ' + show(versionTag(record.basis.requirementsRef)) + '</p>' : '') +
      (list(record.staleRefs).length ? '<p role="status">' + list(record.staleRefs).length + ' 条来源有版本变化待核对</p>' : '') +
      renderRevisionRef(record.candidateRef, '采用方案') + renderRevisionRef(record.decisionRef, '人工采用决定') +
      renderRevisionRef(record.basis?.architectureRef, '架构依据') :
      read?.status === 'loading' ? '<p role="status">正在读取采用记录…</p>' :
      gap('暂无采用决定原文', '请查看对应发布版本的原始记录。')) + '</div>' : '');
}

function alignments(data) {
  const rows = data.moduleIndex().rows.filter(module => !module.archived);
  if (!rows.length) return '';
  const byId = data.moduleIndex().byId;
  const canRebase = data.capabilityState('rebase-business-module').available;
  return '<div class="ide-gov-matrix"><table><thead><tr><th scope="col">模块</th><th scope="col">模块使用的需求</th>' +
    '<th scope="col">当前项目需求</th><th scope="col">沿用旧版的任务</th></tr></thead><tbody>' +
    rows.map(module => {
      const version = data.moduleVersion(module);
      const pinned = module.requirementRef;
      const differs = pinned && version.current && !sameRef(pinned, version.current);
      const works = data.worksOfModule(module.id).filter(work => data.workVersion(work).changed);
      const rebaseAction = differs && canRebase
        ? ' <button type="button" class="ide-gov-link" data-action="project-studio:doc-rebase:' + encode(module.id) + '">采用现行需求</button>'
        : '';
      return '<tr data-tone="' + (differs ? 'warn' : 'quiet') + '"><th scope="row">' +
        renderSemanticButton({ label: cleanDisplay(modulePathText(module, byId)),
          action: 'module-ide:ide:ontology:versions:' + encode(module.id), semantic: 'navigate' }) +
        '</th><td>' + show(pinned ? humanVersion(pinned) : '待核对') + '</td><td>' +
        show(version.current ? humanVersion(version.current) : version.currentTag) +
        '</td><td>' + (works.length ? works.length + ' 项' : '已读范围内无') + rebaseAction + '</td></tr>';
    }).join('') + '</tbody></table></div>';
}

function registeredAlignments(data, entries) {
  if (!entries.length) return '';
  return '<div class="ide-gov-matrix ide-version-registered"><table aria-label="已登记资料模块"><thead><tr>' +
    '<th scope="col">已登记资料模块</th><th scope="col">文档版本</th><th scope="col">更新日期</th>' +
    '<th scope="col">出处</th><th scope="col">可办状态</th></tr></thead><tbody>' + entries.map(entry => {
      const { node, label, catalog } = entry;
      const { module, uncertain } = registeredWorkModule(data, entry);
      const version = node.documentVersion ?? node.document_version;
      const updated = node.updatedAt ?? node.updated_at;
      const date = typeof updated === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|T)/u.test(updated)
        ? '<time datetime="' + escape(updated) + '">' + escape(updated.slice(0, 10)) + '</time>' : show(updated || '待核对');
      const status = module ? renderSemanticButton({ label: '打开可办业务模块',
        action: 'module-ide:ide:open-module:' + encode(module.id) }) : uncertain ? '可办状态待核对' : '尚未关联可办工作模块';
      const open = renderSemanticButton({ label, action: 'module-ide:ide:open-technical:' + encode(node.id) });
      return '<tr><th scope="row">' + open + '</th><td>' + show(version && version !== 'unknown' ? version : '待核对') +
        '</td><td>' + date + '</td><td><code>' + escape(node.document) + '</code>' +
        (catalog.source?.path ? '<small>登记于 <code>' + escape(catalog.source.path) + '</code></small>' : '') +
        '</td><td>' + status + '</td></tr>';
    }).join('') + '</tbody></table></div>';
}

function modulePackages(ui, data, moduleId, combination) {
  const chain = data.modulePackages?.(moduleId);
  const incomplete = chain && (!chain.complete || list(chain.coverage).some(page => page?.state === 'partial'));
  const packageModule = item => idOf(item.moduleRef ?? item.modulePackage?.moduleRef);
  const catalog = list(combination?.packages);
  const rows = chain ? list(chain.items) : catalog.filter(item => packageModule(item) === moduleId);
  const canSeal = Boolean(moduleId && ui?.capability?.('seal-combination-package'));
  const sealAction = canSeal
    ? '<div class="ide-gov-actions">' + renderSemanticButton({
      label: '封为模块候选包',
      action: 'module-ide:ide:seal-package:' + encode(moduleId),
      semantic: 'primary',
      iconName: 'check',
    }) + '</div>'
    : '';
  if (!rows.length) {
    if (chain?.status === 'loading') return '<p role="status">正在读取模块的候选方案与来源…</p>' + sealAction;
    const status = chain?.status === 'denied' ? '当前没有读取模块候选方案的权限。' :
      incomplete ? '模块候选方案目录尚未完整读取。' : '';
    return (status ? '<p class="ide-gov-meta" role="status">' + status + '</p>' : '') + sealAction;
  }
  const rowName = item => show(item?.version ?? versionTag(item?.ref));
  const find = ref => [...rows, ...catalog].find(item => sameRef(item.ref, ref));
  return sealAction + '<ol class="ide-gov-timeline">' + rows.map(item => {
    const parents = list(item.parentPackageRefs);
    const relation = parents.map((ref, index) => {
      const parent = find(ref);
      return '<span>' + (parent ? rowName(parent) : '来源方案 ' + (index + 1) + ' · ' + show(versionTag(ref))) + '</span>';
    }).join('<span aria-hidden="true">+</span>');
    return '<li class="ide-gov-timeline-row"><div class="ide-gov-parentage">' + (relation ? relation + '<span aria-hidden="true">→</span>' : '') +
      '<strong>' + rowName(item) + '</strong></div>' + parents.map(ref => renderRevisionRef(ref, '来源方案编号')).join('') +
      renderRevisionRef(item.ref, '模块方案编号') + renderRevisionRef(item.artifactRef, '方案产出编号') + '</li>';
  }).join('') + '</ol>' + (incomplete ? '<p class="ide-gov-meta" role="status">模块候选方案目录仅部分读取。</p>' : '');
}

function workModulePath(work, byId) {
  const module = byId.get(work.moduleId);
  return work.moduleId && !module ? '所属模块暂未读到' : modulePathText(module, byId);
}

function mapping(data, works, selected) {
  const byId = data.moduleIndex().byId;
  const projectId = data.scope()?.projectId;
  let pendingCount = 0;
  let recordedCount = 0;
  const buttons = works.map((work, index) => {
      const version = data.workVersion(work);
      const decision = selectVersionImpact(data, work)?.decision;
      const comparable = pinned(version.fixed, projectId) && pinned(version.current, projectId) &&
        recordGroup(version.fixed) === recordGroup(version.current);
      const aligned = comparable && sameRef(version.fixed, version.current);
      if (comparable && version.changed) {
        if (decision) recordedCount++;
        else pendingCount++;
      }
      return '<li><button type="button" class="ide-gov-link" data-governance-work="' + index +
        '" data-version-work-id="' + escape(work.id) + '" aria-pressed="' +
        (selected.mode !== 'version' && selected.workId === work.id) + '"><span><strong>' + show(work.title ?? '未命名工作') +
        '</strong><small>' + show(workModulePath(work, byId)) + '</small></span><span><small>' +
        show(humanVersion(version.fixed) + ' → ' + humanVersion(version.current)) + '</small><small data-decision-state="' +
        (decision || aligned ? 'recorded' : 'pending') + '">' +
        (!comparable ? '依据待读取' : decision ? displayDecision(decision.disposition) :
          aligned ? '已使用当前版' : '待核对') + '</small></span></button></li>';
    }).join('');
  const counts = [pendingCount ? pendingCount + ' 项待核对' : '', recordedCount ? recordedCount + ' 项已有处置' : ''].filter(Boolean);
  return (counts.length ? '<p class="ide-gov-meta">' + counts.join(' · ') + '</p>' : '') +
    '<ul class="ide-affected-list">' + buttons + '</ul>';
}

function displayDecision(value) {
  return { 'continue-pinned': '已登记沿用旧版', 'prepare-recheck': '已登记重新核验计划',
    'needs-review': '需要复核', 'prepare-attempt': '准备另起尝试' }[value] ?? '已有处置记录';
}

const changeLabels = { same: '未变', added: '新增', changed: '修改', removed: '删除' };
const textFields = { source_text: '原始需求文本', text: '记录文本', body: '记录正文' };
const maxReviewLines = 500;
const contextLines = 2;

function revisionSide(data, ref, label) {
  const hasRef = pinned(ref, data.scope()?.projectId);
  const entry = hasRef ? data.record(ref) : null;
  const record = rawRecord(entry);
  const field = Object.keys(textFields).find(key => typeof record?.[key] === 'string');
  return {
    ref: hasRef ? ref : null, label, entry, record, field, text: field ? record[field] : null,
    title: ref ? label + ' · ' + humanVersion(ref) : label,
    state: !hasRef ? '未读到精确引用' : ({
      available: field ? textFields[field] + '已读取' : '版本记录已读取',
      loading: '正在读取', denied: '当前没有读取权限', unverified: '返回来源未能核实',
      error: '未能读取该版记录',
    }[entry?.status] ?? '版本正文读取未接入'),
  };
}

function revisionSources(sides) {
  return '<dl class="ide-version-sources" aria-label="对照依据">' + sides.map(side => {
    const stamp = side.entry?.source?.commitSeq;
    const watermark = side.entry?.asOf;
    return '<div><dt>' + show(side.title) + '</dt><dd>' + show(side.state) +
      (side.entry?.status === 'available' && (stamp != null || watermark != null)
        ? '<small>' + [stamp == null ? '' : '提交序号 ' + show(stamp),
          watermark == null ? '' : '读取水位 ' + show(watermark)].filter(Boolean).join(' · ') + '</small>' : '') +
      renderRevisionRef(side.ref, '查看版本引用') + '</dd></div>';
  }).join('') + '</dl>';
}

function revisionLines(text) {
  return text === '' ? [] : text.split(/\r\n?|\n/u, maxReviewLines + 1);
}

function numberedRows(rows, readText) {
  let oldLine = 0;
  let newLine = 0;
  return rows.map(row => ({
    kind: row.kind,
    text: readText(row.text),
    oldLine: row.kind === 'added' ? null : ++oldLine,
    newLine: row.kind === 'removed' ? null : ++newLine,
  }));
}

function textReview(before, after) {
  if (before === after) return { rows: [], same: true, clippedSource: false, clippedRows: false };
  const left = revisionLines(before);
  const right = revisionLines(after);
  const clippedSource = left.length > maxReviewLines || right.length > maxReviewLines;
  const alignedCutoff = clippedSource && left.length > 0 && right.length > 0;
  // Serialize each line independently so the shared diff keeps trailing whitespace and empty lines.
  const serialized = lines => lines.slice(0, maxReviewLines).map(line => JSON.stringify(line)).join('\n');
  const diff = left.length && right.length ? lineDiff(serialized(left), serialized(right)) :
    (left.length ? left : right).slice(0, maxReviewLines).map(line => ({
      kind: left.length ? 'removed' : 'added', text: JSON.stringify(line),
    }));
  // At a source cutoff, unmatched trailing rows may belong to the unread continuation.
  const end = alignedCutoff ? diff.findLastIndex(row => row.kind === 'same') + 1 : diff.length;
  const clippedRows = end > maxReviewLines;
  const rows = numberedRows(diff.slice(0, Math.min(end, maxReviewLines)), JSON.parse);
  return { rows, same: !clippedSource && diff.every(row => row.kind === 'same'), clippedSource, clippedRows, alignedCutoff };
}

function textLineMarkup(row) {
  const symbol = row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : '';
  const tail = symbol ? /[\t ]+$/u.exec(row.text)?.[0] : null;
  const text = tail ? escape(row.text.slice(0, -tail.length)) +
    '<span class="ide-version-trailing" title="行末空白">' + escape(tail) + '</span>' : escape(row.text);
  return '<tr data-kind="' + row.kind + '"><td>' + (row.oldLine ?? '') + '</td><td>' + (row.newLine ?? '') +
    '</td><td><span class="ide-version-sign"' + (symbol ? ' title="' + changeLabels[row.kind] + '"' : ' aria-hidden="true"') + '>' +
    symbol + '</span><code>' + (text || (symbol ? '<span class="ide-version-empty-line">空行</span>' : '')) + '</code></td></tr>';
}

function foldTextRun(rows, index, leading, trailing, expanded) {
  const keepBefore = leading ? 0 : contextLines;
  const keepAfter = trailing ? 0 : contextLines;
  if (rows.length <= keepBefore + keepAfter + 2) return '<tbody>' + rows.map(textLineMarkup).join('') + '</tbody>';
  const end = rows.length - keepAfter;
  const hidden = rows.slice(keepBefore, end);
  const key = 'ide-version-context-' + index;
  return (keepBefore ? '<tbody>' + rows.slice(0, keepBefore).map(textLineMarkup).join('') + '</tbody>' : '') +
    '<tbody><tr><td colspan="3"><button type="button" class="ide-version-context" data-version-context="' +
    hidden.length + '" aria-expanded="' + expanded + '" aria-controls="' + key + '">' + (expanded ? '收起 ' : '展开 ') +
    hidden.length + ' 行相同正文</button></td></tr></tbody><tbody id="' + key + '"' + (expanded ? '' : ' hidden') +
    '>' + hidden.map(textLineMarkup).join('') +
    '</tbody>' + (keepAfter ? '<tbody>' + rows.slice(end).map(textLineMarkup).join('') + '</tbody>' : '');
}

function lineReviewMarkup(review, reading) {
  const { rows, same, clippedSource, clippedRows, alignedCutoff } = review;
  if (same) return '<p class="ide-gov-meta">两版逐行正文一致。</p>';
  const added = rows.filter(row => row.kind === 'added').length;
  const removed = rows.filter(row => row.kind === 'removed').length;
  const changed = added || removed;
  const limits = [
    alignedCutoff ? '两版各取前 ' + maxReviewLines + ' 行，比较截至最后一处对齐的相同行。末端及后续行未比较。' :
      clippedSource ? '正文仅展示前 ' + maxReviewLines + ' 行。后续行未比较。' : '',
    clippedRows ? '对照仅展示前 ' + maxReviewLines + ' 行。' : '',
  ].filter(Boolean);
  const coverage = (limits.length ? '<p class="ide-version-coverage">' + limits.join('') + '</p>' : '');
  if (!changed) return '<p class="ide-gov-meta">' + (rows.length ? '已显示的范围内没有行变化。' :
    '当前范围内没有找到共同参照行。') + '</p>' + coverage;
  const runs = [];
  for (const row of rows) {
    const unchanged = row.kind === 'same';
    if (runs.at(-1)?.unchanged !== unchanged) runs.push({ unchanged, rows: [] });
    runs.at(-1).rows.push(row);
  }
  const count = runs.filter(run => !run.unchanged).length;
  let change = 0;
  const content = runs.map((run, index) => {
    if (run.unchanged) return foldTextRun(run.rows, index, index === 0, index === runs.length - 1,
      reading.expanded.has('ide-version-context-' + index));
    const active = change === reading.active && count > 1 ? ' data-active' : '';
    return '<tbody data-version-change="' + change++ + '"' + active + '>' + run.rows.map(textLineMarkup).join('') + '</tbody>';
  }).join('');
  const navigation = count > 1 ? '<nav class="ide-version-nav" aria-label="定位变更">' +
    '<button type="button" class="ide-gov-link" data-version-step="-1" aria-disabled="' +
    (reading.active === 0) + '">上一处</button><span data-version-position role="status">第 ' +
    (reading.active + 1) + ' / ' + count + ' 处</span><button type="button" class="ide-gov-link" ' +
    'data-version-step="1" aria-disabled="' + (reading.active === count - 1) + '">下一处</button></nav>' : '';
  return '<div class="ide-version-text-review" data-version-text-review><div class="ide-version-line-tools">' +
    '<div class="ide-version-stats">' + (limits.length ? '已展示' : '') +
    '<span data-kind="added">新增 ' + added + ' 行</span><span data-kind="removed">删除 ' + removed +
    ' 行</span></div>' + navigation + '</div>' + coverage +
    '<div class="ide-version-lines" data-version-lines tabindex="0" role="region" aria-label="逐行正文对照">' +
    '<table aria-label="新旧版本逐行对照"><thead><tr><th scope="col">旧行</th><th scope="col">新行</th>' +
    '<th scope="col">正文</th></tr></thead>' + content + '</table></div></div>';
}

function readableBody(side) {
  if (side.text == null) {
    const fields = new Map();
    for (const { label, right } of requirementClauses({ goal: '' }, side.record)) {
      if (!right) continue;
      if (!fields.has(label)) fields.set(label, []);
      fields.get(label).push(right);
    }
    if (side.record?.responsibility) fields.set('模块职责', [side.record.responsibility]);
    return fields.size ? '<dl class="ide-version-fields">' + [...fields].map(([label, lines]) =>
      '<div><dt>' + show(label) + '</dt><dd>' + escape(lines.join('\n')) + '</dd></div>').join('') + '</dl>' : '';
  }
  const lines = revisionLines(side.text);
  const clipped = lines.length > maxReviewLines;
  return (clipped ? '<p class="ide-version-coverage">仅显示前 ' + maxReviewLines + ' 行。</p>' : '') +
    (lines.length ? '<pre class="ide-version-readable" tabindex="0" aria-label="' + show(side.title) + '正文">' +
      escape(lines.slice(0, maxReviewLines).join('\n')) + '</pre>' : '<p class="ide-gov-meta">正文为空。</p>');
}

export function requirementClauses(before, after) {
  if (typeof before?.goal !== 'string' || typeof after?.goal !== 'string') return [];
  if (typeof before.source_text === 'string' || typeof after.source_text === 'string') return [];
  const scalars = [['title', '需求名称'], ['goal', '项目目标'], ['scope', '范围边界']];
  const groups = [
    ['验收标准', record => record.criteria ?? record.acceptance_items ?? record.acceptanceItems],
    ['不包含内容', record => record.nonGoals ?? record.negative_requirements],
    ['行动安排', record => list(record.plan).map(planItemText)],
    ['待确认假设', record => record.assumptions],
  ];
  return [
    ...scalars.flatMap(([key, label]) => {
      const left = typeof before[key] === 'string' ? before[key].trim() : '';
      const right = typeof after[key] === 'string' ? after[key].trim() : '';
      if (!left && !right) return [];
      return [{ label, left, right, kind: left === right ? 'same' : !left ? 'added' : !right ? 'removed' : 'changed' }];
    }),
    ...groups.flatMap(([label, readItems]) => {
      const items = record => list(readItems(record)).map((item, index) => ({
        text: typeof item === 'string' ? item : item?.text ?? item?.criterion ?? item?.title,
        id: item?.id ?? item?.item_id ?? item?.key ?? 'requirement-' + (index + 1),
      })).filter(item => typeof item.text === 'string' && item.text.trim());
      const left = items(before);
      const right = items(after);
      if (!left.length && !right.length) return [];
      // Keep each original entry on one diff line, even when a criterion contains line breaks.
      const encoded = rows => rows.map(item => JSON.stringify(item.text)).join('\n');
      let oldIndex = 0;
      let newIndex = 0;
      return lineDiff(encoded(left), encoded(right)).filter(row => row.text).map(({kind}) => {
        const prior = kind === 'added' ? null : left[oldIndex++];
        const next = kind === 'removed' ? null : right[newIndex++];
        const row = { label, kind, left: prior?.text ?? '', right: next?.text ?? '' };
        if (label === '验收标准' && kind !== 'same') {
          const item = next ?? prior;
          const source = next ? right : left;
          const other = next ? left : right;
          // An LCS choice between identical clauses across revisions cannot establish which one moved.
          if (source.filter(entry => entry.id === item.id).length === 1 &&
              !(source.filter(entry => entry.text === item.text).length > 1 && other.some(entry => entry.text === item.text))) {
            row.criterionId = item.id;
          }
        }
        return row;
      });
    }),
  ];
}

function clauseOwner(data, ref, criterionId) {
  const projectId = data.scope()?.projectId;
  const byId = data.moduleIndex().byId;
  const paths = [];
  if (criterionId && pinned(ref, projectId) && recordType(ref) === 'business_requirement' && idOf(ref) === 'overview') {
    for (const module of byId.values()) {
      const pin = module.semanticRef ?? module.ref;
      const assignment = module.criterionAssignment;
      if (pinned(pin, projectId) && recordType(pin) === 'business_module' && idOf(pin) === module.id &&
          sameRef(assignment?.requirementRef, ref) && list(assignment?.criterionIds).includes(criterionId)) {
        paths.push(modulePathText(module, byId));
      }
    }
  }
  return '<small class="ide-version-clause-owner">' +
    (paths.length ? '责任模块 · ' + paths.map(show).join('、') : '条款归属待核对') + '</small>';
}

function comparedMarkup(ui, fixed, current, selected, { work, currentKnown }) {
  const sourceLabels = work ? ['工作依据', '当前项目依据'] : ['对比基线', currentKnown ? '当前版本' : '最近已读版本'];
  const sides = [fixed, current].map((ref, index) => revisionSide(ui.data, ref, sourceLabels[index]));
  const [before, after] = sides;
  const sources = revisionSources(sides);
  const sameNumber = versionTag(fixed) === versionTag(current) ?
    '<p class="ide-version-coverage">两份依据的版号相同，版本引用有差异。</p>' : '';
  if (sides.some(side => side.entry?.status === 'loading')) {
    return '<p class="ide-gov-meta" role="status">正在读取版本正文…</p>' + sameNumber + sources;
  }
  const reviewLines = review => {
    let reading = selected.reading;
    if (!sameRef(reading?.fixed, fixed) || !sameRef(reading?.current, current)) {
      reading = selected.reading = { fixed, current, active: 0, scrollTop: 0, expanded: new Set() };
    }
    return lineReviewMarkup(review, reading);
  };
  if (before.text != null && after.text != null) {
    return sameNumber + reviewLines(textReview(before.text, after.text)) + sources;
  }
  const diff = buildBasisDiff(ui, fixed, current, {
    load: true, allowPreviewClauses: ui.data.isPreview?.() === true && recordType(fixed) === 'business_requirement', maxRows: 500,
  });
  const structured = diff.clauses.length ? diff.clauses : recordType(fixed) === 'business_requirement' ?
    requirementClauses(before.record, after.record) : [];
  if (diff.status !== 'available' && !structured.length) {
    return sameNumber + gap('缺少可比较的版本正文', '', '', {
      action: 'module-ide:ide:refresh', actionLabel: '重新读取',
    }) + sources + sides.filter(side => side.entry?.status === 'available').map(side =>
      '<h3>' + show(side.title) + '</h3>' + readableBody(side)).join('');
  }
  const fieldLines = side => structured.filter(row => !row[side + 'Absent'] && row[side]).map(row => {
    const label = row.label ? row.label + '：' : '';
    return label + row[side];
  }).join('\n');
  const lineReview = structured.length ? textReview(fieldLines('left'), fieldLines('right')) : {
    rows: numberedRows(diff.rows, text => text), same: !diff.partial && diff.rows.every(row => row.kind === 'same'),
    clippedRows: diff.partial,
  };
  const changed = structured.filter(row => row.kind !== 'same');
  const table = changed.length ? '<div class="ide-gov-diff" role="table" aria-label="新旧版本逐条对照"><div role="row" class="ide-gov-diff-head">' +
    '<span role="columnheader">变动</span><span role="columnheader">' + show(before.title) +
    '</span><span role="columnheader">' + show(after.title) + '</span></div>' +
    changed.map(row => {
      const annotated = row.label === '验收标准' && recordType(fixed) === 'business_requirement';
      const leftOwner = annotated && row.kind === 'removed' ? clauseOwner(ui.data, fixed, row.criterionId) : '';
      const rightOwner = annotated && row.kind !== 'removed' ? clauseOwner(ui.data, current, row.criterionId) : '';
      return '<div role="row" data-kind="' + row.kind + '"><span role="rowheader"><strong>' +
      changeLabels[row.kind] + '</strong>' + (row.label ? '<small>' + show(row.label) + '</small>' : '') +
      '</span><span role="cell"><span data-version-clause-text>' + show(row.left || '—') + '</span>' + leftOwner +
      '</span><span role="cell"><span data-version-clause-text>' + show(row.right || '—') + '</span>' + rightOwner + '</span></div>';
    }).join('') + '</div>' : '';
  return sameNumber + '<p class="ide-gov-meta">按已读记录字段逐行对比</p>' + reviewLines(lineReview) + table + sources;
}

function decisionForm(ui, work, impact, selected) {
  if (!work) return '';
  const version = ui.data.workVersion(work);
  const returning = renderSemanticButton({ label: '打开这项工作',
    action: 'module-ide:ide:open-work-details:' + encode(work.id), semantic: 'subtle',
    extra: 'data-version-open-work' });
  if (!version.changed) return returning;
  const shownDecision = impact?.decision;
  const current = ui.data.scope();
  const read = ui.data.readState();
  const refreshNeeded = awaitFreshDecision(ui.data, selected);
  const capability = ui.data.capabilityState('decide-business-impact');
  const valid = hasDecisionRefs(impact, current?.projectId);
  const locked = ui.continuityBlock?.('decide-business-impact');
  const scopeDenied = ui.ctx?.isWriteScopeCurrent?.() === false;
  const readOnly = !capability.available || typeof ui.commitContinuity !== 'function';
  const reason = locked || (scopeDenied ? '当前会话已失去写入权限，请切换回原会话后继续。'
    : read.stale ? '数据已被更新，请先核对最新内容。' : read.loading ? '正在核对当前记录。'
      : readOnly ? '当前连接为只读，可以复制决定草稿。'
        : !valid ? '还未读到这项工作的完整变更记录，可以先写草稿。' : '');
  const summary = shownDecision ? '<p role="status" class="ide-gov-recorded">' + displayDecision(shownDecision.disposition) +
    (shownDecision.reason ? ' · ' + show(shownDecision.reason) : '') + '</p>' +
    renderRevisionRef(shownDecision.ref, '已登记决定') : '';
  return summary + '<form class="ide-gov-decision" data-governance-decision="' +
    escape(JSON.stringify([current?.projectId, current?.storeId, work.id])) + '"><fieldset class="ide-gov-options"><legend>选择如何处理</legend>' +
    Object.entries(decisionChoices).map(([value, label]) => '<label><input type="radio" name="choice" value="' + value +
      '" required' + ((selected.choice ?? shownDecision?.disposition) === value ? ' checked' : '') + '><span>' + label + '</span></label>').join('') +
    '</fieldset><label>决策说明<textarea name="reason" maxlength="1600" rows="3" data-ide-focus-key="version-decision-reason" ' +
    'data-ide-retain-selection required placeholder="写明为什么选择沿用或重新核验">' +
    escape(selected.reason ?? shownDecision?.reason ?? '') + '</textarea></label>' +
    '<p data-governance-decision-status role="alert">' + show(selected.feedback || reason) + '</p>' +
    '<div class="ide-gov-actions"><button class="ide-gov-link ide-gov-primary" type="submit"' +
    (reason || selected.pending || refreshNeeded ? ' disabled' : '') + '>提交决定</button>' +
    '<button class="ide-gov-link" type="button" data-version-copy>复制决定草稿</button>' +
    '<button class="ide-gov-link" type="button" data-governance-reconcile data-action="module-ide:ide:refresh"' +
    (locked || read.stale || refreshNeeded ? '' : ' hidden') + '>' + (locked ? '重新读取并核对原操作' : '读取最新记录') +
    '</button>' + returning + '</div></form>';
}

const decisionChoices = {
  'continue-pinned': '继续沿用旧版完成当前任务',
  'prepare-recheck': '按新版要求重新核验',
};

function versionSeries(rows, moduleRows, selectedRef) {
  const groups = new Map();
  for (const row of rows) {
    const key = recordGroup(row.ref);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const series = [...groups].map(([key, group]) => {
    const history = group.toSorted(chronological);
    const current = history.findLast(row => row.current);
    const head = current ?? history.at(-1);
    const prior = history.slice(0, history.indexOf(head)).findLast(row => !sameRef(row.ref, head.ref));
    return { key, head, current, prior };
  });
  const selected = rows.find(row => sameRef(row.ref, selectedRef));
  const local = new Set(moduleRows.map(row => recordGroup(row.ref)));
  const group = selected ? series.find(item => item.key === recordGroup(selected.ref)) :
    series.find(item => item.prior && local.has(item.key)) ??
    series.find(item => item.prior && item.head.kind === 'requirement') ??
    series.find(item => item.prior) ?? series.find(item => item.current && local.has(item.key)) ??
    series.find(item => item.current && item.head.kind === 'requirement') ?? series.find(item => item.current) ?? series[0];
  const fixed = selected && !sameRef(selected.ref, group.head.ref) ? selected : (group?.prior ?? group?.head);
  const current = group?.current ?? (fixed && !sameRef(group.head.ref, fixed.ref) ? group.head : null);
  return { fixed: fixed?.ref, current: current?.ref, currentKnown: Boolean(group?.current),
    activeVersion: (selected ?? fixed)?.ref };
}

function versionModel(ui, moduleId, model) {
  const data = ui.data;
  const selected = moduleSelection(ui, data, moduleId, model);
  const registered = registeredVersionOptions(data);
  const registration = registered.find(entry => entry.id === moduleId);
  const businessId = registration ? registeredWorkModule(data, registration).module?.id : moduleId;
  const projectRows = registration && !businessId ? [] : versionsFor(data, null).map(row =>
    ({ ...row, kind: row.type ?? row.kind, title: titleText(row, row.type ?? row.kind) }));
  const registeredId = registration?.node.id;
  const scopedId = businessId ?? (registeredId && !data.moduleOf(registeredId) ? registeredId : null);
  const moduleRows = scopedId ? readModuleVersionRows(data, scopedId) : [];
  const rows = [...projectRows, ...moduleRows];
  const candidates = businessId ? data.worksOfModule(businessId, { includeArchived: true }) : moduleId ? [] : data.works();
  const works = candidates.filter(work => work.id === selected.origin || data.workVersion(work).changed);
  const work = works.find(work => work.id === selected.workId) ??
    works.find(work => !selectVersionImpact(data, work)?.decision && !work.archived) ?? works[0];
  if (work && selected.workId !== work.id) selected.workId = work.id;
  const workVersion = work ? data.workVersion(work) : null;
  // The history directory can be partial while the selected work still carries exact requirement pins.
  if (workVersion?.changed) {
    for (const ref of [workVersion.fixed, workVersion.current]) {
      if (!pinned(ref, data.scope()?.projectId) || recordType(ref) !== 'business_requirement' ||
          rows.some(row => sameRef(row.ref, ref))) continue;
      const sibling = rows.find(row => recordGroup(row.ref) === recordGroup(ref));
      rows.push({ ref, kind: 'requirement', title: sibling?.title ?? recordKinds.requirement,
        current: sameRef(ref, workVersion.current) });
    }
  }
  const workSelected = (selected.mode !== 'version') && Boolean(work);
  const comparison = workSelected ? { fixed: workVersion.fixed, current: workVersion.current, currentKnown: true } :
    versionSeries(rows, moduleRows, selected.versionRef);
  return { data, selected, rows, works, businessId, registered: moduleId ? (registration ? [registration] : []) : registered,
    work: workSelected ? work : null, focusedWork: work, ...comparison };
}

function coverageNote(data, project) {
  const read = data.readState();
  if (read.forbidden) return '当前没有读取项目版本的权限。';
  if (read.stale) return '当前显示上次读取的项目记录。';
  if (read.loading) return '正在读取项目版本…';
  if (!project) return '当前无法读取项目的版本目录。';
  const partial = project.coverage?.truncated;
  if (partial === true || list(partial).some(key =>
    ['versions', 'documents', 'works', 'project_work', 'businessModules', 'impacts'].includes(key))) {
    return '本次仅读到部分版本或关联工作记录。';
  }
  return '';
}

function emptyVersions(ui, moduleId, note) {
  const project = ui.data.projection();
  const unpublished = !moduleId && !note && project && !ui.data.requirement() &&
    !ui.data.versions().some(row => (row.type ?? row.kind) === 'requirement');
  const title = unpublished ? '项目尚未发布需求版本' : '当前范围未读到可查看的版本';
  const explanation = note || (unpublished ? (project.intake ? '需求材料已保存。' : '') +
    '第一版发布后可在这里阅读原文，再次修订后可逐条对比。' : '');
  const discussion = unpublished && ui.canDiscussProject;
  const action = renderSemanticButton(discussion ? { label: '打开项目对话', action: 'module-ide:ide:project-discussion' } :
    { label: '返回项目主页', action: 'module-ide:ide:surface:overview', semantic: 'navigate' });
  return '<section class="ide-gov-section ide-version-empty"><h2>' + title + '</h2>' +
    (explanation ? '<p class="ide-gov-meta" role="status">' + explanation + '</p>' : '') +
    '<div class="ide-gov-actions">' + action + '</div></section>';
}

function versionReading(ui, fixed, current, work, selected, currentKnown) {
  const projectId = ui.data.scope()?.projectId;
  const before = pinned(fixed, projectId);
  const after = pinned(current, projectId);
  if (before && after && !sameRef(fixed, current)) {
    return section('新旧版本逐条对比', (work ? '<p class="ide-gov-meta">' +
      show([work.title, workModulePath(work, ui.data.moduleIndex().byId)].filter(Boolean).join(' · ')) + '</p>' : '') +
      comparedMarkup(ui, fixed, current, selected, { work: Boolean(work), currentKnown }), 'diff');
  }
  if (!before && !after) return '';
  const ref = after ? current : fixed;
  const side = revisionSide(ui.data, ref, after ? '当前版本' : work ? '工作使用' : '所选版本');
  const open = typeof ui.ctx?.readRecord === 'function' && !['denied', 'unverified'].includes(side.entry?.status) ?
    renderSemanticButton({ label: '查看版本原文', action: 'module-ide:ide:read-record:' + encode(JSON.stringify(ref)) }) : '';
  const missing = !after ? '当前版本未读到，暂时无法对比。' : work && !before ? '工作使用的版本未读到，暂时无法对比。' : '';
  return section('版本正文', (missing ? '<p class="ide-gov-meta">' + missing + '</p>' : '') +
    readableBody(side) + open + revisionSources([side]), 'reading');
}

export function renderVersionGovernance(ui, moduleId, model) {
  const timelineModel = versionModel(ui, moduleId, model);
  const { data, selected, rows, works, work, focusedWork, fixed, current, currentKnown, businessId, registered } = timelineModel;
  const project = data.projection();
  const combination = project?.combination;
  const note = coverageNote(data, project);
  const timelineTitle = moduleId ? '项目与模块版本时间轴' : '项目需求与架构历史';
  const history = rows.length ? '<section class="ide-gov-section ide-version-history"><h2>' + timelineTitle + '</h2>' +
    timeline(timelineModel) + '</section>' : '';
  const affected = works.filter(item => data.workVersion(item).changed).length;
  const left = works.length ? section(affected ? '受影响工作 · ' + affected : '工作依据核对', mapping(data, works, selected), 'works') : '';
  const reading = versionReading(ui, fixed, current, work, selected, currentKnown);
  const decisionVersion = focusedWork && data.workVersion(focusedWork);
  const decisionBasis = decisionVersion?.changed && !work ? '<p class="ide-gov-meta">' +
    show((focusedWork.title ?? '所选工作') + ' · 工作依据 ' + humanVersion(decisionVersion.fixed) +
      ' → 当前项目依据 ' + humanVersion(decisionVersion.current)) + '</p>' : '';
  const decision = focusedWork ? section(decisionVersion.changed ? '处置变更' : '返回工作', decisionBasis +
    decisionForm(ui, focusedWork, selectVersionImpact(data, focusedWork), decisionDraft(selected, focusedWork)), 'decision') : '';
  const review = left + reading + decision;
  const packages = businessId ? modulePackages(ui, data, businessId, combination) : '';
  const alignment = (moduleId ? '' : alignments(data)) + registeredAlignments(data, registered);
  const release = moduleId ? '' : lockHistory(combination, data, selected) +
    (combination?.coverage?.truncated === true ? '<p class="ide-gov-meta" role="status">组合发布目录仅部分读取。</p>' : '');
  const supporting = (packages ? section('模块候选方案与来源', packages) : '') +
    (alignment ? section('模块需求版本一览', alignment) : '') + (release ? section('发布版本采用历史', release) : '');
  const supportBody = supporting ? '<div class="ide-version-support">' + supporting + '</div>' : '';
  const support = supportBody && (!moduleId || registered.length) && works.length ?
    '<details class="ide-version-support-drawer"' + (selected.supportOpen ? ' open' : '') +
    '><summary>模块依据与发布记录</summary>' + supportBody + '</details>' : supportBody;
  const introduction = !history && !review && !registered.length ? emptyVersions(ui, moduleId, note) :
    note ? '<p class="ide-gov-meta ide-version-read-status" role="status">' + note + '</p>' : '';
  return introduction + history + (review ? '<div class="ide-version-review">' + review + '</div>' : '') + support;
}

function decisionDraft(selected, work) {
  if (!selected.decisions.has(work.id)) selected.decisions.set(work.id, {});
  return selected.decisions.get(work.id);
}

function decisionSnapshot(data) {
  return JSON.stringify([data.scope()?.asOf, data.readState().lastSuccessAt]);
}

function awaitFreshDecision(data, draft) {
  if (!draft.conflict) return false;
  if (draft.conflict === decisionSnapshot(data)) return true;
  draft.conflict = null;
  draft.feedback = null;
  return false;
}

export function bindVersionGovernance(ui, root, model) {
  const moduleId = root.querySelector('[data-governance-scope]')?.value || null;
  const origin = versionModel(ui, moduleId, model);
  const { selected, data } = origin;
  const support = root.querySelector('.ide-version-support-drawer');
  if (support) {
    support.querySelector('summary').addEventListener('click', () => { selected.supportOpen = !support.open; });
    support.addEventListener('toggle', () => {
      if (support.isConnected !== false) selected.supportOpen = support.open;
    });
  }
  selected.openRefs ??= new Set();
  for (const drawer of root.querySelectorAll('details[data-tech-id-drawer]')) {
    const key = JSON.stringify([drawer.querySelector('.idc-label').textContent, drawer.querySelector('.idc-copy').dataset.action]);
    drawer.open = selected.openRefs.has(key);
    const remember = open => {
      if (open) selected.openRefs.add(key);
      else selected.openRefs.delete(key);
    };
    // A record read can replace the drawer before its queued native toggle event fires.
    drawer.querySelector('summary')?.addEventListener?.('click', () => remember(!drawer.open));
    drawer.addEventListener('toggle', () => {
      if (drawer.isConnected !== false) remember(drawer.open);
    });
  }
  const choose = (name, property, apply) => {
    for (const button of root.querySelectorAll('[data-governance-' + name + ']')) {
      button.addEventListener('click', () => {
        const index = Number(button.dataset[property]);
        const renderedRoot = root.getRootNode?.();
        apply(index, button);
        data.render();
        const restore = name === 'work' ? Array.from(renderedRoot?.querySelectorAll?.('.ide-ontology [data-version-work-id]') ?? [])
          .find(row => row.dataset.versionWorkId === button.dataset.versionWorkId) :
          renderedRoot?.querySelector?.('.ide-ontology [data-governance-' + name + '="' + index + '"]');
        restore?.focus({ preventScroll: true });
      });
    }
  };
  choose('version', 'governanceVersion', index => { selected.versionRef = origin.rows[index]?.ref; selected.mode = 'version'; });
  choose('lock', 'governanceLock', index => {
    const combination = data.projection()?.combination;
    const rows = [...(combination?.lock ? [combination.lock.ref] : []), ...list(combination?.lockHistory)];
    selected.lockRef = sameRef(rows[index], selected.lockRef) ? null : rows[index];
  });
  choose('work', 'governanceWork', (_index, button) => {
    selected.workId = button.dataset.versionWorkId;
    selected.mode = 'work';
  });
  const textReview = root.querySelector('[data-version-text-review]');
  if (textReview && selected.reading) {
    const reading = selected.reading;
    const view = textReview.querySelector('[data-version-lines]');
    const changes = [...textReview.querySelectorAll('[data-version-change]')];
    const steps = [...textReview.querySelectorAll('[data-version-step]')];
    const position = textReview.querySelector('[data-version-position]');
    view.scrollTop = reading.scrollTop;
    view.addEventListener('scroll', () => { reading.scrollTop = view.scrollTop; });
    for (const button of steps) {
      button.addEventListener('click', () => {
        const index = reading.active + Number(button.dataset.versionStep);
        if (!changes[index]) return;
        changes[reading.active].removeAttribute('data-active');
        reading.active = index;
        const group = changes[index];
        group.setAttribute('data-active', '');
        const head = view.querySelector('thead');
        view.scrollTop += group.getBoundingClientRect().top - view.getBoundingClientRect().top - head.offsetHeight;
        position.textContent = '第 ' + (index + 1) + ' / ' + changes.length + ' 处';
        steps[0].setAttribute('aria-disabled', String(index === 0));
        steps[1].setAttribute('aria-disabled', String(index === changes.length - 1));
      });
    }
    for (const button of textReview.querySelectorAll('[data-version-context]')) {
      button.addEventListener('click', () => {
        const key = button.getAttribute('aria-controls');
        const context = textReview.querySelector('#' + key);
        context.hidden = !context.hidden;
        if (context.hidden) reading.expanded.delete(key);
        else reading.expanded.add(key);
        button.setAttribute('aria-expanded', String(!context.hidden));
        button.textContent = (context.hidden ? '展开 ' : '收起 ') + button.dataset.versionContext + ' 行相同正文';
      });
    }
  }
  const form = root.querySelector('[data-governance-decision]');
  const decisionWork = origin.focusedWork;
  if (!form || !decisionWork) return;
  const draft = decisionDraft(selected, decisionWork);
  const formScope = data.scope();
  const previousImpact = selectVersionImpact(data, decisionWork);
  const feedback = form.querySelector('[data-governance-decision-status]');
  const choice = () => form.elements.choice.value;
  form.addEventListener('input', event => {
    if (event.target.name === 'reason') draft.reason = event.target.value;
    if (event.target.name === 'choice') draft.choice = event.target.value;
  });
  form.querySelector('[data-version-copy]')?.addEventListener('click', async () => {
    const version = data.workVersion(decisionWork);
    const text = [decisionWork.title ?? '工作版本处置', workModulePath(decisionWork, data.moduleIndex().byId),
      humanVersion(version.fixed) + ' → ' + humanVersion(version.current),
      decisionChoices[choice()] ?? '处理方式待选', form.elements.reason.value].join('\n');
    try {
      await form.ownerDocument.defaultView.navigator.clipboard.writeText(text);
      data.notify?.('已复制决定草稿。');
    } catch {
      const copy = form.querySelector('[data-version-copy-text]') ?? form.ownerDocument.createElement('textarea');
      copy.setAttribute('data-version-copy-text', '');
      copy.setAttribute('aria-label', '可复制的版本决定');
      copy.readOnly = true;
      copy.value = text;
      form.append(copy);
      copy.focus();
      copy.select();
      data.notify?.('已选中决定草稿，可使用复制快捷键。');
    }
  });
  form?.addEventListener('submit', async event => {
    event.preventDefault();
    const scope = data.scope();
    if (!scope || scope.projectId !== formScope?.projectId || scope.storeId !== formScope?.storeId) return;
    if (draft.pending || awaitFreshDecision(data, draft)) return;
    const current = versionModel(ui, moduleId, model);
    if (current.focusedWork?.id !== decisionWork.id) return;
    const impact = selectVersionImpact(data, current.focusedWork);
    const input = versionDecisionInput(impact, choice(), form.elements.reason.value);
    if (!input) { feedback.textContent = '请选择有效的影响处置，并填写理由。'; return; }
    if (![[previousImpact?.ref, impact.ref], [previousImpact?.basisRef, impact.basisRef],
      [previousImpact?.currentBasisRef, impact.currentBasisRef], [previousImpact?.decision?.ref, impact.decision?.ref],
    ].every(([before, after]) => (!before && !after) || sameRef(before, after))) {
      draft.feedback = '数据已被更新，请先核对最新内容。已保留填写的说明。';
      draft.conflict = decisionSnapshot(data);
      data.render();
      return;
    }
    const block = ui.continuityBlock?.('decide-business-impact');
    if (block || !data.capabilityState('decide-business-impact').available || data.readState().stale || data.readState().loading ||
        ui.ctx?.isWriteScopeCurrent?.() === false) {
      feedback.textContent = block || (ui.ctx?.isWriteScopeCurrent?.() === false
        ? '当前会话已失去写入权限，请切换回原会话后继续。'
        : '请先刷新核对当前工作和需求版本。');
      return;
    }
    draft.feedback = null;
    draft.reason = form.elements.reason.value;
    draft.choice = choice();
    draft.pending = true;
    for (const button of form.querySelectorAll('button[type="submit"]')) button.disabled = true;
    try {
      await ui.commitContinuity('decide-business-impact', input);
      draft.reason = null;
      draft.choice = null;
      draft.conflict = null;
    } catch (error) {
      const conflict = error?.status === 409 || ['CAS_CONFLICT', 'STALE_REVISION', 'SNAPSHOT_STALE'].includes(error?.code);
      draft.conflict = conflict ? decisionSnapshot(data) : null;
      draft.feedback = ui.continuityBlock?.('decide-business-impact') || (draft.conflict
        ? '数据已被更新，请先核对最新内容。已保留填写的说明。' : error?.message || '提交失败，请核对当前连接。');
    } finally {
      draft.pending = false;
      data.render();
    }
  });
}
