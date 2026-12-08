// Read-only data layer for the module IDE.
//
// Everything here derives from the host's authenticated readers. The layer
// keeps each directory page pinned to the workspace watermark, never invents
// business facts and exposes explicit unknown/partial states so surfaces can
// state what they do not know.
import {
  list, obj, exactRef, sameRef, groupBy, uniqueBy, modulePath, modulePathText, businessDependencyId,
  qualifiedModuleName, sessionLabel, isPlaceholderTitle, truncate, refKey, versionTag,
  statusTone, executionLabel, executionTone, pendingWorkResultOptions,
} from './format.js';

const DIRECTORY_PAGE_LIMIT = 50;
const MODULE_CONVERSATION_LIMIT = 24;
const MAX_CHAIN_PAGES = 4;
const EXECUTION_DIRECTORIES = ['work-branches', 'work-attempts', 'work-candidates', 'work-checks'];
const CHECK_TYPE = 'execution_flow_checker_receipt';
const BRANCH_DECISIONS = 'work-branch-decisions';
const BRANCH = 'execution_flow_dispatch_branch';
const FORMAL_BINDING = 'project_work_formal_binding';
const WATERMARK = /^[0-9]{1,19}$/;
const PRIVATE_QUESTIONS = new Set(['module-questions', 'conversation-questions']);
const EXECUTION_PIN_TYPES = { 'work-branches': 'execution_flow_dispatch_branch', 'work-attempts': 'attempt', 'work-checks': CHECK_TYPE };

const pinnedRef = (ref, projectId, type) => exactRef(ref, projectId, type) && /^[a-f0-9]{64}$/.test(ref.digest);
const pinKey = ref => ref ? [ref.project_id, ref.object_type, ref.object_id, ref.revision_id, ref.digest] : null;
const readKey = (scope, request) => JSON.stringify([scope.projectId, scope.storeId, request]);

export const hasPortableBinding = binding => Boolean(binding?.id && binding.structureId);

// The current binding identifies the portable project. An unchanged module can still
// cite an earlier structure revision, so resolve its peers by their stable module IDs.
export function businessDependencyIndex(rows, portableProject) {
  const projectId = hasPortableBinding(portableProject) ? portableProject.id : null;
  const localIds = new Map();
  const byConsumer = new Map(), unresolved = new Set();
  for (const row of rows) {
    const source = row.portableSource;
    if (projectId && source?.projectId === projectId && source.moduleId) {
      localIds.set(source.moduleId, localIds.has(source.moduleId) ? null : row.id);
    }
  }
  for (const row of rows) {
    const providers = new Map();
    for (const item of list(row.dependencies)) {
      const provider = businessDependencyId(item);
      if (!provider || provider === row.id) continue;
      const label = row.dependencyLabels && Object.hasOwn(row.dependencyLabels, provider) ? row.dependencyLabels[provider] : null;
      providers.set(provider, { from: provider, to: row.id, kind: 'dependency', label: item?.verb || label || '提供依据',
        hasHardDependency: true, portableDeclarations: [] });
    }
    const source = row.portableSource;
    if (projectId && source?.projectId === projectId) {
      for (const declaration of list(source.dependsOn)) {
        const provider = localIds.get(declaration?.module);
        if (!provider || localIds.get(source.moduleId) !== row.id) {
          unresolved.add(row.id);
          continue;
        }
        const edge = providers.get(provider) ?? { from: provider, to: row.id, kind: 'dependency',
          label: '资料记载的依赖', hasHardDependency: false, portableDeclarations: [] };
        edge.portableDeclarations.push({ projectId, moduleId: source.moduleId, structureId: source.structureId,
          module: declaration.module, source: declaration.source ?? null });
        providers.set(provider, edge);
      }
    }
    byConsumer.set(row.id, providers);
  }
  return { byConsumer, unresolved };
}

const workStateLabel = {
  open: '进行中', completed: '已结束', abandoned: '已放弃',
};

const formalPhaseLabel = {
  draft: '正式任务草案', designing: '设计中', dispatch_ready: '等待派发', executing: '执行中',
  verifying: '核验中', delivery_ready: '等待交付申请', approval_pending: '交付待审批',
  delivering: '交付中', closed: '正式任务已关闭', unknown: '正式任务阶段待核对',
};

