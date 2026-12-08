import { modulePath } from './project-module-directory.js';
import { acceptanceObservation, acceptanceRow } from './acceptance-rows.js';

const FORM = 'execution_flow_branch_task_form';
const BRANCH = 'execution_flow_dispatch_branch';
const CHECKER_RECEIPT = 'execution_flow_checker_receipt';
const ACCEPTANCE = 'execution_flow_acceptance';
const LOCK = 'project_combination_lock';
const COMBINATION = 'project_combination_candidate';
const MANIFEST = 'candidate_manifest';
const fields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'];
const list = value => Array.isArray(value) ? value : [];
const present = value => typeof value === 'string' && value.trim() !== '';
const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const placeholder = '待核对';
const phase = {
  draft: '正式任务草案', designing: '设计中', dispatch_ready: '具备派发条件', executing: '执行中',
  verifying: '核验中', delivery_ready: '等待交付申请', approval_pending: '等待审阅', delivering: '交付中',
  closed: '正式任务已关闭',
};
const state = {
  not_started: '尚未发送', pending: '待回执', sent: '已发送', planned: '待派发', acknowledged: '已确认接收',
  running: '执行中', collecting: '收集中', settled: '分支已结算', completed: '尝试已完成', rejected: '已拒绝',
  cancelled: '已取消', cancel_pending: '取消待确认', timeout: '超时', failed: '失败', interrupted: '已中断',
  passed: '检查通过', not_run: '未运行检查', incomplete: '检查未完成', unknown: '未知',
  send_unknown: '发送效果未知', cancel_unknown: '取消效果未知', confirmed: '取消已确认', none: '无记录的取消请求',
};
const combinationState = {
  candidate: '待处理组合候选', historical_adoption: '组合曾采用',
  stale_base: '采用基线已变化', stale_source: '候选来源已变化',
};
const qualification = { ready: '已记录独立联验', unknown: '核验证据待补充', blocked: '有阻断项' };
const integrationEvidence = { ready: '已记录独立联验', unknown: '联验证据待补充', blocked: '联验资格受阻' };
const integrationReason = {
  'independent integration check has not been supplied': '未提交独立联验证据。',
  'independent integration checker has no current trust configuration': '当前受信配置未确认这位独立检查者。',
  'integration checker lacks a pass for the complete observed scope': '已观察的完整范围缺少通过结论。',
  'integration evidence belongs to a different mode': '联验证据的执行模式与当前组合不一致。',
  'integration evidence lacks a completed attempt': '联验证据缺少已完成的整合尝试。',
  'an integration executor cannot certify its own combination': '检查者与整合执行者是同一主体。',
  'checker result lacks its exact integration attempt': '检查结果缺少精确的整合尝试引用。',
  'checker result lacks its exact acceptance or execution baseline': '检查结果缺少精确验收或执行基线。',
  'the integration needs an exact formal work binding to the project requirements': '联验工作缺少与项目需求的精确绑定。',
  "integration work binding differs from the combination's project requirements": '联验工作绑定的需求与组合依据不一致。',
  'checker result does not pin a ready integration input manifest': '检查结果缺少已就绪的固定整合输入。',
  'the integration checked a different set of artifact registrations': '联验检查的制品登记与该组合不同。',
  'a package lacks a mapping to an exact checked module': '存在未映射到精确已检查模块的包。',
  'the artifact registration differs from the observed integration source': '制品登记与所观察的整合来源不一致。',
  'a package capture is outside its checked module or duplicates a mapping': '包的制品超出已检查模块范围，或模块映射重复。',
};
const sandbox = { none: '无隔离', directory_only: '仅目录隔离', partial: '部分隔离', os_enforced: '操作系统强制隔离' };
const approvalState = {
  pending: '等待人审', approved: '已记录批准', rejected: '已记录驳回', superseded: '审阅已替代',
  expired: '审阅已过期', revoked: '审阅已撤回',
};
const deliveryState = {
  prepared: '已准备，效果待观察', claimed: '已认领，效果待观察', applying: '执行中，效果待观察',
  applied: '交付已应用', failed: '收到失败回执', unknown: '交付效果未知，待核对原操作',
};
const checkState = { pass: '通过', fail: '失败', stale: '依据已变化', not_run: '未运行', unknown: '结果未知', incomplete: '未完成' };
const resultReason = {
  'required independent evidence missing': '缺少该项的独立证据。',
  'conflicting independent evidence': '已有的独立证据互相冲突。',
  'incomplete checker/version/command/result/evidence binding': '检查者、版本、执行结果或证据的绑定不完整。',
  'zero required checks': '没有配置必需检查。',
  'trusted recorded command result': '来自已登记的受信检查结果。',
};
const label = (values, value, fallback = placeholder) => Object.hasOwn(values, value) ? values[value] : fallback;

function exact(ref, projectId, type) {
  return ref && typeof ref === 'object' && Object.keys(ref).length === fields.length
    && fields.every(field => present(ref[field])) && /^[0-9a-f]{64}$/.test(ref.digest)
    && (projectId == null || ref.project_id === projectId) && (type == null || ref.object_type === type);
}

function same(left, right) {
  return Boolean(exact(left) && exact(right) && fields.every(field => left[field] === right[field]));
}

function sameTask(ref, task) {
  return exact(ref, task.project_id, 'task') && ref.object_id === task.object_id;
}

export function executionEvidence(workflow, taskRef, checkRef) {
  const source = workflow?.executionEvidence;
  const byType = (key, type) => list(source?.[key]).filter(item => exact(item?.objectRef, taskRef.project_id, type));
  const checkedTask = check => exact(check?.objectRef, taskRef.project_id, CHECKER_RECEIPT) && sameTask(check.taskRef, taskRef)
    && exact(check.attemptRef, taskRef.project_id, 'attempt') && exact(check.packetRef, taskRef.project_id, 'execution_packet')
    && exact(check.baselineRef, taskRef.project_id, 'execution_flow_baseline') && exact(check.acceptanceRef, taskRef.project_id, ACCEPTANCE);
  const lookup = source?.selectedCheck;
  const selectedCheck = lookup?.status === 'available' && checkedTask(lookup.check) && same(lookup.check.objectRef, checkRef)
    && same(lookup.acceptance?.objectRef, lookup.check.acceptanceRef) && same(lookup.acceptance.packetRef, lookup.check.packetRef)
    ? lookup : null;
  return {
    acceptance: byType('acceptance', ACCEPTANCE).filter(item => exact(item.packetRef, taskRef.project_id, 'execution_packet')),
    candidates: byType('candidates', MANIFEST).filter(item => exact(item.attemptRef, taskRef.project_id, 'attempt')),
    checks: list(source?.checks).filter(checkedTask),
    comparisons: byType('comparisons', 'execution_flow_comparison'),
    selectedCheck,
    truncated: list(source?.coverage?.truncated).filter(present),
    partial: list(source?.coverage?.truncated).length > 0,
  };
}

function contextWork(work, context, projectId, storeId, asOf) {
  if (context?.schema !== 'project-directory/1' || context.kind !== 'work-context' || context.projectId !== projectId
    || context.storeId !== storeId || context.asOf !== asOf || context.workId !== work.id || !same(context.workRef, work.ref)) return null;
  const item = list(context.items).find(item => item?.id === work.id && same(item.ref, work.ref));
  if (!item) return null;
  const binding = context.formalBinding;
  const localBinding = exact(binding?.ref, projectId, 'project_work_formal_binding') && binding.ref.object_id === work.id
    && exact(binding.workRef, projectId, 'project_work') && binding.workRef.object_id === work.id
    && exact(binding.taskRef, projectId, 'task') && sameTask(binding.boundTaskRef, binding.taskRef);
  return { ...item, formalBinding: localBinding ? binding : null };
}

export function selectExecutionScope({ work, workspace, workflow, workContext, checkRef, workspaceStale = false } = {}) {
  const data = workspace?.projectContinuity;
  const { projectId, storeId, asOf } = workspace ?? {};
  const empty = { attempts: [], forms: [], branches: [], candidates: [] };
  if (workspaceStale || !work || !present(projectId) || !present(storeId) || !present(asOf)
    || data?.schema !== 'project-continuity/1' || data.projectId !== projectId
    || data.storeId !== storeId || data.asOf !== asOf) return empty;

  const summary = list(data.works).find(item => item?.id === work.id);
  const source = summary ? same(summary.ref, work.ref) && summary : contextWork(work, workContext, projectId, storeId, asOf);
  if (!source || !exact(source.ref, projectId, 'project_work') || source.ref.object_id !== source.id) return empty;
  const binding = source.formalBinding;
  const taskRef = exact(binding?.ref, projectId, 'project_work_formal_binding') && binding.ref.object_id === source.id
    && exact(binding.taskRef, projectId, 'task') ? binding.taskRef : null;
  const task = taskRef && list(workspace.tasks).find(item => same(item?.task_ref, taskRef)
    && item.id === taskRef.object_id && item.revision === taskRef.revision_id);
  const requirements = list(workspace.requirements).filter(item => list(task?.requirementIds).includes(item?.id)
    && exact(item.objectRef, projectId, 'requirement'));
  const plans = list(workspace.plans).filter(item => list(task?.planIds).includes(item?.id)
    && (exact(item.objectRef, projectId, 'design') || exact(item.objectRef, projectId, 'execution_packet')));
  const attempts = list(task?.attempts).filter(attempt => exact(attempt?.objectRef, projectId, 'attempt')
    && attempt.objectRef.object_id === attempt.id);
  const current = Boolean(taskRef && workflow?.schema === 'workbench-workflow/1' && workflow.status === 'available'
    && workflow.projectId === projectId && (workflow.storeId == null || workflow.storeId === storeId)
    && workflow.asOf === asOf && workflow.stale === false && same(workflow.taskRef, taskRef)
    && (workflow.liveTaskRef == null || same(workflow.liveTaskRef, taskRef)));
  const forms = current ? list(workflow.forms).filter(item => exact(item?.objectRef, projectId, FORM)
    && sameTask(item.payload?.task_ref, taskRef)) : [];
  const branches = current ? list(workflow.branches).filter(item => exact(item?.objectRef, projectId, BRANCH)
    && sameTask(item.pinnedTaskRef, taskRef) && present(item.payload?.branch_id) && present(item.payload?.batch_id)) : [];

  const activeDelivery = exact(task?.activeDelivery?.snapshotRef, projectId, 'delivery_snapshot') ? task.activeDelivery : null;
  const verification = task?.closeoutVerification ?? activeDelivery?.verification;
  const formalCandidate = exact(verification?.candidateRef, projectId, MANIFEST)
    && list(verification.verificationRefs).length > 0
    && list(verification.verificationRefs).every(ref => exact(ref, projectId, 'verification'))
    && exact(verification.attemptRef, projectId, 'attempt')
    && (task.closeoutVerification ? verification.attemptRef.object_id === task.selectedCandidate
      : attempts.some(item => same(item.objectRef, verification.attemptRef)))
    ? verification : null;
  const combination = data.combination?.schema === 'project-combination/1' ? data.combination : null;
  const candidates = taskRef ? list(combination?.candidates).filter(item =>
    exact(item?.ref, projectId, COMBINATION) && same(item.workBindingRef, binding.ref)) : [];
  const lock = exact(combination?.lock?.ref, projectId, LOCK) && exact(combination.lock.candidateRef, projectId, COMBINATION)
    ? combination.lock : null;

  return {
    work: source, taskRef, task, asOf, projectId, storeId, requirements, plans, forms, branches, formalCandidate, activeDelivery,
    attempts: attempts.map(item => same(formalCandidate?.attemptRef, item.objectRef) ? { ...item, check: 'passed' } : item),
    candidates, combination, lock, modules: list(data.businessModules), current, binding,
    basisRef: exact(data.requirement?.ref, projectId, 'business_requirement') ? data.requirement.ref : null,
    workflowPresent: Boolean(workflow),
    workflowPartial: current && (workflow.coverage?.branchesTruncated !== false || workflow.coverage?.formsTruncated !== false),
    evidence: current ? executionEvidence(workflow, taskRef, checkRef) : null,
    receipts: current ? list(workflow.receipts).filter(receipt => receipt?.store_id === storeId && receipt.receipt_domain === 'project') : [],
    workflowCapabilities: current && same(workflow.liveTaskRef, taskRef) ? workflow.capabilities : null,
    workflowTemplates: current && same(workflow.liveTaskRef, taskRef) ? workflow.templates : null,
    branchTemplates: current && same(workflow.liveTaskRef, taskRef) ? workflow.branchTemplates : null,
    eligibility: current ? workflow.eligibility : null,
    attemptsPartial: list(workspace.coverage?.truncated).includes('attempt'),
  };
}

