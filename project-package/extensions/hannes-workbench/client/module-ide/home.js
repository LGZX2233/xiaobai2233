import { escape, exactRef, list, modulePath, modulePathText, pendingHostTodo, sameRef, truncate } from './format.js';
import { hasPortableBinding } from './data.js';
import { moduleWorkspaceDetails } from './execution.js';
import { businessVersion, cleanBusinessTitle } from './vm.js';
import { registeredCatalogModel, registeredModuleRelations, renderProjectGraph, renderRegisteredArchitecture } from './map.js';
import { homeMapShowsProduct, productProgressState } from './product-progress.js';
import { renderGovernanceHud } from './governance.js';
import { signalLabel } from './components.js';
import { selectVersionImpact } from './versions.js';
import { personalPlateOptions, renderFirstSheetPlate } from './first-sheet-plate.js';
import { activationDraft, renderActivationProposal } from './activation.js';
import { loadingState, unavailableState, emptyState, button, actionButton } from './shell.js';
import { moduleIntroduction, moduleStatus, renderMarkdown } from '../project-records.js';

const ide = action => 'module-ide:ide:' + action;
const enc = encodeURIComponent;

export function requirementRows(requirement, modules) {
  if (!requirement) return [];
  const textOf = entry => typeof entry === 'string' ? entry : entry?.text ?? entry?.criterion ?? entry?.title;
  const idOf = entry => entry?.id ?? entry?.item_id ?? entry?.key;
  const keyOf = entry => JSON.stringify([idOf(entry) ?? null, textOf(entry)]);
  const criteria = list(requirement.criteria ?? requirement.acceptance_items ?? requirement.acceptanceItems);
  const clauses = list(requirement.clauses);
  const primaryKeys = criteria.map(keyOf);
  const aliases = new Map();
  for (const clause of clauses) {
    const key = keyOf(clause);
    aliases.set(key, aliases.has(key) ? null : clause);
  }
  const publishedRef = requirement.ref;
  const canMatchAssignments = exactRef(publishedRef, publishedRef?.project_id, 'business_requirement') &&
    publishedRef.object_id === 'overview' && /^[a-f0-9]{64}$/.test(publishedRef.digest);
  const groups = [
    ['goal', '核心目标', [requirement.goal || requirement.text]],
    ['requirement', '验收标准', [...criteria, ...clauses.filter(clause => !primaryKeys.includes(keyOf(clause)))]],
    ['scope', '范围边界', requirement.scope],
    ['non-goal', '不包含内容', requirement.nonGoals ?? requirement.negative_requirements],
  ];
  return groups.flatMap(([kind, label, values]) => {
    const entries = Array.isArray(values) ? values : [values];
    const seen = new Set();
    return entries.flatMap((entry, index) => {
      const text = textOf(entry);
      if (!String(text ?? '').trim()) return [];
      const recordedId = idOf(entry);
      const id = recordedId ?? kind + '-' + (index + 1);
      const key = kind === 'requirement' && index < criteria.length && recordedId == null ? id : keyOf(entry);
      if (seen.has(key)) return [];
      seen.add(key);
      const primaryKey = primaryKeys[index];
      const alias = kind === 'requirement' && primaryKey && primaryKeys.indexOf(primaryKey) === primaryKeys.lastIndexOf(primaryKey)
        ? aliases.get(primaryKey) : null;
      const explicit = new Set([entry, alias].flatMap(item => [...list(item?.moduleIds), ...list(item?.moduleRefs)
        .filter(ref => ref?.project_id === requirement.ref?.project_id).map(ref => ref?.object_id)]));
      for (const module of modules) {
        const clauseIds = [...list(module.clauseIds), ...list(module.requirementIds)];
        const assignment = module.criterionAssignment;
        const ownsCriterion = kind === 'requirement' && index < criteria.length && canMatchAssignments &&
          sameRef(assignment?.requirementRef, publishedRef) && list(assignment.criterionIds).includes(id);
        if (ownsCriterion || (recordedId != null && clauseIds.includes(recordedId)) || (kind === 'goal' && module.requirementRef &&
            module.requirementRef.project_id === requirement.ref?.project_id &&
            module.requirementRef.object_id === requirement.ref?.object_id)) {
          explicit.add(module.id);
        }
      }
      return [{ id, kind, text, label, moduleIds: modules.filter(module => explicit.has(module.id)).map(module => module.id) }];
    });
  });
}

function homeButton(label, action, prominent = false, attributes = '') {
  return '<button type="button" class="desk-text-button"' + (prominent ? ' data-home-primary' : '') +
    ' data-action="' + ide(action) + '"' + attributes + '>' + label + '</button>';
}

function progressLink(label, action, detail = '', target = {}) {
  return `<button type="button" class="desk-progress-link" data-action="${escape(action)}"${target.sessionId ?
    ` data-work-id="${escape(target.workId)}" data-module-id="${escape(target.moduleId)}"${Number.isSafeInteger(target.turn) ?
      ` data-source-turn="${target.turn}"` : ''}` : ''}>
    <span><strong>${escape(label)}</strong>${detail ? `<small>${escape(detail)}</small>` : ''}</span>
    <span aria-hidden="true">→</span>
  </button>`;
}

function primaryAttention(ui) {
  const { data, personal } = ui;
  if (data.readState().stale) return '';
  const recent = personal.get?.().homeLastWork;
  const previous = recent && data.workOf(recent.workId);
  const canResume = previous?.disposition === 'open' && (!recent.sessionId ||
    list(previous.boundSessions).some(binding => binding.sessionId === recent.sessionId));
  let work = canResume ? previous : null;
  let source = canResume ? '上次在此工作台打开' : '';
  const label = canResume ? '接着做' : '待处理工作';
  let action = '';
  let sessionId = canResume ? recent.sessionId : null;
  let turn;
  if (!work) {
    const open = data.works().filter(item => item.disposition === 'open').map(item => data.workOutcome(item));
    const results = data.results();
    const hostTodo = !results.stale && list(results.items).filter(item => Number.isSafeInteger(item.endSeq)).map(item => ({
      turn: item, title: pendingHostTodo(item),
      owner: open.find(candidate => list(candidate.work.sources).some(origin => origin.sessionId === item.sessionId &&
        origin.endSeq === item.endSeq)),
    })).find(item => item.title && item.owner);
    const pending = open.find(item => item.work.waitingOn?.label) ??
      open.find(item => item.phase === 'approval_pending') ?? hostTodo?.owner ??
      open.find(item => item.version.changed && !selectVersionImpact(data, item.work)?.decision) ??
      open.find(item => item.reviewable);
    if (!pending) return '';
    work = pending.work;
    source = pending.work.waitingOn?.label ?? pending.next.title;
    if (pending === hostTodo?.owner && pending.phase !== 'approval_pending' && !pending.work.waitingOn?.label) {
      source = '来源回合待办 · ' + hostTodo.title;
      action = ide('open-work-details:' + enc(work.id));
      if (list(work.boundSessions).some(binding => binding.sessionId === hostTodo.turn.sessionId)) {
        sessionId = hostTodo.turn.sessionId;
        turn = hostTodo.turn.turn;
      }
    } else if (pending.version.changed && !pending.work.waitingOn?.label && pending.phase !== 'approval_pending') {
      action = ide('open-work-diff:' + enc(work.id));
    } else if (pending.reviewable && !pending.work.waitingOn?.label && pending.phase !== 'approval_pending') {
      action = ide('open-work-details:' + enc(work.id));
    }
  }
  const module = data.moduleOf(work.moduleId);
  const path = module ? modulePathText(module, data.moduleIndex().byId) : '';
  if (sessionId) {
    action = ide('open-conversation:' + enc(sessionId));
    source = [source, cleanBusinessTitle(data.sessionOf(sessionId)?.title, '绑定对话')].join(' · ');
  }
  const target = {sessionId, turn, moduleId: work.moduleId, workId: work.id};
  return `<section class="desk-home-resume" aria-label="${label}"><h2>${label}</h2>
    ${progressLink(cleanBusinessTitle(work.title, '未命名工作'), action || ide('open-work:' + enc(work.id)),
      [path, source].filter(Boolean).join(' · '), target)}
  </section>`;
}

function pendingWorkList(label, outcomes, action) {
  const summary = `${outcomes.length} 项${label}`;
  if (!outcomes.length) return `<p class="desk-home-quiet">${summary}</p>`;
  return `<details class="desk-progress-pending"><summary>${summary}</summary>
    <ul>${outcomes.map(({work}) => `<li>${progressLink(cleanBusinessTitle(work.title, '未命名工作'), action(work))}</li>`).join('')}</ul>
  </details>`;
}

