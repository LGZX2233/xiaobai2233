// Domain layer for the workbench (M1; frontend F1–F2).
//
// Pure functions only: no DOM, no host objects, no Kernel writes. The rules and
// their numbering come from usage-architecture-design.md §4–§6 and
// 20261028-frontend-design-vs-wiring/docs/frontend-design.md. Every rule reports
// one main action; secondary actions stay inside their task stage.
import { HUMAN_COMMANDS } from './policy.js';

export const PHASES = Object.freeze(['designing','dispatch_ready','executing','verifying','delivery_ready','approval_pending','delivering','closed']);
export const WAITING_ON = Object.freeze(['me','execution','system','provider','external','other','none']);
export const CHANNELS = Object.freeze(['workbench','conversation','trusted_entry','kernel_command','unavailable','observe']);
export const INBOX_GROUPS = Object.freeze(['unknown','invalidated','decide','clarify']);

const GROUP_ORDER = { unknown:0, invalidated:1, decide:2, clarify:3 };
const GROUP_LABELS = { unknown:'未知待确认', invalidated:'已失效', decide:'待我决定', clarify:'待澄清' };
const WAITING_LABELS = { me:'等你', execution:'等待执行对话', system:'等待内核', provider:'等待外部应用', external:'等待宿主', other:'等别人', none:'无后续动作' };
const DAY_MS = 24 * 60 * 60 * 1000;

const attemptsOf = task => (Array.isArray(task?.attempts) ? task.attempts : []);
const outputsOf = task => (Array.isArray(task?.outputs) ? task.outputs : []);
const list = value => (Array.isArray(value) ? value : []);
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;
const uniq = values => [...new Set(values)];

export function waitingLabel(value) { return WAITING_LABELS[value] ?? '未知等待方'; }
export function groupLabel(value) { return GROUP_LABELS[value] ?? '未分组'; }

// The workspace projection has no `phase` column. This mapping is deliberately
// lossy and only names the closest phase; it never invents a state that the
// facts do not support. An explicit `task.phase` (when a deployment provides it)
// always wins.
export function inferPhase(task = {}) {
  if (PHASES.includes(task.phase)) return task.phase;
  const approval = task?.approval?.state ?? null;
  const delivery = task?.delivery?.state ?? null;
  if (approval === 'pending') return 'approval_pending';
  if (delivery === 'claimed' || delivery === 'applying' || delivery === 'unknown' || delivery === 'failed') return 'delivering';
  if (delivery === 'applied') return task.status === 'completed' ? 'closed' : 'delivering';
  if (delivery === 'prepared') return approval === 'approved' ? 'delivering' : 'delivery_ready';
  // A completed task is closed unless a delivery fact still shows an in-flight
  // effect. Closed tasks keep their conversations and evidence readable.
  if (task.status === 'completed' && !['claimed','applying','applied','unknown','failed'].includes(delivery)) return 'closed';
  const attempts = attemptsOf(task);
  if (attempts.some(item => ['unknown','interrupted','cancel_pending','running','starting','planned'].includes(item.status))) return 'executing';
  if (attempts.length && attempts.every(item => ['completed','failed','cancelled'].includes(item.status))) {
    // Nothing completed means there is nothing to verify yet (E4 / E5 stay in
    // the execution stage). A completed attempt with a missing check is V1.
    if (!attempts.some(item => item.status === 'completed')) return 'executing';
    if (attempts.some(item => item.check === 'not_run')) return 'verifying';
    if (!task.selectedCandidate) return 'verifying';
    return 'delivery_ready';
  }
  if (task.status === 'human') return 'approval_pending';
  if (task.status === 'completed') return 'closed';
  if (task.status === 'running') return 'executing';
  if (task.status === 'unknown') return 'delivering';
  if (task.status === 'planning') return 'designing';
  return 'designing';
}

function workflowState(ctx) {
  const workflow = ctx?.workflow;
  if (workflow === true) return { available:true, reason:null };
  if (workflow && typeof workflow === 'object') {
    return { available: workflow.available === true, reason: workflow.available === true ? null : (workflow.reason ?? '工作流服务未注入') };
  }
  return { available:false, reason:'工作流服务未注入（受信部署可选）' };
}

function capabilityState(ctx, key) {
  if (!key || typeof ctx?.capability !== 'function') return null;
  const value = ctx.capability(key);
  return value && typeof value === 'object' ? value : null;
}