const caption = value => `<p class="studio-caption">${escape(value)}</p>`;
const pill = (value, good = false) => `<span class="studio-state"${good ? ' data-tone="good"' : ''}>${escape(value)}</span>`;
const section = (title, body, action = '') => `<section class="studio-section execution-section"><header class="studio-section-heading"><h2>${escape(title)}</h2>${action}</header>${body}</section>`;
const facts = entries => `<dl class="studio-exact execution-facts">${entries.map(([key, content]) =>
  `<div><dt>${escape(key)}</dt><dd>${content}</dd></div>`).join('')}</dl>`;
const text = value => present(value) ? escape(value) : placeholder;
const ordered = values => values.length
  ? `<ul class="studio-text-list">${values.map(value => `<li>${value}</li>`).join('')}</ul>`
  : placeholder;
const link = (action, labelText, type, target = null, style = 'text-button', accessibleName) =>
  action?.(labelText, type, target, style, accessibleName) ?? '';
const refIdentity = ref => `${ref.object_id}@${ref.revision_id}`;
const shortId = id => id.length > 27 ? `${id.slice(0, 12)}…${id.slice(-8)}` : id;
const compactIdentity = ref => `${shortId(ref.object_id)}@${ref.revision_id}`;
function identityLabels(refs) {
  const grouped = new Map();
  for (const ref of refs.filter(ref => exact(ref))) {
    const short = compactIdentity(ref);
    const pins = grouped.get(short) ?? new Map();
    pins.set(JSON.stringify(pinKey(ref)), ref.object_id);
    grouped.set(short, pins);
  }
  return ref => {
    const short = compactIdentity(ref);
    const pins = grouped.get(short);
    if (!pins || pins.size < 2) return short;
    const digestDistinct = [...pins.values()].filter(id => id === ref.object_id).length > 1;
    return digestDistinct ? `${refIdentity(ref)} · ${ref.digest}` : refIdentity(ref);
  };
}
const refText = (ref, format = compactIdentity) => exact(ref) ? `<code class="execution-reference" title="${escape(refIdentity(ref))}">${escape(format(ref))}</code>` : placeholder;
const sameOptional = (a, b) => (a == null && b == null) || same(a, b);
const pinKey = ref => exact(ref) ? fields.map(field => ref[field]) : null;
const disclosureKey = (...parts) => escape(JSON.stringify(parts));
const resultTone = value => value === 'pass' ? 'good' : value === 'fail' ? 'blocked' : value === 'stale' ? 'stale' : 'unknown';
const resultMark = (value, fallback) => `<span class="execution-status" data-tone="${resultTone(value)}">${escape(label(checkState, value, fallback))}</span>`;
const versionNote = title => `<span class="kw-inline-state" data-tone="review">${escape(title)}</span>`;
const byteCount = value => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? value
  : Number.isSafeInteger(value) && value >= 0 ? String(value) : '';

function refDetails(title, entries, context) {
  const valid = entries.filter(([, ref]) => exact(ref));
  if (!valid.length) return '';
  const key = disclosureKey(title, context, valid.map(([field, ref]) => [field, pinKey(ref)]));
  return `<details class="studio-secondary" data-execution-disclosure="refs:${key}"><summary>${escape(title)}</summary>${facts(valid.map(([key, ref]) => [
    key, `<code class="execution-reference">${escape(ref.project_id)}/${escape(ref.object_type)}/${escape(ref.object_id)}@${escape(ref.revision_id)}<br>SHA-256 ${escape(ref.digest)}</code>`,
  ]))}</details>`;
}

function formFor(scope, branch) {
  return scope.forms.find(form => same(form.objectRef, branch.payload.task_form_ref));
}

function attemptFor(scope, branch) {
  return scope.attempts.find(attempt => same(attempt.objectRef, branch.payload.binding?.attempt_ref)
    && (attempt.branchId == null || attempt.branchId === branch.payload.branch_id));
}

function branchFor(scope, attempt) {
  return scope.branches.find(branch => attemptFor(scope, branch) === attempt);
}

function branchTitle(branch, form) {
  const source = form?.payload.branch;
  const id = branch?.payload.branch_id ?? source?.branch_id;
  return id === source?.branch_id && present(source?.goal) ? source.goal : present(id) ? `分支 ${shortId(id)}` : '分支';
}

function attemptTitle(scope, attempt) {
  const branch = branchFor(scope, attempt);
  const branchGoal = branch && formFor(scope, branch)?.payload.branch;
  const plan = scope.plans.find(item => item.id === attempt.plan);
  if (branchGoal?.branch_id === branch?.payload.branch_id && present(branchGoal?.goal)) return branchGoal.goal;
  return plan?.title || (attempt.id.length > 27 ? '执行尝试' : attempt.id);
}

function checksFor(scope, attempt, acceptanceRef) {
  return list(scope.evidence?.checks).filter(check => same(check.attemptRef, attempt.objectRef)
    && (acceptanceRef == null || same(check.acceptanceRef, acceptanceRef)));
}

function mappedItems(form) {
  return list(form?.payload?.requirement_mapping).flatMap(item => list(item?.acceptance_item_ids)).filter(present);
}

function acceptanceItems(scope, acceptanceRef, packetRef, form) {
  const contract = list(scope.evidence?.acceptance).find(item => same(item.objectRef, acceptanceRef) && same(item.packetRef, packetRef));
  if (contract) return list(contract.items).filter(item => present(item?.id));
  const mapped = list(form?.payload?.requirement_mapping).flatMap(mapping => {
    const requirement = scope.requirements.find(item => same(item.objectRef, mapping?.requirement_ref));
    return list(mapping?.acceptance_item_ids).filter(present).map(id => {
      const item = list(requirement?.acceptanceItems).find(item => item?.item_id === id);
      return { id, criterion: item?.criterion, required: item?.required };
    });
  });
  return [...new Map(mapped.map(item => [item.id, item])).values()];
}

function checkButton(action, check, title = '查看检查证据', resultId) {
  return action?.(title, 'check', check.objectRef, 'text-button', `${title} ${refIdentity(check.objectRef)}`, resultId) ?? '';
}

function checkAtItem(checks, id) {
  return checks.flatMap(check => list(check.results).filter(result => result?.id === id).map(result => ({ check, result })));
}

function checkCriterion(scope, check, id) {
  return acceptanceItems(scope, check.acceptanceRef, check.packetRef).find(item => item.id === id);
}

function observation(value, fallback = '记录未提供') {
  return present(value) || typeof value === 'boolean' || Number.isFinite(value) ? escape(value) : fallback;
}

function observedPair(result) {
  if (result.expected == null && result.observed == null) return '';
  return `<dl class="execution-observation">
    <div><dt>预期</dt><dd>${observation(result.expected)}</dd></div>
    <div><dt>实际观察</dt><dd>${observation(result.observed)}</dd></div>
  </dl>`;
}

function artifactList(artifacts, candidateRef) {
  const bytes = list(artifacts).filter(item => present(item?.artifact_id) && /^[0-9a-f]{64}$/.test(item.sha256)
    && byteCount(item.size_bytes));
  return bytes.length ? `<details class="studio-secondary" data-execution-disclosure="candidate-bytes:${disclosureKey(pinKey(candidateRef),
    bytes.map(item => [item.artifact_id, item.sha256]))}"><summary>制品及观察摘要</summary>${facts(bytes.map(item => [
    item.artifact_id, `${byteCount(item.size_bytes)} 字节 · SHA-256 <code>${text(item.sha256)}</code>`,
  ]))}</details>` : '';
}

function checkSelection(check, resultId, focusFailure) {
  const results = list(check.results).filter(result => present(result?.id));
  const orderedResults = [...results].sort((a, b) => Number(b.status === 'fail') - Number(a.status === 'fail'));
  const matching = present(resultId) ? results.filter(result => result.id === resultId) : [];
  const target = present(resultId) ? matching.length === 1 ? matching[0] : null
    : focusFailure ? orderedResults.find(result => result.status === 'fail') ?? null : null;
  return { results, orderedResults, matching, target };
}

function checkResults(scope, check, action, { focusFailure = false, compact = false, resultId, lead = null, titleInHeader = false,
  followUp = '' } = {}) {
  const { results, orderedResults, matching, target } = checkSelection(check, resultId, focusFailure);
  const display = target ? [target, ...orderedResults.filter(result => result !== target)] : orderedResults;
  const pending = present(resultId) && !target ? `<p class="studio-caption" role="status"><code>${text(resultId)}</code> ${matching.length
    ? '对应不止一条结果。请核对各行证据。' : '的具体结果当前不可读。'}</p>` : '';
  const rows = display.map(result => {
    const criterion = checkCriterion(scope, check, result.id);
    const reason = present(result.reason) ? label(resultReason, result.reason, result.reason) : null;
    const references = list(result.evidenceRefs).filter(ref => exact(ref, scope.projectId));
    const key = disclosureKey(check.objectRef, result.id, results.indexOf(result));
    const focused = result === lead;
    const description = titleInHeader && focused ? '核对结果' : criterion?.criterion || result.id;
    return `<details class="execution-check-line"${focused ? ' data-check-focus' : ''} data-check-item="${escape(result.id)}" data-tone="${resultTone(result.status)}"
      data-execution-disclosure="check:${key}"${result === target ? ' open' : ''}>
      <summary><span><strong>${text(description)}</strong>${(!focused && criterion?.criterion) ? `<code>${text(result.id)}</code>` : ''}</span>${resultMark(result.status)}</summary>
      <div class="execution-check-detail">${acceptanceObservation(acceptanceRow(scope.asOf, check, result), escape)}${reason ? caption(reason) : ''}
        ${focused ? followUp : ''}
        ${refDetails('验收与原始证据', [
          ['验收依据', check.acceptanceRef], ['验收条款来源', criterion?.criteriaRef],
          ...references.map(ref => ['检查证据', ref]),
        ], [pinKey(check.objectRef), result.id, results.indexOf(result)])}${compact
          ? checkButton(action, check, '查看固定输入与检查回执', result.id) : ''}</div>
    </details>`;
  });
  if (!rows.length) return pending + caption('当前连接未提供逐项检查。');
  if (!lead || rows.length === 1) return pending + `<div class="execution-check-list">${rows.join('')}</div>`;
  return pending + `<div class="execution-check-list">${rows[0]}
    <details class="execution-check-others" data-execution-disclosure="check-others:${disclosureKey(pinKey(check.objectRef), lead.id)}">
      <summary>其他检查结果 · ${rows.length - 1} 项</summary>${rows.slice(1).join('')}</details></div>`;
}