export function createIdeData(ctx = {}) {
  const mode = ctx.mode ?? (ctx.fixture ? 'preview' : 'live');
  const directoryReads = new Map();
  const chains = new Map();
  const recordReads = new Map();
  const workflowReads = new Map();
  const pendingReads = new WeakMap();
  let resultsOlder = null;
  let resultsOlderFor = null;
  let resultsRequest = null;
  let generation = 0;

  const render = () => { try { ctx.render?.(); } catch { /* render is best effort */ } };
  const snapshot = () => ctx.snapshot?.() ?? {};
  const notify = message => { try { ctx.toast?.(message); } catch { /* ignore */ } };

  function scope() {
    const read = snapshot();
    const data = read.data?.projectContinuity;
    if (data?.schema !== 'project-continuity/1') return null;
    if (data.asOf !== read.data?.asOf || !data.projectId || !data.storeId) return null;
    return { projectId: data.projectId, storeId: data.storeId, asOf: String(data.asOf) };
  }

  function projection() {
    const current = scope();
    if (!current) return null;
    return snapshot().data.projectContinuity;
  }

  function workspace() {
    return snapshot().data ?? null;
  }

  function readState() {
    const read = snapshot();
    const source = read.workspaceRead;
    const status = source?.status ?? (read.data ? 'available' : 'loading');
    return {
      status,
      stale: source?.stale === true,
      reason: source?.reason ?? null,
      lastSuccessAt: source?.lastSuccessAt ?? null,
      loading: !read.data && ['idle', 'loading', 'catalog-loading'].includes(status),
      forbidden: source?.status === 'forbidden',
    };
  }

  function reset() {
    generation += 1;
    directoryReads.clear();
    chains.clear();
    recordReads.clear();
    workflowReads.clear();
    resultsOlder = null;
    resultsOlderFor = null;
    resultsRequest = null;
  }

  function invalidate() {
    for (const cache of [directoryReads, chains, recordReads, workflowReads]) {
      for (const [key, entry] of cache) {
        if (entry.kind === BRANCH_DECISIONS || ['error', 'partial', 'unverified', 'unavailable', 'denied'].includes(entry.status)) {
          cache.delete(key);
        }
      }
    }
  }

  function readGuard(current = scope()) {
    const token = generation;
    const sceneCurrent = ctx.captureReadScope?.();
    return () => {
      const latest = scope();
      return token === generation && sceneCurrent?.() !== false && latest?.projectId === current?.projectId &&
        latest?.storeId === current?.storeId && latest?.asOf === current?.asOf;
    };
  }

  function cached(cache, key) {
    const entry = cache.get(key);
    if (entry && pendingReads.get(entry)?.() === false) {
      cache.delete(key);
      return null;
    }
    return entry;
  }

  function watchRead(entry, current) {
    const active = readGuard(current);
    pendingReads.set(entry, active);
    return active;
  }

  // ---------------------------------------------------------------------
  // Directory reads (pinned single page and auto-chained pages)
  // ---------------------------------------------------------------------

  function pageError(error, kind) {
    const status = error?.status;
    if ([401, 403].includes(status) || ['FORBIDDEN', 'PERMISSION_DENIED', 'PROJECT_NOT_BOUND',
      'HOST_SESSION_CHANGED', 'MEMBER_TERM_ENDED'].includes(error?.code)) return 'denied';
    if (error?.code === 'REFERENCE_NOT_FOUND') return PRIVATE_QUESTIONS.has(kind) ? 'denied' : 'missing';
    if (status === 404) return 'unsupported';
    return 'error';
  }

  function directory(input) {
    const current = scope();
    if (!current || ctx.readDirectory == null) return null;
    const asOf = String(input.as_of_seq ?? current.asOf);
    const latest = input.kind === BRANCH_DECISIONS;
    const request = latest ? { ...input } : { ...input, as_of_seq: asOf };
    const key = readKey(current, latest ? { ...request, as_of_seq: asOf } : request);
    const previous = cached(directoryReads, key);
    if (previous) return previous;
    const entry = { status: 'loading', items: [], kind: input.kind, asOf, request };
    directoryReads.set(key, entry);
    const active = watchRead(entry, current);
    entry.pending = Promise.resolve()
      .then(() => active() ? ctx.readDirectory(request) : null)
      .then(result => {
        if (!active()) return;
        if (result?.status === 'denied') {
          entry.status = 'denied';
          return;
        }
        if (!directoryEnvelopeMatches(result, request, current, asOf, latest)) {
          Object.assign(entry, { status: 'unverified', error: '目录来源或水位无法核对。' });
          return;
        }
        if (!Array.isArray(result.items) || !directoryScopeMatches(result, request, current.projectId)) {
          Object.assign(entry, { status: 'unverified', error: '目录对象归属无法核对。' });
          return;
        }
        if (['work-sessions', 'work-context'].includes(input.kind) &&
            (result.workId !== input.workId || result.workRef?.object_id !== input.workId ||
             result.workRef?.object_type !== 'project_work' || !exactRef(result.workRef, current.projectId))) {
          Object.assign(entry, { status: 'unverified', error: '工作上下文归属无法核对。' });
          return;
        }
        Object.assign(entry, result, { status: 'available', loadedAt: Date.now() });
      })
      .catch(error => {
        if (!active()) return;
        const status = pageError(error, input.kind);
        Object.assign(entry, { status, error: '项目目录暂不可读，请核对当前项目连接。', code: error?.code ?? null });
      })
      .finally(() => {
        if (!active()) return;
        pendingReads.delete(entry);
        render();
      });
    return entry;
  }

  // Chains read consecutive pages of one stable filtered directory. They never
  // mix watermarks and stop at a bounded page budget.
  function chain(input, { pages = MAX_CHAIN_PAGES, cachedOnly = false } = {}) {
    const current = scope();
    if (!current || ctx.readDirectory == null) return null;
    const base = { ...input, as_of_seq: String(input.as_of_seq ?? current.asOf) };
    const key = readKey(current, { ...base, cursor: null });
    const existing = cached(chains, key);
    if (cachedOnly) return existing ?? null;
    if (existing) {
      maybeGrow(key);
      return existing;
    }
    const state = { status: 'idle', items: [], pages: 0, nextCursor: null, loading: false, error: null, key, base,
      limit: pages, asOf: base.as_of_seq, projectId: current.projectId, storeId: current.storeId,
      complete: false, coverage: [] };
    chains.set(key, state);
    maybeGrow(key);
    return state;
  }

  function maybeGrow(key) {
    const state = chains.get(key);
    if (!state || state.loading || !['idle', 'available'].includes(state.status)) return;
    if (state.pages > 0 && !state.nextCursor) return;
    if (state.pages >= state.limit) return;
    const input = { ...state.base, ...(state.nextCursor ? { cursor: state.nextCursor } : {}) };
    state.loading = true;
    if (state.pages === 0) state.status = 'loading';
    const active = watchRead(state, scope());
    state.pending = Promise.resolve()
      .then(() => active() ? ctx.readDirectory(input) : null)
      .then(result => {
        if (!active()) return;
        if (result?.status === 'denied') {
          state.status = 'denied';
          state.items = [];
          return;
        }
        if (result?.schema !== 'project-directory/1' || result.kind !== state.base.kind ||
          result.projectId !== state.projectId || result.storeId !== state.storeId ||
          result.asOf !== state.asOf || !Array.isArray(result.items) ||
          (result.nextCursor != null && (typeof result.nextCursor !== 'string' || result.nextCursor === state.nextCursor)) ||
          !directoryScopeMatches(result, state.base, state.projectId)) {
          state.status = 'unverified';
          state.error = '目录来源无法核对。';
          return;
        }
        state.pages += 1;
        state.nextCursor = result.nextCursor ?? null;
        state.coverage.push(result.coverage ?? null);
        const itemKey = item => JSON.stringify([item.ref?.object_type ?? null, item.id]);
        const seen = new Set(state.items.map(itemKey));
        for (const item of result.items) {
          const key = itemKey(item);
          if (seen.has(key)) continue;
          seen.add(key);
          state.items.push(item);
        }
        // The module listing attests membership through its cursor. Its rows do not attest parentage or dependencies.
        const modulesListed = state.base.kind === 'modules' && result.nextCursor === null &&
          state.coverage.every(coverage => coverage === null);
        state.complete = modulesListed || (!state.nextCursor && state.coverage.every(coverage => ['complete', 'partial'].includes(coverage?.state)));
        state.status = state.nextCursor && state.pages >= state.limit ? 'partial' : 'available';
      })
      .catch(error => {
        if (!active()) return;
        const status = pageError(error, state.base.kind);
        state.status = state.items.length ? 'partial' : status;
        if (status === 'denied') {
          state.status = 'denied';
          state.items = [];
        }
        state.error = '目录暂不可读。';
      })
      .finally(() => {
        if (!active()) return;
        pendingReads.delete(state);
        state.loading = false;
        render();
        maybeGrow(key);
      });
  }

  function moduleConversationCapacity(moduleId) {
    const page = moduleId ? chain({ kind: 'module-conversations', moduleId, limit: MODULE_CONVERSATION_LIMIT }) : null;
    const active = list(page?.items).filter(row => row.state === 'active' && row.sessionId && row.workId == null).length;
    return { active, limit: MODULE_CONVERSATION_LIMIT, reached: active >= MODULE_CONVERSATION_LIMIT };
  }

  // ---------------------------------------------------------------------
  // Records and workflows
  // ---------------------------------------------------------------------

  function directoryEnvelopeMatches(result, input, current, asOf, latest = false) {
    return result?.schema === 'project-directory/1' && result.projectId === current.projectId &&
      result.storeId === current.storeId && result.kind === input.kind &&
      (latest ? typeof result.asOf === 'string' && WATERMARK.test(result.asOf) && WATERMARK.test(asOf) && BigInt(result.asOf) >= BigInt(asOf)
        : result.asOf === asOf);
  }

  function branchDecisionScopeMatches(result, input, projectId) {
    const binding = result.workBindingRef;
    if (result.workId !== input.workId || result.workRef?.object_id !== input.workId ||
        !pinnedRef(result.workRef, projectId, 'project_work') || result.conversationId !== input.conversationId ||
        result.nextCursor !== null || !['complete', 'partial', 'unknown'].includes(result.coverage?.state)) return false;
    if (binding == null) return result.items.length === 0;
    if (binding.object_id !== input.workId || !pinnedRef(binding, projectId, FORMAL_BINDING)) return false;
    const scopedInput = value => value?.conversationId === input.conversationId &&
      sameRef(value.workBindingRef, binding) && pinnedRef(value.branchRef, projectId, BRANCH);
    const ids = new Set();
    return result.items.every(row => {
      if (ids.has(row.id) || row.id !== row.ref?.object_id || !pinnedRef(row.ref, projectId, BRANCH) ||
          (row.attemptRef != null && !pinnedRef(row.attemptRef, projectId, 'attempt')) ||
          (row.candidateRef != null && !pinnedRef(row.candidateRef, projectId, 'candidate_manifest')) ||
          (row.selected != null && !pinnedRef(row.selected, projectId, 'selection'))) return false;
      ids.add(row.id);
      const adopt = row.adoption?.input;
      if (row.adoption != null && (!scopedInput(adopt) || !sameRef(adopt.branchRef, row.ref) ||
          !sameRef(adopt.attemptRef, row.attemptRef) || !pinnedRef(adopt.candidateRef, projectId, 'candidate_manifest') ||
          !sameRef(adopt.candidateRef, row.candidateRef) || !pinnedRef(adopt.verificationRef, projectId, 'verification') ||
          !Object.hasOwn(adopt, 'expectedSelectionRef') ||
          (adopt.expectedSelectionRef != null && !pinnedRef(adopt.expectedSelectionRef, projectId, 'selection')))) return false;
      if (row.retry == null) return true;
      return Array.isArray(row.retry.choices) && row.retry.choices.every(choice => scopedInput(choice?.input) &&
        sameRef(choice.input.previousAttemptRef, row.attemptRef) &&
        choice.input.branchRef.object_id !== row.id && choice.branchId === choice.input.branchRef.object_id) &&
        Array.isArray(row.retry.recorded) && row.retry.recorded.every(item => pinnedRef(item?.ref, projectId, 'execution_flow_retry') &&
          item.branchId === item.ref.object_id && item.branchId !== row.id);
    });
  }

  function directoryScopeMatches(result, input, projectId) {
    if (result.items.some(item => typeof item?.id !== 'string' || !item.id)) return false;
    if (input.kind === BRANCH_DECISIONS) return branchDecisionScopeMatches(result, input, projectId);
    if (EXECUTION_DIRECTORIES.includes(input.kind) || input.kind === 'work-check-items') {
      if (result.workId !== input.workId || result.workRef?.object_id !== input.workId ||
          !pinnedRef(result.workRef, projectId, 'project_work')) return false;
      if (input.kind === 'work-check-items') {
        return sameRef(result.checkRef, input.checkRef) && result.items.every(item =>
          input.itemId == null || item.itemId === input.itemId);
      }
      if (input.kind === 'work-candidates') {
        return result.items.every(item => ['candidate_manifest', 'project_combination_candidate'].includes(item.ref?.object_type) &&
          pinnedRef(item.ref, projectId) && sameRef(item.objectRef ?? item.ref, item.ref));
      }
      return result.items.every(item => pinnedRef(item.ref, projectId, EXECUTION_PIN_TYPES[input.kind]) &&
        (item.objectRef == null || sameRef(item.objectRef, item.ref)));
    }
    if (input.kind === 'module-packages') {
      return result.moduleId === input.moduleId && result.moduleRef?.object_id === input.moduleId &&
        pinnedRef(result.moduleRef, projectId, 'business_module') && result.items.every(item =>
          pinnedRef(item.ref, projectId, 'project_module_package') && item.moduleRef?.object_id === input.moduleId);
    }
    if (input.kind === 'works' && input.moduleId) return result.moduleId === input.moduleId;
    if (input.kind === 'relations') return result.source?.id === input.moduleId && result.direction === input.direction;
    if (input.kind === 'participations') return result.source?.id === input.moduleId;
    if (['module-conversations', 'module-conversation-intent', 'module-members', 'module-questions'].includes(input.kind)) {
      return result.moduleId === input.moduleId &&
        (input.kind !== 'module-conversation-intent' || result.clientIntentId === input.clientIntentId);
    }
    if (input.kind === 'conversation-questions') return result.conversationId === input.conversationId;
    if (input.kind === 'work-deliverables') {
      if (input.workId) return result.workId === input.workId && result.items.every(item =>
        item.workRef?.object_id === input.workId && pinnedRef(item.workRef, projectId, 'project_work'));
      return result.moduleId === input.moduleId && result.items.every(item =>
        [item.primaryModuleRef, item.responsibleModuleRef].some(ref =>
          ref?.object_id === input.moduleId && pinnedRef(ref, projectId, 'business_module')));
    }
    return true;
  }

  function record(ref, asOf = null) {
    const current = scope();
    if (!current || !pinnedRef(ref, current.projectId) || ctx.readRecord == null) return null;
    const watermark = String(asOf ?? current.asOf);
    const key = readKey(current, [watermark, pinKey(ref)]);
    const previous = cached(recordReads, key);
    if (previous) return previous;
    const entry = { status: 'loading', ref, asOf: watermark };
    recordReads.set(key, entry);
    const active = watchRead(entry, current);
    Promise.resolve()
      .then(() => active() ? ctx.readRecord(ref, watermark) : null)
      .then(result => {
        if (!active()) return;
        if (result?.schema !== 'project-continuity-record/1' || result.projectId !== current.projectId ||
            result.storeId !== current.storeId || result.asOf !== watermark || !sameRef(result.ref, ref)) {
          Object.assign(entry, { status: 'unverified', error: '正文来源、水位或摘要无法核对。' });
        } else {
          Object.assign(entry, { status: 'available', record: result.record, source: result.source, current: result.current });
        }
      })
      .catch(error => {
        if (!active()) return;
        Object.assign(entry, { status: pageError(error) === 'denied' ? 'denied' : 'error', error: '正文暂不可读。' });
      })
      .finally(() => {
        if (!active()) return;
        pendingReads.delete(entry);
        render();
      });
    return entry;
  }

  function workflow(taskRef, checkRef = null, asOf = null) {
    const current = scope();
    if (!current || !pinnedRef(taskRef, current.projectId, 'task') || ctx.workflowRead == null ||
        (checkRef != null && !pinnedRef(checkRef, current.projectId, CHECK_TYPE))) return null;
    const watermark = String(asOf ?? current.asOf);
    const key = readKey(current, [watermark, pinKey(taskRef), pinKey(checkRef)]);
    const previous = cached(workflowReads, key);
    if (previous) return previous;
    const entry = { status: 'loading', asOf: watermark };
    workflowReads.set(key, entry);
    const active = watchRead(entry, current);
    entry.pending = Promise.resolve()
      .then(() => active() ? ctx.workflowRead({ action: 'read', task_ref: taskRef, as_of_seq: watermark,
        ...(checkRef == null ? {} : { check_ref: checkRef }) }) : null)
      .then(result => {
        if (!active()) return;
        if (result?.status === 'unavailable') {
          Object.assign(entry, { status: 'unavailable', error: result.reason });
        } else if (result?.status !== 'available' || result.schema !== 'workbench-workflow/1' ||
          result.projectId !== current.projectId || result.storeId !== current.storeId || result.asOf !== watermark ||
          !sameRef(result.taskRef, taskRef) || (checkRef != null && result.executionEvidence?.selectedCheck?.status === 'available' &&
            !sameRef(result.executionEvidence.selectedCheck.check?.objectRef, checkRef))) {
          Object.assign(entry, { status: 'unverified', error: '执行流程来源、水位或摘要无法核对。' });
        } else {
          Object.assign(entry, { status: 'available', data: result });
        }
      })
      .catch(error => {
        if (!active()) return;
        Object.assign(entry, { status: 'error', error: error?.message ?? '执行流程暂不可读。' });
      })
      .finally(() => {
        if (!active()) return;
        pendingReads.delete(entry);
        render();
      });
    return entry;
  }

  function modulePackages(moduleId, asOf = null) {
    return moduleId ? chain({ kind: 'module-packages', moduleId, limit: DIRECTORY_PAGE_LIMIT, as_of_seq: asOf }) : null;
  }

  function checkItems(workId, checkRef, itemId = null, asOf = null) {
    const current = scope();
    if (!workId || !pinnedRef(checkRef, current?.projectId, CHECK_TYPE)) return null;
    return chain({ kind: 'work-check-items', workId, checkRef, ...(itemId ? { itemId } : {}),
      limit: DIRECTORY_PAGE_LIMIT, as_of_seq: asOf });
  }

  function executionEvidence(work, asOf = null) {
    const byWork = kind => chain({ kind, workId: work.id, limit: DIRECTORY_PAGE_LIMIT, as_of_seq: asOf });
    return { branches: byWork('work-branches'), attempts: byWork('work-attempts'),
      candidates: byWork('work-candidates'), checks: byWork('work-checks'), packages: modulePackages(work.moduleId, asOf) };
  }

  function branchDecisions(workId, conversationId) {
    return mode === 'live' && workId && conversationId
      ? directory({ kind: BRANCH_DECISIONS, workId, conversationId }) : null;
  }

  async function rereadBranchDecisions(workId, conversationId, commitSeq = null) {
    const current = scope();
    if (mode !== 'live' || !current || !ctx.readDirectory || !workId || !conversationId) return null;
    const input = { kind: BRANCH_DECISIONS, workId, conversationId };
    const data = await ctx.readDirectory(input);
    const latest = scope();
    const floor = commitSeq == null ? current.asOf : String(commitSeq);
    if (latest?.projectId !== current.projectId || latest?.storeId !== current.storeId ||
        !directoryEnvelopeMatches(data, input, current, floor, true) || !Array.isArray(data.items) ||
        !directoryScopeMatches(data, input, current.projectId)) return null;
    return data;
  }

  // ---------------------------------------------------------------------
  // Host results (the recent native turns)
  // ---------------------------------------------------------------------

  function results() {
    const current = snapshot();
    const initial = current.data?.hostResults ?? null;
    const older = resultsOlderFor === initial ? resultsOlder : null;
    const page = older ?? initial;
    if (!page) return { status: ctx.results ? 'loading' : 'unavailable', items: [], older: false, nextCursor: null };
    const olderItems = older ? list(older.items) : [];
    const items = older ? [...olderItems] : list(page.items);
    return {
      status: 'available', items, older: Boolean(older), nextCursor: older ? older.nextCursor : page.nextCursor,
      gaps: page.gaps ?? [], limited: page.limited === true, stale: current.workspaceRead?.stale === true,
      sessionNavigation: Boolean(ctx.host?.openSession),
    };
  }

  function resultFor(sessionId) {
    return results().items.find(item => item.sessionId === sessionId) ?? null;
  }

  function latestTurns() {
    const map = new Map();
    for (const item of results().items) {
      const previous = map.get(item.sessionId);
      if (!previous) map.set(item.sessionId, [item]);
      else if (previous.length < 4) previous.push(item);
    }
    return map;
  }

  function loadOlderResults() {
    const current = snapshot();
    const initial = current.data?.hostResults ?? null;
    const cursor = results().nextCursor;
    if (!ctx.loadOlderResults || !cursor || resultsRequest?.()) return;
    const active = readGuard();
    resultsRequest = active;
    Promise.resolve().then(() => active() ? ctx.loadOlderResults(cursor) : null).then(page => {
      if (!active()) return;
      if (page) { resultsOlder = page; resultsOlderFor = initial; }
      else resultsOlderFor = null;
    }).catch(() => { if (active()) resultsOlderFor = null; }).finally(() => {
      if (resultsRequest === active) resultsRequest = null;
      if (active()) render();
    });
  }

  function attention() {
    try { return list(ctx.attention?.()); } catch { return []; }
  }

  function learning() {
    return ctx.learning?.() ?? null;
  }

  // ---------------------------------------------------------------------
  // Project projection derivations
  // ---------------------------------------------------------------------

  const isTruncatedModules = () => {
    const cov = projection()?.coverage?.truncated;
    return list(cov).includes('businessModules') || cov === true;
  };
  const modulesDirectory = () => (isTruncatedModules() && ctx.readDirectory != null)
    ? chain({ kind: 'modules', limit: DIRECTORY_PAGE_LIMIT }, { pages: 10 })
    : null;
  const modules = () => {
    const base = list(projection()?.businessModules);
    const dir = modulesDirectory();
    if (!dir?.items?.length) return base;
    const byId = new Map();
    for (const row of base) byId.set(row.id, row);
    for (const item of dir.items) {
      if (!byId.has(item.id)) byId.set(item.id, {...item, name:item.name || item.title});
      else byId.set(item.id, { ...item, ...byId.get(item.id) });
    }
    return [...byId.values()];
  };
  const works = () => list(projection()?.works);
  const documents = () => list(projection()?.documents);
  const versions = () => list(projection()?.versions);
  const impacts = () => list(projection()?.impacts);
  const requirement = () => projection()?.requirement ?? null;

  function moduleIndex() {
    const dir = modulesDirectory();
    const rows = modules();
    const byId = new Map(rows.map(row => [row.id, row]));
    const children = new Map();
    for (const row of rows) {
      const parent = row.parentId && byId.has(row.parentId) ? row.parentId : null;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(row);
    }
    for (const rows of children.values()) rows.sort((left, right) => (left.order ?? 0) - (right.order ?? 0) || String(left.name).localeCompare(String(right.name), 'zh-CN'));
    const archived = rows.filter(row => row.archived).length;
    const duplicates = new Set();
    const counts = new Map();
    for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
    for (const [name, count] of counts) if (count > 1) duplicates.add(name);
    const relations = businessDependencyIndex(rows, projection()?.portableProject);
    return { rows, byId, children, roots: children.get(null) ?? [], archived, duplicates, relations,
      truncated: isTruncatedModules() && dir?.complete !== true };
  }

  function moduleOf(id) {
    return moduleIndex().byId.get(id) ?? null;
  }

  function dependenciesOf(module) {
    const { byId, relations } = moduleIndex();
    return [...(relations.byConsumer.get(module?.id)?.keys() ?? [])]
      .map(id => byId.get(id) ?? { id, name: '依赖模块暂不可读', unavailable: true });
  }

  function dependentsOf(module) {
    const { rows, relations } = moduleIndex();
    return rows.filter(row => relations.byConsumer.get(row.id)?.has(module?.id));
  }

  function workIndex() {
    return new Map(works().map(work => [work.id, work]));
  }

  function workOf(id) {
    const listed = works().find(work => work.id === id);
    if (listed) return listed;
    const current = scope();
    if (!current || !id || readState().status !== 'available') return null;
    const page = cached(directoryReads, readKey(current, {kind:'work-context', workId:id, as_of_seq:current.asOf}));
    const row = page?.items?.[0];
    return page?.status === 'available' && row?.id === id && sameRef(page.workRef, row.ref) ?
      { ...row, formalBinding: page.formalBinding ?? row.formalBinding, directoryOnly:true } : null;
  }

  function workSessionDirectory(workId, extend = false) {
    const current = scope();
    if (!current || readState().status !== 'available') return {status:'unavailable', items:[]};
    const items = new Map(), cursors = new Set();
    let cursor = null;
    while (!cursors.has(cursor)) {
      cursors.add(cursor);
      const query = {kind:'work-sessions', workId, limit:50, ...(cursor ? {cursor} : {}), as_of_seq:current.asOf};
      const key = readKey(current, query);
      let page = cached(directoryReads, key);
      if (extend && page && ['error','partial','unverified'].includes(page.status)) {
        directoryReads.delete(key);
        page = null;
      }
      if (!page && (extend || !cursor)) page = directory(query);
      if (page?.status !== 'available') return {status:page?.status ?? (cursor ? 'more' : 'unavailable'),
        items:page?.status === 'denied' ? [] : [...items.values()]};
      for (const row of page.items) if (row.sessionId && row.workRef?.object_id === workId &&
          exactRef(row.workRef, current.projectId, 'project_work')) items.set(row.sessionId, row);
      cursor = page.nextCursor;
      if (!cursor) return {status:'complete', items:[...items.values()]};
    }
    return {status:'unverified', items:[...items.values()]};
  }

  function worksOfModule(moduleId, { includeArchived = false } = {}) {
    return works().filter(work => work.moduleId === moduleId &&
      (includeArchived || (work.disposition !== 'archived' && work.archived !== true)));
  }

  function fixedRequirementRef(work) {
    return work?.documentRefs?.projectRequirementRef ?? work?.basisRef ?? null;
  }

  function workVersion(work) {
    const projectId = scope()?.projectId;
    const inputRef = work?.documentRefs?.projectRequirementRef;
    const basisRef = work?.basisRef;
    const usedInput = exactRef(inputRef, projectId, 'business_requirement');
    const creationOnly = !usedInput && exactRef(basisRef, projectId, 'business_requirement');
    const fixed = usedInput ? inputRef : creationOnly ? basisRef : null;
    const fixedLabel = usedInput ? '工作固定依据' :
      creationOnly ? '创建时需求依据（实际固定版待核对）' : '实际固定版待核对';
    const current = requirement()?.ref ?? null;
    const changed = Boolean(fixed && current && !sameRef(fixed, current));
    return {
      fixed, current, changed, usedInput, creationOnly, fixedLabel,
      fixedTag: fixed ? versionTag(fixed) : '固定版待核对',
      currentTag: current ? versionTag(current) : '现行版待核对',
      impacts: changed ? list(impacts()).filter(item => item.kind === 'work' && item.id === work?.id) : [],
    };
  }

  function moduleVersion(module) {
    const baseline = module?.requirementRef ?? module?.semanticRef ?? module?.ref ?? null;
    const current = requirement()?.ref ?? null;
    return {
      baseline, current,
      changed: Boolean(baseline && current && !sameRef(baseline, current)),
      baselineTag: baseline ? versionTag(baseline) : '模块依据待核对',
      currentTag: current ? versionTag(current) : '现行版待核对',
    };
  }

  function sourceTurns(work) {
    return list(work?.sources).map(source => ({
      ...source,
      latest: null,
    }));
  }

  function readyPreparation(work) {
    const prep = work?.formalPreparation ?? null;
    if (!prep || prep.state !== 'ready') return null;
    if (prep.workRef?.digest && work?.ref?.digest && prep.workRef.digest !== work.ref.digest) return null;
    return prep;
  }

  function capabilityState(name) {
    const entry = projection()?.capabilities?.[name] ?? null;
    if (!entry) return { available: false, state: 'unknown', reason: '当前项目连接未声明这项能力。' };
    return {
      available: entry.state === 'available',
      state: entry.state ?? 'unknown',
      reason: entry.reason ?? (entry.state === 'available' ? '' : '当前项目连接暂未开放此操作。'),
    };
  }

  function samplesOfWork(work) {
    if (!work) return [];
    const seen = new Set();
    const out = [];
    const push = item => {
      if (!item?.id || seen.has(item.id)) return;
      seen.add(item.id);
      out.push(item);
    };
    for (const sample of list(work.samples)) {
      push({
        id: sample.id ?? sample.code ?? sample.label,
        label: sample.label ?? sample.id ?? '样本',
        detail: sample.detail ?? sample.note ?? '',
        ref: sample.ref ?? null,
        source: sample.source ?? 'work',
      });
    }
    for (const doc of list(work.fixedDocs)) {
      if (doc?.ref?.object_type === 'sample' || String(doc?.kind ?? '').includes('样本')) {
        push({
          id: doc.ref?.object_id ?? doc.label,
          label: doc.label ?? doc.ref?.object_id ?? '样本',
          detail: doc.note ?? '',
          ref: doc.ref ?? null,
          source: 'fixedDoc',
        });
      }
    }
    if (work.documentRefs?.sampleRef) {
      const ref = work.documentRefs.sampleRef;
      push({
        id: ref.object_id,
        label: `样本 ${ref.object_id}`,
        detail: '',
        ref,
        source: 'documentRef',
      });
    }
    for (const source of list(work.sources)) {
      for (const art of list(source.artifacts)) {
        if (art?.kind === '样本引用' || art?.ref?.object_type === 'sample') {
          push({
            id: art.ref?.object_id ?? art.label ?? art.path,
            label: art.label ?? art.path ?? art.ref?.object_id ?? '样本',
            detail: art.note ?? '',
            ref: art.ref ?? null,
            source: 'source',
          });
        }
      }
    }
    return out;
  }

  function workOutcome(work) {
    const sources = list(work?.sources);
    const outcomes = list(work?.outcomes);
    const bound = list(work?.boundSessions);
    const version = workVersion(work);
    const freshness = readState();
    const formal = work?.formalBinding ?? null;
    const preparation = readyPreparation(work);
    const phase = formal?.phase ?? null;
    const reviewable = freshness.status === 'available' && !freshness.stale &&
      capabilityState('confirm-work-result').available && ctx.isWriteScopeCurrent?.() !== false &&
      sources.some(source => pendingWorkResultOptions(work, source).length > 0) &&
      ctx.canConfirmWorkResult?.(work.id) !== false;
    const step = nextStepFor({ work, version, freshness, formal, preparation, reviewable, sources, outcomes, bound });
    return {
      work, version, formal, preparation, recordedPreparation: work?.formalPreparation ?? null,
      phase, phaseLabel: phase ? (formalPhaseLabel[phase] ?? formalPhaseLabel.unknown) : null,
      dispositionLabel: workStateLabel[work?.disposition] ?? '状态待核对',
      reviewable, sources, outcomes, bound,
      samples: samplesOfWork(work),
      waiting: waitingFor({ work, phase, preparation, reviewable, sources, outcomes, bound, version }),
      next: step,
    };
  }

  function nextStepFor({ work, version, freshness, formal, preparation, reviewable, sources, outcomes, bound }) {
    if (!work) return { title: '工作未提供', reason: '当前读取没有这项工作的记录。', action: null, tone: 'warn' };
    if (freshness.stale) return { title: '记录已过期', reason: '显示的是上一次成功读取的工作记录，请先刷新。', action: 'refresh', tone: 'warn', label: '重新读取' };
    if (freshness.status !== 'available') return { title: '工作记录暂不可读', reason: '请核对项目连接后读取当前工作记录。', action: 'navigate:capabilities', label: '查看连接', tone: 'warn' };
    if (work.disposition === 'completed' || work.disposition === 'abandoned') {
      return { title: workStateLabel[work.disposition], reason: '仍可回看保存的成果、来源和固定依据。', action: 'ide:work-tab:results', label: '查看工作成果', tone: 'muted' };
    }
    if (formal?.phase && formal.phase !== 'closed') {
      const reason = formal.phase === 'draft'
        ? '已建立正式任务草案，等待确认正式需求与设计。'
        : formal.phase === 'approval_pending'
          ? '交付申请已进入审批阶段，请核对本次固定的交付快照。'
          : '已进入正式执行流，可核对各策略候选、独立检查回执与外部效果。';
      return {
        title: formalPhaseLabel[formal.phase] ?? '正式任务阶段待核对', reason,
        action: 'ide:work-tab:execution', label: '查看执行流', tone: formal.phase === 'approval_pending' ? 'warn' : 'active',
      };
    }
    if (preparation) {
      return {
        title: '已保存正式流准备，待确认启动',
        reason: '当前上下文、草稿与固定依据已钉住；确认后即建立正式任务草案，也可随时退回普通工作。',
        action: 'ide:work-tab:execution', label: '核对并确认升级', tone: 'warn',
      };
    }
    if (version.changed) {
      return { title: '依据已升版，待核对', reason: `工作固定 ${version.fixedTag}，项目现行 ${version.currentTag}。可保留旧版或明确同步后另起尝试。`, action: 'ide:work-tab:versions', label: '对照两版差异', tone: 'warn' };
    }
    if (reviewable) {
      return { title: '有成果可核对', reason: '已读取完成回合中的文字或文件，可以确认要留下的成果。', action: 'ide:work-tab:results', label: '核对成果', tone: 'active' };
    }
    if (!sources.length && bound.length) {
      return { title: '已绑定对话，尚无关联回合', reason: '可回到已绑定的原生对话继续，工作尚未登记收到的回合。', action: 'ide:work-tab:conversations', label: '打开绑定对话', tone: 'active' };
    }
    if (outcomes.length) return { title: '成果已确认', reason: '可以回看已确认的成果和依据，或按需结束工作。', action: 'ide:work-tab:results', label: '查看成果', tone: 'ok' };
    if (sources.length) return { title: '已有工作来源', reason: '可核对已关联的回合和固定依据。', action: 'ide:work-tab:conversations', label: '查看来源', tone: 'active' };
    return { title: '普通工作进行中', reason: '默认轻轨协作：可直接关联原生对话、记草稿便笺或核对版本依据；需要多方案与独立核验时再原位升级正式执行流。', action: 'ide:work-tab:collaboration', label: '打开工作交接', tone: 'active' };
  }

  function waitingFor({ work, phase, preparation, reviewable, sources, outcomes, bound, version }) {
    const wait = work?.waitingOn;
    if (wait) {
      return {
        owner: (wait.moduleId && moduleOf(wait.moduleId)?.name) || '等待记录',
        label: '已登记等待事项',
        kind: phase === 'approval_pending' || version?.changed ? 'decision' : 'external',
        ...wait,
      };
    }
    const owner = '阶段状态';
    if (!work) return { owner, label: '未取得工作记录', kind: 'external' };
    if (['completed', 'abandoned'].includes(work.disposition)) return { owner, label: workStateLabel[work.disposition], kind: 'done' };
    if (phase) return { owner, label: formalPhaseLabel[phase] ?? formalPhaseLabel.unknown,
      kind: ['approval_pending', 'dispatch_ready', 'delivery_ready'].includes(phase) ? 'decision' : 'external' };
    if (preparation) return { owner, label: '正式执行准备已保存', kind: 'decision' };
    if (version?.changed) return { owner, label: '工作固定依据与现行版本不同', kind: 'decision' };
    if (reviewable) return { owner, label: '有可核对的回合成果', kind: 'review' };
    if (outcomes.length) return { owner, label: '已有确认的成果', kind: 'review' };
    if (sources.length) return { owner, label: '已登记工作来源', kind: 'review' };
    if (bound.length) return { owner, label: '已绑定对话，尚无关联回合', kind: 'external' };
    return { owner, label: '未取得等待记录', kind: 'external' };
  }

  // Work-level aggregate used by home, module and work surfaces.
  function workView(work) {
    if (!work) return null;
    const index = moduleIndex();
    const module = index.byId.get(work.moduleId) ?? null;
    const view = workOutcome(work);
    return {
      ...view,
      id: work.id,
      title: work.title || work.goal || '未命名工作',
      goal: work.goal ?? '',
      ref: work.ref ?? null,
      moduleId: work.moduleId ?? null,
      module,
      modulePath: modulePathText(module, index.byId),
      workPath: [modulePathText(module, index.byId), work.title || work.goal || '工作'].filter(Boolean).join(' › '),
      tags: [],
      tasks: list(workspace()?.tasks).filter(task => task.id === work?.formalBinding?.taskRef?.object_id),
      // Optional preview-only summary list of the conversations this work
      // references; the production work projection has no such field.
      conversations: Array.isArray(work.conversations) ? list(work.conversations) : null,
    };
  }

  // ---------------------------------------------------------------------
  // Host sessions and conversations
  // ---------------------------------------------------------------------

  // Stable ordering for conversation rows: the newest readable turn first and
  // the session id as tie-breaker, so re-reading the same snapshot yields the
  // same order.
  const byLastAt = (left, right) =>
    (right.lastAt ?? 0) - (left.lastAt ?? 0) || String(left.sessionId).localeCompare(String(right.sessionId), 'en');

  // A conversation row is built from three read shapes:
  //  - workspace.conversations: the host-projected session bindings (title/status);
  //  - works[].boundSessions / works[].sources: host facts linking a session to a work;
  //  - works[].conversations: a preview-only summary list (absent in production).
  // Supplemental fields (purpose/moduleId/workId/hostStatus/bindingEvidence/
  // handoff) are optional: when a read does not provide them they stay null and
  // nothing is inferred from neighbouring sessions.
  function sessionIndex() {
    const continuumWorks = works();
    const conversations = list(workspace()?.conversations);
    const tasks = list(workspace()?.tasks);
    const turns = latestTurns();
    const byId = new Map();

    const pushUnique = (values, value) => {
      if (value != null && !values.includes(value)) values.push(value);
    };
    const pushWork = (item, work) => {
      if (work?.id && !item.works.some(candidate => candidate.id === work.id)) item.works.push(work);
    };
    const ensure = (sessionId, source) => {
      if (!sessionId) return null;
      let item = byId.get(sessionId);
      if (!item) {
        item = {
          sessionId, title: '', placeholder: true, status: 'unknown', bindingCoverage: 'unknown',
          works: [], moduleIds: [], taskIds: [], workIds: [],
          source: source ?? null, latest: null, sourceReceipts: 0,
          purpose: null, hostStatus: null, bindingEvidence: null, handoff: null,
          fieldProvenance: {},
          previewOnly: false,
        };
        byId.set(sessionId, item);
      }
      return item;
    };
    // Track per-field preview provenance rather than tainting authoritative host fields.
    const markPreview = (item, field = null) => {
      item.previewOnly = true;
      if (field) item.fieldProvenance[field] = 'preview';
    };

    for (const conversation of conversations) {
      const item = ensure(conversation?.id, 'workspace');
      if (!item) continue;
      if (conversation.title != null) item.title = conversation.title;
      if (conversation.status != null) item.status = conversation.status;
      if (conversation.bindingCoverage != null) item.bindingCoverage = conversation.bindingCoverage;
      if (conversation.binding != null) item.binding = conversation.binding;
      for (const taskId of list(conversation.taskIds)) pushUnique(item.taskIds, taskId);
      if (conversation.purpose != null) { item.purpose = conversation.purpose; markPreview(item, 'purpose'); }
      if (conversation.moduleId != null) { pushUnique(item.moduleIds, conversation.moduleId); markPreview(item, 'moduleId'); }
      if (conversation.workId != null) { pushUnique(item.workIds, conversation.workId); markPreview(item, 'workId'); }
      if (conversation.hostStatus != null) { item.hostStatus = conversation.hostStatus; markPreview(item, 'hostStatus'); }
      if (conversation.bindingEvidence != null) { item.bindingEvidence = conversation.bindingEvidence; markPreview(item, 'bindingEvidence'); }
      if (conversation.handoff != null) { item.handoff = conversation.handoff; markPreview(item, 'handoff'); }
    }

    for (const work of continuumWorks) {
      for (const bound of list(work.boundSessions)) {
        const item = ensure(bound.sessionId, 'binding');
        if (!item) continue;
        pushWork(item, work);
        if (work.moduleId) pushUnique(item.moduleIds, work.moduleId);
        if (bound.ref && !item.bindingRef) item.bindingRef = bound.ref;
      }
      for (const source of list(work.sources)) {
        const item = ensure(source.sessionId, 'source');
        if (!item) continue;
        item.sourceReceipts += 1;
        item.latest = item.latest ?? (turns.get(source.sessionId)?.[0] ?? null);
        pushWork(item, work);
        if (work.moduleId) pushUnique(item.moduleIds, work.moduleId);
      }
      // Preview-only: a work may list the conversations it references. The
      // production work projection never carries this field, so its absence
      // adds no sessions and no work association.
      if (!Array.isArray(work.conversations)) continue;
      for (const summary of list(work.conversations)) {
        const item = ensure(summary?.sessionId, 'work-conversation');
        if (!item) continue;
        pushWork(item, work);
        if (work.moduleId) pushUnique(item.moduleIds, work.moduleId);
        if (summary.moduleId != null) pushUnique(item.moduleIds, summary.moduleId);
        if (item.purpose == null && summary.purpose != null) item.purpose = summary.purpose;
        markPreview(item);
      }
    }

    for (const task of tasks) {
      const item = byId.get(task.conversationId);
      if (!item) continue;
      pushUnique(item.taskIds, task.id);
      item.task = task;
    }

    const index = moduleIndex();
    const workById = workIndex();
    const items = [];
    // A binding may reach this projection before the host title. Enrich only
    // sessions already found in the project's records.
    for (const host of readHostSessions()) {
      const item = byId.get(host?.sessionId ?? host?.id);
      if (!item || !isPlaceholderTitle(item)) continue;
      const title = host?.title ?? host?.name;
      if (typeof title === 'string' && !isPlaceholderTitle({title, sessionId:item.sessionId})) item.title = title.trim();
    }
    for (const item of byId.values()) {
      item.placeholder = isPlaceholderTitle({ title: item.title, sessionId: item.sessionId });
      item.title = sessionLabel({ title: item.title, sessionId: item.sessionId });
      item.latest = turns.get(item.sessionId)?.[0] ?? item.latest ?? null;
      item.modules = item.moduleIds.map(id => index.byId.get(id)).filter(Boolean);
      item.module = item.modules[0] ?? null;
      item.works = uniqueBy(item.works, work => work.id);
      item.work = item.works[0] ?? item.workIds.map(id => workById.get(id)).find(Boolean) ?? null;
      if (item.status === 'unknown' && item.latest) item.status = item.latest.hostState ?? 'unknown';
      item.lastAt = item.latest?.endedAt ?? null;
      item.lastTurn = item.latest?.turn ?? null;
      item.requestText = item.latest?.request?.text ?? '';
      item.artifacts = list(item.latest?.artifacts);
      item.hostState = item.latest?.hostState ?? null;
      items.push(item);
    }
    return items.sort(byLastAt);
  }

  // Module conversations include the host-projected module attribution (when a
  // read provides it) as well as the sessions the bound/source works already
  // attribute to the module.
  function sessionsOfModule(moduleId) {
    if (!moduleId) return [];
    const sessions = uniqueBy(sessionIndex().filter(item =>
      item.moduleIds.includes(moduleId) || item.works.some(work => work.moduleId === moduleId)
    ), item => item.sessionId);
    return sessions.sort(byLastAt);
  }

  // Work conversations combine explicit bindings/sources, the optional
  // workspace conversation workId and the formal task receipt association.
  function sessionsOfWork(workId) {
    if (!workId) return [];
    const taskId = workOf(workId)?.formalBinding?.taskRef?.object_id ?? null;
    const sessions = uniqueBy(sessionIndex().filter(item =>
      item.works.some(work => work.id === workId) ||
      item.workIds.includes(workId) ||
      (taskId != null && (item.task?.id === taskId || item.taskIds.includes(taskId)))
    ), item => item.sessionId);
    return sessions.sort(byLastAt);
  }

  function sessionOf(sessionId) {
    return sessionIndex().find(item => item.sessionId === sessionId) ?? null;
  }

  function readHostSessions() {
    try {
      const raw = typeof ctx.hostSessions === 'function' ? ctx.hostSessions() : ctx.hostSessions;
      return list(raw);
    } catch { return []; }
  }

  function availableNativeSessions({ moduleId = null, workId = null } = {}) {
    const currentId = typeof ctx.currentConversationId === 'string' && ctx.currentConversationId ? ctx.currentConversationId : null;
    const byId = new Map();
    const explicitBoundWorks = new Map();
    const explicitBoundModules = new Map();
    for (const work of works()) {
      for (const bound of list(work.boundSessions)) {
        const sid = bound?.sessionId;
        if (!sid) continue;
        if (!explicitBoundWorks.has(sid)) explicitBoundWorks.set(sid, new Set());
        explicitBoundWorks.get(sid).add(work.id);
        if (work.moduleId) {
          if (!explicitBoundModules.has(sid)) explicitBoundModules.set(sid, new Set());
          explicitBoundModules.get(sid).add(work.moduleId);
        }
      }
    }

    const ensureRow = sessionId => {
      if (!sessionId || sessionId === 'kernel-unbound') return null;
      let row = byId.get(sessionId);
      if (!row) {
        row = {
          sessionId,
          displayTitle: '',
          isCurrentHost: sessionId === currentId,
          isBoundToWork: false,
          boundModuleIds: [],
          boundWorkIds: [],
          activity: null,
          _rawTitle: '',
          _lastAt: 0,
        };
        byId.set(sessionId, row);
      }
      return row;
    };

    for (const item of sessionIndex()) {
      const row = ensureRow(item.sessionId);
      if (!row) continue;
      if (item.title && !item.placeholder) row._rawTitle = item.title;
      else if (!row._rawTitle && item.title) row._rawTitle = item.title;
      const workIds = new Set([
        ...(explicitBoundWorks.get(item.sessionId) ?? []),
        ...list(item.workIds),
      ]);
      const moduleIds = new Set([
        ...(explicitBoundModules.get(item.sessionId) ?? []),
        ...list(item.moduleIds),
      ]);
      row.boundWorkIds = [...workIds];
      row.boundModuleIds = [...moduleIds];
      row.activity = item.hostState ?? (item.status && item.status !== 'unknown' ? item.status : null);
      row._lastAt = item.lastAt ?? 0;
    }

    for (const host of readHostSessions()) {
      const sid = host?.sessionId ?? host?.id;
      const row = ensureRow(sid);
      if (!row) continue;
      const hostTitle = typeof host.title === 'string' ? host.title.trim()
        : (typeof host.name === 'string' ? host.name.trim() : '');
      if (hostTitle && (!row._rawTitle || isPlaceholderTitle({ title: row._rawTitle, sessionId: sid }))) {
        row._rawTitle = hostTitle;
      }
      if (host.running) row.activity = 'running';
      else if (host.activity && !row.activity) row.activity = host.activity;
      else if (host.agentAvailable && !row.activity) row.activity = 'ready';
    }

    if (currentId) {
      const row = ensureRow(currentId);
      if (row && !row._rawTitle) row._rawTitle = '当前原生对话';
    }

    const rows = [];
    for (const row of byId.values()) {
      const isBoundToWork = workId ? row.boundWorkIds.includes(workId) : row.boundWorkIds.length > 0;
      const title = sessionLabel({ title: row._rawTitle, sessionId: row.sessionId });
      rows.push({
        sessionId: row.sessionId,
        displayTitle: title === '未命名对话' && row.isCurrentHost ? '当前原生对话' : title,
        isCurrentHost: row.isCurrentHost,
        isBoundToWork,
        boundModuleIds: row.boundModuleIds,
        boundWorkIds: row.boundWorkIds,
        activity: row.activity,
        _lastAt: row._lastAt,
      });
    }

    rows.sort((a, b) => {
      if (a.isCurrentHost !== b.isCurrentHost) return a.isCurrentHost ? -1 : 1;
      const aInMod = moduleId ? a.boundModuleIds.includes(moduleId) : false;
      const bInMod = moduleId ? b.boundModuleIds.includes(moduleId) : false;
      if (aInMod !== bInMod) return aInMod ? -1 : 1;
      if (a.isBoundToWork !== b.isBoundToWork) return a.isBoundToWork ? -1 : 1;
      return (b._lastAt - a._lastAt) || String(a.sessionId).localeCompare(String(b.sessionId), 'en');
    });

    return rows.map(({ _lastAt, ...rest }) => rest);
  }

  // ---------------------------------------------------------------------
  // Execution
  // ---------------------------------------------------------------------

  function taskOfWork(work) {
    const taskRef = work?.formalBinding?.taskRef;
    if (!taskRef) return null;
    return list(workspace()?.tasks).find(task => task.id === taskRef.object_id) ?? null;
  }

  function executionLadder(work, task, evidence = {}) {
    const phase = evidence.taskPhase ?? work?.formalBinding?.phase ?? null;
    const attempts = list(evidence.attempts);
    const candidates = list(evidence.candidates);
    const checks = list(evidence.checks);
    const verified = checks.filter(check => check.verdict === 'pass');
    const delivery = task?.activeDelivery ?? null;
    const closeout = task?.closeoutVerification ?? null;
    const approval = delivery?.approval ?? task?.approval ?? null;
    const operation = delivery?.operation ?? null;
    const effect = operation?.effectStatus === 'applied' && operation.observationStatus === 'confirmed_applied'
      ? 'confirmed' : operation?.effectStatus === 'absent_final' && operation.observationStatus === 'confirmed_absent'
        ? 'failed' : 'unknown';
    const combination = projection()?.combination;
    const lock = combination?.schema === 'project-combination/1' &&
      pinnedRef(combination.lock?.ref, scope()?.projectId, 'project_combination_lock') ? combination.lock : null;
    const adopted = Boolean(lock && sameRef(lock.basis?.workBindingRef, work?.formalBinding?.ref));
    const pendingChecks = candidates.filter(candidate => !checks.some(check => sameRef(check.attemptRef, candidate.attemptRef))).length;
    const states = [];
    if (!phase || phase === 'draft' || phase === 'designing') states.push('not_started');
    if (['dispatch_ready', 'executing', 'verifying'].includes(phase)) states.push('dispatched');
    if (phase === 'executing') states.push('running');
    if (candidates.length) states.push('candidate');
    if (pendingChecks) states.push('check_pending');
    if (verified.length) states.push('verified');
    if (phase === 'approval_pending') states.push('approval_pending');
    if (adopted) states.push('adopted');
    if (operation && effect === 'unknown') states.push('effect_unknown');
    return {
      phase, phaseLabel: formalPhaseLabel[phase] ?? null,
      attempts, verified, pendingChecks,
      delivery, closeout, approval, operation, effect, lock: adopted ? lock : null,
      states: [...new Set(states)],
      candidateProduced: candidates.length > 0,
      checkReceived: checks.length > 0,
      candidateButNoCheck: pendingChecks > 0,
      adopted,
      effectKnown: effect !== 'unknown',
    };
  }

  function executionIndex() {
    const tasks = new Map(list(workspace()?.tasks).map(task => [task.id, task]));
    const rows = [];
    for (const work of works()) {
      const formal = work?.formalBinding ?? null;
      const task = formal?.taskRef ? tasks.get(formal.taskRef.object_id) ?? null : null;
      const ladder = executionLadder(work, task);
      if (!formal && !task) continue;
      const view = workView(work);
      rows.push({
        work: view, formal, task, ladder,
        title: view.title, module: view.module, modulePath: view.modulePath,
        batch: task?.batch ?? null,
      });
    }
    rows.sort((left, right) => {
      const rank = row => row.ladder.phase === 'approval_pending' ? 0 : row.ladder.phase === 'executing' || row.ladder.phase === 'verifying' ? 1 : row.ladder.phase === 'dispatch_ready' ? 2 : 3;
      return rank(left) - rank(right);
    });
    return rows;
  }

  // ---------------------------------------------------------------------
  // Versions, documents and impacts
  // ---------------------------------------------------------------------

  function versionIndex() {
    const requirementRow = requirement();
    const byModule = new Map();
    for (const module of modules()) {
      byModule.set(module.id, { module, versions: versions().filter(item => item.moduleId === module.id || (item.type === 'module' && item.title === module.name)) });
    }
    const worksByBasis = groupBy(works(), work => fixedRequirementRef(work) ? refKey(fixedRequirementRef(work)) : 'none');
    const attemptsByBasis = [];
    for (const task of list(workspace()?.tasks)) {
      for (const requirementId of list(task.requirementIds)) {
        const item = list(workspace()?.requirements).find(row => row.id === requirementId);
        if (item) attemptsByBasis.push({ task, requirement: item });
      }
    }
    return {
      requirement: requirementRow,
      currentTag: requirementRow?.ref ? versionTag(requirementRow.ref) : '现行版待核对',
      versions: versions(),
      documents: documents(),
      worksByBasis,
      attemptsByBasis,
      impacts: impacts(),
      byModule,
      worksUsing: ref => works().filter(work => {
        const fixed = fixedRequirementRef(work);
        return fixed && ref && sameRef(fixed, ref);
      }),
      modulesUsing: ref => modules().filter(module => {
        const baseline = module.requirementRef ?? module.semanticRef;
        return baseline && ref && sameRef(baseline, ref);
      }),
    };
  }

  function documentsOfModule(moduleId) {
    return documents().filter(item => item.moduleId === moduleId);
  }

  function attentionForProject() {
    const items = [];
    for (const item of attention()) items.push({ ...item, source: 'host' });
    for (const work of works()) {
      const view = workOutcome(work);
      if (view.version.changed) items.push({
        title: work.title || '未命名工作', detail: `工作固定 ${view.version.fixedTag}，项目现行 ${view.version.currentTag}；需要决定继续旧版还是同步。`,
        label: '对照两版依据', action: `ide:open-work:${work.id}:versions`, tone: 'warn', source: 'version',
      });
      if (work.disposition === 'open' && view.formal?.phase === 'approval_pending') items.push({
        title: work.title || '未命名工作', detail: '正式任务正在等待交付阶段审批。', label: '查看执行流',
        action: `ide:open-work:${work.id}:execution`, tone: 'warn', source: 'approval',
      });
      else if (view.reviewable) items.push({
        title: work.title || '未命名工作', detail: '已读取完成回合中的成果，等待人确认留下哪一份。', label: '核对成果',
        action: `ide:open-work:${work.id}:results`, tone: 'active', source: 'review',
      });
    }
    return uniqueBy(items, item => `${item.title}|${item.detail}`).slice(0, 8);
  }

  function projectSummary() {
    const current = scope();
    const index = moduleIndex();
    const allWorks = works();
    const openWorks = allWorks.filter(work => work.disposition === 'open');
    const attentionItems = attentionForProject();
    const execution = executionIndex();
    return {
      scope: current,
      projectId: projection()?.projectId ?? null,
      storeId: projection()?.storeId ?? null,
      requirement: requirement(),
      draft: projection()?.requirementDraft ?? null,
      intake: projection()?.intake ?? null,
      modules: index,
      works: allWorks,
      openWorks,
      documents: documents(),
      versions: versions(),
      impacts: impacts(),
      attention: attentionItems,
      execution,
      sessions: sessionIndex(),
      results: results(),
      host: ctx.host ?? null,
      identity: ctx.identity?.() ?? ctx.host?.name ?? '当前项目',
      capabilities: projection()?.capabilities ?? {},
      coverage: projection()?.coverage ?? {},
      readState: readState(),
    };
  }

  return {
    mode,
    isPreview: () => mode === 'preview',
    generation: () => generation,
    reset,
    invalidate,
    scope,
    projection,
    workspace,
    readState,
    capabilityState,
    readyPreparation,
    samplesOfWork,
    render,
    notify,
    directory,
    branchDecisions,
    rereadBranchDecisions,
    chain,
    moduleConversationCapacity,
    record,
    workflow,
    modulePackages,
    checkItems,
    executionEvidence,
    results,
    resultFor,
    latestTurns,
    loadOlderResults,
    attention,
    learning,
    modules,
    works,
    documents,
    versions,
    impacts,
    requirement,
    moduleIndex,
    moduleOf,
    dependenciesOf,
    dependentsOf,
    workIndex,
    workOf,
    workSessionDirectory,
    worksOfModule,
    fixedRequirementRef,
    workVersion,
    moduleVersion,
    workOutcome,
    workView,
    nextStepFor,
    waitingFor,
    sessionIndex,
    sessionsOfModule,
    sessionsOfWork,
    sessionOf,
    availableNativeSessions,
    taskOfWork,
    executionLadder,
    executionIndex,
    versionIndex,
    documentsOfModule,
    attentionForProject,
    projectSummary,
    statusTone,
    executionLabel,
    executionTone,
  };
}

export { formalPhaseLabel, workStateLabel };