// Channel precedence is fixed by design §4.3:
// trusted_entry > unavailable > workbench > conversation > kernel_command.
// A human-only command can therefore never degrade into a sidebar button.
export function actionChannel(action = {}, ctx = {}) {
  const command = action.command ?? null;
  const human = action.human === true || (command !== null && HUMAN_COMMANDS.has(command));
  if (human) return { channel:'trusted_entry', available:true, reason:'需要人工在可信入口操作', command };
  if (action.unavailable === true) return { channel:'unavailable', available:false, reason:action.reason ?? '未接入', command };
  const cap = capabilityState(ctx, action.capabilityKey);
  if (cap && cap.state === 'unavailable') return { channel:'unavailable', available:false, reason:cap.reason ?? '能力未接入', command };
  if (action.needsWorkflow) {
    const workflow = workflowState(ctx);
    if (!workflow.available) return { channel:'unavailable', available:false, reason:workflow.reason, command };
    return { channel:'workbench', available:true, reason:null, command };
  }
  if (action.needsKernelCommand) {
    const exposed = list(ctx.kernelCommands).includes(command);
    return {
      channel:'kernel_command', available:exposed, command,
      reason: exposed ? null : '内核命令尚未暴露到工作台；需要受信部署扩展 workflow 服务（M4c）',
    };
  }
  if (action.conversation) return { channel:'conversation', available:true, reason:null, command };
  if (action.observe) return { channel:'observe', available:true, reason:null, command };
  return { channel:'kernel_command', available:false, reason:'未接入', command };
}

function mk(rule, kind, label, details = {}) {
  return {
    rule, kind, label,
    waitingOn: details.waitingOn ?? 'me',
    inboxGroup: details.inboxGroup ?? null,
    reason: details.reason ?? '',
    command: details.command ?? null,
    capabilityKey: details.capabilityKey ?? null,
    human: details.human === true,
    needsWorkflow: details.needsWorkflow === true,
    unavailable: details.unavailable === true,
    needsKernelCommand: details.needsKernelCommand === true,
    conversation: details.conversation === true,
    observe: details.observe === true,
    refs: details.refs ?? [],
    secondary: details.secondary ?? [],
  };
}

function finish(action, task, ctx) {
  const resolved = actionChannel(action, ctx);
  const phase = inferPhase(task);
  const secondary = (action.secondary ?? []).map(item => {
    const spec = {
      command: item.command ?? null,
      human: item.channelHint === 'trusted_entry' || item.human === true,
      needsWorkflow: item.needsWorkflow === true,
      needsKernelCommand: item.needsKernelCommand === true,
      conversation: item.conversation === true,
      observe: item.observe === true,
    };
    const channel = actionChannel(spec, ctx);
    return { ...item, channel: channel.channel, available: channel.available, reason: channel.reason ?? item.reason ?? null };
  });
  return {
    ...action,
    secondary,
    phase,
    channel: resolved.channel,
    available: resolved.available,
    channelReason: resolved.reason ?? null,
    waitingLabel: waitingLabel(action.waitingOn),
    groupLabel: action.inboxGroup ? groupLabel(action.inboxGroup) : null,
  };
}

function taskRef(task, ctx) {
  if (!task) return null;
  const projectId = ctx?.projectId ?? task.projectId ?? task.task_ref?.project_id ?? null;
  if (!projectId || !nonEmpty(task.id) || !nonEmpty(task.revision)) return null;
  return { project_id: projectId, object_type:'task', object_id:task.id, revision_id:task.revision };
}

function basisDrift(ctx) {
  const basis = ctx?.basis;
  if (!basis || typeof basis !== 'object') return null;
  for (const [kind, label] of [['requirement','需求'],['plan','方案'],['constraint','约束']]) {
    const item = basis[kind];
    if (!item || typeof item !== 'object') continue;
    if (nonEmpty(item.executed) && nonEmpty(item.current) && item.executed !== item.current) {
      return { kind, label, executed:item.executed, current:item.current };
    }
  }
  return null;
}

function unmappedRequired(task, ctx) {
  if (Array.isArray(ctx.unmappedRequired)) return ctx.unmappedRequired;
  const requirements = list(ctx.requirements);
  return requirements
    .filter(item => item?.required === true && !nonEmpty(item.check))
    .map(item => item.id);
}

function approvalRemainingMs(task, ctx) {
  const remaining = task?.approval?.review?.ttl?.remainingSeconds;
  if (Number.isFinite(remaining)) return remaining * 1000;
  const expiresAt = task?.approval?.review?.ttl?.expiresAt;
  if (nonEmpty(expiresAt) && ctx?.now != null) {
    const expires = new Date(expiresAt).getTime();
    const now = new Date(ctx.now).getTime();
    if (Number.isFinite(expires) && Number.isFinite(now)) return Math.max(0, expires - now);
  }
  return null;
}

function firstUnknown(attempts) { return attempts.find(item => item.status === 'unknown') ?? null; }
function firstByStatus(attempts, status) { return attempts.find(item => item.status === status) ?? null; }