function integrationInputs(scope, check, action) {
  const inputs = list(check.inputs).filter(input => exact(input?.attemptRef, scope.projectId, 'attempt'));
  const attempts = inputs.map(input => {
    const registered = exact(input.registrationRef, scope.projectId, 'artifact') ? input.registrationRef : null;
    const bytes = input.artifactRef;
    const size = byteCount(bytes?.size_bytes);
    const digest = /^[0-9a-f]{64}$/.test(bytes?.sha256) ? bytes.sha256 : null;
    return `<li><strong>${present(input.relativePath) ? text(input.relativePath) : refText(registered ?? input.attemptRef)}</strong><div>
      ${facts([
        ['制品登记', refText(registered)], ['原尝试', refText(input.attemptRef)], ['输入候选', refText(input.candidateRef)],
        ['观察字节', size ? `${size} 字节` : placeholder],
      ])}${digest ? artifactList([{ ...bytes, artifact_id: bytes.artifact_id ?? input.relativePath ?? '受检制品' }], registered ?? input.attemptRef) : ''}
      ${scope.attempts.some(attempt => same(attempt.objectRef, input.attemptRef))
        ? link(action, '查看输入尝试', 'attempt', input.attemptRef) : ''}
      </div></li>`;
  }).join('');
  return section('实际受检输入', facts([
    ['固定整合清单', refText(check.integrationInputsRef)], ['执行基线', refText(check.baselineRef)],
    ['实际执行包', refText(check.packetRef)], ['验收版本', refText(check.acceptanceRef)],
  ]) + (attempts ? `<ul class="execution-detail-list">${attempts}</ul>` : check.integrationInputsRef
    ? caption('当前范围未返回这次整合的输入来源。') : ''));
}

function dispatchTemplate(scope, name, branch) {
  if (!scope.current || scope.workflowCapabilities?.[name]?.available !== true) return null;
  if (branch && scope.branchTemplates) return qualifiedBranchTemplate(scope.branchTemplates, branch, name);
  const template = scope.workflowTemplates?.[name];
  if (template?.schema !== `protocol-1.1/execution_flow.dispatch.${name}` || !present(template.payload?.batch_id)) return null;
  return !branch || template.payload.batch_id === branch.payload.batch_id && template.payload.branch_id === branch.payload.branch_id
    && expectedBranchHead(template, branch) ? template : null;
}

function expectedBranchHead(template, branch) {
  const heads = list(template.expected_heads);
  const source = list(branch.expectedHeads);
  if (heads.length !== 1 || source.length !== 1) return false;
  const [head] = heads;
  const [actual] = source;
  const match = item => item?.pointer_name === 'current' && present(item.expected_head_version) && /^[1-9]\d*$/.test(item.expected_head_version)
    && fields.slice(0, 4).every(field => item.object_ref?.[field] === branch.objectRef[field])
    && (item.object_ref.digest == null || item.object_ref.digest === branch.objectRef.digest);
  return match(head) && match(actual) && head.expected_head_version === actual.expected_head_version;
}

export function qualifiedBranchTemplate(templates, branch, name) {
  if (!branch?.objectRef || !branch.payload) return null;
  const matches = list(templates?.[name]).filter(template =>
    template?.schema === `protocol-1.1/execution_flow.dispatch.${name}`
    && template.payload?.batch_id === branch.payload.batch_id && template.payload.branch_id === branch.payload.branch_id
    && expectedBranchHead(template, branch));
  return matches.length === 1 ? matches[0] : null;
}

const decisionRoles = {
  dispatch_confirmer: '派发确认人', design_owner: '设计负责人', host_operator: '宿主运维负责人',
};
const issueRef = (ref, projectId) => ref?.project_id === projectId && fields.slice(0, 4).every(field => present(ref[field]));

export function branchQualificationFacts(projection, branch, form) {
  const describe = signal => {
    if (!signal) return null;
    const source = issueRef(signal.sourceRef, projection.projectId) ? signal.sourceRef : null;
    return [
      signal.available === true ? '具备条件' : present(signal.reason) ? signal.reason : '资格待核对',
      Object.hasOwn(decisionRoles, signal.role) && decisionRoles[signal.role],
      source && `依据 ${source.object_type} · ${refIdentity(source)}`,
    ].filter(Boolean).join(' · ');
  };
  const issue = branch?.dispatchIssue || form?.sourceIssue;
  const checks = projection.eligibility;
  const branchId = branch?.payload?.branch_id;
  const branchChecks = branchId && Object.hasOwn(checks?.branches ?? {}, branchId) ? checks.branches[branchId] : null;
  const formId = form?.objectRef?.object_id;
  const formCheck = formId && Object.hasOwn(checks?.forms ?? {}, formId) ? checks.forms[formId]?.create : null;
  const checkFacts = (title, signal) => [[title + '资格', describe(signal)],
    [title + '缺项', describe(signal?.issue)]];
  return [
    ['依据缺项', describe(issue)],
    ...checkFacts('建批', formCheck),
    ...checkFacts('发送', branchChecks?.send),
    ...checkFacts('对账', branchChecks?.reconcile),
  ].filter(([, value]) => value);
}

function concurrentWork(scope, checkScope, check, branch, resultId, action) {
  const results = list(check.results);
  const passed = results.filter(result => result?.status === 'pass' && present(result.id) && result.id !== resultId
    && results.filter(other => other?.id === result.id).length === 1);
  const rows = passed.map(result => {
    const item = checkCriterion(checkScope, check, result.id);
    return `<li><div><strong>${text(item?.criterion || result.id)}</strong>${present(item?.criterion) ? `<div><code>${text(result.id)}</code></div>` : ''}</div>
      <div>${resultMark('pass')}
      ${checkButton(action, check, '核对证据', result.id)}</div></li>`;
  });
  const implicated = list(check.inputs).map(input => input?.branchRef).filter(ref => exact(ref, scope.projectId, BRANCH));
  const others = scope.branches.filter(item => item.objectRef.object_id !== branch?.objectRef.object_id
    && item.payload?.binding?.attempt_ref?.object_id !== check.attemptRef.object_id
    && !implicated.some(ref => ref.object_id === item.objectRef.object_id));
  const formatBranch = identityLabels(others.map(item => item.objectRef));
  const prepare = dispatchTemplate(scope, 'create');
  for (const item of others) {
    const { payload } = item;
    const form = formFor(scope, item);
    const send = dispatchTemplate(scope, 'send', item);
    const reconcile = dispatchTemplate(scope, 'reconcile', item);
    const canSend = item.dispatchState === 'current' && form?.sourceState === 'current' && payload.status === 'planned'
      && payload.send_status === 'not_started' && payload.cancel_status === 'none' && send;
    const canObserve = (['pending', 'unknown'].includes(payload.send_status) || payload.attempt_intent_ref) && reconcile;
    const host = canSend ? '去受管任务核对发送' : canObserve ? '去受管任务查证原操作' : '';
    const name = branchTitle(item, form);
    const control = host ? link(action, host, 'native-task', scope.taskRef, 'text-button', `${host} ${name} · ${refIdentity(item.objectRef)}`) : '';
    const read = link(action, form ? '核对固定分工与回执' : '核对原回执', 'branch', item.objectRef, 'text-button', '核对分支 ' + refIdentity(item.objectRef));
    rows.push(`<li><div><strong>${text(name)}</strong><div>${refText(item.objectRef, formatBranch)}</div></div>
      <div>${control ? caption('批次 ' + shortId(payload.batch_id)) + control : read}</div></li>`);
  }
  const used = new Set(scope.branches.map(item => item.payload.branch_id));
  for (const form of scope.forms) {
    const id = form.payload?.branch?.branch_id;
    if (!prepare || !present(id) || used.has(id) || form.sourceState !== 'current'
      || !list(prepare.payload.form_refs).some(ref => same(ref, form.objectRef))) continue;
    const control = link(action, '去受管任务核对批次准备', 'native-task', scope.taskRef, 'text-button', '核对批次准备 ' + id);
    if (control) rows.push(`<li><strong>${text(branchTitle(null, form))}</strong><div>${caption('待核对批次 ' + shortId(prepare.payload.batch_id))}${control}</div></li>`);
  }
  return rows.length ? `<div class="execution-recheck"><h3>其他可继续事项</h3><ul class="execution-detail-list">${rows.join('')}</ul></div>` : '';
}

function resolveCheck(scope, checkRef) {
  const selected = scope.evidence?.selectedCheck;
  const pinned = same(selected?.check?.objectRef, checkRef) ? selected : null;
  const check = pinned?.check ?? list(scope.evidence?.checks).find(item => same(item.objectRef, checkRef));
  const checkScope = pinned ? { ...scope, evidence: { acceptance: [pinned.acceptance] } } : scope;
  return { check, pinned, checkScope };
}

export function executionCheckHeadline(scope, checkRef, resultId) {
  const { check, checkScope } = resolveCheck(scope, checkRef);
  const result = check && checkSelection(check, resultId, true).target;
  return result ? checkCriterion(checkScope, check, result.id)?.criterion ?? null : null;
}

export function renderExecutionCheck({ scope, action, checkRef, resultId, titleInHeader = false }) {
  const { check, pinned, checkScope } = resolveCheck(scope, checkRef);
  if (!check) {
    const requested = scope.projectId && exact(checkRef, scope.projectId, CHECKER_RECEIPT);
    const partial = list(scope.evidence?.truncated).includes('checks');
    const reason = !scope.current ? '当前连接未返回同一任务版本与读取位置的检查记录。'
      : partial ? '本次检查窗口只返回部分回执，所选精确版本不在已读范围内。' : '当前范围无法核对所选检查版本。';
    return section('检查证据', (requested ? `<p class="execution-root-meta">${refText(checkRef)}</p>
      ${refDetails('原检查版本与摘要', [['所选检查', checkRef]])}` : '') + caption(reason), link(action, '重新读取', 'refresh'));
  }
  const attempt = scope.attempts.find(item => same(item.objectRef, check.attemptRef));
  const branch = attempt && branchFor(scope, attempt);
  const lead = checkSelection(check, resultId, true).target;
  const failed = check.verdict === 'fail' || list(check.results).some(result => result?.status === 'fail');
  const issues = list(check.issues).filter(item => present(item?.detail));
  const coverage = list(pinned?.coverage?.truncated).length ? caption('此处显示该检查的部分证据。') : '';
  const freshness = check.sourceState === 'stale' ? versionNote('来源版本已变化')
    : check.sourceState === 'history' ? '<span>历史检查</span>' : '';
  const native = failed ? link(action, '去受管任务核对复验条件', 'native-task', scope.taskRef, 'btn primary') : '';
  const branchLink = failed && branch ? link(action, '查看对应分支', 'branch', branch.objectRef, native ? 'text-button' : 'btn primary') : '';
  const attemptLink = attempt ? link(action, '查看受检尝试', 'attempt', attempt.objectRef, 'text-button') : '';
  const triage = failed ? `<div class="execution-follow-up"><strong>沿原输入准备复验</strong>
    <p>改动后需用新输入重新检查。</p>
    <div class="execution-reading-actions">${native}${branchLink}${attemptLink}</div></div>` : '';
  const results = checkResults(checkScope, check, action, { focusFailure: true, resultId, lead,
    titleInHeader, followUp: lead?.status === 'fail' ? triage : '' });
  const otherIssues = issues.length ? `<details class="execution-check-others" data-execution-disclosure="check-issues:${disclosureKey(pinKey(check.objectRef))}">
    <summary>检查发现 · ${issues.length} 项</summary>${ordered(issues.map(item =>
    `${text(item.detail)}${present(item.path) ? ` · <code>${text(item.path)}</code>` : ''}`))}</details>` : '';
  const summary = !lead ? `<p class="execution-root-meta"><strong>检查回执</strong>${resultMark(check.verdict)}${freshness}</p>`
    : freshness ? `<p class="execution-root-meta">${freshness}</p>` : '';
  const body = `<div class="execution-check-page">${summary}${coverage}${results}${!lead && failed ? triage : ''}
    ${!failed || (lead && lead.status !== 'fail') ? attemptLink : ''}${otherIssues}</div>`;
  return body + (failed ? concurrentWork(scope, checkScope, check, branch, lead?.id, action) : '')
    + integrationInputs(scope, check, action)
    + refDetails('回执来源', [['回执', check.objectRef], ['正式任务', check.taskRef], ['尝试', check.attemptRef],
      ['执行包', check.packetRef], ['整合输入', check.integrationInputsRef], ['检查输出清单', check.manifestRef]],
    [check.checkerVersion, check.resultDigest])
    + `<details class="studio-secondary" data-execution-disclosure="check-verify:${disclosureKey(pinKey(check.objectRef))}">
      <summary>检查版本和结果摘要</summary>${facts([['检查版本', text(check.checkerVersion)], ['结果摘要', `<code>${text(check.resultDigest)}</code>`]])}</details>`;
}