function renderProjectProgress(ui, requirement, read, architecture) {
  const { data } = ui;
  const { asOf, coverage } = data.projection();
  const index = data.moduleIndex();
  const works = data.works();
  const open = works.filter(work => work.disposition === 'open').map(work => data.workOutcome(work));
  const ended = works.filter(work => work.disposition === 'completed').length;
  const other = works.length - open.length - ended;
  const truncated = coverage?.truncated === true || list(coverage?.truncated).length > 0;
  const unavailable = [index.truncated && '模块', (coverage?.truncated === true ||
    list(coverage?.truncated).some(field => ['works', 'project_work'].includes(field))) && '工作'].filter(Boolean);
  const limitation = unavailable.length ? `${unavailable.join('与')}目录部分读取` : truncated ? '部分关联记录未载入' : '';
  const revision = requirement?.ref;
  const registered = registeredCatalogModel(architecture);
  const moduleCount = index.rows.length - index.archived;
  const moduleLabel = `${moduleCount} 个未归档${architecture ? '业务模块' : '模块'}`;
  const quiet = text => `<p class="desk-home-quiet">${text}</p>`;
  const businessRows = [];
  if (!moduleCount && !works.length) {
    businessRows.push(quiet(moduleLabel + ' · 0 项已读取工作'));
  } else {
    businessRows.push(moduleCount ? progressLink(moduleLabel, ide('surface:modules')) : quiet(moduleLabel));
    businessRows.push(works.length ? progressLink(`${works.length} 项已读取工作`, ide('open-module-execution:'),
      `${open.length} 项开放 · ${ended} 项已结束${other ? ` · ${other} 项其他状态` : ''}`) : quiet('0 项已读取工作'));
  }
  if (open.length) {
    businessRows.push(pendingWorkList('交付待审批', open.filter(outcome => outcome.phase === 'approval_pending'), work => ide('open-work:' + enc(work.id))));
    businessRows.push(pendingWorkList('待成果确认', open.filter(outcome => outcome.reviewable), work => ide('open-work-details:' + enc(work.id))));
  }
  return `<section class="desk-project-progress">
    <h2>项目进度</h2>
    <p class="desk-home-quiet">${read.stale ? '上次读取' : '已加载范围'} · 水位 #${escape(asOf)}${limitation ? ` · ${limitation}` : ''}</p>
    ${registered ? `<div class="desk-progress-scope" data-progress-scope="registered">
      <h3>已登记资料架构</h3><p>${registered.nodes.length} 个模块 · ${registered.edgeCount} 条资料依赖</p>
    </div>` : architecture ? `<p class="desk-progress-scope"><strong>技术目录</strong> ${architecture.nodes.length} 个技术节点</p>` : ''}
    <div class="desk-progress-links"${registered ? ' data-progress-scope="business"' : ''}>
      ${registered ? `<h3>业务工作台模块</h3>${!moduleCount && !index.truncated && ui.hasProjectImport?.()
        ? quiet('可按需从资料架构导入。') : ''}` : ''}
      ${businessRows.join('')}
      ${revision ? progressLink('需求 ' + businessVersion(revision, revision.revision_id), ide('ontology:versions')) : ''}
      ${progressLink('对话执行状态', ide('surface:conversations'))}
      ${unavailable.length && ui.ctx.fullProjectFinder ? progressLink('查完整项目目录', 'project-find') : ''}
    </div>
  </section>`;
}

function renderProjectConnection(ui) {
  const { showHostProjectConnection } = ui.ctx;
  return `<section class="desk-project-connection">
    <h2>项目连接</h2>
    <div class="desk-progress-links">
      ${progressLink('能力与连接', 'navigate:capabilities')}
      ${progressLink('内核技术能力', 'navigate:project-technical-capabilities')}
      ${showHostProjectConnection ? progressLink('管理宿主项目连接', ide('host-connection')) : ''}
    </div>
  </section>`;
}

function criterionModuleLabels(index) {
  const titleOf = module => cleanBusinessTitle(module.name || module.title, '');
  const paths = new Map();
  const nameCounts = new Map();
  const pathCounts = new Map();
  for (const module of index.rows) {
    const name = titleOf(module);
    const nodes = modulePath(module, index.byId);
    const path = nodes.map(titleOf).filter(Boolean).join(' › ');
    paths.set(module.id, {name, path, knownParent:!nodes[0]?.parentId && (nodes.length > 1 || Boolean(module.name))});
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
  }
  const labels = new Map();
  for (const [id, {name, path, knownParent}] of paths) {
    let label = name;
    if (!name) label = '模块 ' + id;
    else if (nameCounts.get(name) > 1) label = knownParent && pathCounts.get(path) === 1 ? path : (path || name) + ' · ' + id;
    labels.set(id, {label, title:path && label === name ? path : label});
  }
  return labels;
}

function renderRequirementRow(row, moduleLabels, showMap) {
  const tags = row.moduleIds.map(id => {
    const {label, title} = moduleLabels.get(id);
    return `<button type="button" class="desk-module-tag" data-action="${ide('open-module:' + enc(id))}" title="${escape(title)}">${escape(label)}</button>`;
  }).join('');
  const attributes = 'class="desk-requirement" data-requirement-kind="' + row.kind +
    '" data-canvas-requirement="' + escape(row.id) + '"';
  const text = showMap && row.moduleIds.length
    ? '<button type="button" ' + attributes + ' aria-pressed="false" data-canvas-modules="' +
      escape(JSON.stringify(row.moduleIds)) + '">' + escape(row.text) + '</button>'
    : '<div ' + attributes + '>' + escape(row.text) + '</div>';
  return `<li class="desk-requirement-row" data-home-requirement-row="${escape(row.kind + ':' + row.id)}">${text}${tags ? '<span class="desk-requirement-tags">' + tags + '</span>' : ''}</li>`;
}

function renderHomeBrief(ui, requirement, showProduct, intake, actions) {
  const { data } = ui;
  const index = data.moduleIndex();
  const rows = requirementRows(requirement, index.rows.filter(module => !module.archived));
  const moduleLabels = criterionModuleLabels(index);
  const goal = rows.find(row => row.kind === 'goal');
  const title = goal?.text || requirement?.title || (requirement ? '这版需求还没有目标说明。' : '还没有已发布的项目需求。');
  const shortTitle = truncate(title, 144);
  const hasLongTitle = shortTitle !== String(title).trim().replace(/\s+/gu, ' ');
  const revision = businessVersion(requirement?.ref, '当前版本');
  const groups = [['requirement', '验收标准'], ['scope', '范围边界'], ['non-goal', '不包含内容']].map(([kind, label]) => {
    const entries = rows.filter(row => row.kind === kind);
    const lengths = entries.map(row => Array.from(row.text).length + 18);
    let count = entries.length;
    if (lengths.reduce((sum, length) => sum + length, 0) > 480) {
      let length = 0;
      count = 0;
      while (count < lengths.length && length < 240) length += lengths[count++];
    }
    return { kind, label, first:entries.slice(0, count), rest:entries.slice(count) };
  });
  const columns = key => {
    const section = group => {
      if (key === 'rest' && !group.rest.length) return '';
      return `<section data-requirement-group="${group.kind}"><h2>${group.label}</h2>
        ${group[key].length ? `<ul class="desk-requirement-list">${group[key].map(row => renderRequirementRow(row, moduleLabels, !showProduct)).join('')}</ul>` :
          '<p class="desk-home-quiet">本版未填写。</p>'}</section>`;
    };
    return `<div class="desk-requirement-columns"><div>${section(groups[0])}</div><div>${groups.slice(1).map(section).join('')}</div></div>`;
  };
  const unrecorded = requirement?.ref && groups.some(group => group.kind !== 'scope' && !group.first.length);
  const more = groups.reduce((sum, group) => sum + group.rest.length, 0);
  const requirements = (requirement ? columns('first') : '') + (more ? `<details class="desk-home-basis" data-home-requirement-details${ui.personal?.get?.().homeRequirementDetailsOpen ? ' open' : ''}>
    <summary>查看其余条款（${more}）</summary>${columns('rest')}</details>` : '');
  const canReadBasis = typeof ui.ctx.readRecord === 'function' && !data.readState().stale;
  const versionLink = requirement?.ref ? `<button type="button" class="desk-project-revision" data-canvas-revision="${escape(requirement.ref.revision_id)}" data-canvas-ref="${escape(JSON.stringify(requirement.ref))}"
    data-action="${ide(canReadBasis ? 'open-requirement' : 'ontology:versions')}" aria-label="${canReadBasis ? '阅读当前生效的项目依据' : '查看项目需求版本'}">${escape(revision)} · 已生效 <span aria-hidden="true">↗</span></button>` : '';
  const fullGoal = hasLongTitle ? `<details class="desk-home-basis" data-home-full-goal${ui.personal?.get?.().homeFullGoalOpen ? ' open' : ''}>
    <summary>查看完整目标</summary><p>${escape(title)}</p></details>` : '';
  const actionControls = actions ? `<div class="desk-home-actions">${actions}</div>` : '';
  const actionsInGoalLabel = !intake && !fullGoal;
  const goalTools = versionLink + (actionsInGoalLabel ? actionControls : '');
  const belowGoal = fullGoal + (actionsInGoalLabel ? '' : actionControls);
  return `${intake ? `<h1 class="ide-visually-hidden" data-ide-title tabindex="-1">项目需求</h1><div class="desk-home-intake">${intake}</div>` :
    `<header class="desk-project-goal"><div class="desk-goal-label"><span>项目目标</span>${goalTools ? `<div class="desk-goal-tools">${goalTools}</div>` : ''}</div>
      <h1 data-ide-title tabindex="-1"${goal ? ' data-canvas-requirement="' + escape(goal.id) + '"' : ''}>${escape(shortTitle)}</h1></header>`}
    ${belowGoal ? `<div class="desk-home-tools">${belowGoal}</div>` : ''}
    ${requirements}${unrecorded
      ? homeButton('补充验收标准与不包含内容（发布新版）', 'open-requirement-editor', true) : ''}
    ${index.truncated && rows.some(row => row.kind === 'requirement') ? '<p class="desk-home-quiet">责任模块仅显示已读目录中的关联。</p>' : ''}`;
}