function executeRules(task, ctx, attempts) {
  const unknown = firstUnknown(attempts);
  if (unknown) {
    return mk('E1','attempt_unknown',`尝试 ${unknown.id} 状态未知：观察或对账`, {
      waitingOn:'me', inboxGroup:'unknown', observe:true,
      reason:'没有观察到可证结果；不换键重试，也不当作失败或成功',
      refs:[`attempt:${unknown.id}`],
      secondary:[{ label:'人工结算', channelHint:'trusted_entry', command:'attempt.settle_unobserved' }],
    });
  }
  const interrupted = firstByStatus(attempts,'interrupted');
  if (interrupted) {
    return mk('E2','attempt_interrupted',`尝试 ${interrupted.id} 中断：观察后决定恢复或新尝试`, {
      waitingOn:'me', inboxGroup:'unknown', observe:true,
      reason:'中断证据保留；恢复与新尝试是不同事实',
      refs:[`attempt:${interrupted.id}`],
    });
  }
  const cancelPending = firstByStatus(attempts,'cancel_pending');
  if (cancelPending) {
    return mk('E3','cancel_pending',`取消已记录，执行未确认停止`, {
      waitingOn:'system', observe:true,
      reason:`尝试 ${cancelPending.id} 的取消请求已记录；不能显示为已停止`,
      refs:[`attempt:${cancelPending.id}`],
    });
  }
  const ended = attempts.filter(item => ['completed','failed','cancelled'].includes(item.status));
  if (ended.length === attempts.length && attempts.length > 0) {
    if (attempts.every(item => item.status === 'failed')) {
      return mk('E4','all_failed','查看失败证据，决定新尝试或重新设计', {
        waitingOn:'me', inboxGroup:'decide', conversation:true,
        reason:'全部已结束尝试均失败；失败证据不丢弃，回到设计会生成新表单修订',
        secondary:[{label:'发起新尝试', needsKernelCommand:true, command:'attempt.start'}],
      });
    }
    if (attempts.every(item => item.status === 'cancelled')) {
      return mk('E5','all_cancelled','已取消：发起新尝试或终止任务', {
        waitingOn:'me', inboxGroup:'decide', needsKernelCommand:true, command:'attempt.start',
        reason:'没有运行中的尝试；终止任务也是显式决定',
      });
    }
  }
  const quarantined = outputsOf(task).filter(item => item.disposition === 'unowned');
  if (quarantined.length) {
    return mk('E9','outputs_quarantined',`尝试输出有 ${quarantined.length} 个未声明输出被隔离`, {
      waitingOn:'me', inboxGroup:'clarify', observe:true,
      reason:'隔离输出不进入 ready；界面不提供移入动作，只保留查看与调整范围',
      refs:quarantined.map(item => `output:${item.path ?? item.id ?? 'unknown'}`),
    });
  }
  const planned = attempts.find(item => ['planned','starting'].includes(item.status));
  if (planned) {
    return mk('E6','attempt_planned',`尝试已排定，等待执行对话启动`, {
      waitingOn:'execution', observe:true,
      reason:`尝试 ${planned.id} 已记录意图；planned 不等于 started`,
      refs:[`attempt:${planned.id}`],
    });
  }
  const running = firstByStatus(attempts,'running');
  if (running) {
    return mk('E7','attempt_running',`执行中：尝试 ${running.id}`, {
      waitingOn:'execution', conversation:true,
      reason:`由执行对话推进；可查看该对话，不推断未验收的结果`,
      refs:[`attempt:${running.id}`],
    });
  }
  const completed = firstByStatus(attempts,'completed');
  if (completed && attempts.every(item => item.status === 'completed')) {
    return mk('E8','all_completed','执行完成，等待进入验收', {
      waitingOn:'system', observe:true,
      reason:'投影可能滞后；重读而不是推断已验收',
    });
  }
  return null;
}