function matrixColumns(scope) {
  const columns = scope.branches.map(branch => ({ branch, form: formFor(scope, branch), attempt: attemptFor(scope, branch) }));
  for (const form of scope.forms) {
    if (!columns.some(column => column.form === form)) columns.push({ form });
  }
  return columns;
}

function acceptanceMatrix(scope, action) {
  if (!scope.current) return '';
  const columns = matrixColumns(scope);
  const rows = new Map();
  for (const column of columns) {
    const acceptanceRef = column.form?.payload.acceptance_ref ?? column.branch?.payload.acceptance_ref;
    if (!exact(acceptanceRef, scope.projectId, ACCEPTANCE)) continue;
    column.acceptanceRef = acceptanceRef;
    const packet = column.form?.payload.design_packet_ref;
    column.packetRef = exact(packet, scope.projectId, 'execution_packet') ? packet : null;
    for (const item of acceptanceItems(scope, acceptanceRef, column.packetRef, column.form)) {
      const key = JSON.stringify([pinKey(acceptanceRef), pinKey(column.packetRef), item.id]);
      const prior = rows.get(key);
      if (!prior || (!present(prior.criterion) && present(item.criterion))) rows.set(key, { ...item, acceptanceRef, packetRef: column.packetRef });
    }
  }
  for (const contract of list(scope.evidence?.acceptance)) {
    for (const item of list(contract.items).filter(item => present(item?.id))) {
      const ref = contract.objectRef;
      const key = JSON.stringify([pinKey(ref), pinKey(contract.packetRef), item.id]);
      rows.set(key, { ...item, acceptanceRef: ref, packetRef: contract.packetRef });
    }
  }
  if (!rows.size) {
    return section('验收与分工', caption(scope.workflowPartial ? '本次读取未返回固定验收项，可重新读取。'
      : '当前没有已读的固定验收项。冻结分工后即可核对覆盖。'));
  }
  const formatColumn = identityLabels(columns.map(column => column.branch?.objectRef ?? column.form?.objectRef));
  const titleFor = column => branchTitle(column.branch, column.form);
  const columnIdentity = column => refText(column.branch?.objectRef ?? column.form?.objectRef, formatColumn);
  const matrixRows = [...rows.entries()].map(([key, row]) => {
    const cells = columns.map(column => {
      const matchingBasis = same(column.acceptanceRef, row.acceptanceRef) && sameOptional(column.packetRef, row.packetRef);
      const isMapped = matchingBasis && mappedItems(column.form).includes(row.id);
      const outcomes = column.attempt && matchingBasis ? checkAtItem(checksFor(scope, column.attempt, row.acceptanceRef)
        .filter(check => same(check.baselineRef, column.form?.payload.baseline_ref ?? column.branch?.payload.baseline_ref)
          && same(check.packetRef, row.packetRef)), row.id) : [];
      const status = outcomes.length === 1 ? outcomes[0].result.status : null;
      const description = outcomes.length > 1 ? `${outcomes.length} 份回执` : isMapped ? '已分工 · 无该项回执'
        : !column.form ? '表单待核对' : matchingBasis ? '未分工' : '不同依据';
      return { ...column, outcomes, isMapped, status, description };
    });
    const failed = cells.some(cell => cell.outcomes.some(item => item.result.status === 'fail'));
    const hasBasis = cells.some(cell => same(cell.acceptanceRef, row.acceptanceRef) && sameOptional(cell.packetRef, row.packetRef));
    const missing = row.required === true && hasBasis && !scope.workflowPartial && cells.every(cell => cell.form && !cell.isMapped);
    const details = cells.map(cell => `<li><div><strong>${text(titleFor(cell))}</strong><div>${columnIdentity(cell)}</div></div>
      <div>${resultMark(cell.status, cell.description)}${present(cell.branch?.payload.owner_principal)
        ? `<p class="studio-caption">负责主体 ${text(cell.branch.payload.owner_principal)}</p>` : ''}
        ${cell.outcomes.map(({ check, result }) => `<div class="execution-inline-source">${cell.outcomes.length > 1 ? resultMark(result.status) : ''}
          ${acceptanceObservation(acceptanceRow(scope.asOf, check, result), escape)}
          ${checkButton(action, check, '查看检查证据', row.id)}</div>`).join('')}
        ${cell.branch ? link(action, '打开分支', 'branch', cell.branch.objectRef, 'text-button', '打开分支 ' + titleFor(cell) + ' ' + refIdentity(cell.branch.objectRef)) : ''}
      </div></li>`).join('');
    return { failed, missing, content: `<details class="execution-matrix-line" data-execution-disclosure="matrix:${escape(key)}"${failed || missing
      ? ` data-attention="${failed ? 'failure' : 'risk'}"` : ''}>
      <summary class="execution-matrix-grid"><span class="execution-matrix-item"><code>${text(row.id)}</code>
        <strong>${present(row.criterion) ? text(row.criterion) : ''}</strong><span>${failed ? '存在失败回执' : missing ? '必需项缺少分工' : row.required === true ? '必需验收' : '验收项'}</span></span>
        ${cells.map(cell => `<span class="execution-matrix-cell"><small>${text(titleFor(cell))} ${columnIdentity(cell)}</small>${resultMark(cell.status, cell.description)}</span>`).join('')}
      </summary>
      <div class="execution-matrix-detail">${facts([['固定验收依据', refText(row.acceptanceRef)], ['固定执行包', refText(row.packetRef)]])}
        ${details ? `<ul class="execution-detail-list">${details}</ul>` : caption('尚未读到执行分支。')}
        ${refDetails('验收版本与摘要', [['验收依据', row.acceptanceRef], ['验收条款', row.criteriaRef], ['执行包', row.packetRef]], key)}</div>
    </details>` };
  });
  matrixRows.sort((a, b) => Number(b.failed) - Number(a.failed) || Number(b.missing) - Number(a.missing));
  const matrix = `<div class="execution-matrix" data-wide="${columns.length <= 4}"${columns.length
    ? ` data-columns style="--execution-columns:${columns.length}"` : ''}>
    <div class="execution-matrix-grid execution-matrix-head"><span>验收项</span>${columns.map(column => `<span><strong>${text(titleFor(column))}</strong>${columnIdentity(column)}</span>`).join('')}</div>
    ${matrixRows.map(row => row.content).join('')}</div>`;
  const notes = scope.workflowPartial || scope.evidence?.partial ? caption('当前只显示已读的分工或检查证据。') : '';
  return section('验收与分工', matrix + notes);
}

function eventFor(branch, type) {
  return list(branch.payload.events).findLast(item => item?.event_type === type && item.disposition === 'applied');
}

function consumptionFor(scope, branch) {
  return list(scope.receipts).find(receipt => receipt.command === 'execution_flow.host.consume' && receipt.status === 'accepted'
    && receipt.operation_id === branch.payload.branch_id && list(receipt.object_refs).some(ref =>
      ref?.project_id === scope.projectId && ref.object_type === BRANCH && ref.object_id === branch.objectRef.object_id));
}

function workflowCaption(scope) {
  if (!scope.current) return caption(scope.workflowPresent ? '这次未能核对这项任务当前版本的执行记录。'
    : '暂未读到这项任务的执行记录。');
  return caption(scope.workflowPartial ? '本次读取可能缺少部分分支或分工表。'
    : '本次查看的是这项任务当前版本的分支和分工表。');
}

