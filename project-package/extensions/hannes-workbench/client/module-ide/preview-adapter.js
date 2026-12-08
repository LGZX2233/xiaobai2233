// Preview-only adapter: turns the deterministic design fixture into the same
// read shapes the live workbench exposes. It is not shipped to the product
// asset list; production reads always come from the authenticated host readers.
import { list, sameRef } from './format.js';

const HEX = '0123456789abcdef';

function hashHex(seed) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const text = String(seed ?? '');
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0;
  }
  let out = '';
  let a = h1 || 0x9e3779b9;
  let b = h2 || 0x7f4a7c15;
  for (let index = 0; index < 64; index += 1) {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    b = (Math.imul(b, 22695477) + 1) >>> 0;
    out += HEX[(a ^ (b >>> 8)) & 0xF];
  }
  return out;
}

function ref(fixture, type, id, revision = 'rev-1') {
  return {
    project_id: fixture.project.projectId,
    object_type: type,
    object_id: id,
    revision_id: revision,
    digest: hashHex(`${type}:${id}:${revision}`),
  };
}

const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));

const HOST_CONVERSATION_STATES = ['planning', 'running', 'human', 'completed', 'unknown'];

// The preview fixture conversations carry supplemental fields (purpose, owning
// module/work, host status, binding evidence, handoff registration) that the
// production workspace reader never projects. Keep compact, display-safe
// summaries so preview surfaces can read them while the data layer still marks
// them as preview-only instead of inventing production facts.
function conversationSupplements(conversation) {
  const evidence = conversation?.bindingEvidence ?? null;
  const handoff = conversation?.handoff ?? null;
  return {
    purpose: conversation?.purpose ?? null,
    moduleId: conversation?.moduleId ?? null,
    workId: conversation?.workId ?? null,
    hostStatus: conversation?.hostStatus ?? null,
    bindingEvidence: evidence == null ? null : {
      state: evidence.state ?? null,
      note: evidence.note ?? null,
      bindingRef: clone(evidence.bindingRef ?? null),
    },
    handoff: handoff == null ? null : {
      id: handoff.id ?? null,
      state: handoff.state ?? null,
      toModule: handoff.toModule ?? null,
      toSession: handoff.toSession ?? null,
      workId: handoff.workId ?? null,
      items: list(handoff.items).slice(0, 8).map(item => ({
        kind: item?.kind ?? null,
        text: item?.text ?? null,
        ref: clone(item?.ref ?? null),
      })),
    },
  };
}

function conversationStatus(conversation) {
  const hostStatus = conversation?.hostStatus;
  if (HOST_CONVERSATION_STATES.includes(hostStatus)) return hostStatus;
  if (conversation?.status === '进行中') return 'running';
  return 'unknown';
}

