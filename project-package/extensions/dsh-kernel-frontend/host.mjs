/** Host-only approval consumer. Model arguments never contain identity or proof. */
export const TOOL_NAME = 'approve'
export const LEGACY_TOOL_NAME = 'kernel_delivery_approval'

function nonempty(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

function assertCall(args, exec) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)
    || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'approval_id')) {
    throw new TypeError('only approval_id is accepted; identity and proof are host-owned')
  }
  nonempty(args.approval_id, 'approval_id')
  nonempty(exec?.callId, 'host callId')
  nonempty(exec?.agent?.session?.id, 'host session id')
  if (!(exec?.signal instanceof AbortSignal)) throw new TypeError('host AbortSignal is required')
}

function preparedSnapshot(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('helper did not return an exact approval snapshot')
  }
  return Object.freeze(Object.fromEntries([
    'challenge_id', 'shown_digest', 'snapshot_digest', 'display_text',
  ].map(key => [key, nonempty(value[key], `prepared.${key}`)])))
}

/**
 * Observe the live service-issued audit pair while request() runs. No historical
 * log scan, model-supplied event, or outcome alone can substitute for the pair.
 */
async function askWithAudit(ctx, exec, reason, toolName, signal) {
  const session = exec.agent.session
  let asked
  let decided
  let ambiguous = false
  const stop = ctx.on('session/event', (owner, event) => {
    if (owner !== session) return
    if (event.type === 'approval/asked' && event.data?.toolName === toolName
      && event.data?.callId === exec.callId && event.data?.reason === reason) {
      if (asked !== undefined) ambiguous = true
      asked = event
    } else if (event.type === 'approval/decided' && asked !== undefined
      && event.data?.id === asked.data.id) {
      if (decided !== undefined) ambiguous = true
      decided = event
    }
  })
  try {
    const outcome = await ctx.approval.request({
      agent: exec.agent,
      callId: exec.callId,
      toolName,
      reason,
      signal,
    })
    if (outcome !== 'allowed-once') {
      return { outcome: ['rejected', 'cancelled', 'unavailable'].includes(outcome) ? outcome : 'unavailable' }
    }
    if (signal.aborted) return { outcome: 'cancelled' }
    if (ambiguous || asked === undefined || decided === undefined
      || typeof asked.data.id !== 'string' || asked.data.id.length === 0
      || !Number.isSafeInteger(asked.seq) || !Number.isSafeInteger(decided.seq)
      || asked.seq < 0 || decided.seq <= asked.seq
      || decided.data.outcome !== outcome) {
      throw new Error('approval audit pair is absent, ambiguous, or inconsistent; decision was not sent')
    }
    return {
      outcome,
      audit: {
        request_id: asked.data.id,
        asked_seq: asked.seq,
        decided_seq: decided.seq,
        tool_name: toolName,
        call_id: exec.callId,
        outcome,
      },
    }
  } finally {
    stop()
  }
}

/** Create one registry-ready DSH ToolDefinition with raw, closed JSON schemas. */
export function createApprovalTool(ctx, helper, { approvalTimeoutMs = 120_000, toolNames = 'short' } = {}) {
  if (!Number.isSafeInteger(approvalTimeoutMs) || approvalTimeoutMs < 1) {
    throw new TypeError('approvalTimeoutMs must be a positive safe integer')
  }
  const toolName = toolNames === 'legacy' ? LEGACY_TOOL_NAME : TOOL_NAME
  return {
    name: toolName,
    description: '请求用户在真实前端审阅并批准一个精确的 Kernel 交付请求。只传 approval_id；宿主会展示固定快照并等待审批按钮。拒绝、取消、未回答或快照变化均不会写入批准。此工具不会执行 delivery.apply。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { approval_id: { type: 'string', description: '已创建、待审阅的 exact 交付审批请求 ID。' } },
      required: ['approval_id'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      assertCall(args, exec)
      if (exec.signal.aborted) return { status: 'cancelled', approval_id: args.approval_id }
      const scope = {
        approval_id: args.approval_id,
        session_id: exec.agent.session.id,
        call_id: exec.callId,
      }
      const prepared = preparedSnapshot(await helper.request({ operation: 'prepare', ...scope }, exec.signal))
      if (exec.signal.aborted) return { status: 'cancelled', approval_id: args.approval_id }
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), approvalTimeoutMs)
      const signal = AbortSignal.any([exec.signal, deadline.signal])
      let decision
      try {
        decision = await askWithAudit(ctx, exec, prepared.display_text, toolName, signal)
      } finally {
        clearTimeout(timer)
      }
      if (decision.outcome !== 'allowed-once' || signal.aborted) {
        return {
          status: deadline.signal.aborted && !exec.signal.aborted ? 'unanswered' : decision.outcome,
          approval_id: args.approval_id,
          snapshot_digest: prepared.snapshot_digest,
        }
      }
      // Only the live host-derived grant reaches the human-only helper surface.
      // The helper must compare the current snapshot again before committing.
      const result = await helper.request({
        operation: 'decide',
        ...scope,
        challenge_id: prepared.challenge_id,
        shown_digest: prepared.shown_digest,
        snapshot_digest: prepared.snapshot_digest,
        decision: 'approved',
        dsh_audit: decision.audit,
      }, exec.signal)
      return { status: 'approved', approval_id: args.approval_id, snapshot_digest: prepared.snapshot_digest, result }
    },
  }
}

/** A checker invocation is separate from review, approval, delivery, and release. */
export function createVerificationTool(helper, { toolNames = 'short' } = {}) {
  return {
    name: toolNames === 'legacy' ? 'kernel_verify_candidate' : 'verify',
    description: '对一个 exact candidate_ref 运行宿主预配置的独立验收检查器。脚本、覆盖范围和路径由可信配置固定；结果不等同于用户审批、交付或发布批准。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { candidate_ref: { type: 'object', additionalProperties: true, description: '现有候选制品的完整 exact 引用，保留所有版本和摘要字段。' } },
      required: ['candidate_ref'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'candidate_ref')
        || args.candidate_ref === null || typeof args.candidate_ref !== 'object'
        || Array.isArray(args.candidate_ref) || Object.keys(args.candidate_ref).length === 0) {
        throw new TypeError('only a non-empty exact candidate_ref object is accepted')
      }
      nonempty(exec?.callId, 'host callId')
      nonempty(exec?.agent?.session?.id, 'host session id')
      if (!(exec?.signal instanceof AbortSignal)) throw new TypeError('host AbortSignal is required')
      if (exec.signal.aborted) return { status: 'cancelled' }
      const result = await helper.request({
        operation: 'verify', candidate_ref: args.candidate_ref,
        session_id: exec.agent.session.id, call_id: exec.callId,
      }, exec.signal)
      return { status: 'checked', result }
    },
  }
}