function workflowSource(scope) {
  if (!scope.current) return '';
  return `<details class="studio-secondary" data-execution-disclosure="workflow:${disclosureKey(pinKey(scope.taskRef))}"><summary>读取来源</summary>${facts([
    ['任务版本', refText(scope.taskRef)],
    ['账本读取位置', `<code>#${escape(scope.asOf)}</code>`],
  ])}</details>`;
}

function combinationLabel(scope, candidate) {
  return same(scope.lock?.candidateRef, candidate.ref) ? '当前组合已采用' : label(combinationState, candidate.state);
}

function needsTriage(candidate) {
  return candidate.qualification === 'blocked' || candidate.evidence?.state === 'blocked' || list(candidate.issues).some(present);
}

function flowNode(title, detail, tone, control = '') {
  return `<div class="execution-flow-node" data-tone="${tone}">
    ${control || `<strong>${escape(title)}</strong>`}${detail ? `<span>${escape(detail)}</span>` : ''}</div>`;
}

export function renderWorkFlow({ nodes, next, nextAction }) {
  const relations = nodes.map(({ title, detail, tone, control }) =>
    `<li>${flowNode(title, detail, tone, control)}</li>`).join('');
  return `<section class="workface-flow" data-execution-flow="work" aria-labelledby="work-flow-title">
    <div class="execution-flow-next">
      <div><strong data-work-next>${escape(next.title)}</strong><p>${escape(next.reason)}</p></div>${nextAction}
    </div>
    <h2 id="work-flow-title">工作流程</h2>
    <div class="execution-flow-map">
      ${flowNode('本工作', '', 'recorded')}
      <ul class="execution-flow-lanes" aria-label="本工作的关联记录">${relations}</ul>
    </div>
  </section>`;
}

function branchTrack(scope, branch, action) {
  const data = branch.payload;
  const id = data.branch_id;
  const form = formFor(scope, branch);
  const formBranch = form?.payload.branch;
  const goal = formBranch?.branch_id === id && present(formBranch.goal) ? formBranch.goal : '';
  const attempt = attemptFor(scope, branch);
  const ack = eventFor(branch, 'acknowledged');
  const consumed = consumptionFor(scope, branch);
  const start = eventFor(branch, 'running');
  const stage = data.cancel_status === 'unknown' ? '取消结果待核对' : data.cancel_status === 'pending' ? '取消待确认'
    : data.send_status === 'unknown' ? '发送结果待核对' : label(state, data.status);
  const stageTone = ['failed', 'rejected', 'timeout'].includes(data.status) ? 'blocked'
    : ['unknown', 'pending'].includes(data.cancel_status)
      || data.send_status === 'unknown' || ['unknown', 'send_unknown', 'cancel_unknown'].includes(data.status)
      || !Object.hasOwn(state, data.status) ? 'unknown' : 'recorded';
  const send = data.send_status === 'unknown' ? '结果未知' : label(state, data.send_status);
  const attemptText = attempt ? label(state, attempt.status) : data.binding?.attempt_ref ? '绑定版本待核对' : '未见尝试引用';
  const startText = start ? ' · 已见启动' : attempt ? ' · 未见启动回执' : '';
  const title = branchTitle(branch, form);
  const branchName = '查看分支 ' + id + (goal ? ' · ' + goal : '');
  const risk = branch.dispatchState === 'stale' ? versionNote('派发依据已旧') : '';
  return `<details class="execution-branch-lane" data-execution-disclosure="branch:${disclosureKey(branch.objectRef)}">
    <summary><span><strong>${escape(title)}</strong>${goal ? refText(branch.objectRef) : ''}</span>
      <span class="execution-branch-state"><span class="execution-status" data-tone="${stageTone}">${escape(stage)}</span>${risk}</span></summary>
    <ol class="execution-flow-track" aria-label="分支 ${escape(id)} 的执行记录">
    <li>${flowNode('分支范围', '', stageTone,
      link(action, '查看分工范围', 'branch', branch.objectRef, 'execution-flow-link', branchName))}</li>
    <li>${flowNode('派发', send, data.send_status === 'sent' ? 'recorded' : data.send_status === 'failed' ? 'blocked' : 'unknown')}</li>
    <li>${flowNode('接收', (ack ? '已确认接收' : '未见接收回执') + (consumed ? ' · 已见宿主消费' : ''), ack || consumed ? 'recorded' : 'unknown')}</li>
    <li>${flowNode('尝试', attemptText + startText,
      attempt?.status === 'failed' ? 'blocked' : attempt && Object.hasOwn(state, attempt.status)
        && attempt.status !== 'unknown' ? 'recorded' : 'unknown',
      attempt ? link(action, '查看尝试', 'attempt', attempt.objectRef, 'execution-flow-link', '查看尝试 ' + attempt.id) : '')}</li>
  </ol>${form ? '' : caption('固定分工表未随本次读取返回。')}</details>`;
}

function batchFlows(scope, branches, action) {
  const batches = new Map();
  for (const branch of branches) {
    const id = branch.payload.batch_id;
    if (!batches.has(id)) batches.set(id, []);
    batches.get(id).push(branch);
  }
  return `<ul class="execution-flow-lanes" aria-label="已读批次与分支">${[...batches].map(([id, items]) => `<li class="execution-flow-batch">
    ${flowNode('执行批次', items.length + ' 条已读分支 · ' + shortId(id), 'recorded',
      link(action, id.length > 27 ? '执行批次' : '批次 ' + id, 'branches', id, 'execution-flow-link', '查看批次 ' + id))}
    <ul class="execution-flow-routes">${items.map(branch => `<li>${branchTrack(scope, branch, action)}</li>`).join('')}</ul>
  </li>`).join('')}</ul>`;
}

function reviewRecords(scope, candidate) {
  const active = same(scope.activeDelivery?.verification?.candidateRef, candidate.candidateRef) && scope.activeDelivery;
  const delivery = active ? active.operation : scope.task?.delivery;
  const approval = active ? active.approval : scope.task?.approval;
  const snapshotRef = active ? active.snapshotRef : delivery?.snapshotRef;
  const snapshot = exact(snapshotRef, scope.projectId, 'delivery_snapshot') ? snapshotRef : null;
  const matchingApproval = snapshot && approval?.snapshotId === snapshot.object_id
    && exact(approval.objectRef, scope.projectId, 'approval') && Object.hasOwn(approvalState, approval.state);
  return { delivery, snapshot, approval: matchingApproval ? approval : null };
}

function workDecisions(scope, action) {
  const formal = scope.formalCandidate;
  const pending = scope.candidates.filter(item => item.state === 'candidate' && !same(scope.lock?.candidateRef, item.ref));
  const candidate = pending.find(needsTriage) ?? pending[0];
  const decisions = [];
  for (const check of list(scope.evidence?.checks)) {
    if (check.sourceState !== 'current' || !scope.attempts.some(attempt => same(attempt.objectRef, check.attemptRef))) continue;
    const results = list(check.results);
    const failure = results.find(result => result?.status === 'fail' && present(result.id)
      && results.filter(item => item?.id === result.id).length === 1);
    if (!failure) continue;
    const criterion = checkCriterion(scope, check, failure.id);
    decisions.push({
      title: criterion?.criterion || failure.id, detail: '这项验收失败', tone: 'blocked', kind: 'check', ref: check.objectRef,
      actionTitle: '核对失败项', itemId: failure.id,
    });
    break;
  }
  if (formal) {
    const { approval, delivery } = reviewRecords(scope, formal);
    const decision = approval?.state;
    const effect = delivery?.state === 'unknown' || delivery?.effectStatus === 'unknown' ? ' · 交付效果待核对' : '';
    decisions.push({ title: '受管交付候选', detail: label(approvalState, decision, '人审待核对') + effect,
      tone: decision === 'approved' ? 'recorded' : 'unknown', kind: 'review', ref: formal.candidateRef, actionTitle: '查看审阅依据' });
  }
  if (candidate) {
    const blocked = needsTriage(candidate);
    decisions.push({ title: '组合候选', detail: blocked ? '受阻 · 待分诊' : label(qualification, candidate.qualification),
      tone: blocked ? 'blocked' : 'unknown', kind: 'review', ref: candidate.ref, actionTitle: blocked ? '查看组合分诊' : '查看组合候选' });
  }
  return decisions.length ? `<ul class="execution-judgments" aria-label="本工作关联的判断">${decisions.map((item, index) => {
    const control = action?.(item.actionTitle, item.kind, item.ref, index === 0 ? 'btn primary' : 'text-button',
      item.itemId ? item.actionTitle + ' ' + item.itemId : undefined, item.itemId) ?? '';
    return `<li><strong>${text(item.title)}</strong><div class="execution-reading-actions">
      <span class="execution-status" data-tone="${item.tone}">${text(item.detail)}</span>${control}</div></li>`;
  }).join('')}</ul>` : '';
}

export function renderFormalTask({ scope, action }) {
  if (!scope.taskRef) return section('正式任务', caption('当前读取未能核对工作的正式任务绑定。'));
  const { taskRef, task, binding, work, branches } = scope;
  const selectedPlan = scope.plans.find(item => item.id === task?.selectedPlan);
  const fixedBasis = binding.basisRef ?? work.basisRef;
  const basisLabel = binding.basisRef ? '绑定时记录的项目需求' : '建立工作时的项目需求';
  const basisChanged = exact(fixedBasis, scope.projectId, 'business_requirement') && scope.basisRef && !same(fixedBasis, scope.basisRef);
  const basisNote = basisChanged ? `<p class="execution-basis-risk">${versionNote('项目依据已更新')}
    <span>${basisLabel} ${refText(fixedBasis)}</span><span>项目现行 ${refText(scope.basisRef)}</span></p>` : '';
  const requirements = refDetails('固定依据与绑定', [
    ['正式任务', taskRef], ['工作绑定', binding.ref], [basisLabel, fixedBasis], ['项目现行需求', basisChanged ? scope.basisRef : null], ['业务模块', work.moduleRef],
    ...scope.requirements.map(item => ['正式需求 · ' + item.title, item.objectRef]),
    ['已记录的方案', selectedPlan?.objectRef],
  ]);
  const decision = workDecisions(scope, action);
  const taskView = `<div class="execution-formal-lead"><div class="execution-root-meta">${pill(label(phase, task?.phase ?? binding.phase))}</div>
    ${decision}${basisNote}<div class="execution-reading-actions">
    ${scope.attempts.length > 1 ? link(action, '比较执行尝试', 'comparison', null, 'btn studio-document-compare-action') : ''}
    ${link(action, '查看受管任务', 'native-task', taskRef, 'text-button')}</div>${requirements}</div>`;
  const empty = scope.current && !branches.length ? caption('这次没有读到执行批次。') : '';
  const collaboration = `<div data-execution-flow="formal">${workflowCaption(scope)}
    <div class="execution-flow-map">
      ${flowNode('正式任务', '', 'recorded')}
      ${branches.length ? batchFlows(scope, branches, action) : empty}
    </div>${workflowSource(scope)}</div>`;
  return taskView
    + acceptanceMatrix(scope, action)
    + section('执行与分支', collaboration, scope.current || scope.attempts.length
    ? link(action, '查看分支与尝试', 'branches') : link(action, '重新读取', 'refresh'))
    + (task?.phase === 'draft' && scope.current && !branches.length && !scope.forms.length
      ? section('接下来', caption('确认执行范围与验收后，由受信入口冻结分工。')) : '');
}

function formDetails(form, scope) {
  const { payload, objectRef, sourceState } = form;
  const branch = payload.branch ?? {};
  const contract = payload.execution_contract ?? {};
  const packet = contract.packet_scope ?? {};
  return `<details class="studio-secondary" data-execution-disclosure="fixed-form:${disclosureKey(pinKey(objectRef))}"><summary>固定分工依据</summary>
    ${facts([
      ['来源状态', sourceState === 'current' ? '当前' : sourceState === 'stale' ? versionNote('表单依据已旧') : placeholder],
      ...(scope ? branchQualificationFacts(scope, null, form).map(([title, value]) => [title, text(value)]) : []),
      ['职责范围', ordered(list(branch.in_scope).map(text))], ['范围之外', ordered(list(branch.out_of_scope).map(text))],
      ['允许读取路径', ordered(list(packet.read_paths).map(text))], ['允许写入路径', ordered(list(packet.write_paths).map(text))],
      ['要求的隔离级别', label(sandbox, packet.required_sandbox_level)], ['实际隔离资格', placeholder],
      ['停止条件', ordered(list(contract.stop_conditions).map(item => text(item?.condition)))],
      ['固定验收项', ordered(list(payload.requirement_mapping).flatMap(item => list(item?.acceptance_item_ids)).map(text))],
    ])}${refDetails('版本与摘要', [
      ['表单', objectRef], ['执行包', payload.design_packet_ref], ['基线', payload.baseline_ref],
      ['验收依据', payload.acceptance_ref], ['执行根', contract.execution_root_ref], ['预算', contract.budget_ref],
      ...list(payload.module_refs).map(ref => ['模块依据', ref]),
    ])}</details>`;
}

function attemptDetails(scope, attempt, action) {
  const branch = branchFor(scope, attempt);
  const plan = scope.plans.find(item => item.id === attempt.plan);
  const verification = same(scope.formalCandidate?.attemptRef, attempt.objectRef) ? scope.formalCandidate : null;
  const manifests = list(scope.evidence?.candidates).filter(item => same(item.attemptRef, attempt.objectRef));
  const checks = checksFor(scope, attempt);
  return facts([
    ['尝试状态', pill(label(state, attempt.status), attempt.status === 'completed')],
    ['受管核验', pill(label(state, attempt.check), attempt.check === 'passed')],
    ['精确绑定的分支', refText(branch?.objectRef)],
    ['已记录的原生子会话', text(attempt.childSessionId)],
    ['固定方案', text(plan?.title)],
    ['实际耗用', '未知'],
  ]) + (manifests.length ? `<h3>实际产出</h3><ul class="execution-detail-list">${manifests.map(item => `<li>
    <strong>${refText(item.objectRef)}</strong><div>${item.sourceState === 'stale' ? caption('来源版本已变化。') : ''}
    ${refDetails('候选与变更清单', [['候选', item.objectRef], ['变更清单', item.changeManifestRef]])}${artifactList(item.artifactRefs, item.objectRef)}
    ${link(action, '查看候选', 'review', item.objectRef, 'text-button', `查看候选 ${refIdentity(item.objectRef)}`)}</div></li>`).join('')}</ul>` : '')
  + (checks.length ? `<h3>独立执行检查</h3><ul class="execution-detail-list">${checks.map(check => `<li><strong>${refText(check.objectRef)}</strong>
    <div>${resultMark(check.verdict)} ${checkButton(action, check)}</div></li>`).join('')}</ul>` : '') + refDetails('尝试与检查来源', [
    ['尝试', attempt.objectRef], ['固定方案来源', plan?.objectRef], ['整合输入清单', attempt.integrationInputsRef],
    ['候选清单', verification?.candidateRef],
    ...list(verification?.verificationRefs).map(ref => ['独立检查', ref]),
  ]);
}

function branchDetails(scope, branch, action) {
  const data = branch.payload;
  const form = formFor(scope, branch);
  const attempt = attemptFor(scope, branch);
  const ack = eventFor(branch, 'acknowledged');
  const consumed = consumptionFor(scope, branch);
  const start = eventFor(branch, 'running');
  const receipts = list(data.events).filter(event => present(event?.event_id));
  const eventText = (event, fallback) => event ? `<code>${escape(event.event_id)}</code> · ${text(event.observed_at)}` : fallback;
  const effects = facts([
    ['分支状态', pill(label(state, data.status))], ['发送状态', pill(label(state, data.send_status))],
    ['宿主 ACK', eventText(ack, '当前范围未见 ACK')], ['执行启动', eventText(start, '当前范围未见启动事件')],
    ['宿主消费', consumed ? `<code>${text(consumed.command_id)}</code> · ${text(consumed.committed_at)}` : '当前范围未见消费回执'],
    ['取消状态', label(state, data.cancel_status)], ['派发依据', branch.dispatchState === 'current' ? '当前'
      : branch.dispatchState === 'stale' ? '已旧' : placeholder],
    ['负责人', text(data.owner_principal)], ['目标会话', text(data.binding?.session_id)],
    ['宿主 / Provider', `${text(data.binding?.host_id)} / ${text(data.binding?.provider_id)}`],
    ['执行来源代次', text(data.binding?.attempt_epoch)],
  ]);
  const qualification = branchQualificationFacts(scope, branch, form);
  const canProceed = dispatchTemplate(scope, 'send', branch) || dispatchTemplate(scope, 'reconcile', branch);
  const timeline = receipts.length ? `<ol class="execution-receipts">${receipts.map(event => `<li>
    <strong>${label(state, event.event_type)}</strong> · ${eventText(event, placeholder)}
    ${event.disposition === 'late_ignored' ? pill('迟到事件，已忽略') : ''}</li>`).join('')}</ol>`
    : caption('当前读取范围未返回分支事件。');
  const goal = form?.payload.branch?.branch_id === data.branch_id ? form.payload.branch.goal : null;
  const risk = branch.dispatchState === 'stale' ? versionNote('派发依据已旧') : '';
  return section(present(goal) ? goal : '分支与执行范围', `<div class="execution-root-meta">${refText(branch.objectRef)}${risk}</div>
    ${qualification.length ? facts(qualification.map(([title, value]) => [title, text(value)])) : ''}
    ${canProceed ? link(action, '去受管任务办理这条分支', 'native-task', scope.taskRef) : ''}
    ${effects}
    ${refDetails('分支与绑定来源', [
      ['分支', branch.objectRef], ['批次', data.batch_ref], ['表单', data.task_form_ref], ['尝试意图', data.attempt_intent_ref],
      ['已绑定尝试', data.binding?.attempt_ref], ['受管根', data.binding?.execution_root_ref],
    ])}${form ? formDetails(form) : caption('当前范围未返回精确匹配的固定分支表单。')}`)
    + section('尝试', attempt
      ? `<div class="execution-root-meta">${refText(attempt.objectRef)}</div>${attemptDetails(scope, attempt, action)}`
      : caption('当前范围未返回与该分支绑定版本完全匹配的尝试。'),
    attempt ? link(action, '打开尝试', 'attempt', attempt.objectRef) : '')
    + section('原分支事件', timeline);
}

export function renderExecutionBranches({ scope, action, branchRef, attemptRef, batchId }) {
  const chooseBranch = branchRef && scope.branches.find(branch => same(branch.objectRef, branchRef)
    && (batchId == null || branch.payload.batch_id === batchId));
  const chooseAttempt = attemptRef && scope.attempts.find(attempt => same(attempt.objectRef, attemptRef)
    && (!branchRef || (chooseBranch && attemptFor(scope, chooseBranch) === attempt))
    && (batchId == null || branchFor(scope, attempt)?.payload.batch_id === batchId));
  if (attemptRef) return chooseAttempt ? section(attemptTitle(scope, chooseAttempt),
    `<div class="execution-root-meta">${refText(chooseAttempt.objectRef)}</div>${attemptDetails(scope, chooseAttempt, action)}`)
    : section('尝试', caption('当前范围无法核对所选尝试版本。'));
  if (branchRef) return chooseBranch ? workflowCaption(scope) + branchDetails(scope, chooseBranch, action) + workflowSource(scope)
    : section('分支', caption('当前范围无法核对所选分支版本。'), link(action, '重新读取', 'refresh'));
  const selected = scope.branches.filter(item => batchId == null || batchId === item.payload.batch_id);
  const standalone = batchId == null ? scope.attempts.filter(attempt => !branchFor(scope, attempt)) : [];
  const branchRows = selected.length ? batchId == null ? batchFlows(scope, selected, action)
    : `<ul class="execution-flow-routes">${selected.map(branch => `<li>${branchTrack(scope, branch, action)}</li>`).join('')}</ul>`
    : scope.current ? caption(batchId == null ? '这次没有读到分支记录。' : '这次没有读到该批次的分支记录。') : '';
  const formRows = batchId == null ? scope.forms.filter(form => !scope.branches.some(branch => formFor(scope, branch) === form)) : [];
  const formatAttempt = identityLabels(standalone.map(attempt => attempt.objectRef));
  const attemptRows = standalone.map(attempt => `<li><div class="studio-fact-copy"><strong>${text(attemptTitle(scope, attempt))}</strong>
    ${refText(attempt.objectRef, formatAttempt)}
    <div class="studio-fact-meta">${pill(label(state, attempt.status))} ${pill(label(state, attempt.check))}</div></div>
    <div class="studio-row-actions">${link(action, '查看尝试', 'attempt', attempt.objectRef)}</div></li>`);
  return section(batchId == null ? '分支' : '批次 ' + shortId(batchId), workflowCaption(scope) + branchRows + workflowSource(scope),
    link(action, '重新读取', 'refresh'))
    + (formRows.length ? section('其他已读固定表单', formRows.map(form => formDetails(form, scope)).join('')) : '')
    + (attemptRows.length ? section('未关联到当前分支版本的尝试',
      `<ul class="studio-fact-list">${attemptRows.join('')}</ul>`
      + (scope.attemptsPartial ? caption('尝试来源只显示部分记录。') : '')) : '');
}

export function renderExecutionResults({ scope, action }) {
  if (!scope.taskRef) return '';
  const moduleName = qualifiedModuleNames(scope);
  const adopted = scope.candidates.find(item => same(scope.lock?.candidateRef, item.ref));
  const pending = scope.candidates.filter(item => item !== adopted && item.state === 'candidate');
  const historical = scope.candidates.filter(item => item !== adopted && item.state === 'historical_adoption');
  const recheck = scope.candidates.filter(item => item !== adopted &&
    item.state !== 'candidate' && item.state !== 'historical_adoption');
  const covered = scope.combination?.coverage?.truncated;
  const produced = list(scope.evidence?.candidates).filter(item => !same(item.objectRef, scope.formalCandidate?.candidateRef));
  const refs = [...scope.candidates.map(item => item.ref), ...produced.map(item => item.objectRef)];
  if (scope.formalCandidate) refs.push(scope.formalCandidate.candidateRef);
  const format = identityLabels(refs);
  const row = (ref, labelText, summary = '', detail = '') => {
    const version = refText(ref, format);
    return `<li class="execution-result-row">
      <div class="execution-result-copy">${summary ? `<strong>${escape(summary)}</strong><div>${version}</div>` : `<strong>${version}</strong>`}${detail}</div>
      ${link(action, labelText, 'review', ref, 'text-button execution-result-action', `${labelText} ${refIdentity(ref)}`)}
    </li>`;
  };
  const group = (title, rows, isCurrent = false) => rows.length ? `<section class="execution-result-group"${isCurrent ? ' data-current' : ''}>
    <h3>${title}</h3><ul class="execution-result-list">${rows.join('')}</ul></section>` : '';
  const summary = item => {
    const characters = Array.from(String(item.reason ?? '').replace(/\s+/gu, ' ').trim());
    return characters.length > 84 ? characters.slice(0, 84).join('') + '…' : characters.join('');
  };
  const packages = item => {
    const entries = Object.entries(item.packages ?? {}).filter(([, pin]) => exact(pin, scope.projectId, 'project_module_package'));
    const labels = entries.slice(0, 2).map(([moduleId, pin]) => {
      const version = list(scope.combination?.packages).find(pkg => same(pkg.ref, pin))?.version;
      return moduleName(moduleId) + (present(version) ? ' ' + version : '');
    });
    return labels.length ? caption(labels.join('、') + (entries.length > labels.length ? `等 ${entries.length} 个模块` : '')) : '';
  };
  const qualificationDetails = item => {
    if (needsTriage(item)) {
      const issue = list(item.issues).find(present);
      const reason = item.evidence?.state === 'blocked' && present(item.evidence.reason)
        ? label(integrationReason, item.evidence.reason, item.evidence.reason) : null;
      return `<p class="execution-candidate-qualification"><span class="kw-inline-state" data-tone="blocked">此候选暂不能采用</span>
        ${issue || reason ? `<span>${text(issue || reason)}</span>` : '<span>核对候选的联验或兼容性阻断项。</span>'}</p>`;
    }
    return caption(item.qualification === 'ready' ? '独立联验已达 · 待人审' : label(qualification, item.qualification));
  };
  const current = adopted ? group('当前采用', [
    row(adopted.ref, '查看采用依据', summary(adopted), packages(adopted) +
      `<p class="studio-caption">项目锁 ${refText(scope.lock.ref)}</p>`),
  ], true) : '';
  const review = group('待评组合', pending.map(item => row(item.ref, '审阅候选', summary(item),
    packages(item) + qualificationDetails(item))));
  const needsRecheck = group('需复核的组合', recheck.map(item => row(item.ref, '查看复核依据', summary(item),
    packages(item) + versionNote(combinationLabel(scope, item)))));
  const history = group('历史采用', historical.map(item => row(item.ref, '查看历史采用', summary(item), packages(item))));
  const delivery = scope.formalCandidate ? group('受管交付候选', [row(scope.formalCandidate.candidateRef, '查看交付依据')]) : '';
  const outcomes = group('执行产出', produced.map(item => row(item.objectRef, '查看执行产出', '',
    caption(item.sourceState === 'stale' ? '产出依据版本已变化' : '已登记候选，查看固定产出与尝试'))));
  const externalLock = scope.lock && !adopted ? group('项目当前采用', [`<li class="execution-result-row">
    <div class="execution-result-copy">
      <strong>${refText(scope.lock.candidateRef)}</strong>
      <p class="studio-caption">项目锁 ${refText(scope.lock.ref)}。本工作当前可读的候选未包含此组合。</p>
    </div>${link(action, '查看当前项目锁', 'record', scope.lock.ref)}
  </li>`], true) : '';
  const related = current + review + needsRecheck + history + delivery + outcomes;
  return section('候选与审阅', externalLock + related + (covered ? caption('当前只显示部分组合候选与来源。') : '') +
    (related ? '' : caption('当前读取未返回与本工作版本关联的候选记录。')), scope.attempts.length > 1
    ? link(action, '比较执行尝试', 'comparison', null, 'btn studio-document-compare-action') : '');
}

export function candidateReviewTitle(scope, candidateRef) {
  const item = scope.candidates.find(candidate => same(candidate.ref, candidateRef));
  if (item && same(scope.lock?.candidateRef, item.ref)) return '当前组合采用';
  if (same(scope.formalCandidate?.candidateRef, candidateRef)) return '受管交付依据';
  if (list(scope.evidence?.candidates).some(item => same(item.objectRef, candidateRef))) return '执行产出';
  return '审阅候选';
}

function comparisonResults(scope, entries, action, comparable) {
  const rows = new Map();
  const formatAttempt = identityLabels(entries.map(item => item.attempt.objectRef));
  const attemptLabels = entries.map(item => `<strong>${text(attemptTitle(scope, item.attempt))}</strong>${refText(item.attempt.objectRef, formatAttempt)}`);
  const checked = entries.map(item => checksFor(scope, item.attempt).filter(check =>
    same(check.baselineRef, item.baseline) && same(check.acceptanceRef, item.acceptance) && same(check.packetRef, item.packet)));
  for (const reports of checked) {
    for (const check of reports) {
      for (const result of list(check.results).filter(item => present(item?.id))) {
        const key = JSON.stringify([pinKey(check.acceptanceRef), pinKey(check.packetRef), result.id]);
        rows.set(key, { check, item: result.id });
      }
    }
  }
  const content = [...rows.entries()].map(([key, { item, check }]) => {
    const criterion = checkCriterion(scope, check, item);
    const matches = checked.map(reports => checkAtItem(reports.filter(report =>
      same(report.acceptanceRef, check.acceptanceRef) && same(report.packetRef, check.packetRef)), item));
    const presentResults = matches.filter(group => group.length === 1).map(([group]) => group.result);
    const different = comparable && presentResults.length > 1 && presentResults.some(result =>
      result.status !== presentResults[0].status || !Object.is(result.observed, presentResults[0].observed));
    const marked = matches.map(group => group.length === 1 ? resultMark(group[0].result.status)
      : resultMark(null, group.length ? `${group.length} 份回执` : '未取到该项证据'));
    return { different, content: `<details class="execution-matrix-line" data-execution-disclosure="comparison:${escape(key)}"${different ? ' data-attention="difference"' : ''}>
      <summary class="execution-matrix-grid"><span class="execution-matrix-item"><code>${text(item)}</code>
        <strong>${present(criterion?.criterion) ? text(criterion.criterion) : ''}</strong>${different ? '<span>结果有差异</span>' : ''}</span>
        ${marked.map((mark, index) => `<span class="execution-matrix-cell"><small>${attemptLabels[index]}</small>${mark}</span>`).join('')}
      </summary><div class="execution-matrix-detail"><ul class="execution-detail-list">${matches.map((group, index) =>
        `<li><div>${attemptLabels[index]}</div><div>${group.length ? group.map(({ check: evidence, result }) =>
          `<div>${resultMark(result.status)}${observedPair(result)}${checkButton(action, evidence, '查看检查证据', result.id)}</div>`).join('')
          : marked[index]}</div></li>`).join('')}</ul></div></details>` };
  });
  content.sort((a, b) => Number(b.different) - Number(a.different));
  return rows.size ? `<div class="execution-matrix" data-wide="true" data-columns style="--execution-columns:${entries.length}">
    <div class="execution-matrix-grid execution-matrix-head"><span>验收项</span>${attemptLabels.map(label => `<span>${label}</span>`).join('')}</div>
    ${content.map(row => row.content).join('')}</div>` : caption('逐验收项结果、实际环境与耗用待读取。');
}

function persistedComparisons(scope, entries, action) {
  const selected = item => entries.some(({ attempt }) => same(attempt.objectRef, item.attemptRef));
  const comparisons = list(scope.evidence?.comparisons).filter(item => entries.filter(({ attempt }) =>
    list(item.candidates).some(candidate => same(candidate.attemptRef, attempt.objectRef))).length > 1);
  return comparisons.length ? section('已登记的正式比较', comparisons.map(comparison => {
    const candidates = list(comparison.candidates).filter(selected);
    const diffs = list(comparison.differences).filter(item => candidates.some(candidate => same(candidate.candidateRef, item.left))
      && candidates.some(candidate => same(candidate.candidateRef, item.right)));
    const details = candidates.map(item => {
      const check = list(scope.evidence?.checks).find(check => same(check.objectRef, item.checkerReceiptRef)
        && same(check.attemptRef, item.attemptRef));
      return `<li><strong>${refText(item.candidateRef)}</strong><div>${item.comparable === true ? '已登记为可比' : '有不可比条件'}
        ${ordered(list(item.incomparableReasons).filter(present).map(text))}${check ? checkButton(action, check) : ''}</div></li>`;
    });
    const changes = diffs.map(item => [item.comparable === true ? '可比组合' : '不可比组合',
      `${refText(item.left)} / ${refText(item.right)}${list(item.differentFields).length ? ordered(list(item.differentFields).map(text)) : ''}`]);
    return `<details class="execution-check-line" data-execution-disclosure="recorded-comparison:${disclosureKey(comparison.objectRef)}">
      <summary><span><strong>${refText(comparison.objectRef)}</strong></span><span>${comparison.sourceState === 'current' ? '已登记' : '历史依据'}</span></summary>
      <div class="execution-check-detail">${comparison.partial ? caption('所列为当前可读范围。') : ''}
        ${comparison.ranking === 'not_performed' ? caption('记录包含可比性与差异。') : ''}${facts(changes)}
        <ul class="execution-detail-list">${details.join('')}</ul>${refDetails('比较版本与摘要', [['正式比较', comparison.objectRef]])}</div></details>`;
  }).join('')) : '';
}

export function renderCandidateComparison({ scope, action, selectedRefs }) {
  if (!scope.attempts.length) return section('比较范围', caption('当前范围未返回可核对版本的尝试。'));
  const selected = selectedRefs === undefined ? scope.attempts.slice(0, 2)
    : [...new Set(list(selectedRefs).map(ref => scope.attempts.find(attempt => same(attempt.objectRef, ref))).filter(Boolean))].slice(0, 3);
  const formatAttempt = identityLabels(scope.attempts.map(item => item.objectRef));
  const controls = scope.attempts.map(attempt => {
    const attached = selected.includes(attempt);
    if (!attached && selected.length === 3) return '';
    const operation = attached ? '取消对照' : '加入对照';
    const name = attemptTitle(scope, attempt);
    const control = link(action, operation + ' ' + name,
      'toggle-comparison', attempt.objectRef, 'btn studio-document-compare-action',
      operation + ' ' + name + ' · ' + refIdentity(attempt.objectRef));
    return control ? `<span class="execution-compare-choice">${control}${refText(attempt.objectRef, formatAttempt)}</span>` : '';
  }).join('');
  const selectionNote = selected.length < 2 ? '选择至少两条尝试进行对照。'
    : selected.length === 3 ? '已选三条。取消一条后可换选。'
      : scope.attempts.length > selected.length ? '可再选择一条尝试。' : '';
  const selection = section('选择尝试', (selectionNote ? caption(selectionNote) : '')
    + (controls ? `<div class="studio-panel-actions">${controls}</div>` : ''));
  if (!selected.length) return selection;
  const entries = selected.map(attempt => {
    const branch = branchFor(scope, attempt);
    const form = branch && formFor(scope, branch);
    const checks = checksFor(scope, attempt);
    const basis = checks[0];
    const oneBasis = basis && checks.every(check => same(check.baselineRef, basis.baselineRef)
      && same(check.acceptanceRef, basis.acceptanceRef) && same(check.packetRef, basis.packetRef)) ? basis : null;
    return { attempt, form, branch, baseline: form?.payload.baseline_ref ?? branch?.payload.baseline_ref ?? oneBasis?.baselineRef,
      acceptance: form?.payload.acceptance_ref ?? branch?.payload.acceptance_ref ?? oneBasis?.acceptanceRef,
      packet: form?.payload.design_packet_ref ?? oneBasis?.packetRef };
  });
  const coverage = scope.attemptsPartial || scope.evidence?.partial ? caption('当前只显示已读的尝试与检查证据。') : '';
  const common = entries.length > 1 && entries.every(item => same(item.baseline, entries[0].baseline)
    && same(item.acceptance, entries[0].acceptance));
  const comparable = common && entries.every(item => same(item.packet, entries[0].packet));
  const basis = entries.length > 1 ? `<div class="execution-compare-basis" data-tone="${comparable ? 'good' : 'stale'}"><strong>${common
    ? '已读尝试的执行基线及验收依据版本一致。' : '共同基线或验收依据待核对。'}</strong>${common && !comparable ? caption('执行包亦需核对。') : ''}</div>` : '';
  const comparison = entries.map(item => {
    const { attempt, form, branch } = item;
    const plan = scope.plans.find(item => item.id === attempt.plan);
    const conditions = list(form?.payload.requirement_mapping).flatMap(entry => {
      const requirement = scope.requirements.find(item => same(item.objectRef, entry?.requirement_ref));
      return list(entry?.acceptance_item_ids).map(id => {
        const criterion = list(requirement?.acceptanceItems).find(item => item?.item_id === id)?.criterion;
        return present(criterion) ? `${text(id)} · ${text(criterion)}` : text(id);
      });
    });
    return `<article class="studio-version-field execution-record">
    <h3>${text(attemptTitle(scope, attempt))}</h3>${refText(attempt.objectRef, formatAttempt)}
    ${facts([
      ['执行状态', pill(label(state, attempt.status))], ['受管核验', pill(label(state, attempt.check), attempt.check === 'passed')],
      ['固定策略', text(plan?.title ?? form?.payload.execution_contract?.strategy_id)], ['所属分支', branch ? refText(branch.objectRef) : placeholder],
      ['执行基线', refText(item.baseline)], ['验收依据', refText(item.acceptance)], ['执行包', refText(item.packet)],
      ['固定验收项', ordered([...new Set(conditions)])],
      ['要求的隔离级别', label(sandbox, form?.payload.execution_contract?.packet_scope?.required_sandbox_level)],
      ['整合输入', refText(attempt.integrationInputsRef)],
    ])}${link(action, '查看尝试依据', 'attempt', attempt.objectRef)}</article>`;
  });
  return selection + section('逐项对照', basis + coverage + comparisonResults(scope, entries, action, comparable))
    + section('尝试与固定依据', `<div class="execution-comparison">${comparison.join('')}</div>`)
    + persistedComparisons(scope, entries, action);
}

export function qualifiedModuleNames({ modules, projectId }, { showDefinitionVersion = false } = {}) {
  const byId = new Map(list(modules).filter(module => present(module?.id)).map(module => [module.id, module]));
  const groups = new Map();
  const names = new Map();
  const name = item => present(item?.name) ? item.name : present(item?.title) ? item.title : null;
  for (const module of byId.values()) {
    const title = name(module);
    if (!title) continue;
    const group = groups.get(title) ?? [];
    group.push(module);
    groups.set(title, group);
  }
  for (const [title, group] of groups) {
    if (group.length === 1) {
      const [module] = group;
      const parentName = showDefinitionVersion && name(byId.get(module.parentId));
      names.set(module.id, parentName ? `${parentName} / ${title}` : title);
      continue;
    }
    const paths = group.map(module => {
      const path = modulePath(module, byId);
      const unverified = path[0].parentId !== null || path.some(item => item.unavailable || !name(item));
      if (unverified) return { module, path: `${title} · 上级待核对 · ID ${module.id}` };
      return { module, path: path.length > 1 ? path.map(name).join(' / ') : `项目顶层 / ${title}`, verifiedPath: true };
    });
    const versioned = paths.map(({ module, path, verifiedPath }) => {
      const ref = module.semanticRef ?? module.ref;
      const hasVersion = exact(ref, projectId, 'business_module') && ref.object_id === module.id;
      const showVersion = (verifiedPath && showDefinitionVersion) || paths.some(other => other.module !== module && other.path === path);
      return { id: module.id, label: showVersion && hasVersion
        ? `${path} · 模块说明 ${ref.revision_id}` : path };
    });
    for (const { id, label } of versioned) {
      names.set(id, versioned.some(other => other.id !== id && other.label === label) ? `${label} · ID ${id}` : label);
    }
  }
  return id => names.get(id) ?? `${byId.has(id) ? '模块名称待核对' : '模块暂不可读'} · ID ${id}`;
}

function combinationReview({ scope, candidate, action }) {
  const { lock, combination, projectId } = scope;
  const moduleName = qualifiedModuleNames(scope);
  const current = same(lock?.candidateRef, candidate.ref);
  const historical = candidate.state === 'historical_adoption';
  const packages = Object.entries(candidate.packages ?? {}).filter(([, ref]) => exact(ref, projectId, 'project_module_package'));
  const uncovered = list(candidate.coverage?.uncovered);
  const decision = current && exact(lock.decisionRef, projectId, 'project_combination_decision') ? lock.decisionRef : null;
  const stale = list(candidate.staleRefs);
  const heading = `<div class="studio-fact-meta">${pill(combinationLabel(scope, candidate), current)} ${refText(candidate.ref)}</div>`;
  const packageRows = packages.map(([module, ref]) => {
    const prior = lock?.packages?.[module];
    const delta = same(prior, ref) ? '沿用当前包' : exact(prior, projectId) ? '替换当前包' : '当前锁未列此包';
    const lineage = list(combination?.packages).find(item => same(item.ref, ref))?.integrationLineage;
    const parents = list(lineage?.parentPackageRefs);
    const integrated = parents.length === 2 && !same(parents[0], parents[1]) &&
      parents.every(pin => exact(pin, projectId, 'project_module_package')) &&
      exact(lineage.attemptRef, projectId, 'attempt') &&
      exact(lineage.inputManifestRef, projectId, 'execution_flow_integration_inputs');
    const parentsView = integrated ? refDetails('整合来源', [
      ...parents.map(pin => ['父包', pin]), ['生产尝试', lineage.attemptRef], ['固定输入', lineage.inputManifestRef],
    ]) : '';
    return [moduleName(module), `${refText(ref)} · ${delta}${parentsView}
      ${link(action, '读取模块包', 'record', ref)}`];
  });
  const review = section('候选范围与差异', heading + (candidate.reason ? caption(candidate.reason) : '')
    + facts([
      ['候选固定的项目锁', candidate.baseLockRef === null ? '当时没有项目锁' : refText(candidate.baseLockRef)],
      ['当前项目锁', refText(lock?.ref)], ['项目需求', refText(candidate.requirementsRef)],
      ['未覆盖模块', Array.isArray(candidate.coverage?.uncovered) && !uncovered.length
        ? '当前候选覆盖中未列缺项' : ordered(uncovered.map(id => text(moduleName(id))))],
      ...packageRows,
    ]) + refDetails('审阅依据版本与摘要', [
      ['候选', candidate.ref], ['项目需求', candidate.requirementsRef], ['候选固定的项目锁', candidate.baseLockRef],
      ['当前项目锁', lock?.ref], ...packages.map(([module, ref]) => [moduleName(module), ref]),
    ]));
  const evidence = candidate.evidence;
  const issues = list(candidate.issues).filter(present);
  const reason = present(evidence?.reason) ? label(integrationReason, evidence.reason, evidence.reason) : null;
  const checked = evidence?.state === 'ready' && exact(evidence.checkerRef, projectId, CHECKER_RECEIPT) ? evidence.checkerRef : null;
  const submitted = exact(candidate.checkerRef, projectId, CHECKER_RECEIPT) && !same(candidate.checkerRef, checked) ? candidate.checkerRef : null;
  const receipt = list(scope.evidence?.checks).find(check => same(check.objectRef, checked ?? submitted));
  const failure = list(receipt?.results).some(item => item?.status === 'fail');
  const registrations = list(receipt?.inputs).filter(input => exact(input?.registrationRef, projectId, 'artifact'));
  const inputComparison = receipt && packages.length ? `<dl class="execution-input-comparison">
    <div><dt>候选选择的模块包</dt><dd>${ordered(packages.map(([moduleId, pin]) => {
      const registration = list(combination?.packages).find(pkg => same(pkg.ref, pin))?.artifactRef;
      return `${text(moduleName(moduleId))} · ${refText(pin)}${exact(registration, projectId, 'artifact')
        ? `<small>制品 ${refText(registration)}</small>` : ''}`;
    }))}</dd></div>
    <div><dt>回执固定的实际输入</dt><dd>${registrations.length ? ordered(registrations.map(input =>
      `${refText(input.registrationRef)}${present(input.relativePath) ? `<small>${text(input.relativePath)}</small>` : ''}`))
    : '当前范围未返回实际制品登记'}</dd></div></dl>` : '';
  // The candidate's work binding describes the integration context, not responsibility for any check.
  const triage = needsTriage(candidate) ? [['责任工作', '待分诊。缺少检查项与责任工作的可信关联。']] : [];
  const check = section('联验证据与分诊', `<div class="studio-fact-meta">${pill(label(qualification, candidate.qualification))}
    ${stale.length ? versionNote('部分依据已旧') : ''}</div>
    ${facts([
      ...(issues.length ? [['组合兼容性阻断', ordered(issues.map(text))]] : []),
      ['独立联验资格', text(label(integrationEvidence, evidence?.state)) + (reason ? caption(reason) : '')],
      ...(receipt ? [] : [['逐项检查', '当前连接未提供逐项检查。']]),
      ...triage,
      ...(present(evidence?.checkerPrincipal) ? [['联验检查者', text(evidence.checkerPrincipal)]] : []),
      ...(present(candidate.policy?.version) ? [['规则版本', text(candidate.policy.version)]] : []),
    ])}${receipt ? `<div class="execution-linked-check"><h3>${checked ? '已核对的逐项检查' : '候选引用的逐项检查'}</h3>
      ${checkResults(scope, receipt, action, { focusFailure: true, compact: true })}${inputComparison}</div>` : ''}${refDetails('联验与变化来源', [
      ['已核对的联验回执', checked], ['候选引用的联验回执', submitted], ['检查输入', evidence?.inputManifestRef],
      ...stale.map(ref => ['已变化的依据', ref]),
    ])}`, receipt ? checkButton(action, receipt) : link(action, '读取候选记录', 'record', candidate.ref));
  const adoption = section('决定、采用与实际效果', facts([
    ['受信审阅入口', text(combination?.capabilities?.adopt?.reason)],
    ['采用决定', decision ? refText(decision) : '当前范围未提供决定回执'],
    ['项目采用', historical && !current ? '历史采用，当前锁已变化' : combinationLabel(scope, candidate)],
    ['Git 合并效果', '当前范围未提供效果回执'],
    ['部署效果', current && lock.deployment?.state === 'unrequested' ? '尚未请求部署' : '当前范围未提供效果回执'],
  ]) + refDetails('采用回执', [['当前采用锁', current ? lock.ref : null], ['采用决定', decision]]),
  decision ? link(action, '读取采用决定', 'record', decision) : link(action, '查看项目组合', 'combination'));
  const trial = candidate.state === 'candidate' || current ? section('试选比较', caption('查看另一份可读模块包及它影响的组合证据。'),
    link(action, '试选另一份组合', 'trial', candidate.ref, 'btn studio-document-compare-action')) : '';
  return (failure ? check + review : review + check) + adoption + trial;
}

function formalReview(scope, candidate, action) {
  const { delivery, snapshot, approval } = reviewRecords(scope, candidate);
  const operation = snapshot && exact(delivery?.objectRef, scope.projectId, 'delivery')
    && delivery.operationId === delivery.objectRef.object_id ? delivery.objectRef : null;
  const observedDelivery = operation && scope.task?.terminalOutcome === 'delivered' && delivery.state === 'applied';
  const effect = observedDelivery || (operation && delivery.effectStatus === 'applied' && delivery.observationStatus === 'confirmed_applied')
    ? '已观察到账本交付效果'
    : operation && delivery.effectStatus === 'absent_final' && delivery.observationStatus === 'confirmed_absent'
      ? '已确认未产生效果'
      : operation && ['unknown', 'absent_pending'].includes(delivery.effectStatus) && delivery.observationStatus === 'unknown'
        ? '效果待核对' : '当前范围未提供效果回执';
  const artifacts = observedDelivery ? list(delivery.artifacts).filter(item => /^[0-9a-f]{64}$/.test(item?.sha256)
    && byteCount(item?.size_bytes)) : [];
  const artifactDetails = artifacts.length ? `<details class="studio-secondary" data-execution-disclosure="delivery-bytes:${disclosureKey(pinKey(operation),
    artifacts.map(item => item.sha256))}"><summary>交付制品摘要</summary>${facts(
    artifacts.map(item => ['制品', `${byteCount(item.size_bytes)} 字节 · SHA-256 <code>${escape(item.sha256)}</code>`]),
  )}${delivery.artifactCount > artifacts.length ? caption('此处为部分制品摘要，完整清单见归档记录。') : ''}</details>` : '';
  return section('固定候选与独立检查', `<div class="studio-fact-meta">${pill('已记录候选核验', true)} ${refText(candidate.candidateRef)}</div>`
    + caption('当前范围提供精确候选、尝试与检查报告引用。逐项结果及审阅意见待读取。')
    + refDetails('候选与检查报告', [
      ['候选清单', candidate.candidateRef], ['对应尝试', candidate.attemptRef],
      ...list(candidate.verificationRefs).map(ref => ['独立检查', ref]),
    ]), scope.attempts.some(item => same(item.objectRef, candidate.attemptRef))
      ? link(action, '查看对应尝试', 'attempt', candidate.attemptRef) : '')
    + section('审阅与交付回执', facts([
      ['人审', approval ? label(approvalState, approval.state) : '当前范围未提供匹配的人审决定'],
      ['交付状态', operation ? label(deliveryState, delivery.state) : '当前范围未提供交付操作'],
      ['交付效果', effect],
      ['交付操作', operation ? text(delivery.operationId) : placeholder],
      ['制品数量', observedDelivery && Number.isSafeInteger(delivery.artifactCount) ? delivery.artifactCount : placeholder],
      ['项目采用、Git 合并与部署', '当前范围未提供效果回执'],
    ]) + refDetails('审阅、交付与归档来源', [
      ['审阅决定', approval?.objectRef],
      ['交付操作', operation], ['固定快照', snapshot],
      ['归档清单', observedDelivery ? delivery.archiveRef : null],
    ]) + artifactDetails, operation && effect === '效果待核对' ? link(action, '去受管任务查证原操作', 'native-task', scope.taskRef) : '');
}

function producedCandidate(scope, candidate, action) {
  const attempt = scope.attempts.find(item => same(item.objectRef, candidate.attemptRef));
  const checks = attempt ? checksFor(scope, attempt) : [];
  return section('固定产出', `<div class="execution-root-meta">${refText(candidate.objectRef)}
    ${candidate.sourceState === 'stale' ? versionNote('来源版本已变化') : ''}</div>`
    + facts([['尝试', refText(candidate.attemptRef)], ['候选摘要', `<code>${text(candidate.candidateDigest)}</code>`]])
    + refDetails('产出与变更清单', [['候选', candidate.objectRef], ['变更清单', candidate.changeManifestRef]])
    + artifactList(candidate.artifactRefs, candidate.objectRef),
  attempt ? link(action, '查看产生此结果的尝试', 'attempt', attempt.objectRef) : '')
    + (checks.length ? section('同一次尝试的检查', `<ul class="execution-detail-list">${checks.map(check => `<li>
      <strong>${refText(check.objectRef)}</strong><div>${resultMark(check.verdict)}${checkButton(action, check)}</div></li>`).join('')}</ul>`) : '');
}

export function renderCandidateReview({ scope, action, candidateRef }) {
  const candidate = scope.candidates.find(item => same(item.ref, candidateRef));
  if (candidate) return combinationReview({ scope, candidate, action });
  if (same(scope.formalCandidate?.candidateRef, candidateRef)) return formalReview(scope, scope.formalCandidate, action);
  const produced = list(scope.evidence?.candidates).find(item => same(item.objectRef, candidateRef));
  if (produced) return producedCandidate(scope, produced, action);
  return section('审阅依据', caption('当前范围无法核对所选候选版本。'));
}