function verifyRules(task, ctx, attempts) {
  if (attempts.some(item => item.status === 'completed' && item.check === 'not_run')) {
    return mk('V1','verification_not_run','运行验收', {
      waitingOn:'system', needsKernelCommand:true, command:'verification.run',
      reason:'已完成尝试尚无验收记录；未接入时只显示条件，不显示可点按钮',
    });
  }
  if (ctx?.verification?.state === 'running') {
    return mk('V2','verification_running','验收进行中', { waitingOn:'system', observe:true, reason:'独立检查正在运行' });
  }
  if (ctx?.verification?.state === 'incomplete') {
    return mk('V3','verification_incomplete',`验收未齐备：缺 ${list(ctx.verification.missing).join('、') || '检查项'}`, {
      waitingOn:'me', inboxGroup:'clarify', conversation:true,
      reason:'incomplete 不是 failed；缺项需要补检查或重跑',
    });
  }
  if (list(ctx?.verification?.humanRequired).length) {
    return mk('V4','verification_human_required',`需要人工验收记录：${list(ctx.verification.humanRequired).join('、')}`, {
      waitingOn:'me', inboxGroup:'decide', human:true, command:'verification.record_review',
      reason:'人工验收记录只走可信入口；侧栏只展示材料',
    });
  }
  const checked = attempts.filter(item => item.status === 'completed');
  if (checked.length && checked.every(item => item.check === 'failed')) {
    return mk('V5','verification_failed','全部候选未通过：新尝试或新基线', {
      waitingOn:'me', inboxGroup:'decide', conversation:true,
      reason:'执行成功但验收失败；失败报告保留',
      secondary:[{label:'发起新尝试', needsKernelCommand:true, command:'attempt.start'}],
    });
  }
  const passed = attempts.filter(item => item.check === 'passed');
  const selection = ctx?.selection ?? (task.selectedCandidate ? 'current' : 'none');
  if (passed.length && selection === 'none') {
    return mk('V6','selection_missing',`从 ${passed.length} 个通过候选中显式选择`, {
      waitingOn:'me', inboxGroup:'decide', needsKernelCommand:true, command:'attempt.select',
      reason:'通过不自动选定；同 packet 才可比较，跨 packet 显示不可比较原因',
      refs:passed.map(item => `attempt:${item.id}`),
    });
  }
  if (selection === 'current') {
    return mk('V8','selection_current','已选择候选，等待进入交付准备', {
      waitingOn:'system', observe:true, reason:'选择已记录；任务尚未进入交付准备',
    });
  }
  return null;
}

function closeoutRules(task, ctx, attempts, approval) {
  const deviations = list(ctx?.deviations).filter(item => ['✗','?'].includes(item?.verdict));
  if (deviations.length) {
    const first = deviations[0];
    return mk('R0','deviation',`处置偏差项：${first.title ?? first.id}`, {
      waitingOn:'me', inboxGroup:'clarify', conversation:true,
      reason:'偏差审查有未处置项；不进入“生成快照并提交审阅”',
    });
  }
  const selection = ctx?.selection ?? (task.selectedCandidate ? 'current' : 'none');
  if (selection === 'superseded') {
    return mk('R1','selection_superseded','候选选择已被替换：确认新的选择', {
      waitingOn:'me', inboxGroup:'invalidated', needsKernelCommand:true, command:'attempt.select',
      reason:'新交付会拒绝 superseded 选择',
    });
  }
  if (approval === 'rejected') {
    return mk('R3','approval_rejected','审阅被拒：查看理由，可新尝试或重新选择', {
      waitingOn:'me', inboxGroup:'decide', conversation:true,
      reason:'拒绝理由原文保留；不自动重提',
      secondary:[{label:'重新选择候选', needsKernelCommand:true, command:'attempt.select'}],
    });
  }
  if (approval === 'expired') {
    return mk('R4','approval_expired','批准已过期：重新提交审阅', {
      waitingOn:'me', inboxGroup:'invalidated', needsKernelCommand:true, command:'delivery.request',
      reason:'过期批准不再作为交付依据',
    });
  }
  if (approval === 'revoked') {
    return mk('R5','approval_revoked','批准已撤销：查看撤销范围与理由', {
      waitingOn:'me', inboxGroup:'invalidated', needsKernelCommand:true, command:'delivery.request',
      reason:'撤销范围决定哪些内容需要重新审阅',
    });
  }
  if (approval === 'superseded') {
    return mk('R6','approval_superseded','依据变化导致批准失效：生成新快照并重新审阅', {
      waitingOn:'me', inboxGroup:'invalidated', needsKernelCommand:true, command:'delivery.request',
      reason:'只有关键依据变化才算失效；名称变化不误报',
    });
  }
  if (selection === 'current' && !approval && !task.delivery?.state) {
    return mk('R2','delivery_request','生成固定交付快照并提交审阅', {
      waitingOn:'me', inboxGroup:'decide', needsKernelCommand:true, command:'delivery.request',
      reason:'快照内容：字节摘要 / manifest / 验收 / 目标',
    });
  }
  if (task.delivery?.state === 'prepared' && !approval) {
    return mk('R2','delivery_snapshot_waiting','快照已提交，等待审阅记录', {
      waitingOn:'system', observe:true, reason:'快照已固定；人工审阅记录尚未出现',
    });
  }
  return null;
}