export function createPreviewContext(fixture, options = {}) {
  const fx = fixture;
  const projectId = fx.project.projectId;
  const storeId = fx.project.storeId;
  const asOf = String(fx.project.asOf ?? '47');
  const renderHook = { render: options.render ?? (() => {}) };
  const toast = options.toast ?? (() => {});

  const moduleIndex = new Map(fx.businessModules.map((module, order) => [module.id, { ...module, order }]));

  const conversations = fx.conversations;
  const workSourceConversations = new Map();
  const conversationsByWork = new Map();
  for (const conversation of conversations) {
    if (conversation.workId) {
      if (!conversationsByWork.has(conversation.workId)) conversationsByWork.set(conversation.workId, []);
      conversationsByWork.get(conversation.workId).push(conversation);
    }
    for (const turn of list(conversation.turns)) {
      for (const quote of list(turn.quotes)) {
        const key = quote.ref?.object_id;
        if (key) workSourceConversations.set(key, conversation.sessionId);
      }
    }
  }

  const executionsByWork = new Map(fx.executions.map(exec => [exec.workId, exec]));

  function documentRefs(work) {
    const refs = {};
    for (const item of list(work.fixedDocs)) {
      const kind = String(item.kind ?? '');
      if (kind.includes('项目需求')) refs.projectRequirementRef = item.ref;
      else if (kind.includes('项目架构')) refs.projectArchitectureRef = item.ref;
      else if (kind.includes('模块需求')) refs.moduleRequirementRef = item.ref;
      else if (kind.includes('模块架构')) refs.moduleArchitectureRef = item.ref;
      else if (kind.includes('样本')) refs.sampleRef = item.ref;
    }
    return refs;
  }

  const works = fx.works.map(work => {
    const execution = executionsByWork.get(work.id) ?? null;
    const fixed = work.fixedRequirementRef ?? ref(fx, 'business_requirement', 'overview', 'rev-1');
    const sources = list(work.sources).map((source, index) => ({
      id: `source-${work.id}-${index}`,
      workId: work.id,
      title: source.note ?? '已登记的工作来源',
      sessionId: source.sessionId,
      startSeq: source.startSeq,
      endSeq: source.endSeq,
      hostState: source.hostState,
      textSeq: source.startSeq,
      textDigest: source.digest,
      artifacts: [],
      ref: ref(fx, 'project_work_source', `source-${work.id}-${index}`, 'rev-1'),
    }));
    const outcomes = list(work.outcomes).map((outcome, index) => ({
      id: outcome.id ?? `outcome-${work.id}-${index}`,
      label: outcome.label,
      note: outcome.note,
      artifactPath: outcome.artifactPath ?? null,
      observedAt: outcome.at,
      evidenceKind: 'current-workspace-observation',
      ref: outcome.ref ?? ref(fx, 'project_outcome_review', outcome.id ?? `outcome-${work.id}-${index}`),
      sourceRef: null,
    }));
    const boundSessions = list(conversationsByWork.get(work.id)).filter(conversation => !conversation.attemptId).map(conversation => ({
      sessionId: conversation.sessionId,
      ref: conversation.bindingEvidence?.bindingRef ?? ref(fx, 'project_work_native_binding', conversation.sessionId),
    }));
    return {
      id: work.id,
      title: work.title,
      goal: work.goal,
      moduleId: work.moduleId,
      disposition: work.status === '已完成' ? 'completed' : work.status === '已归档' || work.status === '已放弃' ? 'abandoned' : 'open',
      ref: ref(fx, 'project_work', work.id, 'rev-1'),
      documentRefs: documentRefs(work),
      basisRef: fixed,
      sources,
      outcomes,
      boundSessions,
      // Preview-only: the work's referenced-conversation summaries (purpose /
      // module / last turn). The production work projection has no such field.
      conversations: clone(list(work.conversations)),
      formalPreparation: null,
      formalBinding: execution?.formalTask
        ? {
          ref: ref(fx, 'project_formal_binding', work.id, 'rev-1'),
          taskRef: execution.formalTask.taskRef,
          phase: execution.formalTask.phase,
        }
        : null,
      // Preview-only test samples for interactive cross-surface sample persistence checks.
      samples: ['work-review', 'work-report-ref07', 'work-archive-ref07'].includes(work.id)
        ? [
          { id: 'REF-07', label: '样本 REF-07 · 来源缺失', detail: '来源字段缺失，预期保留 UNKNOWN_SOURCE', ref: ref(fx, 'sample', 'REF-07', 'rev-1') },
          { id: 'S-017', label: '样本 S-017 · 来源已登记', detail: '已核对登记来源', ref: ref(fx, 'sample', 'S-017', 'rev-1') },
        ]
        : [],
      participants: clone(work.participants),
      deliveryItems: clone(work.deliveryItems),
      waitingOn: clone(work.waitingOn),
      nextStep: clone(work.nextStep),
    };
  });

  const workById = new Map(works.map(work => [work.id, work]));

  // ---- version history -------------------------------------------------
  const requirement = fx.project.requirement;
  const history = list(fx.versions.projectRequirement.history);
  const revisionRefs = new Map([
    ['rev-1', history.find(item => item.revisionId === 'rev-1')?.ref ?? ref(fx, 'business_requirement', 'overview', 'rev-1')],
    ['rev-2', requirement.ref ?? ref(fx, 'business_requirement', 'overview', 'rev-2')],
    ['rev-3', ref(fx, 'business_requirement', 'overview', 'rev-3')],
  ]);

  function requirementText(revisionId) {
    const lines = [];
    if (revisionId === 'rev-1') lines.push('资料汇总按已登记的来源分组。缺少来源时标记为未知。');
    else if (revisionId === 'rev-2') {
      for (const criterion of list(requirement.criteria)) lines.push(criterion);
    } else lines.push('rev-3 正文未同步，不能从通知标题推定条款内容。');
    return lines.join('\n');
  }

  const requirementView = revisionId => ({
    ref: revisionRefs.get(revisionId),
    title: revisionId === 'rev-2' ? requirement.title : `来源规则 ${revisionId}`,
    goal: revisionId === 'rev-2' ? requirement.goal : '按已登记的来源分组，保留缺少来源的条目。',
    scope: '项目资料复核的口径与来源责任。',
    source_text: requirementText(revisionId),
    acceptance_items: list(requirement.criteria).map((criterion, index) => ({ item_id: `item-${index + 1}`, criterion, required: true })),
    negative_requirements: list(requirement.exclusions),
    revision: revisionId,
  });

  const moduleDocuments = [];
  for (const module of fx.businessModules) {
    for (const doc of list(module.documentsRefs)) {
      moduleDocuments.push({ id: doc.ref?.object_id ?? `doc-${module.id}`, ref: doc.ref, title: doc.label, scope: 'module', moduleId: module.id, summary: module.responsibility, kind: doc.kind, source: 'business-module' });
    }
  }
  const documents = [
    ...fx.project.documents.map(doc => ({ id: doc.id, ref: doc.currentRef ?? doc.fixedRef, title: doc.title, scope: 'project', moduleId: null, summary: doc.kind, kind: doc.kind, source: 'business-requirement' })),
    ...moduleDocuments,
  ];

  const versions = [
    ...history.filter(item => item.ref?.object_id && item.ref.revision_id !== requirement.ref?.revision_id)
      .map(item => ({ id: `requirement-${item.revisionId}`, ref: item.ref, title: item.title, current: false,
        type: 'requirement', kind: 'requirement', publishedAt: item.publishedAt, summary: item.summary })),
    { id: 'requirement-rev-2', ref: requirement.ref, title: requirement.title, current: true, type: 'requirement', kind: 'requirement',
      publishedAt: fx.versions.projectRequirement.current.publishedAt, summary: fx.versions.projectRequirement.current.summary },
    ...fx.businessModules.map(module => ({ id: `module-presentation-${module.id}`, ref: ref(fx, 'module_presentation', module.id, module.version ?? 'rev-2'), title: module.name, current: true, type: 'module-presentation', kind: 'module-presentation', moduleId: module.id })),
    ...moduleDocuments.map(doc => ({ id: `document-${doc.id}`, ref: doc.ref, title: doc.title, current: true, type: doc.kind === '模块架构' ? 'module-architecture' : 'module-requirement', kind: 'document', moduleId: doc.moduleId })),
  ];

  const impacts = [];
  for (const affected of list(fx.versions.affectedWorks)) {
    const work = workById.get(affected.workId);
    impacts.push({
      kind: 'work', id: affected.workId, ref: work?.ref ?? ref(fx, 'project_work', affected.workId),
      basisRef: work?.basisRef ?? requirement.ref, currentBasisRef: requirement.ref,
      decision: null, reason: affected.reason,
    });
  }
  for (const module of fx.businessModules) {
    const pinned = module.requirementRef;
    if (pinned && requirement.ref && pinned.revision_id !== requirement.ref.revision_id) {
      impacts.push({
        kind: 'module', id: module.id, ref: ref(fx, 'business_module', module.id, module.version ?? 'rev-2'),
        basisRef: pinned, currentBasisRef: requirement.ref, decision: null,
        reason: '模块固定需求已不是项目现行版。',
      });
    }
  }

  // ---- host sessions and turns ----------------------------------------
  const turns = [];
  for (const conversation of conversations) {
    for (const turn of list(conversation.turns)) {
      turns.push({
        sessionId: conversation.sessionId,
        turn: turn.turn,
        endSeq: Number(turn.turn) * 10,
        endedAt: Date.parse(turn.at),
        hostState: turn.hostState ?? 'completed',
        request: { seq: Number(turn.turn) * 10 - 1, text: turn.requestText ?? '' },
        answerText: turn.answerText, quotes: list(turn.quotes),
        references: list(turn.artifacts).filter(artifact => artifact.ref),
        artifacts: list(turn.artifacts),
        todos: null,
        filesTruncated: false,
      });
    }
  }
  const failure = fx.learning?.exampleFailure;
  if (failure) turns.push({
    sessionId: failure.sessionId,
    turn: failure.turn,
    endSeq: failure.turn * 10,
    endedAt: Date.parse(failure.at),
    hostState: 'error',
    request: { seq: failure.turn * 10 - 1, text: failure.request },
    attemptRef: ref(fx, 'attempt', failure.attemptId),
    receiptRef: failure.receiptRef,
    diagnosis: failure.diagnosis,
    repair: failure.repair,
    recheck: failure.recheck,
  });
  turns.sort((left, right) => right.endedAt - left.endedAt || right.endSeq - left.endSeq);
  const hostResults = { items: turns.slice(0, 24), nextCursor: null, gaps: [], limited: false, sessionNavigation: true };

  const workspaceConversations = conversations.map(conversation => {
    const verifiedBinding = conversation.bindingEvidence?.state === '已登记绑定';
    return {
      id: conversation.sessionId,
      title: conversation.title || conversation.sessionId,
      status: conversationStatus(conversation),
      taskIds: [],
      requirementIds: [],
      binding: verifiedBinding ? 'verified' : 'unknown',
      bindingCoverage: verifiedBinding ? 'verified' : 'unknown',
      // Supplemental preview-only fields; the production reader omits them and
      // data.sessionIndex keeps them optional (null/absent, never inferred).
      ...conversationSupplements(conversation),
    };
  });

  // ---- formal tasks and strategies -----------------------------------
  const tasks = [];
  const plans = [];
  for (const execution of fx.executions) {
    const work = workById.get(execution.workId) ?? {};
    const planIds = [];
    const attempts = [];
    for (const [key, strategy] of Object.entries(execution.strategies ?? {})) {
      const planId = `plan-${execution.executionId}-${key}`;
      planIds.push(planId);
      plans.push({
        id: planId, title: strategy.title ?? key,
        revision: strategy.attempt?.fixedRequirementRef?.revision_id ?? 'rev-1',
        kind: '设计 · current', scope: '', checks: '', risk: '', budget: '', steps: [], skills: [], external: false,
        strategyId: key, sourceState: 'current', objectRef: ref(fx, 'design', planId, 'rev-1'),
      });
      for (const [suffix, attempt] of [['', strategy.attempt], ['-retry', strategy.retry]]) {
        if (!attempt) continue;
        const evidence = attempt.check ?? attempt.checkState ?? null;
        const passed = attempt.check?.state === '通过' || attempt.verified === true;
        attempts.push({
          id: attempt.id, status: attempt.status ?? 'unknown',
          plan: planId,
          check: passed ? 'passed' : 'unknown',
          range: [0, 0], rangeState: 'unknown',
          objectRef: ref(fx, 'attempt', attempt.id, 'rev-1'),
          branchId: key,
          integrationInputsRef: null,
          childSessionId: conversations.find(conversation =>
            conversation.workId === execution.workId && conversation.attemptId === attempt.id)?.sessionId ?? null,
          candidateState: attempt.candidate?.state ?? null,
          checkState: attempt.check?.state ?? null,
          checker: attempt.check?.checker ?? null,
        });
      }
    }
    const formal = execution.formalTask;
    tasks.push({
      id: formal?.taskId ?? `task-${execution.executionId}`,
      title: execution.workTitle,
      goal: work.goal ?? '',
      revision: formal?.taskRef?.revision_id ?? 'rev-1',
      status: formal?.phase === 'approval_pending' ? 'human' : 'running',
      module: '', phase: formal?.phase ?? 'unknown',
      terminalOutcome: null,
      conversationId: work.boundSessions?.[0]?.sessionId ?? '__unbound',
      requirementIds: [],
      planIds, selectedPlan: null,
      attempts, evidence: [],
      task_ref: formal?.taskRef ?? ref(fx, 'task', `task-${execution.executionId}`),
      sourceResults: [],
      activeDelivery: execution.humanDecision ? {
        approval: { state: execution.humanDecision.state.includes('批准') ? 'approved'
          : execution.humanDecision.state.includes('拒绝') ? 'rejected' : 'pending',
          objectRef: ref(fx, 'approval', `${execution.executionId}-approval`) },
      } : null,
    });
  }

  const taskByWork = new Map();
  for (const execution of fx.executions) {
    const task = tasks.find(item => item.id === (execution.formalTask?.taskId ?? `task-${execution.executionId}`));
    if (task) taskByWork.set(execution.workId, task);
  }

  const dependenciesOf = module => list(module?.dependencies).filter(relation => relation.direction !== '被依赖');
  const businessModules = fx.businessModules.map(module => ({
    ...module,
    order: moduleIndex.get(module.id)?.order ?? 0,
    dependencies: dependenciesOf(module).map(dependency => dependency.moduleId),
    dependencyLabels: Object.fromEntries(dependenciesOf(module).filter(relation => relation.verb)
      .map(relation => [relation.moduleId, relation.verb])),
    semanticRef: module.semanticRef ?? ref(fx, 'business_module', module.id, module.version ?? 'rev-2'),
    presentationRef: ref(fx, 'module_presentation', module.id, module.version ?? 'rev-2'),
    ref: ref(fx, 'business_module', module.id, module.version ?? 'rev-2'),
  }));
  const lockedExecution = fx.executions.find(execution => execution.combinationLock);
  const lockedWork = workById.get(lockedExecution?.workId);
  const lock = lockedWork ? { ref: lockedExecution.combinationLock.ref,
    basis: { workBindingRef: lockedWork.formalBinding.ref, packages: {} } } : null;

  const capabilities = {
    'create-work': { state: 'available', reason: '' },
    'save-business-module': { state: 'available', reason: '' },
    'save-project-document': { state: 'available', reason: '' },
    'confirm-work-result': { state: 'available', reason: '' },
    'bind-work-conversation': { state: 'available', reason: '' },
    'prepare-formal-work': { state: 'available', reason: '' },
    'discard-formal-preparation': { state: 'available', reason: '' },
    'create-formal-root': { state: 'available', reason: '' },
    'end-work': { state: 'available', reason: '' },
    'decide-business-impact': { state: 'available', reason: '' },
    'seal-combination-package': { state: 'unknown', reason: '预览夹具只展示组合候选，不执行封包。' },
    send: { state: 'unavailable', reason: fx.project.capabilities?.send === 'unavailable' ? '宿主无法报告发送；交接只登记内容。' : '预览不发送消息。' },
  };

  const projection = {
    schema: 'project-continuity/1',
    projectId, storeId, asOf,
    requirement: { ...requirementView('rev-2'), ref: requirement.ref, title: requirement.title, goal: requirement.goal, plan: list(requirement.plan), acceptance_items: list(requirement.criteria).map((criterion, index) => ({ item_id: `item-${index + 1}`, criterion, required: true })), negative_requirements: list(requirement.exclusions), revisionId: 'rev-2' },
    requirementDraft: null,
    intake: null,
    businessModules,
    works,
    documents,
    versions,
    combination: { schema: 'project-combination/1', state: lock ? 'adopted' : 'not_adopted',
      lock, candidates: [], packages: [], lockHistory: [] },
    impacts,
    coverage: {},
    capabilities,
  };

  const workspace = {
    projectId, storeId, asOf,
    conversations: workspaceConversations,
    tasks,
    requirements: ['rev-1', 'rev-2'].map(revisionId => {
      const view = requirementView(revisionId);
      return {
        id: `requirement-${revisionId}`,
        title: view.title, text: view.source_text,
        status: revisionId === 'rev-2' ? 'current' : 'history',
        revision: revisionId,
        check: list(view.acceptance_items).map(item => item.criterion).join('\n'),
        required: true, requiredKnown: true,
        acceptanceItems: view.acceptance_items,
        acceptanceItemsTruncated: false,
        sourceRef: `预览 / business_requirement/overview@${revisionId}`,
        objectRef: view.ref,
        constraints: list(view.negative_requirements),
      };
    }),
    plans,
    versions: clone(fx.versions),
    backups: [],
    goal: { id: 'goal-store-daily', revision: 'rev-2', title: requirement.title, text: requirement.goal, criteria: list(requirement.criteria), exclusions: list(requirement.exclusions) },
    hostResults,
    governanceRules: {
      schema: 'published-rules/1', projectId, storeId, asOf,
      items: [{
        ref: ref(fx, 'rules', 'shop-day-policy', 'rev-2'),
        effectiveSeq: '46',
        reason: '从 REF-07 的独立复验整理规则。',
        rules: [{ id: 'keep-source-unknown', enabled: true, effect: 'warn', reason: '缺少登记来源时保留未知状态。' }],
      }],
    },
    projectImpact: {
      as_of_seq: asOf,
      impacts: list(fx.versions.affectedWorks).map(affected => ({
        ref: ref(fx, 'project_work', affected.workId),
        basis: requirement.ref, decision_state: 'open',
        summary: affected.reason, next_step: affected.action,
        reason: affected.reason,
      })),
    },
    projectContinuity: projection,
  };

  function directoryResult(kind, items, extra = {}) {
    return { schema: 'project-directory/1', projectId, storeId, asOf, kind, items, nextCursor: null,
      coverage: { state: 'complete' }, ...extra };
  }

  function executionRows(execution) {
    const forms = [], branches = [], attempts = [], candidates = [], checks = [];
    const taskRef = execution?.formalTask?.taskRef;
    const batchId = execution?.batch?.id;
    for (const [branchId, strategy] of Object.entries(execution?.strategies ?? {})) {
      const objectId = `${execution.executionId}-${branchId}`;
      const formRef = ref(fx, 'execution_flow_branch_task_form', objectId);
      const branchRef = ref(fx, 'execution_flow_dispatch_branch', objectId);
      const status = strategy.attempt?.status === '运行中' ? 'running' : 'dispatched';
      forms.push({ objectRef: formRef, sourceState: 'current', payload: { task_ref: taskRef,
        branch: { branch_id: branchId, goal: strategy.title }, execution_contract: { strategy_id: branchId } } });
      branches.push({ ref: branchRef, objectRef: branchRef, id: objectId, formRef, strategyId: branchId,
        status, batchId, payload: { branch_id: branchId, batch_id: batchId, task_form_ref: formRef, status } });
      for (const attempt of [strategy.attempt, strategy.retry].filter(Boolean)) {
        const attemptRef = ref(fx, 'attempt', attempt.id);
        attempts.push({ id: attempt.id, ref: attemptRef, branchRef, batchId, branchId, taskRef,
          strategyId: branchId, status: attempt.status === '运行中' ? 'running' : 'completed',
          retryOfAttemptRef: attempt.createdFrom ? ref(fx, 'attempt', attempt.createdFrom) : null });
        if (attempt.candidate?.ref) candidates.push({ id: attempt.candidate.ref.object_id,
          ref: attempt.candidate.ref, objectRef: attempt.candidate.ref, attemptRef, artifactRefs: list(attempt.candidate.artifacts) });
        if (attempt.check?.receiptRef) {
          const checkRef = attempt.check.receiptRef;
          const verdict = attempt.check.state === '通过' ? 'pass' : 'fail';
          const results = [{ id: 'REF-07:0', itemId: 'REF-07', sampleId: 'REF-07', sampleRef: ref(fx, 'sample', 'REF-07'), status: verdict,
            expected: attempt.check.expected, observed: attempt.check.observed, reason: attempt.check.analystNote,
            evidenceRefs: [attempt.check.evidenceRef].filter(Boolean) }];
          if (execution.workId === 'work-review') {
            results.push({ id: 'REF-07:1', itemId: 'REF-07', sampleId: 'S-017', sampleRef: ref(fx, 'sample', 'S-017'),
              status: verdict, expected: '登记来源', observed: verdict === 'pass' ? '登记来源' : '默认来源', evidenceRefs: [] });
          }
          checks.push({ id: checkRef.object_id, ref: checkRef, objectRef: checkRef, attemptRef, taskRef,
            verdict, checkerVersion: attempt.check.checker, results, sourceState: 'current' });
        }
      }
    }
    const comparisons = execution?.comparison?.state === '不可比' ? [{ sourceState: 'current',
      candidates: checks.map(check => ({ attemptRef: check.attemptRef,
        comparable: false, incomparableReasons: [execution.comparison.reason] })) }] : [];
    return { forms, branches, attempts, candidates, checks, comparisons };
  }

  const directoryReads = [];
  function readDirectory(input) {
    const kind = input.kind;
    directoryReads.push(kind);
    if (['work-branches', 'work-attempts', 'work-candidates', 'work-checks', 'work-check-items'].includes(kind)) {
      const work = workById.get(input.workId);
      const rows = executionRows(executionsByWork.get(work?.id));
      const extra = { workId: work?.id, workRef: work?.ref, taskRef: work?.formalBinding?.taskRef };
      if (kind === 'work-check-items') {
        const check = rows.checks.find(check => sameRef(check.ref, input.checkRef));
        const items = list(check?.results).filter(item => !input.itemId || item.itemId === input.itemId);
        return Promise.resolve(directoryResult(kind, items, { ...extra, checkRef: check?.ref }));
      }
      return Promise.resolve(directoryResult(kind, rows[kind.slice(5)], extra));
    }
    if (kind === 'module-packages') {
      return Promise.resolve(directoryResult(kind, [], { moduleId: input.moduleId,
        moduleRef: ref(fx, 'business_module', input.moduleId, 'rev-2') }));
    }
    if (kind === 'module-conversations') {
      const items = conversations.filter(row => row.moduleId === input.moduleId && !row.attemptId).map(row => ({
        id: row.sessionId, sessionId: row.sessionId, state: 'active', name: row.title, purpose: row.purpose,
        workId: row.workId, ref: ref(fx, 'module_conversation', row.sessionId),
      }));
      return Promise.resolve(directoryResult(kind, items, { moduleId: input.moduleId }));
    }
    if (kind === 'work-deliverables') {
      const items = fx.works.flatMap(work => list(work.deliveryItems).filter(item =>
        item.recipientSessionId && [work.moduleId,item.ownerModuleId].includes(input.moduleId)).map(item => ({
          id:item.id,title:item.title,reason:item.stateReason,state:item.state === '已接手' ? 'claimed' : 'assigned',
          primaryModuleRef:ref(fx,'business_module',work.moduleId),responsibleModuleRef:ref(fx,'business_module',item.ownerModuleId),
          workRef:workById.get(work.id)?.ref,recipientConversationRef:ref(fx,'module_conversation',item.recipientSessionId),
        })));
      return Promise.resolve(directoryResult(kind, items, {moduleId:input.moduleId}));
    }
    if (kind === 'module-questions' || kind === 'conversation-questions') {
      const scope = kind === 'conversation-questions' ? { conversationId: input.conversationId } : { moduleId: input.moduleId };
      return Promise.resolve(directoryResult(kind, [], scope));
    }
    if (kind === 'modules') {
      const items = businessModules.map(module => ({
        id: module.id, title: module.name, archived: Boolean(module.archived),
        ref: module.ref, presentationRef: module.presentationRef,
      }));
      return Promise.resolve(directoryResult('modules', items));
    }
    if (kind === 'works') {
      const filtered = works.filter(work => !input.moduleId || work.moduleId === input.moduleId);
      const items = filtered.map(work => ({
        id: work.id, title: work.title, ref: work.ref, disposition: work.disposition,
        ...(input.moduleId ? { moduleId: input.moduleId, moduleRef: ref(fx, 'business_module', input.moduleId), modulePresentationRef: ref(fx, 'module_presentation', input.moduleId) } : {}),
      }));
      return Promise.resolve(directoryResult('works', items, input.moduleId ? { moduleId: input.moduleId, moduleRef: ref(fx, 'business_module', input.moduleId) } : {}));
    }
    if (kind === 'relations') {
      const module = moduleIndex.get(input.moduleId);
      const edges = module ? list(module.dependencies) : [];
      const direction = input.direction ?? 'dependencies';
      let ids = [];
      if (direction === 'dependencies') ids = dependenciesOf(module).map(edge => edge.moduleId);
      else if (direction === 'dependents') ids = fx.businessModules.filter(candidate =>
        dependenciesOf(candidate).some(edge => edge.moduleId === input.moduleId)).map(candidate => candidate.id);
      else if (direction === 'parent') ids = module?.parentId ? [module.parentId] : [];
      else if (direction === 'children') ids = fx.businessModules.filter(candidate => candidate.parentId === input.moduleId).map(candidate => candidate.id);
      const items = ids.map(id => {
        const target = moduleIndex.get(id);
        const basis = edges.find(edge => edge.moduleId === id);
        return { id, title: target?.name ?? id, ref: target?.semanticRef ?? ref(fx, 'business_module', id), direction, relation: 'dependency', basisRef: basis?.basisRef ?? null, note: basis?.note ?? '' };
      });
      return Promise.resolve(directoryResult('relations', items, { source: { id: input.moduleId }, direction }));
    }
    if (kind === 'participations') {
      const items = works.filter(work => list(work.participants).some(participant => participant.moduleId === input.moduleId && participant.role !== '主责')).map(work => ({
        id: work.id, title: work.title, ref: work.ref, primaryModuleId: work.moduleId,
        evidence: { packageRef: work.documentRefs?.sampleRef ?? null, candidateRef: null },
      }));
      return Promise.resolve(directoryResult('participations', items, { source: { id: input.moduleId } }));
    }
    if (kind === 'work-sessions') {
      const work = workById.get(input.workId);
      const items = list(work?.boundSessions).map(binding => ({
        id: binding.sessionId, sessionId: binding.sessionId,
        ref: binding.ref, workRef: work.ref,
      }));
      return Promise.resolve(directoryResult('work-sessions', items, { workId: input.workId, workRef: work?.ref ?? ref(fx, 'project_work', input.workId) }));
    }
    if (kind === 'work-context') {
      const work = workById.get(input.workId);
      const execution = executionsByWork.get(input.workId);
      const item = { id: input.workId, title: work?.title, ref: work?.ref, disposition: work?.disposition, moduleId: work?.moduleId };
      const binding = execution?.formalTask
        ? { ref: ref(fx, 'project_formal_binding', input.workId), workRef: work?.ref, boundTaskRef: execution.formalTask.taskRef, taskRef: execution.formalTask.taskRef, phase: execution.formalTask.phase }
        : null;
      return Promise.resolve(directoryResult('work-context', [item], { workId: input.workId, workRef: work?.ref, formalBinding: binding }));
    }
    return Promise.reject(Object.assign(new Error('unsupported preview directory kind'), { status: 404 }));
  }

  async function readRecord(requestRef, watermark = asOf) {
    const result = await readRecordBody(requestRef);
    return { ...result, schema: 'project-continuity-record/1', projectId, storeId, asOf: watermark };
  }

  function readRecordBody(requestRef) {
    if (!requestRef?.object_type) return Promise.reject(new Error('missing reference'));
    if (requestRef.object_type === 'business_requirement') {
      const revisionId = requestRef.revision_id;
      return Promise.resolve({ ref: requestRef, current: revisionId === 'rev-2', record: clone(requirementView(revisionId)) });
    }
    if (requestRef.object_type === 'project_document') {
      const module = fx.businessModules.find(candidate => requestRef.object_id?.includes(candidate.id));
      return Promise.resolve({ ref: requestRef, current: true, record: {
        title: module ? `${module.name} · ${requestRef.object_id?.includes('architecture') ? '模块架构' : '模块需求'}` : '模块文档',
        text: module ? `${module.responsibility}\n${module.goal ?? ''}\n上级：${module.parentId ? moduleIndex.get(module.parentId)?.name ?? module.parentId : '顶层'}\n依赖：${list(module.dependencies).map(item => moduleIndex.get(item.moduleId)?.name ?? item.moduleId).join('、') || '无'}` : '文档正文',
      } });
    }
    if (requestRef.object_type === 'sample') {
      return Promise.resolve({ ref: requestRef, current: true, record: { title: '样本 REF-07', text: '样本 REF-07 的来源字段为空，预期标记为未知。' } });
    }
    if (requestRef.object_type === 'project_work') {
      const work = workById.get(requestRef.object_id);
      return Promise.resolve({ ref: requestRef, current: true, record: { title: work?.title, goal: work?.goal } });
    }
    if (requestRef.object_type === 'project_work_source') {
      const source = works.flatMap(work => work.sources).find(item => sameRef(item.ref, requestRef));
      if (!source) return Promise.reject(new Error('示例工作没有登记这个精确来源。'));
      const { ref: sourceRef, ...record } = source;
      return Promise.resolve({ ref: sourceRef, current: true, record: clone(record) });
    }
    return Promise.resolve({ ref: requestRef, current: true, record: { title: requestRef.object_id, text: JSON.stringify({ object: requestRef.object_id, revision: requestRef.revision_id }) } });
  }

  function workflowRead(input) {
    const taskRef = input.task_ref;
    const task = tasks.find(item => sameRef(item.task_ref, taskRef));
    if (!task) return Promise.resolve({ status: 'unavailable' });
    const execution = fx.executions.find(exec => sameRef(exec.formalTask?.taskRef, taskRef));
    const { forms, branches, candidates, checks, comparisons } = executionRows(execution);
    const check = checks.find(check => sameRef(check.ref, input.check_ref));
    return Promise.resolve({
      status: 'available', schema: 'workbench-workflow/1', projectId, storeId, asOf: input.as_of_seq ?? asOf,
      taskRef, taskPhase: task.phase, forms, branches,
      executionEvidence: {
        candidates, checks, comparisons, acceptance: [], coverage: { truncated: [] },
        ...(input.check_ref ? { selectedCheck: check ? { status: 'available', check } : { status: 'unavailable' } } : {}),
      },
    });
  }

  const attention = list(fx.attention).map(item => {
    const action = item.action?.type === 'open-work'
      ? `module-ide:ide:open-work:${encodeURIComponent(item.action.target)}:overview`
      : item.action?.type === 'open-module'
        ? `module-ide:ide:open-module:${encodeURIComponent(item.action.target)}`
        : null;
    return {
      title: item.title,
      detail: item.waitingLabel ?? item.reason ?? '',
      label: item.action?.label ?? '查看',
      action: action ?? 'module-ide:ide:surface:overview',
      tone: item.state === '待处理' ? 'warn' : 'muted',
      source: item.affects?.workId ? 'version' : 'host',
    };
  });

  function conversationTurns(sessionId) {
    return turns.filter(turn => turn.sessionId === sessionId).sort((left, right) => left.turn - right.turn);
  }

  const skillRows = list(fx.learning?.skills).map(skill => {
    const assessment = clone(skill.assessment);
    if (assessment) {
      for (const [key, axis] of Object.entries(assessment)) {
        axis.evidenceRefs = [ref(fx, 'skill_assessment', skill.id + '-' + key)];
        if (axis.comparisons) axis.comparisons = axis.comparisons.map(pair => ({
          ...pair, comparable: true, controlRef: ref(fx, 'skill_comparison_run', pair.id + '-control'),
          treatmentRef: ref(fx, 'skill_comparison_run', pair.id + '-with-skill'),
        }));
      }
    }
    return { id: skill.id, title: skill.name, summary: skill.summary, scope: skill.scope,
      version: skill.version, status: 'active',
      versions: [{ version: skill.version, ref: skill.versionRef, digest: skill.versionRef.digest, assessment }],
    };
  });

  const experiences = list(fx.learning?.skills).map(skill => {
    const name = skill.id + '-practice';
    const uses = list(skill.usedIn).map(({ sessionId, turn, at }, index) => {
      const observed = skill.assessment?.reuse_benefit?.comparisons?.length >= 2;
      const suffix = name + '-' + turn + '-' + index;
      return {
        ref: ref(fx, 'project_experience_use', suffix),
        skill_ref: skill.versionRef,
        delivery_ref: ref(fx, 'project_experience_delivery', suffix),
        declaration_ref: ref(fx, 'project_experience_use', suffix + '-declaration'),
        action_state: observed ? 'action_observed' : 'declared',
        result: { session_id: sessionId, turn, call_seq: turn * 10 - 2,
          result_seq: turn * 10, digest: hashHex(suffix), createdAt: at },
        outcome: observed ? { status: 'verified_success',
          verified_result_ref: ref(fx, 'execution_flow_checker_receipt', suffix) } : null,
      };
    });
    return { ref: ref(fx, 'project_experience', name), title: skill.name + ' · 项目实践', summary: skill.summary, uses };
  });

  const errorRows = list(fx.learning?.errors).map(item => ({
    id: item.id, title: item.title, body: [item.description, item.detection?.note,
      item.fix?.label, item.independentCheck?.note].filter(Boolean).join('\n'),
    digest: hashHex(item.id),
  }));
  const learningPage = { project_id: projectId, store_id: storeId, as_of_seq: asOf, experiences };
  const readExampleCatalog = (items, version) => async () => ({
    status: 'available', data: { projectId, storeId, version, items: clone(items), nextCursor: null },
  });
  let exampleSessionNumber = 0;

  const ctx = {
    mode: 'preview',
    fixture: fx,
    snapshot: () => ({ data: workspace, workspaceRead: { status: 'available', stale: false, lastSuccessAt: Date.parse('2026-11-18T17:10:00Z'), reason: null } }),
    readDirectory,
    readRecord,
    workflowRead,
    results: () => hostResults,
    loadOlderResults: async () => null,
    learning: () => ({ status: 'ready', page: learningPage }),
    readLearning: async () => clone(learningPage),
    readSkillCatalog: readExampleCatalog(skillRows, 'preview-skill-catalog-v2'),
    readErrorLibrary: readExampleCatalog(errorRows, 'preview-error-archive-v2'),
    createExampleConversation: async () => {
      const id = 'session-example-' + ++exampleSessionNumber;
      workspaceConversations.push({ id, title: '示例对话', status: 'planning', taskIds: [], requirementIds: [] });
      return { sessionId: id };
    },
    attention: () => attention,
    identity: () => fx.project.name,
    host: {
      openSession: sessionId => { options.openSession?.(sessionId); },
      createConversation: () => options.createConversation?.(),
      showConversation: () => {},
    },
    render: () => renderHook.render?.(),
    refresh: async () => {},
    navigate: view => options.navigate?.(view),
    dialog: (title, body, apply) => options.dialog?.(title, body, apply),
    closeDialog: () => options.closeDialog?.(),
    toast,
    focus: () => {},
    run: envelope => {
      const actionName = envelope?.action ?? '';
      const payload = envelope?.input ?? envelope ?? {};
      if (actionName === 'create-work' && payload.goal) {
        const basisRef = projection.requirement?.ref ?? null;
        if (payload.expectedBasisRef && !sameRef(payload.expectedBasisRef, basisRef)) {
          throw Object.assign(new Error('项目安排已更新。'), { code: 'STALE_REVISION', status: 409 });
        }
        const newId = 'work-preview-' + (works.length + 1);
        const newRef = ref(fx, 'project_work', newId, 'rev-1');
        const created = {
          id: newId,
          title: String(payload.goal).slice(0, 32),
          goal: String(payload.goal),
          moduleId: payload.moduleId || null,
          disposition: 'open',
          ref: newRef,
          documentRefs: { projectRequirementRef: basisRef },
          basisRef,
          sources: [],
          outcomes: [],
          boundSessions: [],
          conversations: [],
          formalPreparation: null,
          formalBinding: null,
          samples: [
            { id: 'REF-07', label: '样本 REF-07 · 来源缺失', ref: ref(fx, 'sample', 'REF-07', 'rev-1') },
            { id: 'S-017', label: '样本 S-017 · 来源已登记', ref: ref(fx, 'sample', 'S-017', 'rev-1') },
          ],
          participants: [],
          deliveryItems: [],
          waitingOn: null,
          nextStep: null,
        };
        works.unshift(created);
        workById.set(newId, created);
        return Promise.resolve({ status: 'committed', object_refs: [newRef] });
      }
      if (actionName === 'prepare-formal-work' && payload.workRef?.object_id) {
        const target = workById.get(payload.workRef.object_id);
        if (target) {
          const prepRef = ref(fx, 'project_formal_preparation', target.id, 'rev-1');
          target.formalPreparation = {
            ref: prepRef,
            state: 'ready',
            workRef: target.ref,
            basisRef: target.basisRef,
          };
          return Promise.resolve({ status: 'committed', object_refs: [prepRef] });
        }
      }
      if (actionName === 'bind-work-conversation') {
        const target = workById.get(payload.workRef?.object_id);
        const session = workspaceConversations.find(item => item.id === payload.sessionId);
        const owner = works.find(work => work.boundSessions.some(item => item.sessionId === payload.sessionId));
        if (!target || !sameRef(target.ref, payload.workRef) || !session || owner && owner !== target) {
          throw Object.assign(new Error('当前任务或对话绑定已变化。'), { status: 409, code: 'CAS_CONFLICT' });
        }
        const existing = target.boundSessions.find(item => item.sessionId === session.id);
        const bindingRef = existing?.ref ?? ref(fx, 'project_work_native_binding', session.id);
        if (!existing) {
          target.boundSessions.push({ sessionId: session.id, ref: bindingRef });
          Object.assign(session, { workId: target.id, moduleId: target.moduleId, binding: 'verified', bindingCoverage: 'verified' });
        }
        return Promise.resolve({ status: 'committed', object_refs: [bindingRef] });
      }
      if (actionName === 'discard-formal-preparation' && payload.workRef?.object_id) {
        const target = workById.get(payload.workRef.object_id);
        if (target) {
          target.formalPreparation = { ...(target.formalPreparation ?? {}), state: 'discarded' };
          return Promise.resolve({ status: 'committed', object_refs: [] });
        }
      }
      if (actionName === 'create-formal-root' && payload.workRef?.object_id) {
        const target = workById.get(payload.workRef.object_id);
        if (target) {
          const taskId = 'task-preview-' + target.id;
          const taskRef = ref(fx, 'task', taskId, 'rev-1');
          const bindRef = ref(fx, 'project_formal_binding', target.id, 'rev-1');
          target.formalBinding = { ref: bindRef, taskRef, phase: 'draft' };
          tasks.push({
            id: taskId,
            title: target.title,
            goal: target.goal,
            revision: 'rev-1',
            status: 'planning',
            module: target.moduleId ?? '',
            phase: 'draft',
            conversationId: target.boundSessions?.[0]?.sessionId ?? '__unbound',
            requirementIds: [],
            planIds: [],
            attempts: [],
            evidence: [],
            task_ref: taskRef,
            sourceResults: [],
          });
          return Promise.resolve({ status: 'committed', object_refs: [bindRef, taskRef] });
        }
      }
      if (actionName === 'end-work' && payload.workRef?.object_id) {
        const target = workById.get(payload.workRef.object_id);
        if (target) {
          target.disposition = 'completed';
          return Promise.resolve({ status: 'committed', object_refs: [target.ref] });
        }
      }
      if (actionName === 'decide-business-impact') {
        const imp = impacts.find(item => item.ref?.object_id === payload.targetRef?.object_id);
        if (imp) {
          imp.decision = { disposition: payload.disposition, reason: payload.reason, ref: ref(fx, 'project_impact_decision', imp.id, 'rev-1') };
        }
        return Promise.resolve({ status: 'committed', object_refs: [] });
      }
      toast('示例预览不写入真实项目事实：' + (actionName || '写入'));
      return Promise.resolve({ object_refs: [] });
    },
    studioAction: action => { toast('预览不执行受信写入：' + action); },
    openLegacy: view => { toast('预览未包含旧版详细页：' + view); },
    toggleTools: () => options.toggleTools?.(),
    showHostProjectConnection: () => toast('预览项目连接为示例数据。'),
    setMotion: enabled => options.setMotion?.(enabled),
    preview: { fixture: fx, conversationTurns },
  };

  return ctx;
}
