// Unified Logic State Machine & ViewModel for the Module IDE.
//
// Single source of truth for ALL six surfaces (home, modules, work,
// conversations, execution, versions). Enforces:
//   1. Object Chain: Project -> Module Group -> Work -> {Conversations, BasisDiff, ExecutionTrack, DeepDrawer} -> ReturnAnchor
//   2. L0/L1/L2/L3 Progressive Disclosure (never dumps Layer 3 refs/hashes on first screen)
//   3. Dual-Track Execution State Machine (Light default <-> Opportunistic In-Place Formal Upgrade)
//   4. Independent Execution Status (Candidate / Check / Human Decision / Adoption / External Effect)
//   5. Explicit Three-State Honest Gaps (no fake preview fill in live mode)
import { frozenDeliveryCandidate } from './phase-approval.js';
import {
  list, sameRef, versionTag, modulePath, modulePathText,
  sessionLabel, isPlaceholderTitle, truncate, relativeTime, lineDiff, statusTone,
} from './format.js';

export const MACHINE_ID_PATTERN = /\b(?:bm_[a-z0-9_-]{4,}|[0-9a-f]{32,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export function hasMachineIdNoise(text) {
  return MACHINE_ID_PATTERN.test(String(text ?? ''));
}

export function cleanBusinessTitle(value, fallback = '未命名对象') {
  const raw = String(value ?? '').trim();
  if (!raw || MACHINE_ID_PATTERN.test(raw)) return fallback;
  return raw;
}

export function branchTitles(lanes) {
  const groups = new Map();
  for (const lane of lanes) {
    const title = cleanBusinessTitle(lane.title, '执行方案');
    if (!groups.has(title)) groups.set(title, []);
    groups.get(title).push(lane);
  }
  const titles = new Map();
  for (const [title, group] of groups) {
    const identities = group.map(lane => [lane.branchId, lane.strategyId, lane.batchId]
      .map(value => cleanBusinessTitle(value, '')));
    group.forEach((lane, index) => {
      const label = identities[index].find(value => value && value !== title &&
        !identities.some((row, other) => other !== index && (row.includes(value) || group[other].id === value)));
      const suffix = group.length > 1 ? ' · ' + (label || lane.id) : '';
      titles.set(lane.id, title + suffix);
    });
  }
  return titles;
}

export function businessVersion(ref, fallback = '版本待核对') {
  const match = /^rev-(\d+)$/.exec(ref?.revision_id ?? '');
  return match ? `第 ${match[1]} 版` : fallback;
}

export function parentLabelOf(module, byId) {
  if (!module?.parentId) return '';
  const parent = byId?.get?.(module.parentId);
  return parent ? cleanBusinessTitle(parent.name, '上级模块') : '上级待核对';
}

export function isDuplicateModule(module, moduleIndex) {
  return Boolean(module && moduleIndex?.duplicates?.has?.(module.name));
}

export function isDuplicateWork(work, allWorks) {
  if (!work?.title) return false;
  let count = 0;
  for (const item of list(allWorks)) {
    if (item.title === work.title) count += 1;
    if (count > 1) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Dual-Track Execution State Machine and Independent Status Axes
// ---------------------------------------------------------------------------

const ORBIT_BY_PHASE = {
  draft: { orbit: 'K-ORCHESTRATION', orbitLabel: '① 方案设计', step: '正式任务草案 · 待核对范围与方案拆分' },
  designing: { orbit: 'K-ORCHESTRATION', orbitLabel: '① 方案设计', step: '方案拆分中 · 待固定多分支尝试策略' },
  dispatch_ready: { orbit: 'K-ORCHESTRATION', orbitLabel: '① 方案设计', step: '待派发 · 等待确认派发隔离分支' },
  executing: { orbit: 'K-EXECUTION', orbitLabel: '② 并行执行与验证', step: '分支执行中 · 正在产出候选与证据' },
  verifying: { orbit: 'K-EXECUTION', orbitLabel: '② 并行执行与验证', step: '独立检查核验中 · 等待回执或人工裁决' },
  delivery_ready: { orbit: 'K-DELIVERY', orbitLabel: '③ 审批与交付', step: '等待提交交付申请' },
  approval_pending: { orbit: 'K-DELIVERY', orbitLabel: '③ 审批与交付', step: '交付待审批 · 请审阅本次固定快照' },
  delivering: { orbit: 'K-DELIVERY', orbitLabel: '③ 审批与交付', step: '交付进行中 · 等待外部效果回执' },
  closed: { orbit: 'CLOSED', orbitLabel: '正式流已关闭', step: '正式任务已关闭 · 历史依据与证据只读保留' },
};

function mergePins(primary, extra) {
  const rows = new Map();
  for (const row of [...list(primary), ...list(extra)]) {
    const ref = row.objectRef ?? row.ref;
    if (!ref) continue;
    const key = JSON.stringify([ref.project_id, ref.object_type, ref.object_id, ref.revision_id, ref.digest]);
    if (!rows.has(key)) rows.set(key, row);
  }
  return [...rows.values()];
}

function buildStrategies(wfData, branches, attempts, candidates, checks, itemPages, task) {
  const forms = list(wfData?.forms);
  const lanes = branches.flatMap(branch => {
    const body = branch.payload ?? {};
    const branchRef = branch.objectRef ?? branch.ref;
    if (!branchRef?.object_id) return [];
    const form = forms.find(row => sameRef(row.objectRef, body.task_form_ref ?? branch.formRef));
    const strategyId = form?.payload?.execution_contract?.strategy_id ?? branch.strategyId;
    return [{
      id: branchRef.object_id,
      branchId: body.branch_id ?? form?.payload?.branch?.branch_id ?? branchRef.object_id,
      batchId: body.batch_id ?? branch.batchId,
      strategyId,
      title: cleanBusinessTitle(form?.payload?.branch?.goal ?? strategyId, '执行分支'),
      ref: branchRef,
      status: body.status ?? branch.status,
      sendStatus: body.send_status ?? branch.sendStatus,
      form,
      attempts: [],
    }];
  });
  for (const form of forms) {
    if (!form?.objectRef?.object_id) continue;
    if (lanes.some(lane => sameRef(lane.form?.objectRef, form.objectRef))) continue;
    const strategyId = form.payload?.execution_contract?.strategy_id;
    lanes.push({ id: form.objectRef.object_id, branchId: form.payload?.branch?.branch_id,
      strategyId, title: cleanBusinessTitle(form.payload?.branch?.goal ?? strategyId, '已锁定方案'),
      ref: form.objectRef, status: 'planned', form, attempts: [] });
  }
  for (const attempt of attempts) {
    const ref = attempt.ref ?? attempt.objectRef;
    if (!ref?.object_id) continue;
    let lane = lanes.find(row => sameRef(row.ref, attempt.branchRef) ||
      (attempt.batchId && row.batchId === attempt.batchId && row.branchId === attempt.branchId));
    if (!lane) {
      lane = { id: ref.object_id, title: cleanBusinessTitle(attempt.strategyId, '所属方案待核对'), unlinked: true, attempts: [] };
      lanes.push(lane);
    }
    const candidate = candidates.find(row => sameRef(row.attemptRef, ref)) ?? null;
    const receipts = checks.filter(row => sameRef(row.attemptRef, ref)).map(row => {
      const receiptRef = row.objectRef ?? row.ref;
      const detailRows = itemPages.get(receiptRef);
      return { ref:receiptRef, verdict:row.verdict, checker:row.checkerVersion,
        items:detailRows?.items?.length ? detailRows.items : list(row.results) };
    });
    const receipt = receipts[0] ?? null;
    const checkItems = list(receipt?.items);
    const observation = checkItems.find(item => item.expected != null || item.observed != null);
    const checkReceipt = receipt ? 'received' : 'missing';
    const verdict = receipt?.verdict ?? 'pending';
    const attemptSummary = list(task?.attempts).find(item => sameRef(item.objectRef, ref));
    lane.attempts.push({
      id: ref.object_id, ref, branchId: lane.branchId,
      status: attempt.status, sessionId: attemptSummary?.childSessionId ?? null,
      isRetry: Boolean(attempt.retryOfAttemptRef), createdFrom: attempt.retryOfAttemptRef,
      fixedRev: lane.form?.payload?.task_ref?.revision_id ?? null,
      candidateProduced: Boolean(candidate), candidateLabel: candidate ? '候选已产出' : '未见候选记录',
      candidateRef: candidate?.objectRef ?? candidate?.ref ?? null,
      artifacts: list(candidate?.artifactRefs), checkReceipt, verdict,
      checkStateLabel: verdict === 'pass' ? '通过' : verdict === 'fail' ? '失败' : '尚无结果',
      checker: receipt?.checker ?? null, expected: observation?.expected,
      observed: observation?.observed, analystNote: observation?.reason ?? '',
      receiptRef: receipt?.ref ?? null, receipts,
      evidenceRef: observation?.evidenceRefs?.[0] ?? null, checkItems,
    });
  }
  return lanes;
}

function extractExecutionPayload(data, work, task) {
  const formal = work?.formalBinding ?? null;
  const asOf = data.scope()?.asOf;
  const workflow = formal?.taskRef ? data.workflow(formal.taskRef, null, asOf) : null;
  const wfData = workflow?.status === 'available' ? workflow.data : null;
  const projected = wfData?.executionEvidence;
  const directories = data.executionEvidence(work, asOf);
  const branches = mergePins(wfData?.branches, directories.branches?.items);
  const candidateRows = mergePins(projected?.candidates, directories.candidates?.items);
  const candidates = candidateRows.filter(row => (row.objectRef ?? row.ref)?.object_type === 'candidate_manifest');
  const checks = mergePins(projected?.checks, directories.checks?.items);
  const attempts = mergePins(directories.attempts?.items, list(task?.attempts));
  // Each receipt owns its own paged results. Attach a bounded selection to the
  // active view; the exact reader remains available for any other receipt.
  const itemPages = new Map();
  for (const check of checks.slice(0, 8)) {
    const checkRef = check.objectRef ?? check.ref;
    const page = data.checkItems(work.id, checkRef, null, asOf);
    if (page) itemPages.set(checkRef, page);
  }
  const pages = [...itemPages.values()];
  const evidence = {
    ...directories, branchRows: branches, attemptRows: attempts, candidateRows, checkRows: checks,
    deliveryCandidate: sameRef(formal?.taskRef, task?.task_ref)
      ? frozenDeliveryCandidate(task?.activeDelivery, data.scope()?.projectId) : null,
    groupingPending: Boolean(directories.branches?.loading || directories.attempts?.loading || workflow?.status === 'loading'),
    acceptance: list(projected?.acceptance), comparisons: list(projected?.comparisons),
    checkItems: {
      items: [...itemPages].flatMap(([checkRef, page]) => page.items.map(item => ({ ...item, checkRef }))),
      nextCursor: pages.find(page => page.nextCursor)?.nextCursor ?? null,
      complete: pages.length > 0 && checks.length === pages.length && pages.every(page => page.complete),
      status: pages.some(page => page.loading) ? 'loading'
        : pages.every(page => page.status === 'available') && pages.length ? 'available' : 'partial',
    },
  };
  const ladder = data.executionLadder(work, task, { taskPhase: wfData?.taskPhase, attempts, candidates, checks });
  return { workflow, wfData, evidence, strategies: buildStrategies(wfData, branches, attempts, candidates, checks, itemPages, task),
    ladder, axes: buildExecutionAxes({ evidence, ladder, candidates, checks }) };
}

export function buildExecutionAxes({ evidence, ladder, candidates, checks }) {
  const currentComparison = evidence.comparisons.find(comparison => comparison.sourceState === 'current');
  const reasons = [...new Set(list(currentComparison?.candidates).flatMap(item => list(item.incomparableReasons)))];
  const incomparable = currentComparison?.differences?.some(pair => pair.comparable === false) ||
    currentComparison?.candidates?.some(item => item.comparable === false);
  const passed = checks.filter(item => item.verdict === 'pass');
  const failed = checks.filter(item => item.verdict === 'fail');
  const checkState = incomparable ? 'incomparable' : failed.length ? 'failed' : passed.length ? 'passed'
    : evidence.checks?.complete ? 'unchecked' : 'unknown';
  const human = ladder.approval?.state;
  const humanState = ['approved', 'rejected', 'pending'].includes(human) ? human : 'unknown';
  const candidateState = candidates.length ? 'produced' : evidence.candidates?.complete ? 'none' : 'unknown';
  const adoptionState = ladder.adopted ? 'locked'
    : candidates.length || evidence.candidateRows.some(row => row.ref?.object_type === 'project_combination_candidate') ? 'candidate' : 'unknown';

  return {
    candidate: { key: 'candidate', label: '候选产物', state: candidateState,
      value: candidates.length ? `已产出 ${candidates.length} 份` : candidateState === 'none' ? '尚未产出' : '产物待核对',
      tone: candidates.length ? 'info' : 'muted', ready: candidates.length > 0 },
    verdict: { key: 'verdict', label: '核验结论', state: checkState,
      value: incomparable ? '不可比较' : failed.length ? `${passed.length} 通过 · ${failed.length} 失败`
        : passed.length ? `${passed.length} 份通过` : checkState === 'unchecked' ? '未检查' : '检查状态待核对',
      tone: incomparable ? 'warn' : failed.length ? 'bad' : passed.length ? 'ok' : 'muted',
      incomparable, incomparableReason: reasons.join(' · '), missingCount: ladder.pendingChecks },
    humanDecision: { key: 'humanDecision', label: evidence.deliveryCandidate ? '交付快照审批' : '人工审阅决定', state: humanState,
      value: { approved: '已批准', rejected: '已拒绝', pending: '待人工决定', unknown: '审阅记录待核对' }[humanState],
      owner: '人工审阅', tone: { approved: 'ok', rejected: 'bad', pending: 'warn', unknown: 'muted' }[humanState] },
    adoption: { key: 'adoption', label: '采用状态', state: adoptionState,
      value: { locked: '已确认采用并锁定版本', candidate: '项目采用待核对', unknown: '暂无可读采用记录' }[adoptionState],
      tone: ladder.adopted ? 'ok' : 'muted', adopted: ladder.adopted, lockRef: ladder.lock?.ref ?? null },
    externalEffect: { key: 'externalEffect', label: '外部效果', state: ladder.effect,
      value: { confirmed: '已确认', failed: '效果确认失败', unknown: '外部效果未知' }[ladder.effect],
      reason: ladder.operation ? '请核对外部交付观测回执。' : '尚未读到外部交付操作或效果记录。',
      tone: { confirmed: 'ok', failed: 'bad', unknown: 'warn' }[ladder.effect],
      known: ladder.effectKnown },
  };
}

export function buildTrackState(ui, work, view) {
  const { data } = ui;
  const formal = view.formal;
  const preparation = view.preparation;
  const recordedPrep = view.recordedPreparation;
  const task = data.taskOfWork(work);
  const hasFormal = Boolean(formal?.taskRef || formal?.phase || task);

  const mode = hasFormal ? 'formal' : preparation ? 'preparing' : 'light';
  const prepCap = data.capabilityState('prepare-formal-work');
  const createCap = data.capabilityState('create-formal-root');
  const discardCap = data.capabilityState('discard-formal-preparation');
  const isOpen = work.disposition === 'open';

  const { workflow, wfData, evidence, strategies, ladder, axes } = hasFormal
    ? extractExecutionPayload(data, work, task)
    : { workflow: null, wfData: null, evidence: null, strategies: [], ladder: data.executionLadder(work, task), axes: null };
  const phase = ladder.phase ?? task?.phase ?? null;
  const orbitMeta = hasFormal
    ? (ORBIT_BY_PHASE[phase] ?? { orbit: 'K-EXECUTION', orbitLabel: '正式执行轨', step: '正式任务阶段待核对' })
    : preparation
      ? { orbit: 'PREPARE', orbitLabel: '升级准备中', step: '已保存当前工作与需求版本，等待确认开始正式执行' }
      : { orbit: 'LIGHT', orbitLabel: '日常协作', step: '在对话里记录想法、核对版本并确认进展。' };

  const waitingOwner = view.waiting?.owner ?? '阶段状态';
  let waitingAction = view.waiting?.label ?? '未取得等待记录';
  if (!work.waitingOn && isOpen && axes && phase !== 'approval_pending') {
    if (axes.adoption.adopted && !axes.externalEffect.known) {
      waitingAction = '已采用，外部交付效果尚未核实';
    } else if (axes.verdict.missingCount > 0) {
      waitingAction = `尚缺 ${axes.verdict.missingCount} 份候选的独立检查回执`;
    }
  }

  return {
    mode,
    orbit: orbitMeta.orbit,
    orbitLabel: orbitMeta.orbitLabel,
    stepSummary: orbitMeta.step,
    phase,
    phaseLabel: ladder.phaseLabel ?? view.phaseLabel,
    waitingOwner,
    waitingAction,
    formal,
    preparation,
    recordedPrep,
    task,
    ladder,
    workflow,
    wfData,
    evidence,
    forms: list(wfData?.forms),
    strategies,
    axes,
    canPrepare: isOpen && mode === 'light' && prepCap.available,
    prepareReason: prepCap.reason,
    canCreateFormal: isOpen && mode === 'preparing' && createCap.available,
    createFormalReason: createCap.reason,
    canDiscardPrep: isOpen && mode === 'preparing' && discardCap.available,
    discardPrepReason: discardCap.reason,
    returnWorkAction: 'module-ide:ide:open-work:' + encodeURIComponent(work.id) + ':overview',
    openExecutionAction: 'module-ide:ide:open-execution:' + encodeURIComponent(work.id),
  };
}

// ---------------------------------------------------------------------------
// Layer 2 Basis Diff & Layer 3 Deep Verification Builders
// ---------------------------------------------------------------------------

function extractRecordText(entry) {
  if (!entry || entry.status !== 'available') return null;
  const record = entry.record ?? {};
  const payload = record.record ?? record.payload ?? record;
  if (typeof payload?.source_text === 'string' && payload.source_text) return payload.source_text;
  if (typeof payload?.text === 'string' && payload.text) return payload.text;
  if (typeof payload?.body === 'string' && payload.body) return payload.body;
  if (typeof payload?.responsibility === 'string' && payload.responsibility) {
    return [payload.responsibility, ...list(payload.acceptanceItems).map(item => item?.criterion ?? item?.text ?? item)]
      .filter(value => typeof value === 'string' && value).join('\n');
  }
  if (payload?.sections && !Array.isArray(payload.sections)) {
    const paragraphs = Object.entries(payload.sections).flatMap(([title, content]) => {
      const lines = typeof content === 'string' ? [content] : list(content).filter(value => typeof value === 'string');
      return lines.length ? [title, ...lines] : [];
    });
    if (paragraphs.length) return paragraphs.join('\n');
  }
  if (typeof payload?.goal === 'string' && payload.goal) {
    const lines = [payload.title, payload.goal, typeof payload.scope === 'string' ? payload.scope : ''];
    for (const item of list(payload.acceptance_items ?? payload.acceptanceItems ?? payload.criteria)) {
      lines.push(typeof item === 'string' ? item : item?.criterion ?? item?.text ?? '');
    }
    return lines.filter(Boolean).join('\n');
  }
  return null;
}

export function buildBasisDiff(ui, fixedRef, currentRef, {
  load = false, allowPreviewClauses = ui.data.isPreview?.() === true, maxRows = 60,
} = {}) {
  const { data } = ui;
  const fixedTag = fixedRef ? versionTag(fixedRef) : '固定版待核对';
  const currentTag = currentRef ? versionTag(currentRef) : '现行版待核对';
  const changed = Boolean(fixedRef && currentRef && !sameRef(fixedRef, currentRef));
  const fixtureClauses = list(data.workspace()?.versions?.clauses);

  if (!load) {
    return { status: 'collapsed', fixedRef, currentRef, fixedTag, currentTag, changed, clauses: [], rows: [] };
  }

  // If structured preview clauses exist and match rev-1 / rev-2 comparison, render crisp structured clauses.
  if (allowPreviewClauses && fixtureClauses.length && fixedTag === 'rev-1' && currentTag === 'rev-2') {
    const clauses = fixtureClauses.map(item => {
      const left = item.rev1;
      const right = item.rev2;
      const same = left === right;
      return {
        key: item.key,
        label: item.label,
        left: left ?? (item.absence?.rev1 ?? '该版本未列此条款'),
        right: right ?? (item.absence?.rev2 ?? '该版本未列此条款'),
        leftAbsent: left == null,
        rightAbsent: right == null,
        kind: same ? 'same' : left == null ? 'added' : right == null ? 'removed' : 'changed',
      };
    });
    return { status: 'available', fixedRef, currentRef, fixedTag, currentTag, changed, clauses, rows: [] };
  }

  if (!fixedRef || !currentRef) {
    return {
      status: 'gap', fixedRef, currentRef, fixedTag, currentTag, changed, clauses: [], rows: [],
      gap: {
        fact: '缺少完整的固定依据或现行依据引用，无法生成逐条对照',
        reasonCode: '暂未同步',
        reason: '当前工作或项目快照未返回精确双边引用，不合成虚假差异。',
        actionLabel: '前往版本管理',
        action: 'module-ide:ide:surface:project-versions',
      },
    };
  }

  const before = data.record(fixedRef);
  const after = data.record(currentRef);
  if (before?.status === 'loading' || after?.status === 'loading') {
    return { status: 'loading', fixedRef, currentRef, fixedTag, currentTag, changed, clauses: [], rows: [] };
  }
  const leftText = extractRecordText(before);
  const rightText = extractRecordText(after);
  if (leftText == null || rightText == null) {
    return {
      status: 'gap', fixedRef, currentRef, fixedTag, currentTag, changed, clauses: [], rows: [],
      gap: {
        fact: '两版需求原文暂不可完整读取',
        reasonCode: before?.status === 'denied' || after?.status === 'denied' ? '未授权' : '暂未同步',
        reason: '精确正文读取未返回可读文本，保留缺口而不合成摘要。',
        actionLabel: '重新读取',
        action: 'module-ide:ide:refresh',
      },
    };
  }
  const split = text => text.split(/\r\n?|\n/u, 501);
  const left = split(leftText);
  const right = split(rightText);
  const rows = lineDiff(left.slice(0, 500).join('\n'), right.slice(0, 500).join('\n'));
  return {
    status: 'available', fixedRef, currentRef, fixedTag, currentTag, changed,
    clauses: [],
    rows: rows.slice(0, maxRows),
    partial: left.length > 500 || right.length > 500 || rows.length > maxRows,
  };
}

export function buildLayer3Verification(ui, { open = false, refs = [], receipts = [], machineIds = [] } = {}) {
  const { data } = ui;
  const cleanRefs = list(refs).filter(item => item?.ref);
  const cleanIds = list(machineIds).filter(item => item?.id);
  const cleanReceipts = list(receipts).filter(Boolean);

  // Lazy-fetch exact texts ONLY when Layer 3 drawer is explicitly opened!
  const loadedRecords = open
    ? cleanRefs.map(item => {
      const entry = data.record(item.ref);
      return {
        label: item.label,
        ref: item.ref,
        status: entry?.status ?? 'unavailable',
        text: extractRecordText(entry),
        commitSeq: entry?.source?.commitSeq ?? null,
      };
    })
    : [];

  return {
    open: Boolean(open),
    refCount: cleanRefs.length,
    idCount: cleanIds.length,
    receiptCount: cleanReceipts.length,
    refs: cleanRefs,
    records: loadedRecords,
    receipts: cleanReceipts,
    machineIds: cleanIds,
  };
}

// ---------------------------------------------------------------------------
// Work VM (Core Object Hub — answers the 4 first-screen questions + Dual-Track)
// ---------------------------------------------------------------------------

export function buildWorkVm(ui, workId, { includeDiff = false, objectKey = 'work:' + workId } = {}) {
  const { data, personal } = ui;
  const work = data.workOf(workId);
  if (!work) return null;
  const moduleIndex = data.moduleIndex();
  const allWorks = data.works();
  const view = data.workView(work);
  const module = view.module;
  const parentName = parentLabelOf(module, moduleIndex.byId);
  const duplicateMod = isDuplicateModule(module, moduleIndex);
  const duplicateWork = isDuplicateWork(work, allWorks);
  const saved = personal.objectState(objectKey);
  const track = buildTrackState(ui, work, view);
  const sessions = data.sessionsOfWork(work.id).map(s => ({
    ...s,
    displayTitle: cleanBusinessTitle(personal.label(s.sessionId) || s.title, sessionLabel(s)),
  }));

  const samples = [...view.samples];
  for (const item of list(track.evidence?.checkItems?.items)) {
    if (!item.sampleId || samples.some(sample => sample.id === item.sampleId)) continue;
    samples.push({ id: item.sampleId, label: `样本 ${item.sampleId}`, ref: item.sampleRef,
      detail: item.criterion ?? '', source: 'checker-receipt' });
  }
  const selectedSample = saved.selectedSample && samples.some(s => s.id === saved.selectedSample)
    ? saved.selectedSample
    : (samples[0]?.id ?? '');

  // Determine the single primary next action placed right next to title & description.
  const primaryAction = derivePrimaryWorkAction(ui, work, view, track);
  const versionDiffAction = 'module-ide:ide:open-work-diff:' + encodeURIComponent(work.id);

  // Build explicit honest gaps (never invent data!)
  const gaps = [];
  if (!sessions.length) {
    gaps.push({
      fact: '这项工作尚未绑定原生讨论会话',
      reasonCode: ui.ctx.canCreateConversation ? '未登记' : '当前环境暂未开启此能力',
      reason: ui.ctx.canCreateConversation ? '可直接新建并绑定原生会话，继续日常协作。' : '当前宿主未开放新建并绑定工作会话，可先复制交接内容到原生对话。',
      actionLabel: ui.ctx.canCreateConversation ? '新建工作对话' : '打开交接',
      action: ui.ctx.canCreateConversation
        ? 'module-ide:ide:studio:conversation-new:' + encodeURIComponent(work.id)
        : 'module-ide:ide:handoff:' + encodeURIComponent(work.id),
    });
  }
  if (!samples.length) {
    gaps.push({
      fact: '还没有可核验的样本',
      reasonCode: '未登记',
      reason: '当前工作快照没有关联可复验样本引用；可在来源回合或文档中登记。',
      actionLabel: '查看工作来源',
      action: 'module-ide:ide:work-tab:' + encodeURIComponent(work.id) + ':results',
    });
  }
  if (!view.version.fixed) {
    gaps.push({
      fact: '工作创建时使用的需求版本暂未同步',
      reasonCode: '暂未同步',
      reason: '当前读取未返回固定需求引用，请刷新快照或核对版本记录。',
      actionLabel: '前往版本管理',
      action: 'module-ide:ide:surface:project-versions',
    });
  }
  if (track.mode === 'formal' && track.axes && !track.axes.externalEffect.known) {
    gaps.push({
      fact: '尚未取得外部效果记录',
      reasonCode: '暂未同步',
      reason: track.axes.externalEffect.reason,
      actionLabel: '查看执行核验',
      action: 'module-ide:ide:work-tab:' + encodeURIComponent(work.id) + ':execution',
    });
  }

  // Layer 2: on-demand basis diff
  const diffRequested = Boolean(includeDiff || saved.expandedL2?.diff || saved.versionDiffOpen);
  const basisDiff = buildBasisDiff(ui, view.version.fixed, view.version.current, { load: diffRequested });

  // Layer 3: deep verification drawer (only fetches when saved.l3Open === true)
  const docRefs = work.documentRefs ?? {};
  const l3Refs = [
    work.ref ? { label: '工作主体记录', ref: work.ref } : null,
    view.version.fixed ? { label: `${view.version.fixedLabel} (${view.version.fixedTag})`, ref: view.version.fixed } : null,
    view.version.current ? { label: `项目现行依据 (${view.version.currentTag})`, ref: view.version.current } : null,
    docRefs.moduleRequirementRef ? { label: '固定模块需求', ref: docRefs.moduleRequirementRef } : null,
    docRefs.projectArchitectureRef ? { label: '固定项目架构', ref: docRefs.projectArchitectureRef } : null,
    track.preparation?.ref ? { label: '正式执行流准备记录', ref: track.preparation.ref } : null,
    track.formal?.taskRef ? { label: '正式任务根引用', ref: track.formal.taskRef } : null,
    ...list(view.outcomes).filter(outcome => outcome.ref).map(outcome => ({
      label: cleanBusinessTitle(outcome.label, '成果确认记录'), ref: outcome.ref,
    })),
    ...(track.strategies.flatMap(s => s.attempts.flatMap(a => [
      a.candidateRef ? { label: `候选清单 ${a.id}`, ref: a.candidateRef } : null,
      a.receiptRef ? { label: `独立检查回执 ${a.id}`, ref: a.receiptRef } : null,
    ]))),
  ].filter(Boolean);

  const l3MachineIds = [
    { label: '工作标识', id: work.id, ref: work.ref },
    module ? { label: '所属模块标识', id: module.id, ref: module.semanticRef ?? module.ref } : null,
    track.formal?.taskRef ? { label: '正式任务标识', id: track.formal.taskRef.object_id, ref: track.formal.taskRef } : null,
    ...sessions.map(s => ({ label: `会话 · ${s.displayTitle}`, id: s.sessionId, ref: s.bindingRef ?? null })),
  ].filter(Boolean);

  const l3Receipts = [
    ...list(work.sources).map(src => ({
      kind: '来源回合',
      label: `${sessionLabel({ sessionId: src.sessionId })} · 回合 #${src.startSeq ?? '?'}–${src.endSeq ?? '?'}`,
      detail: src.note || src.title || '已关联来源回合',
      digest: src.textDigest ?? src.digest ?? null,
    })),
    ...list(work.outcomes).map(out => ({
      kind: '成果确认',
      label: out.label || out.artifactPath || '已确认文字成果',
      detail: out.note || '成果确认记录',
      digest: out.ref?.digest ?? out.sha256 ?? null,
    })),
  ];

  const layer3 = buildLayer3Verification(ui, {
    open: Boolean(saved.l3Open),
    refs: l3Refs,
    receipts: l3Receipts,
    machineIds: l3MachineIds,
  });

  // Disambiguation parent tag right next to title whenever duplicate or sub-module
  const parentTag = duplicateWork && module
    ? (parentName ? `${parentName} › ${module.name}` : module.name)
    : duplicateMod && parentName
      ? `${parentName} › ${module.name}`
      : module
        ? (parentName ? `${parentName} › ${module.name}` : module.name)
        : '';

  const stage = {
    objectKind: 'work',
    objectKey,
    title: cleanBusinessTitle(view.title, '未命名工作'),
    parentTag,
    lead: view.goal || '工作目标待补充。',
    crumbs: [
      { label: '项目总览', action: 'module-ide:ide:surface:overview' },
      module ? {
        label: parentName ? `${parentName} › ${module.name}` : module.name,
        action: 'module-ide:ide:open-module:' + encodeURIComponent(module.id),
      } : null,
      { label: cleanBusinessTitle(view.title, '工作') },
    ].filter(Boolean),
    trackBadge: {
      mode: track.mode,
      label: track.mode === 'formal' ? `${track.orbitLabel} · ${track.phaseLabel || '进行中'}` : track.orbitLabel,
      tone: track.mode === 'formal' ? 'info' : track.mode === 'preparing' ? 'warn' : 'ok',
    },
    version: {
      fixedTag: view.version.fixedTag,
      currentTag: view.version.currentTag,
      changed: view.version.changed,
      compareAction: versionDiffAction,
      compareLabel: '新旧版本逐条对比',
    },
    blocker: {
      owner: track.waitingOwner,
      action: track.waitingAction,
      kind: view.waiting?.kind ?? 'decision',
      axes: track.axes ? [
        track.axes.candidate,
        track.axes.verdict,
        track.axes.humanDecision,
        track.axes.adoption,
        track.axes.externalEffect,
      ] : [],
    },
    primaryAction,
    secondaryActions: buildSecondaryWorkActions(ui, work, view, track),
  };

  return {
    id: work.id,
    objectKey,
    work,
    view,
    module,
    parentName,
    duplicateMod,
    duplicateWork,
    stage,
    track,
    sessions,
    samples,
    selectedSample,
    note: personal.note(work.id),
    draft: personal.draft('work:' + work.id),
    expandedL2: {
      conversations: saved.expandedL2?.conversations ?? false,
      diff: saved.expandedL2?.diff ?? view.version.changed,
      draft: saved.expandedL2?.draft ?? true,
    },
    basisDiff,
    layer3,
    gaps,
    savedState: saved,
  };
}

function derivePrimaryWorkAction(ui, work, view, track) {
  const id = encodeURIComponent(work.id);
  if (work.disposition !== 'open') {
    return { label: '查看已留存成果', action: `module-ide:ide:work-tab:${id}:results`, semantic: 'primary', iconName: 'ledger' };
  }
  if (track.mode === 'preparing') {
    return track.canCreateFormal
      ? { label: '确认进入正式执行流', action: `module-ide:ide:create-formal:${id}`, semantic: 'primary', iconName: 'execution' }
      : { label: '查看正式准备状态', action: `module-ide:ide:work-tab:${id}:execution`, semantic: 'primary', iconName: 'execution' };
  }
  if (track.mode === 'formal') {
    if (track.phase === 'approval_pending') {
      return { label: '查看交付阶段审批', action: `module-ide:ide:open-execution:${id}`, semantic: 'adjudicate', iconName: 'execution' };
    }
    return { label: '查看多分支执行流', action: `module-ide:ide:open-execution:${id}`, semantic: 'primary', iconName: 'execution' };
  }
  if (view.version.changed) {
    return { label: '核对并决定使用哪个需求版本', action: `module-ide:ide:open-work-diff:${id}`, semantic: 'adjudicate', iconName: 'versions' };
  }
  if (view.reviewable && ui.capability('confirm-work-result')) {
    return { label: '核对并确认成果', action: `module-ide:ide:studio:confirm:${id}`, semantic: 'primary', iconName: 'check' };
  }
  return { label: '打开工作交接与对话', action: `module-ide:ide:handoff:${id}`, semantic: 'primary', iconName: 'quote' };
}

function buildSecondaryWorkActions(ui, work, view, track) {
  const id = encodeURIComponent(work.id);
  const actions = [];
  if (work.disposition === 'open' && track.mode === 'light') {
    actions.push({
      label: '开启多方案并行验证',
      action: `module-ide:ide:upgrade-formal:${id}`,
      semantic: 'adjudicate',
      iconName: 'branch',
    });
  } else if (track.mode === 'preparing') {
    actions.push({
      label: '回到日常讨论',
      action: `module-ide:ide:discard-formal:${id}`,
      semantic: 'navigate',
      iconName: 'back',
    });
  } else if (track.mode === 'formal') {
    actions.push({
      label: '在工作面查看讨论草稿',
      action: `module-ide:ide:work-tab:${id}:overview`,
      semantic: 'navigate',
      iconName: 'ledger',
    });
  }
  if (work.disposition === 'open' && ui.capability('end-work') && track.mode === 'light') {
    actions.push({
      label: '标记工作完成',
      action: `module-ide:ide:end-work:${id}`,
      semantic: 'navigate',
      iconName: 'check',
    });
  }
  return actions;
}

// ---------------------------------------------------------------------------
// Project Home VM (L0 Goal + L1 Module Catalog + Active Work Core Summary)
// ---------------------------------------------------------------------------

export function buildProjectVm(ui) {
  const { data, personal } = ui;
  const summary = data.projectSummary();
  const moduleIndex = summary.modules;
  const allWorks = summary.works;
  const openWorks = summary.openWorks;
  const requirement = summary.requirement;
  const currentRevTag = requirement?.ref ? versionTag(requirement.ref) : '版本待核对';

  // Pick the active focus work for instant 3-second perception on first screen.
  const focusedWorkId = ui.state.focus?.level === 'work'
    ? ui.state.focus.id
    : (personal.tabs().find(t => t.kind === 'work')?.id ?? null);
  const activeWork = (focusedWorkId && data.workOf(focusedWorkId))
    || openWorks.find(w => data.workVersion(w).changed)
    || openWorks[0]
    || allWorks[0]
    || null;

  const activeWorkVm = activeWork ? buildWorkVm(ui, activeWork.id) : null;

  // L1 Module Catalog: every module carries parent disambiguation tag, duty, rev safety, and active work count.
  const moduleCatalog = moduleIndex.rows.filter(m => !m.archived).map(mod => {
    const parentName = parentLabelOf(mod, moduleIndex.byId);
    const duplicate = isDuplicateModule(mod, moduleIndex);
    const modWorks = data.worksOfModule(mod.id);
    const modOpen = modWorks.filter(w => w.disposition === 'open');
    const modVer = data.moduleVersion(mod);
    const changedWorks = modOpen.filter(w => data.workVersion(w).changed).length;
    const formalCount = modOpen.filter(w => Boolean(w.formalBinding?.taskRef || data.taskOfWork(w))).length;
    return {
      id: mod.id,
      name: cleanBusinessTitle(mod.name, '未命名模块'),
      parentId: mod.parentId ?? null,
      parentName,
      isDuplicate: duplicate,
      disambiguationTag: parentName || (duplicate ? '顶层模块' : ''),
      duty: truncate(mod.responsibility || '职责待登记', 72),
      baselineTag: modVer.baselineTag,
      currentTag: modVer.currentTag,
      versionChanged: modVer.changed,
      openWorkCount: modOpen.length,
      changedWorks,
      formalCount,
      works: modOpen.map(w => {
        const wv = data.workView(w);
        const tr = buildTrackState(ui, w, wv);
        const saved = personal.objectState('work:' + w.id);
        return {
          id: w.id,
          title: cleanBusinessTitle(wv.title, '未命名工作'),
          goal: truncate(wv.goal, 84),
          versionChanged: wv.version.changed,
          fixedTag: wv.version.fixedTag,
          currentTag: wv.version.currentTag,
          waitingOwner: tr.waitingOwner,
          waitingAction: tr.waitingAction,
          trackMode: tr.mode,
          orbitLabel: tr.orbitLabel,
          hasDraft: Boolean(personal.note(w.id) || personal.draft('work:' + w.id)),
          expanded: Boolean(ui.state.homeExpandedWorkId === w.id),
          savedSample: saved.selectedSample || '',
        };
      }),
    };
  });

  const archivedModules = moduleIndex.rows.filter(m => m.archived);

  // Project-level honest gaps (<=36px rows)
  const gaps = [];
  if (!requirement?.goal && !requirement?.text) {
    gaps.push({
      fact: '项目当前目标尚未发布可读文本',
      reasonCode: '未登记',
      reason: '发布项目说明后，各模块与工作会自动固定对应的依据版本。',
      actionLabel: '登记项目说明',
      action: 'module-ide:ide:legacy:overview',
    });
  }
  if (list(summary.coverage?.truncated).length) {
    gaps.push({
      fact: `当前快照存在截断范围（${list(summary.coverage.truncated).join('、')}）`,
      reasonCode: '部分读取',
      reason: '按需展开模块或查找对象可精确读取完整目录。',
      actionLabel: '查找项目对象',
      action: 'module-ide:ide:find',
    });
  }
  if (!ui.ctx.host?.openSession) {
    gaps.push({
      fact: '宿主原生会话直跳入口未接入',
      reasonCode: '当前环境暂未开启此能力',
      reason: '仍可查看已投影的绑定会话摘要并复制交接内容。',
      actionLabel: '查看对话中心',
      action: 'module-ide:ide:surface:conversations',
    });
  }

  const projectStage = {
    objectKind: 'project',
    objectKey: 'project:root',
    title: cleanBusinessTitle(requirement?.title || ui.identity(), '项目工作台'),
    parentTag: summary.scope?.asOf ? `当前数据快照 #${summary.scope.asOf}` : '',
    lead: requirement?.goal || requirement?.text || '先写下项目要解决的问题，再为各模块分配工作。',
    crumbs: [{ label: '工作空间' }, { label: ui.identity() }],
    version: {
      fixedTag: currentRevTag,
      currentTag: currentRevTag,
      changed: false,
      compareAction: 'module-ide:ide:surface:project-versions',
      compareLabel: '查看版本轨迹',
    },
    blocker: activeWorkVm
      ? {
        owner: activeWorkVm.stage.blocker.owner,
        action: `${activeWorkVm.stage.title}：${activeWorkVm.stage.blocker.action}`,
        kind: activeWorkVm.stage.blocker.kind,
        axes: activeWorkVm.stage.blocker.axes,
      }
      : { owner: '你', action: '创建第一项工作，或进入模块小组继续协作', kind: 'decision', axes: [] },
    primaryAction: activeWorkVm
      ? {
        label: `继续「${truncate(activeWorkVm.stage.title, 18)}」`,
        action: 'module-ide:ide:open-work:' + encodeURIComponent(activeWorkVm.id) + ':overview',
        semantic: 'primary',
        iconName: 'arrow',
      }
      : ui.capability('create-work')
        ? { label: '开始工作', action: 'module-ide:ide:start-work:', semantic: 'primary', iconName: 'plus' }
        : { label: '查看模块目录', action: 'module-ide:ide:surface:modules', semantic: 'primary', iconName: 'modules' },
    secondaryActions: [
      ui.capability('create-work')
        ? { label: '新建普通工作', action: 'module-ide:ide:start-work:', semantic: 'navigate', iconName: 'plus' }
        : null,
      summary.impacts.length
        ? { label: `核对 ${summary.impacts.length} 项版本差异`, action: 'module-ide:ide:surface:project-versions', semantic: 'adjudicate', iconName: 'versions' }
        : null,
      { label: '模块架构图', action: 'module-ide:ide:surface:modules', semantic: 'navigate', iconName: 'modules' },
    ].filter(Boolean),
  };

  return {
    summary,
    projectStage,
    requirement,
    currentRevTag,
    activeWorkVm,
    moduleCatalog,
    archivedModules,
    attentionCount: summary.attention.length,
    gaps,
  };
}

// ---------------------------------------------------------------------------
// Module Workspace VM
// ---------------------------------------------------------------------------

export function buildModuleVm(ui, moduleId) {
  const { data, personal } = ui;
  const index = data.moduleIndex();
  const module = index.byId.get(moduleId);
  if (!module) return null;

  const parentName = parentLabelOf(module, index.byId);
  const duplicate = isDuplicateModule(module, index);
  const version = data.moduleVersion(module);
  const works = data.worksOfModule(module.id);
  const openWorks = works.filter(w => w.disposition === 'open');
  const sessions = data.sessionsOfModule(module.id);
  const dependencies = data.dependenciesOf(module);
  const dependents = data.dependentsOf(module);
  const children = index.children.get(module.id) ?? [];
  const objectKey = 'module:' + module.id;
  const saved = personal.objectState(objectKey);

  const workVms = openWorks.map(w => buildWorkVm(ui, w.id));
  const changedWork = workVms.find(wv => wv.view.version.changed) ?? null;

  const gaps = [];
  if (!module.ownerLabel) {
    gaps.push({
      fact: '此模块还没有指定负责人',
      reasonCode: '未登记',
      reason: module.ownerNote || '目前由模块小组共同负责。',
      actionLabel: ui.capability('patch-business-module') ? '补充模块定义' : '查看模块说明',
      action: ui.capability('patch-business-module')
        ? 'module-ide:ide:studio:edit-module:' + encodeURIComponent(module.id)
        : 'module-ide:ide:surface:modules',
    });
  }
  if (!works.length) {
    gaps.push({
      fact: '本模块当前没有登记的工作项',
      reasonCode: '未登记',
      reason: module.emptyNote || '可直接创建工作开始协作，不需要先填正式表单。',
      actionLabel: ui.capability('create-work') ? '创建工作' : '回到模块目录',
      action: ui.capability('create-work')
        ? 'module-ide:ide:start-work:' + encodeURIComponent(module.id)
        : 'module-ide:ide:surface:modules',
    });
  }
  if (!sessions.length) {
    gaps.push({
      fact: '本模块尚无绑定的原生讨论会话',
      reasonCode: ui.ctx.host?.createConversation ? '未登记' : '当前环境暂未开启此能力',
      reason: '可在新建工作后关联原生会话，或查看全部对话。',
      actionLabel: '查看项目对话',
      action: 'module-ide:ide:surface:conversations',
    });
  }

  const stage = {
    objectKind: 'module',
    objectKey,
    title: cleanBusinessTitle(module.name, '未命名模块'),
    parentTag: parentName || (duplicate ? '顶层同名模块' : ''),
    lead: module.responsibility || '职责待登记。',
    crumbs: [
      { label: '项目总览', action: 'module-ide:ide:surface:overview' },
      { label: '模块架构', action: 'module-ide:ide:surface:modules' },
      ...(parentName && module.parentId
        ? [{ label: parentName, action: 'module-ide:ide:open-module:' + encodeURIComponent(module.parentId) }]
        : []),
      { label: cleanBusinessTitle(module.name, '模块') },
    ],
    version: {
      fixedTag: version.baselineTag,
      currentTag: version.currentTag,
      changed: version.changed,
      compareAction: 'module-ide:ide:surface:project-versions',
      compareLabel: '核对版本差异',
    },
    blocker: changedWork
      ? {
        owner: changedWork.stage.blocker.owner,
        action: `${changedWork.stage.title}：${changedWork.stage.blocker.action}`,
        kind: 'decision',
        axes: [],
      }
      : openWorks.length
        ? {
          owner: workVms[0].stage.blocker.owner,
          action: `${workVms[0].stage.title}：${workVms[0].stage.blocker.action}`,
          kind: workVms[0].stage.blocker.kind,
          axes: [],
        }
        : { owner: '本组', action: '暂无阻断，可随时新建工作', kind: 'done', axes: [] },
    primaryAction: workVms.length
      ? {
        label: `进入「${truncate(workVms[0].stage.title, 18)}」`,
        action: 'module-ide:ide:open-work:' + encodeURIComponent(workVms[0].id) + ':overview',
        semantic: 'primary',
        iconName: 'arrow',
      }
      : ui.capability('create-work')
        ? { label: '开始本组工作', action: 'module-ide:ide:start-work:' + encodeURIComponent(module.id), semantic: 'primary', iconName: 'plus' }
        : { label: '返回模块目录', action: 'module-ide:ide:surface:modules', semantic: 'primary', iconName: 'back' },
    secondaryActions: [
      ui.capability('create-work') && workVms.length
        ? { label: '新建普通工作', action: 'module-ide:ide:start-work:' + encodeURIComponent(module.id), semantic: 'navigate', iconName: 'plus' }
        : null,
      version.changed
        ? { label: '处理模块版本影响', action: 'module-ide:ide:surface:project-versions', semantic: 'adjudicate', iconName: 'versions' }
        : null,
      { label: '查看本组执行轨道', action: 'module-ide:ide:open-module-execution:' + encodeURIComponent(module.id), semantic: 'navigate', iconName: 'execution' },
    ].filter(Boolean),
  };

  const layer3 = buildLayer3Verification(ui, {
    open: Boolean(saved.l3Open),
    refs: [
      module.semanticRef ? { label: '模块语义定义', ref: module.semanticRef } : null,
      module.presentationRef ? { label: '模块展示位置', ref: module.presentationRef } : null,
      module.requirementRef ? { label: '模块固定项目需求', ref: module.requirementRef } : null,
    ].filter(Boolean),
    machineIds: [
      { label: '模块标识', id: module.id, ref: module.semanticRef ?? module.ref },
      module.parentId ? { label: '上级模块标识', id: module.parentId, ref: null } : null,
    ].filter(Boolean),
  });

  return {
    id: module.id,
    objectKey,
    module,
    parentName,
    duplicate,
    version,
    stage,
    works: workVms,
    allWorks: works,
    sessions,
    dependencies,
    dependents,
    children,
    gaps,
    layer3,
  };
}

// ---------------------------------------------------------------------------
// Execution Surface VM (Strictly Scoped — Zero Cross-Module Bleed!)
// ---------------------------------------------------------------------------

export function buildExecutionVm(ui) {
  const { data } = ui;
  const focus = ui.state.focus ?? { level: 'project' };
  const allWorks = data.works().filter(w => w.disposition !== 'abandoned');
  const moduleIndex = data.moduleIndex();

  // Strict module scoping: if user explicitly scoped to a module, NEVER show another module's works as fallback!
  const scopedModuleId = focus.level === 'module' ? focus.id : (ui.state.execModuleFilter || null);
  const scopedModule = scopedModuleId ? moduleIndex.byId.get(scopedModuleId) ?? null : null;
  const scopedWorks = scopedModuleId
    ? allWorks.filter(w => w.moduleId === scopedModuleId)
    : allWorks;

  const workVms = scopedWorks.map(w => buildWorkVm(ui, w.id)).filter(Boolean);
  const formalWorks = workVms.filter(wv => wv.track.mode === 'formal');
  const preparingWorks = workVms.filter(wv => wv.track.mode === 'preparing');
  const lightWorks = workVms.filter(wv => wv.track.mode === 'light');

  let selectedWorkVm = null;
  if (focus.level === 'work' && focus.id) {
    selectedWorkVm = workVms.find(wv => wv.id === focus.id) ?? null;
  }
  if (!selectedWorkVm && ui.state.execWorkId) {
    selectedWorkVm = workVms.find(wv => wv.id === ui.state.execWorkId) ?? null;
  }
  if (!selectedWorkVm) {
    selectedWorkVm = formalWorks[0] ?? preparingWorks[0] ?? lightWorks[0] ?? null;
  }

  const gaps = [];
  if (scopedModule && !workVms.length) {
    gaps.push({
      fact: `模块「${scopedModule.name}」目前没有任何工作或正式执行任务`,
      reasonCode: '未登记',
      reason: '不会跨模块借用其它小组的执行任务填充此处；可先在本模块建立普通工作，按需再升级正式流。',
      actionLabel: ui.capability('create-work') ? '在本模块新建工作' : '查看全部模块执行',
      action: ui.capability('create-work')
        ? 'module-ide:ide:start-work:' + encodeURIComponent(scopedModule.id)
        : 'module-ide:ide:exec-scope:all',
    });
  } else if (!formalWorks.length && !preparingWorks.length) {
    gaps.push({
      fact: scopedModule ? `模块「${scopedModule.name}」尚无正式执行任务` : '当前项目尚无进入正式执行流的工作',
      reasonCode: '未登记',
      reason: '所有工作都在日常推进中。需要比较多个方案时，可以在对应对话开启执行泳道。',
      actionLabel: lightWorks[0] ? `查看「${truncate(lightWorks[0].stage.title, 14)}」` : '回到项目总览',
      action: lightWorks[0]
        ? 'module-ide:ide:open-work:' + encodeURIComponent(lightWorks[0].id) + ':overview'
        : 'module-ide:ide:surface:overview',
    });
  }

  return {
    scopedModule,
    scopedModuleId,
    formalWorks,
    preparingWorks,
    lightWorks,
    selectedWorkVm,
    gaps,
    modules: moduleIndex.rows.filter(m => !m.archived).map(m => ({
      id: m.id,
      name: m.name,
      parentName: parentLabelOf(m, moduleIndex.byId),
      isDuplicate: isDuplicateModule(m, moduleIndex),
    })),
  };
}

// ---------------------------------------------------------------------------
// Conversations Surface VM
// ---------------------------------------------------------------------------

const readableConversationStates = new Set(['active', 'bound', 'linked', 'open', 'closed', 'archived']);

export function readModuleConversationRows(ui, moduleId, page = ui.data.chain?.({ kind: 'module-conversations', moduleId, limit: 24 })) {
  const { data, personal } = ui;
  if (!data.moduleOf(moduleId)) return [];
  const known = new Map(data.sessionsOfModule(moduleId).map(row => [row.sessionId, row]));
  const latestTurns = data.latestTurns();
  const unique = new Map();
  const add = (sessionId, facts) => {
    if (!sessionId) return;
    const existing = unique.get(sessionId);
    const source = existing ?? known.get(sessionId) ?? data.sessionOf(sessionId);
    const row = { ...source, ...facts, sessionId };
    row.latest ??= latestTurns.get(sessionId)?.[0] ?? null;
    row.lastTurn ??= row.latest?.turn ?? null;
    row.displayTitle = cleanBusinessTitle(personal.label(sessionId) || row.title, '未命名对话');
    unique.set(sessionId, row);
  };
  for (const row of list(page?.items).filter(Boolean)) {
    const work = data.workOf(row.workId);
    if (readableConversationStates.has(row.state) && (!work || work.moduleId === moduleId)) {
      const title = row.name ?? row.title;
      add(row.sessionId, { ...row, ...(title ? { title } : {}), moduleId, workId: row.workId ?? null, conversationId: row.id });
    }
  }
  for (const work of data.worksOfModule(moduleId, { includeArchived: true })) {
    for (const bound of list(work.boundSessions)) {
      add(bound.sessionId, { workId: work.id, moduleId, bindingRef: bound.ref });
    }
    const task = data.taskOfWork(work);
    for (const attempt of list(task?.attempts)) {
      if (!attempt.objectRef?.object_id) continue;
      add(attempt.childSessionId, { workId: work.id, moduleId, attemptId: attempt.objectRef.object_id });
    }
  }
  const projectedModuleSessions = new Set(list(data.workspace?.()?.conversations)
    .filter(row => row.moduleId === moduleId).map(row => row.id));
  for (const session of known.values()) {
    if (unique.has(session.sessionId)) continue;
    // A turn cited as a source does not bind that conversation to the work.
    const workIds = list(session.workIds).filter(id => data.workOf(id)?.moduleId === moduleId);
    if (session.sourceReceipts && !projectedModuleSessions.has(session.sessionId) && !workIds.length) continue;
    add(session.sessionId, { moduleId, workId: workIds.length === 1 ? workIds[0] : null });
  }
  return [...unique.values()];
}

export function readBoundModuleConversationRows(ui, moduleId, work = null) {
  return readModuleConversationRows(ui, moduleId).flatMap(row => {
    const directlyBound = candidate => list(candidate?.boundSessions).some(binding => binding.sessionId === row.sessionId);
    if (work && directlyBound(work)) {
      return [{ ...row, moduleId, workId: work.id, attemptId: row.workId === work.id ? row.attemptId : null }];
    }
    if (work && row.workId !== work.id) return [];
    const associated = row.attemptId || row.conversationId || row.workIds?.includes(work?.id) ||
      (!work && (row.works?.some(candidate => candidate.moduleId === moduleId && directlyBound(candidate)) ||
        (row.moduleIds?.includes(moduleId) && row.fieldProvenance?.moduleId)));
    return associated ? [row] : [];
  });
}

export function resolveConversationScene(ui, sessionId, { moduleId, workId, attemptId, allowNative = false } = {}) {
  if (!sessionId) return null;
  const { data, personal } = ui;
  const hostSession = data.sessionOf(sessionId);
  const nativeSession = data.availableNativeSessions?.().find(row => row.sessionId === sessionId) ?? null;
  const moduleIds = moduleId ? [moduleId] : [
    ...new Set([data.workOf(workId)?.moduleId, ...list(hostSession?.moduleIds), ...list(hostSession?.works).map(work => work.moduleId)].filter(Boolean)),
  ];
  let session = null;
  for (const id of moduleIds) {
    const rows = ui.nativeEnabled && workId ? readBoundModuleConversationRows(ui, id, data.workOf(workId)) : readModuleConversationRows(ui, id);
    session = rows.find(row => row.sessionId === sessionId &&
      (!workId || row.workId === workId) && (!attemptId || row.attemptId === attemptId));
    if (session) break;
  }
  if (!session && !attemptId && allowNative && (hostSession || nativeSession)) {
    const title = hostSession?.title || nativeSession?.displayTitle || '';
    session = {
      ...(hostSession ?? {}),
      sessionId,
      title,
      workId: workId ?? null,
      moduleId: moduleId ?? null,
      displayTitle: cleanBusinessTitle(personal.label(sessionId) || title, '未命名对话'),
    };
  }
  if (!session && (moduleId || workId || attemptId || (!hostSession && !nativeSession))) return null;
  const fallbackTitle = hostSession?.title || nativeSession?.displayTitle || '';
  session ??= { ...(hostSession ?? {}), sessionId, title: fallbackTitle, workId: null, moduleId: null,
    displayTitle: cleanBusinessTitle(personal.label(sessionId) || fallbackTitle, '未命名对话') };
  const module = data.moduleOf(session.moduleId);
  const work = data.workOf(session.workId);
  return { session, module, moduleId: module?.id ?? null, work, workId: work?.id ?? null, attemptId: session.attemptId ?? null };
}

// ---------------------------------------------------------------------------
// Versions Surface VM (L1 Overview + L2 On-Demand Clause Diff + L3 Same-Rev & Refs)
// ---------------------------------------------------------------------------

export function buildVersionsVm(ui) {
  const { data, personal } = ui;
  const vIndex = data.versionIndex();
  const focus = ui.state.focus ?? { level: 'project' };
  const works = data.works();
  const modules = data.modules();
  const moduleIndex = data.moduleIndex();

  const scopeWorkId = ui.state.versionWorkId
    ?? (focus.level === 'work' ? focus.id : null);
  const scopeWork = scopeWorkId ? data.workOf(scopeWorkId) : null;
  const scopeWorkVm = scopeWork ? buildWorkVm(ui, scopeWork.id, { includeDiff: true }) : null;

  const affectedWorks = works
    .map(w => ({ work: w, view: data.workView(w), mod: data.moduleOf(w.moduleId) }))
    .filter(item => item.view.version.changed);
  const affectedModules = modules
    .map(m => ({ module: m, ver: data.moduleVersion(m), parentName: parentLabelOf(m, moduleIndex.byId) }))
    .filter(item => item.ver.changed);

  const reqHistory = list(data.workspace()?.versions?.projectRequirement?.history);
  const receivedNotice = data.workspace()?.versions?.projectRequirement?.received ?? null;
  const sameRevItems = list(data.workspace()?.versions?.sameRev?.items);
  const combination = data.workspace()?.versions?.combination ?? data.projection()?.combination ?? null;

  const fixedRef = scopeWorkVm?.view.version.fixed
    ?? (reqHistory.find(h => h.revisionId === 'rev-1')?.ref ?? null);
  const currentRef = vIndex.requirement?.ref ?? null;
  const diffOpen = Boolean(scopeWork || ui.state.versionDiffOpen || affectedWorks.length > 0);
  const basisDiff = buildBasisDiff(ui, fixedRef, currentRef, { load: diffOpen });

  const saved = personal.objectState('surface:versions');
  const l3Refs = [
    currentRef ? { label: `项目现行需求 (${versionTag(currentRef)})`, ref: currentRef } : null,
    fixedRef && (!currentRef || !sameRef(fixedRef, currentRef))
      ? { label: `对照旧版依据 (${versionTag(fixedRef)})`, ref: fixedRef } : null,
    ...sameRevItems.flatMap(item => [
      item.left?.ref ? { label: item.left.label, ref: item.left.ref } : null,
      item.right?.ref ? { label: item.right.label, ref: item.right.ref } : null,
    ]),
  ].filter(Boolean);

  const l3MachineIds = [
    currentRef ? { label: '项目需求对象', id: currentRef.object_id, ref: currentRef } : null,
    ...affectedWorks.map(item => ({ label: `受影响工作 · ${cleanBusinessTitle(item.view.title)}`, id: item.work.id, ref: item.work.ref })),
  ].filter(Boolean);

  const layer3 = buildLayer3Verification(ui, {
    open: Boolean(saved.l3Open),
    refs: l3Refs,
    receipts: sameRevItems.map(item => ({
      kind: '同号异物',
      label: item.label,
      detail: item.note,
      digest: item.left?.ref?.digest ?? null,
    })),
    machineIds: l3MachineIds,
  });

  const gaps = [];
  if (receivedNotice) {
    gaps.push({
      fact: `收到 ${receivedNotice.revisionId} 更新通知，但正文尚未同步`,
      reasonCode: '未投影',
      reason: receivedNotice.reason || '页首仍按已同步现行版读取，不从通知标题推定条款。',
      actionLabel: '重新读取快照',
      action: 'module-ide:ide:refresh',
    });
  }
  if (!affectedWorks.length && !affectedModules.length) {
    gaps.push({
      fact: '当前所有可读工作与模块均与项目现行版本一致',
      reasonCode: '未登记',
      reason: '如发布新需求版本，受影响的旧固定依据会自动列出。',
      actionLabel: '回到项目总览',
      action: 'module-ide:ide:surface:overview',
    });
  }

  return {
    vIndex,
    scopeWork,
    scopeWorkVm,
    affectedWorks,
    affectedModules,
    reqHistory,
    receivedNotice,
    sameRevItems,
    combination,
    basisDiff,
    layer3,
    gaps,
  };
}