function approvalRules(task, ctx, approval) {
  if (approval !== 'pending') return null;
  const reviewMissing = list(ctx?.approvalReview?.missing);
  if (reviewMissing.length) {
    return mk('A3','approval_material_missing',`审阅材料不完整：缺 ${reviewMissing.join('、')}`, {
      waitingOn:'system', observe:true, reason:'材料不齐时不鼓励前往审阅',
    });
  }
  if (ctx?.decisionSubmitted) {
    return mk('A4','decision_submitted','决定已提交，等待记录', { waitingOn:'system', observe:true, reason:'提交后重读队列与 eligibility' });
  }
  const remaining = approvalRemainingMs(task, ctx);
  const near = remaining !== null && remaining <= DAY_MS;
  return mk(near ? 'A2' : 'A1','approval_pending',`审阅交付快照${task.approval?.snapshotId ? ` ${task.approval.snapshotId}` : ''}`, {
    waitingOn:'me', inboxGroup:'decide', human:true, command:'approval.decide',
    reason: remaining === null ? '有效期未知；侧栏只展示快照、候选、验收、目标' : `剩余 ${Math.max(1, Math.round(remaining / 60000))} 分钟；不放批准按钮`,
  });
}

function deliverRules(task, ctx, approval, delivery) {
  if (ctx?.attestAbsent) {
    return mk('L6','attest_absent','记录效果不存在', {
      waitingOn:'me', inboxGroup:'decide', human:true, command:'delivery.attest_absent',
      reason:'需要证明某效果不存在时，走可信入口',
    });
  }
  if (delivery === 'prepared' && approval === 'approved') {
    return mk('L1','delivery_apply','执行交付', {
      waitingOn:'me', inboxGroup:'decide', needsKernelCommand:true, command:'delivery.apply',
      reason:'显示所依据的批准与快照',
    });
  }
  if (delivery === 'claimed' || delivery === 'applying') {
    return mk('L2','delivery_applying','交付执行中', {
      waitingOn:'provider', observe:true, reason:'accepted 只表示命令已记录',
    });
  }
  if (delivery === 'unknown') {
    const attempt = firstUnknown(attemptsOf(task));
    return mk('L3','delivery_unknown','交付效果未知：观察或显式对账', {
      waitingOn:'me', inboxGroup:'unknown', observe:true,
      reason:'内核不会自动重发；对账使用独立稳定 observation key',
      refs:[task.delivery?.operationId ? `operation:${task.delivery.operationId}` : `attempt:${attempt?.id ?? 'unknown'}`],
      secondary:[{label:'人工对账…', needsWorkflow:true, command:'reconcile'}],
    });
  }
  if (delivery === 'failed') {
    return mk('L4','delivery_failed','交付失败：查看原因，决定新尝试或放弃', {
      waitingOn:'me', inboxGroup:'decide', conversation:true,
      reason:'失败证据保留；不提供重发按钮',
      secondary:[{label:'发起新尝试', needsKernelCommand:true, command:'attempt.start'}],
    });
  }
  if (delivery === 'applied' && !task.adoption) {
    return mk('L5','adoption_missing','核对效果并记录采用', {
      waitingOn:'me', inboxGroup:'decide', needsKernelCommand:true, command:'delivery.adopt',
      reason:'核对真实 effect identity 与内容后再记录',
    });
  }
  if (task.adoption && task.status !== 'completed') {
    return mk('L7','close_task','关闭任务', {
      waitingOn:'me', inboxGroup:'decide', needsKernelCommand:true, command:'task.close',
      reason:'采用已记录，任务尚未关闭',
    });
  }
  return null;
}

export function terminalStatus(task) {
  if(task.phase!=='closed')return null;
  return ({delivered:'已交付',terminated:'已终止',cancelled:'已取消',scoped_complete:'限定范围已完成'})[task.terminalOutcome]??'任务已关闭';
}

function closedRules(task, ctx) {
  const pending = outputsOf(task).filter(item => ['unowned','temporary','failed'].includes(item.disposition));
  if (pending.length) {
    return mk('C1','outputs_pending',`整理输出：${pending.length} 项待归档或清理`, {
      waitingOn:'me', inboxGroup:'clarify', needsKernelCommand:true, command:'outputs.cleanup_dry_run',
      reason:'引用保护；清理必须先 dry-run 并取得独立授权',
    });
  }
  return mk('C2','closed',terminalStatus(task)??'已完成', { waitingOn:'none', observe:true, reason:'对话与证据仍可查' });
}

