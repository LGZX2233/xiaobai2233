import { createProjectDocuments } from './project-documents.js';
import { workLearningEvidence } from './cognitive-views.js';
import { workIssueEvidence } from './project-issues.js';
import { packageTrial, renderPackageTrial } from './project-package-trial.js';
import { candidateReviewTitle, qualifiedModuleNames, renderCandidateComparison, renderCandidateReview, renderExecutionBranches, renderExecutionResults,
  executionCheckHeadline, renderExecutionCheck, renderFormalTask, renderWorkFlow, selectExecutionScope } from './project-execution.js';
import { applyModuleComparisonWidth, renderModuleBasis, renderModuleDirectory, renderModuleHierarchy, renderModuleOverview, renderModuleRelationMap,
  renderModuleWorkDirectory, renderModuleWorkList, renderModuleWorkspace } from './project-module-directory.js';
import { renderProjectRelations } from './project-relations-view.js';
import { renderProjectBrief } from './project-brief.js';
import { deferModuleProposal, moduleProposalChoices, moduleProposalInput, moduleProposalWrites,
  proposalContextModules, proposalMatchesDraft, proposalModuleScope, proposalSourceOption } from './module-ide/module-proposals.js';
import { pendingHostTodo, pendingWorkResultOptions, publishedWorkPlan, workPlanSelect, workProofConclusions,
  workProofCriteria } from './module-ide/format.js';
import { parseProductDeclaration } from './module-ide/product-declaration.js';
import { activationDraft, activationReviewButton } from './module-ide/activation.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const list = value => Array.isArray(value) ? value : [];
const encode = value => encodeURIComponent(value);
const button = (label, action, style = 'btn', accessibleName) =>
  `<button type="button" class="${style}" data-action="${escape(action)}"${accessibleName ? ` aria-label="${escape(accessibleName)}"` : ''}>${escape(label)}</button>`;
const studioButton = (label, action, style, accessibleName) => button(label, 'project-studio:' + action, style, accessibleName);
const empty = message => `<p class="studio-caption">${escape(message)}</p>`;
const heading = (title, details = '', actions = '') => `<header class="project-workbench-heading studio-page-head"><div>
  <h1 tabindex="-1">${escape(title)}</h1>${details ? `<p>${escape(details)}</p>` : ''}</div>${actions ? `<div class="studio-panel-actions">${actions}</div>` : ''}</header>`;
const section = (title, content, action = '') => `<section class="studio-section"><header class="studio-section-heading"><h2>${escape(title)}</h2>${action}</header>${content}</section>`;
const refText = ref => ref ? `<code title="${escape(ref.digest)}">${escape(ref.revision_id)}</code>` : '待核对';
const status = (label, tone = '') => `<span class="studio-state" data-tone="${tone}">${escape(label)}</span>`;
const sourceState = { completed: '回合已结束', aborted: '已停止', blocked: '受阻', interrupted: '已中断', error: '报错', 'max-tokens': '达到长度上限' };
const workState = { open: '安排开放', completed: '安排已结束', abandoned: '已放弃' };
const combinationStates = {
  candidate: '候选', adopted: '当前采用', historical_adoption: '历史采用', stale_base: '采用基线已有变化', stale_source: '来源版本已有变化',
};
const combinationQualification = { ready: '已记录独立核验', unknown: '核验证据待补充', blocked: '有阻断项' };
const MODULE_TABS = [['overview', '概览'], ['work', '工作'], ['conversations', '对话'], ['documents', '文档'], ['versions', '版本']];
const GROUP_TABS = [['work', '工作'], ['overview', '架构'], ['conversations', '对话'], ['documents', '依据'], ['versions', '版本']];
const GROUP_DIRECTORIES = ['works', 'participations', 'work-sessions', 'work-context'];
const WORK_TABS = [['overview', '总览'], ['collaboration', '协作'], ['results', '成果']];
const workTab = tab => tab === 'records' || WORK_TABS.some(([id]) => id === tab);
const executionTitles = {
  formal: '正式任务', branches: '批次与分支', branch: '分支', attempt: '执行尝试',
  comparison: '比较候选', review: '审阅候选', check: '检查证据', trial: '试选组合',
};
const exactRef = (ref, projectId) => Boolean(ref && projectId) && ref.project_id === projectId && ['object_type', 'object_id', 'revision_id', 'digest']
  .every(field => typeof ref[field] === 'string' && ref[field].length > 0);
const sameExactRef = (left, right) => Boolean(left && right &&
  ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'].every(field => left[field] === right[field]));
const formalPhase = {
  draft: '正式任务草案', designing: '设计中', dispatch_ready: '等待派发', executing: '执行中',
  verifying: '核验中', delivery_ready: '等待交付申请', approval_pending: '等待审阅',
  delivering: '交付中', closed: '正式任务已关闭',
};
const formalWrites = ['prepare-formal-work', 'discard-formal-preparation', 'create-formal-root', 'end-work'];
const PATCH_MODULE = 'patch-business-module';
const MODULE_CONTEXT = 'module-context';
const SESSION_INTENT = 'work-session-intent';
const RESERVE_SESSION = 'reserve-work-conversation';
const CLAIM_SESSION = 'claim-work-conversation';
const CANCEL_SESSION = 'cancel-work-conversation';
const RECORD_SESSION = 'record-work-conversation-native';
const BIND_SESSION = 'bind-work-conversation';
const branchDecisionActions = new Set(['adopt-work-branch', 'retry-work-branch']);
const intentActions = new Set([RESERVE_SESSION, CLAIM_SESSION, CANCEL_SESSION, RECORD_SESSION, BIND_SESSION]);
const sessionIntentPhases = new Set(['reserved', 'dispatched', 'unknown', 'native_known', 'bound', 'cancelled']);
const intentStorageFallback = new Map();
const OBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const watermarkPattern = /^[0-9]{1,19}$/;
const countCharacters = value => Array.from(value).length;
const commitWatermark = result => {
  const seq = (result?.receipt ?? result)?.commit_seq;
  return (typeof seq === 'string' || Number.isSafeInteger(seq)) && watermarkPattern.test(String(seq))
    ? String(seq) : undefined;
};
const descriptions = {
  'publish-basis': '发布项目说明', 'create-work': '保存工作', 'attach-work-source': '关联回合',
  'confirm-work-result': '确认成果', 'end-work': '结束安排',
  'save-basis-intake': '保存整理材料',
  'save-business-module': '保存模块说明',
  [PATCH_MODULE]: '保存模块修改',
  'save-project-document': '保存文档',
  'rebase-business-module': '采用项目现行需求',
  'decide-business-impact': '记录影响处置',
  'prepare-formal-work': '准备受管工作',
  'discard-formal-preparation': '放弃准备',
  'create-formal-root': '建立正式任务草案',
  [RESERVE_SESSION]: '预留工作对话',
  [CLAIM_SESSION]: '派发新对话',
  [CANCEL_SESSION]: '取消建会预留',
  [RECORD_SESSION]: '记录原生对话',
  [BIND_SESSION]: '绑定新对话',
  'save-basis-draft': '保存项目草案',
  'seal-combination-package': '封为模块候选',
  'propose-combination': '提出组合候选',
  'adopt-work-branch': '采用方案',
  'retry-work-branch': '打回重试',
};
const impactChoice = { 'continue-pinned': '按固定版本继续', 'needs-review': '需要复核',
  'prepare-recheck': '准备复验', 'prepare-attempt': '准备新尝试' };
const workCoverageKeys = ['works', 'project_work', 'project_work_source', 'project_outcome_review', 'project_work_native_binding'];

function rows(content) {
  return `<ul class="studio-fact-list">${content}</ul>`;
}

function row(title, detail = '', actions = '', meta = '', anchor = '') {
  return `<li${anchor ? ` id="${escape(anchor)}" tabindex="-1"` : ''}><div class="studio-fact-copy"><strong>${escape(title)}</strong>${detail ? `<p>${escape(detail)}</p>` : ''}${meta}</div>
    ${actions ? `<div class="studio-row-actions">${actions}</div>` : ''}</li>`;
}

function textList(values) {
  return `<ul class="studio-text-list">${values.map(value => `<li>${escape(value)}</li>`).join('')}</ul>`;
}

function moduleLabels(modules) {
  const counts = new Map();
  for (const module of modules) counts.set(module.name, (counts.get(module.name) ?? 0) + 1);
  const byId = new Map(modules.map(module => [module.id, module]));
  return module => {
    if (counts.get(module.name) < 2) return module.name;
    const path = [module.name];
    const seen = new Set([module.id]);
    let parent = byId.get(module.parentId);
    while (parent && !seen.has(parent.id)) {
      path.unshift(parent.name);
      seen.add(parent.id);
      parent = byId.get(parent.parentId);
    }
    return path.join(' / ');
  };
}

function exact(ref) {
  if (!ref) return empty('精确来源未提供。');
  return `<dl class="studio-exact"><div><dt>对象</dt><dd>${escape(ref.object_id)}</dd></div>
    <div><dt>版本</dt><dd>${refText(ref)}</dd></div><div><dt>摘要</dt><dd><code>${escape(ref.digest)}</code></dd></div></dl>`;
}

function handoffRequirements(work, projectId) {
  const published = ref => exactRef(ref, projectId) && ref.object_type === 'business_requirement' &&
    ref.object_id === 'overview' && /^[0-9a-f]{64}$/.test(ref.digest);
  const fixed = work.documentRefs?.projectRequirementRef;
  const created = work.basisRef;
  const requirements = [];
  if (published(fixed)) requirements.push({ label: '工作固定的项目需求', ref: fixed });
  if (published(created) && !sameExactRef(created, fixed)) {
    requirements.push({ label: '创建工作时的项目需求', ref: created });
  }
  return requirements;
}

function materialExcerpt(text, limit = 72) {
  const characters = Array.from(String(text ?? '').trim().replace(/\s+/gu, ' '));
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : characters.join('');
}

const sourceTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });

function intakeSourceCaption(item) {
  const time = Number.isFinite(item.endedAt) ? new Date(item.endedAt) : null;
  return [
    time && Number.isFinite(time.getTime()) ? sourceTime.format(time) : '',
    sourceState[item.hostState] ?? '终态待核对',
    Number.isSafeInteger(item.turn) ? `第 ${item.turn} 回合` : '',
    Number.isSafeInteger(item.endSeq) ? `#${item.endSeq}` : '',
  ].filter(Boolean).join(' · ');
}

function intakeSourcePreview(item) {
  if (!item) return '';
  const excerpt = materialExcerpt(item.request?.text, 176);
  const files = list(item.artifacts).length;
  const evidence = [
    Number.isSafeInteger(item.textSeq) ? '有文字回复记录' : '',
    files ? `${files} 条文件记录` : '',
  ].filter(Boolean).join(' · ');
  return `<p class="studio-caption">${escape(intakeSourceCaption(item))}</p>
    <p>${excerpt ? `<strong>请求摘录</strong> ${escape(excerpt)}` : '请求内容当前不可读。'}</p>
    ${evidence ? `<p class="studio-caption">${escape(evidence)}</p>` : ''}`;
}

function tabs(items, current, scope) {
  return `<div class="studio-tabs" role="tablist" aria-label="${scope === 'module' ? '模块' : '工作'}视图">${items.map(([id, label]) =>
    `<button type="button" role="tab" id="studio-tab-${id}" data-action="project-studio:tab:${id}" aria-controls="studio-tab-panel" aria-selected="${id === current}" tabindex="${id === current ? 0 : -1}">${label}</button>`).join('')}</div>`;
}