function splitPreview(data) {
  const proposal = data.projection()?.requirementDraft;
  const modules = list(proposal?.modules).filter(Boolean);
  if (activationDraft(data.projection()) || proposal?.state === 'adopted' || !modules.length) return '';
  return `<div class="desk-module-proposal">
    <details><summary>拟议模块拆分 · ${modules.length} 个模块</summary>
      <ul>${modules.map(module => `<li><strong>${escape(cleanBusinessTitle(module.name || module.title, '未命名模块'))}</strong>
        ${module.responsibility ? escape(module.responsibility) : ''}</li>`).join('')}</ul></details>
    ${homeButton('查看并采用拆分方案', 'studio:adopt-split')}
  </div>`;
}

export function homeActionWritable(ui, action) {
  const read = ui.data.readState();
  return !read.stale && !read.forbidden && typeof ui.ctx.run === 'function' &&
    ui.ctx.isWriteScopeCurrent?.() !== false && ui.capability(action);
}

function firstSheetProjectSwitch({ ctx, hasDesktopProjectSwitcher }) {
  if (hasDesktopProjectSwitcher) return '';
  const projects = ctx.switchProject ? list(ctx.hostProjects).filter(project => project?.directory) : [];
  const currentDir = ctx.hostProject?.directory ?? '';
  const buttons = projects.map(project => {
    const current = Boolean(currentDir && project.directory === currentDir);
    return `<button type="button" class="desk-text-button" title="${escape(project.directory)}" data-action="${ide('switch-project:' + enc(project.directory))}"${current ? ' aria-current="true" disabled' : ''}>${escape(project.name || project.directory)}${current ? '（当前）' : ''}</button>`;
  });
  if (ctx.openProjectPicker) buttons.push(homeButton(projects.length ? '打开项目列表' : '切换项目', 'open-project-picker'));
  if (ctx.showHostProjectConnection) buttons.push(homeButton('管理宿主项目连接', 'host-connection'));
  return buttons.length ? `<div class="desk-project-switch" role="group" aria-label="切换项目">
    ${projects.length ? '<span>切换项目</span>' : ''}${buttons.join('')}</div>` : '';
}

function workspaceFiles(ui) {
  const scan = ui.ctx.hostWorkspaceScan;
  const existing = scan?.hasExistingFiles;
  const entries = existing ? list(scan.entries) : [];
  const hint = existing ? `工作区顶层有 ${escape(scan.fileCount)} 项文件和目录${scan.readme ? '，包括 ' + escape(scan.readme) : ''}。` : '';
  return entries.length ? `<details class="desk-scan-scope"><summary>查看工作区文件与目录</summary>
      ${hint ? `<p>${hint}</p>` : ''}
      ${entries.map(entry => `<span class="desk-scan-chip">${escape(entry.name)}${entry.kind === 'dir' ? '/' : ''}</span>`).join('')}
    </details>` : '';
}

export function maintenanceArchitecture(data) {
  const workspace = data.workspace();
  const scope = data.scope();
  const read = data.readState();
  if (!scope || scope.projectId !== workspace?.projectId || scope.storeId !== workspace?.storeId ||
      read.forbidden || read.stale || read.status !== 'available') return null;
  const catalog = workspace.projectArchitecture;
  const bound = hasPortableBinding(data.projection()?.portableProject);
  if (catalog?.schema === 'project-architecture/1' && typeof catalog.version === 'string' &&
      (!bound && catalog.source === null || typeof catalog.source?.path === 'string' && /^[a-f0-9]{64}$/.test(catalog.source.sha256)) &&
      Array.isArray(catalog.nodes) && catalog.nodes.length) return catalog;
  if (bound) return null;
  const architecture = workspace.maintenanceArchitecture;
  return Array.isArray(architecture?.nodes) && architecture.nodes.length ? architecture : null;
}

export function maintenanceTitle(node) {
  const suffix = node.title.startsWith(node.id) ? node.title.slice(node.id.length) : '';
  return (/^[：:\s]/.test(suffix) ? suffix.replace(/^[：:\s]+/, '') : node.title) || node.id;
}