// §5 evaluation order: global preconditions → phase rules → X1.
// Unknown attempts and basis drift stay ahead of normal progress by row order.
export function deriveNextAction(task, ctx = {}) {
  const ref = taskRef(task, ctx);
  const refs = ref ? [ref] : [];
  const phase = inferPhase(task);
  const attempts = attemptsOf(task);
  const approval = task?.approval?.state ?? null;
  const delivery = task?.delivery?.state ?? null;

  if (ctx.readerUnavailable) {
    return finish(mk('G1','reader_unavailable','项目数据未接入', {
      waitingOn:'none', unavailable:true, reason:ctx.readerReason ?? '宿主尚未提供项目 reader；不回退示例数据',
    }), task, ctx);
  }
  if (ctx.completeness && ctx.completeness !== 'complete' && list(ctx.requiredMissing).length) {
    return finish(mk('G2','projection_incomplete',`数据不完整：缺 ${list(ctx.requiredMissing).join('、')}`, {
      waitingOn:'system', observe:true, reason:'不基于残缺数据推断下一步',
    }), task, ctx);
  }
  if (ctx.stale) {
    return finish(mk('G3','projection_stale','数据已过期，请重读', {
      waitingOn:'system', observe:true, reason:'重读前所有写动作禁用',
    }), task, ctx);
  }
  if (ctx.busy) {
    const label = typeof ctx.busy === 'string' ? ctx.busy : ctx.busy.label;
    return finish(mk('G4','operation_busy',`正在提交：${label ?? '动作'}`, {
      waitingOn:'system', observe:true, reason:'超时后只读取原键回执，不重发',
    }), task, ctx);
  }
  const blockers = list(ctx.blockers);
  if (blockers.length) {
    const first = blockers[0];
    return finish(mk('G5','blocked',`阻塞：${typeof first === 'string' ? first : first.label}`, {
      waitingOn:'me', inboxGroup:'clarify', conversation:true,
      reason: typeof first === 'string' ? '阻塞项与阶段分开显示' : (first.reason ?? '解除条件未知'),
    }), task, ctx);
  }
  const drift = basisDrift(ctx);
  if (drift && ['dispatch_ready','executing','verifying','delivery_ready','approval_pending','delivering'].includes(phase)) {
    return finish(mk('G6','basis_drift',`依据已更新：执行基于 ${drift.executed}，当前 ${drift.current}`, {
      waitingOn:'me', inboxGroup:'invalidated', conversation:true,
      reason:`${drift.label}出现新 revision；先留档影响分析，再决定回到设计还是只调整拆分`,
    }), task, ctx);
  }
  if (ctx.selection === 'ambiguous') {
    return finish(mk('V7','selection_ambiguous','存在多个当前选择：收敛为一个', {
      waitingOn:'me', inboxGroup:'invalidated', needsKernelCommand:true, command:'attempt.select',
      reason:'不按提交时间排名；需要显式 supersedes',
    }), task, ctx);
  }

  let action = null;
  if (phase === 'designing') action = designingRules(task, ctx);
  else if (phase === 'dispatch_ready') action = dispatchRules(task, ctx);
  else if (phase === 'executing') action = executeRules(task, ctx, attempts);
  else if (phase === 'verifying') action = verifyRules(task, ctx, attempts);
  else if (phase === 'delivery_ready') action = closeoutRules(task, ctx, attempts, approval);
  else if (phase === 'approval_pending') action = approvalRules(task, ctx, approval);
  else if (phase === 'delivering') action = deliverRules(task, ctx, approval, delivery);
  else if (phase === 'closed') action = closedRules(task, ctx);

  if (!action) {
    action = mk('X1','unrecognized','状态组合未识别', {
      waitingOn:'system', observe:true, diagnostic:true,
      reason:'未命中任何规则；显示原始四维状态并记录诊断',
    });
  }
  if (action.refs.length === 0) action.refs = refs;
  return finish(action, task, ctx);
}