export function createProjectStudio({ read, results, readSources, readRecord, readDirectory, attention, identity, activity, run, reload, navigate, render, dialog,
  closeDialog, notify, focus, openSession, createConversation, openBoundConversation, activeConversationId,
  showConversation, openFile, viewCollaboration, readLearning, openFormalTask, recoverOperations, readFormalWorkflow,
  isWriteScopeCurrent, canDiscussProject, discussProject, reviewNativeDraft }) {
  let route = null;
  let auxiliary = null;
  let start = null;
  let firstWorkModuleId = null;
  let briefSelection = { workId: null, sessions: false, sessionPages: 0, participants: false };
  let briefChoicesOpen = false;
  let briefScopeOpen = false;
  const briefOpenSources = new Set();
  let basis = null;
  let intake = null;
  let candidateChanges = null;
  let candidateEdit = null;
  let candidateConflict = null;
  let lastEndedWork = null;
  let creatingConversation = null;
  let planningSession = null;
  const recentBindings = new Map();
  let compare = [];
  let comparisonScope = '';
  let moduleFilter = '';
  let pageIndex = 0;
  let archivedModules = false;
  let directoryScope = '';
  let directoryDenied = false;
  const directoryReads = new Map();
  const groupNotes = new Map();
  let pendingNoteFocus = null;
  let outcomeModule = '';
  let pending = null;
  let feedback = '';
  let feedbackIsSuccess = false;
  let alive = true;
  const unresolved = new Map();
  let operationInventory = { scope: '', state: 'idle' };
  let executionRead = null;
  const executionLinks = new Map();

  function projection() {
    const snapshot = read();
    const data = snapshot.data?.projectContinuity;
    if (data?.schema !== 'project-continuity/1') return null;
    return data.asOf === snapshot.data.asOf && data.projectId && data.storeId ? data : null;
  }

  function directorySnapshot() {
    const data = projection();
    const scope = data ? JSON.stringify([data.projectId, data.storeId]) : '';
    if (scope !== directoryScope) {
      directoryScope = scope;
      directoryDenied = false;
      directoryReads.clear();
      groupNotes.clear();
      pendingNoteFocus = null;
    }
    return data;
  }

  function directoryPage(input, retry = false, pinnedWatermark) {
    const data = directorySnapshot();
    if (!readDirectory || !data || !watermarkPattern.test(String(data.asOf))) return null;
    const asOf = pinnedWatermark ?? String(data.asOf);
    const key = JSON.stringify([asOf, input]);
    if (directoryDenied && !retry) return { status: 'denied', items: [] };
    const previous = directoryReads.get(key);
    if (read().workspaceRead?.stale || read().workspaceRead?.status !== 'available') return previous ?? null;
    if (previous && (!retry || previous.status === 'loading')) return previous;
    if (directoryReads.size >= 160 && !GROUP_DIRECTORIES.includes(input.kind)) {
      const oldest = [...directoryReads].find(([, entry]) => entry.status !== 'loading' && !GROUP_DIRECTORIES.includes(entry.kind));
      if (oldest) directoryReads.delete(oldest[0]);
    }
    const scope = directoryScope;
    const entry = { status: 'loading', items: [], kind: input.kind };
    directoryReads.set(key, entry);
    function active() {
      directorySnapshot();
      return alive && scope === directoryScope && entry === directoryReads.get(key) &&
        read().workspaceRead?.status === 'available' && !read().workspaceRead?.stale;
    }
    entry.pending = Promise.resolve().then(() => readDirectory({ ...input, as_of_seq: asOf })).then(result => {
      if (!active()) {
        if (directoryReads.get(key) === entry) directoryReads.delete(key);
        return;
      }
      if (result?.schema !== 'project-directory/1' || result.projectId !== data.projectId ||
          result.storeId !== data.storeId || result.asOf !== asOf || result.kind !== input.kind ||
          !Array.isArray(result.items) || (input.kind === 'relations' &&
            (result.source?.id !== input.moduleId || result.direction !== input.direction)) ||
          (input.kind === 'works' && input.moduleId && result.moduleId !== input.moduleId) ||
          (input.kind === 'participations' && result.source?.id !== input.moduleId) ||
          (input.kind === MODULE_CONTEXT && !validModuleContext(result, input.moduleId, data.projectId)) ||
          (input.kind === SESSION_INTENT && !validSessionIntent(result, input, data.projectId)) ||
          (['work-sessions', 'work-context'].includes(input.kind) && (result.workId !== input.workId ||
            result.workRef?.object_id !== input.workId || result.workRef?.object_type !== 'project_work' ||
            !exactRef(result.workRef, data.projectId)))) {
        Object.assign(entry, { status: 'error', error: '目录来源或水位无法核对。' });
      } else {
        directoryDenied = false;
        Object.assign(entry, result, { status: 'available' });
      }
      render();
    }, error => {
      if (!active()) {
        if (directoryReads.get(key) === entry) directoryReads.delete(key);
        return;
      }
      entry.status = error?.code === 'REFERENCE_NOT_FOUND' ? 'missing' :
        [401, 403].includes(error?.status) || error?.code === 'PROJECT_NOT_BOUND' ? 'denied' :
        error?.status === 404 ? 'unsupported' : 'error';
      if (entry.status === 'denied') {
        directoryReads.clear();
        directoryDenied = true;
        documentUI.close();
        auxiliary = null;
        groupNotes.clear();
        pendingNoteFocus = null;
      }
      entry.error = '项目目录暂不可读，请核对当前项目连接。';
      render();
    });
    return entry;
  }

  function checkedPin(ref, type, id, projectId) {
    return exactRef(ref, projectId) && Object.keys(ref).length === 5 && ref.object_type === type &&
      ref.object_id === id && /^[0-9a-f]{64}$/.test(ref.digest);
  }

  function validModuleContext(result, id, projectId) {
    const module = result.items[0];
    return result.moduleId === id && result.nextCursor === null && result.items.length === 1 && module?.id === id &&
      Boolean(module.ref || module.presentationRef) &&
      (module.ref == null || checkedPin(module.ref, 'business_module', id, projectId)) &&
      (module.presentationRef == null || checkedPin(module.presentationRef, 'business_module_presentation', id, projectId)) &&
      (module.requirementRef == null || checkedPin(module.requirementRef, 'business_requirement', 'overview', projectId)) &&
      Array.isArray(result.parentPath) && result.parentPath.every(parent => OBJECT_ID.test(parent?.id ?? '') &&
        checkedPin(parent.presentationRef, 'business_module_presentation', parent.id, projectId));
  }

  function validSessionIntent(result, input, projectId) {
    const intent = result.items[0];
    return result.workId === input.workId && result.clientIntentId === input.clientIntentId && result.nextCursor === null &&
      result.items.length === 1 && intent?.id === input.clientIntentId && sessionIntentPhases.has(intent.phase) &&
      checkedPin(intent.ref, 'project_work_native_intent', intent.id, projectId) &&
      checkedPin(intent.workRef, 'project_work', input.workId, projectId) &&
      (['native_known', 'bound'].includes(intent.phase) ? typeof intent.sessionId === 'string' && intent.sessionId :
        intent.sessionId == null) &&
      (intent.phase === 'bound' ? checkedPin(intent.bindingRef, 'project_work_native_binding', intent.sessionId, projectId) :
        intent.bindingRef == null);
  }

  function moduleContext(id, asOf, retry = false) {
    if (!OBJECT_ID.test(id ?? '')) return null;
    return directoryPage({ kind: MODULE_CONTEXT, moduleId: id }, retry, asOf);
  }

  function moduleFromContext(page) {
    if (page?.status !== 'available') return null;
    const item = page.items[0];
    return { ...item, name: item.title, parentPath: page.parentPath, coverage: page.coverage, asOf: page.asOf };
  }

  async function readModuleContext(id, asOf, retry = false) {
    const page = moduleContext(id, asOf, retry);
    await page?.pending;
    const data = directorySnapshot();
    if (!alive || page?.projectId !== data?.projectId || page?.storeId !== data?.storeId ||
        (asOf == null && page?.asOf !== String(data?.asOf))) return null;
    return moduleFromContext(page);
  }

  async function readModuleAfterWrite(id, receipt) {
    if (!readDirectory) return currentModule(id);
    const scope = operationScope(projection());
    const asOf = commitWatermark(receipt);
    const updated = asOf && await readModuleContext(id, asOf, true);
    if (!updated || !alive || operationScope(projection()) !== scope) return null;
    if (route?.kind === 'module' && route.id === id) {
      const current = String(projection()?.asOf);
      route.asOf = watermarkPattern.test(current) && BigInt(current) >= BigInt(asOf) ? current : asOf;
    }
    return updated;
  }

  function selectedDirectoryModule(id, pinnedWatermark) {
    const data = directorySnapshot();
    const asOf = pinnedWatermark ?? String(data?.asOf);
    for (const page of directoryReads.values()) {
      if (page.status !== 'available' || page.asOf !== asOf || !['modules', 'relations'].includes(page.kind)) continue;
      const item = page.items.find(item => item.id === id) ?? (page.source?.id === id ? page.source : null);
      if (item?.ref || item?.presentationRef) return item;
    }
    return null;
  }

  function openDirectoryItem(page, id) {
    const data = directorySnapshot();
    const item = page.items.find(row => row.id === id);
    if (!data || !item || page.projectId !== data.projectId || page.storeId !== data.storeId ||
        !['works', 'modules'].includes(page.kind) || !exactRef(item.ref ?? item.presentationRef, data.projectId)) return;
    if (page.kind === 'modules') directoryReads.set(JSON.stringify(['object',page.asOf,id]), { ...page,status:'available' });
    open(page.kind === 'modules' ? 'module' : 'work', id, undefined, undefined, { asOf:page.asOf, workRef:page.kind === 'works' ? item.ref : undefined, label:item.title });
  }

  function moduleListLocation() {
    return { kind: 'directory', filter: moduleFilter, pageIndex, archived: archivedModules,
      ...(route?.kind === 'directory' && route.groupScope ? { asOf: route.asOf, groupScope: route.groupScope } : {}) };
  }

  const currentModule = id => list(projection()?.businessModules).find(item => item.id === id);
  const visibleModules = data => list(data?.businessModules).filter(module => !module.archived);
  function currentWork(id, contextual = false) {
    const data = projection();
    const summary = list(data?.works).find(item => item.id === id);
    if (summary || !data || !contextual && (route?.kind !== 'work' || route.id !== id)) return summary;
    const context = directoryPage({ kind: 'work-context', workId: id });
    if (context?.status !== 'available' || context.items.length !== 1) return null;
    const item = context.items[0];
    if (item.id !== id || !sameExactRef(item.ref, context.workRef)) return null;
    return { ...item, formalBinding: context.formalBinding, directoryContext: context };
  }
  const available = action => {
    const source = read().workspaceRead;
    if (isWriteScopeCurrent?.() === false && !['operation-list', 'operation-status'].includes(action)) return false;
    return Boolean(run && projection()?.capabilities?.[action]?.state === 'available' && source?.status === 'available' && !source.stale);
  };
  const limitation = action => {
    if (isWriteScopeCurrent?.() === false && !['operation-list', 'operation-status'].includes(action)) {
      return '正在切换项目会话，请从已就绪的会话继续。';
    }
    if (read().workspaceRead?.stale) return '读取内容已过期，请先刷新。';
    if (available(action) && recoverOperations && operationInventory.state !== 'ready') return '先核对原操作记录，再继续提交。';
    return projection()?.capabilities?.[action]?.reason || '当前项目连接没有提供这项写入能力。';
  };
  const moduleName = id => currentModule(id)?.name || (id ? '模块暂不可读' : '未归属');
  const currentDraft = data => {
    const draft = data?.requirementDraft;
    return draft?.state === 'draft' && (!draft.intakeRef || draft.intakeRef.digest === data.intake?.ref?.digest) ? draft : null;
  };
  const intakeWasAdopted = data => Boolean(data?.intake?.ref?.digest &&
    data.intake.ref.digest === data.requirement?.intakeRef?.digest);
  const mutationKey = (action, object = '') => [action, object].join('/');
  const canSubmit = (action, object, { intent = false, owner = null } = {}) => available(action) && !pending &&
    (!creatingConversation || creatingConversation === owner) &&
    (intent || ((!recoverOperations || (available('operation-list') && operationInventory.state === 'ready')) &&
      !unresolved.has(mutationKey(action, object))));
  const documentUI = createProjectDocuments({ projection, read, readRecord, activeConversationId, currentModule,
    currentModuleContext: readDirectory ? id => moduleFromContext(moduleContext(id)) : currentModule,
    readModuleContext: readDirectory ? readModuleContext : currentModule, readModuleAfterWrite,
    available, canSubmit, limitation, mutate,
    render, focus, dialog, closeDialog, escape, list, studioButton, button, heading, section, rows, row, exact, notify,
    refText, empty, planLabel, readState });
  const formalLocked = work => formalWrites.some(action => unresolved.has(mutationKey(action, work.id)));
  const activeFormal = work => Boolean(work.formalBinding && work.formalBinding.phase !== 'closed');
  const readyPreparation = work => {
    const preparation = work.formalPreparation;
    return preparation?.state === 'ready' && preparation.ref?.digest &&
      preparation.workRef?.digest === work.ref?.digest && preparation.workRef?.revision_id === work.ref?.revision_id
      ? preparation : null;
  };
  const canSubmitFormal = (action, work) => work.disposition === 'open' && !activeFormal(work) &&
    !formalLocked(work) && canSubmit(action, work.id);

  function workNextStep(work) {
    const data = projection();
    const source = read().workspaceRead;
    const key = encode(work.id);
    const studio = action => 'project-studio:' + action;
    const step = (title, reason, label, action, tone = '') => ({ title, reason, label, action, tone });
    const refresh = (title, reason) => step(title, reason, '重新读取', 'refresh', 'warn');
    const connection = (title, reason) => step(title, reason, '查看连接', 'navigate:capabilities', 'warn');
    const verify = [...unresolved].find(([name, operation]) => !branchDecisionActions.has(operation.action) &&
      (operation.workId === work.id || name === mutationKey(operation.action, work.id))
      && operation.projectId === data?.projectId && operation.storeId === data?.storeId);
    if (verify) {
      const [name, operation] = verify;
      const title = '提交结果待核对';
      const reason = operation.submitted === false
        ? `「${descriptions[operation.action]}」已有登记，尚未交给执行端。`
        : `「${descriptions[operation.action]}」的结果尚未确认。`;
      if (source?.stale) return refresh(title, reason + '请先刷新，再核对同一次提交。');
      if (!available('operation-status')) return connection(title, reason + limitation('operation-status'));
      if (pending) return step(title, reason + '正在等待操作返回。', '', '', 'warn');
      if (operation.submitted === false) return step('操作登记待处理', reason, '查看原登记', studio('focus-operation:' + encode(name)), 'warn');
      return step(title, reason + '可以用原提交记录核对。', '核对这次提交', studio('check:' + encode(name)), 'warn');
    }
    if (source?.stale) return refresh('工作记录已过期', '当前显示上次成功读取的记录，请刷新后核对下一步。');
    if (source?.status !== 'available') return connection('工作记录暂不可读', '请核对项目连接后读取当前工作记录。');

    if (work.disposition === 'completed' || work.disposition === 'abandoned') {
      return step(workState[work.disposition], '仍可回看保存的成果、来源和固定依据。',
        '查看工作记录', studio('tab:records'), 'good');
    }
    if (work.disposition !== 'open') return refresh('工作状态待核对', '当前记录未提供可识别的工作状态。');
    if (activeFormal(work)) {
      const { phase, taskRef } = work.formalBinding;
      const title = formalPhase[phase] ?? '正式任务阶段待核对';
      const reason = phase === 'draft' ? '已建立草案，等待确认正式需求与设计。' :
        formalPhase[phase] ? '从正式任务核对当前阶段和待办。' : '已记录任务绑定，当前阶段暂不可读。';
      if (phase === 'approval_pending' && taskRef && (openFormalTask || readFormalWorkflow)) {
        return step(title, '当前候选等待受信审阅。可查阅正式任务中的流程与依据。', '查看等待原因', studio('open-formal:' + key), 'warn');
      }
      return taskRef && (openFormalTask || readFormalWorkflow)
        ? step(title, reason, phase === 'draft' ? '查看正式草案' : '打开正式任务', studio('open-formal:' + key))
        : step(title, reason + '可在协作页查看已读取的绑定依据。', '查看协作', studio('tab:collaboration'));
    }
    const preparation = readyPreparation(work);
    if (preparation || work.formalPreparation?.state === 'ready') {
      const permitted = available(preparation ? 'create-formal-root' : 'prepare-formal-work');
      const reason = preparation ? '核对这次准备的固定依据，再决定是否建立正式任务草案。' :
        '工作版本已变化，请先核对现行版本和原准备。';
      return step(preparation ? '协作准备已保存' : '原准备需复核',
        permitted ? reason : reason + limitation(preparation ? 'create-formal-root' : 'prepare-formal-work'),
        '查看协作准备', studio('tab:collaboration'), permitted ? '' : 'warn');
    }

    const truncated = data?.coverage?.truncated;
    const partial = field => truncated === true || list(truncated).includes(field);
    const sources = list(work.sources);
    const outcomes = list(work.outcomes);
    const reviewable = sources.some(item => pendingWorkResultOptions(work, item).length);
    if (reviewable && !partial('project_outcome_review')) {
      return available('confirm-work-result')
        ? step('有成果可核对', '已读取完成回合中的文字或文件，可以选择要确认的成果。', '核对成果', studio('tab:results'))
        : step('有成果可核对', limitation('confirm-work-result'), '查看成果与来源', studio('tab:results'), 'warn');
    }
    if (workCoverageKeys.some(partial)) {
      return { ...step('工作依据只读取到一部分', '当前范围可能缺少回合、绑定或成果确认，请先查看已读取的记录。',
        '查看已读记录', studio('tab:records'), 'warn'), projectCoverage: true };
    }

    const bound = list(work.boundSessions).filter(item => item.sessionId);
    const session = bound.find(item => item.sessionId === activeConversationId && showConversation) ??
      (openBoundConversation ? bound[0] : null);
    if (!sources.length && bound.length) {
      const title = '已绑定对话，尚无关联回合';
      return session ? step(title, '可回到已绑定的原生对话继续工作。', '打开已绑定对话',
        studio('open-bound:' + key + ':' + encode(session.sessionId))) :
        step(title, '当前连接无法打开已绑定的会话，可以查看或复制交接。', '打开工作交接', studio('handoff:' + key), 'warn');
    }
    if (outcomes.length) return step('成果已确认', '可以回看已确认的成果和依据。',
      '查看成果', studio('tab:results'), 'good');
    if (sources.length) return step('已有工作来源', '可核对已关联的回合和固定依据。',
      '查看工作记录', studio('tab:records'));
    const canOpen = Boolean(showConversation || (createConversation && openBoundConversation && available('bind-work-conversation')));
    return canOpen ? step('工作已保存', '可打开交接，再到原生对话继续。', '打开工作交接', studio('handoff:' + key)) :
      step('工作已保存', '可查看和复制当前工作交接。', '打开工作交接', studio('handoff:' + key));
  }

  function readState(data, noun = '项目记录') {
    const source = read().workspaceRead;
    if (data) {
      const stale = source?.stale ? `<p class="studio-source-notice">显示上一次成功读取的${escape(noun)}。${button('重新读取', 'refresh', 'text-button')}</p>` : '';
      const partial = data.coverage?.truncated === true || list(data.coverage?.truncated).length;
      return stale + (partial ? `<p class="studio-source-notice">当前只显示可读取的一部分${escape(noun)}。</p>` : '');
    }
    const message = source?.status === 'failed' ? noun + '暂不可读。' :
      source?.status === 'available' ? '此连接暂未提供' + noun + '。' : '正在核对可读取的' + noun + '和项目连接。';
    return `<p class="studio-source-notice">${escape(message)} ${button('查看连接', 'navigate:capabilities', 'text-button')}</p>`;
  }

  function open(kind, id, tab = kind === 'module' && readDirectory ? 'work' : 'overview', origin, basis = {}) {
    const previousLocation = currentLocation();
    route = { kind, id, tab };
    if (basis.label) route.label = basis.label;
    const data = kind === 'module' && readDirectory ? directorySnapshot() : null;
    if (data) {
      route.groupScope = { projectId: data.projectId, storeId: data.storeId };
      route.asOf = basis.asOf ?? previousLocation?.asOf ?? String(data.asOf);
    }
    if (kind === 'work' && basis.workRef) route.workRef = basis.workRef;
    documentUI.close();
    auxiliary = null;
    void navigate(kind === 'module' ? 'modules' : 'conversations', { studio: true, previousLocation, ...(origin ? { origin } : {}) });
    focus('.studio-main h1');
  }

  function locationForSession(sessionId) {
    if (!sessionId) return null;
    const bound = list(projection()?.works).find(work => work.boundSessions?.some(session => session.sessionId === sessionId));
    const selected = !bound && route?.kind === 'work' ? currentWork(route.id) : null;
    const work = bound ?? (selected && workSessionBindings(selected).some(item => item.sessionId === sessionId) ? selected : null);
    return work ? { kind: 'work', id: work.id, tab: 'overview' } : null;
  }

  function rememberedWork(value) {
    const data = projection();
    if (!value || !data || value.projectId !== data.projectId || value.storeId !== data.storeId ||
        !workTab(value.tab)) return null;
    const work = list(data.works).find(item => item.id === value.id);
    const pin = value.workRef;
    if (!work && !(readDirectory && exactRef(pin, data.projectId) && pin.object_type === 'project_work' && pin.object_id === value.id)) return null;
    return { kind: 'work', id: value.id, tab: value.tab, ...(pin ? { workRef: pin } : {}), ...rememberedExecution(value.execution, data.projectId) };
  }

  function rememberWork() {
    const data = projection();
    if (route?.kind !== 'work' || !data) return null;
    const work = currentWork(route.id);
    if (!work && !route.workRef) return null;
    return { projectId: data.projectId, storeId: data.storeId, id: route.id, tab: route.tab,
      ...(work?.directoryContext || route.workRef ? { workRef: work?.ref ?? route.workRef } : {}),
      ...rememberedExecution(route.execution, data.projectId) };
  }

  function rememberedExecution(path, projectId) {
    const execution = list(path).slice(-20).filter(item => Object.hasOwn(executionTitles, item?.kind) &&
      (item.target == null || (item.kind === 'branches' && typeof item.target === 'string') || exactRef(item.target, projectId)))
      .map(({ kind, target, trigger, selection, swap, reason, resultId }) => ({
        kind, target, trigger,
        ...(kind === 'check' && typeof resultId === 'string' ? { resultId } : {}),
        ...(kind === 'trial' ? { swap: exactRef(swap, projectId) && swap.object_type === 'project_module_package' ? swap : null,
          reason: typeof reason === 'string' ? reason.slice(0, 640) : '' } : {}),
        ...(kind === 'comparison' && Array.isArray(selection) ? {
          selection: selection.filter(ref => exactRef(ref, projectId) && ref.object_type === 'attempt').slice(0, 3),
        } : {}),
      }));
    return execution.length ? { execution } : {};
  }

  function setFeedback(message, success = false) {
    feedback = message;
    feedbackIsSuccess = success;
  }

  function withFeedback(message) {
    setFeedback(message);
    render();
  }

  function dismissSuccessFeedback() {
    if (feedbackIsSuccess) setFeedback('');
  }

  function operationScope(data) {
    return data ? JSON.stringify([data.projectId, data.storeId, activeConversationId]) : '';
  }

  function recoveredObject(operation) {
    if (operation.workId) return operation.workId;
    const target = operation.target?.objectId;
    if (['publish-basis', 'save-basis-intake', 'save-basis-draft', 'create-work'].includes(operation.action)) return '';
    if (operation.action === 'save-project-document') {
      const document = list(projection()?.documents).find(item => item.ref?.object_id === target);
      if (document) return document.moduleId ?? document.kind;
    }
    return target ?? '';
  }

  function readOperations(data, retry = false) {
    if (!recoverOperations) return;
    const scope = operationScope(data);
    if (operationInventory.scope !== scope) {
      unresolved.clear();
      operationInventory = { scope, state: 'idle' };
    }
    if (!scope || !available('operation-list') || operationInventory.state === 'loading' ||
      (!retry && operationInventory.state !== 'idle')) return;
    const request = { scope, state: 'loading' };
    operationInventory = request;
    const authenticate = () => alive && operationInventory === request && operationScope(projection()) === scope;
    request.pending = Promise.resolve().then(() => run({
      action: 'operation-list', projectId: data.projectId, storeId: data.storeId, input: {},
    })).then(result => {
      if (!authenticate()) return;
      if (!Array.isArray(result?.operations)) throw new Error('操作登记不可读');
      const remembered = new Map(unresolved);
      unresolved.clear();
      for (const item of result.operations) {
        if (!item?.ref || !Object.hasOwn(descriptions, item.action)) continue;
        let name = mutationKey(item.action, recoveredObject(item));
        if (unresolved.has(name)) name += '#' + item.ref;
        const previous = remembered.get(name);
        unresolved.set(name, {
          key: item.ref, action: item.action, workId: item.workId, submitted: item.submitted,
          ...(branchDecisionActions.has(item.action) ? { conversationId: item.conversationId, attemptId: item.attemptId } : {}),
          clientIntentId: intentActions.has(item.action) && typeof item.clientIntentId === 'string' &&
            OBJECT_ID.test(item.clientIntentId) ? item.clientIntentId : null,
          receiptAvailable: item.receiptAvailable, projectId: data.projectId, storeId: data.storeId,
          after: previous?.key === item.ref ? previous.after : null,
        });
      }
      request.state = result.truncated ? 'partial' : 'ready';
      render();
    }).catch(() => {
      if (authenticate()) { request.state = 'error'; render(); }
    });
  }

  async function acknowledge(operation) {
    if (!recoverOperations) return;
    try {
      await run({ action: 'operation-acknowledge', key: operation.key, projectId: operation.projectId,
        storeId: operation.storeId, input: {} });
    } catch {
      if (alive) readOperations(projection(), true);
    }
  }

  function actionNotice({ showInventoryLoading = true } = {}) {
    const data = projection();
    const availableInventory = data && available('operation-list');
    const loading = showInventoryLoading && operationInventory.state === 'loading' && operationInventory.pending &&
      operationInventory.scope === operationScope(data);
    const inventory = recoverOperations && data && (loading || ['partial', 'error'].includes(operationInventory.state))
      ? `<p class="${loading ? 'kw-operation-loading' : 'studio-source-notice'}" role="status">${loading ? '正在读取原操作记录…' :
        '原操作记录未完整读到。相关写入暂不可用。'} ${availableInventory && operationInventory.state !== 'loading'
          ? studioButton('重新读取操作', 'operation-reload', 'text-button') : ''}</p>` : '';
    const operations = [...unresolved].filter(([, operation]) => !branchDecisionActions.has(operation.action) &&
      operation.projectId === data?.projectId &&
      operation.storeId === data?.storeId && (route?.kind !== 'work' || !operation.workId || operation.workId === route.id));
    return `${feedback ? `<p class="studio-source-notice" role="status">${escape(feedback)}</p>` : ''}
      ${inventory}${operations.length ? `<section class="workface-operations" aria-label="待核对操作">${operations.map(([name, operation]) =>
        `<p tabindex="-1" data-workface-operation="${escape(name)}">${escape(descriptions[operation.action])}${operation.submitted === false && pending !== name ? '尚未交给执行端。' :
          operation.receiptAvailable ? '已有回执可核对。' : '的结果尚未确认。'}
          ${pending === name || operation.submitted === false ? '' : studioButton('核对原操作', 'check:' + encode(name), 'text-button')}
          ${operation.submitted === false && pending !== name ? studioButton('撤销未提交的登记', 'cancel-operation:' + encode(name), 'text-button') : ''}</p>`).join('')}</section>` : ''}`;
  }

  async function mutate(action, input, { object = '', after, conversation = null, current = () => true, panel, recovery } = {}) {
    const data = projection();
    const intent = Boolean(conversation && intentActions.has(action));
    const name = mutationKey(action, object) + (intent ? '#' + conversation.clientIntentId : '');
    if (!current() || !canSubmit(action, object, { intent, owner: conversation }) || !data) return { error: limitation(action) };
    const operation = { action, key: recoverOperations ? null : crypto.randomUUID(), workId: currentWork(object)?.id,
      ...(intent ? { clientIntentId: conversation.clientIntentId, workId: conversation.workId } : {}),
      ...(recovery ? { conversationId: input.conversationId, attemptId: (input.attemptRef ?? input.previousAttemptRef).object_id } : {}),
      projectId: data.projectId, storeId: data.storeId, after };
    pending = name;
    withFeedback('正在核对提交结果。');
    try {
      const { projectId, storeId } = operation;
      if (recoverOperations) {
        const register = await run({ action: 'operation-register', projectId, storeId, input: { action, input } });
        if (!register?.operation?.ref) throw new Error('原操作登记未获确认');
        operation.key = register.operation.ref;
        if (!alive || operationScope(projection()) !== operationScope(data)) return {};
        unresolved.set(name, operation);
      }
      const { key } = operation;
      if (!current() || isWriteScopeCurrent?.() === false) {
        if (recoverOperations) readOperations(data, true);
        return { error: '已离开原工作现场，请回到原位置核对。' };
      }
      const receipt = await run({ action, key, projectId, storeId, input });
      if (!alive || operationScope(projection()) !== operationScope(data)) return {};
      const verified = recovery && current() ? await recovery.verify(receipt, input) : null;
      if (recovery && !verified) {
        throw Object.assign(new Error('结果尚待 Store 回读。'), { code: 'OPERATION_OUTCOME_UNKNOWN' });
      }
      unresolved.delete(name);
      const savedMessage = verified?.message ?? '项目记录已保存。';
      setFeedback(savedMessage, true);
      await acknowledge(operation);
      await reload();
      if (alive && current() && operationScope(projection()) === operationScope(data)) {
        await after?.(receipt);
        if (panel) notify(savedMessage);
      }
      return { receipt };
    } catch (error) {
      if (!alive || operationScope(projection()) !== operationScope(data)) return {};
      if (recoverOperations) {
        readOperations(data, true);
        const deniedRegistration = !operation.key && error.status >= 400 && error.status < 500;
        const exhausted = action === RESERVE_SESSION && error.code === 'WORK_SESSION_LIMIT';
        setFeedback(deniedRegistration || exhausted ? error.message :
          operation.key ? '提交结果待核对。' : '操作登记未获确认，正在重新读取。');
        if (error.code === 'STALE_REVISION') await reload();
      } else if (!error.status || error.status >= 500 || (error.status >= 200 && error.status < 300)) {
        unresolved.set(name, operation);
        setFeedback('提交结果待核对。');
      } else {
        setFeedback(error.message || '此操作未获接受。');
        if (error.status === 409) await reload();
      }
      if ((error.status === 409 && (!error.code || error.code === 'CONFLICT')) ||
          ['STALE_REVISION', 'CAS_CONFLICT'].includes(error.code)) {
        setFeedback('数据已被更新，请先核对最新内容。已填写的内容会保留。');
        if (recoverOperations && error.code !== 'STALE_REVISION') await reload();
      } else if ([401, 403].includes(error.status)) {
        setFeedback('当前会话的写入权限已变化，请核对项目权限后继续。');
      }
      if (panel) void appendInlineRecovery(panel, action, object, current, recovery);
      const effectUnknown = recovery && operation.key && (!error.status || error.status === 408 ||
        error.status >= 500 || error.status < 400);
      return { error: feedback, code: effectUnknown ? 'OPERATION_OUTCOME_UNKNOWN' : error.code, status: error.status };
    } finally {
      pending = null;
      if (alive) render();
    }
  }

  async function check(name, recovery) {
    const operation = unresolved.get(name);
    const data = projection();
    if (!operation || (branchDecisionActions.has(operation.action) && !recovery?.matches(operation)) ||
      !available('operation-status') || pending || operation.submitted === false ||
      operationScope(operation) !== operationScope(data)) return;
    pending = name;
    withFeedback('正在核对原操作。');
    try {
      const { projectId, storeId, key } = operation;
      const receipt = await run({ projectId, storeId, key, action: 'operation-status', input: {} });
      if (!alive || operationScope(projection()) !== operationScope(data)) return;
      if (!['committed', 'rejected'].includes(receipt?.status) ||
          receipt?.command && receipt.command !== 'workbench.' + operation.action) {
        setFeedback('暂未核对到原操作结果。稍后可继续核对。');
        return;
      }
      const rejected = receipt?.status === 'rejected';
      const verified = recovery && !rejected ? await recovery.verify(receipt) : null;
      if (!rejected && recovery && !verified) {
        setFeedback('已有提交回执，仍需核对对应的 Store 记录。');
        return;
      }
      unresolved.delete(name);
      setFeedback(rejected ? '原操作未获接受。刷新后可核对当前依据。' : verified?.message ?? '原操作已核对。', !rejected);
      await acknowledge(operation);
      await reload();
      if (alive && operationScope(projection()) === operationScope(data)) {
        if (!rejected) await operation.after?.(receipt);
      }
    } catch (error) {
      if (!alive) return;
      setFeedback(error.code === 'OPERATION_NOT_FOUND' ? '当前记录未找到原操作，提交结果仍待核对。' : '原操作暂不可核对。');
    } finally {
      pending = null;
      if (alive) render();
    }
  }

  async function cancelOperation(name, recovery) {
    const operation = unresolved.get(name);
    if (!recoverOperations || !operation || (branchDecisionActions.has(operation.action) && !recovery?.matches(operation)) ||
      operation.submitted !== false || pending ||
      !available('operation-list') || operationScope(operation) !== operationScope(projection())) return;
    pending = name;
    try {
      await run({ action: 'operation-cancel', key: operation.key, projectId: operation.projectId,
        storeId: operation.storeId, input: {} });
      if (alive) { unresolved.delete(name); setFeedback('未提交的登记已撤销。', true); }
    } catch {
      if (alive) { setFeedback('仍需核对原操作。'); readOperations(projection(), true); }
    } finally {
      pending = null;
      if (alive) render();
    }
  }

  function startModuleChoices() {
    const data = directorySnapshot();
    const access = read().workspaceRead;
    const readable = !directoryDenied && access?.status === 'available' && !access.stale;
    const known = readable ? list(data?.businessModules) : [];
    const modules = known.filter(module => !module.archived && typeof module.id === 'string' && module.id);
    const byId = new Map(known.map(module => [module.id, module]));
    const partial = !Array.isArray(data?.businessModules) || data?.coverage?.truncated === true ||
      list(data?.coverage?.truncated).includes('businessModules');
    const selectedUnavailable = Boolean(start.moduleId && !modules.some(module => module.id === start.moduleId));
    const needsChoice = !start.moduleChosen && (modules.length > 1 || partial);
    return { modules, byId, readable, partial, selectedUnavailable, needsChoice };
  }

  function startModuleOptionLabels(modules, byId) {
    const name = module => module.name || module.id;
    const byName = new Map();
    for (const module of modules) {
      const label = name(module);
      if (!byName.has(label)) byName.set(label, []);
      byName.get(label).push(module);
    }
    function parentPath(module) {
      if (!module.parentId) return '项目顶层';
      const ancestors = [];
      const visited = new Set([module.id]);
      let parentId = module.parentId;
      while (parentId) {
        const parent = byId.get(parentId);
        if (!parent || visited.has(parentId)) {
          ancestors.unshift('上级待核对');
          break;
        }
        visited.add(parentId);
        ancestors.unshift(name(parent));
        parentId = parent.parentId;
      }
      return materialExcerpt(ancestors.join(' / '), 42);
    }
    return modules.map(module => {
      const label = name(module);
      const peers = byName.get(label);
      if (peers.length < 2) return [module.id, label];
      const suffix = module.id.slice(-8);
      const id = peers.some(peer => peer.id !== module.id && peer.id.endsWith(suffix)) ? module.id : suffix;
      return [module.id, [label, parentPath(module), 'ID ' + id, materialExcerpt(module.responsibility, 32)].filter(Boolean).join(' · ')];
    });
  }

  function startForm() {
    if (!start) return '';
    const { modules, byId, readable, partial, selectedUnavailable, needsChoice } = startModuleChoices();
    const options = startModuleOptionLabels(modules, byId).map(([id, label]) =>
      `<option value="${escape(id)}"${start.moduleId === id ? ' selected' : ''}>${escape(label)}</option>`).join('');
    const changedPlan = start.planItem && !sameExactRef(start.plan.ref, projection()?.requirement?.ref);
    const notice = selectedUnavailable ? '原选模块暂不可选。请重新选择主模块或选择未归属。' :
      changedPlan ? '项目安排已更新，请取消后重新核对安排，或选择自己填写。' :
      !readable ? '当前连接暂无法读取主模块选项。' : partial ? '仅显示当前已读取的模块。' : '';
    return `<form class="studio-start-form studio-form" data-studio-form="start">
      ${readable ? workPlanSelect(start.plan, start.planItem) : ''}
      <label for="studio-work-goal">这次要完成什么？ <span>必填</span></label>
      <textarea id="studio-work-goal" name="goal" maxlength="2000" rows="2" required placeholder="把资料整理成交接计划">${escape(start.goal)}</textarea>
      <div class="studio-start-footer"><label>主模块 <select name="moduleId"${notice ? ' aria-describedby="studio-start-module-note"' : ''}>
        ${(selectedUnavailable || needsChoice) ? '<option value="" disabled selected>请选择主模块</option>' : ''}
        <option value="">未归属</option>${options}</select></label>
      <div class="studio-panel-actions">${studioButton('取消', 'start-cancel', 'text-button')}
      <button class="btn primary" ${canSubmit('create-work') && !selectedUnavailable && !needsChoice && !changedPlan ? '' : 'disabled'}>保存工作</button></div></div>
      ${notice ? `<p id="studio-start-module-note" class="studio-caption">${escape(notice)}</p>` : ''}
      ${!available('create-work') ? empty(limitation('create-work')) : ''}
    </form>`;
  }

  function startAction(moduleId = null, prominent = true) {
    if (available('create-work')) return studioButton(moduleId ? '开始本组工作' : '开始工作',
      'start:' + encode(moduleId ?? ''), prominent ? 'btn primary' : 'text-button');
    return showConversation ? studioButton('回当前对话', 'conversation-current', 'btn') : '';
  }

  function workVersionDifference(work, data) {
    const manifest = work.documentRefs && typeof work.documentRefs === 'object' && !Array.isArray(work.documentRefs);
    const fixed = manifest ? work.documentRefs.projectRequirementRef : work.basisRef;
    const head = data?.requirement?.ref;
    if (!exactRef(fixed, data?.projectId) || !exactRef(head, data.projectId) || ![fixed, head].every(ref => /^[0-9a-f]{64}$/.test(ref.digest)) ||
        fixed.object_type !== head.object_type ||
        fixed.object_id !== head.object_id || sameExactRef(fixed, head)) return null;
    const impact = list(data.impacts).find(item => ['work', 'work-input'].includes(item.kind) && sameExactRef(item.ref, work.ref) &&
      sameExactRef(item.basisRef, fixed) && sameExactRef(item.currentBasisRef, head));
    return { fixed, head, manifest, decision: impact?.decision?.disposition };
  }

  function workVersionNotice(work, difference, origin) {
    if (!difference) return '';
    const { fixed, head, manifest, decision } = difference;
    const review = manifest && decision !== 'continue-pinned';
    const stale = read().workspaceRead?.stale;
    const divergentDigest = fixed.revision_id === head.revision_id && fixed.digest !== head.digest;
    const label = divergentDigest ? '同版摘要待核对' : Object.hasOwn(impactChoice, decision) ? impactChoice[decision] :
      manifest ? '需求版本待核对' : '创建依据与现行不同';
    return `<div class="execution-version-notice" data-version-risk="${review ? 'review' : 'history'}">
      <strong class="kw-inline-state"${review ? ' data-tone="review"' : ''}>${escape(label)}</strong>
      <span>${manifest ? '本工作' : '创建时'} <bdi>${escape(fixed.revision_id)}</bdi></span><span aria-hidden="true">→</span>
      <span>${stale ? '上次读取的项目版本' : '项目现行'} <bdi>${escape(head.revision_id)}</bdi></span>
      ${documentUI.workCompareButton(work, '对照两版需求', origin)}</div>`;
  }

  function workGroupNames(data) {
    const name = qualifiedModuleNames({ modules: list(data?.businessModules), projectId: data?.projectId }, { showDefinitionVersion: true });
    return work => work.moduleId ? name(work.moduleId) : '未归属';
  }

  function workRows(items) {
    const data = projection();
    const groupName = workGroupNames(data);
    return `<ul class="workface-index">${items.map(work => {
      const next = workNextStep(work);
      const key = encode(work.id);
      const group = groupName(work);
      const difference = workVersionDifference(work, data);
      const peers = list(data?.works).filter(peer => peer.moduleId === work.moduleId && peer.title === work.title && peer.goal === work.goal);
      const suffix = work.id.slice(-8);
      const shortId = peers.some(peer => peer.id !== work.id && peer.id.endsWith(suffix)) ? work.id : suffix;
      const ambiguity = peers.length > 1 ? shortId : '';
      const label = [work.title, group, work.goal !== work.title ? materialExcerpt(work.goal, 60) : '', ambiguity].filter(Boolean).join(' · ');
      return `<li>
        <div class="workface-row-main">
          <p class="execution-group-path">${escape(group)}</p>
          ${studioButton(work.title, 'work:' + key, 'workface-title-button', label)}
          ${ambiguity ? `<small class="execution-work-suffix">${escape(ambiguity)}</small>` : ''}
          ${work.goal === work.title ? '' : `<p>${escape(materialExcerpt(work.goal, 112))}</p>`}
          ${workVersionNotice(work, difference, { key: 'execution-index:' + work.id, label: '返回执行目录' })}
        </div>
        <div class="workface-row-next">
          ${next.title !== '工作已保存' && next.title !== next.label ? status(next.title, next.tone) : ''}
          ${next.tone === 'warn' && next.reason ? `<p>${escape(next.reason)}</p>` : ''}
          ${next.action ? studioButton(next.label, 'work-next:' + key, 'text-button', next.label + ' · ' + label) : ''}
        </div>
      </li>`;
    }).join('')}</ul>`;
  }

  function outcomesView() {
    const data = projection();
    if (!data) return '';
    const modules = list(data.businessModules);
    const groups = list(data.works).filter(work => !outcomeModule || work.moduleId === outcomeModule);
    const found = groups.flatMap(work => list(work.outcomes).map(outcome => ({ work, outcome })));
    return `<div class="project-workbench-page">${heading('项目成果')}
      ${section('用户已确认', found.length ? rows(found.map(({ work, outcome }) => row(outcome.artifactPath || '会话文字成果',
        work.title + ' · ' + moduleName(work.moduleId),
        studioButton('打开成果所属工作', 'work:' + encode(work.id)) + studioButton('查看确认依据', 'inspect-outcome:' + encode(work.id) + ':' + encode(outcome.id), 'text-button'),
        outcome.note ? `<p>${escape(outcome.note)}</p>` : '')).join('')) : empty('当前已读取范围没有用户确认的成果。'),
        modules.length > 0 ? `<label class="studio-result-filter">模块 <select data-studio-outcome-module><option value="">全部</option>
          ${modules.map(module => `<option value="${escape(module.id)}" ${outcomeModule === module.id ? 'selected' : ''}>${escape(module.name)}</option>`).join('')}</select></label>` : '')}
    </div>`;
  }

  function briefWork(data) {
    const bound = activeConversationId && list(data?.works).find(work =>
      list(work.boundSessions).some(item => item.sessionId === activeConversationId));
    return { bound, selected: currentWork(briefSelection.workId) || bound };
  }

  function briefSessions(work, retry = false) {
    if (!work || !briefSelection.sessions || !readDirectory || !exactRef(work.ref, projection()?.projectId)) return null;
    const base = { kind: 'work-sessions', workId: work.id, limit: 10 };
    const items = new Map();
    const cursors = new Set();
    let request = base;
    for (let i = 0; i <= briefSelection.sessionPages; i++) {
      let page = directoryPage(request);
      if (retry && page && ['error', 'missing', 'unsupported', 'denied'].includes(page.status)) {
        page = directoryPage(request, true);
      }
      if (page?.status !== 'available') return page && { ...page, items: page.status === 'denied' ? [] : [...items.values()] };
      if (!sameExactRef(page.workRef, work.ref)) return { status: 'error', items: [] };
      for (const item of page.items) {
        if (item?.sessionId && exactRef(item.ref, work.ref.project_id) &&
            item.ref.object_type === 'project_work_native_binding') items.set(item.sessionId, item);
      }
      if (!page.nextCursor || i === briefSelection.sessionPages) return { ...page, items: [...items.values()] };
      if (cursors.has(page.nextCursor)) return { status: 'error', items: [] };
      cursors.add(page.nextCursor);
      request = { ...base, cursor: page.nextCursor };
    }
    return null;
  }

  function briefParticipations(work, retry = false) {
    if (!work || !briefSelection.participants || !readDirectory) return null;
    const data = projection();
    const peers = [...new Set(list(data.combination?.candidates).filter(candidate =>
      exactRef(candidate.workBindingRef, data.projectId) &&
      candidate.workBindingRef.object_type === 'project_work_formal_binding' &&
      candidate.workBindingRef.object_id === work.id && candidate.evidence?.state === 'ready')
      .flatMap(candidate => Object.keys(candidate.packages ?? {}))
      .filter(id => id !== work.moduleId))];
    const pages = peers.slice(0, 4).map(moduleId => {
      const query = { kind: 'participations', moduleId, limit: 20 };
      const page = directoryPage(query);
      return retry && page?.status !== 'available' ? directoryPage(query, true) : page;
    });
    if (pages.some(page => page?.status === 'denied')) return { status: 'denied', items: [] };
    const items = pages.flatMap(page => {
      const participant = page?.status === 'available' && page.items.find(item => item.id === work.id &&
        item.evidence?.kind === 'verified-integration-input' && sameExactRef(item.ref, work.ref));
      return participant ? [{ ...participant.evidence, module: page.source }] : [];
    });
    const status = pages.some(page => page?.status === 'loading') ? 'loading' :
      pages.some(page => page?.status !== 'available') ? 'partial' : 'available';
    return { status, items };
  }

  function home(data) {
    const snapshot = read();
    const stale = Boolean(snapshot.workspaceRead?.stale);
    const { bound, selected } = briefWork(data);
    const modules = visibleModules(data);
    const draft = currentDraft(data);
    const saved = data?.intake;
    const pendingIntake = Boolean(draft || (saved && !intakeWasAdopted(data)));
    const intakeLabel = draft ? '核对项目说明候选' : pendingIntake ? '继续整理项目' : '整理需求修订';
    const inlineIntake = data && !data.requirement && (pendingIntake || available('save-basis-intake'));
    const completeWorkIndex = data?.coverage && data.coverage.truncated !== true &&
      !list(data.coverage.truncated).includes('works') && !list(data.coverage.truncated).includes('project_work');
    const first = data?.requirement && completeWorkIndex && !list(data.works).length;
    const completeModules = data?.coverage?.truncated !== true && !list(data?.coverage?.truncated).includes('businessModules');
    const suggestedModule = completeModules && modules.length === 1 && modules[0].id === firstWorkModuleId ? modules[0] : null;
    const startOffer = !start && available('create-work') ? studioButton(first ? '建立第一项工作' : '开始新工作',
      'start:' + encode(first ? suggestedModule?.id ?? '' : ''), first ? 'btn primary' : 'text-button') : '';
    return renderProjectBrief(data, {
      workStep: workNextStep, conversationId: activeConversationId,
      canOpenConversation: Boolean(showConversation || openBoundConversation),
      bound, selected, choicesOpen: briefChoicesOpen, scopeOpen: briefScopeOpen,
      workSourcesOpen: Boolean(selected && briefOpenSources.has(selected.id)),
      sessions: !stale ? briefSessions(selected) : null, participations: !stale ? briefParticipations(selected) : null,
      canReadSessions: Boolean(readDirectory && !stale && exactRef(selected?.ref, data?.projectId)),
      canReadParticipations: Boolean(readDirectory && !stale && exactRef(selected?.formalBinding?.ref, data?.projectId)),
      canOpenGroupSession,
      canOpenFormal: work => work.formalBinding?.phase !== 'unknown' &&
        exactRef(work.formalBinding?.taskRef, data.projectId) && Boolean(readFormalWorkflow || openFormalTask),
      modules, attention: attention?.(), stale, notice: readState(data),
      draft, intake: inlineIntake ? intakePage(data, true) : '',
      intakeLink: !inlineIntake && (pendingIntake || available('save-basis-intake')) ?
        studioButton(intakeLabel, 'intake', 'text-button') : '',
      start: startForm(), suggestStart: startOffer, signals: activity?.(),
      relationPreview: data ? relationPreview(modules, data, stale) : '',
      canReadExact: Boolean(readRecord && !stale && snapshot.workspaceRead?.status === 'available'),
      button, studioButton, escape, readButton: documentUI.readButton,
      compareButton: documentUI.compareButton, workCompareButton: documentUI.workCompareButton,
    });
  }

  function relationPreview(modules, data, stale) {
    const byId = new Map(modules.map(module => [module.id, module]));
    const known = new Set(list(data?.businessModules).map(module => module.id));
    const labelFor = moduleLabels(modules);
    const parentEdges = modules.flatMap(module => byId.has(module.parentId) ?
      [{ from: byId.get(module.parentId), to: module, kind: 'children', verb: '下辖' }] : []);
    const dependencies = modules.flatMap(module => list(module.dependencies).flatMap(id => byId.has(id) ?
      [{ from: module, to: byId.get(id), kind: 'dependencies', verb: '依赖' }] : []));
    const truncated = data?.coverage?.truncated;
    const hasGap = truncated === true || list(truncated).includes('businessModules') || modules.some(module =>
      (module.parentId && !known.has(module.parentId)) || list(module.dependencies).some(id => !known.has(id)));
    const count = parentEdges.length + dependencies.length;
    if (!count) return empty(hasGap ? '模块关系尚未读全。' : stale ? '上次读取未发现可展示的模块关系。' : '当前读取范围内未发现模块关系。');

    const dependentsByUpstream = new Map();
    for (const edge of dependencies) {
      if (!dependentsByUpstream.has(edge.to.id)) dependentsByUpstream.set(edge.to.id, []);
      dependentsByUpstream.get(edge.to.id).push(edge);
    }
    let chain;
    for (const edge of dependencies) {
      const next = dependentsByUpstream.get(edge.from.id)?.find(item =>
        item.from.id !== edge.to.id && item.from.id !== edge.from.id);
      if (next) { chain = [edge, next]; break; }
    }
    const edges = chain ?? (dependencies.length && parentEdges.length ? [dependencies[0], parentEdges[0]] :
      [...dependencies, ...parentEdges].slice(0, 2));
    const key = edge => encode(JSON.stringify([edge.from.id, edge.kind, edge.to.id]));
    // Distinct action keys let Back restore the specific marker when a module also appears in the directory or another path.
    const stop = (module, edge) => studioButton(labelFor(module), `relation-module:${encode(module.id)}:${key(edge)}`,
      'atlas-home-map-node');
    const connector = edge => studioButton(edge.kind === 'dependencies' ? '依赖关系' : edge.verb,
      'relation-preview:' + key(edge),
      `atlas-home-map-edge atlas-home-map-${edge.kind}`, `${labelFor(edge.from)} ${edge.verb} ${labelFor(edge.to)}`);
    const path = (first, second) => {
      // The diagram follows upstream to downstream. The action and accessible name retain the stored dependency.
      const [start, end] = first.kind === 'dependencies' ? [first.to, first.from] : [first.from, first.to];
      return `<div class="atlas-home-map-path"${second ? ' data-chain' : ''}>
        ${stop(start, first)}${connector(first)}${stop(end, first)}
        ${second ? connector(second) + stop(second.from, second) : ''}
      </div>`;
    };
    return `<figure class="atlas-home-map">
      <figcaption><strong>${stale ? '上次读取的模块关系' : count > edges.length || hasGap ? '已登记的部分模块关系' : '已登记的模块关系'}</strong>
        ${dependencies.length ? '<span>上游在前</span>' : ''}
        ${hasGap ? '<span>模块关系尚未读全</span>' : ''}</figcaption>
      ${chain ? path(...chain) : edges.map(edge => path(edge)).join('')}
    </figure>`;
  }

  function requirements(data) {
    const item = data?.requirement;
    if (basis) return basisPage(data);
    if (intake) return intakePage(data);
    const plan = list(item?.plan);
    const assumptions = list(item?.assumptions);
    const contents = [['goal', '目标'], ['scope', '本次范围'], ['criteria', '完成标准'], ['later', '以后再做']];
    if (plan.length) contents.push(['plan', '安排']);
    if (assumptions.length) contents.push(['assumptions', '仍待核对']);
    const candidate = currentDraft(data);
    const canEdit = available('publish-basis');
    const canIntake = available('save-basis-intake') || Boolean(data?.intake || candidate);
    return `<div class="project-workbench-page studio-requirement-page">${heading('项目需求', item?.title,
      canIntake ? studioButton(candidate ? '核对项目说明候选' : item ? '整理修订' : '整理项目目标与模块', 'intake', 'btn primary')
        + (item && canEdit ? studioButton('编辑当前说明', 'basis', 'btn') : '') : item && canEdit ?
        studioButton('编辑当前说明', 'basis', 'btn primary') : '')}
      ${readState(data, '项目需求')}
      ${item ? `<div class="studio-reading"><nav aria-label="需求目录">${contents.map(([id, label]) =>
        studioButton(label, 'jump:' + id, 'text-button')).join('')}</nav><div class="studio-document-body">
        <div class="studio-fact-meta requirement-basis">${status(read().workspaceRead?.stale ? '上次读取的项目需求' : '现行项目需求',
          read().workspaceRead?.stale ? '' : 'good')} ${refText(item.ref)}
          ${studioButton('查看版本依据', 'inspect-requirement', 'text-button')}
          ${readRecord ? documentUI.readButton({ ref: item.ref, title: item.title }, '阅读固定版本') : ''}</div>
        <section id="studio-goal" tabindex="-1"><h2>目标</h2><p>${escape(item.goal)}</p></section>
        <section id="studio-scope" tabindex="-1"><h2>本次范围</h2><p>${escape(item.scope || '当前说明未记录具体范围。')}</p></section>
        <section id="studio-criteria" tabindex="-1"><h2>完成标准</h2>${item.criteria?.length ? textList(item.criteria) : empty('当前说明未记录完成标准。')}</section>
        <section id="studio-later" tabindex="-1"><h2>以后再做</h2>${item.nonGoals?.length ? textList(item.nonGoals) : empty('当前说明未登记延期项。')}</section>
        ${plan.length ? `<section id="studio-plan" tabindex="-1"><h2>安排</h2>${textList(plan.map(planLabel))}</section>` : ''}
        ${assumptions.length ? `<section id="studio-assumptions" tabindex="-1"><h2>仍待核对</h2>${textList(assumptions)}
          ${studioButton('补充材料并整理修订', 'intake-restart', 'text-button')}</section>` : ''}
        <section id="studio-impact" tabindex="-1"><h2>模块与影响</h2><div class="studio-panel-actions">${button('查看业务模块', 'navigate:modules', 'btn')}
          ${button('查看业务关系', 'navigate:project-relations', 'btn')}${button('查看版本影响', 'navigate:project-impact', 'btn')}</div></section>
      </div></div>` : data ? empty('项目说明尚未整理。') : ''}
      </div>`;
  }

  function planLabel(item) {
    const phase = item.timing === 'later' ? '以后再做' : item.timing === 'now' ? '本次先做' : '时序待核对';
    return phase + ' · ' + item.label;
  }

  function homeIntakeView(firstSheet = false) {
    const data = projection();
    if (!data || data.requirement || (!available('save-basis-intake') && !data.intake && !currentDraft(data))) return '';
    readOperations(data);
    documentUI.sync(data);
    return actionNotice({ showInventoryLoading: !firstSheet }) + intakePage(data, true, firstSheet ? 'first-sheet' : 'home');
  }

  function intakePage(data, inBrief = false, home = '') {
    const saved = data?.intake;
    const original = currentDraft(data);
    const nativeDraft = activationDraft(data);
    const proposed = editedCandidate(original);
    const changed = proposed && (proposed.baseRef?.digest ?? null) !== (data?.requirement?.ref?.digest ?? null);
    const modules = list(proposed?.modules);
    const supporting = [
      ['scope', '本次范围'], ['criteria', '完成标准'],
      ...(proposed?.assumptions?.length ? [['assumptions', '仍待核对']] : []),
    ];
    const usesNativeReview = Boolean(nativeDraft && (home || reviewNativeDraft));
    const nativeSummary = usesNativeReview && !home && original ? `<article class="atlas-candidate">
      <h2 tabindex="-1" data-atlas-focus="draft">${escape(nativeDraft.title)}</h2>
      <p class="studio-long-text">${escape(nativeDraft.goal)}</p>${activationReviewButton(nativeDraft, true)}</article>` : '';
    const main = proposed && !usesNativeReview ? `<article class="atlas-candidate" data-atlas-candidate="${escape(proposed.ref.digest)}">
      <header><p class="atlas-project-name">${['native-model', 'native-message'].includes(proposed.sourceKind) ? '助手整理 · 待核对' : '待核对的候选'}</p>
        <div class="studio-section-heading"><h2 tabindex="-1" data-atlas-focus="draft">${escape(proposed.title)}</h2>${studioButton('修改标题', 'edit-field:title', 'text-button')}</div>
        ${candidateFieldForm('title')}</header>
      ${candidateSection('目标', 'goal', proposed.goal)}
      ${modules.length ? `<section class="atlas-candidate-section"><h3>业务模块</h3>
        <ol class="atlas-module-rows atlas-candidate-modules">${modules.map((module, index) => `<li>
          <span class="atlas-order" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span>
          <div><strong class="atlas-module-name">${escape(module.name)}</strong>
            <small class="studio-caption">${module.id ? (currentModule(module.id) ? '沿用已有模块' : '已有模块 · 依据待读取') : '新增模块'}</small></div>
          <p>${escape(module.responsibility)}</p>
          ${studioButton('修改模块', 'edit-field:module:' + index, 'text-button')}
          ${candidateFieldForm('module', index)}</li>`).join('')}</ol></section>` : ''}
      <nav class="atlas-candidate-directory" aria-label="候选详情">${supporting.map(([id, label]) =>
        studioButton(label, 'jump:candidate-' + id, 'text-button')).join('')}</nav>
      ${candidateSection('本次范围', 'scope', proposed.scope)}
      ${candidateSection('完成标准', 'criteria', list(proposed.criteria))}
      ${candidateSection('以后再做', 'nonGoals', list(proposed.nonGoals))}
      ${proposed.plan?.length ? candidateSection('安排', null, proposed.plan.map(planLabel)) : ''}
      ${proposed.assumptions?.length ? candidateSection('仍待核对', null, proposed.assumptions, 'assumptions') : ''}
      ${changed ? candidateConflictView(proposed, data) : ''}
      <footer class="atlas-candidate-actions">${!changed && canSubmit('publish-basis') ? studioButton('核对并发布', 'preview-publish-draft', 'btn primary') : ''}
        ${candidateChanges?.ref === proposed.ref.digest ? empty('本次修改将在确认发布时保存。') : ''}
        ${!changed && saved?.source && available('prepare-outline') ? studioButton('从原会话重新整理', 'copy-intake', 'text-button') : ''}</footer></article>` : nativeSummary;
    const source = saved ? `<aside class="atlas-source-paper"><h2 tabindex="-1" data-atlas-focus="source">你的原话</h2>
      ${saved.text ? `<p class="studio-long-text">${escape(saved.text)}</p>` : ''}
      ${saved.source ? `<p class="studio-caption">会话 ${escape(saved.source.sessionId)} · 回合 #${escape(saved.source.startSeq)}–${escape(saved.source.endSeq)}</p>` : ''}
      ${saved.source && (openSession || (showConversation && saved.source.sessionId === activeConversationId)) ?
        studioButton('查看原会话', 'intake-source', 'text-button') : ''}
      ${readRecord && !read().workspaceRead?.stale ? documentUI.readButton({ ref: saved.ref }, '读固定的原始输入',
        { label: inBrief ? '返回项目' : '返回需求整理', key: 'original-intake' }) : ''}</aside>` : '';
    const outlineReady = available('prepare-outline');
    const adopted = intakeWasAdopted(data);
    const planner = planningSession?.digest === saved?.ref?.digest ? planningSession : null;
    const planningAction = saved?.source ? studioButton('复制请求并打开原会话', 'copy-intake', 'btn primary') :
      planner?.creationUnconfirmed ? empty('规划会话建立结果待核对。请查看宿主会话列表。') :
      planner?.creating ? '<p role="status">正在建立规划会话…</p>' :
      createConversation && openSession ?
        studioButton(planner?.sessionId ? '复制请求并打开规划对话' : '复制请求并新建规划对话', 'copy-intake', 'btn primary') :
        empty('当前连接无法新建规划会话。');
    const adoptedState = adopted ? `<div class="atlas-candidate"><h2 tabindex="-1" data-atlas-focus="adopted">上一份整理已采用</h2>
      ${!intake?.revising ? studioButton('整理修订', 'intake-restart', 'btn primary') : ''}</div>` : '';
    const continueHere = Boolean(canDiscussProject?.());
    const waiting = saved && !proposed && !adopted && continueHere
      ? `<div class="atlas-candidate atlas-intake-waiting desk-intake-continue">
        ${home ? '' : button('项目对话', 'module-ide:ide:project-discussion', 'btn primary')}
        ${studioButton('补充材料', 'intake-restart', 'text-button')}</div>`
      : saved && !proposed && !adopted ? `<div class="atlas-candidate atlas-intake-waiting"><h2 tabindex="-1" data-atlas-focus="waiting">${outlineReady ? '整理候选' : '整理工具暂不可用'}</h2>
      <p class="studio-caption">${escape(outlineReady ? (saved.source ? '材料已保存。请在原会话发送整理请求。' :
        '材料已保存。请到本项目的单独规划会话发送整理请求。') :
        '原始材料已保存。' + limitation('prepare-outline'))}</p>
      <div class="studio-panel-actions">${outlineReady ? planningAction :
        button('查看连接', 'navigate:capabilities', 'btn') + (saved.source ? studioButton('查看原会话', 'intake-source', 'text-button') :
          studioButton('继续普通对话', 'conversation-current', 'text-button'))}
        ${button('重新读取', 'refresh', 'text-button')}${studioButton('补充材料', 'intake-restart', 'text-button')}</div></div>` : '';
    const content = `${source || main ? `<div class="atlas-review-grid ${source ? 'has-source' : ''}">${source}${main || waiting || adoptedState}</div>` : ''}
      ${(!saved && !proposed) || intake?.revising ? intakeForm(inBrief, home === 'first-sheet' && !saved) : ''}`;
    if (inBrief) return content;
    return `<div class="project-workbench-page studio-requirement-page">${heading('整理项目目标与模块', '',
      studioButton('返回需求', 'intake-cancel', 'text-button'))}${readState(data, '整理材料')}${content}</div>`;
  }

  function candidateConflictView(proposal, data) {
    const comparison = candidateConflict?.digest === proposal.ref.digest ? candidateConflict : null;
    if (!comparison) return `<section class="requirement-conflict"><h3>项目需求已更新</h3>
      <p>候选和本次修改已保留。使用前先核对当时依据与现行说明。</p>
      ${studioButton('比较三个版本', 'candidate-conflict', 'btn primary')}</section>`;
    const fields = ['title', 'goal', 'scope', 'criteria', 'nonGoals'];
    const source = (item, label, fallback) => `<div><dt>${label}${item?.ref ? ` · ${refText(item.ref)}` : ''}</dt><dd>
      ${item ? fields.map(field => `<strong>${candidateFieldNames[field]}</strong><p>${escape(
        Array.isArray(item[field]) ? item[field].join('、') : item[field] || '未记录')}</p>`).join('') : escape(fallback)}</dd></div>`;
    const canPrepare = comparison.state === 'ready' && Boolean(data.requirement?.ref) &&
      list(proposal.modules).every(module => !module.id || currentModule(module.id));
    return `<section class="requirement-conflict"><h3 tabindex="-1" id="studio-candidate-conflict">三方比较</h3>
      <dl>${source(comparison.before, '整理时的依据', comparison.state === 'loading' ? '正在读取旧依据。' :
        proposal.baseRef ? '这份旧依据暂不可读。' : '当时尚无项目说明。')}
      ${source(proposal, '本次编辑', '')}${source(data.requirement, '现行项目需求', '现行需求暂不可读。')}</dl>
      ${proposal.baseRef && comparison.state === 'unavailable' ? studioButton('重新读取旧依据', 'candidate-conflict', 'btn') : ''}
      ${canPrepare && canSubmit('publish-basis') ? studioButton('以现行需求整理新修订', 'candidate-revise-current', 'btn primary') : ''}
      ${comparison.state === 'ready' && !canPrepare ? empty('有模块或现行依据仍待核对，候选继续保留。') : ''}</section>`;
  }

  async function compareCandidate() {
    const data = projection();
    const draft = currentDraft(data);
    if (!draft || candidateConflict?.state === 'loading') return;
    const ref = draft.baseRef;
    const comparison = { digest: draft.ref.digest, state: ref ? 'loading' : 'ready' };
    candidateConflict = comparison;
    render();
    focus('#studio-candidate-conflict', true);
    if (!ref) return;
    try {
      const result = await readRecord?.(ref);
      if (!alive || candidateConflict !== comparison || !intake || data.projectId !== projection()?.projectId ||
          data.storeId !== projection()?.storeId || draft.ref.digest !== currentDraft(projection())?.ref?.digest) return;
      if (result?.projectId !== data.projectId || result?.storeId !== data.storeId ||
          result?.schema !== 'project-continuity-record/1' || !result.record || !Object.entries(ref).every(
            ([key, value]) => result.ref?.[key] === value)) {
        comparison.state = 'unavailable';
      } else Object.assign(comparison, { state: 'ready', before: { ...result.record, ref } });
    } catch {
      comparison.state = 'unavailable';
    }
    if (alive && candidateConflict === comparison && intake) render();
  }

  function intakeForm(firstUse = false, firstSheet = false) {
    if (firstSheet) {
      const talk = canDiscussProject?.() === true;
      return `<form class="studio-form studio-intake-form desk-first-form" data-studio-form="intake"${talk ? ' data-start-project-talk' : ''}>
        <h1 data-ide-title tabindex="-1"><label for="desk-first-idea">你希望最后<br>交付什么<span>？</span></label></h1>
        <p class="desk-first-hint">${talk ? '写下你想做的东西，下一步就可以和助手一起推敲。' : '写下想做的东西，把第一份需求留在项目里。'}</p>
        <div class="desk-first-editor"><textarea id="desk-first-idea" name="text" maxlength="12000" placeholder="例如，我想做一个能感知周围变化的桌面机器人……">${escape(intake?.text)}</textarea>
        ${intake?.source ? `<p class="studio-imported-source">已引用 ${escape(intake.source.title)} ${studioButton('移除', 'intake-unlink', 'text-button')}</p>` : ''}
        <div class="desk-first-actions">${readSources ? studioButton('从已有对话引用', 'intake-import', 'text-button') : ''}
        <button class="btn primary" ${canSubmit('save-basis-intake') ? '' : 'disabled'}>${talk ? '开始对话' : '保存原始需求'}<span aria-hidden="true">↗</span></button></div></div>
        <p data-studio-form-error role="alert"></p></form>`;
    }
    return `<form class="studio-form studio-intake-form ${firstUse ? 'atlas-quick-intake' : ''}" data-studio-form="intake">
        <label>${firstUse ? '你希望最后交付什么？' : '描述项目，或粘贴已有资料'}
          <textarea name="text" maxlength="12000" placeholder="写下希望交付的结果、范围或完成条件。">${escape(intake?.text)}</textarea>
        </label>
        ${intake?.source ? `<p class="studio-imported-source">已选回合 <strong>${escape(intake.source.title)}</strong>
          <small>${escape(intake.source.caption)}</small> ${studioButton('移除', 'intake-unlink', 'text-button')}</p>` : ''}
        <div class="studio-panel-actions">
          ${readSources ? studioButton(firstUse ? '从已有对话引用' : '导入已有对话', 'intake-import', 'btn') : ''}
          <button class="btn primary" ${canSubmit('save-basis-intake') ? '' : 'disabled'}>${firstUse ? '保存原始需求' : '保存材料'}</button>
        </div>
        ${!available('save-basis-intake') ? empty(limitation('save-basis-intake')) : ''}
        <p data-studio-form-error role="alert"></p>
      </form>`;
  }

  function candidateSection(label, field, value, anchor = field) {
    return `<section class="atlas-candidate-section" ${anchor ? `id="studio-candidate-${anchor}"` : ''}><header class="studio-section-heading"><h3>${label}</h3>
      ${field ? studioButton('修改' + label, 'edit-field:' + field, 'text-button') : ''}</header>
      ${candidateFieldForm(field) || (Array.isArray(value) ? (value.length ? textList(value) : empty('未填写')) :
        `<p class="studio-long-text">${escape(value || '未填写')}</p>`)}</section>`;
  }

  function editedCandidate(draft) {
    return draft && candidateChanges?.ref === draft.ref.digest ? { ...draft, ...candidateChanges.values } : draft;
  }

  const candidateFieldNames = { title: '标题', goal: '目标', scope: '本次范围', criteria: '完成标准', nonGoals: '以后再做' };

  function candidateFieldForm(field, index) {
    if (!candidateEdit || candidateEdit.field !== field || candidateEdit.index !== index) return '';
    const single = (label, name, value, maxLength, required) =>
      `<label>${label}<input name="${name}" maxlength="${maxLength}" ${required ? 'required' : ''} value="${escape(value)}"></label>`;
    const area = (label, name, value, maxLength, required) =>
      `<label>${label}<textarea name="${name}" maxlength="${maxLength}" ${required ? 'required' : ''}>${escape(value)}</textarea></label>`;
    const controls = field === 'module' ? single('模块名称', 'name', candidateEdit.values.name, 160, true)
      + area('职责', 'responsibility', candidateEdit.values.responsibility, 2000, true) :
      field === 'title' ? single('标题', 'value', candidateEdit.values.value, 160, true) :
        area(candidateFieldNames[field] + (['criteria', 'nonGoals'].includes(field) ? '（每行一项）' : ''),
          'value', candidateEdit.values.value, field === 'goal' ? 2000 : field === 'scope' ? 4000 : 6012, field === 'goal');
    return `<form class="studio-form atlas-candidate-edit" data-studio-form="candidate-field">${controls}
      <p role="alert" data-studio-form-error></p><div class="studio-panel-actions">
        ${studioButton('取消', 'edit-field-cancel', 'text-button')}<button class="btn primary">保留修改</button>
      </div></form>`;
  }

  function editCandidateField(field, indexValue) {
    const draft = editedCandidate(currentDraft(projection()));
    if (!draft) return;
    const index = field === 'module' ? Number(indexValue) : undefined;
    if (field === 'module') {
      const module = draft.modules?.[index];
      if (!module) return;
      candidateEdit = { field, index, digest: draft.ref.digest, values: { name: module.name, responsibility: module.responsibility } };
    } else if (Object.hasOwn(candidateFieldNames, field)) {
      const value = Array.isArray(draft[field]) ? draft[field].join('\n') : draft[field];
      candidateEdit = { field, digest: draft.ref.digest, values: { value: value ?? '' } };
    } else return;
    render();
    focus('.atlas-candidate-edit :is(input,textarea)');
  }

  function saveCandidateField(form) {
    const draft = editedCandidate(currentDraft(projection()));
    const edit = candidateEdit;
    if (!edit || !draft || edit.digest !== draft.ref.digest) {
      form.querySelector('[data-studio-form-error]').textContent = '来源已变化，请重新打开当前候选。';
      return;
    }
    const { field, index, values } = edit;
    let result = values.value?.trim();
    if (field === 'module') {
      const name = values.name.trim(), responsibility = values.responsibility.trim();
      if (!name || !responsibility) {
        form.querySelector('[data-studio-form-error]').textContent = '请填写模块名称和职责。';
        return;
      }
      result = draft.modules.map((module, position) => position === index ? { ...module, name, responsibility } : module);
    } else if (['criteria', 'nonGoals'].includes(field)) {
      result = values.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (result.length > 12 || result.some(line => line.length > 500)) {
        form.querySelector('[data-studio-form-error]').textContent = '最多 12 项，每项至多 500 字。';
        return;
      }
    } else if (['title', 'goal'].includes(field) && !result) {
      form.querySelector('[data-studio-form-error]').textContent = '此项需要内容。';
      return;
    }
    if (candidateChanges?.ref !== draft.ref.digest) candidateChanges = { ref: draft.ref.digest, values: {} };
    candidateChanges.values[field === 'module' ? 'modules' : field] = result;
    closeCandidateField();
  }

  function closeCandidateField() {
    const { field, index } = candidateEdit;
    candidateEdit = null;
    render();
    focus(`[data-action="project-studio:edit-field:${field}${index === undefined ? '' : ':' + index}"]`);
  }

  function basisPage(data) {
    const head = data?.requirement?.ref;
    const basisChanged = head?.digest !== basis.expectedRef?.digest;
    const options = list(data?.businessModules);
    const moduleOptions = (ids, skip) => options.filter(item => item.id !== skip).map(item =>
      `<option value="${escape(item.id)}" ${ids.includes(item.id) ? 'selected' : ''}>${escape(item.name)}</option>`).join('');
    return `<div class="project-workbench-page studio-requirement-page">${heading('项目目标与模块', '', studioButton('返回需求', 'basis-cancel', 'text-button'))}
      ${!available('publish-basis') ? empty(limitation('publish-basis')) : ''}
      <div class="studio-editor"><aside><h2>当前依据</h2>
      ${data?.requirement ? `<p>${escape(data.requirement.goal)}</p>${exact(data.requirement.ref)}` : empty('当前还没有已发布的项目说明。')}
      ${button('项目资料', 'navigate:project-documents', 'text-button')}</aside>
      <form class="studio-form studio-basis-form" data-studio-form="basis">
      ${basisChanged || basis.reviewCurrent ? `<p class="studio-source-notice">${basisChanged ?
        '项目说明的现行版本已变化。你填写的内容仍保留。' : '候选内容已带到人工修订。原候选仍可回看。'}</p>
        ${head && readRecord ? documentUI.readButton({ ref: head, title: '现行项目需求' }, '阅读现行依据') : ''}
        <label class="studio-compare-line"><input name="confirmCurrent" type="checkbox"
          ${basis.confirmedDigest === (head?.digest ?? '') ? 'checked' : ''}>我已核对这个现行版本及本次修改</label>` : ''}
      <label>说明标题 <span>必填</span><input name="title" required maxlength="160" value="${escape(basis.title)}"></label>
      <label>目标 <span>必填</span><textarea name="goal" required maxlength="2000">${escape(basis.goal)}</textarea></label>
      <label>本次范围 <textarea name="scope" maxlength="4000">${escape(basis.scope)}</textarea></label>
      <label>完成标准 <span>每行一项，最多 12 项</span><textarea name="criteria">${escape(basis.criteria)}</textarea></label>
      <label>以后再做 <span>每行一项，最多 12 项</span><textarea name="nonGoals">${escape(basis.nonGoals)}</textarea></label>
      <section class="studio-basis-modules"><header class="studio-section-heading"><h2>业务模块</h2>${basis.modules.length < 16 ? studioButton('添加模块', 'basis-add', 'btn') : ''}</header>
      ${basis.modules.map((module, index) => `<fieldset data-studio-module="${index}">
        <legend>${escape(module.name || '新增业务模块')}</legend>
        <label>模块名称 <span>必填</span><input name="name" required maxlength="160" value="${escape(module.name)}"></label>
        <label>职责 <span>必填</span><textarea name="responsibility" required maxlength="2000">${escape(module.responsibility)}</textarea></label>
        <label>父模块 <select name="parentId"><option value="">顶层</option>${moduleOptions([module.parentId], module.id)}</select></label>
        ${options.length ? `<fieldset class="studio-dependencies"><legend>直接依赖</legend>${options.filter(item => item.id !== module.id).map(item =>
          `<label><input type="checkbox" name="dependency" value="${escape(item.id)}" ${module.dependencies.includes(item.id) ? 'checked' : ''}>${escape(item.name)}</label>`).join('')}</fieldset>` : ''}
        ${!module.id ? studioButton('移除未保存模块', 'basis-remove:' + index, 'text-button') : ''}
      </fieldset>`).join('')}
      </section><p data-studio-form-error role="alert"></p><div class="studio-sticky-actions">
        <button class="btn primary" ${canSubmit('publish-basis') ? '' : 'disabled'}>使用这些作为项目说明</button></div></form></div></div>`;
  }

  function moduleIndex(data) {
    route = moduleListLocation();
    pinGroupLocation(data);
    const query = { kind: 'modules', search: moduleFilter, limit: 20 };
    let directory = directoryPage(query, false, route.asOf);
    let index = 0;
    while (index < pageIndex && directory?.nextCursor && directory.status === 'available') {
      directory = directoryPage({ ...query, cursor: directory.nextCursor }, false, route.asOf);
      index++;
    }
    return renderModuleDirectory({ data, filter: moduleFilter, pageIndex, archived: archivedModules,
      directory: directory ? { ...directory, pageIndex: index } : null,
      readNotice: readState(data, '模块资料'),
      actions: studioButton('整理模块', 'intake', 'btn') +
        (canSubmit('save-business-module') && data?.requirement ? studioButton('手动添加模块', 'edit-module:', 'btn') : ''),
      workNextStep, readReference: readRecord ? documentUI.readButton : undefined });
  }

  function pinGroupLocation(data) {
    if (!readDirectory || !data) return;
    const matching = route.groupScope?.projectId === data.projectId && route.groupScope?.storeId === data.storeId;
    if (matching && /^\d{1,19}$/.test(route.asOf)) return;
    if (route.groupScope && !matching) {
      delete route.workId;
      delete route.groupPages;
      delete route.workViews;
      delete route.workFilter;
      delete route.comparisonSessions;
      delete route.comparisonWidth;
    }
    route.groupScope = { projectId: data.projectId, storeId: data.storeId };
    route.asOf = String(data.asOf);
  }

  function groupDirectory(kind, retry = false) {
    if (!readDirectory || route?.kind !== 'module') return null;
    if (kind === 'work-context') return route.workId ? directoryPage({ kind, workId: route.workId }, retry, route.asOf) : null;
    if (kind === 'work-sessions' && !route.workId) return null;
    const limit = kind === 'work-sessions' ? 10 : 20;
    const base = kind === 'work-sessions' ? { kind, workId: route.workId, limit } :
      { kind, moduleId: route.id, limit, ...(kind === 'works' ? { search: route.workFilter ?? '' } : {}) };
    const items = new Map();
    const cursors = new Set();
    let input = base;
    for (let i = 0; i <= (route.groupPages?.[kind] ?? 0); i++) {
      let page = directoryPage(input, false, route.asOf);
      if (!page) return null;
      if (retry && ['error', 'missing', 'unsupported', 'denied'].includes(page.status)) {
        page = directoryPage(input, true, route.asOf) ?? page;
      }
      if (page.status === 'denied') return page;
      if (page.status !== 'available') return { ...page, asOf: route.asOf, items: [...items.values()] };
      for (const item of page.items) {
        if (typeof item?.id === 'string' && item.id && !items.has(item.id)) items.set(item.id, item);
      }
      if (!page.nextCursor || i === (route.groupPages?.[kind] ?? 0)) {
        return { ...page, items: [...items.values()] };
      }
      if (cursors.has(page.nextCursor)) return { status: 'error', asOf: route.asOf, items: [...items.values()] };
      cursors.add(page.nextCursor);
      input = { ...base, cursor: page.nextCursor };
    }
    return null;
  }

  function scopedGroupWork(work) {
    if (!work || String(projection()?.asOf) !== route.asOf) return null;
    const summary = currentWork(work.id);
    return sameExactRef(work.ref, summary?.ref) ? summary : null;
  }

  function selectedGroupWork(id) {
    return groupDirectory('works')?.items.find(item => item.id === id) ??
      groupDirectory('participations')?.items.find(item => item.id === id);
  }

  function selectGroupWork(id) {
    const views = list(route.workViews);
    if (route.workId) {
      route.workViews = [...views.filter(item => item.id !== route.workId), { id: route.workId,
        sessionPage: route.groupPages?.['work-sessions'], comparisonSessions: route.comparisonSessions,
        comparisonWidth: route.comparisonWidth }];
    }
    const previous = views.find(item => item.id === id);
    route.workId = id;
    route.comparisonSessions = previous?.comparisonSessions ?? [];
    route.comparisonWidth = previous?.comparisonWidth;
    route.groupPages = { ...route.groupPages, 'work-sessions': previous?.sessionPage ?? 0 };
  }

  async function openGroupWork(selected, trigger, useNextStep = false) {
    const origin = route;
    const data = projection();
    if (!data || !exactRef(selected.ref, data.projectId) || selected.ref.object_type !== 'project_work' ||
      selected.ref.object_id !== selected.id) return;
    setFeedback('');
    if (route.workId !== selected.id) selectGroupWork(selected.id);
    const query = { kind: 'work-context', workId: selected.id };
    const summary = list(data.works).find(item => item.id === selected.id);
    const context = summary ? null : directoryPage(query);
    if (context?.status === 'loading') {
      render();
      await context.pending;
    }
    const current = projection();
    if (!alive || route !== origin || route.workId !== selected.id || documentUI.hasOpen() || !current || current.projectId !== data.projectId ||
      current.storeId !== data.storeId || directoryDenied || read().workspaceRead?.status !== 'available' ||
      read().workspaceRead?.stale) return;
    const fresh = current.asOf === data.asOf;
    const contextWork = context?.status === 'available' && context.items.length === 1 &&
      context.items[0]?.id === selected.id && sameExactRef(context.workRef, context.items[0].ref) ? context.items[0] : null;
    const work = fresh ? summary ?? contextWork : null;
    if (sameExactRef(work?.ref, selected.ref)) {
      const next = useNextStep && summary ? workNextStep(work).action?.match(/^project-studio:tab:([^:]+)$/)?.[1] : undefined;
      open('work', selected.id, workTab(next) ? next : 'overview', trigger, { workRef: selected.ref });
      return;
    }
    const notice = work ? '工作已有新版本，正在查看目录中所选的版本。' :
      '现行工作暂不可核对，可查看目录中所选的记录。';
    withFeedback(notice);
    if (readRecord) await documentUI.openReference(selected.ref, { label: '返回小组工作', trigger });
  }

  function canOpenGroupSession(sessionId) {
    return Boolean(openBoundConversation || (sessionId === activeConversationId && showConversation));
  }

  function groupSessions(selected) {
    if (!selected) return null;
    const page = groupDirectory('work-sessions');
    if (page?.status !== 'available') return page;
    return sameExactRef(page.workRef, selected.ref) ? page : { status: 'error', items: [], asOf: route.asOf,
      error: '会话记录与所选工作的水位或版本无法核对。' };
  }

  function groupWorkContext(selected) {
    if (!selected) return null;
    const page = groupDirectory('work-context');
    if (page?.status !== 'available') return page;
    const binding = page.formalBinding;
    const projectId = projection()?.projectId;
    const work = page.items[0];
    if (!sameExactRef(page.workRef, selected.ref) || page.items.length !== 1 || work?.id !== selected.id ||
        !sameExactRef(work.ref, selected.ref) || (binding &&
          (binding.ref?.object_type !== 'project_work_formal_binding' || binding.ref.object_id !== selected.id ||
          !exactRef(binding.ref, projectId) || binding.workRef?.object_type !== 'project_work' ||
          binding.workRef.object_id !== selected.id || !exactRef(binding.workRef, projectId) ||
          binding.taskRef?.object_type !== 'task' || !exactRef(binding.taskRef, projectId)))) {
      return { status: 'error' };
    }
    return page;
  }

  function groupFormalDetail(selected, context, ready) {
    if (!selected || !ready || !context) return '';
    if (context.status === 'loading') return empty('正在核对正式任务绑定。');
    if (context.status === 'unsupported') return '';
    if (context.status !== 'available') return empty('正式任务绑定暂不可读。') +
      studioButton('重新读取正式任务绑定', 'module-group-retry:work-context', 'text-button');
    const binding = context.formalBinding;
    if (!binding) return '';
    const historical = String(projection()?.asOf) !== route.asOf;
    const phase = formalPhase[binding.phase] ?? '正式任务阶段待核对';
    return `<section class="module-work-formal"><h4>正式任务</h4>
      <p>${escape(phase)} · ${refText(binding.taskRef)}${historical ? ` · 截至水位 #${escape(route.asOf)}` : ''}</p>
      <div class="studio-panel-actions">${readRecord ? documentUI.readButton({ ref: binding.ref, title: '正式任务绑定' },
        '查看正式任务绑定', { key: `group-binding:${selected.id}`, label: '返回小组工作' }) : ''}
      ${!historical && openFormalTask ? studioButton('打开正式任务', 'module-group-formal:' + encode(selected.id), 'text-button') : ''}</div></section>`;
  }

  function groupWorkNote(work) {
    const project = directorySnapshot();
    const source = read().workspaceRead;
    if (!project || !work?.id || !exactRef(work.ref, project.projectId) ||
        directoryDenied || source?.status !== 'available' || source.stale) return '';
    const note = groupNotes.get(work.id);
    const original = note?.revision && note.revision !== work.ref.revision_id
      ? ' · 起草时工作版本 ' + note.revision : '';
    return `<div class="module-work-note"><label class="module-work-context-heading" for="module-work-note">异议与复验草稿
        <span class="module-work-owner">所属工作 · <span data-draft-work-title>${escape(work.title?.trim() || work.id)}</span></span></label>
      <small id="module-work-note-status">仅在本次工作区保留 · 未提交${escape(original)}</small>
      <textarea id="module-work-note" data-module-work-note="${escape(work.id)}" rows="2" aria-describedby="module-work-note-status"
        placeholder="写下有分歧的条件、样例和复验想法……">${escape(note?.text ?? '')}</textarea></div>`;
  }

  function snapshotPersonalState(focused) {
    const data = directorySnapshot();
    const source = read().workspaceRead;
    if (!data || directoryDenied || source?.status !== 'available' || source.stale) return null;
    const workId = focused?.dataset?.moduleWorkNote;
    const active = workId && { workId, start: focused.selectionStart, end: focused.selectionEnd,
      direction: focused.selectionDirection };
    return { projectId: data.projectId, storeId: data.storeId, notes: [...groupNotes], active };
  }

  function restorePersonalState(value) {
    const data = directorySnapshot();
    const source = read().workspaceRead;
    if (!value || !data || data.projectId !== value.projectId || data.storeId !== value.storeId ||
        directoryDenied || source?.status !== 'available' || source.stale) return;
    for (const entry of Array.isArray(value.notes) ? value.notes : []) {
      if (!Array.isArray(entry)) continue;
      const [workId, note] = entry;
      if (typeof workId === 'string' && typeof note?.revision === 'string' && typeof note.text === 'string') {
        groupNotes.set(workId, { text: note.text, revision: note.revision });
      }
    }
    const active = value.active;
    pendingNoteFocus = active && typeof active.workId === 'string' && Number.isInteger(active.start) &&
      Number.isInteger(active.end) ? active : null;
  }

  function restorePersonalFocus(container) {
    if (!pendingNoteFocus) return;
    const saved = pendingNoteFocus;
    const target = route?.kind === 'work' ? route.id : route?.kind === 'module' ? route.workId : null;
    if (target !== saved.workId || directoryDenied || documentUI.hasOpen()) { pendingNoteFocus = null; return; }
    const field = container.querySelector('[data-module-work-note]');
    if (!field || field.dataset.moduleWorkNote !== target) return;
    pendingNoteFocus = null;
    field.focus({ preventScroll: true });
    field.setSelectionRange(saved.start, saved.end, ['backward', 'forward'].includes(saved.direction) ? saved.direction : 'none');
  }

  function groupWorkDirectory() {
    let works = groupDirectory('works');
    const participations = groupDirectory('participations');
    const selected = works?.items.find(item => item.id === route.workId) ??
      participations?.items.find(item => item.id === route.workId);
    const sessions = groupSessions(selected);
    const context = groupWorkContext(selected);
    if (directoryDenied) works = { status: 'denied', items: [] };
    if (works) works = { ...works, items: works.items.map(item => scopedGroupWork(item) ?? item) };
    const summary = scopedGroupWork(selected);
    const ready = !directoryDenied && read().workspaceRead?.status === 'available' && !read().workspaceRead?.stale;
    return renderModuleWorkDirectory({ works, participations, sessions, tab: route.tab,
      filter: route.workFilter ?? '', workId: selected?.id ?? '',
      selectedWork: summary ?? (context?.status === 'available' ? { ...selected, ...context.items[0] } : selected), asOf: route.asOf,
      formalDetail: groupFormalDetail(selected, context, ready),
      workDetail: ready ? groupWorkNote(selected) : '',
      workNextStep: item => scopedGroupWork(item) ? workNextStep(item) : null,
      currentRequirement: ready && String(projection()?.asOf) === route.asOf ? projection()?.requirement?.ref : null,
      comparison: { ids: route.comparisonSessions, width: route.comparisonWidth },
      readReference: ready && readRecord ? documentUI.readButton : undefined,
      workActionsAvailable: ready,
      moduleNameById: id => (String(projection()?.asOf) === route.asOf ? currentModule(id)?.name : null) ??
        selectedDirectoryModule(id, route.asOf)?.title,
      canOpenSession: item => ready && canOpenGroupSession(item.sessionId),
      sessionDetail: sessionId => {
        const sources = ready ? list(summary?.sources).filter(item => item.sessionId === sessionId) : [];
        return sources.length ? rows(sources.map(item => row(item.title || '已关联回合',
          `回合 #${item.startSeq}–${item.endSeq}`,
          documentUI.readButton({ ref: item.ref, title: item.title }, '查看回合依据', { label: '返回小组工作' }) +
          (openSession ? studioButton('打开原会话', 'source-session:' + encode(summary.id) + ':' + encode(item.id), 'text-button') : '')
        )).join('')) : '';
      },
      refreshAvailable: Boolean(reload),
    });
  }

  function moduleRelationMap(module) {
    const relations = Object.fromEntries(neighborDirections.map(direction =>
      [direction, directoryPage(relationQuery(module.id, direction), false, route.asOf)]));
    return renderModuleRelationMap(module, relations, Boolean(read().workspaceRead?.stale), Boolean(readDirectory));
  }

  function moduleDetail(data, module, reader = '') {
    pinGroupLocation(data);
    const atCurrentWatermark = !readDirectory || String(data?.asOf) === route.asOf;
    const context = readDirectory && (!module || route.tab === 'documents' || available(PATCH_MODULE)) ?
      moduleFromContext(moduleContext(route.id, route.asOf)) : null;
    const parent = readDirectory && (!module || String(data?.asOf) !== route.asOf) ?
      directoryPage(relationQuery(route.id, 'parent'), false, route.asOf) : null;
    const selected = readDirectory && (selectedDirectoryModule(route.id, route.asOf) ?? parent?.source);
    const matching = Boolean((module || context) && atCurrentWatermark);
    const group = context ?? (matching ? module : selected && { ...selected, name: selected.title,
      parentId: parent?.status === 'available' ? parent.items[0]?.id : undefined });
    if (!group || directoryDenied) return `<div class="project-workbench-page">${heading('模块资料')}${readState(data, '模块资料')}
      ${empty(directoryDenied ? '当前项目连接无法读取小组。' : '正在核对该水位的模块依据。')}
      ${readDirectory && reload ? studioButton('重新读取模块', 'module-group-refresh', 'btn') : ''}
      ${button('返回模块目录', 'navigate:modules', 'btn')}</div>`;
    module = group;
    const works = matching ? list(data?.works).filter(work => work.moduleId === module.id) : [];
    const openWorks = works.filter(work => work.disposition === 'open');
    let body;
    if (route.tab === 'overview') body = renderModuleOverview({ data: matching ? data : null, module, openWorks, workNextStep,
      architecture: Boolean(readDirectory), relations: moduleRelationMap(module),
      hierarchy: readDirectory ? renderModuleHierarchy(module, Object.fromEntries(['parent', 'children'].map(direction =>
        [direction, directoryPage(relationQuery(module.id, direction), false, route.asOf)])), route.asOf) : '',
    });
    if (route.tab === 'work') body = readDirectory ? groupWorkDirectory() : section('本模块负责', works.length ?
      renderModuleWorkList(works, workNextStep) : empty('当前范围未登记此模块负责的工作。'));
    if (route.tab === 'conversations') body = readDirectory ? groupWorkDirectory() : moduleConversations(works);
    if (route.tab === 'documents') body = documentUI.documents(data, module);
    if (route.tab === 'versions') body = versions(data, module);
    const canManage = matching && Boolean(context?.ref || context?.presentationRef) && canSubmit(PATCH_MODULE, module.id);
    const managementOpen = canManage && route.managementOpen === true;
    const management = canManage ? `<button type="button" class="text-button module-management-toggle"
      data-action="project-studio:module-management-toggle" aria-expanded="${managementOpen}"
      aria-controls="module-management-actions">模块管理</button>` : '';
    if (readDirectory) return renderModuleWorkspace({ data: String(data?.asOf) === route.asOf ? data : null,
      module, projectName: identity(), tab: route.tab,
      tabs: tabs(GROUP_TABS, route.tab, 'module'),
      actions: reader ? '' : (start || module.archived || !matching ? '' : startAction(module.id, !openWorks.length)) + management,
      management: canManage ? `<div id="module-management-actions" class="module-management-actions" role="group" aria-label="模块维护操作"
        ${managementOpen ? '' : 'hidden'}>${!module.archived ? studioButton('编辑说明', 'edit-module:' + encode(module.id), 'text-button') : ''}
        ${module.presentationRef ? studioButton(module.archived ? '恢复显示' : '归档模块', 'archive-module:' + encode(module.id), 'text-button') : ''}</div>` : '',
      before: (reader ? '' : startForm()) + readState(data, '模块资料'),
      basis: renderModuleBasis({ data, module, readReference: documentUI.readButton, expanded: route.basisOpen === true }),
      body: reader || body,
    });
    return `<div class="project-workbench-page studio-module-detail">
      ${heading(module.name, route.tab === 'overview' ? '' : materialExcerpt(module.responsibility, 120),
        (start || module.archived ? '' : startAction(module.id, !openWorks.length)) + management)}
      ${startForm()}${readState(data, '模块资料')}
      ${module.archived ? '<p class="studio-caption">已归档 · 历史工作和依据仍可查看。</p>' : ''}
      ${tabs(MODULE_TABS, route.tab, 'module')}
      ${renderModuleBasis({ data, module, readReference: documentUI.readButton, expanded: route.basisOpen === true })}
      <div id="studio-tab-panel" role="tabpanel" aria-labelledby="studio-tab-${route.tab}">${body ?? ''}</div></div>`;
  }

  function moduleConversations(works) {
    const sessions = new Map();
    const entry = (sessionId, work) => {
      if (!sessions.has(sessionId)) sessions.set(sessionId, new Map());
      const entries = sessions.get(sessionId);
      if (!entries.has(work.id)) entries.set(work.id, { work, bound: false, sources: [] });
      return entries.get(work.id);
    };
    let ranges = 0;
    for (const work of works) {
      for (const binding of list(work.boundSessions)) {
        if (binding.sessionId) entry(binding.sessionId, work).bound = true;
      }
      for (const source of list(work.sources)) {
        if (!source.sessionId) continue;
        entry(source.sessionId, work).sources.push(source);
        ranges++;
      }
    }
    if (!sessions.size) return section('关联对话', empty('当前读取范围内没有此模块的已绑定会话或已关联回合。'));
    return section('关联对话', `<p class="studio-caption">${sessions.size} 个已读取会话 · ${ranges} 个关联区间</p>` +
      [...sessions].map(([sessionId, byWork]) => {
        const items = [...byWork.values()];
        const binding = items.find(item => item.bound);
        const original = items.find(item => item.sources.length);
        const open = binding && (openBoundConversation || (sessionId === activeConversationId && showConversation)) ?
          studioButton('打开已绑定对话', 'open-bound:' + encode(binding.work.id) + ':' + encode(sessionId), 'text-button') :
          openSession && original ? studioButton('打开原会话',
            'source-session:' + encode(original.work.id) + ':' + encode(original.sources[0].id), 'text-button') : '';
        return `<section class="studio-source-group"><header class="studio-section-heading">
          <h3>会话 <code>${escape(sessionId)}</code> ${binding ? status('已绑定') : ''}</h3>${open}</header>
          ${!open ? empty('当前连接无法打开此会话。') : ''}
          ${items.map(({ work, sources }) => `<div class="module-conversation-work"><h4>
            ${studioButton(work.title, 'work:' + encode(work.id), 'studio-row-link')}</h4>
            ${sources.length ? rows(sources.map(source => row(source.title || '已关联回合',
              `回合 #${source.startSeq}–${source.endSeq}`,
              studioButton('查看依据', 'inspect-source:' + encode(work.id) + ':' + encode(source.id), 'text-button'))).join('')) :
              empty('已绑定，尚未读取到关联回合。')}</div>`).join('')}</section>`;
      }).join(''));
  }

  function sourceGroups(work, includeBindings = false) {
    const groups = new Map();
    for (const binding of includeBindings ? list(work.boundSessions) : []) {
      if (binding.sessionId) groups.set(binding.sessionId, { bound: true, sources: [] });
    }
    for (const source of list(work.sources)) {
      if (!groups.has(source.sessionId)) groups.set(source.sessionId, { bound: false, sources: [] });
      groups.get(source.sessionId).sources.push(source);
    }
    const base = encode(work.id);
    const coverage = projection()?.coverage?.truncated;
    const partial = coverage === true || workCoverageKeys.some(key => list(coverage).includes(key));
    const count = groups.size ? `${groups.size} 个已读取会话 · ${list(work.sources).length} 个关联区间` :
      partial ? '当前只读取到部分工作来源。' : '尚未关联会话或回合。';
    return `<p class="studio-caption">${count}</p>
      ${[...groups].map(([sessionId, { bound, sources }]) => {
        const open = bound && (openBoundConversation || (sessionId === activeConversationId && showConversation)) ?
          studioButton('打开已绑定对话', 'open-bound:' + base + ':' + encode(sessionId), 'text-button') :
          openSession && sources.length ? studioButton('打开原会话', 'source-session:' + base + ':' + encode(sources[0].id), 'text-button') : '';
        return `<section class="studio-source-group"><header class="studio-section-heading">
          <h3>会话 <code>${escape(sessionId)}</code> ${bound ? status('已绑定') : ''}</h3>${open}</header>
          ${sources.length ? rows(sources.map(source => row(source.title || '已关联回合', `回合 #${source.startSeq}–${source.endSeq}`,
            studioButton('查看依据', 'inspect-source:' + base + ':' + encode(source.id), 'text-button'))).join('')) :
            empty('已绑定，尚未读取到关联回合。')}${!open ? empty('当前连接无法打开此会话。') : ''}</section>`;
      }).join('')}`;
  }

  function executionDirectoryPage(retry = false) {
    if (!readDirectory || route?.kind !== 'execution-index' || !route.search) return null;
    const cursor = route.directoryCursors?.at(-1);
    return directoryPage({ kind: 'works', search: route.search, limit: 20, ...(cursor ? { cursor } : {}) }, retry, route.asOf);
  }

  function executionDirectory(data) {
    const page = executionDirectoryPage();
    if (!page) return '';
    if (page.status === 'loading') return empty('正在查找完整项目目录…');
    if (page.status !== 'available') return section('项目目录', empty('当前无法读取完整的工作目录。'),
      studioButton('重试目录搜索', 'execution-directory-retry', 'text-button'));
    const matches = page.items.filter(item => item.id === item.ref?.object_id && exactRef(item.ref, data.projectId) &&
      item.ref.object_type === 'project_work' && !list(data.works).some(work => work.id === item.id));
    const paging = (route.directoryCursors?.length ? studioButton('上一批', 'execution-directory-prev', 'text-button') : '') +
      (page.nextCursor ? studioButton('下一批', 'execution-directory-next', 'text-button') : '');
    if (!matches.length && !paging) return '';
    return section('摘要以外的目录匹配', matches.length ? rows(matches.map(item => row(item.title || item.id,
      [workState[item.disposition] ?? '', item.id].filter(Boolean).join(' · '),
      studioButton('打开工作', 'execution-directory-work:' + encode(item.id), 'text-button'))).join('')) :
      empty('本批匹配均已在当前工作摘要中。'), paging);
  }

  function worksPage(data) {
    const works = list(data?.works);
    const filter = route?.kind === 'execution-index' ? route.filter ?? 'active' : 'active';
    const terms = route?.kind === 'execution-index' ? route.search ?? '' : '';
    const groups = [['active', '进行中'], ['decision', '需要核对'], ['formal', '正式执行'], ['closed', '已结束']];
    const ahead = [];
    const rest = [];
    for (const work of works) {
      const next = workNextStep(work);
      const difference = workVersionDifference(work, data);
      const needsReview = next.tone === 'warn' || Boolean(readyPreparation(work)) || (difference?.manifest && difference.decision !== 'continue-pinned') ||
        next.title === '有成果可核对' || list(data?.impacts).some(item => item.kind === 'work' && item.id === work.id && !item.decision);
      if (terms && ![work.title, work.goal, work.id, moduleName(work.moduleId)].some(s => String(s ?? '').toLocaleLowerCase().includes(terms.toLocaleLowerCase()))) continue;
      if (filter === 'closed' ? work.disposition === 'open' : work.disposition !== 'open') continue;
      if ((filter === 'formal' && !work.formalBinding) || (filter === 'decision' && !needsReview)) continue;
      (needsReview && filter !== 'closed' ? ahead : rest).push(work);
    }
    const controls = groups.map(([key, name]) => `<button type="button" aria-pressed="${key === filter}" data-action="project-studio:execution-filter:${key}">${name}</button>`).join('');
    const result = results?.();
    return `<div class="project-workbench-page workface-directory execution-desk">${heading('执行', '', start ? '' : startAction())}${startForm()}
      <div class="execution-desk-controls"><div role="group" aria-label="工作范围">${controls}</div>
        <form data-studio-form="execution-search" role="search"><label><span>查找工作</span><input type="search" name="search" maxlength="160"
        placeholder="标题、小组或工作 ID" value="${escape(terms)}"></label><button class="text-button" type="submit">查找</button></form></div>
      ${readState(data, '工作记录')}
      ${ahead.length ? section('需要核对', workRows(ahead)) : ''}
      ${rest.length ? section(groups.find(([key]) => key === filter)?.[1] || '进行中', workRows(rest)) : ''}
      ${!rest.length && !ahead.length ? empty(data ? (terms || filter !== 'active' ? '当前读取范围内没有符合筛选的工作。' : '尚未读到开放工作。可从本页开始一项工作。') : '正在读取项目工作。') : ''}
      ${terms && data ? executionDirectory(data) : ''}
      <details class="execution-desk-host"><summary>受管任务与宿主会话</summary>
      ${button('查看受管任务', 'navigate:project-managed', 'btn')}
      ${section('宿主会话来源', result?.items?.length ? rows(result.items.slice(0, 5).map(item => row(item.request?.text || '宿主回合',
         sourceState[item.hostState] || '回合状态待核对')).join('')) : empty('本次读取没有可用成果回合。'),
         button('查看成果与原会话', 'navigate:host-results', 'text-button'))}
      ${viewCollaboration?.() ?? ''}</details></div>`;
  }

  function formalScope(work, checkRef) {
    const snapshot = read();
    const data = snapshot.data;
    const taskRef = work.formalBinding?.taskRef;
    const stale = snapshot.workspaceRead?.stale || snapshot.workspaceRead?.status !== 'available';
    const key = data && taskRef ? JSON.stringify([data.projectId, data.storeId, data.asOf, taskRef, checkRef ?? null]) : '';
    if (!stale && key && readFormalWorkflow && executionRead?.key !== key) {
      const entry = { key, state: 'loading' };
      executionRead = entry;
      Promise.resolve().then(() => readFormalWorkflow(taskRef, checkRef, data.asOf)).then(value => {
        if (executionRead === entry && alive) {
          entry.state = 'ready';
          entry.value = value;
          render();
        }
      }, () => {
        if (executionRead === entry && alive) {
          entry.state = 'error';
          render();
        }
      });
    }
    return selectExecutionScope({ work, workspace: data, workflow: executionRead?.key === key ? executionRead.value : null,
      workspaceStale: stale, workContext: work.directoryContext, checkRef });
  }

  function executionAction(work) {
    return (label, kind, target, style, accessibleName, resultId) => {
      if (kind === 'native-task' && !openFormalTask) return '';
      if (kind === 'record') return documentUI.readButton({ ref: target, title: label }, label);
      const key = JSON.stringify([work.id, kind, target ?? null, ...(resultId ? [resultId] : [])]);
      executionLinks.set(key, { workId: work.id, kind, target, resultId });
      return studioButton(label, 'execution-link:' + encode(key), style, accessibleName);
    };
  }

  function executionPage(work) {
    const screen = route.execution.at(-1);
    const scope = formalScope(work, screen.kind === 'check' ? screen.target : undefined);
    const action = executionAction(work);
    const { kind, target } = screen;
    const checkTitle = kind === 'check' && executionCheckHeadline(scope, target, screen.resultId);
    const subject = kind === 'check' ? checkTitle || work.title : kind === 'formal' ? work.title :
      kind === 'review' ? candidateReviewTitle(scope, target) : executionTitles[kind];
    const loading = executionRead?.state === 'loading' && scope.taskRef && !scope.current;
    const failed = executionRead?.state === 'error' && scope.taskRef && !scope.current;
    let body;
    switch (kind) {
      case 'formal': body = renderFormalTask({ scope, action }); break;
      case 'comparison': body = renderCandidateComparison({ scope, action, selectedRefs: screen.selection }); break;
      case 'review': body = renderCandidateReview({ scope, action, candidateRef: target }); break;
      case 'check': body = renderExecutionCheck({ scope, action, checkRef: target, resultId: screen.resultId,
        titleInHeader: Boolean(checkTitle) }); break;
      case 'trial': body = renderPackageTrial(scope, packageTrial(scope, target, screen.swap), {
        action, escape, canPropose: canSubmit('propose-combination', 'project'), reason: screen.reason }); break;
      default: body = renderExecutionBranches({ scope, action, batchId: kind === 'branches' ? target : null,
        branchRef: kind === 'branch' ? target : null, attemptRef: kind === 'attempt' ? target : null });
    }
    const viewKey = JSON.stringify([scope.projectId, scope.storeId, work.id, scope.taskRef?.object_id, kind, target, screen.resultId]);
    return `<div class="project-workbench-page workface-detail" data-execution-location="${escape(viewKey)}" data-execution-read="${scope.current ? 'ready' : 'pending'}">
      <div class="workface-read-controls">${studioButton(route.execution.length > 1 ? '返回上一步' :
        route.tab === 'results' ? '返回工作成果' : route.tab === 'overview' ? '返回工作总览' : '返回工作协作',
        'execution-back', 'text-button')}</div>
      <header class="project-workbench-heading studio-page-head execution-subject"><div>
        <h1 tabindex="-1">${escape(subject)}</h1><p data-execution-kind="${escape(kind)}">${escape(kind === 'check' ?
          [executionTitles.check, checkTitle ? work.title : ''].filter(Boolean).join(' · ') : kind === 'formal' ? executionTitles.formal : work.title)}</p>
      </div></header>
      ${loading ? '<p class="studio-caption" role="status">正在读取正式执行记录…</p>' : ''}
      ${failed ? empty('正式执行记录暂不可读。可核对宿主连接或重新读取。') : ''}
      ${body}</div>`;
  }

  function confirmPackageTrial(work, screen) {
    const scope = formalScope(work);
    const trial = packageTrial(scope, screen.target, screen.swap);
    const reason = screen.reason?.trim();
    if (!trial?.changed || trial.versionConflict || !canSubmit('propose-combination', 'project')) return;
    if (!reason || new TextEncoder().encode(reason).length > 640) {
      notify('请填写提案理由，最长 640 个 UTF-8 字节。');
      focus('[data-studio-form="trial-reason"] textarea');
      return;
    }
    const input = { basisRef: trial.candidate.requirementsRef, expectedLockRef: scope.lock?.ref ?? null,
      workBindingRef: scope.binding.ref, packageRefs: trial.rows.map(row => row.selected), reason };
    const routeAtOpen = route;
    dialog('核对新组合提案', `<p>${escape(work.title)}</p><ul>${trial.rows.map(row => `<li>${escape(row.name)} ·
      ${escape(row.replacement?.version || row.fixed?.version || row.selected.revision_id)}</li>`).join('')}</ul>
      <p>${escape(reason)}</p><p>将登记这组输入。新组合待独立联验，人的采用决定另行办理。</p>
      <p data-error role="alert"></p><div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply>保存组合提案</button></div>`, async panel => {
      const latest = currentWork(work.id);
      const now = latest && formalScope(latest);
      const current = now && packageTrial(now, screen.target, screen.swap);
      if (route !== routeAtOpen || !current?.changed || current.versionConflict ||
          !sameExactRef(now.binding?.ref, input.workBindingRef) || !sameExactRef(current.changed.selected, trial.changed.selected) ||
          (input.expectedLockRef || now.lock) && !sameExactRef(input.expectedLockRef, now.lock?.ref)) {
        panel.querySelector('[data-error]').textContent = '工作或组合版本已改变，请回到工作重新核对。';
        return;
      }
      const response = await mutate('propose-combination', input, { object: 'project', after: receipt => {
        closeDialog(panel);
        const created = list(receipt?.object_refs).find(ref => ref.object_type === 'project_combination_candidate');
        const saved = list(projection()?.combination?.candidates).find(item => created && item.ref.object_id === created.object_id &&
          item.ref.revision_id === created.revision_id && sameExactRef(item.workBindingRef, input.workBindingRef));
        if (saved && route === routeAtOpen) openExecution('review', saved.ref);
      } });
      if (response.error) panel.querySelector('[data-error]').textContent = response.error;
    });
  }

  function openExecution(kind, target, trigger, resultId) {
    if (!Object.hasOwn(executionTitles, kind) || route?.kind !== 'work') return;
    const execution = [...list(route.execution), { kind, target, trigger, ...(resultId ? { resultId } : {}) }].slice(-20);
    route = { ...route, execution };
    auxiliary = null;
    render();
    focus('.studio-page-head h1', 'top');
  }

  function backExecution() {
    if (!route?.execution?.length) return;
    const { trigger } = route.execution.at(-1);
    const execution = route.execution.slice(0, -1);
    route = { ...route, execution };
    render();
    focus([...(trigger ? [`.studio-main [data-action="${CSS.escape(trigger)}"]`] : []), '.studio-page-head h1'], 'nearest');
  }

  function toggleComparisonAttempt(work, target, trigger) {
    const screen = route.execution?.at(-1);
    if (screen?.kind !== 'comparison') return;
    const { attempts } = formalScope(work);
    if (!attempts.some(item => sameExactRef(item.objectRef, target))) return;
    const selected = screen.selection
      ? screen.selection.filter(ref => attempts.some(item => sameExactRef(item.objectRef, ref)))
      : attempts.slice(0, 2).map(item => item.objectRef);
    const index = selected.findIndex(ref => sameExactRef(ref, target));
    if (index < 0 && selected.length === 3) return;
    screen.selection = index < 0 ? [...selected, target] : selected.filter((_, position) => position !== index);
    render();
    focus([...(trigger ? [`.studio-main [data-action="${CSS.escape(trigger)}"]`] : []), '.studio-page-head h1'], 'nearest');
  }

  function workCollaboration(work) {
    const key = encode(work.id);
    const binding = work.formalBinding;
    const preparation = readyPreparation(work);
    const recordedPreparation = work.formalPreparation;
    const start = 'prepare-formal-work';
    const create = 'create-formal-root';
    const discard = 'discard-formal-preparation';
    const pinned = (label, ref, missing) => ref ? `<details><summary>${label} · ${refText(ref)}</summary>${exact(ref)}</details>`
      : `<p class="studio-caption">${missing}</p>`;
    const workRequirement = preparation ? preparation.basisRef : work.basisRef;
    const moduleRequirement = work.documentRefs?.projectRequirementRef;
    const requirementDiffers = work.moduleId && moduleRequirement &&
      (moduleRequirement.revision_id !== workRequirement?.revision_id || moduleRequirement.digest !== workRequirement?.digest);
    const basis = `<section class="workface-basis" aria-labelledby="workface-basis-heading">
      <header class="studio-section-heading"><h2 id="workface-basis-heading">固定依据</h2>
        ${studioButton('工作固定文档', 'tab:records', 'text-button')}</header>
      ${pinned('原工作', preparation?.workRef ?? work.ref, '原工作版本待核对。')}` +
      pinned('建立工作时的项目需求', workRequirement, '工作建立时未固定项目需求。') +
      (requirementDiffers ? pinned('本模块当时使用的项目需求', moduleRequirement) +
        empty('两版项目需求需要在确认正式需求与设计前复核。') : '') +
      pinned('模块说明', work.moduleRef, '工作建立时未固定模块说明。') + '</section>';
    const formal = binding ? section('正式任务', `<p>${formalPhase[binding.phase] ?? '正式任务阶段待核对'}</p>
      ${binding.phase === 'draft' ? empty('等待确认正式需求与设计。受管任务页可读取受信记录。') : ''}
      ${binding.taskRef ? `<details><summary>任务依据 · ${refText(binding.taskRef)}</summary>${exact(binding.taskRef)}</details>`
        : empty('任务引用暂不可读。')}`, binding.taskRef && openFormalTask
      ? studioButton(binding.phase === 'draft' ? '查看正式草案' : '打开正式任务', 'open-formal:' + key, 'btn primary') : '') : '';
    const collaborationLayout = (main) => `<div class="workface-columns"><div class="workface-main">${main}
      ${section('对话与交接', sourceGroups(work, true), studioButton('打开工作交接', 'handoff:' + key, 'text-button'))}
      ${section('跨组问题', empty('此工作连接未提供可核对的跨组通讯记录。'))}</div>${basis}</div>`;
    if (activeFormal(work) || work.disposition !== 'open') return collaborationLayout(formal);
    const state = preparation ? '准备已保存，可复核后建立正式任务草案。' :
      recordedPreparation?.state === 'ready' ? '原准备所用工作版本已变化，需要重新保存准备。' :
      recordedPreparation?.state === 'discarded' ? '上次准备已放弃，可以重新准备。' :
      '需要分工或独立验收时，可以从此工作准备受管任务。';
    const actions = preparation
      ? (canSubmitFormal(create, work) ? studioButton('建立正式任务草案', 'create-formal:' + key, 'btn primary') : '') +
        (canSubmitFormal(discard, work) ? studioButton('放弃准备', 'discard-preparation:' + key, 'text-button') : '')
      : canSubmitFormal(start, work) ? studioButton('保存协作准备', 'prepare-work:' + key, 'btn primary') : '';
    const blocked = !available(preparation ? create : start)
      ? empty(limitation(preparation ? create : start)) + button('查看连接', 'navigate:capabilities', 'text-button') : '';
    return collaborationLayout(section('协作准备', `<p>${state}</p>${preparation ?
      `<details><summary>准备依据 · ${refText(preparation.ref)}</summary>${exact(preparation.ref)}</details>` : ''}
      <p class="studio-caption">准备保存当前工作版本和固定需求。分工、执行范围、预算及环境在正式任务中另行核对。</p>${blocked}`,
      actions ? `<div class="studio-panel-actions">${actions}</div>` : '') + formal);
  }

  function failureSpotlight(scope, work) {
    const checks = list(scope.evidence?.checks);
    const failures = checks.flatMap(check => list(check.results).filter(result => result?.id && result.status === 'fail')
      .map(result => ({ check, result })));
    if (!failures.length) return '';
    const action = executionAction(work);
    const lines = failures.slice(0, 3).map(({ check, result }, index) => {
      const contract = list(scope.evidence.acceptance).find(item => sameExactRef(item.objectRef, check.acceptanceRef) &&
        sameExactRef(item.packetRef, check.packetRef));
      const criterion = list(contract?.items).find(item => item.id === result.id)?.criterion;
      const observed = [ ['预期', result.expected], ['实际', result.observed] ]
        .filter(([, value]) => ['number', 'boolean', 'string'].includes(typeof value))
        .map(([label, value]) => label + ' ' + materialExcerpt(String(value), 56)).join(' · ');
      return `<li><h2>${escape(criterion || result.id)}</h2>
        ${observed ? `<p class="execution-observed-pair">${escape(observed)}</p>` : ''}
        ${action('定位失败项', 'check', check.objectRef, !index ? 'btn primary' : 'text-button', '定位失败项 ' + result.id, result.id)}
        </li>`;
    }).join('');
    return `<section class="execution-decision" aria-label="已记录的失败验收"><p class="kw-inline-state" data-tone="blocked">已记录的失败验收</p>
      <ul>${lines}</ul>${action('查看完整分工与检查', 'formal', null, 'text-button')}</section>`;
  }

  function workDetail(data, work) {
    if (!work) {
      const context = data && directoryPage({ kind: 'work-context', workId: route.id });
      const loading = context?.status === 'loading';
      const confirmedWork = loading && recentBindings.get(workIntentKey(route.id))?.work;
      return `<div class="project-workbench-page">${heading(loading ? '正在读取工作' : '工作暂不可访问', '',
        button('返回工作', 'navigate:conversations', 'btn'))}${readState(data, '工作记录')}
        ${confirmedWork ? workConversations(confirmedWork) : ''}
        ${context && !loading ? studioButton('重新读取工作', 'retry-work-context', 'text-button') : ''}</div>`;
    }
    executionLinks.clear();
    if (route.execution?.length) return executionPage(work);
    if (work.directoryContext) {
      const scope = formalScope(work);
      const readWork = readRecord ? documentUI.readButton({ ref: work.ref, title: work.title }, '查看工作原记录') : '';
      return `<div class="project-workbench-page workface-detail">${heading(work.title, workState[work.disposition] ?? '')}
        ${workConversations(work)}
        ${section('工作归属', work.moduleId ? studioButton(moduleName(work.moduleId) === '未归属' ? work.moduleId : moduleName(work.moduleId),
          'module:' + encode(work.moduleId), 'text-button') : empty('未登记主责小组。'), readWork)}
        ${scope.taskRef ? section('正式执行', failureSpotlight(scope, work) + '<p>' +
          escape(formalPhase[scope.binding.phase] ?? '阶段待核对') + '</p>', executionAction(work)('打开正式任务', 'formal')) :
          empty(work.formalBinding ? '正式任务绑定仍待核对。' : '此工作尚未建立正式任务。')}${groupWorkNote(work)}</div>`;
    }
    const key = encode(work.id);
    const active = work.disposition === 'open';
    const haveResults = Boolean(work.outcomes?.length);
    const haveSources = Boolean(work.sources?.length);
    const haveBindings = list(work.boundSessions).some(item => item.sessionId);
    const next = workNextStep(work);
    const finish = canSubmitFormal('end-work', work) ? studioButton('结束工作', 'end:' + key, 'text-button') : '';
    const resultsPanel = section('本工作已确认成果', haveResults ? rows(work.outcomes.map(outcome => row(outcome.artifactPath || '会话文字成果',
      outcome.proof?.observation || outcome.note || '已记录用户确认。',
      studioButton('查看确认依据', 'inspect-outcome:' + key + ':' + encode(outcome.id), 'text-button'),
      '<div class="studio-fact-meta">' + (outcome.proof ? status([
        outcome.proof.targetLabel, workProofConclusions[outcome.proof.conclusion], outcome.proof.requirementRef?.revision_id,
      ].filter(Boolean).join(' · ')) : status('仅确认工作成果')) + '</div>')).join('')) : empty('尚无用户确认的成果。'));
    const sourcesPanel = section('工作来源', haveSources || haveBindings ? sourceGroups(work, true) : empty('当前范围未读取到已关联回合。'),
      active && canSubmit('attach-work-source', work.id) ? studioButton('关联已有回合', 'attach:' + key, 'btn') : '');
    let body = '';
    let leadFailure = '';
    if (route.tab === 'records') body = `<section class="studio-section"><header class="studio-section-heading">
      <h2 tabindex="-1" data-workface-record-title>工作记录</h2>${studioButton('返回工作总览', 'tab:overview', 'text-button')}</header>
      ${work.ref ? `<details data-studio-disclosure="work-record-identity"><summary>工作记录身份</summary>${exact(work.ref)}</details>` : ''}</section>${documentUI.workBasis(work)}${sourcesPanel}`;
    if (route.tab === 'collaboration') body = (read().workspaceRead?.stale ?
      empty('显示上一次读取的协作事实，请刷新后决定下一步。') : '') + workCollaboration(work);
    if (route.tab === 'results') {
      const scope = work.formalBinding ? formalScope(work) : null;
      const execution = scope ? renderExecutionResults({ scope, action: executionAction(work) }) : '';
      const ordinary = resultsPanel + section('选择来源核对',
        workVersionNotice(work, workVersionDifference(work, data), { key: 'confirm-work:' + work.id, label: '返回成果' }) +
        (haveSources ? rows(work.sources.map(source => row(source.title || '会话成果', `事件 #${source.startSeq}–${source.endSeq}`,
          studioButton('查看回合依据', 'inspect-source:' + key + ':' + encode(source.id), 'text-button') +
          (active && canSubmit('confirm-work-result', work.id) && pendingWorkResultOptions(work, source).length
            ? studioButton('确认成果', 'confirm:' + key + ':' + encode(source.id), 'btn') : ''))).join('')) :
          empty('先关联可核对的宿主回合。')));
      body = scope?.candidates.length || scope?.formalCandidate ? execution + ordinary : ordinary + execution;
      if (read().workspaceRead?.status === 'available' && !read().workspaceRead?.stale) {
        body += workIssueEvidence({ page: results(), work }) + workLearningEvidence({ learning: readLearning?.(), work });
      }
    }
    if (route.tab === 'overview') {
      const formal = work.formalBinding;
      const prepared = readyPreparation(work);
      const coverage = data?.coverage?.truncated;
      const partial = coverage === true || workCoverageKeys.some(field => list(coverage).includes(field));
      const stale = read().workspaceRead?.stale || read().workspaceRead?.status !== 'available';
      const draftBasis = !stale && formal?.phase === 'draft' && formal.ref?.object_type === 'project_work_formal_binding'
        && formal.ref.object_id === work.id && exactRef(formal.ref, data?.projectId)
        && formal.taskRef?.object_type === 'task' && exactRef(formal.taskRef, data?.projectId);
      const collaborationLabel = draftBasis ? '查看草案依据' : formal || prepared ? '查看协作' : '安排协作';
      const flowButton = (text, value) => studioButton(text, value, 'execution-flow-link');
      const nodes = [
        { title: '会话与来源', tone: haveBindings || haveSources ? 'recorded' : 'unknown',
          detail: haveBindings || haveSources ? `已读 ${list(work.boundSessions).length} 个绑定 · ${list(work.sources).length} 个关联区间` :
            partial ? '只读到部分来源' : '未见关联记录',
          control: haveBindings || haveSources ? flowButton('会话与来源', 'tab:records') : '' },
        { title: '协作', tone: formal || prepared ? 'recorded' : 'unknown',
          detail: formal ? formalPhase[formal.phase] ?? '正式任务阶段待核对' : prepared ? '准备已保存' :
            partial ? '准备状态待读取' : '未见正式任务',
          control: formal || active ? flowButton(collaborationLabel, 'tab:collaboration') : '' },
        { title: '本工作成果', tone: haveResults ? 'recorded' : 'unknown',
          detail: haveResults ? `已确认 ${list(work.outcomes).length} 项` : partial ? '只读到部分成果' : '未见确认记录',
          control: flowButton('本工作成果', 'tab:results') },
      ];
      if (stale) for (const node of nodes) {
        node.detail = node.tone === 'recorded' ? '上次读取 · ' + node.detail : '刷新后核对';
        node.tone = 'unknown';
      }
      leadFailure = formal && !stale ? failureSpotlight(formalScope(work), work) : '';
      const flow = renderWorkFlow({ nodes, next,
        nextAction: next.action ? button(next.label, next.action, leadFailure ? 'text-button' : 'btn primary') : '' });
      body += leadFailure && !next.tone ?
        `<details class="execution-secondary-flow"><summary>工作流程与其他入口</summary>${flow}</details>` : flow;
      if (haveSources || haveBindings || (active && canSubmit('attach-work-source', work.id))) body += sourcesPanel;
      body += section('固定依据与历史', (work.basisRef ?
        `<p>建立工作时的项目需求 ${refText(work.basisRef)}</p>` : empty('工作建立时未固定项目需求。')),
        studioButton('查看工作记录', 'tab:records', 'text-button'));
    }
    const handoffAction = 'handoff:' + key;
    const continueAction = route.tab === 'collaboration' || (route.tab === 'overview' && next.action === 'project-studio:' + handoffAction) ? '' :
      studioButton('打开工作交接', handoffAction);
    const ended = lastEndedWork === work.id && work.disposition === 'completed';
    if (ended) lastEndedWork = null;
    const title = materialExcerpt(work.title);
    const fullTitle = title === work.title ? '' : `<details class="atlas-work-title">
      <summary>展开完整标题</summary><p class="studio-long-text">${escape(work.title)}</p></details>`;
    const goalPreview = work.goal === work.title ? '' : materialExcerpt(work.goal, 120);
    const fullGoal = goalPreview && goalPreview !== work.goal ? `<details class="atlas-work-title">
      <summary>展开完整工作目标</summary><p class="studio-long-text">${escape(work.goal)}</p></details>` : '';
    const selectedTab = route.tab === 'records' ? 'overview' : route.tab;
    const finishRow = finish && ['overview', 'records'].includes(route.tab) ?
      `<footer class="workface-finish" aria-label="工作安排">${finish}</footer>` : '';
    return `<div class="project-workbench-page studio-work-detail workface-detail">${heading(title, goalPreview, leadFailure ? '' : continueAction)}${fullTitle}${fullGoal}
      ${leadFailure}
      <div class="studio-fact-meta workface-identity">${work.moduleId ? studioButton(workGroupNames(data)(work), 'module:' + encode(work.moduleId), 'text-button') : status('未归属')}
        <span class="atlas-work-disposition" ${ended ? 'data-atlas-ended' : ''}>${status(workState[work.disposition] ?? '安排待核对', active ? '' : 'good')}</span></div>
      ${route.tab === 'overview' ? workVersionNotice(work, workVersionDifference(work, data), { key: 'work-overview:' + work.id, label: '返回工作总览' }) : ''}
      ${tabs(WORK_TABS, selectedTab, 'work')}<div id="studio-tab-panel" role="tabpanel" aria-labelledby="studio-tab-${selectedTab}" class="workface-pane">${body}${['overview', 'records'].includes(route.tab) ? workConversations(work) : ''}${leadFailure ? continueAction : ''}${route.tab === 'overview' ? groupWorkNote(work) : ''}${finishRow}</div></div>`;
  }

  function versions(data, module) {
    if (!data) return readState(data, '版本记录');
    return `<nav class="studio-fact-meta" aria-label="版本索引">
      ${studioButton('文档修订', 'version-jump:documents', 'text-button')}
      ${studioButton('组合采用', 'version-jump:combination', 'text-button')}
      ${button('查看工作输入差异', 'navigate:project-impact', 'text-button')}</nav>
      <div id="studio-version-documents" tabindex="-1">${documentUI.versions(data, module, compare)}</div>
      <div id="studio-version-combination" tabindex="-1">${combinationView(data.combination, module)}</div>`;
  }

  function combinationView(value, module) {
    if (value?.schema !== 'project-combination/1') {
      return section('组合采用', empty('当前读取未提供组合记录。'), button('查看受管交付', 'navigate:delivery', 'text-button'));
    }
    const current = value.lock;
    const packages = list(value.packages);
    const moduleId = module?.id;
    const lockedPackages = Object.entries(current?.packages ?? {}).filter(([id]) => !moduleId || id === moduleId);
    const candidates = list(value.candidates).filter(item => !moduleId ||
      [...list(item.coverage?.included), ...list(item.coverage?.uncovered)].includes(moduleId));
    const fallback = value.state === 'legacy_only' ? '已有模块版本采用记录，项目尚无组合锁。' : '尚未采用项目组合。';
    const packageRows = lockedPackages.map(([id, pin]) => {
      const item = packages.find(candidate => candidate.ref?.digest === pin.digest);
      return row(moduleName(id), item?.version ? '模块包 ' + item.version : '模块包精确引用',
        documentUI.readButton({ ref: pin }, '阅读模块包记录', { key: `package:${id}` }), exact(pin));
    }).join('');
    const live = current ? `<div class="atlas-combination-lock">
      <div class="studio-fact-meta">${status('当前组合已采用', 'good')}${refText(current.ref)}
        ${current.staleRefs?.length ? status('部分采用依据已有更新') : ''}</div>
      ${current.deployment?.state === 'unrequested' ? empty('尚未请求部署。') : empty('部署状态待读取。')}
      ${!lockedPackages.length && moduleId ? empty('当前组合未记录本模块包。') : ''}
      <details><summary>锁定包和采用来源</summary>
        ${packageRows ? rows(packageRows) : ''}<h4>组合记录</h4>${exact(current.ref)}
        <h4>采用决定</h4>${current.decisionRef ? documentUI.readButton({ ref: current.decisionRef }, '阅读采用决定') + exact(current.decisionRef) : empty('缺少采用决定引用。')}
        <h4>需求依据</h4>${current.basis?.requirementsRef ? documentUI.readButton({ ref: current.basis.requirementsRef }, '阅读组合固定的需求') + exact(current.basis.requirementsRef) : empty('缺少组合需求引用。')}
        ${current.previousRef ? documentUI.readButton({ ref: current.previousRef }, '追溯上一份组合锁') : ''}
        ${current.staleRefs?.length ? `<h4>已变化的来源</h4>${current.staleRefs.map(exact).join('')}` : ''}
      </details></div>` : empty(fallback);
    const legacy = !current && value.legacyAdoptionRefs?.length ? `<details><summary>查看既有采用来源</summary>
      ${value.legacyAdoptionRefs.map(ref => documentUI.readButton({ ref }, '阅读既有模块采用') + exact(ref)).join('')}</details>` : '';
    const candidateRows = candidates.length ? candidates.map(candidate => {
      const qualification = combinationQualification[candidate.qualification] ?? '资格待核对';
      const stale = candidate.state?.startsWith('stale_') || candidate.staleRefs?.length;
      const uncovered = list(candidate.coverage?.uncovered);
      const missing = uncovered.length ? `未覆盖模块 ${uncovered.map(moduleName).join('、')}` : '';
      return `<article class="atlas-combination-candidate">
        <div class="studio-fact-meta">${status(combinationStates[candidate.state] ?? '状态待核对')}
          ${status(stale ? '旧资格记录' : qualification)}${refText(candidate.ref)}</div>
        ${candidate.reason ? `<p>${escape(candidate.reason)}</p>` : ''}
        ${missing ? empty(missing) : ''}
        <details><summary>查看资格和候选来源</summary>
          ${candidate.issues?.length ? textList(candidate.issues) : ''}${candidate.evidence?.reason ? empty(candidate.evidence.reason) : ''}
          ${candidate.evidence?.checkerRef ? `<h4>独立核验回执</h4>${exact(candidate.evidence.checkerRef)}` : ''}
          ${candidate.evidence?.inputManifestRef ? `<h4>核验输入</h4>${exact(candidate.evidence.inputManifestRef)}` : ''}
          <h4>候选记录</h4>${exact(candidate.ref)}<h4>需求依据</h4>${exact(candidate.requirementsRef)}
          ${candidate.staleRefs?.length ? `<h4>已变化的来源</h4>${candidate.staleRefs.map(exact).join('')}` : ''}
        </details></article>`;
    }).join('') : empty('当前读取范围没有组合候选。');
    return section('组合采用', live + legacy +
      (value.coverage?.truncated ? empty('当前只显示部分组合和来源。') : ''),
    button('查看受管交付', 'navigate:delivery', 'text-button')) + section('组合候选', candidateRows);
  }

  function impacts(data) {
    const items = list(data?.impacts);
    const current = data?.requirement?.ref;
    const fixedWorks = current && exactRef(current, data.projectId) ? list(data.works).filter(work => {
      const pin = work.documentRefs?.projectRequirementRef;
      return pin && exactRef(pin, data.projectId) && pin.object_type === current.object_type &&
        pin.object_id === current.object_id && !sameExactRef(pin, current);
    }) : [];
    const workRows = fixedWorks.map(work => {
      const fixed = work.documentRefs.projectRequirementRef;
      const key = 'impact-work-input:' + work.id;
      return row(work.title || work.goal, moduleName(work.moduleId),
        documentUI.workCompareButton(work, '核对这项工作的两版依据', { key, label: '返回工作输入差异' }) +
        studioButton('打开这项工作', 'work:' + encode(work.id), 'text-button'),
        `<div class="studio-fact-meta">实际输入 ${refText(fixed)} · 项目当前 ${refText(current)}</div>`,
        impactAnchor('fixed-comparison', work.id));
    });
    return `${readState(data, '版本影响')}${workRows.length ? section('工作实际固定的版本与项目现行不同', rows(workRows.join(''))) : ''}
    ${section('登记的版本影响', items.length ? rows(items.map(item => {
      const target = item.kind === 'module' ? currentModule(item.id) : currentWork(item.id);
      const view = target ? studioButton('查看原对象', (item.kind === 'module' ? 'module:' : 'work:') + encode(item.id)) : '';
      const decision = item.decision;
      return row(target?.name || target?.title || '对象暂不可读', item.reason, view +
        (item.currentBasisRef && canSubmit('decide-business-impact', item.id) ? studioButton(decision ? '修改处置' : '处理影响',
          'impact-decision:' + encode(item.id) + ':' + item.kind, 'btn') : ''),
        `<div class="studio-fact-meta">${item.kind === 'work' ? '创建工作时的项目需求' : item.kind === 'work-input' ? '工作实际固定的项目需求' : '模块固定的项目需求'} ${refText(item.basisRef)}</div>${decision ?
          `<p>${escape(impactChoice[decision.disposition] || '已有处置')} · ${escape(decision.reason)}</p>` : ''}`,
        impactAnchor(item.kind, item.id));
    }).join('')) : empty(data ? '本次读取没有列出已登记的版本影响。' : '版本影响待读取。'))}
    ${section('受管执行影响', empty('相关审批和处理动作从受管记录进入。'),
      button('查看受管影响', 'navigate:project-managed-impact', 'text-button'))}`;
  }

  const impactAnchor = (kind, id) => 'studio-impact-' + kind + '-' + id;

  function connectionsView(data) {
    const actual = data?.capabilities;
    const snapshot = read();
    const current = snapshot.workspaceRead?.status === 'available' && !snapshot.workspaceRead?.stale;
    const describe = (key, label, ready, unavailable) => {
      const item = actual?.[key];
      const confirmed = current && item?.state === 'available';
      const message = !current ? '需要核对当前项目连接。' :
        confirmed ? ready : unavailable || item?.reason || '当前项目未报告这项能力。';
      return row(label, message, '', `<div class="studio-fact-meta">${status(confirmed ? '可用' : current && item ? '受限' : '待核对', confirmed ? 'good' : '')}</div>`);
    };
    const learning = readLearning?.();
    const policy = learning?.page?.policy;
    return `<div class="project-workbench-page">${heading('能力与连接')}${readState(data, '项目能力')}
      ${section('当前项目', rows([
        describe('save-basis-intake', '材料和对话导入', '保存说明或关联同项目可读回合。'),
        describe('prepare-outline', '助手整理', '在项目对话发请求，回工作台核对候选。'),
        describe('publish-basis', '需求和模块', '核对后采用新的项目说明。'),
        describe('create-work', '保存工作', '可以保存本次目标和安排。'),
        describe('confirm-work-result', '成果确认', '在可信回合或文件来源上记录用户确认。'),
        describe('send', '发送对话', '此工作台可提交当前请求。', '在原生对话中发送。'),
        row('项目经验', learning?.status === 'ready' ?
          (policy?.state === 'disabled' ? '已关闭适时参考。' : policy?.state === 'enabled' ? '已启用适时参考。' : '经验按当前项目设置读取。') :
          '经验连接状态待核对。', button('查看项目经验', 'navigate:project-library', 'text-button')),
      ].join('')))}
      ${viewCollaboration()}
      <details class="studio-secondary"><summary>版本与技术依据</summary>
        ${data?.asOf ? `<p class="studio-caption">项目记录 #${escape(data.asOf)}</p>` : ''}
        ${button('查看内核技术能力', 'navigate:project-technical-capabilities', 'text-button')}</details>
    </div>`;
  }

  const neighborDirections = ['dependencies', 'dependents'];
  const directions = ['parent', 'children', ...neighborDirections];
  let relationPages = {};
  let activeRelationId = '';

  function relationQuery(moduleId, direction, cursor) {
    return { kind: 'relations', moduleId, direction, limit: 20, ...(cursor ? { cursor } : {}) };
  }

  function relations(data) {
    directorySnapshot();
    const summary = list(data?.businessModules);
    const modules = directoryDenied ? [] : summary;
    const selected = summary.find(module => !module.archived && (module.parentId || list(module.dependencies).length)) ??
      summary.find(module => !module.archived) ?? summary[0];
    if (route?.kind !== 'relations') route = { kind: 'relations', id: '' };
    const moduleId = route.id || selected?.id;
    activeRelationId = moduleId ?? '';
    const search = route.search ?? '';
    const searchPage = search ? directoryPage({ kind: 'modules', search, limit: 20 }) : null;
    const matching = searchPage?.status === 'available' ? searchPage.items : undefined;
    relationPages = {};
    if (moduleId) {
      for (const direction of directions) {
        const first = directoryPage(relationQuery(moduleId, direction), false, route.asOf);
        if (!first) continue;
        let current = first;
        const items = [...first.items];
        for (const cursor of route.cursors?.[direction] ?? []) {
          if (current.status !== 'available' || current.nextCursor !== cursor) break;
          current = directoryPage(relationQuery(moduleId, direction, cursor), false, route.asOf) ?? current;
          if (current.status === 'available') items.push(...current.items);
        }
        relationPages[direction] = { ...first, items, nextCursor: current.nextCursor,
          coverage: current.coverage ?? first.coverage, status: current.status === 'error' ? 'unavailable' : current.status };
        if (current !== first && current.status !== 'available') relationPages[direction].nextCursor = undefined;
      }
    }
    const pin = Object.values(relationPages).some(page => page.status === 'available');
    const viewOptions = directoryDenied && moduleId ? studioButton('重新核对读取权限', 'relation-retry:all', 'btn') :
      route.asOf ? studioButton('查看当前关系', 'relation-current', 'text-button') :
      pin && !read().workspaceRead?.stale ? studioButton('固定本次读图', 'relation-pin', 'text-button') : '';
    return viewOptions + renderProjectRelations({ modules, requestedId: route.id, presentation: route.presentation,
      direction: route.direction, selectedEdge: route.edge, expanded: route.expanded, search,
      coverage: data?.coverage, notice: directoryDenied ? empty('当前项目连接无法读取业务关系。') :
        readState(data, '业务关系'), sourceReady: Boolean(data) && !directoryDenied,
      relations: relationPages, directoryModules: matching,
      searchNotice: searchPage?.status === 'loading' ? '正在搜索已登记模块。' :
        matching ? `读取到 ${matching.length} 项${searchPage.nextCursor ? '，请缩小搜索范围以定位更多。' : '。'}` :
        search ? '仅筛选当前已读取内容。' : '',
      asOf: route.asOf ?? (data?.asOf != null ? String(data.asOf) : undefined),
      historical: Boolean(route.asOf), stale: Boolean(read().workspaceRead?.stale),
      readBasis: readRecord ? (ref, title, label = '阅读关系依据') => documentUI.readButton({ ref, title }, label) : undefined });
  }

  function view(name, { hasBack = false } = {}) {
    const data = projection();
    if (start && data && start.scope !== operationScope(data)) start = null;
    const nextComparisonScope = data && read().workspaceRead?.status === 'available' &&
      data.capabilities?.['read-record']?.state !== 'unavailable' ? operationScope(data) : '';
    if (nextComparisonScope !== comparisonScope) { compare = []; comparisonScope = nextComparisonScope; }
    readOperations(data);
    documentUI.sync(data);
    if (name === 'modules' && route?.kind === 'module' && readDirectory) {
      return actionNotice() + moduleDetail(data, currentModule(route.id), documentUI.view(data));
    }
    let contents = null;
    if (name === 'overview') contents = home(data);
    if (name === 'requirements') contents = requirements(data);
    if (name === 'modules') contents = route?.kind === 'module' ? moduleDetail(data, currentModule(route.id)) : moduleIndex(data);
    if (name === 'conversations') contents = route?.kind === 'work' ? workDetail(data, currentWork(route.id)) : worksPage(data);
    if (name === 'project-documents') contents = `<div class="project-workbench-page">${heading('项目资料')}${documentUI.documents(data)}</div>`;
    if (name === 'project-versions') contents = `<div class="project-workbench-page">${heading('版本')}${versions(data)}</div>`;
    if (name === 'project-relations') contents = `<div class="project-workbench-page">${heading('业务关系', '',
      hasBack ? '' : button('查看模块目录', 'navigate:modules', 'btn'))}${relations(data)}</div>`;
    if (name === 'project-impact') contents = `<div class="project-workbench-page">${heading('版本影响', '', button('返回需求', 'navigate:requirements', 'btn'))}${impacts(data)}</div>`;
    if (name === 'capabilities') contents = connectionsView(data);
    return contents === null ? null : actionNotice() + (documentUI.view(data) || contents);
  }

  function source(workId, sourceId) {
    return currentWork(workId)?.sources?.find(item => item.id === sourceId);
  }

  function showAux(type, id, second, trigger) {
    auxiliary = { type, id, second, trigger };
    render();
    focus('.studio-aux h2');
  }

  function closeAux() {
    const trigger = auxiliary?.trigger;
    auxiliary = null;
    render();
    focus([...(trigger ? [`.studio-main [data-action="${CSS.escape(trigger)}"]`] : []), '.studio-page-head h1', '#kw-main'], 'nearest');
  }

  function auxiliaryView() {
    if (!auxiliary || documentUI.hasOpen()) return '';
    const openAux = auxiliary;
    const { type, id, second, trigger } = openAux;
    const data = projection();
    const readFresh = read().workspaceRead?.status === 'available' && !read().workspaceRead?.stale;
    const openText = (item, action, label, parentLabel) => documentUI.readButton(item, action, {
      key: JSON.stringify([type, id, second]), label,
      direct: { label: parentLabel, trigger, dismiss() { if (auxiliary === openAux) auxiliary = null; } },
    });
    let label = '依据';
    let body = '';
    if (type === 'module') {
      const item = currentModule(id);
      label = item?.name || '模块概要';
      body = item ? `<p>${escape(item.responsibility)}</p>${exact(item.ref)}
        ${studioButton('打开模块', 'module:' + encode(id), 'btn primary')}` : '';
    } else if (type === 'source') {
      const item = readFresh && source(id, second);
      label = '会话回合依据';
      body = item ? `<p>${escape(item.title)}</p><p>会话 ${escape(item.sessionId)} · 回合 #${escape(item.startSeq)}–${escape(item.endSeq)}</p>
        ${exact(item.ref)}${list(item.artifacts).length ? textList(item.artifacts.map(file => file.path ?? file)) : ''}
        ${openText({ ref: item.ref }, '打开完整来源', '返回证据摘要', '返回原工作')}
        ${openSession ? studioButton('打开原会话', 'source-session:' + encode(id) + ':' + encode(second), 'btn') : ''}` : '';
    } else if (type === 'outcome') {
      const item = readFresh && currentWork(id)?.outcomes?.find(outcome => outcome.id === second);
      label = '成果确认依据';
      body = item ? `<p>${escape(item.artifactPath || '文字成果')}</p><p>${escape(item.note)}</p>${exact(item.ref)}
        ${empty(item.evidenceKind === 'current-workspace-observation' ? '文件为确认时的工作区观察。' :
          item.evidenceKind === 'host-text-reference' ? '文字成果引用原宿主回合。' : '确认证据类型待核对。')}
        ${item.observedAt ? `<p>核对时间 <time>${escape(item.observedAt)}</time></p>` : ''}
        ${item.sha256 ? `<p>SHA-256 <code>${escape(item.sha256)}</code></p>` : ''}
        ${item.artifactPath && openFile ? studioButton('打开当前文件', 'outcome-file:' + encode(id) + ':' + encode(second), 'btn') : ''}
        ${openText({ ref: item.ref }, '打开完整确认记录', '返回证据摘要', '返回原工作')}
        <h3>确认时的回合来源</h3>${exact(item.sourceRef)}` : '';
    } else if (type === 'handoff') {
      const work = currentWork(id);
      label = '工作交接';
      body = work ? handoff(work, data) : '';
    } else {
      const item = readFresh && (type === 'requirement' ? data?.requirement :
        (type === 'document' ? data?.documents : data?.versions)?.find(candidate => candidate.id === id));
      label = item?.title || '项目依据';
      body = item ? `<p>${escape(item.summary ?? item.goal ?? '')}</p>${exact(item.ref)}
        ${openText(item, '打开完整正文', '返回依据摘要', '返回原页')}` : '';
    }
    return `<aside class="studio-aux" data-atlas-aux-key="${escape(JSON.stringify([type, id, second]))}" aria-labelledby="studio-aux-title"><header>
      <h2 id="studio-aux-title" tabindex="-1">${escape(label)}</h2>${studioButton('关闭', 'aux-close', 'text-button')}</header>
      <div class="studio-aux-content">${body || empty('原依据目前不可访问。')}</div></aside>`;
  }

  function handoff(work, data) {
    const key = encode(work.id);
    const requirements = handoffRequirements(work, data?.projectId);
    const lastSource = list(work.sources)[0];
    const bound = workSessionBindings(work);
    const lastBound = bound.find(session => session.sessionId === activeConversationId) ?? bound[0];
    const goal = materialExcerpt(work.goal, 120);
    const sendReason = data?.capabilities?.send?.reason;
    const next = workNextStep(work);
    const open = lastBound && (openBoundConversation || (lastBound.sessionId === activeConversationId && showConversation)) ?
      studioButton(lastBound.sessionId === activeConversationId ? '打开当前对话' : '打开已绑定对话',
        'open-bound:' + key + ':' + encode(lastBound.sessionId), 'btn primary') :
      lastSource && openSession ? studioButton('回原会话', 'source-session:' + key + ':' + encode(lastSource.id), 'btn primary') :
        showConversation ? studioButton('打开当前对话', 'conversation-current', 'btn primary') : '';
    return `<div class="studio-handoff">
     <div class="studio-panel-actions studio-handoff-actions">${open}${studioButton('复制交接', 'copy-handoff:' + key, 'text-button')}</div>
     ${empty(open ? sendReason || '请在宿主对话中核对发送对象和内容。' : '当前连接无法打开原会话或当前对话。')}
     ${workConversations(work)}
     <dl class="studio-exact"><div><dt>项目</dt><dd>${escape(identity())}</dd></div><div><dt>模块</dt><dd>${escape(moduleName(work.moduleId))}</dd></div>
     <div><dt>已确认成果</dt><dd>${work.outcomes?.length ?? 0} 项</dd></div></dl>
     ${work.title !== work.goal ? `<p><strong>${escape(materialExcerpt(work.title, 120))}</strong></p>` : ''}
     <p class="studio-long-text">${escape(goal)}</p>
     ${goal !== work.goal ? `<details data-studio-disclosure="work-goal"><summary>展开完整目标</summary><p class="studio-long-text">${escape(work.goal)}</p></details>` : ''}
     ${requirements.length ? `<dl class="studio-handoff-requirements" data-handoff-requirements aria-label="交接的需求版本">
       ${requirements.map(({ label, ref }) => `<dt>${label}</dt><dd><bdi>${escape(ref.revision_id)}</bdi></dd>`).join('')}</dl>` : ''}
     <details data-studio-disclosure="work-basis"><summary>工作与固定依据</summary>${exact(work.ref)}
       ${requirements.map(({ label, ref }) => `<h3>${label}</h3>${exact(ref)}`).join('')}
       ${work.moduleRef ? `<h3>固定模块</h3>${exact(work.moduleRef)}` : ''}
       ${work.formalBinding?.taskRef ? `<h3>正式任务</h3>${exact(work.formalBinding.taskRef)}` : ''}</details>
     <div class="workface-handoff-next"><h3>接续入口</h3><p><strong>${escape(next.title)}</strong> · ${escape(next.reason)}</p></div></div>`;
  }

  async function openContinuation(work, target) {
    if (!workSessionBindings(work).some(session => session.sessionId === target)) return;
    try {
      if (target === activeConversationId && showConversation) {
        await showConversation();
        return;
      }
      if (await openBoundConversation?.(target)) return;
    } catch {
      // The durable binding remains available after a navigation failure.
    }
    if (alive) withFeedback('对话已绑定，当前未能打开。可以从工作详情再次打开。');
  }

  function workIntentKey(workId) {
    return 'xiaobai:work-conversations:' + JSON.stringify([operationScope(projection()), workId]);
  }

  function persistedWorkIntentIds(key) {
    let saved = [];
    try {
      saved = list(JSON.parse(globalThis.localStorage?.getItem(key) ?? '[]'));
    } catch { /* local storage may be blocked */ }
    const ids = [...saved, ...list(intentStorageFallback.get(key))];
    return [...new Set(ids)].filter(id => typeof id === 'string' && OBJECT_ID.test(id));
  }

  function workIntentIds(workId) {
    const data = projection();
    const owned = operationInventory.scope === operationScope(data) ? [...unresolved.values()].filter(item =>
      item.workId === workId && item.clientIntentId && item.projectId === data?.projectId && item.storeId === data?.storeId) : [];
    return [...new Set([...persistedWorkIntentIds(workIntentKey(workId)), ...owned.map(item => item.clientIntentId)])];
  }

  function rememberIntent(key, intentId, keep) {
    const ids = persistedWorkIntentIds(key).filter(id => id !== intentId);
    if (keep) ids.push(intentId);
    try {
      const storage = globalThis.localStorage;
      if (storage) {
        if (ids.length) storage.setItem(key, JSON.stringify(ids));
        else storage.removeItem(key);
        intentStorageFallback.delete(key);
        return;
      }
    } catch { /* retain on this window when storage is unavailable */ }
    if (ids.length) intentStorageFallback.set(key, ids);
    else intentStorageFallback.delete(key);
  }

  function workIntent(workId, clientIntentId, retry = false, asOf) {
    return directoryPage({ kind: SESSION_INTENT, workId, clientIntentId }, retry, asOf);
  }

  async function readWorkIntent(workId, clientIntentId, asOf) {
    const scope = operationScope(projection());
    const entry = workIntent(workId, clientIntentId, true, asOf);
    await entry?.pending;
    return alive && operationScope(projection()) === scope && entry?.status === 'available' &&
      (asOf != null || entry.asOf === String(projection()?.asOf)) ? entry.items[0] : null;
  }

  function workSessionBindings(work) {
    const data = projection();
    const local = !directoryDenied && recentBindings.get(workIntentKey(work.id))?.items;
    const authoritative = data && canReadWorkSessions(work) && directoryPage({ kind: 'work-sessions', workId: work.id, limit: 24 });
    const trusted = authoritative?.status === 'available' ? authoritative.items.filter(item =>
      item?.id === item?.sessionId && checkedPin(item.ref, 'project_work_native_binding', item.sessionId, data.projectId) &&
      checkedPin(item.workRef, 'project_work', work.id, data.projectId)) : [];
    return [...new Map([...list(work.boundSessions), ...trusted, ...(local?.values() ?? [])]
      .filter(item => item?.sessionId).map(item => [item.sessionId, item])).values()];
  }

  function rememberBinding(key, work, intent) {
    const items = recentBindings.get(key)?.items ?? new Map();
    items.set(intent.sessionId, { sessionId: intent.sessionId, ref: intent.bindingRef });
    recentBindings.set(key, { work, items });
    rememberIntent(key, intent.id, false);
  }

  function canReadWorkSessions(work) {
    return readDirectory && (projection()?.capabilities?.[RESERVE_SESSION] || work.directoryContext) &&
      checkedPin(work.ref, 'project_work', work.id, projection()?.projectId);
  }

  function canCreateWorkConversation(work) {
    return Boolean(createConversation && readDirectory && work.disposition === 'open' &&
      checkedPin(work.ref, 'project_work', work.id, projection()?.projectId) &&
      [RESERVE_SESSION, CLAIM_SESSION, RECORD_SESSION, BIND_SESSION].every(action => canSubmit(action, work.id, { intent: true })));
  }

  function workConversations(work) {
    if (!canReadWorkSessions(work)) return '';
    const key = encode(work.id);
    const bindings = workSessionBindings(work);
    const stored = workIntentIds(work.id);
    const command = (label, action, id) => studioButton(label, action + ':' + key + ':' + encode(id), 'text-button');
    const intents = stored.map(id => {
      const page = workIntent(work.id, id);
      const intent = page?.status === 'available' && page.items[0];
      if (intent?.phase === 'cancelled' || intent?.phase === 'bound') return '';
      if (intent?.phase === 'reserved') {
        return row('已预留新对话', '', (canCreateWorkConversation(work) ? command('继续这次创建', 'conversation-resume', id) : '') +
          (canSubmit(CANCEL_SESSION, work.id, { intent: true }) ? command('取消预留', 'conversation-cancel', id) : ''));
      }
      if (intent?.phase === 'native_known') {
        return row('已记录原生对话', intent.sessionId,
          canSubmit(BIND_SESSION, work.id, { intent: true }) ? command('绑定此对话', 'conversation-resume', id) : '');
      }
      const detail = ['dispatched', 'unknown'].includes(intent?.phase) ?
        '原生创建结果待核对，名额仍保留。' :
        page?.status === 'missing' ? '尚未读到建会预留。' : '正在核对这次建会的原记录。';
      return row('建会意图 ' + id, detail, command('核对建会状态', 'conversation-check', id));
    }).join('');
    const linked = bindings.map(item => row(item.sessionId, '已绑定',
      canOpenGroupSession(item.sessionId) ? command('打开这条', 'open-bound', item.sessionId) : '')).join('');
    const isCreating = creatingConversation?.workId === work.id;
    const next = canCreateWorkConversation(work) ?
      studioButton(bindings.length ? '另建对话' : '新建对话', 'conversation-new:' + key, 'btn') : '';
    return section('工作对话', (isCreating ? '<p role="status">正在核对建会和绑定记录…</p>' : '') +
      (linked || intents ? rows(linked + intents) : empty('当前未读到已绑定对话。')), next);
  }

  async function continueConversation(work, clientIntentId, mode, inline) {
    const newIntent = mode === 'new';
    const scope = operationScope(projection());
    const key = workIntentKey(work.id);
    if (!scope || creatingConversation ||
        (newIntent && !canCreateWorkConversation(work)) ||
        (!newIntent && !workIntentIds(work.id).includes(clientIntentId))) return;
    const operation = { workId: work.id, clientIntentId };
    creatingConversation = operation;
    const currentScope = () => alive && operationScope(projection()) === scope && isWriteScopeCurrent?.() !== false &&
      (!inline || inline.current());
    const write = (action, workRef, extra = {}) => mutate(action, { workRef, clientIntentId, ...extra },
      { object: work.id, conversation: operation, current: currentScope });
    let bound;
    try {
      let intent;
      if (newIntent) {
        rememberIntent(key, clientIntentId, true);
        const reserved = await write(RESERVE_SESSION, work.ref);
        if (reserved.error && reserved.status >= 400 && reserved.status < 500) rememberIntent(key, clientIntentId, false);
        if (!reserved.receipt || !currentScope()) return;
        intent = await readWorkIntent(work.id, clientIntentId, commitWatermark(reserved.receipt));
      } else {
        if (mode === 'check') await reload();
        intent = await readWorkIntent(work.id, clientIntentId);
      }
      if (!intent || !currentScope()) return;
      if (mode === 'check') {
        if (['dispatched', 'unknown'].includes(intent.phase) && createConversation && available(RECORD_SESSION)) {
          try {
            const recorded = await createConversation({ action: 'reconcile', workRef: intent.workRef,
              clientIntentId, expectedIntentRef: intent.ref });
            if (recorded && currentScope()) {
              await reload();
              intent = await readWorkIntent(work.id, clientIntentId, commitWatermark(recorded));
            }
          } catch {
            if (currentScope()) withFeedback('原生对话记录暂不可核对。');
          }
        }
        if (intent?.phase === 'bound' && currentScope()) {
          rememberBinding(key, work, intent);
          await inline?.onBound?.(intent);
        }
        return;
      }
      if (mode === 'cancel') {
        if (intent.phase !== 'reserved') return;
        const cancelled = await write(CANCEL_SESSION, intent.workRef, { expectedIntentRef: intent.ref });
        if (cancelled.receipt) rememberIntent(key, clientIntentId, false);
        return;
      }
      if (intent.phase === 'reserved') {
        if (!createConversation || work.disposition !== 'open' ||
            ![CLAIM_SESSION, RECORD_SESSION, BIND_SESSION].every(action =>
              canSubmit(action, work.id, { intent: true, owner: operation }))) return;
        const claimed = await write(CLAIM_SESSION, intent.workRef, { expectedIntentRef: intent.ref });
        if (claimed.receipt?.dispatchGranted !== true || !currentScope()) return;
        const dispatch = await readWorkIntent(work.id, clientIntentId, commitWatermark(claimed.receipt));
        if (!currentScope() || dispatch?.phase !== 'dispatched') return;
        let recorded;
        try {
          recorded = await createConversation({ workRef: dispatch.workRef, clientIntentId, expectedIntentRef: dispatch.ref });
        } catch {
          if (currentScope()) {
            await reload();
            await readWorkIntent(work.id, clientIntentId);
            withFeedback('新对话建立结果待核对。可从此工作查看原建会意图。');
          }
          return;
        }
        if (!currentScope()) return;
        await reload();
        intent = await readWorkIntent(work.id, clientIntentId, commitWatermark(recorded));
      }
      if (!currentScope() || intent?.phase !== 'native_known') return;
      const result = await write(BIND_SESSION, intent.workRef, { expectedIntentRef: intent.ref, sessionId: intent.sessionId });
      if (!result.receipt || !currentScope()) return;
      bound = await readWorkIntent(work.id, clientIntentId, commitWatermark(result.receipt));
      if (bound?.phase !== 'bound' || !currentScope()) return;
      rememberBinding(key, work, bound);
      setFeedback('新对话已绑定到此工作。', true);
    } finally {
      creatingConversation = null;
      if (alive) render();
    }
    if (bound?.phase === 'bound' && currentScope()) {
      if (inline) await inline.onBound?.(bound);
      else if (route?.id === work.id) await openContinuation(work, bound.sessionId);
    }
  }

  async function readResultBasis(ref, data) {
    if (!ref || !readRecord) return null;
    try {
      const result = await readRecord(ref, String(data.asOf));
      if (result?.schema === 'project-continuity-record/1' && result.projectId === data.projectId &&
          result.storeId === data.storeId && String(result.asOf) === String(data.asOf) && sameExactRef(result.ref, ref)) {
        return result.record;
      }
    } catch { /* The form can still confirm the ordinary work result. */ }
    return null;
  }

  function resultDialog(work, item, current) {
    const options = pendingWorkResultOptions(work, item);
    if (!options.length) return;
    const data = projection();
    if (!data) return;
    const openedRoute = route;
    const stillAtResult = () => (current ? current() : route === openedRoute) &&
      operationScope(projection()) === operationScope(data);
    const fixedRef = work.documentRefs?.projectRequirementRef ?? null;
    const requirementRef = checkedPin(fixedRef, 'business_requirement', 'overview', data.projectId) ? fixedRef : null;
    const createdInput = checkedPin(work.basisRef, 'business_requirement', 'overview', data.projectId) ? work.basisRef : null;
    const currentRequirement = sameExactRef(requirementRef, data.requirement?.ref) ? data.requirement : null;
    const architectureRef = list(data.documents).find(document => document.kind === 'architecture' &&
      document.source === 'project-document' && document.scope === 'project' && !document.moduleId &&
      checkedPin(document.ref, 'project_document', 'project.architecture', data.projectId))?.ref;
    const basis = requirementRef ? refText(requirementRef) +
      (currentRequirement || !data.requirement?.ref ? '' : ' · 工作固定旧版') :
      createdInput ? refText(createdInput) + ' · 实际固定版待核对' : '固定版待核对';
    const proofTargets = new Map();
    const proofOptions = (kind, items, pin) => items.map(({ id, title }) => {
      const key = `${kind}:${id}`;
      proofTargets.set(key, { targetKind: kind, targetId: id, requirementRef, ...(pin && { architectureRef: pin }) });
      return `<option value="${escape(key)}">${escape(title)}</option>`;
    }).join('');
    const group = (kind, label, items, pin) => items.length
      ? `<optgroup label="${label}">${proofOptions(kind, items, pin)}</optgroup>` : '';
    const criteriaOptions = group('criterion', '所据需求的验收标准', workProofCriteria(currentRequirement));
    const hostResults = results();
    const turn = !hostResults?.stale && list(hostResults?.items).find(turn =>
      turn.sessionId === item.sessionId && turn.endSeq === item.endSeq);
    const todo = pendingHostTodo(turn);
    const waiting = [work.waitingOn?.label, work.waitingOn?.reason].filter(Boolean).join('。') ||
      (todo ? '来源回合留下的待办 · ' + todo : '');
    const panel = dialog('确认成果', `<div class="studio-form">
      <dl class="studio-exact"><div><dt>工作</dt><dd>${escape(work.title)}</dd></div>
      <div><dt>${!requirementRef && createdInput ? '创建时项目需求' : '所据项目需求'}</dt><dd>${basis}</dd></div>
      <div><dt>未决事项</dt><dd>${escape(waiting || '当前记录未提供待验事项。')}</dd></div></dl>
      <details><summary>查看回合依据 · ${escape(item.title || '已关联回合')}</summary>
        <dl class="studio-exact"><div><dt>来源对话</dt><dd><bdi>${escape(item.sessionId)}</bdi></dd></div>
        <div><dt>来源范围</dt><dd>事件 #${escape(item.startSeq)}–${escape(item.endSeq)}</dd></div>
        ${options.includes(null) ? `<div><dt>文字成果事件</dt><dd>#${escape(item.textSeq)} · <code>${escape(item.textDigest)}</code></dd></div>` : ''}</dl>
        ${item.filesTruncated ? empty('回合来源只登记了部分文件。') : ''}${exact(item.ref)}</details>
      <label>本次确认的成果<select name="artifactPath">${options.length > 1 ? '<option selected disabled value="">选择要确认的一项</option>' : ''}${options.map(path =>
        `<option value="${escape(path ?? '')}">${escape(path ?? '会话文字成果')}</option>`).join('')}</select></label>
      ${requirementRef ? `<label>这项成果证明什么 <span>可选</span><select name="proofTarget">
        <option value="">仅确认工作成果</option>${criteriaOptions}</select></label>
        <p class="studio-caption" data-proof-availability role="status">${readRecord && (!currentRequirement || architectureRef) ? '正在读取可选范围…' : ''}</p>
        <div data-proof-fields hidden><div class="studio-form">
          <p class="studio-caption" data-proof-architecture hidden></p>
          <label>实际观测<textarea name="proofObservation" rows="3" maxlength="1600" placeholder="记下实际看到的现象或测得的数据"></textarea></label>
          <label>核对结论<select name="proofConclusion"><option value="">选择结论</option>
            ${Object.entries(workProofConclusions).map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}
          </select></label>
        </div></div>` : ''}
      <label>核对说明 <span>可选</span><textarea name="note" maxlength="1600"></textarea></label>
      <p data-error role="alert"></p><div class="modal-actions"><button type="button" data-dialog-apply class="btn primary">记录用户确认</button></div></div>`, async panel => {
      const selection = panel.querySelector('[name="artifactPath"]');
      const artifactPath = selection.value || null;
      if (selection.selectedOptions?.[0]?.disabled || !options.includes(artifactPath)) {
        panel.querySelector('[data-error]').textContent = '请选择此次回合中待确认的一项成果。';
        return;
      }
      const note = panel.querySelector('[name="note"]').value.trim();
      const proofTarget = panel.querySelector('[name="proofTarget"]')?.value;
      let proof;
      if (proofTarget) {
        const target = proofTargets.get(proofTarget);
        const observation = panel.querySelector('[name="proofObservation"]').value.trim();
        const conclusion = panel.querySelector('[name="proofConclusion"]').value;
        if (!target || !observation || !Object.hasOwn(workProofConclusions, conclusion)) {
          panel.querySelector('[data-error]').textContent = '请选择证明范围，填写实际观测并给出核对结论。';
          return;
        }
        proof = { ...target, observation, conclusion };
      }
      const result = await mutate('confirm-work-result', { workRef: work.ref, sourceRef: item.ref, artifactPath, note,
        ...(proof && { proof }) },
        { object: work.id, current: () => stillAtResult() && panel.isConnected !== false,
          panel: current && panel, after: () => closeDialog(panel) });
      if (result.error) panel.querySelector('[data-error]').textContent = result.error;
    });
    const field = panel?.querySelector('[name="proofTarget"]');
    if (!field) return panel;
    field.addEventListener('change', () => {
      const target = proofTargets.get(field.value);
      const architecture = panel.querySelector('[data-proof-architecture]');
      panel.querySelector('[data-proof-fields]').hidden = !target;
      architecture.hidden = !target?.architectureRef;
      architecture.textContent = target?.architectureRef ? `所据产品架构 ${target.architectureRef.revision_id}` : '';
    });
    void Promise.all([
      currentRequirement ? null : readResultBasis(requirementRef, data),
      readResultBasis(architectureRef, data),
    ]).then(([olderRequirement, architecture]) => {
      if (!stillAtResult() || panel.isConnected === false) return;
      if (olderRequirement) field.insertAdjacentHTML('beforeend', group('criterion', '所据需求的验收标准', workProofCriteria(olderRequirement)));
      if (architecture && sameExactRef(architecture.projectRequirementRef, requirementRef)) {
        const { objects, invalid } = parseProductDeclaration(architecture.body);
        if (!invalid) field.insertAdjacentHTML('beforeend', group('object', '产品对象', objects, architectureRef));
      }
      panel.querySelector('[data-proof-availability]').textContent = proofTargets.size ? '' : '所据版本暂未读到可选的验收项或产品对象。';
    });
    return panel;
  }

  async function attachDialog(work, cursor, inline) {
    const sourceRoute = route;
    const current = inline?.current ?? (() => route === sourceRoute);
    let page;
    if (readSources) {
      try { page = await readSources(cursor); }
      catch { if (alive && current()) notify('当前项目的宿主回合暂不可读。'); return; }
    } else page = results();
    if (!alive || !current() || !canSubmit('attach-work-source', work.id)) return;
    const candidates = list(page?.items).filter(item => typeof item?.sessionId === 'string' &&
      (!inline?.sessionId || item.sessionId === inline.sessionId) &&
      Number.isSafeInteger(item.endSeq) && (item.sessionId === activeConversationId ||
        !work.sources?.some(source => source.sessionId === item.sessionId && source.endSeq === item.endSeq)));
    const older = page?.nextCursor ? (inline?.button ?? studioButton)('读取下一批回合',
      'attach-more:' + encode(work.id) + ':' + encode(page.nextCursor), 'btn') : '';
    if (!candidates.length) {
      dialog('关联已有回合', `<p>${page?.limited ? '当前批次的回合未全部读到。' : '当前批次没有可选回合。'}</p>
        <div class="studio-panel-actions">${older}${inline ? '' : button('查看工作区成果', 'navigate:host-results', 'btn')}</div>`);
      return;
    }
    dialog('关联已有回合', `<div class="studio-form"><label>选择实际宿主回合<select name="source">
      ${candidates.map((item, index) => `<option value="${index}">${escape(item.request?.text || '宿主回合')} · #${escape(item.endSeq)}</option>`).join('')}
      </select></label>${candidates.some(item => item.sessionId === activeConversationId)
        ? '<label>交接方式<select name="shareRequest"><option value="">仅关联回合</option><option value="share">共享当前对话的原用户输入</option><option value="correct">共享为用户纠正，修订前暂停相关派发</option></select></label>' : ''}
      ${page?.limited ? empty('部分来源可能未包含在本批。') : ''}<p data-error role="alert"></p><div class="modal-actions">${older}
      <button type="button" data-dialog-apply class="btn primary">关联这个回合</button></div></div>`, async panel => {
      const item = candidates[Number(panel.querySelector('select').value)];
      if (!item) return;
      const sharing = panel.querySelector('[name="shareRequest"]')?.value;
      const shareRequest = sharing === 'share' || sharing === 'correct';
      if (shareRequest && item.sessionId !== activeConversationId) {
        panel.querySelector('[data-error]').textContent = '请选择当前对话的回合，或取消共享原用户输入。';
        return;
      }
      const result = await mutate('attach-work-source', { workRef: work.ref, sourceSession: item.sessionId, endSeq: item.endSeq,
        ...(shareRequest ? { shareRequest: true } : {}), ...(sharing === 'correct' ? { requiresRevision: true } : {}) },
        { object: work.id, current: () => current() && panel.isConnected !== false,
          panel: inline && panel, after: () => closeDialog(panel) });
      if (result.error) panel.querySelector('[data-error]').textContent = result.error;
    });
  }

  function endDialog(work, current) {
    dialog('结束工作', `<div class="studio-form"><p>结束「${escape(work.title)}」的安排，保留既有来源及成果确认。</p>
      <label>结束说明 <span>可选</span><textarea name="reason" maxlength="2000"></textarea></label><p data-error role="alert"></p>
      <div class="modal-actions"><button type="button" data-dialog-apply class="btn primary">结束安排</button></div></div>`, async panel => {
      const reason = panel.querySelector('[name="reason"]').value.trim();
      const result = await mutate('end-work', { workRef: work.ref, reason }, {
        object: work.id, current: current && (() => current() && panel.isConnected !== false), panel: current && panel,
        after() { lastEndedWork = work.id; closeDialog(panel); },
      });
      if (result.error) panel.querySelector('[data-error]').textContent = result.error;
    });
  }

  function addModule(current) {
    const modules = visibleModules(projection());
    const options = modules.map(item => `<option value="${escape(item.id)}">${escape(item.name)}</option>`).join('');
    dialog('添加模块', `<div class="studio-form">
      <label>模块名称<input name="name" maxlength="160"></label>
      <label>职责<textarea name="responsibility" maxlength="2000"></textarea></label>
      <details><summary>父模块和依赖</summary><label>父模块<select name="parentId"><option value="">顶层</option>${options}</select></label>
        <fieldset class="studio-dependencies"><legend>直接依赖</legend>${modules.map(item => `<label>
        <input type="checkbox" name="dependency" value="${escape(item.id)}">${escape(item.name)}</label>`).join('')}</fieldset></details>
      <p data-error role="alert"></p><div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>保存模块</button></div></div>`, async panel => {
      const value = name => panel.querySelector(`[name="${name}"]`).value.trim();
      const name = value('name'), responsibility = value('responsibility');
      const error = panel.querySelector('[data-error]');
      if (!name || !responsibility) { error.textContent = '请填写模块名称和职责。'; return; }
      const result = await mutate('save-business-module', { name, responsibility, parentId: value('parentId') || null,
        dependencies: Array.from(panel.querySelectorAll('[name="dependency"]:checked'), input => input.value) },
      { current: current && (() => current() && panel.isConnected !== false), panel: current && panel,
        after: () => closeDialog(panel) });
      if (result.error) error.textContent = result.error;
    });
  }

  function presentModulePath(module) {
    return [...module.parentPath.map(parent => parent.title), module.name].filter(Boolean).join(' / ');
  }

  function moduleChoiceLabel(module) {
    const id = module.id.length > 12 ? '…' + module.id.slice(-12) : module.id;
    return [presentModulePath(module), id].filter(Boolean).join(' · ');
  }

  function editModule(module, current) {
    if (module.archived) return;
    const originalParent = module.parentPath.at(-1);
    let parent = module.parentId ? { id: module.parentId,
      label: originalParent?.id === module.parentId ? module.parentPath.map(item => item.title).join(' / ') :
        '原上级资料待核对 · ' + module.parentId } : null;
    const originalDependencies = list(module.dependencies);
    const dependencies = new Map(originalDependencies.map(id => [id, { id, label: id }]));
    const scope = operationScope(projection());
    let ticket = 0;
    let draftBase = module;
    let conflict;
    const panel = dialog('编辑模块说明', `<div class="studio-form">
      <label>模块名称<input name="name" value="${escape(module.name ?? '')}" ${module.presentationRef ? '' : 'disabled'}></label>
      <label>职责<textarea name="responsibility" ${module.ref ? '' : 'disabled'}>${escape(module.responsibility ?? '')}</textarea></label>
      ${module.requirementRef ? `<p>项目依据 · 沿用 ${refText(module.requirementRef)}</p>` : ''}
      <details data-module-options><summary>上级和直接依赖</summary>
        <p>上级 <span data-module-parent>${escape(parent?.label ?? '顶层')}</span>
        ${module.presentationRef ? '<button type="button" class="text-button" data-module-top>移到顶层</button>' : ''}</p>
        <div data-module-picked></div>
        <div><input name="moduleSearch" aria-label="按名称或 ID 查找模块" maxlength="160" autocomplete="off">
        <button type="button" class="btn" data-module-search>查找模块</button></div>
        <div data-module-results aria-live="polite"></div>
      </details>
      <div data-module-conflict></div><p data-error role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>保存模块</button></div></div>`, async form => {
      const error = form.querySelector('[data-error]');
      const input = { moduleId: module.id, changes: {} };
      const { changes } = input;
      const name = form.querySelector('[name="name"]').value.trim();
      const responsibility = form.querySelector('[name="responsibility"]').value.trim();
      if (draftBase.presentationRef && name !== (draftBase.name ?? '').trim()) changes.name = name;
      if (draftBase.ref && responsibility !== (draftBase.responsibility ?? '').trim()) changes.responsibility = responsibility;
      if (draftBase.presentationRef && (parent?.id ?? null) !== (draftBase.parentId ?? null)) {
        changes.parentId = parent?.id ?? null;
        if (parent) input.targetPresentationRef = parent.presentationRef;
      }
      const baseline = list(draftBase.dependencies);
      const added = [...dependencies.keys()].filter(id => !baseline.includes(id));
      const removed = baseline.filter(id => !dependencies.has(id));
      if (draftBase.ref && added.length) {
        changes.addDependencies = added;
        input.targetModuleRefs = added.map(id => dependencies.get(id)?.ref);
      }
      if (draftBase.ref && removed.length) changes.removeDependencies = removed;
      if (Object.hasOwn(changes, 'name') && (!name || countCharacters(name) > 160)) {
        error.textContent = '模块名称须填写，最多 160 字。'; return;
      }
      if (Object.hasOwn(changes, 'responsibility') && (!responsibility || countCharacters(responsibility) > 2400)) {
        error.textContent = '职责须填写，最多 2400 字。'; return;
      }
      if ((added.length || removed.length) && dependencies.size > 20) {
        error.textContent = '直接依赖最多 20 项。'; return;
      }
      if ((changes.parentId && !input.targetPresentationRef) || input.targetModuleRefs?.some(ref => !ref)) {
        error.textContent = '请选择可核对版本的目标模块。'; return;
      }
      if (!Object.keys(changes).length) { error.textContent = '未修改模块。'; return; }
      if (conflict || !sameScope()) return;
      if (Object.hasOwn(changes, 'name') || Object.hasOwn(changes, 'parentId')) input.expectedPresentationRef = draftBase.presentationRef;
      if (Object.hasOwn(changes, 'responsibility') || added.length || removed.length) input.expectedModuleRef = draftBase.ref;
      const result = await submitModulePatch(input, form, sameScope, Boolean(current));
      if (!result?.error || !sameScope()) return;
      error.textContent = result.error;
      if (!['STALE_REVISION', 'CONFLICT'].includes(result.code) && result.status !== 409) return;
      const latest = await readModuleContext(module.id, undefined, true);
      if (!latest || !sameScope()) return;
      conflict = { current: latest, changes };
      form.querySelector('[data-module-conflict]').innerHTML = moduleConflict(draftBase, latest, changes);
    });
    if (!panel?.querySelector) return;
    function sameScope() {
      return alive && (!current || current()) && panel?.isConnected !== false && operationScope(projection()) === scope;
    }
    function renderPicked() {
      panel.querySelector('[data-module-parent]').textContent = parent?.label ?? '顶层';
      panel.querySelector('[data-module-picked]').innerHTML = '<p>已选直接依赖</p>' + (dependencies.size ?
        rows([...dependencies.values()].map(item => row(item.label, '',
          module.ref ? `<button type="button" class="text-button" data-module-remove="${escape(item.id)}">移除此依赖</button>` : '')).join('')) :
        empty('无直接依赖。'));
    }
    let options = new Map();
    let search = '';
    async function loadOptions(cursor) {
      if (!cursor) search = panel.querySelector('[name="moduleSearch"]').value.trim();
      const request = ++ticket;
      const results = panel.querySelector('[data-module-results]');
      const asOf = draftBase.asOf;
      const page = directoryPage({ kind: 'modules', limit: 12, ...(search ? { search } : {}), ...(cursor ? { cursor } : {}) },
        false, asOf);
      results.textContent = '正在读取候选模块…';
      await page?.pending;
      if (!sameScope() || request !== ticket) return;
      if (page?.status !== 'available') { results.textContent = '候选模块暂不可读。'; return; }
      const candidates = await Promise.all(page.items.filter(item => item?.id !== module.id && !item.archived)
        .map(item => readModuleContext(item.id, asOf)));
      if (!sameScope() || request !== ticket) return;
      options = new Map(candidates.filter(item => item && !item.archived).map(item => [item.id, item]));
      const control = (name, label, id) =>
        `<button type="button" class="text-button" data-module-${name}="${escape(id)}">${label}</button>`;
      results.innerHTML = (options.size ? rows([...options.values()].map(item => row(
        moduleChoiceLabel(item), materialExcerpt(item.responsibility),
        (module.presentationRef && item.presentationRef ? control('set-parent', '设为上级', item.id) : '') +
        (module.ref && item.ref ? control('add', '加入依赖', item.id) : ''))).join('')) : empty('本页没有可选模块。')) +
        (page.nextCursor ? control('more', '下一批模块', page.nextCursor) : '');
    }
    panel.querySelector('[data-module-options]')?.addEventListener('toggle', event => {
      if (event.target.open && ticket === 0) void loadOptions();
    });
    panel.addEventListener('click', event => {
      const target = event.target.closest?.('button');
      if (!target || !sameScope()) return;
      const keys = target.dataset;
      if (Object.hasOwn(keys, 'moduleSearch')) void loadOptions();
      else if (keys.moduleMore) void loadOptions(keys.moduleMore);
      else if (Object.hasOwn(keys, 'moduleReviewCurrent') && conflict) {
        const { current, changes } = conflict;
        const nextParent = Object.hasOwn(changes, 'parentId') ? parent : current.parentId && {
          id: current.parentId, label: current.parentPath.map(item => item.title).join(' / ') || current.parentId,
        };
        const nextDependencies = new Map(list(current.dependencies).filter(id => !list(changes.removeDependencies).includes(id))
          .map(id => [id, dependencies.get(id) ?? { id, label: id }]));
        for (const id of list(changes.addDependencies)) nextDependencies.set(id, dependencies.get(id));
        if (!Object.hasOwn(changes, 'name')) panel.querySelector('[name="name"]').value = current.name ?? '';
        if (!Object.hasOwn(changes, 'responsibility')) panel.querySelector('[name="responsibility"]').value = current.responsibility ?? '';
        parent = nextParent;
        dependencies.clear();
        for (const [id, item] of nextDependencies) dependencies.set(id, item);
        draftBase = current;
        conflict = null;
        panel.querySelector('[data-module-conflict]').textContent = '';
        panel.querySelector('[data-error]').textContent = '';
        renderPicked();
        if (panel.querySelector('[data-module-options]')?.open) void loadOptions();
      } else if (Object.hasOwn(keys, 'moduleTop') || keys.moduleRemove || keys.moduleSetParent || keys.moduleAdd) {
        const option = options.get(keys.moduleSetParent ?? keys.moduleAdd);
        if (Object.hasOwn(keys, 'moduleTop')) parent = null;
        else if (keys.moduleRemove) dependencies.delete(keys.moduleRemove);
        else if (option) {
          const selection = { ...option, label: moduleChoiceLabel(option) };
          if (keys.moduleSetParent && option.presentationRef) parent = selection;
          if (keys.moduleAdd && option.ref) dependencies.set(option.id, selection);
        }
        renderPicked();
      }
    });
    renderPicked();
  }

  function moduleConflict(opened, current, changes) {
    const display = (module, change) => [change?.name ?? module.name, change?.responsibility ?? module.responsibility,
      '上级 ' + ((change && Object.hasOwn(change, 'parentId') ? change.parentId : module.parentId) ?? '顶层'),
      '直接依赖 ' + list(module.dependencies).filter(id => !list(change?.removeDependencies).includes(id))
        .concat(list(change?.addDependencies)).join('、')].filter(Boolean).join(' · ');
    return rows(row('打开时', display(opened)) + row('当前', display(current)) + row('我的修改', display(opened, changes))) +
      '<button type="button" class="btn" data-module-review-current>使用当前版本作为编辑依据</button>';
  }

  async function submitModulePatch(input, panel, current, inline) {
    const scope = operationScope(projection());
    return mutate(PATCH_MODULE, input, { object: input.moduleId, current, panel: inline && panel, async after(receipt) {
      const updated = await readModuleAfterWrite(input.moduleId, receipt);
      if (!alive || operationScope(projection()) !== scope) return;
      if (!updated || (input.expectedModuleRef && !updated.ref) ||
          (input.expectedPresentationRef && !updated.presentationRef)) {
        withFeedback('模块已保存，提交水位的模块版本暂不可核对。');
        return;
      }
      closeDialog(panel);
      setFeedback('模块已保存。' + presentModulePath(updated), true);
      render();
    } });
  }

  function archiveModule(module) {
    const openWorks = list(projection()?.works).filter(work => work.moduleId === module.id && work.disposition === 'open');
    const action = module.archived ? '恢复显示' : '归档模块';
    const detail = module.archived ? '模块将回到当前业务目录。' :
      `已读取到 ${openWorks.length} 项开放工作。归档后仍能查看历史工作，但不能在此模块建立新工作。`;
    dialog(action, `<p>${escape(module.name)}</p><p>${detail}</p><p data-error role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>${action}</button></div>`, async panel => {
      const result = await submitModulePatch({ moduleId: module.id, expectedPresentationRef: module.presentationRef,
        changes: { archived: !module.archived } }, panel);
      if (result.error) panel.querySelector('[data-error]').textContent = result.error;
    });
  }

  function decideImpact(item) {
    dialog('处理版本影响', `<div class="studio-form"><p>${escape(item.reason)}</p>
      <label>处置<select name="decision">${Object.entries(impactChoice).map(([id, label]) =>
        `<option value="${id}" ${id === item.decision?.disposition ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <label>理由<textarea name="reason" maxlength="2000">${escape(item.decision?.reason ?? '')}</textarea></label>
      <p data-error role="alert"></p><div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>记录处置</button></div></div>`, async panel => {
      const reason = panel.querySelector('[name="reason"]').value.trim();
      const error = panel.querySelector('[data-error]');
      if (!reason) { error.textContent = '请填写处置理由。'; return; }
      const result = await mutate('decide-business-impact', { targetRef: item.ref, basisRef: item.currentBasisRef,
        ...(item.kind === 'work-input' ? { fixedInputRef: item.basisRef } : {}),
        expectedRef: item.decision?.ref ?? null, disposition: panel.querySelector('select').value, reason },
      { object: item.id, after: () => closeDialog(panel) });
      if (result.error) error.textContent = result.error;
    });
  }

  function finishPreparation(work, preparation, create) {
    const action = create ? 'create-formal-root' : 'discard-formal-preparation';
    const label = create ? '建立正式任务草案' : '放弃准备';
    const workRef = work.ref;
    const preparationRef = preparation.ref;
    dialog(label, `<p>${escape(work.title)}</p><p>${create ?
      '建立后可从本工作查看和继续正式任务。下一步是核对需求和设计。' :
      '准备会保留为历史，仍可在原工作继续对话。'}</p>
      <p data-error role="alert" tabindex="-1"></p><div class="modal-actions">
      <button type="button" class="btn primary" data-dialog-apply>${label}</button></div>`, async panel => {
      const apply = panel.querySelector('[data-dialog-apply]');
      const error = panel.querySelector('[data-error]');
      const latest = currentWork(work.id);
      if (!latest || !canSubmitFormal(action, latest) || latest.ref.digest !== workRef.digest ||
          readyPreparation(latest)?.ref.digest !== preparationRef.digest) {
        error.textContent = '当前准备或连接已经改变，请返回协作页核对。';
        error.focus();
        return;
      }
      apply.disabled = true;
      const result = await mutate(action, { workRef, preparationRef }, { object: work.id });
      if (!panel.isConnected) return;
      if (result.receipt || formalLocked(work)) closeDialog(panel);
      else {
        apply.disabled = false;
        error.textContent = result.error;
        error.focus();
      }
    });
  }

  function beginBasis(proposal) {
    const data = projection();
    if (!basis) {
      const item = data?.requirement;
      const initial = proposal ?? item;
      const requested = proposal ? list(proposal.modules) : list(data?.businessModules).slice(0, 16);
      basis = { expectedRef: item?.ref ?? null, title: initial?.title ?? '', goal: initial?.goal ?? '', scope: initial?.scope ?? '',
        criteria: list(initial?.criteria).join('\n'), nonGoals: list(initial?.nonGoals).join('\n'),
        reviewCurrent: Boolean(proposal), modules: requested.map(module => {
          const current = proposal && module.id ? currentModule(module.id) : module;
          return { ...(module.id ? { id: module.id, expectedRef: current?.semanticRef ?? current?.ref,
            expectedPresentationRef: current?.presentationRef } : {}),
            name: module.name, responsibility: module.responsibility,
            parentId: Object.hasOwn(module, 'parentId') ? module.parentId : current?.parentId,
            dependencies: list(Object.hasOwn(module, 'dependencies') ? module.dependencies : current?.dependencies) };
        }) };
    }
    const previousLocation = route;
    route = null;
    void navigate('requirements', { studio: true, previousLocation });
    focus('.studio-basis-form input:not([type=checkbox])');
  }

  function openIntake(material = false) {
    intake ??= { text: '', source: null };
    if (!material && intakeWasAdopted(projection())) intake.revising = true;
    basis = null;
    const previousLocation = route;
    route = null;
    auxiliary = null;
    void navigate('requirements', { studio: true, previousLocation });
    focus(material ? ['.atlas-source-paper h2', '.atlas-candidate h2', '.studio-page-head h1', '#kw-main'] :
      ['.studio-intake-form textarea', '.atlas-candidate h2', '.atlas-source-paper h2', '.studio-page-head h1', '#kw-main']);
  }

  async function importIntake(cursor) {
    if (!readSources) return;
    intake ??= { text: '', source: null };
    const active = intake;
    let page;
    try { page = await readSources(cursor); }
    catch { if (alive && intake === active) notify('当前项目的对话来源暂不可读。'); return; }
    if (!alive || intake !== active) return;
    const items = list(page?.items);
    const next = page?.nextCursor ? studioButton('读取下一批回合', 'intake-import:' + encode(page.nextCursor), 'btn') : '';
    if (!items.length) {
      dialog('导入已有对话', empty(page?.limited ? '部分对话暂不可读。' : '当前批次没有可导入的回合。') + next);
      return;
    }
    const panel = dialog('导入已有对话', `<div class="studio-form"><label>选择回合
      <select name="source">${items.map((item, index) =>
        `<option value="${index}">${escape(intakeSourceCaption(item))}${item.request?.text ?
          ` · ${escape(materialExcerpt(item.request.text, 36))}` : ''}</option>`).join('')}</select></label>
      <div class="atlas-import-preview" aria-live="polite" aria-label="所选回合预览">${intakeSourcePreview(items[0])}</div>
      <div class="modal-actions">${next}<button type="button" class="btn primary" data-dialog-apply>使用所选回合</button></div></div>`, panel => {
      const item = items[Number(panel.querySelector('[name="source"]').value)];
      if (!item || intake !== active) return;
      intake.source = { sessionId: item.sessionId, endSeq: item.endSeq,
        title: materialExcerpt(item.request?.text) || '宿主回合', caption: intakeSourceCaption(item) };
      closeDialog(panel);
      render();
    });
    const selector = panel.querySelector('[name="source"]');
    const preview = panel.querySelector('.atlas-import-preview');
    selector.addEventListener('change', () => { preview.innerHTML = intakeSourcePreview(items[Number(selector.value)]); });
    selector.focus({ preventScroll: true });
  }

  async function openPlanningSession(record) {
    const digest = record?.ref?.digest;
    if (!digest || !createConversation || !openSession) {
      notify('当前连接无法新建规划会话。');
      return;
    }
    if (planningSession?.creating) return;
    if (planningSession?.digest !== digest) planningSession = { digest };
    const planner = planningSession;
    if (planner.creationUnconfirmed) return;
    if (!planner.sessionId) {
      planner.creating = true;
      render();
      try {
        const target = await createConversation();
        if (typeof target !== 'string' || !target || target === activeConversationId) {
          throw Object.assign(new Error('未收到新会话标识'), { creationUnconfirmed: true });
        }
        planner.sessionId = target;
      } catch (error) {
        planner.creationUnconfirmed = Boolean(error.creationUnconfirmed);
        if (alive) notify(planner.creationUnconfirmed ?
          '规划会话建立结果待核对。请查看宿主会话列表。' : '暂时无法开始建立规划会话。');
        return;
      } finally {
        planner.creating = false;
        if (alive) render();
      }
    }
    if (!alive || projection()?.intake?.ref?.digest !== digest) return;
    try {
      await openSession(planner.sessionId);
    } catch {
      if (alive) notify('规划会话已建立，当前未能打开。可再次打开这个会话。');
    }
  }

  async function openIntakeConversation(record) {
    const source = record.source;
    if (!source) {
      await openPlanningSession(record);
      return;
    }
    try {
      if (source.sessionId && source.sessionId === activeConversationId && showConversation) {
        await showConversation();
        return;
      }
      if (source.sessionId && openSession) {
        await openSession(source.sessionId);
        return;
      }
    } catch {
      // Keep the imported source so the user can try opening that same conversation again.
    }
    if (alive) notify('暂时无法打开原会话。');
  }

  function draftInput(proposal, data) {
    const known = list(data.businessModules);
    return { expectedRef: proposal.baseRef ?? null, draftRef: proposal.ref,
      title: proposal.title, goal: proposal.goal, scope: proposal.scope ?? '', criteria: list(proposal.criteria), nonGoals: list(proposal.nonGoals),
      modules: list(proposal.modules).map(module => {
        const { name, responsibility, parentId, dependencies } = module;
        const existing = module.id ? known.find(item => item.id === module.id) : undefined;
        return { name, responsibility,
          ...(Object.hasOwn(module, 'parentId') ? { parentId } : {}),
          ...(Object.hasOwn(module, 'dependencies') ? { dependencies } : {}),
          ...(module.id ? { id: module.id, expectedRef: module.expectedRef ?? existing?.semanticRef ?? existing?.ref,
            expectedPresentationRef: module.expectedPresentationRef ?? existing?.presentationRef } : {}) };
      }) };
  }

  async function publishCandidate(includeModules = true, confirmedDraft, confirmedInput) {
    const data = projection();
    if (reviewNativeDraft && activationDraft(data)) return reviewNativeDraft();
    const draft = editedCandidate(currentDraft(data));
    if (!draft || (confirmedDraft && confirmedDraft !== draft.ref.digest)) return;
    if ((draft.baseRef?.digest ?? null) !== (data.requirement?.ref?.digest ?? null)) return;
    const input = draftInput(draft, data);
    if (confirmedInput && confirmedInput !== JSON.stringify(input)) {
      notify('候选内容已变化，请重新核对发布内容。');
      return;
    }
    if (!includeModules) input.modules = [];
    const first = !data.requirement;
    await mutate('publish-basis', input, { after(receipt) {
      intake = null;
      candidateChanges = null;
      candidateEdit = null;
      if (!first) return;
      const refs = list(receipt?.object_refs);
      const fresh = projection()?.requirement?.ref;
      if (!fresh || !refs.some(ref => ['project_id', 'object_type', 'object_id', 'revision_id']
        .every(field => ref[field] === fresh[field]))) return;
      const suggested = visibleModules(projection()).filter(module => refs.some(ref =>
        ref.object_type === 'business_module' && ref.object_id === module.id) ||
        input.modules.some(proposal => proposal.id === module.id));
      firstWorkModuleId = suggested.length === 1 ? suggested[0].id : null;
      if (route || !confirmedDraft) return;
      void navigate('overview');
      focus('[data-action^="project-studio:start:"]');
    } });
  }

  function previewPublishCandidate() {
    const data = projection();
    if (reviewNativeDraft && activationDraft(data)) return reviewNativeDraft();
    const draft = editedCandidate(currentDraft(data));
    if (!draft || !canSubmit('publish-basis') || !dialog ||
        (draft.baseRef?.digest ?? null) !== (data.requirement?.ref?.digest ?? null)) return;
    const input = draftInput(draft, data);
    const modules = input.modules;
    const groupLabels = modules.map(module => (module.id ? '沿用模块 · ' : '新增模块 · ') + module.name);
    dialog('核对后发布项目需求', `<div class="studio-form">
      <p><strong>${escape(draft.title)}</strong></p><p class="studio-long-text">${escape(draft.goal)}</p>
      <p>${data.requirement ? '本次发布将修订现行需求 ' + refText(data.requirement.ref) : '本次发布将建立项目现行需求。'}</p>
      ${modules.length ? textList(groupLabels) + '<label><input type="checkbox" name="includeModules" checked> 同时保存以上模块</label>' : ''}
      <div class="studio-panel-actions"><button type="button" class="btn primary" data-dialog-apply>确认并发布</button></div></div>`, panel => {
      const include = panel.querySelector('[name="includeModules"]')?.checked ?? true;
      closeDialog(panel);
      return publishCandidate(include, draft.ref.digest, JSON.stringify(input));
    });
  }

  function inlineUnavailable(action, work) {
    const detail = work ? [work.title, work.goal].filter(Boolean).join('\n') : '';
    const guarded = isWriteScopeCurrent?.() === false || read().workspaceRead?.stale;
    dialog(guarded ? '核对当前连接' : '当前操作暂不可用',
      `<div class="studio-form"><p>${escape(guarded ? limitation(action) : !available(action) ?
        '当前为只读连接，暂时无法执行此操作。' : limitation(action))}</p>
        ${detail ? `<label>可复制的任务说明<textarea readonly rows="4">${escape(detail)}</textarea></label>` : ''}</div>`);
  }

  async function appendInlineRecovery(panel, action, object, current, recovery) {
    await operationInventory.pending;
    if (!current() || panel.isConnected === false || !panel.ownerDocument || panel.querySelector('[data-inline-operations]')) return;
    const key = mutationKey(action, object);
    if (![...unresolved.keys()].some(name => name === key || name.startsWith(key + '#'))) return;
    const region = panel.ownerDocument.createElement('div');
    region.innerHTML = '<p data-inline-state role="status"></p><div data-inline-operations></div>';
    panel.querySelector('[data-error]')?.after(region);
    bindInlineOperations(panel, action, object, current, recovery);
  }

  function inlineOperationControls(action, object, current, recovery) {
    const panel = dialog('核对原操作', '<div class="studio-form"><p data-inline-state role="status"></p><div data-inline-operations></div></div>');
    bindInlineOperations(panel, action, object, current, recovery);
  }

  function bindInlineOperations(panel, action, object, current, recovery) {
    const scope = operationScope(projection());
    const name = mutationKey(action, object);
    const matches = () => [...unresolved].filter(([key, item]) =>
      operationScope(item) === scope && (key === name || key.startsWith(name + '#')) &&
      (!recovery || recovery.matches(item)));
    const status = panel?.querySelector('[data-inline-state]');
    const controls = panel?.querySelector('[data-inline-operations]');
    if (!status || !controls) return;
    function draw() {
      const operations = matches();
      status.textContent = operations.length ? '请核对原提交结果，再继续操作。' : feedback || '原操作已核对，可以返回继续。';
      controls.innerHTML = operations.map(([key, item]) => `<button type="button" class="btn" data-inline-operation="${escape(key)}">
        ${item.submitted === false ? '撤销未提交的登记' : '核对原操作'}</button>`).join('');
    }
    controls.addEventListener('click', async event => {
      const key = event.target.closest('[data-inline-operation]')?.dataset.inlineOperation;
      const operation = matches().find(([name]) => name === key)?.[1];
      if (!current() || !operation || pending) return;
      event.target.disabled = true;
      if (operation.submitted === false) await cancelOperation(key, recovery);
      else await check(key, recovery);
      if (current() && panel.isConnected !== false) { draw(); status.focus(); }
    });
    draw();
  }

  function inlineBasis(action, current) {
    const data = projection();
    const material = action === 'save-basis-intake';
    const saved = material ? data.intake : data.requirement;
    const type = material ? 'business_requirement_intake' : 'business_requirement';
    if (saved && !checkedPin(saved.ref, type, 'overview', data.projectId)) {
      return dialog('核对需求依据', '<p>当前需求版本暂不可核对。请刷新后再提交。</p>');
    }
    let expectedRef = saved?.ref ?? null;
    const fields = material
      ? '<label>需求原文<textarea name="text" rows="8" maxlength="12000"></textarea></label>'
      : `<label>需求标题<input name="title" maxlength="160" value="${escape(saved?.title ?? '')}"></label>
        <label>项目目标<textarea name="goal" rows="3" maxlength="2000">${escape(saved?.goal ?? '')}</textarea></label>
        <label>验收标准（每行一条）<textarea name="criteria" rows="4">${escape(list(saved?.criteria).join('\n'))}</textarea></label>
        <label>范围边界<textarea name="scope" rows="2" maxlength="4000">${escape(saved?.scope ?? '')}</textarea></label>
        <label>不包含内容（每行一条）<textarea name="nonGoals" rows="3">${escape(list(saved?.nonGoals).join('\n'))}</textarea></label>`;
    let reviewed;
    const panel = dialog(material ? '保存需求材料' : saved ? '修订项目需求' : '发布项目需求',
      `<div class="studio-form">${fields}<div data-inline-conflict hidden>
        <p>数据已被更新，请先核对最新内容。</p><label>当前版本<textarea data-inline-head readonly rows="4"></textarea></label>
        <button class="btn" type="button" data-inline-rebase>以当前版本继续编辑</button></div>
        <p data-error role="alert"></p><div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply>
        ${material ? '保存材料' : '发布需求'}</button></div></div>`, async panel => {
        const value = name => panel.querySelector(`[name="${name}"]`).value.trim();
        const error = panel.querySelector('[data-error]');
        const lines = name => value(name).split(/\r?\n/).map(text => text.trim()).filter(Boolean);
        const input = material ? { text: value('text'), expectedRef } : { expectedRef, title: value('title'),
          goal: value('goal'), scope: value('scope'), criteria: lines('criteria'), nonGoals: lines('nonGoals') };
        if (material ? !input.text : !input.title || !input.goal) {
          error.textContent = material ? '请填写需求原文。' : '请填写标题和项目目标。';
          return;
        }
        if (!material && [input.criteria, input.nonGoals].some(items => items.length > 12 || items.some(item => item.length > 500))) {
          error.textContent = '验收标准和不包含内容各限 12 项，每项至多 500 字。';
          return;
        }
        const checkHead = () => {
          const head = material ? projection()?.intake : projection()?.requirement;
          if (!head && !expectedRef || sameExactRef(head?.ref, expectedRef)) return true;
          reviewed = head?.ref ?? null;
          panel.querySelector('[data-inline-head]').value = material ? head?.text ?? '' :
            [head?.title, head?.goal, head?.scope, ...list(head?.criteria), ...list(head?.nonGoals)].filter(Boolean).join('\n');
          panel.querySelector('[data-inline-rebase]').disabled = Boolean(head && !checkedPin(reviewed, type, 'overview', data.projectId));
          panel.querySelector('[data-inline-conflict]').hidden = false;
          return false;
        };
        if (!current() || !checkHead()) return;
        const result = await mutate(action, input, { current: () => current() && panel.isConnected !== false, panel,
          after: () => closeDialog(panel) });
        if (result.error) {
          error.textContent = result.error;
          checkHead();
        }
      });
    panel?.querySelector('[data-inline-rebase]')?.addEventListener('click', () => {
      if (!current()) return;
      expectedRef = reviewed;
      panel.querySelector('[data-inline-conflict]').hidden = true;
      panel.querySelector('[data-error]').textContent = '已更新编辑依据，请核对保留的修改后再次提交。';
    });
  }

  function inlineAdoptSplit(current) {
    const data = projection();
    if (reviewNativeDraft && activationDraft(data)) return reviewNativeDraft();
    const draft = currentDraft(data);
    if (!draft || !checkedPin(draft.ref, 'business_requirement_draft', 'overview', data?.projectId) ||
        !list(draft.modules).length || draft.modules.some(module => !module?.name || !module?.responsibility)) {
      return dialog('拆分方案', '<p>没有可核对的模块拆分方案。可以先保存需求材料，请规划对话整理方案。</p>');
    }
    const input = draftInput(draft, data);
    const latest = () => {
      const currentData = projection();
      const currentProposal = currentDraft(currentData);
      return sameExactRef(currentProposal?.ref, draft.ref) &&
        (!currentData?.requirement && !draft.baseRef || sameExactRef(currentData?.requirement?.ref, draft.baseRef));
    };
    dialog('核对并采用拆分方案', `<div class="studio-form">
      <p><strong>${escape(draft.title)}</strong></p><p class="studio-long-text">${escape(draft.goal)}</p>
      ${draft.scope ? `<p>${escape(draft.scope)}</p>` : ''}${list(draft.criteria).length ? textList(draft.criteria) : ''}
      <p>采用后将发布上述需求，并保存以下模块。</p>${rows(input.modules.map(module => row(module.name, module.responsibility)).join(''))}
      <p data-error role="alert">${latest() ? '' : '拆分方案基于较早的需求，请先核对现行需求，再重新整理。'}</p>
      <div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply ${latest() ? '' : 'disabled'}>采用并发布</button></div></div>`,
      async panel => {
        const error = panel.querySelector('[data-error]');
        if (!current() || !latest()) {
          error.textContent = '需求或拆分方案已变化，请刷新后重新核对。';
          return;
        }
        const result = await mutate('publish-basis', input, { current: () => current() && panel.isConnected !== false, panel,
          after: () => closeDialog(panel) });
        if (result.error) error.textContent = result.error;
      });
  }

  async function inlineConversation(work, inline) {
    if (creatingConversation) { notify('正在核对上一次建会，请稍候。'); return; }
    const ids = workIntentIds(work.id);
    const initial = ids.map(id => workIntent(work.id, id));
    await Promise.all(initial.map(entry => entry?.pending));
    if (!inline.current()) return;
    const canNew = !ids.length && canCreateWorkConversation(work);
    const panel = dialog('新建工作对话', `<div class="studio-form"><p><strong>${escape(work.title || '当前工作')}</strong></p>
      <p>创建一个独立的宿主对话并绑定到此工作。完成后可在本工作台查看对话。</p>
      <p data-inline-state role="status">${canNew || ids.length ? '' : '当前连接无法创建并绑定对话。可以复制任务说明，在已有对话继续。'}</p>
      ${!canNew && !ids.length ? `<label>任务说明<textarea readonly rows="4">${escape(work.goal || work.title || '')}</textarea></label>` : ''}
      <div data-inline-intents></div>${canNew ?
        '<div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply>预留并创建对话</button></div>' : ''}</div>`,
      canNew ? form => runIntent(form, globalThis.crypto.randomUUID(), 'new') : undefined);
    function draw(form) {
      const operations = form.querySelector('[data-inline-intents]');
      if (!operations) return;
      operations.innerHTML = workIntentIds(work.id).map(id => {
        const entry = workIntent(work.id, id);
        const intent = entry?.status === 'available' ? entry.items[0] : null;
        const action = (mode, label) => `<button class="btn" type="button" data-inline-intent="${escape(id)}"
          data-inline-mode="${mode}">${label}</button>`;
        if (intent?.phase === 'reserved') return '<p>上次建会已预留。</p>' +
          (canCreateWorkConversation(work) ? action('resume', '继续这次创建') : '') +
          (available(CANCEL_SESSION) ? action('cancel', '取消本次预留') : '');
        if (intent?.phase === 'native_known') return '<p>已找到原生对话。</p>' +
          (available(BIND_SESSION) ? action('resume', '绑定这条对话') : action('check', '核对建会状态'));
        if (intent?.phase === 'bound' || intent?.phase === 'cancelled') return '';
        return '<p>上次建会结果待核对。</p>' + action('check', '核对这次建会');
      }).join('');
    }
    async function runIntent(form, id, mode) {
      if (!inline.current() || form.isConnected === false || creatingConversation) return;
      const status = form.querySelector('[data-inline-state]');
      const apply = form.querySelector('[data-dialog-apply]');
      if (apply) apply.disabled = true;
      status.textContent = '正在核对本次建会…';
      const current = () => inline.current() && form.isConnected !== false;
      const onBound = async bound => {
        closeDialog(form);
        await inline.onBound?.(work.id, bound.sessionId);
      };
      try {
        await continueConversation(work, id, mode, { current, onBound });
      } catch {
        if (current()) status.textContent = '本次建会暂未完成，请核对原操作后继续。';
      } finally {
        if (current()) {
          const unresolvedIntents = workIntentIds(work.id);
          status.textContent = unresolvedIntents.length ? '请从下方继续核对原建会。' :
            feedback || '本次建会未完成。可以返回该工作后重试。';
          if (apply) apply.disabled = unresolvedIntents.length > 0;
          draw(form);
        }
      }
    }
    if (!panel) return;
    panel.querySelector('[data-inline-intents]')?.addEventListener('click', event => {
      const control = event.target.closest('[data-inline-intent]');
      if (!control) return;
      void runIntent(panel, control.dataset.inlineIntent, control.dataset.inlineMode);
    });
    draw(panel);
  }

  function inlineResult(work, sourceId, inline) {
    const items = list(work.sources).filter(item => pendingWorkResultOptions(work, item).length &&
      checkedPin(item.ref, 'project_work_source', item.id ?? item.ref.object_id, projection()?.projectId) &&
      (!inline.sessionId || item.sessionId === inline.sessionId));
    const selected = items.find(item => (item.id ?? item.ref.object_id) === sourceId);
    if (selected) return resultDialog(work, selected, inline.current);
    if (sourceId || !items.length) return dialog('确认成果', `<p>当前对话还没有可确认的成果。请先关联已完成的宿主回合，或核对回合中保存的文件。</p>
      ${canSubmit('attach-work-source', work.id) ? inline.button('关联已有回合', 'attach:' + encode(work.id), 'btn') : ''}`);
    dialog('选择待确认的成果', `<div class="studio-form">
      <label>成果来源<select name="source">${items.map((item, i) => `<option value="${i}">${escape(item.title || '已完成回合')}</option>`).join('')}</select></label>
      <div class="modal-actions"><button class="btn primary" type="button" data-dialog-apply>核对所选成果</button></div></div>`, panel => {
      const item = items[Number(panel.querySelector('select').value)];
      if (item && inline.current()) resultDialog(work, item, inline.current);
    });
  }

  function reviewModuleProposal(data, source, item, current) {
    const requirement = data.requirement;
    const create = moduleProposalWrites[0];
    const modules = proposalContextModules(data, source.moduleId, item);
    const mergeTargets = modules.filter(module => module.mergeable);
    const relevant = modules.filter(module => module.relevant);
    const suggestion = item.suggested;
    const atSource = () => current() && source.currentMessage(item);
    const fresh = () => atSource() &&
      sameExactRef(projection()?.requirement?.ref, requirement?.ref) &&
      !projection().moduleProposalDecisions.includes(item.id) &&
      !proposalMatchesDraft(projection(), source.sessionId, item);
    const checkReview = form => {
      if (fresh()) return true;
      const latest = projection();
      const adopted = latest?.projectId === data.projectId && latest.storeId === data.storeId &&
        latest.moduleProposalDecisions?.includes(item.id);
      form.querySelector('[data-error]').textContent = adopted
        ? '这条建议已采用。请关闭弹窗，到原项目查看模块。'
        : '本次审阅的依据已变化。请关闭弹窗，回到原项目对话核对最新建议。';
      form.querySelector('[data-dialog-apply]').disabled = true;
      form.querySelector('[data-proposal-defer]').disabled = true;
      return false;
    };
    const allowWrites = checkedPin(requirement?.ref, 'business_requirement', 'overview', data.projectId);
    const canCreate = allowWrites && canSubmit(create, item.id);
    const canMerge = allowWrites && mergeTargets.length && canSubmit(PATCH_MODULE, item.id);
    const context = proposalModuleScope(data);
    const unreviewed = context.partial || context.omitted > 0;
    const defaultCreate = Boolean(canCreate && suggestion && !unreviewed && !suggestion.overlapModuleIds?.length &&
      !list(data.businessModules).some(module => module.name?.trim() === suggestion.name));
    const relevantModules = relevant.length ? rows(relevant.map(module => row(module.label, module.responsibility)).join('')) :
      empty('请核对已有模块的职责，确认这项建议有独立分工。');
    const select = canMerge ? `<label>归入现有模块<select name="target"><option value="">选择模块</option>
      ${mergeTargets.map(module => `<option value="${escape(module.id)}">${escape(module.label)}</option>`).join('')}</select></label>` : '';
    const proposalScope = [...new Set([identity?.() || data.projectId, requirement?.title || '项目需求尚未发布'])].filter(Boolean).join(' · ');
    const restoreFocus = source.captureFocus?.();
    const panel = dialog('核对模块建议', `<div class="studio-form studio-proposal-review">
      <p class="studio-proposal-scope">${escape(proposalScope)} ${refText(requirement?.ref)}</p>
      ${unreviewed ? `<p>职责核对范围有限：已载入 ${context.loaded} 个模块，提议上下文最多列出 ${context.sampled.length} 个。${context.partial ? '项目目录还有未读取记录。' : ''}请核对后选择新建或归入。</p>` : ''}
      ${defaultCreate ? `<section data-proposal-summary>
        <h3 tabindex="-1" data-proposal-preview="name">${escape(suggestion.name)}</h3>
        <p data-proposal-preview="responsibility">${escape(suggestion.responsibility)}</p>
        <p class="studio-proposal-basis">承接需求 · <span data-proposal-preview="requirement">${escape(suggestion.requirement)}</span></p>
      </section>` : ''}
      ${modules.length ? `<details${relevant.length ? ' open' : ''}><summary>当前模块与可能重叠的职责</summary>${relevantModules}
      ${modules.some(module => !module.relevant) ? rows(modules.filter(module => !module.relevant)
        .map(module => row(module.label, module.responsibility)).join('')) : ''}</details>` : ''}
      ${defaultCreate ? '<details data-proposal-edit><summary>调整建议或处理方式</summary>' : ''}
      <label>这项建议承接的需求<textarea name="requirement" rows="2" maxlength="1000">${escape(suggestion?.requirement ?? '')}</textarea></label>
      ${canCreate || canMerge ? `<label>处理方式<select name="disposition"><option value="">选择处理方式</option>
        ${canCreate ? '<option value="created"' + (defaultCreate ? ' selected' : '') + '>创建新模块</option>' : ''}
        ${canMerge ? '<option value="merged">归入已有模块</option>' : ''}</select></label>` :
        empty(allowWrites ? limitation(create) : '发布项目需求后可采用这条建议。')}
      <div data-proposal-create${defaultCreate ? '' : ' hidden'}><label>新模块名称<input name="name" maxlength="160" value="${escape(suggestion?.name)}"></label>
        <label>新模块职责<textarea name="responsibility" rows="3" maxlength="2000">${escape(suggestion?.responsibility)}</textarea></label></div>
      <div data-proposal-merge hidden>${select}
        <p data-proposal-current></p><label>归入后的完整职责<textarea name="mergedResponsibility" rows="4" maxlength="2400"></textarea></label></div>
      ${defaultCreate ? '</details>' : ''}
      <details data-proposal-source><summary>查看原消息与需求依据</summary>
        <p>${escape(source.sessionId)} · ${escape(item.message.id)}</p>
        <p class="studio-long-text">${escape(item.message.text)}</p>
        ${requirement?.goal ? empty(requirement.goal) : ''}
        ${list(requirement?.criteria).length ? textList(requirement.criteria) : ''}
      </details>
      <p data-error role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn" data-proposal-defer>暂缓</button>
      <button type="button" class="btn primary" data-dialog-apply${defaultCreate ? '' : ' disabled'}${canCreate || canMerge ? '' : ' hidden'}>${defaultCreate ? '确认创建模块' : '采用建议'}</button></div></div>`,
    async form => {
      const value = name => form.querySelector(`[name="${name}"]`)?.value.trim() ?? '';
      const error = form.querySelector('[data-error]');
      if (!checkReview(form)) return;
      const choice = value('disposition');
      const relatedRequirement = value('requirement');
      const module = mergeTargets.find(item => item.id === value('target'));
      if (!relatedRequirement) { error.textContent = '请填写这项建议承接的需求。'; return; }
      const action = choice === 'created' && canCreate ? create : choice === 'merged' && canMerge ? PATCH_MODULE : null;
      if (!action) return;
      const input = choice === 'created'
        ? { name:value('name'), responsibility:value('responsibility') }
        : { moduleId:module?.id, expectedModuleRef:module?.ref, changes:{ responsibility:value('mergedResponsibility') } };
      if (choice === 'created' ? !input.name || !input.responsibility : !module || !input.changes.responsibility) {
        error.textContent = choice === 'created' ? '请填写新模块名称与职责。' : '请选择已有模块并核对归入后的完整职责。';
        return;
      }
      input.moduleProposal = await moduleProposalInput(item, source.sessionId, requirement.ref, relatedRequirement);
      if (!checkReview(form)) return;
      const result = await mutate(action, input, {
        object:item.id, current:() => atSource() && form.isConnected !== false, panel:form,
        after:receipt => {
          const refs = (receipt?.receipt ?? receipt)?.object_refs;
          if (projection()?.moduleProposalDecisions.includes(item.id) && list(refs).some(ref =>
            ref.project_id === data.projectId && ref.object_type === 'business_module_proposal_decision' && ref.object_id === item.id)) {
            closeDialog(form);
          } else error.textContent = '已收到提交回执，尚待读回这次采用记录。';
        },
      });
      if (result.error) {
        if (['STALE_REVISION', 'CAS_CONFLICT'].includes(result.code) && !checkReview(form)) return;
        error.textContent = result.error;
      }
    });
    if (!panel) return;
    const preview = panel.querySelector('[data-proposal-summary]');
    if (preview && defaultCreate) {
      preview.querySelector?.('[data-proposal-preview="name"]')?.focus?.();
      for (const name of ['name', 'responsibility', 'requirement']) {
        panel.querySelector(`[name="${name}"]`)?.addEventListener('input', event => {
          const value = preview.querySelector(`[data-proposal-preview="${name}"]`);
          if (value) value.textContent = event.target.value;
        });
      }
    }
    panel.querySelector('[data-proposal-defer]').addEventListener('click', () => {
      if (pending || !checkReview(panel)) return;
      deferModuleProposal(data, item.id);
      render();
      closeDialog(panel, restoreFocus);
      notify('建议已暂缓。可从对话工具重新打开原消息。');
    });
    const disposition = panel.querySelector('[name="disposition"]');
    disposition?.addEventListener('change', () => {
      if (!checkReview(panel)) return;
      if (preview) preview.hidden = disposition.value !== 'created';
      panel.querySelector('[data-proposal-create]').hidden = disposition.value !== 'created';
      panel.querySelector('[data-proposal-merge]').hidden = disposition.value !== 'merged';
      const submit = panel.querySelector('[data-dialog-apply]');
      submit.disabled = !disposition.value;
      submit.textContent = disposition.value === 'created' ? '确认创建模块' : '确认归入已有模块';
    });
    panel.querySelector('[name="target"]')?.addEventListener('change', event => {
      const module = mergeTargets.find(item => item.id === event.target.value);
      panel.querySelector('[data-proposal-current]').textContent = module?.responsibility ?? '';
      panel.querySelector('[name="mergedResponsibility"]').value = module
        ? [module.responsibility, suggestion?.responsibility].filter(Boolean).join('\n') : '';
    });
  }

  async function inlineModuleProposal(id, data, { current, proposalSource:source }) {
    if (!source || !Array.isArray(data?.moduleProposalDecisions) || !moduleProposalWrites.some(available)) return;
    if (recoverOperations) {
      readOperations(data, operationInventory.state === 'error' || operationInventory.state === 'partial');
      await operationInventory.pending;
    }
    if (!current()) return;
    const open = item => {
      const updated = projection();
      if (!current() || !source.currentMessage(item) || !moduleProposalChoices(updated, source).includes(item)) {
        notify('这条消息或建议状态已变化，请重新选择。');
        return;
      }
      const operation = moduleProposalWrites.find(action => [...unresolved.keys()].some(name =>
        name === mutationKey(action, item.id) || name.startsWith(mutationKey(action, item.id) + '#')));
      if (operation) inlineOperationControls(operation, item.id, current);
      else reviewModuleProposal(updated, source, item, current);
    };
    const items = moduleProposalChoices(projection(), source);
    if (id) {
      const item = items.find(item => item.message.id === id);
      if (item) open(item);
    } else if (items.length) {
      dialog('选择提出建议的原消息', `<div class="studio-form"><label>当前对话的消息<select name="message">
        ${items.map((item, i) => `<option value="${i}">${escape(proposalSourceOption(data, item))}</option>`).join('')}</select></label>
        <div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>核对这条消息</button></div></div>`,
      panel => { const item = items[Number(panel.querySelector('[name="message"]').value)]; if (item) open(item); });
    } else dialog('提出模块建议', empty('当前已读取的消息没有待处理的模块建议。'));
  }

  async function inlineAction(value, context) {
    const [command, id = '', second = ''] = value.split(':').map(decodeURIComponent);
    const data = projection();
    const scope = operationScope(data);
    const current = () => alive && context.current() && operationScope(projection()) === scope;
    const inline = { ...context, current, button: (label, action, style) =>
      button(label, 'module-ide:ide:studio:' + action, style) };
    if (command === 'module-proposal') {
      if (current()) await inlineModuleProposal(id, data, inline);
      return true;
    }
    const action = { basis: 'publish-basis', intake: 'save-basis-intake', 'adopt-split': 'publish-basis',
      'edit-module': id ? PATCH_MODULE : 'save-business-module', 'conversation-new': RESERVE_SESSION,
      attach: 'attach-work-source', 'attach-more': 'attach-work-source', confirm: 'confirm-work-result', end: 'end-work' }[command];
    if (!action || !current()) return false;
    const boundToWork = ['conversation-new', 'attach', 'attach-more', 'confirm', 'end'].includes(command);
    const object = boundToWork || command === 'edit-module' ? id : '';
    if (available(action) && recoverOperations) {
      readOperations(data, operationInventory.state === 'error' || operationInventory.state === 'partial');
      await operationInventory.pending;
    }
    if (!current()) return true;
    let work = boundToWork ? currentWork(id, true) : null;
    if (boundToWork && !work && available(action)) {
      await directoryPage({ kind: 'work-context', workId: id })?.pending;
      if (!current()) return true;
      work = currentWork(id, true);
    }
    if (command === 'conversation-new' && work && workIntentIds(id).length) {
      void inlineConversation(work, inline);
      return true;
    }
    const key = mutationKey(action, object);
    if ([...unresolved.keys()].some(name => name === key || name.startsWith(key + '#'))) {
      inlineOperationControls(action, object, current);
      return true;
    }
    if (!canSubmit(action, object) || boundToWork &&
        (!work || work.disposition !== 'open' || !checkedPin(work.ref, 'project_work', id, data?.projectId))) {
      inlineUnavailable(action, work);
      return true;
    }
    if (boundToWork) {
      if (command === 'conversation-new') await inlineConversation(work, inline);
      else if (command === 'confirm') inlineResult(work, second, inline);
      else if (command === 'end') {
        if (canSubmitFormal('end-work', work)) endDialog(work, current);
        else notify('这项工作仍有正式执行，请先核对完成状态。');
      } else await attachDialog(work, second || undefined, inline);
    } else if (command === 'edit-module') {
      if (!id) {
        if (data?.requirement?.ref) addModule(current);
        else dialog('新建模块', '<p>请先发布项目需求，再创建模块。</p>' + inline.button('发布项目需求', 'basis', 'btn'));
      } else {
        const module = await readModuleContext(id, undefined, true);
        if (current() && module && !module.archived) editModule(module, current);
        else if (current()) notify('当前模块说明暂不可读。');
      }
    } else if (command === 'adopt-split') inlineAdoptSplit(current);
    else inlineBasis(action, current);
    return true;
  }

  function branchDecisionRecovery(workId, conversationId, attemptId) {
    const data = projection();
    if (!recoverOperations || !data) return [];
    readOperations(data);
    return [...unresolved.values()].filter(item => branchDecisionActions.has(item.action) &&
      item.workId === workId && item.conversationId === conversationId && item.attemptId === attemptId &&
      operationScope(item) === operationScope(data)).map(item => item.action);
  }

  async function inlineBranchDecision({ action, workId, conversationId, attemptId, current: isCurrent, verify, open }) {
    const data = projection();
    const scope = operationScope(data);
    const current = () => alive && isCurrent() && operationScope(projection()) === scope;
    if (!branchDecisionActions.has(action) || !current() || !data) return;
    if (recoverOperations) {
      readOperations(data, ['error', 'partial'].includes(operationInventory.state));
      await operationInventory.pending;
    }
    if (!current()) return;
    const matches = operation => operation.action === action && operation.workId === workId &&
      operation.conversationId === conversationId && operation.attemptId === attemptId;
    const recovery = { matches, verify: (receipt, input) => current() && verify(receipt, input) };
    if ([...unresolved.values()].some(matches)) {
      inlineOperationControls(action, workId, current, recovery);
      return;
    }
    if (!canSubmit(action, workId) || currentWork(workId)?.disposition !== 'open') {
      inlineUnavailable(action, currentWork(workId));
      return;
    }
    open((input, panel) => mutate(action, input, { object: workId, panel, recovery,
      current: () => current() && panel.isConnected !== false, after: () => closeDialog(panel) }));
  }

  async function act(value, trigger) {
    if (value.startsWith('doc-')) {
      if (['doc-back', 'doc-open', 'doc-module', 'doc-edit', 'doc-rebase'].includes(value.split(':')[0])) dismissSuccessFeedback();
      auxiliary = null;
      return documentUI.act(value, trigger, id => open('module', id, 'documents'));
    }
    const [action, a = '', b = ''] = value.split(':');
    const id = decodeURIComponent(a);
    const second = decodeURIComponent(b);
    if (recoverOperations && ['edit-module', 'archive-module', 'conversation-new', 'conversation-resume', 'conversation-cancel'].includes(action)) {
      const data = projection();
      const origin = route;
      readOperations(data);
      await operationInventory.pending;
      if (!alive || route !== origin || operationScope(projection()) !== operationScope(data)) return;
    }
    let work = currentWork(id);
    if (!work && action === 'open-bound' && !directoryDenied && route?.kind === 'work' && route.id === id) {
      work = recentBindings.get(workIntentKey(id))?.work;
    }
    if (!work && route?.kind === 'work' && route.id === id &&
        ['conversation-new', 'conversation-resume', 'conversation-cancel', 'conversation-check', 'open-bound'].includes(action)) {
      await directoryPage({ kind: 'work-context', workId: id })?.pending;
      if (!alive || route?.kind !== 'work' || route.id !== id) return;
      work = currentWork(id);
    }
    if (['basis', 'basis-cancel', 'intake', 'intake-material', 'intake-cancel', 'module', 'work', 'module-relations', 'open-formal', 'tab'].includes(action)) {
      dismissSuccessFeedback();
    }
    if (action.startsWith('execution-directory-') && route?.kind === 'execution-index') {
      const page = executionDirectoryPage(action === 'execution-directory-retry');
      const cursors = list(route.directoryCursors);
      if (action === 'execution-directory-next' && page?.status === 'available' && page.nextCursor && !cursors.includes(page.nextCursor)) {
        route = { ...route, directoryCursors: [...cursors, page.nextCursor] };
      } else if (action === 'execution-directory-prev' && cursors.length) {
        route = { ...route, directoryCursors: cursors.slice(0, -1) };
      } else if (action === 'execution-directory-work' && page?.status === 'available') {
        const entry = page.items.find(item => item.id === id && item.ref?.object_id === id &&
          item.ref.object_type === 'project_work' && exactRef(item.ref, projection()?.projectId));
        if (entry) open('work', id, 'overview', trigger, { workRef: entry.ref });
        return;
      }
      render();
      focus(['[data-action="project-studio:execution-directory-next"]', '[data-action="project-studio:execution-directory-prev"]',
        '[data-studio-form="execution-search"] input'], 'nearest');
    } else if (action === 'execution-filter' && ['active', 'decision', 'formal', 'closed'].includes(id)) {
      route = { kind: 'execution-index', search: route?.kind === 'execution-index' ? route.search : '', filter: id };
      render();
      focus(`[data-action="project-studio:execution-filter:${id}"]`, 'nearest');
    } else if (action === 'start' && available('create-work')) {
      const data = projection();
      if (start?.scope !== operationScope(data)) start = null;
      start ??= { goal: '', moduleId: id || null, moduleChosen: Boolean(id), scope: operationScope(data),
        plan: publishedWorkPlan(data), planItem: '', freeGoal: '' };
      render();
      focus('#studio-work-goal');
    } else if (action === 'start-cancel') { start = null; render(); focus('[data-action^="project-studio:start:"]'); }
    else if (action === 'intake') openIntake();
    else if (action === 'intake-material') openIntake(true);
    else if (action === 'intake-cancel') { intake = null; render(); focus('.studio-page-head .btn'); }
    else if (action === 'intake-restart') {
      const data = projection();
      intake = { text: intakeWasAdopted(data) ? '' : data?.intake?.text || '', source: null, revising: true };
      if (basis) basis = null;
      render(); focus('.studio-intake-form textarea', true);
    }
    else if (action === 'candidate-conflict') await compareCandidate();
    else if (action === 'candidate-revise-current') {
      const data = projection();
      const proposal = editedCandidate(currentDraft(data));
      if (!proposal || candidateConflict?.digest !== proposal.ref.digest || candidateConflict.state !== 'ready' ||
          !data?.requirement?.ref || !canSubmit('publish-basis') ||
          list(proposal.modules).some(module => module.id && !currentModule(module.id))) return;
      intake = null;
      basis = null;
      beginBasis(proposal);
    }
    else if (action === 'intake-source') {
      const record = projection()?.intake;
      if (record?.source) await openIntakeConversation(record);
    }
    else if (action === 'intake-unlink' && intake) { intake.source = null; render(); focus('.studio-intake-form textarea'); }
    else if (action === 'intake-import') await importIntake(id || undefined);
    else if (action === 'copy-intake' || action === 'discuss-intake') {
      const data = projection();
      const saved = data?.intake;
      if (!saved || intakeWasAdopted(data) || !available('prepare-outline')) return;
      const prompt = ['请帮我整理项目工作台里已保存材料的项目目标和模块。', saved.text].filter(Boolean).join('\n\n');
      if (action === 'discuss-intake') {
        if (!await discussProject?.(prompt)) notify('请重新读取项目连接后继续对话。');
        return;
      }
      try { await navigator.clipboard.writeText(prompt); }
      catch {
        dialog('复制整理请求', `<p>选择下方内容并复制。</p><textarea readonly>${escape(prompt)}</textarea>
          <div class="studio-panel-actions"><button type="button" class="btn primary" data-dialog-apply>
            ${saved.source ? '打开原会话' : '前往规划会话'}</button></div>`, () => {
          closeDialog();
          void openIntakeConversation(saved);
        });
        return;
      }
      notify('整理请求已复制。');
      await openIntakeConversation(saved);
    } else if (action === 'edit-field') {
      editCandidateField(id, second);
    } else if (action === 'edit-field-cancel' && candidateEdit) {
      closeCandidateField();
    } else if (action === 'preview-publish-draft') {
      previewPublishCandidate();
    } else if (action === 'publish-draft') {
      await publishCandidate();
    } else if (action === 'basis') { intake = null; beginBasis(); }
    else if (action === 'basis-cancel') { basis = null; render(); focus('.studio-page-head .btn'); }
    else if (action === 'basis-add' && basis?.modules.length < 16) {
      basis.modules.push({ name: '', responsibility: '', parentId: null, dependencies: [] });
      render();
      focus('.studio-basis-modules > fieldset:last-child input[name="name"]');
    } else if (action === 'basis-remove' && !basis?.modules[Number(id)]?.id) {
      basis.modules.splice(Number(id), 1);
      render(); focus('[data-action="project-studio:basis-add"]');
    } else if (action === 'jump') focus('#studio-' + CSS.escape(id), true);
    else if (action === 'locate-impact') {
      const previousLocation = route;
      const target = list(projection()?.impacts).find(item => item.id === id && item.kind === second);
      route = null;
      await navigate('project-impact', { studio: true, previousLocation });
      if (!target) notify('这项版本影响当前不可读。');
      focus(target ? '#' + CSS.escape(impactAnchor(second, id)) : '.studio-main h1', true);
    }
    else if (action === 'resume-work' && work) {
      const next = workNextStep(work);
      if (next.action === 'refresh') await reload();
      else if (next.action === 'navigate:capabilities') await navigate('capabilities');
      else {
        const tab = next.action?.match(/^project-studio:tab:([^:]+)$/)?.[1];
        open('work', work.id, workTab(tab) ? tab :
          next.action?.startsWith('project-studio:open-formal:') ? 'collaboration' : 'overview');
        if (next.action?.startsWith('project-studio:check:')) {
          focus(`.studio-main [data-action="${CSS.escape(next.action)}"]`, true);
        }
        if (next.action?.startsWith('project-studio:focus-operation:')) {
          await act(next.action.slice('project-studio:'.length), next.action);
        }
      }
    }
    else if (action === 'module-basis-toggle' && route?.kind === 'module') {
      route.basisOpen = !route.basisOpen;
      render();
      focus('[data-action="project-studio:module-basis-toggle"]');
    }
    else if (action === 'module-management-toggle' && route?.kind === 'module' &&
      route.asOf === String(projection()?.asOf) && canSubmit(PATCH_MODULE, route.id)) {
      route.managementOpen = !route.managementOpen;
      render();
      focus('[data-action="project-studio:module-management-toggle"]');
    }
    else if (action.startsWith('module-group-') && route?.kind === 'module' && readDirectory) {
      if (action === 'module-group-refresh') {
        const location = route = { ...route, asOf: undefined, groupPages: {} };
        directoryReads.clear();
        directoryDenied = false;
        await reload?.();
        if (route === location) route.asOf = String(projection()?.asOf ?? '');
        if (alive) render();
        return;
      }
      if (action === 'module-group-compare-reset') route.comparisonWidth = 50;
      if (GROUP_DIRECTORIES.includes(id)) {
        if (action === 'module-group-retry') groupDirectory(id, true);
        if (action === 'module-group-more') {
          const page = groupDirectory(id);
          if (page?.status === 'available' && page.nextCursor && !read().workspaceRead?.stale) {
            route.groupPages = { ...route.groupPages, [id]: (route.groupPages?.[id] ?? 0) + 1 };
          }
        }
      }
      if (action === 'module-group-sessions') {
        if (!selectedGroupWork(id)) return;
        selectGroupWork(route.workId === id ? '' : id);
      }
      if (['module-group-work', 'module-group-session', 'module-group-formal'].includes(action)) {
        if (directoryDenied || read().workspaceRead?.status !== 'available' || read().workspaceRead?.stale) return;
        const selected = selectedGroupWork(id);
        if (!selected) return;
        if (action === 'module-group-work') {
          dismissSuccessFeedback();
          await openGroupWork(selected, trigger);
          return;
        }
        if (action === 'module-group-formal') {
          if (route.workId !== id || String(projection()?.asOf) !== route.asOf) return;
          const binding = groupWorkContext(selected)?.formalBinding;
          if (binding) openFormalTask?.(binding, selected.title, trigger);
          return;
        }
        if (route.workId !== id || !canOpenGroupSession(second)) return;
        const page = groupSessions(selected);
        const target = page?.status === 'available' && page.items.find(item => item.sessionId === second && item.id === second &&
          item.ref?.object_type === 'project_work_native_binding' && item.ref.object_id === second &&
          exactRef(item.ref, projection()?.projectId));
        if (target) await openContinuation({ id, boundSessions: [target] }, second);
        return;
      }
      render();
      if (trigger) focus(`[data-action="${CSS.escape(trigger)}"]`, 'nearest');
    }
    else if (action === 'module-work-next' && route?.kind === 'module' && work?.moduleId === route.id) {
      if (readDirectory) {
        const selected = selectedGroupWork(id);
        if (selected) await openGroupWork(selected, trigger, true);
        return;
      }
      const tab = workNextStep(work).action?.match(/^project-studio:tab:([^:]+)$/)?.[1];
      open('work', id, workTab(tab) ? tab : 'overview');
    }
    else if (['module-relation-peer', 'module-relation-evidence', 'module-relation-retry'].includes(action) &&
      route?.kind === 'module' && neighborDirections.includes(id)) {
      const previousLocation = route;
      const moduleId = route.id;
      const query = relationQuery(moduleId, id);
      if (action === 'module-relation-retry') {
        directoryPage(query, true, route.asOf);
        render();
        focus('#module-relation-map-title');
        return;
      }
      const page = directoryPage(query, false, route.asOf);
      const peer = page?.status === 'available' && page.items.find(item => item?.id === second);
      if (!peer) return;
      dismissSuccessFeedback();
      if (action === 'module-relation-peer') {
        if (peer.state !== 'unknown' && (peer.ref || peer.presentationRef)) open('module', peer.id, 'overview', trigger, { asOf: page.asOf });
        return;
      }
      route = { kind: 'relations', id: moduleId, direction: id, edge: JSON.stringify([moduleId, id, peer.id]), asOf: page.asOf };
      auxiliary = null;
      documentUI.close();
      void navigate('project-relations', { studio: true, previousLocation, origin: trigger });
      focus(['#project-relations-edge-title', '.studio-main h1'], true);
    }
    else if (action === 'brief-toggle-choices' || action === 'brief-toggle-scope') {
      if (action === 'brief-toggle-choices') briefChoicesOpen = !briefChoicesOpen;
      else briefScopeOpen = !briefScopeOpen;
      render();
    }
    else if (action === 'brief-toggle-versions' && work && briefWork(projection()).selected?.id === id) {
      if (briefOpenSources.has(id)) briefOpenSources.delete(id);
      else briefOpenSources.add(id);
      render();
    }
    else if (action === 'brief-select' && work) {
      briefSelection = { workId: id, sessions: false, sessionPages: 0, participants: false };
      briefChoicesOpen = true;
      render();
      focus('#project-brief-work-title', true);
    }
    else if (['brief-sessions', 'brief-sessions-more', 'brief-participations', 'brief-open-session'].includes(action) &&
      work && briefWork(projection()).selected?.id === id && read().workspaceRead?.status === 'available' &&
      !read().workspaceRead.stale) {
      if (action === 'brief-open-session') {
        const page = briefSessions(work);
        if (page?.status !== 'available' || !list(page.items).some(item => item.sessionId === second) || !canOpenGroupSession(second)) return;
        try {
          if (second === activeConversationId && showConversation) { await showConversation(); return; }
          if (await openBoundConversation?.(second)) return;
        } catch { /* The directory retains the verified binding for retry. */ }
        if (alive) notify('原会话暂未打开，请从工作详情重试。');
        return;
      }
      if (action === 'brief-sessions-more') {
        if (briefSessions(work)?.nextCursor) briefSelection.sessionPages++;
      } else if (action === 'brief-sessions') {
        if (briefSelection.sessions) briefSessions(work, true);
        briefSelection.sessions = true;
      } else {
        if (briefSelection.participants) briefParticipations(work, true);
        briefSelection.participants = true;
      }
      render();
      focus(action === 'brief-participations' ? '#project-brief-participations' : '#project-brief-sessions', true);
    }
    else if (action === 'brief-work' && work) {
      open('work', id, work.disposition === 'open' ? 'overview' : 'results', trigger);
    }
    else if (action === 'brief-formal' && work && work.formalBinding?.phase !== 'unknown' &&
      exactRef(work.formalBinding?.taskRef, projection()?.projectId)) {
      open('work', id, 'collaboration', trigger);
      await act('open-formal:' + encode(id));
    }
    else if (action === 'home-groups-directory') await navigate('modules', { origin: trigger });
    else if (action === 'home-group') {
      const module = currentModule(id);
      if (module && !module.archived) open('module', id, readDirectory ? 'work' : 'overview', trigger);
      else notify('此小组暂不可打开。请重新读取模块目录。');
    }
    else if (action === 'module' || action === 'relation-module' || action === 'work') open(action === 'work' ? 'work' : 'module', id, undefined, trigger);
    else if (action === 'retry-work-context' && route?.kind === 'work') {
      directoryPage({ kind: 'work-context', workId: route.id }, true);
      render();
    }
    else if (action === 'work-next' && work) {
      const next = workNextStep(work);
      open('work', id);
      if (next.action?.startsWith('project-studio:')) await act(next.action.slice('project-studio:'.length), next.action);
      else if (next.action === 'refresh') await reload();
      else if (next.action?.startsWith('navigate:')) await navigate(next.action.slice('navigate:'.length));
    }
    else if (action === 'relation-preview') {
      let edge;
      try { edge = JSON.parse(id); } catch { return; }
      if (!Array.isArray(edge) || edge.length !== 3 || !edge.every(part => typeof part === 'string')) return;
      const [from, kind, to] = edge;
      const source = currentModule(from);
      const peer = currentModule(to);
      const linked = source && peer && !source.archived && !peer.archived &&
        (kind === 'children' && peer.parentId === from || kind === 'dependencies' && list(source.dependencies).includes(to));
      if (!linked) { notify('这条模块关系当前暂不可读。'); return; }
      const previousLocation = route;
      route = { kind: 'relations', id: from, direction: kind, edge: id };
      auxiliary = null;
      documentUI.close();
      dismissSuccessFeedback();
      void navigate('project-relations', { studio: true, previousLocation });
      focus(['#project-relations-edge-title', '.studio-main h1'], true);
    }
    else if (action === 'module-relations' && (currentModule(id) || selectedDirectoryModule(id, route?.asOf))) {
      const previousLocation = route?.kind === 'directory' ? moduleListLocation() : route;
      route = { kind: 'relations', id, ...(previousLocation?.asOf ? { asOf: previousLocation.asOf } : {}) };
      auxiliary = null;
      documentUI.close();
      void navigate('project-relations', { studio: true, previousLocation, ...(trigger ? { origin: trigger } : {}) });
      focus('.studio-main h1');
    }
    else if (action === 'module-directory-copy' && route?.kind === 'directory') {
      const data = directorySnapshot();
      const readable = read().workspaceRead;
      const sameScope = !route.asOf || route.asOf === String(data?.asOf);
      if (directoryDenied || readable?.status !== 'available' || readable.stale ||
        !((sameScope && currentModule(id)) || selectedDirectoryModule(id, route.asOf))) return;
      try {
        await navigator.clipboard.writeText(id);
        notify('模块 ID 已复制。');
      } catch {
        dialog('复制模块 ID', `<label>模块 ID<textarea readonly>${escape(id)}</textarea></label>`);
      }
    }
    else if (action === 'module-page' && /^\d+$/.test(id) && Math.abs(Number(id) - pageIndex) <= 1) {
      pageIndex = Number(id);
      render();
      focus('.studio-page-head h1');
    } else if (action === 'module-archive-filter') {
      archivedModules = !archivedModules;
      render();
    } else if (action === 'module-directory-refresh') {
      pageIndex = 0;
      if (route?.kind === 'directory') delete route.asOf;
      directoryReads.clear();
      directoryDenied = false;
      await reload();
    } else if (action.startsWith('relation-') && route?.kind === 'relations') {
      const moduleId = activeRelationId;
      if (action === 'relation-view' && ['auto', 'graph', 'list'].includes(id)) route.presentation = id;
      if (action === 'relation-direction' && ['all', ...directions].includes(id)) {
        route.direction = id;
        route.edge = '';
      }
      if (action === 'relation-edge') route.edge = id;
      if (action === 'relation-pin' && moduleId && !read().workspaceRead?.stale &&
          Object.values(relationPages).some(page => page.status === 'available' && page.source?.id === moduleId)) {
        route = { ...route, id: moduleId, asOf: String(projection().asOf) };
      }
      if (action === 'relation-current') route = { ...route, asOf: undefined, edge: '', cursors: {}, expanded: [] };
      if (action === 'relation-focus' && (currentModule(id) || selectedDirectoryModule(id, route.asOf))) {
        route = { ...route, id, edge: '', expanded: [], cursors: {} };
      }
      if (action === 'relation-expand' && directions.includes(id)) {
        const expanded = list(route.expanded);
        route.expanded = expanded.includes(id) ? expanded.filter(value => value !== id) : [...expanded, id];
      }
      if (action === 'relation-more' && relationPages[id]?.nextCursor) {
        route.cursors = { ...route.cursors, [id]: [...list(route.cursors?.[id]), relationPages[id].nextCursor] };
        if (!list(route.expanded).includes(id)) route.expanded = [...list(route.expanded), id];
      }
      if (action === 'relation-retry' && moduleId) {
        const requested = id === 'all' ? directions : directions.filter(kind => kind === id);
        const cursors = { ...route.cursors };
        const asOf = route.asOf ?? String(projection()?.asOf);
        for (const kind of requested) {
          for (const cursor of list(cursors[kind])) directoryReads.delete(JSON.stringify([asOf, relationQuery(moduleId, kind, cursor)]));
          delete cursors[kind];
          directoryPage(relationQuery(moduleId, kind), true, route.asOf);
        }
        route.cursors = cursors;
      }
      render();
      if (action === 'relation-focus') focus('#project-relation-center');
      if (action === 'relation-edge') focus('#project-relations-edge-title', true);
    }
    else if (action === 'tab' && route && (route.kind !== 'work' || workTab(id))) {
      if (route.kind === 'module') documentUI.close();
      route.tab = id;
      delete route.execution;
      auxiliary = null;
      render();
      focus(id === 'records' ? '[data-workface-record-title]' : '#studio-tab-' + CSS.escape(id));
    }
    else if (action === 'aux-close') closeAux();
    else if (action.startsWith('inspect-')) showAux(action.slice(8), id, second, trigger);
    else if (action === 'handoff' && work) showAux('handoff', id, '', trigger);
    else if (['attach', 'attach-more'].includes(action) && work?.disposition === 'open' && canSubmit('attach-work-source', id)) await attachDialog(work, second || undefined);
    else if (action === 'confirm' && work?.disposition === 'open' && canSubmit('confirm-work-result', id)) {
      const item = source(id, second);
      if (item) resultDialog(work, item);
    }
    else if (action === 'end' && work && canSubmitFormal('end-work', work)) endDialog(work);
    else if (action === 'prepare-work' && work && !readyPreparation(work) && canSubmitFormal('prepare-formal-work', work)) {
      await mutate('prepare-formal-work', { workRef: work.ref }, { object: work.id });
    }
    else if ((action === 'create-formal' || action === 'discard-preparation') && work) {
      const create = action === 'create-formal';
      const preparation = readyPreparation(work);
      if (preparation && canSubmitFormal(create ? 'create-formal-root' : 'discard-formal-preparation', work)) {
        finishPreparation(work, preparation, create);
      }
    }
    else if (action === 'open-formal' && route?.kind === 'work' && route.id === id && work?.formalBinding?.taskRef) {
      if (readFormalWorkflow) openExecution('formal', null, trigger);
      else openFormalTask?.(work.formalBinding, work.title);
    }
    else if (action === 'execution-back') backExecution();
    else if (action === 'execution-link' && route?.kind === 'work') {
      const link = executionLinks.get(id);
      const linkedWork = link?.workId === route.id ? currentWork(route.id) : null;
      if (!linkedWork) return;
      if (link.kind === 'refresh') {
        executionRead = null;
        await reload();
        if (alive) render();
      } else if (link.kind === 'native-task') openFormalTask?.(linkedWork.formalBinding, linkedWork.title);
      else if (link.kind === 'combination') void navigate('project-versions');
      else if (link.kind === 'trial-select' || link.kind === 'trial-reset') {
        const screen = route.execution?.at(-1);
        if (screen?.kind !== 'trial') return;
        const selected = link.kind === 'trial-select' ? link.target : null;
        const trial = packageTrial(formalScope(linkedWork), screen.target, selected);
        if (!trial || trial.expiredSelection) return;
        screen.swap = selected;
        render();
        focus(['.execution-trial-impact h2', '.execution-trial caption'], 'nearest');
      }
      else if (link.kind === 'toggle-comparison') toggleComparisonAttempt(linkedWork, link.target, trigger);
      else openExecution(link.kind, link.target, trigger, link.resultId);
    }
    else if (action === 'edit-module' && !id && canSubmit('save-business-module')) addModule();
    else if (['edit-module', 'archive-module'].includes(action) && id && canSubmit(PATCH_MODULE, id)) {
      const openedFrom = route;
      if (openedFrom?.asOf && openedFrom.asOf !== String(projection()?.asOf)) return;
      const module = await readModuleContext(id);
      if (!module || !canSubmit(PATCH_MODULE, id) || route !== openedFrom) return;
      if (action === 'edit-module') editModule(module);
      else if (module.presentationRef) archiveModule(module);
    }
    else if (action === 'impact-decision' && canSubmit('decide-business-impact', id)) {
      const item = list(projection()?.impacts).find(impact => impact.id === id && impact.kind === second);
      if (item?.currentBasisRef) decideImpact(item);
    }
    else if (action === 'source-session') { const item = source(id, second); if (item) openSession?.(item.sessionId); }
    else if (action === 'outcome-file' && work) {
      const item = work.outcomes?.find(candidate => candidate.id === second);
      if (item?.artifactPath) {
        try { await openFile?.(item.artifactPath); } catch { notify('当前文件暂时无法打开。'); }
      }
    }
    else if (action === 'conversation-current') showConversation?.();
    else if (action === 'conversation-new' && work) await continueConversation(work, crypto.randomUUID(), 'new');
    else if (action === 'conversation-resume' && work) await continueConversation(work, second, 'resume');
    else if (action === 'conversation-cancel' && work) await continueConversation(work, second, 'cancel');
    else if (action === 'conversation-check' && work) await continueConversation(work, second, 'check');
    else if (action === 'open-bound' && work) await openContinuation(work, second);
    else if (action === 'copy-handoff' && work) {
      const taskRef = work.formalBinding?.taskRef;
      const handoff = [identity(), moduleName(work.moduleId), work.title, work.goal === work.title ? '' : work.goal,
        ...handoffRequirements(work, projection()?.projectId).map(({ label, ref }) => `${label} ${ref.revision_id}`),
        taskRef ? `正式任务 ${taskRef.object_id}@${taskRef.revision_id}` : '',
        ...list(work.sources).map(item => `来源 ${item.sessionId} #${item.startSeq}–${item.endSeq}`),
        ...list(work.outcomes).map(item => '已确认 ' + (item.artifactPath ?? '会话文字成果'))].filter(Boolean).join('\n');
      try { await navigator.clipboard.writeText(handoff); notify('交接已复制。'); }
      catch { dialog('复制交接', `<p>选择下方内容并复制。</p><textarea readonly>${escape(handoff)}</textarea>`); }
    } else if (action === 'version-jump' && ['documents', 'combination'].includes(id)) {
      focus('#studio-version-' + id, 'start');
    } else if (action === 'compare') {
      compare = compare.includes(id) ? compare.filter(value => value !== id) : [...compare.slice(-1), id];
      render(); focus(`[data-action="${CSS.escape(trigger)}"]`);
    } else if (action === 'check') await check(id);
    else if (action === 'focus-operation') focus(`[data-workface-operation="${CSS.escape(id)}"]`, 'nearest');
    else if (action === 'cancel-operation') await cancelOperation(id);
    else if (action === 'operation-reload') { readOperations(projection(), true); render(); }
  }

  function input(event) {
    const field = event.target;
    if (field.dataset?.moduleWorkNote !== undefined) {
      if (directoryDenied || read().workspaceRead?.status !== 'available' || read().workspaceRead?.stale) return;
      const work = route?.kind === 'module' && route.workId === field.dataset.moduleWorkNote
        ? selectedGroupWork(route.workId) : route?.kind === 'work' && route.id === field.dataset.moduleWorkNote
          ? currentWork(route.id) : null;
      if (work?.id === field.dataset.moduleWorkNote && work.ref?.revision_id) {
        if (field.value) groupNotes.set(work.id, {
          text: field.value, revision: groupNotes.get(work.id)?.revision ?? work.ref.revision_id,
        });
        else groupNotes.delete(work.id);
      }
      return;
    }
    if (field.matches?.('[data-module-compare-range]') && route?.kind === 'module') {
      route.comparisonWidth = applyModuleComparisonWidth(field);
      return;
    }
    if (field.matches?.('[data-module-compare-pick]') && route?.kind === 'module') {
      const page = groupSessions(selectedGroupWork(route.workId));
      if (!page?.items.some(item => item.sessionId === field.value)) return;
      const selected = new Set(route.comparisonSessions ?? []);
      if (field.checked && selected.size < 2) selected.add(field.value);
      if (!field.checked) selected.delete(field.value);
      route.comparisonSessions = [...selected];
      render();
      focus(`[data-module-compare-pick][value="${CSS.escape(field.value)}"]`, 'nearest');
      return;
    }
    const form = field.closest('[data-studio-form]')?.dataset.studioForm;
    if (form === 'trial-reason' && field.name === 'reason' && route?.execution?.at(-1)?.kind === 'trial') {
      route.execution.at(-1).reason = field.value;
      return;
    }
    if (form === 'project-document' || form === 'project-document-catalog') { documentUI.input(field); return; }
    if (form === 'start' && start) {
      if (start.scope !== operationScope(projection())) return;
      if (field.name === 'planItem') {
        const value = field.value;
        if (value === start.planItem || value && !start.plan?.items[value]) return;
        if (!start.planItem) start.freeGoal = start.goal;
        start.planItem = value;
        start.goal = value ? start.plan.items[value].label : start.freeGoal;
        render();
        focus('form[data-studio-form="start"] select[name="planItem"]', 'nearest');
      } else if (field.name === 'moduleId') {
        start.moduleId = field.value || null;
        start.moduleChosen = true;
        render();
        focus('form[data-studio-form="start"] select[name="moduleId"]', 'nearest');
      } else if (field.name === 'goal') {
        start.goal = field.value;
      }
      return;
    }
    if (field.hasAttribute('data-studio-outcome-module')) {
      outcomeModule = field.value;
      render(); focus('[data-studio-outcome-module]');
    }
    if (form === 'intake' && field.name === 'text') {
      intake ??= { text: '', source: null };
      intake.text = field.value;
    }
    if (form === 'candidate-field' && candidateEdit) candidateEdit.values[field.name] = field.value;
    if (form !== 'basis' || !basis) return;
    const module = basis.modules[Number(field.closest('[data-studio-module]')?.dataset.studioModule)];
    if (module && field.name === 'dependency') module.dependencies = [...field.closest('.studio-dependencies').querySelectorAll('input:checked')].map(input => input.value);
    else if (module && ['name', 'responsibility', 'parentId'].includes(field.name)) module[field.name] = field.value;
    else if (field.name === 'confirmCurrent') basis.confirmedDigest = field.checked ? projection()?.requirement?.ref?.digest ?? '' : undefined;
    else if (['title', 'goal', 'scope', 'criteria', 'nonGoals'].includes(field.name)) basis[field.name] = field.value;
  }

  async function submit(event) {
    const form = event.target;
    const name = form.dataset.studioForm;
    if (!name) return false;
    event.preventDefault();
    if (name === 'execution-search') {
      route = { kind: 'execution-index', filter: route?.kind === 'execution-index' ? route.filter ?? 'active' : 'active', asOf: projection()?.asOf,
        search: String(new FormData(form).get('search') ?? '').trim().slice(0, 160) };
      render();
      focus('[data-studio-form="execution-search"] input', 'nearest');
      return true;
    }
    if (name === 'trial-reason' && route?.kind === 'work' && route.execution?.at(-1)?.kind === 'trial') {
      const work = currentWork(route.id);
      if (work) confirmPackageTrial(work, route.execution.at(-1));
      return true;
    }
    if (name === 'project-document') {
      await documentUI.submit();
    } else if (name === 'candidate-field') {
      saveCandidateField(form);
    } else if (name === 'filter') {
      moduleFilter = String(new FormData(form).get('query') ?? '').trim();
      pageIndex = 0;
      render();
      focus('.studio-index-controls input');
    } else if (name === 'module-work-filter' && route?.kind === 'module') {
      const query = String(new FormData(form).get('query') ?? '').trim();
      route.workFilter = Array.from(query).slice(0, 160).join('');
      selectGroupWork('');
      route.groupPages = { ...route.groupPages, works: 0 };
      render();
      focus('form[data-studio-form="module-work-filter"] input');
    } else if (name === 'relation-search' && route?.kind === 'relations') {
      route.search = String(new FormData(form).get('search') ?? '').trim();
      render();
      focus('form[data-studio-form="relation-search"] input');
    } else if (name === 'relations') {
      const id = new FormData(form).get('moduleId');
      if (id && (currentModule(id) || selectedDirectoryModule(id))) {
        dismissSuccessFeedback();
        route = { ...route, kind: 'relations', id, edge: '', expanded: [], cursors: {} };
        render();
        focus('#project-relation-center');
      }
    } else if (name === 'start' && start?.goal.trim()) {
      const draft = start;
      const current = () => start === draft && draft.scope === operationScope(projection());
      if (!current()) return true;
      const { selectedUnavailable, needsChoice } = startModuleChoices();
      if (selectedUnavailable || needsChoice) {
        render();
        focus('form[data-studio-form="start"] select[name="moduleId"]', 'nearest');
        return true;
      }
      if (draft.planItem && !sameExactRef(draft.plan.ref, projection()?.requirement?.ref)) {
        render();
        focus('form[data-studio-form="start"] select[name="planItem"]', 'nearest');
        return true;
      }
      const input = { goal: draft.goal.trim(), moduleId: draft.moduleId || null,
        ...(draft.planItem ? { expectedBasisRef: draft.plan.ref } : {}) };
      await mutate('create-work', input, { current, after(receipt) {
        start = null;
        const item = list(receipt?.object_refs).find(ref => ref.object_type === 'project_work');
        if (item) open('work', item.object_id);
      } });
    } else if (name === 'intake') {
      const text = intake?.text ?? '';
      const source = intake?.source;
      if (!text.trim() && !source) {
        form.querySelector('[data-studio-form-error]').textContent = '请写一段项目说明或选择要导入的回合。';
        return true;
      }
      await mutate('save-basis-intake', { text, expectedRef: projection()?.intake?.ref ?? null, ...(source ? { sourceSession: source.sessionId, endSeq: source.endSeq } : {}) },
        { async after() {
          const inBrief = Boolean(form.closest?.('.project-brief') || form.closest?.('.desk-home-intake'));
          intake = { text: '', source: null };
          if (form.hasAttribute?.('data-start-project-talk') && await discussProject?.(text || projection()?.intake?.text || '')) return;
          if (inBrief) focus([':is(.project-brief-intake,.desk-home-intake) [data-atlas-focus="waiting"]',
            ':is(.project-brief-intake,.desk-home-intake) [data-atlas-focus="source"]'], true);
          else openIntake();
        } });
    } else if (name === 'basis' && basis) {
      const data = projection();
      const split = text => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const criteria = split(basis.criteria), nonGoals = split(basis.nonGoals);
      const error = form.querySelector('[data-studio-form-error]');
      const head = data?.requirement?.ref;
      const changed = head?.digest !== basis.expectedRef?.digest;
      if ((changed || basis.reviewCurrent) && basis.confirmedDigest !== (head?.digest ?? '')) {
        error.textContent = '请核对当前版后再提交。'; return true;
      }
      if ([criteria, nonGoals].some(lines => lines.length > 12 || lines.some(line => line.length > 500))) {
        error.textContent = '完成标准和以后再做各限 12 项，每项至多 500 字。';
        return true;
      }
      if (!basis.title.trim() || !basis.goal.trim() || basis.modules.some(module => !module.name.trim() || !module.responsibility.trim())) {
        error.textContent = '请填写说明标题、目标和各模块的名称及职责。';
        return true;
      }
      const { title, goal, scope } = basis;
      const modules = basis.modules.filter(module => {
        const current = currentModule(module.id);
        return !current || current.name !== module.name || current.responsibility !== module.responsibility
          || (current.parentId ?? '') !== (module.parentId ?? '') || JSON.stringify(current.dependencies) !== JSON.stringify(module.dependencies);
      }).map(module => ({ ...module, name: module.name.trim(), responsibility: module.responsibility.trim(), parentId: module.parentId || null }));
      await mutate('publish-basis', { expectedRef: changed ? data?.requirement?.ref ?? null : basis.expectedRef, title: title.trim(), goal: goal.trim(),
        scope, criteria, nonGoals, modules, ...(basis.draftRef ? { draftRef: basis.draftRef } : {}) }, { after() { basis = null; intake = null; } });
    }
    return true;
  }

  function currentLocation() {
    const origin = route?.kind === 'directory' ? moduleListLocation() : route && { ...route };
    const document = documentUI.location();
    return document ? { kind: 'document', ...document, origin } : origin;
  }

  return { act, inlineAction, inlineBranchDecision, branchDecisionRecovery, input, submit, view, homeIntakeView, auxiliaryView, closeAux, outcomesView, locationForSession, rememberWork, rememberedWork, dismissSuccessFeedback,
    canConfirmWorkResult(workId) {
      readOperations(projection());
      return canSubmit('confirm-work-result', workId);
    },
    updateProductDeclaration: documentUI.updateProductDeclaration,
    snapshotPersonalState, restorePersonalState, restorePersonalFocus,
    captureSelection(selection, container) { return documentUI.captureSelection?.(selection, container); },
    restoreSelection(selection, container) { return documentUI.restoreSelection?.(selection, container); },
    clearReaderSelection() { documentUI.clearSelection?.(); },
    openDirectoryItem,
    resetView() { route = null; auxiliary = null; pageIndex = 0; moduleFilter = ''; archivedModules = false; documentUI.close(); },
    location: currentLocation, canRestoreDocument: documentUI.canRestoreBookmark, canListDocument: documentUI.canListLocation,
    restoreLocation(value, onReady) {
      route = value?.kind === 'document' ? value.origin : value;
      if (route?.kind === 'directory') {
        moduleFilter = route.filter ?? '';
        pageIndex = route.pageIndex ?? 0;
        archivedModules = route.archived === true;
      }
      auxiliary = null;
      documentUI.close();
      if (value?.kind === 'document') return documentUI.restoreLocation(value.token, onReady, value.bookmark);
    },
    hasAuxiliary: () => Boolean(auxiliary) && !documentUI.hasOpen(),
    hasDocument: documentUI.hasOpen, backDocument: documentUI.back, openDocument: documentUI.openReference,
    dispose() { alive = false; unresolved.clear(); groupNotes.clear(); documentUI.dispose(); },
  };
}