export function renderArchitectureOverview({root, groups = [], links = [], partial, relationsPartial = Boolean(partial), kind, noWorkText}) {
  if (!groups.length) return '';
  const byId = new Map(groups.map(group => [group.id, group]));
  const between = links.filter(link => link.from !== link.to && byId.has(link.from) && byId.has(link.to) && link.edges?.length);
  const control = (item, label = item.title) => {
    const attrs = item.focusId ? `data-overview-module="${escape(item.focusId)}"` :
      item.action ? `data-action="${escape(item.action)}"` : '';
    const name = item.code && item.code !== label ? `${escape(label)} <code>${escape(item.code)}</code>` : escape(label);
    return attrs ? `<button type="button" ${attrs}>${name}</button>` : `<span>${name}</span>`;
  };
  const structure = item => item.structure ? `<small class="desk-overview-structure">${escape(item.structure)}</small>` : '';
  const member = item => `<li data-overview-member="${escape(item.id)}" style="--branch-depth:${Math.min(8, Math.max(0, (Number(item.depth) || 1) - 1))}">
    ${control(item)}${(item.cyclic || item.depth > 1) && item.parentTitle ? `<small>隶属${escape(item.parentTitle)}</small>` : ''}
    ${item.responsibility ? `<p>${escape(item.responsibility)}</p>` : ''}${structure(item)}</li>`;
  function connection(link) {
    const target = byId.get(link.to);
    if (!target || !link.edges?.length) return '';
    const sample = link.edges[0];
    const internal = link.from === link.to;
    return `<details class="desk-overview-link" ${internal ? '' : 'data-overview-pair="' + between.indexOf(link) + '"'} data-overview-from="${escape(link.from)}" data-overview-to="${escape(link.to)}" data-studio-focus-disclosure>
      <summary><strong>${internal ? '组内模块依赖' : '<i aria-hidden="true">→</i>' + escape(target.title)}</strong>
        <small>${escape(sample.from)} → ${escape(sample.to)}${link.edges.length > 1 ? ` 等 ${link.edges.length} 条` : ''}</small></summary>
      <ul aria-label="成员依赖依据">${link.edges.map(edge => `<li>${control(edge, edge.from + ' → ' + edge.to)}</li>`).join('')}</ul></details>`;
  }
  function branch(group) {
    const members = group.members ?? [], works = group.works ?? [];
    const outgoing = links.filter(link => link.from === group.id && link.from !== link.to);
    const internal = links.find(link => link.from === group.id && link.to === group.id);
    return `<section class="desk-overview-branch" data-overview-group="${escape(group.id)}">
      <h3 tabindex="-1">${control(group)}</h3>
      ${group.responsibility ? `<p class="desk-overview-duty">${escape(group.responsibility)}</p>` : ''}
      ${structure(group)}
      ${group.note ? `<p class="desk-overview-note">${escape(group.note)}</p>` : ''}
      ${group.basis?.length ? `<div class="desk-overview-basis"><h4>对应需求</h4><ul>${group.basis.map(item =>
        `<li>${escape(item.title)}<small>负责模块 · ${item.owners.map(escape).join('、')}</small></li>`).join('')}</ul></div>` : ''}
      ${members.length ? `<ul class="desk-overview-members" aria-label="${escape(group.title)}的成员">${members.map(member).join('')}</ul>` : ''}
      ${works.length ? `<div class="desk-overview-works"><h4>进行中的工作</h4><ul>${works.map(work => `<li data-overview-work="${escape(work.id)}">
        ${control(work)}${work.ownerTitle ? `<small>${escape(work.ownerTitle)}</small>` : ''}</li>`).join('')}</ul></div>` : ''}
      ${outgoing.length ? `<div class="desk-overview-supply"><h4>向其他组提供依据</h4>${outgoing.map(connection).join('')}</div>` : ''}
      ${internal ? connection(internal) : ''}
    </section>`;
  }
  const stacked = groups.length >= 3;
  const groupLabel = title => {
    const code = title.match(/^[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+(?=[：:])/u)?.[0];
    return code && code.length <= 18
      ? `<span class="desk-overview-id">${escape(code)}</span>${escape(title.slice(code.length))}`
      : escape(title);
  };
  const jump = group => {
    const work = group.works?.[0];
    const member = work?.ownerTitle || group.members?.[0]?.title;
    return `<button type="button" data-overview-jump="${escape(group.id)}"><span>${groupLabel(group.title)}</span>
      ${member && member !== group.title ? `<small>${groupLabel(member)}</small>` : ''}
      ${work ? `<small class="desk-overview-work-sample">进行中 · ${escape(work.title)}</small>` : ''}</button>`;
  };
  const sampleText = link => link.edges[0].from + ' → ' + link.edges[0].to;
  // Fixed lanes keep reciprocal edges distinct where the group headings sit side by side.
  const drawLinks = groups.length >= 2 && groups.length <= 3 && between.length > 0;
  const tracks = [...between].sort((a, b) => {
    const span = link => Math.abs(groups.indexOf(byId.get(link.from)) - groups.indexOf(byId.get(link.to)));
    return span(b) - span(a);
  });
  const height = 14 + 8 * tracks.length;
  const position = id => (groups.indexOf(byId.get(id)) + .5) * 600 / groups.length;
  function wire(link, index) {
    const sign = Math.sign(position(link.to) - position(link.from));
    const from = position(link.from) + sign * (7 + index * 3);
    const to = position(link.to) - sign * (7 + index * 3);
    const y = 5 + index * 8;
    const d = `M${from} ${height}V${y + 4}Q${from} ${y} ${from + sign * 4} ${y}H${to - sign * 4}Q${to} ${y} ${to} ${y + 4}V${height - 3}`;
    const label = byId.get(link.from).title + ' → ' + byId.get(link.to).title + '，' + link.edges.length + ' 条已登记依赖';
    return `<g role="button" tabindex="0" data-overview-wire="${between.indexOf(link)}" data-wire-tone="${groups.indexOf(byId.get(link.from)) % 3}" data-wire-sample="${escape(sampleText(link))}" aria-label="${escape(label + '。' + sampleText(link))}">
      <title>${escape(label)}</title><path class="desk-overview-trace" d="${d}"/>
      <path class="desk-overview-tip" d="M${to-3.6} ${height-8}L${to} ${height-1}L${to+3.6} ${height-8}Z"/>
      <path class="desk-overview-hit" d="${d}"/></g>`;
  }
  const adjacency = () => `<ul class="desk-overview-adjacency"${drawLinks ? ' data-overview-compact' : ''} aria-label="已登记的跨组依赖">${groups.map(group => {
    const outgoing = between.filter(link => link.from === group.id);
    if (!outgoing.length) return '';
    const targets = outgoing.map(link => {
      const target = byId.get(link.to).title;
      return `<button type="button" data-overview-wire="${between.indexOf(link)}" data-wire-sample="${escape(sampleText(link))}"
        aria-label="${escape(group.title + '提供给' + target + '，查看成员依据')}"><i class="desk-overview-target-arrow" aria-hidden="true">→</i><span>${groupLabel(target)}</span></button>`;
    });
    return `<li><strong>${groupLabel(group.title)}</strong><span class="desk-overview-inline-arrow" aria-hidden="true"> → </span><span class="desk-overview-targets">${targets.join(
      '<span class="desk-overview-divider" aria-hidden="true">、</span>')}</span></li>`;
  }).join('')}</ul>`;
  const groupIndex = groups.length > 1
    ? `<nav class="desk-overview-index" aria-label="定位责任分组">${groups.map(jump).join('')}</nav>`
    : '';
  return `<div class="desk-overview-map" data-architecture-overview="${escape(kind)}" data-single-group="${groups.length === 1}"${stacked ? ' data-overview-stacked' : ''}>
    ${root ? `<div class="desk-overview-root">${control(root)}${structure(root)}</div>${root.responsibility ?
      `<p class="desk-overview-root-duty">${escape(root.responsibility)}</p>
       <details class="desk-overview-root-summary"><summary>根节点职责</summary><p>${escape(root.responsibility)}</p></details>` : ''}` : ''}
    ${stacked ? groupIndex : ''}
    ${between.length ? `<div class="desk-overview-network"><p>组间依赖 <span>成员提供方 → 使用方</span></p>
      <div class="desk-overview-witness"><span>成员实例</span> <span data-overview-witness>${escape(sampleText(between[0]))}</span></div>
      ${drawLinks ? `<svg data-overview-diagram aria-label="查看跨组依赖的成员依据" role="group" viewBox="0 0 600 ${height}" style="height:${height}px" preserveAspectRatio="none">${tracks.map(wire).join('')}</svg>` : ''}
      ${stacked ? adjacency() : ''}
      </div>` : ''}
    ${stacked ? '' : groupIndex}
    <div class="desk-overview-branches" style="--branch-count:${Math.min(groups.length, 3)}">${groups.map(branch).join('')}</div>
    ${!between.length && groups.length > 1 ? `<p class="desk-overview-note">${relationsPartial ? '已读范围内未见跨组依赖。' : '当前目录没有登记跨组依赖。'}</p>` : ''}
    ${noWorkText ? `<p class="desk-overview-note">${escape(noWorkText)}</p>` : ''}
    ${typeof partial === 'string' && partial ? `<p class="desk-overview-note">${escape(partial)}</p>` : ''}
  </div>`;
}

const boundOverviews = new WeakSet();
export function bindArchitectureOverview(root) {
  for (const map of root?.querySelectorAll?.('[data-architecture-overview]') ?? []) {
    if (boundOverviews.has(map)) continue;
    boundOverviews.add(map);
    const locateLink = wire => {
      const pair = map.querySelector(`[data-overview-pair="${wire.dataset.overviewWire}"]`);
      if (!pair) return;
      pair.open = true;
      pair.querySelector('summary')?.focus();
    };
    const witness = map.querySelector('[data-overview-witness]');
    function showSample(event) {
      const wire = event.target.closest('[data-wire-sample]');
      if (wire && witness) witness.textContent = wire.dataset.wireSample;
    }
    map.addEventListener('focusin', showSample);
    map.addEventListener('pointerover', showSample);
    map.addEventListener('keydown', event => {
      const wire = event.target.closest('g[data-overview-wire]');
      if (wire && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        if (!event.repeat) locateLink(wire);
      }
    });
    map.addEventListener('click', event => {
      const wire = event.target.closest('[data-overview-wire]');
      if (wire) return locateLink(wire);
      const jump = event.target.closest('[data-overview-jump]');
      if (!jump) return;
      const group = [...map.querySelectorAll('[data-overview-group]')].find(item => item.dataset.overviewGroup === jump.dataset.overviewJump);
      const heading = group?.querySelector('h3');
      heading?.focus({preventScroll:true});
      heading?.scrollIntoView({block:'start', inline:'nearest'});
    });
  }
}

export function hierarchyDiagram(nodes, selected, {
  titleFor = maintenanceTitle,
  nodeAttributes = row => `data-action="${ide('maintenance-focus:' + enc(row.id))}"`,
  hook = 'data-maintenance-hierarchy',
  heading = '目录层级',
  showParent = false,
  parentKnown = () => true,
  childrenComplete = true,
} = {}) {
  const children = id => nodes.filter(row => row.parentId === id && row.id !== id);
  const byId = new Map(nodes.map(row => [row.id, row]));
  const root = nodes.find(row => !row.parentId);
  if (!selected && !root) return '';
  const isLeaf = selected && !children(selected.id).length && selected.id !== selected.parentId && byId.has(selected.parentId);
  const parent = isLeaf ? byId.get(selected.parentId) : selected || root;
  const upper = showParent && !isLeaf && byId.get(parent.parentId);
  const rows = isLeaf ? [selected] : children(parent.id);
  const trail = [];
  const visited = new Set([parent.id]);
  for (let ancestor = byId.get(parent.parentId); ancestor && !visited.has(ancestor.id); ancestor = byId.get(ancestor.parentId)) {
    visited.add(ancestor.id);
    if (ancestor !== upper) trail.unshift(ancestor);
  }
  const title = row => escape(titleFor(row));
  const parentShape = row => !parentKnown(row) ? 'unknown' : row.parentId ? 'group' : 'root';
  const parentNote = row => parentKnown(row) ? '' : '<small>上级未读</small>';
  const childButton = row => {
    const count = children(row.id).length;
    const shape = count ? 'group' : childrenComplete ? 'leaf' : 'unknown';
    const note = count ? `<small>${childrenComplete ? '' : '已显示 '}${count} 个子节点</small>` : childrenComplete ? '' : '<small>子节点待核对</small>';
    return `<button type="button" ${nodeAttributes(row)} class="desk-hierarchy-node" data-node-shape="${shape}"${row === selected ? ' aria-current="true"' : ''}>
      <i aria-hidden="true"></i><span>${title(row)}${note}</span></button>`;
  };
  const visible = rows.slice(0, 4);
  return `<div class="desk-hierarchy" ${hook}>
    <div class="desk-diagram-caption"><h3>${heading}</h3>${trail.length ? `<div class="desk-hierarchy-path">${trail.map(row =>
      `<button type="button" ${nodeAttributes(row)}>${title(row)}</button><span aria-hidden="true">／</span>`).join('')}${title(parent)}</div>` : ''}</div>
    <div class="desk-hierarchy-plot">
      ${upper && upper !== parent ? `<button type="button" class="desk-hierarchy-node desk-hierarchy-upper"
        data-node-shape="${parentShape(upper)}" ${nodeAttributes(upper)}
        data-parent="${escape(upper.id)}" data-child="${escape(parent.id)}">
        <i aria-hidden="true"></i><span>${title(upper)}<small>直属上级</small>${parentNote(upper)}</span></button>` : ''}
      <button type="button" class="desk-hierarchy-node desk-hierarchy-parent" data-node-shape="${parentShape(parent)}" ${nodeAttributes(parent)}${parent === selected ? ' aria-current="true"' : ''}>
        <i aria-hidden="true"></i><span>${title(parent)}${parentNote(parent)}</span></button>
      ${visible.length ? `<ul class="desk-hierarchy-branches">${visible.map(row =>
        `<li data-parent="${escape(parent.id)}" data-child="${escape(row.id)}">${childButton(row)}</li>`).join('')}</ul>` : ''}
    </div>
    ${rows.length > visible.length ? `<details class="desk-diagram-more"><summary>另有 ${rows.length - visible.length} 个子节点</summary>
      <ul>${rows.slice(visible.length).map(row => `<li>${childButton(row)}</li>`).join('')}</ul></details>` : ''}
  </div>`;
}

export function dependencyDiagram(center, incoming, outgoing, {
  titleFor = maintenanceTitle,
  nodeAttributes = row => `data-action="${ide('maintenance-related:' + enc(row.id))}"`,
  edgeAction = (source, target) => ide('maintenance-edge:' + enc(source.id) + ':' + enc(target.id)),
  hook = 'data-maintenance-topology',
  leftLabel = '依赖它的节点',
  rightLabel = '它依赖的节点',
  edgeCaption,
  emptySide = '无',
  empty = '此节点没有登记直接依赖，也没有其他节点直接依赖它。',
  providerFirst = false,
  showExtraEdges = false,
  edgePopup = true,
  inlineEvidence = false,
} = {}) {
  const name = row => escape(titleFor(row));
  const endpoints = (row, kind) => (kind === 'consumes') !== providerFirst ? [row, center] : [center, row];
  const directionText = (source, target) => name(source) + '依赖' + name(target);
  const sideButton = (row, kind) => `<button type="button" class="desk-topology-node" ${nodeAttributes(row)}
    aria-label="${name(row)}，${providerFirst ? directionText(...endpoints(row, kind)) :
      kind === 'consumes' ? '此节点依赖' + name(center) : name(center) + '依赖此节点'}" title="${name(row)} · ${escape(row.id)}">
    <i aria-hidden="true"></i><span>${name(row)}</span></button>`;
  const sourceButton = (row, kind, expanded = false) => {
    const [source, target] = endpoints(row, kind);
    const caption = edgeCaption?.(source, target);
    const label = '查看依据，' + directionText(source, target) + (caption ? ' · ' + escape(caption) : '');
    const attributes = `data-edge-source="${escape(source.id)}" data-edge-target="${escape(target.id)}"
      aria-label="${label}"${inlineEvidence ? ' data-registered-edge-label' : ''}`;
    return `<button class="${expanded ? 'desk-text-button' : 'desk-edge-hit'}" type="button" data-action="${edgeAction(source, target)}"
      ${attributes}${edgePopup ? ' aria-haspopup="dialog"' : ''} title="${label}">${expanded ? '查看依据' : ''}</button>`;
  };
  if (inlineEvidence) {
    const compactSide = (rows, kind, label) => {
      const row = item => `<li class="desk-registered-relation-row">${sideButton(item, kind)}${sourceButton(item, kind, true)}</li>`;
      return `<div data-relation-kind="${kind}">
        <span class="desk-compact-relation-label">${label} <b>${rows.length}</b></span>
        ${rows.length ? `<ul>${rows.slice(0, 3).map(row).join('')}</ul>` : `<p class="desk-topology-none">${emptySide}</p>`}
        ${rows.length > 3 ? `<details data-topology-extra="${kind}" data-studio-focus-disclosure>
          <summary>展开全部${kind === 'consumes' ? '上游' : '下游'}（${rows.length}）</summary><ul>${rows.slice(3).map(row).join('')}</ul></details>` : ''}
      </div>`;
    };
    return `<div class="desk-topology desk-compact-topology" ${hook}>
      <div class="desk-topology-headings ide-visually-hidden"><span>${leftLabel} <b>${incoming.length}</b></span> <span>${rightLabel} <b>${outgoing.length}</b></span></div>
      <div class="desk-compact-relation-grid">
        ${compactSide(incoming, 'consumes', leftLabel)}
        <span class="desk-compact-relation-arrow" aria-hidden="true">→</span>
        <div class="desk-compact-relation-center" data-topology-center="${escape(center.id)}">
          <span class="desk-compact-relation-label">当前模块</span><strong>${name(center)}</strong></div>
        <span class="desk-compact-relation-arrow" aria-hidden="true">→</span>
        ${compactSide(outgoing, 'requires', rightLabel)}
      </div>
    </div>`;
  }
  const side = (rows, kind) => `<div class="desk-topology-side" data-relation-kind="${kind}">
    ${rows.length ? rows.slice(0, 2).map(row => sideButton(row, kind)).join('') :
      `<span class="desk-topology-none">${emptySide}</span>`}</div>`;
  const wire = (rows, kind) => {
    const visible = rows.slice(0, 2);
    const fromLeft = kind === 'consumes';
    return `<div class="desk-topology-wires" data-relation-kind="${kind}">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false" aria-hidden="true">${visible.map((row, i) => {
        const y = visible.length === 1 ? 50 : 25 + 50 * i;
        const start = fromLeft ? y : 50, end = fromLeft ? 50 : y;
        return `<path data-from="${escape(fromLeft ? row.id : center.id)}" data-to="${escape(fromLeft ? center.id : row.id)}"
          d="M0 ${start} C48 ${start} 52 ${end} 100 ${end}"/>`;
      }).join('')}</svg>
      ${(fromLeft ? visible.slice(0, 1) : visible).map((row, i) =>
        `<i aria-hidden="true" style="top:${fromLeft || visible.length === 1 ? 50 : 25 + 50 * i}%"></i>`).join('')}
      ${visible.map(row => sourceButton(row, kind)).join('')}
    </div>`;
  };
  const extra = (rows, kind, label) => rows.length <= 2 ? '' :
    `<details class="desk-diagram-more" data-topology-extra="${kind}" data-relation-kind="${kind}"${showExtraEdges ? ' data-studio-focus-disclosure' : ''}>
      <summary>另有 ${rows.length - 2} 个${label}</summary><ul>${rows.slice(2).map(row =>
        `<li>${sideButton(row, kind)}${showExtraEdges ? sourceButton(row, kind, true) : ''}</li>`).join('')}</ul></details>`;
  const hasEdges = incoming.length || outgoing.length;
  return `<div class="desk-topology" ${hook}>
    ${hasEdges ? `<div class="desk-topology-headings">
      <span>${leftLabel} <b>${incoming.length}</b></span><span>${rightLabel} <b>${outgoing.length}</b></span></div>
    <div class="desk-topology-plot">
      ${side(incoming, 'consumes')}${wire(incoming, 'consumes')}` : '<div class="desk-topology-isolated">'}
      <div class="desk-topology-center" data-topology-center="${escape(center.id)}"><i aria-hidden="true"></i><strong>${name(center)}</strong></div>
    ${hasEdges ? `${wire(outgoing, 'requires')}${side(outgoing, 'requires')}</div>` : `</div><p>${empty}</p>`}
    ${extra(incoming, 'consumes', leftLabel)}${extra(outgoing, 'requires', rightLabel)}
  </div>`;
}

function registeredReturnLabel(page) {
  if (page.parentPage?.kind === 'registry') return '返回依赖依据';
  if (page.parentPage?.kind === 'module') return '返回模块首页';
  if (page.parentPage) return '返回模块原文';
  return '返回项目架构';
}

function moduleDocument(architecture, node, selected, registered = false) {
  return `<article class="desk-maintenance-reader" data-maintenance-document="${escape(node.id)}" tabindex="-1">
    <header><h3>${escape(node.title)}</h3>${homeButton(registered ? registeredReturnLabel(selected) : '收起文档', 'maintenance-close')}</header>
    <p><code>${escape(node.document)}</code></p>
    ${typeof selected.body === 'string' ? '<div class="record-body">' + (renderMarkdown(selected.body, { document: node.document, nodes: architecture.nodes }) || '<p>原件为空。</p>') + '</div>' :
      selected.failed ? '<p role="alert">文档暂不可读。' + homeButton('重新读取', 'maintenance-document:' + enc(node.id)) + '</p>' :
      '<p role="status">正在读取文档…</p>'}
  </article>`;
}

export function registeredBusinessMatches(data, catalog, node) {
  const index = data.moduleIndex();
  const binding = data.projection()?.portableProject;
  if (!hasPortableBinding(binding) || index.truncated) return [];
  return index.rows.filter(row => {
    const source = row.portableSource;
    return !row.archived && source?.moduleId === node.id && source.projectId === binding.id &&
      (source.structureId == null || source.structureId === binding.structureId) &&
      (source.doc?.path === node.document || list(source.sources).some(entry =>
        entry.doc?.path === node.document || (node.sourceLocator && entry.doc?.path === catalog.source?.path &&
          entry.doc?.locator === node.sourceLocator)));
  });
}

function registeredModuleWork(ui, node, matches) {
  const {data} = ui;
  const index = data.moduleIndex();
  if (matches.length !== 1) {
    const uncertain = matches.length > 1 || index.truncated;
    return `<section class="desk-registered-work" aria-label="可办工作">
      <p>${uncertain ? '已登记资料视图 · 业务模块对应关系待核对。' : '已登记资料视图 · 尚未关联可办工作模块。'}</p>
      ${!uncertain && ui.hasProjectImport?.() ? homeButton('导入为可办工作模块', 'project-import-module:' + enc(node.id)) : ''}
    </section>`;
  }
  const module = matches[0];
  const open = data.worksOfModule(module.id).filter(work => work.disposition === 'open');
  const work = open[0];
  const sessionId = list(work?.boundSessions).find(binding => binding?.sessionId)?.sessionId;
  return `<section class="desk-registered-work" aria-label="可办工作">
    <h3>可办工作模块</h3>${homeButton('打开业务模块', 'open-module:' + enc(module.id))}
    ${work ? `<div class="desk-registered-work-actions">
      ${progressLink(cleanBusinessTitle(work.title || work.goal, '未命名工作'), ide('open-work:' + enc(work.id)))}
      ${sessionId ? progressLink('继续工作会话', ide('open-conversation:' + enc(sessionId)), '',
        { sessionId, workId: work.id, moduleId: module.id }) : ''}</div>
      ${open.length > 1 ? `<p>已读取 ${open.length} 项进行中的工作，在业务模块中查看全部。</p>` : ''}` :
      '<p>当前读取范围内暂无进行中的工作。</p>'}
  </section>`;
}

function registeredModuleHome(ui, catalog, node, page) {
  const parent = catalog.nodes.find(row => row.id === node.parentId);
  const title = maintenanceTitle(node);
  const documentContext = { document: node.document, nodes: catalog.nodes };
  const responsibility = node.responsibility || moduleIntroduction(page.body);
  const status = moduleStatus(page.body);
  const current = status ? `<div class="desk-registered-status-excerpt">${renderMarkdown(status.markdown, documentContext)}</div>`
    : page.projectedOnly ? '<p>当前连接只提供模块目录。</p>'
    : page.failed ? '<p role="alert">模块原件暂不可读。</p>' + homeButton('重新读取', 'registered-module:' + enc(node.id))
    : typeof page.body !== 'string' ? '<p role="status">正在读取模块原件…</p>'
    : '<p>可在模块原文中查阅具体记录。</p>';
  const matches = registeredBusinessMatches(ui.data, catalog, node);
  const details = moduleWorkspaceDetails(ui, matches.length === 1 ? matches[0] : null,
    {nodeId:node.id, moduleNamespace:'registered', moduleName:title, docPath:node.document}, {
      responsibility,
      documentVersion:node.documentVersion,
      primary:node.document ? {path:node.document, title:'模块主文档', updatedAt:node.updatedAt,
        action:page.projectedOnly && !ui.ctx.readProjectMarkdown ? null : page.projectedOnly
          ? ide('module-record-open:' + enc(node.document)) : ide('maintenance-document:' + enc(node.id))} : null,
    });
  const documentVersion = node.documentVersion && node.documentVersion !== 'unknown'
    ? `<span>文档版本 ${escape(node.documentVersion)}</span>` : '';
  const date = node.updatedAt || /^\|\s*updated_at\s*\|\s*`?(\d{4}-\d{2}-\d{2})`?\s*\|/mu.exec(page.body ?? '')?.[1];
  const updatedAt = date ? `<span>更新于 <time datetime="${escape(date)}">${escape(date)}</time></span>` : '';
  const documentSource = node.document ? `<span>出处 <code>${escape(node.document)}</code></span>` : '';
  const documentLink = page.projectedOnly ? '' : homeButton('阅读模块原文', 'maintenance-document:' + enc(node.id),
    false, status ? ` data-document-fragment="${escape(status.fragment)}"` : '');
  return `<article class="desk-registered-module-home" data-registered-module-home="${escape(node.id)}" tabindex="-1">
    <div class="desk-registered-module-intro desk-module-overview">
      <div class="desk-registered-module-main"><section class="desk-registered-module-role" aria-label="模块职责">
        <div class="desk-registered-parent">
          ${parent ? `<span>上级 ${homeButton(escape(maintenanceTitle(parent)), 'registered-module:' + enc(parent.id))}</span>` : ''}
          <code class="desk-registered-module-code">${escape(node.id)}</code>
        </div>
        <h2 data-registered-module-title tabindex="-1">${escape(title)}</h2>
        ${responsibility ? `<div data-module-responsibility><p>${escape(responsibility)}</p></div>` : ''}
        ${documentVersion || updatedAt || documentSource ? `<p class="desk-registered-provenance">${documentVersion}${updatedAt}${documentSource}</p>` : ''}
        ${registeredModuleWork(ui, node, matches)}
      </section>
      <section class="desk-registered-module-current" data-registered-current aria-label="文档现状">
        <h3>文档记载的现状</h3>${current}
        <nav aria-label="模块资料">${documentLink}${homeButton(registeredReturnLabel(page), 'maintenance-close')}</nav>
      </section></div>
      ${details.changes}
    </div>
    <section class="desk-registered-module-relations desk-module-relations" data-registered-relations aria-label="模块上下游">
      <h3>模块上下游</h3>${registeredModuleRelations(catalog, node)}
    </section>
    ${details.documents}
    ${details.conversations}
  </article>`;
}

export function registeredProjectPage(ui, catalog) {
  if (catalog?.schema !== 'project-architecture/1') return null;
  const selected = ui.state.maintenanceDocument;
  const scope = ui.data.scope();
  const node = scope && selected?.projectId === scope.projectId && selected.storeId === scope.storeId &&
    selected.registered && selected.version === catalog.version && selected.catalogDigest === catalog.source?.sha256 &&
    catalog.nodes.find(row => row.id === selected.id && (selected.kind === 'registry'
      ? list(row.dependencies).includes(selected.providerId) : row.document === selected.document));
  return node ? { selected, node } : null;
}

function registeredProjectMaterials(ui, catalog) {
  const page = registeredProjectPage(ui, catalog);
  if (!page) return { html: renderRegisteredArchitecture(ui, catalog, node => {
    const matches = registeredBusinessMatches(ui.data, catalog, node);
    return matches.length === 1 ? ui.data.worksOfModule(matches[0].id).filter(work => work.disposition === 'open').length : null;
  }), detail: false };
  const {selected, node} = page;
  if (selected.kind === 'module') return { html: registeredModuleHome(ui, catalog, node, selected), detail: true };
  if (selected.kind !== 'registry') return { html: moduleDocument(catalog, node, selected, true), detail: true };
  const provider = catalog.nodes.find(row => row.id === selected.providerId);
  if (!provider) return { html: renderRegisteredArchitecture(ui, catalog), detail: false };
  const retry = 'registered-edge:' + enc(JSON.stringify([node.id, provider.id]));
  const record = selected.record;
  const source = record ? `<p>原件位置 <code>${escape(selected.pointer)}</code> · 值 <code>${escape(provider.id)}</code></p>
    <p>文件 SHA-256 <code>${escape(record.sha256)}</code></p>
    <details><summary>登记原文 · ${escape(node.id)}</summary><pre>${escape(JSON.stringify(record.entry, null, 2))}</pre></details>` :
    selected.projectedOnly ? '<p>当前连接未提供登记原件读取。可直接阅读双方的模块文档。</p>' :
    selected.failed ? `<p role="alert">当前原件与这张图暂时无法核对。${homeButton('刷新工作区', 'refresh')}${homeButton('重新读取', retry)}</p>` :
    '<p role="status">正在读取登记原件…</p>';
  return { detail: true, html: `<article class="desk-maintenance-reader" data-registered-source tabindex="-1">
    <header><h3>依赖依据</h3>${homeButton(registeredReturnLabel(selected), 'maintenance-close')}</header>
    <p><strong>${escape(provider.title)}</strong> → <strong>${escape(node.title)}</strong></p>
    <p>${escape(node.id)} 的依赖登记 · ${catalog.source ? `<code>${escape(catalog.source.path)}</code>` : `目录版本 ${escape(catalog.version)}`}</p>${source}
    <nav aria-label="双方模块文档">${[provider, ...(provider.id === node.id ? [] : [node])].map(row =>
      homeButton('阅读 ' + row.id, 'maintenance-document:' + enc(row.id))).join(' ')}</nav></article>` };
}

function renderMaintenanceArchitecture(ui, architecture) {
  if (!architecture) return '';
  const { nodes, version } = architecture;
  const scope = ui.data.scope();
  const matchesCatalog = selection => selection?.projectId === scope.projectId &&
    selection.storeId === scope.storeId && selection.version === version;
  const selected = ui.state.maintenanceDocument;
  const focus = ui.state.maintenanceFocus;
  const active = matchesCatalog(focus) ? nodes.find(row => row.id === focus.id) : null;
  const incomingById = new Map(nodes.map(row => [row.id, []]));
  for (const row of nodes) {
    for (const id of new Set(list(row.dependencies))) incomingById.get(id)?.push(row);
  }
  const node = active;
  const openDocument = node && matchesCatalog(selected) && selected.id === node.id && selected.document === node.document;
  const dependsOn = new Set(list(node?.dependencies));
  const incoming = incomingById.get(node?.id) ?? [];
  const dependedOnBy = new Set(incoming.map(row => row.id));
  const glyphs = { current: '◆', consumes: '←', requires: '→', root: '◎', group: '▣', leaf: '·' };
  const marker = kind => `<span class="desk-maintenance-marker" data-relation-kind="${kind}" aria-hidden="true">${glyphs[kind]}</span>`;
  const treeButton = (row, role) => {
    const title = maintenanceTitle(row);
    const labels = title === row.id ? [title] : [title, row.id];
    let signals = '';
    if (row === active) {
      labels.push('当前节点');
      signals += marker('current');
    }
    if (dependedOnBy.has(row.id)) {
      labels.push('此节点依赖当前节点');
      signals += marker('consumes');
    }
    if (dependsOn.has(row.id)) {
      labels.push('当前节点依赖此节点');
      signals += marker('requires');
    }
    if (role === 'root') labels.push('导航根节点');
    if (role === 'group') labels.push('导航分组');
    return `<button type="button" data-action="${ide('maintenance-focus:' + enc(row.id))}" aria-pressed="${row === active}"
      aria-label="${escape(labels.join('，'))}">
      ${signals || marker(role)}<span>${escape(title)}</span><small>${escape(row.id)}</small></button>`;
  };
  const children = parent => nodes.filter(row => row.parentId === parent);
  function overview() {
    const root = nodes.find(row => !row.parentId);
    if (!root) return '';
    const seenTitles = new Set(), duplicateTitles = new Set();
    for (const row of nodes) {
      const title = maintenanceTitle(row);
      if (seenTitles.has(title)) duplicateTitles.add(title);
      seenTitles.add(title);
    }
    const edgeTitle = row => duplicateTitles.has(maintenanceTitle(row)) ?
      maintenanceTitle(row) + '（' + row.id + '）' : maintenanceTitle(row);
    const item = row => ({ id: row.id, title: maintenanceTitle(row), code: row.id,
      action: ide('maintenance-focus:' + enc(row.id)) });
    const branches = children(root.id);
    const heads = branches.slice();
    if (!heads.length || incomingById.get(root.id).length || list(root.dependencies).length) heads.unshift(root);
    const owner = new Map();
    const groups = heads.map(head => {
      const members = [];
      owner.set(head.id, head.id);
      function collect(parent, depth) {
        for (const child of children(parent.id)) {
          owner.set(child.id, head.id);
          members.push({ ...item(child), depth, parentTitle: maintenanceTitle(parent) });
          collect(child, depth + 1);
        }
      }
      if (head !== root) collect(head, 1);
      const note = nodes.length === 1 && !list(head.dependencies).length ? '目录未登记此节点的直接依赖。' : '';
      return { ...item(head), responsibility: head.responsibility, note, members, works: [] };
    });
    const links = new Map();
    for (const provider of nodes) {
      const from = owner.get(provider.id);
      for (const consumer of incomingById.get(provider.id)) {
        const to = owner.get(consumer.id);
        const key = JSON.stringify([from, to]);
        if (!links.has(key)) links.set(key, { from, to, edges: [] });
        links.get(key).edges.push({ from: edgeTitle(provider), to: edgeTitle(consumer),
          action: ide('maintenance-edge:' + enc(consumer.id) + ':' + enc(provider.id)) });
      }
    }
    const rootItem = { ...item(root), responsibility: root.responsibility };
    if (heads.includes(root)) rootItem.action = null;
    return renderArchitectureOverview({ kind: 'maintenance', root: branches.length ? rootItem : null,
      groups, links: [...links.values()], noWorkText: '技术目录未登记节点与进行中工作的对应关系。' });
  }
  const branch = row => {
    const nested = children(row.id);
    return `<li>${treeButton(row, nested.length ? 'group' : 'leaf')}${nested.length ? '<ul>' + nested.map(branch).join('') + '</ul>' : ''}</li>`;
  };
  const documentAction = !node || openDocument ? '' : typeof ui.ctx.readMaintenanceDocument === 'function'
    ? homeButton('阅读节点文档', 'maintenance-document:' + enc(node.id))
    : '<small>当前宿主未提供文档读取。</small>';
  const detail = node && `<div class="desk-maintenance-focus" aria-labelledby="maintenance-focus-title">
    <header class="desk-diagram-caption">
      <h3 id="maintenance-focus-title" tabindex="-1" data-maintenance-focus-title aria-label="${escape(maintenanceTitle(node))}的直接依赖">直接依赖</h3>
      ${incoming.length || dependsOn.size ? '<small>箭头指向被依赖的节点，选择连线可查依据</small>' : ''}
    </header>
    ${dependencyDiagram(node, incoming, nodes.filter(row => dependsOn.has(row.id)))}
    <div class="desk-maintenance-inspect">
      <span><code>${escape(node.id)}</code>${node.documentVersion ? ` · 文档版本 ${escape(node.documentVersion)}` : ''}</span>
      <div class="desk-maintenance-focus-actions">${documentAction}${homeButton('定位到目录', 'maintenance-locate:' + enc(node.id))}</div>
    </div>
  </div>`;
  const reader = openDocument && moduleDocument(architecture, node, selected);
  return `<section class="desk-maintenance${active ? ' has-focus' : ''}" aria-label="维护架构">
    <header><h2 tabindex="-1" data-maintenance-title>维护架构</h2><small>${nodes.length} 个技术节点 · ${nodes.reduce((count, row) => count + list(row.dependencies).length, 0)} 条直接依赖 · 目录版本 ${escape(version)}</small>
      ${active ? homeButton('返回架构总览', 'maintenance-overview') : ''}</header>
    ${active ? hierarchyDiagram(nodes, active) + detail : overview()}
    ${reader || ''}
    <details class="desk-maintenance-directory" data-maintenance-directory data-studio-focus-disclosure>
    <summary>完整技术目录 <small>${nodes.length}</small></summary>
    <nav aria-label="架构节点">
      <p class="desk-maintenance-legend"><span>导航层级</span><span>${marker('consumes')}依赖它</span><span>${marker('requires')}它所依赖</span></p>
      ${nodes.filter(row => !row.parentId).map(root =>
      `<div class="desk-maintenance-root">${treeButton(root, 'root')}</div><ul class="desk-maintenance-tree">${children(root.id).map(branch).join('')}</ul>`
    ).join('')}</nav></details>
  </section>`;
}

function homeDiscussion(ui, showEntry) {
  const panel = ui.homeProjectDiscussion?.() || '';
  const entry = !showEntry ? '' : ui.canDiscussProject
    ? `<button type="button" class="btn primary" data-action="${ide('workspace-discussion')}">打开项目对话</button>`
    : '<p class="desk-home-quiet">当前连接暂不能打开项目对话。</p>';
  return `<section data-home-project-discussion aria-label="项目对话">${panel || entry}</section>`;
}

function firstProjectSheet(intake, saved, plateOptions, ui, maintenance) {
  const projectName = cleanBusinessTitle(ui.identity?.() ?? ui.ctx.hostProject?.name, '当前项目');
  const note = typeof saved?.text === 'string' ? saved.text.trim() : '';
  const proposal = renderActivationProposal(ui, 'intake');
  const structure = Array.isArray(ui.data.projection()?.businessModules) ? '项目手记尚未形成已发布的模块架构。' : '尚未读到这个项目的模块目录。';
  const material = intake && (ui.canDiscussProject || saved)
    ? `<details class="desk-workspace-material" data-studio-focus-disclosure><summary>${saved ? '原始材料与补充' : '先写项目手记'}</summary>
        <div class="desk-home-intake">${intake}</div></details>` : intake;
  return `<div class="ide-surface desk-canvas desk-registered-home" data-surface="home" data-home-lens="intake">
    <header class="desk-workspace-intro" data-component="WorkStageHeader" data-ide-scroll="project-targets">
      <div class="desk-workspace-title"><p class="desk-workspace-location">项目工作区</p><h1 data-ide-title tabindex="-1">${escape(projectName)}</h1>
        ${note ? `<p class="desk-workspace-note"><span>你的原话</span>${escape(truncate(note, 180))}</p>` :
          `<p>${saved ? '已保存项目材料。' : '这个项目想解决什么问题？'}</p>`}</div>
      <aside class="desk-workspace-state" data-activation-card><strong>${proposal ? '待你审阅' : '尚未发布需求'}</strong>
        ${proposal || `<p data-architecture-empty>${structure}</p>`}</aside>
    </header>
    ${ui.renderProjectImport?.() || ''}
    ${ui.renderProjectImportAnalysis?.() || ''}
    ${homeDiscussion(ui, true)}
    ${saved ? renderGovernanceHud(ui, null) : ''}
    ${maintenance}
    <div class="desk-workspace-secondary">${material || ''}
      ${workspaceFiles(ui)}${firstSheetProjectSwitch(ui)}
      ${plateOptions.plate !== 'minimal' ? `<details><summary>首页插图</summary><figure class="desk-workspace-plate desk-first-plate" data-plate-kind="${plateOptions.plate}" aria-hidden="true">${renderFirstSheetPlate(plateOptions)}</figure></details>` : ''}
    </div>
  </div>`;
}

function workspaceWorkList(ui) {
  const { data } = ui;
  const facts = data.projection();
  const open = data.works().filter(work => work.disposition === 'open');
  const limited = kind => facts.coverage?.truncated === true || list(facts.coverage?.truncated).includes(kind);
  const incomplete = !Array.isArray(facts.works) || limited('project_work') || limited('works');
  const bindingsComplete = !limited('project_work_native_binding') && !limited('boundSessions');
  const stale = data.readState().stale;
  const moduleIndex = data.moduleIndex();
  const previous = ui.personal?.get?.().homeLastWork;
  const leading = previous && open.find(work => work.id === previous.workId);
  const visible = (leading ? [leading, ...open.filter(work => work !== leading)] : open).slice(0, 5);
  const sessions = new Map(data.sessionIndex().map(session => [session.sessionId, session]));
  const row = work => {
    const module = moduleIndex.byId.get(work.moduleId);
    const bindings = stale ? [] : [...new Set(list(work.boundSessions).map(binding => binding?.sessionId)
      .filter(id => typeof id === 'string' && id))];
    const conversationLink = (label, id) => progressLink(label, ide('open-conversation:' + enc(id)), '',
      {sessionId:id, workId:work.id, moduleId:work.moduleId || ''});
    let continuation = '';
    if (bindings.length === 1 && bindingsComplete) continuation = conversationLink('继续对话', bindings[0]);
    else if (bindings.length) {
      const titles = bindings.map(id => cleanBusinessTitle(ui.personal?.label?.(id) || sessions.get(id)?.title, '工作对话'));
      const choices = bindings.map((id, index) => {
        const duplicate = titles.indexOf(titles[index]) !== titles.lastIndexOf(titles[index]);
        const suffix = bindings.some(other => other !== id && other.endsWith(id.slice(-8))) ? id : id.slice(-8);
        return conversationLink(duplicate ? titles[index] + ' · ' + suffix : titles[index], id);
      });
      continuation = `<details><summary>${bindingsComplete ? '选择工作对话' : '已读取的工作对话'}（${bindings.length}）</summary>${choices.join('')}</details>`;
    } else if (Array.isArray(work.boundSessions) && !work.boundSessions.length && bindingsComplete &&
        ui.ctx.canCreateConversation && ui.ctx.inlineStudioAction && homeActionWritable(ui, 'reserve-work-conversation') &&
        exactRef(work.ref, facts.projectId, 'project_work') && work.ref.object_id === work.id) {
      continuation = homeButton('新建工作对话', 'studio:conversation-new:' + enc(work.id));
    }
    return `<li data-home-work-id="${escape(work.id)}"><div><button type="button" class="desk-workspace-work-title" data-action="${ide('open-work-details:' + enc(work.id))}">${escape(cleanBusinessTitle(work.title || work.goal, '未命名工作'))}</button>
      ${module ? homeButton(escape(modulePathText(module, moduleIndex.byId)), 'open-module:' + enc(module.id)) :
        `<small>${work.moduleId ? '归属模块待核对' : '未归属模块'}</small>`}</div>${continuation}</li>`;
  };
  const more = open.length > visible.length || incomplete ? progressLink('查看项目工作', ide('open-module-execution:')) : '';
  return `<section class="desk-workspace-works" aria-label="进行中的工作"><header><h2>进行中的工作</h2>${more}</header>
    ${visible.length ? `<ul>${visible.map(row).join('')}</ul>` :
      `<p>${incomplete || data.readState().stale ? '当前读取范围内未见进行中的工作。' : '还没有进行中的工作。'}</p>
        ${homeActionWritable(ui, 'create-work') ? homeButton('新建工作', 'start-work:') : ''}`}
  </section>`;
}

export function renderHome(ui) {
  const { data } = ui;
  const read = data.readState();
  if (read.forbidden) return unavailableState('项目访问需要重新核对', {
    reason: '项目授权已变化。',
    action: actionButton('重新读取', 'ide:refresh', { kind: 'secondary' }),
  });
  if (!data.projection()) {
    if (read.loading) {
      return loadingState(read.status === 'catalog-loading' ? '正在核对宿主项目目录…' : '正在读取项目目标与模块目录…',
        { entry: true });
    }
    if (read.status === 'catalog-empty' || read.status === 'catalog-selection') {
      const selection = read.status === 'catalog-selection';
      return emptyState(selection ? '选择要打开的项目' : '还没有已连接的项目', {
        hint: selection ? '' : '在宿主中连接项目后，回到工作台重新读取。',
        action: selection ? button('打开已有项目', 'project-picker', { kind: 'solid' })
          : actionButton('重新读取', 'ide:refresh', { kind: 'solid' }),
        kind: 'project-start',
      });
    }
    return (ui.renderProjectImport?.() || '') + unavailableState(read.status === 'catalog-failed' ? '宿主项目目录暂不可读' : '项目工作区暂不可读', {
      reason: read.reason,
      action: actionButton('重新读取', 'ide:refresh', { kind: 'secondary' }),
    });
  }
  const requirement = data.requirement();
  const writable = action => homeActionWritable(ui, action);
  const canPublish = writable('publish-basis');
  const discussionInToolbar = ui.state.surface === 'overview' && requirement;
  const canIntake = writable('save-basis-intake');
  const projection = data.projection();
  const architecture = maintenanceArchitecture(data);
  const registered = architecture?.schema === 'project-architecture/1';
  const materials = registered ? registeredProjectMaterials(ui, architecture) : null;
  if (materials?.detail) {
    return `<div class="ide-surface desk-canvas desk-project-canvas desk-material-page" data-surface="home">
      ${materials.html}
      ${homeDiscussion(ui, false)}
    </div>`;
  }
  const maintenance = registered ? '' : renderMaintenanceArchitecture(ui, architecture);
  const firstSheet = !registered && !hasPortableBinding(projection.portableProject) && !requirement && !read.stale &&
    !data.moduleIndex().rows.length && !data.works().length &&
    (!projection.requirementDraft || activationDraft(projection)) && !data.moduleIndex().truncated && !list(projection.coverage?.truncated).length &&
    projection.coverage?.truncated !== true;
  const manualFirstSheet = firstSheet && (Boolean(projection.intake) || !ui.canDiscussProject);
  const intake = !requirement ? ui.ctx.renderHomeIntake?.(manualFirstSheet) ?? '' : '';
  if (firstSheet) {
    const options = personalPlateOptions(ui.personal?.get?.(), ui.ctx.shell?.ownerDocument?.defaultView);
    if (intake || projection.intake || ui.canDiscussProject) {
      return firstProjectSheet(intake, projection.intake, options, ui, maintenance);
    }
    if (!canIntake && !projection.intake) return firstProjectSheet(`
      <p class="desk-first-hint">当前连接为只读。可以查看连接权限，或打开有写入权限的项目。</p>
      <div class="desk-empty-connection">${progressLink('查看项目连接与权限', 'navigate:capabilities')}</div>`, false, options, ui, maintenance);
  }
  const emptyConnection = !requirement && !intake && !canIntake;
  const product = ui.personal?.get?.().homeMapView === 'modules' ? null : productProgressState(ui);
  const showProduct = homeMapShowsProduct(ui, product);
  const actions = [
    read.stale && homeButton('重新读取', 'refresh'),
    (!intake && canIntake || requirement?.ref && (canPublish || writable('save-business-module'))) && `<details class="desk-home-permission">
      <summary>手动编辑</summary>${!intake && canIntake ? homeButton('保存需求材料', 'studio:intake') : ''}
      ${requirement?.ref && canPublish ? homeButton('手动修订需求', 'studio:basis') : ''}
      ${requirement?.ref && writable('save-business-module') ? homeButton('手动添加模块', 'studio:edit-module:') : ''}</details>`,
    requirement && !canPublish && !canIntake && '<details class="desk-home-permission"><summary>需求只读</summary><p>当前连接可查看需求。修订时请切换到有写入权限的项目连接。</p></details>',
  ].filter(Boolean).join('');
  return `<div class="ide-surface desk-canvas desk-project-canvas${maintenance ? '' : ' desk-business-workspace'}" data-surface="home" data-home-lens="${showProduct ? 'product' : 'modules'}">
    <div class="desk-stage">
      <section class="desk-targets" aria-label="项目总体需求" data-ide-scroll="project-targets" data-component="WorkStageHeader" ${requirement?.ref ? `data-canvas-requirement="${escape(requirement.ref.object_id)}"` : ''}>
        ${renderHomeBrief(ui, requirement, showProduct, intake, actions)}
        ${renderActivationProposal(ui, 'home')}
        ${ui.renderProjectImportAnalysis?.() || ''}
        ${homeDiscussion(ui, !discussionInToolbar)}
        ${primaryAttention(ui)}
        <button type="button" class="desk-narrow-attention" data-action="${ide('home-attention')}" aria-controls="desk-home-attention">
          查看待你关注 <span aria-hidden="true">↓</span>
        </button>
        ${emptyConnection ? `<div class="desk-empty-connection">${progressLink('查看项目连接与权限', 'navigate:capabilities')}
          ${ui.ctx.showHostProjectConnection ? progressLink('管理宿主项目连接', ide('host-connection')) : ''}</div>` : ''}
        ${splitPreview(data)}
      </section>
      ${materials?.html || ''}
      ${maintenance}
      ${!architecture || data.moduleIndex().rows.length || showProduct && (!registered || data.works().length)
        ? renderProjectGraph(ui, product) : ''}
      ${maintenance ? '' : workspaceWorkList(ui)}
      ${ui.renderProjectImport?.() || ''}
    </div>
    <aside class="desk-collaboration" aria-label="待关注与项目管理" data-ide-scroll="project-collaboration">
      ${renderProjectProgress(ui, requirement, read, architecture)}
      ${renderModuleFocus(ui)}
      ${renderProjectConnection(ui)}
      ${renderGovernanceHud(ui, null)}
    </aside>
  </div>`;
}

function renderModuleFocus(ui) {
  const { data } = ui;
  const index = data.moduleIndex();
  const modules = index.rows.filter(module => !module.archived).map(module => {
    const works = data.worksOfModule(module.id).filter(work => work.disposition === 'open').map(work => data.workOutcome(work));
    const changed = works.find(outcome => outcome.version.changed && !selectVersionImpact(data, outcome.work)?.decision);
    const review = works.find(outcome => outcome.formal?.phase === 'approval_pending' || outcome.reviewable);
    const priority = changed ? 0 : review ? 1 : 2;
    return { module, works, changed, review, priority };
  }).filter(item => item.works.length).sort((left, right) => left.priority - right.priority);
  return `<section class="desk-focus" id="desk-home-attention" aria-labelledby="desk-home-attention-title">
    <h2 id="desk-home-attention-title" tabindex="-1" data-home-attention-title>待你关注</h2>
    ${modules.length ? `<ul>${modules.map(({ module, works, changed, review, priority }) => {
      const path = modulePath(module, index.byId).slice(0, -1).map(row => cleanBusinessTitle(row.name, '上级模块')).join(' › ');
      const target = (changed || review)?.work;
      const action = changed ? ide('open-work-diff:' + enc(changed.work.id)) :
        review ? ide('open-work-details:' + enc(review.work.id)) : ide('open-module:' + enc(module.id));
      const status = ['有版本变更待处理', '有记录待审阅', '有开放工作'][priority];
      return `<li><button class="desk-locate-button" type="button" data-action="${action}" data-attention="${priority}"
        ${target ? `data-module-id="${escape(module.id)}" data-work-id="${escape(target.id)}"` : ''}>
        <span><strong>${escape(cleanBusinessTitle(module.name, '未命名模块'))}</strong>
          ${path ? `<small>${escape(path)}</small>` : ''}</span>
        <span><small>${signalLabel(status, priority === 2 ? 'active' : 'pending')}</small><small>${target ? escape(cleanBusinessTitle(target.title || target.goal, '查看工作')) : works.length + ' 项工作'} <span aria-hidden="true">→</span></small></span>
      </button></li>`;
    }).join('')}</ul>` : '<p class="desk-home-quiet">已读取范围内暂无需关注的模块。</p>'}
  </section>`;
}
