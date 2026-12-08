const CONFIRM = '确认此版本'
const KEEP = '保留草稿'

function ref(value) {
  if (typeof value?.object_id !== 'string' || typeof value?.revision_id !== 'string') {
    throw new Error('Kernel review has no exact reference')
  }
  return `${value.object_id}@${value.revision_id}`
}

function display(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[<>`\[\]\\]/g, '\\$&')
}

function dispatchDetail(snapshot) {
  const { review } = snapshot
  return [
    `任务 ${display(review.title)}`,
    `派发草稿 ${ref(snapshot.draft_ref)}`,
    `方案 ${ref(review.design_ref)}`,
    `需求 ${review.requirement_refs.map(ref).join('、')}`,
    `验收 ${review.acceptance_refs.map(ref).join('、')}`,
    `环境 ${ref(review.environment_ref)}`,
    `可写范围 ${review.write_paths.map(display).join('、') || '无'}`,
    ...review.strategies.map(item => `分支 ${display(item.title ?? item.id)}（${display(item.id)}）`),
    `草稿摘要 ${snapshot.baseline_digest}`,
  ].join('\n\n')
}

function designDetail(snapshot) {
  const { option, rationale, requirement_refs: requirements, interface_refs: interfaces } = snapshot.review
  return [
    `方案草稿 ${ref(snapshot.draft_ref)}`,
    `方案 ${display(option.title ?? option.strategy_id)}`,
    display(rationale),
    display(option.hypothesis),
    ...(option.risks ?? []).map(value => `注意 ${display(value)}`),
    `需求 ${requirements.map(ref).join('、')}`,
    interfaces.length ? `接口 ${interfaces.map(ref).join('、')}` : '',
    `决策 ${ref(snapshot.decision_ref)}`,
    `草稿摘要 ${snapshot.digest}`,
  ].filter(Boolean).join('\n\n')
}

export async function reviewNativeCommand(transport, questions, args, exec) {
  const action = args.command
  const dispatch = action === 'dispatch.confirm'
  if (!dispatch && action !== 'design.confirm') return args
  if (typeof questions?.ask !== 'function' || typeof exec.callId !== 'string') {
    throw new Error('此宿主未接入版本确认卡，草稿仍待确认。')
  }
  const result = await transport.call('kernel_native_review', args.payload, exec.signal)
  if (result.isError) throw new Error(result.content?.[0]?.text ?? '当前版本无法审阅。')
  const snapshot = result.structuredContent
  if (snapshot?.schema !== (dispatch ? 'dispatch-confirmation/1' : 'design-review/1')) {
    throw new Error('Kernel 没有返回可审阅的版本。')
  }
  if (dispatch && snapshot.confirmation_payload?.snapshot_token !== args.payload.snapshot_token) {
    throw new Error('派发草稿已变化，请重新审阅。')
  }
  const detail = dispatch ? dispatchDetail(snapshot) : designDetail(snapshot)
  const id = 'kernel-review'
  const title = dispatch ? '派发确认' : '设计确认'
  const timeout = AbortSignal.timeout(120_000)
  const signal = AbortSignal.any([exec.signal, timeout])
  let answer
  try {
    answer = await questions.ask({
      agent: exec.agent, signal, wait: { callId: exec.callId },
      questions: [{
        id, header: title, question: `确认下列${dispatch ? '派发计划' : '设计方案'}？`, detail,
        options: [{ label: KEEP }, { label: CONFIRM }],
      }],
    })
  } catch (error) {
    if (!signal.aborted) {
      throw new Error('当前确认卡无法打开或读取，请重新打开当前版本审阅。', { cause: error })
    }
  }
  if (signal.aborted) {
    if (timeout.aborted && signal.reason === timeout.reason) {
      throw new Error('确认等待已超时，请重新打开当前版本审阅。')
    }
    throw new Error('确认等待已取消，请重新打开当前版本审阅。')
  }
  const replies = answer?.answers
  const pick = Array.isArray(replies) && replies.length === 1 ? replies[0] : undefined
  const choice = pick?.id === id && !pick.custom && Array.isArray(pick.selected)
    && pick.selected.length === 1 ? pick.selected[0] : undefined
  if (choice === KEEP) {
    throw new Error('用户保留了草稿，本次确认没有提交。')
  }
  if (choice !== CONFIRM) {
    throw new Error('没有收到有效确认，请重新打开当前版本审阅。')
  }
  if (dispatch) return args
  const expected = (args.expected_heads ?? []).filter(head =>
    head.object_ref?.object_type !== 'design' || head.object_ref.object_id !== snapshot.draft_ref.object_id
      || head.pointer_name !== 'current')
  return { ...args, expected_heads: [...expected, snapshot.expected_head] }
}
