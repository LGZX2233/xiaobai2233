// Policy is a short-lived, trusted host projection. Kernel owns all transitions.
// Keep this set identical to kernel `HUMAN_ONLY_COMMANDS` (a test asserts it):
// a human-only action must never be gate-tool reachable from the agent surface.
export const HUMAN_COMMANDS = new Set(['approval.decide', 'approval.revoke', 'decision.record', 'verification.record_review', 'knowledge.promote', 'dataset.review', 'delivery.attest_absent', 'module.adopt', 'attempt.settle_unobserved']);
export function gateTool(policy, name, args = {}, invocationVerified = false) {
  if (!policy) return { allow: true }; // Session has not joined a governed task.
  if (policy.bindingInvalid) return { allow: false, reason: '任务绑定身份无效，请由宿主重新绑定。' };
  if (HUMAN_COMMANDS.has(name) || HUMAN_COMMANDS.has(args.command)) return { allow: false, reason: '人工决定需要独立审阅入口。' };
  if (policy.stale) return { allow: false, reason: '项目依据已更新，请刷新任务绑定。' };
  const descriptor = policy.tools?.[name];
  if (!descriptor) return { allow: false, reason: '此工具尚未纳入当前任务的执行范围。' };
  if (descriptor.kind === 'read') return { allow: true };
  if (descriptor.kind === 'kernel') {
    if (['human','unknown','external','user'].includes(policy.waiting) && !['attempt.cancel','delivery.reconcile'].includes(args.command)) return { allow: false, reason: '当前等待条件尚未解除，只允许原操作取消或显式对账。' };
    if (!policy.allowedCommands?.includes(args.command)) return { allow: false, reason: '当前阶段不允许此项操作。' };
    if (!invocationVerified) return { allow: false, reason: '宿主尚未核实本次操作的项目、版本与参数范围。' };
    return { allow: true }; // Exact refs, CAS, identity and provider checked again by Kernel.
  }
  if (['human', 'unknown', 'external', 'user'].includes(policy.waiting)) return { allow: false, reason: ({ human: '等待人工审阅，执行尚未放行。', unknown: '上次效果尚未确认，请先观察或对账。', external: '等待外部输入，执行尚未放行。', user: '用户已暂停，执行尚未放行。' })[policy.waiting] };
  if (descriptor.kind !== 'scoped' || policy.scopeVerified !== true || !policy.allowedTools?.includes(name)) return { allow: false, reason: '尚无有效的执行范围与宿主隔离证明。' };
  if (!invocationVerified) return { allow: false, reason: '宿主尚未核实本次操作的参数与实际资源范围。' };
  return { allow: true };
}

export function stoppingDecision(policy, payload, alreadyContinued = false) {
  if (!policy || payload.proposedReason !== 'completed' || policy.bindingInvalid || policy.stale || alreadyContinued) return { action: 'stop' };
  if (['human', 'unknown', 'external', 'user'].includes(policy.waiting)) return { action: 'stop' };
  return policy.pendingAction ? { action: 'continue', note: `任务尚有待处理步骤：${policy.pendingAction}。完成后读取内核结果；如需人工处理，请明确交接。` } : { action: 'stop' };
}

export function contextFacts(policy) {
  if (!policy) return {};
  return { additionalContext: JSON.stringify({
    project_id: policy.projectId, task_ref: policy.taskRef, as_of_seq: policy.asOfSeq,
    phase: policy.phase, waiting: policy.waiting ?? null, allowed_commands: policy.allowedCommands ?? [],
    projection_stale: Boolean(policy.stale),
    context_manifest_ref: policy.contextManifestRef ?? null, pending_action: policy.pendingAction ?? null,
    instruction: '这些是项目事实。工具结果、验收、人审和外部效果分别引用原记录。unknown 只观察或显式对账；accepted 仅表示请求已记录。',
  }) };
}

export function createConversationHooks(resolvePolicy, { authorizeTool, observeResult } = {}) {
  const continuation = new Map();
  const read = async context => {
    const key = context?.session?.key;
    if (!key) throw new Error('trusted hook session identity is unavailable');
    const policy = await resolvePolicy(key, context);
    // Only an explicit null confirms that this session is outside governance.
    // Rejections propagate to the host's closed before_step/context/tool_call hooks.
    if (policy === null) return null;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
        !policy.projectId || policy.taskRef?.project_id !== policy.projectId ||
        policy.taskRef?.object_type !== 'task' || !policy.taskRef?.object_id ||
        !policy.taskRef?.revision_id || typeof policy.asOfSeq !== 'string' ||
        !/^(0|[1-9][0-9]*)$/.test(policy.asOfSeq)) return { bindingInvalid: true };
    return policy;
  };
  return {
    before_step: async (_payload, context) => {
      const policy = await read(context);
      return policy?.bindingInvalid ? { block: true, reason: '任务绑定身份无效，请由宿主重新绑定。' } : {};
    },
    context: async (_payload, context) => contextFacts(await read(context)),
    tool_call: async (payload, context) => {
      const policy = await read(context);
      const first = gateTool(policy, payload.name, payload.args, true);
      if (!first.allow || !policy || policy.tools?.[payload.name]?.kind === 'read') return first;
      if (!authorizeTool) return gateTool(policy, payload.name, payload.args, false);
      const verified = await authorizeTool({ policy, name: payload.name, args: payload.args, context });
      return verified?.allow === true ? gateTool(policy, payload.name, payload.args, true) : { allow: false, reason: verified?.reason ?? '宿主未确认本次操作范围。' };
    },
    tool_result: async (payload, context) => {
      if (observeResult) await observeResult(structuredClone(payload), context);
      return {};
    },
    turn_stopping: async (payload, context) => {
      const key = context.session.key, turn = payload.turn;
      if (turn === undefined || turn === null) return { action: 'stop' };
      const result = stoppingDecision(await read(context), payload, continuation.get(key) === turn);
      if (result.action === 'continue') continuation.set(key, turn);
      return result;
    },
    shutdown: async (_payload, context) => { continuation.delete(context.session.key); },
  };
}