function designingRules(task, ctx) {
  const basis = ctx?.basis ?? {};
  if (!task.requirementIds?.length && !nonEmpty(basis.requirement)) {
    return mk('D1','no_requirement','写下目标和必需项', {
      waitingOn:'me', inboxGroup:'clarify', conversation:true,
      reason:'新任务的起点；侧栏不提供自由文本表单',
    });
  }
  const gaps = list(ctx?.requirementGaps).filter(nonEmpty);
  if (gaps.length) {
    return mk('D2','requirement_gap',`澄清需求：缺 ${gaps.join('、')}`, {
      waitingOn:'me', inboxGroup:'clarify', conversation:true,
      reason:'缺口逐条列出，引用需求精确 revision',
    });
  }
  if (basis.requirementConfirmed === false) {
    return mk('D3','requirement_unconfirmed',`确认需求版本 ${basis.requirement ?? ''}`.trim(), {
      waitingOn:'me', inboxGroup:'decide', conversation:true,
      reason:'对应 requirement.confirm；确认后草稿与历史都保留',
    });
  }
  const unmapped = unmappedRequired(task, ctx);
  if (unmapped.length) {
    return mk('D4','acceptance_mapping_missing',`为必需项 ${unmapped.join('、')} 补验收项`, {
      waitingOn:'me', inboxGroup:'clarify', conversation:true,
      reason:'form freeze 的 required coverage 检查会拒绝，提前提示',
    });
  }
  if (!task.selectedPlan || basis.planConfirmed === false) {
    return mk('D5','plan_unconfirmed','讨论并确认方案', {
      waitingOn:'me', inboxGroup:'decide', conversation:true,
      reason:'对应 design.save / confirm；多方案时显示同任务方案对照',
    });
  }
  const form = ctx?.form;
  if (form && (form.stale === true || ctx.formStale === true)) {
    return mk('D6','form_stale','表单依据已变化：重读后生成新修订', {
      waitingOn:'me', inboxGroup:'clarify', conversation:true,
      reason:'不静默覆盖；旧修订保留',
    });
  }
  if (form && form.complete === true && form.frozenRevision !== form.revision) {
    return mk('D7','form_review',`审阅并冻结派发包 r${form.revision}`, {
      waitingOn:'me', inboxGroup:'decide', needsWorkflow:true, command:'freeze',
      reason:'冻结不启动执行；审阅规则版本、环境事实、范围与输入版本',
    });
  }
  if (ctx?.conflict === 'freeze') {
    return mk('D8','freeze_conflict','别处已更新：读取版本与实际头不同，需重读', {
      waitingOn:'me', inboxGroup:'clarify', observe:true,
      reason:'冲突展示双方版本，不自动合并',
    });
  }
  if (ctx?.timeout === 'freeze') {
    return mk('D9','freeze_timeout','读取原请求回执', {
      waitingOn:'system', observe:true, reason:'只读原幂等键回执，不重发',
    });
  }
  return null;
}

function dispatchRules(task, ctx) {
  const form = ctx?.form;
  const batch = ctx?.dispatch?.batch ?? null;
  const frozen = form && form.frozenRevision === form.revision;
  if (!form&&!batch&&ctx?.workflow?.readOnly===true) {
    return mk('P6','workflow_read_only','待核对派发条件', {
      waitingOn:'system', observe:true,
      reason:'该工作台只读；查看派发记录以核对下一步',
    });
  }
  if (!frozen && !workflowState(ctx).available) {
    return mk('P6','workflow_unavailable','派发写入未接入', {
      waitingOn:'me', needsKernelCommand:true, command:'dispatch.draft',
      reason:'缺少受信 workflow 服务；命令 dispatch.draft / dispatch.confirm 暂不在工作台暴露',
    });
  }
  if (frozen && !batch) {
    return mk('P1','dispatch_create','按冻结表单建立派发批次', {
      waitingOn:'me', inboxGroup:'decide', needsWorkflow:true, command:'create',
      reason:'显示固定来源、实际 root、预算与 provider 能力',
    });
  }
  if (batch && ctx?.dispatch?.sent !== true) {
    return mk('P2','dispatch_send','发送派发', {
      waitingOn:'me', inboxGroup:'decide', needsWorkflow:true, command:'send',
      reason:'发送不等于尝试已开始',
    });
  }
  if (ctx?.timeout === 'send') {
    return mk('P3','send_timeout','读取原发送回执', {
      waitingOn:'system', observe:true, reason:'只读原键回执；绝不自动再发',
    });
  }
  if (ctx?.dispatch?.ackTimedOut) {
    return mk('P5','ack_timeout','宿主未确认接收：对账', {
      waitingOn:'me', inboxGroup:'unknown', needsWorkflow:true, command:'reconcile',
      reason:'对账使用独立稳定 observation key',
    });
  }
  if (ctx?.dispatch?.sent === true && ctx?.dispatch?.ack !== 'received') {
    return mk('P4','ack_waiting','等待执行宿主接收', {
      waitingOn:'external', observe:true,
      reason:'send intent、handoff、ACK 是不同事实，分别显示',
    });
  }
  return null;
}

// Module / project level rules (§5.12). B2 and B4 are annotations only and stay
// out of the inbox so old documents do not flood it.
export function moduleNotes(ctx = {}) {
  const notes = [];
  for (const baseline of list(ctx?.records?.baselines)) {
    if (!nonEmpty(baseline.basedOn)) notes.push({ rule:'B2', moduleId:baseline.moduleId, text:`模块 ${baseline.title ?? baseline.moduleId} 的项目基线未声明` });
    if (nonEmpty(baseline.basedOn) && nonEmpty(baseline.current) && baseline.basedOn !== baseline.current) {
      notes.push({ rule:'B1', moduleId:baseline.moduleId, text:`模块 ${baseline.title ?? baseline.moduleId} 基于项目基线 ${baseline.basedOn}，当前 ${baseline.current}：待复核` });
    }
  }
  for (const item of list(ctx?.records?.decoupling)) {
    if (item?.state === 'pending_rule') notes.push({ rule:'B4', moduleId:item.moduleId, text:'去耦判据未转正：结论仅供参考' });
  }
  return notes;
}

export function deriveInbox(project, ctx = {}) {
  const items = [];
  const tasks = list(project?.tasks);
  for (const task of tasks) {
    const action = deriveNextAction(task, ctx);
    if (action.waitingOn !== 'me' || !action.inboxGroup) continue;
    items.push(inboxItem(task, action, ctx));
  }
  const records = ctx?.records ?? {};
  for (const baseline of list(records.baselines)) {
    if (!nonEmpty(baseline.basedOn) || !nonEmpty(baseline.current) || baseline.basedOn === baseline.current) continue;
    items.push({
      scope:'module', group:'invalidated', rule:'B1', label:`模块 ${baseline.title ?? baseline.moduleId} 基于项目基线 ${baseline.basedOn}，当前 ${baseline.current}：待复核`,
      reason:'依据漂移：显示待复核，不静默改写 L1 基线', channel:'conversation', command:null,
      moduleId:baseline.moduleId, taskId:null, taskTitle:baseline.title ?? baseline.moduleId,
    });
  }
  for (const proposal of list(records.proposals)) {
    if (proposal?.state !== 'pending') continue;
    items.push({
      scope:'module', group:'decide', rule:'B3', label:`模块 ${proposal.title ?? proposal.moduleId} 纳入提案待确认`,
      reason:'module.adopt 是人类入口；侧栏只展示提案、验收与去耦判据结果', channel:'trusted_entry', command:'module.adopt',
      moduleId:proposal.moduleId, taskId:null, taskTitle:proposal.title ?? proposal.moduleId,
    });
  }
  items.sort(compareInbox);
  const counts = Object.fromEntries(INBOX_GROUPS.map(group => [group, items.filter(item => item.group === group).length]));
  return { items, counts, first:items[0] ?? null, total:items.length };
}

function inboxItem(task, action, ctx) {
  const due = action.rule === 'A2' ? approvalRemainingMs(task, ctx) : null;
  return {
    scope:'task', taskId:task.id, taskTitle:task.title, revision:task.revision,
    group:action.inboxGroup, rule:action.rule, kind:action.kind, label:action.label, reason:action.reason,
    channel:action.channel, command:action.command, waitingOn:action.waitingOn,
    dueInMs:due, waitMs:Number.isFinite(ctx?.waitMsFor?.(task)) ? ctx.waitMsFor(task) : null,
  };
}

function compareInbox(left, right) {
  const group = (GROUP_ORDER[left.group] ?? 9) - (GROUP_ORDER[right.group] ?? 9);
  if (group !== 0) return group;
  const leftDue = Number.isFinite(left.dueInMs) ? left.dueInMs : Infinity;
  const rightDue = Number.isFinite(right.dueInMs) ? right.dueInMs : Infinity;
  if (leftDue !== rightDue) return leftDue - rightDue;
  const leftWait = Number.isFinite(left.waitMs) ? left.waitMs : -1;
  const rightWait = Number.isFinite(right.waitMs) ? right.waitMs : -1;
  if (leftWait !== rightWait) return rightWait - leftWait;
  return String(left.taskTitle ?? '').localeCompare(String(right.taskTitle ?? ''), 'zh-Hans-CN');
}

// Sidebar board: columns by waiting party, not by kernel stage (§7.2).
export function deriveBoard(project, ctx = {}) {
  if (ctx.readerUnavailable) return { mine:[], active:[], other:[], done:[], empty:true, unavailable:true };
  const tasks = list(project?.tasks);
  if (!tasks.length) return { mine:[], active:[], other:[], done:[], empty:true };
  const inbox = deriveInbox(project, ctx);
  const rank = new Map(inbox.items.filter(item => item.taskId).map((item, index) => [item.taskId, index]));
  const cards = tasks.map(task => ({ task, action:deriveNextAction(task, ctx) }));
  const mine = cards.filter(card => card.action.waitingOn === 'me' && card.action.inboxGroup)
    .sort((a, b) => (rank.get(a.task.id) ?? 999) - (rank.get(b.task.id) ?? 999));
  const other = cards.filter(card => card.action.waitingOn === 'other');
  const unconfirmed = cards.filter(card => card.action.kind==='workflow_read_only');
  const active = cards.filter(card => card.action.kind!=='workflow_read_only'&&
    ['execution','system','provider','external'].includes(card.action.waitingOn));
  const done = cards.filter(card => card.action.phase === 'closed' || card.action.waitingOn === 'none');
  return { mine, active, other, done, unconfirmed, empty:false };
}
