const sessionKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const sending = new Set()
const pending = new Map()
const embeddedTargets = new Set()
const deniedPrompts = new Set([
  'gateway/bad-request', 'session/not-found', 'session/model-unavailable', 'session/invalid-time-zone',
  'session/attachment-invalid', 'session/writer-held', 'session/conflict',
])

function problem(code, message, details) {
  return Object.assign(new Error(message), { code, ...details })
}

function uncertain(requestId) {
  return problem('NATIVE_SEND_OUTCOME_UNKNOWN', '宿主未确认这次发送。请刷新原对话核对。', { outcome: 'unknown', requestId })
}

function pendingRequest(key) {
  try { return pending.get(key) ?? window.sessionStorage.getItem(key) }
  catch { return pending.get(key) }
}

function savePending(key, requestId) {
  if (requestId) pending.set(key, requestId)
  else pending.delete(key)
  try {
    if (requestId) window.sessionStorage.setItem(key, requestId)
    else window.sessionStorage.removeItem(key)
  } catch { /* A tab without storage still retains the in-memory fence. */ }
}

function displayText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(part => {
    if (part?.type === 'text' && typeof part.text === 'string') return [part.text]
    if (part?.type === 'image') return ['[图片]']
    if (part?.type === 'file') return ['[文件]']
    return []
  }).join('\n')
}

function dialogueEvent(event) {
  return event?.surfaceOp === 'append' && (
    (event.type === 'user/message' && event.data?.source?.kind === 'user') || event.type === 'assistant/message'
  )
}

// Only named, user-facing host records enter the SDK conversation. Stream
// payloads, request headers, compaction and arbitrary extension events stay out.
const activityEvents = new Set(['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch',
  'approval/asked', 'approval/decided', 'turn/end', 'step/end'])
const approvalOutcomes = new Map([
  ['allowed-once', ['completed', '已允许本次调用']], ['rejected', ['denied', '已拒绝']],
  ['cancelled', ['cancelled', '已取消']], ['unavailable', ['unknown', '宿主未取得决定']],
])

function toolActivity(id, name, args, running) {
  const input = typeof args === 'string' ? args : JSON.stringify(args)
  let plan
  if (name === 'exit_plan_mode') {
    try {
      const parsed = typeof args === 'string' ? JSON.parse(args) : args
      if (typeof parsed?.plan === 'string' && /^#\s+\S/.test(parsed.plan.trim())) plan = parsed.plan
    } catch { /* An invalid plan is still a recorded tool call. */ }
  }
  const item = { id, kind: plan ? 'plan' : 'tool', name: name || '工具调用', status: running ? 'running' : 'unknown' }
  if (plan) item.text = plan
  else if (input) item.input = input
  return item
}

function settleTool(item, content, isError, error) {
  item.status = isError === true ? 'failed' : 'completed'
  if (error?.code === 'TOOL_OUTCOME_UNKNOWN') item.status = 'unknown'
  if (error?.code === 'TOOL_NOT_STARTED') item.status = 'cancelled'
  const body = displayText(content)
  const reason = isError === true && typeof error?.reason === 'string' ? error.reason : ''
  if (body || reason) item.result = [body, reason !== body && reason].filter(Boolean).join('\n')
}

function transcript(binding, pending) {
  const messages = []
  const groups = new Map()
  const calls = new Map()
  const approvals = new Map()
  const lastAssistant = new Map()
  const pendingCalls = []
  const running = binding.session.getSnapshot().running === true
  let activeTurn
  let activeStep
  function add(turn, item) {
    let group = groups.get(turn)
    if (!group) {
      group = { id: 'activity:' + turn, role: 'activity', text: '', activity: [] }
      groups.set(turn, group)
      messages.push(group)
    }
    group.activity.push(item)
  }
  for (const entry of binding.eventSource.getSnapshot().entries) {
    const { event } = entry
    if (entry.type === 'transient' || !Number.isSafeInteger(event?.seq)) continue
    const { type, data, surfaceOp } = event
    if (!data) continue
    const turn = Number.isSafeInteger(data.turn) && data.turn > 0 ? data.turn : null
    const step = Number.isSafeInteger(data.step) && data.step > 0 ? data.step : null
    if (turn && (type === 'turn/start' || type === 'step/start' || dialogueEvent(event) ||
        (type === 'tool/call' && surfaceOp == null) || (type === 'tool/result' && surfaceOp === 'append'))) {
      activeTurn = turn
      if (step || type === 'turn/start') activeStep = step
    }
    if (dialogueEvent(event)) {
      const user = type === 'user/message'
      const message = user ? data : data.message
      const text = displayText(message?.content)
      const requestId = user && message.source?.rpcId
      const row = { id: String(event.seq), role: user ? 'user' : 'assistant', text,
        ...(typeof requestId === 'string' ? { requestId } : {}), ...(user ? {} : { complete: false }) }
      if (text) messages.push(row)
      // An interrupted answer remains readable. Only the final model message of
      // a successfully ended turn can supply a project proposal.
      const messageTurn = data.turn === undefined ? activeTurn : turn
      if (!user && messageTurn && entry.type === 'event') {
        if (text && data.interrupted !== true && message?.role === 'assistant' &&
            (message.source == null || message.source.kind === 'model')) lastAssistant.set(messageTurn, row)
        else lastAssistant.delete(messageTurn)
      }
      continue
    }
    if (!activityEvents.has(type) || (type === 'tool/result' ? surfaceOp !== 'append' : surfaceOp != null)) continue
    if (type === 'tool/call' || type === 'tool/result') {
      const result = type === 'tool/result'
      const message = data.message
      const id = result ? message?.toolCallId : data.callId
      if (!turn || !step || typeof id !== 'string' || !id ||
          (result ? message.source?.kind !== 'tool' || message.source.callId !== id : typeof data.name !== 'string' || !data.name)) continue
      const key = JSON.stringify([turn, step, id])
      let call = calls.get(key)
      if (!call) {
        const item = toolActivity(key, data.name, result ? undefined : data.arguments, running)
        call = { turn, step, id, item }
        calls.set(key, call)
        if (pending?.callId === id) pendingCalls.push(call)
        add(turn, item)
      }
      if (result) settleTool(call.item, message.content, message.isError, data.error)
    } else if (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      // PTC events have no turn or step; the root and parent are their scope.
      const root = calls.get(JSON.stringify([activeTurn, activeStep, data.rootCallId]))
      if (!root || root.root || typeof data.subCallId !== 'string' || !data.subCallId || typeof data.name !== 'string' || !data.name) continue
      const parent = calls.get(JSON.stringify([root.turn, root.step, data.parentCallId]))
      if (parent !== root && parent?.root !== root) continue
      const key = JSON.stringify([root.turn, root.step, data.subCallId])
      let child = calls.get(key)
      if (!child) {
        child = { turn: root.turn, step: root.step, id: data.subCallId, root,
          item: toolActivity(key, data.name, data.arguments, running) }
        calls.set(key, child)
        if (pending?.callId === child.id) pendingCalls.push(child)
        add(root.turn, child.item)
      }
      if (child.root === root && type === 'tool/ptc-dispatch') settleTool(child.item, data.content, data.isError, data.error)
    } else if (type === 'approval/asked') {
      if (!activeTurn || typeof data.id !== 'string' || !data.id || typeof data.toolName !== 'string' || !data.toolName) continue
      const key = JSON.stringify([activeTurn, 'approval', data.id])
      if (approvals.has(key)) continue
      const item = { id: key, kind: 'decision', name: data.toolName + ' · 权限确认', status: running ? 'waiting' : 'unknown' }
      const call = calls.get(JSON.stringify([activeTurn, activeStep, data.callId]))
      if (call?.item.name === data.toolName) {
        if (call.item.input) item.input = call.item.input
        call.approval = item
      }
      if (typeof data.reason === 'string' && data.reason) item.text = data.reason
      approvals.set(key, item)
      add(activeTurn, item)
    } else if (type === 'approval/decided') {
      const item = approvals.get(JSON.stringify([activeTurn, 'approval', data.id]))
      const outcome = approvalOutcomes.get(data.outcome)
      if (item && outcome) [item.status, item.result] = outcome
    } else if (type === 'turn/end' || type === 'step/end') {
      for (const [key, call] of calls) {
        if (call.turn !== turn || (type === 'step/end' && call.step !== step)) continue
        if (call.item.status === 'running') call.item.status = 'unknown'
        calls.delete(key)
      }
      if (type === 'turn/end') {
        const last = lastAssistant.get(turn)
        if (entry.type === 'event' && last && Number(last.id) < event.seq && data.reason?.kind === 'completed') last.complete = true
        lastAssistant.delete(turn)
        for (const item of groups.get(turn)?.activity ?? []) {
          if (item.status === 'waiting') item.status = 'unknown'
        }
        activeTurn = null
      }
      activeStep = null
    }
  }
  // The session's pending interaction carries a call id but no turn/step.
  // A reused id cannot safely identify the requested call in this window.
  const matched = pendingCalls.length === 1 ? pendingCalls[0] : null
  if (matched && pending.kind === 'approval' && matched.approval) {
    if (matched.approval.status === 'unknown' && !matched.approval.result) matched.approval.status = 'waiting'
  } else if (matched) {
    add(matched.turn, { id: 'pending:' + matched.item.id, kind: 'decision', status: 'waiting',
      ...(pending.kind === 'approval' ? {} : { waitingFor: pending.kind === 'question' ? 'answer' : 'plan-review' }),
      name: { approval: '等待确认权限', question: '等待回答', 'plan-review': '等待审阅计划' }[pending.kind],
      text: pending.text || matched.item.name })
  }
  return messages
}

function canPrompt(session) {
  return typeof session.prompt === 'function' && typeof session.beginSubmission === 'function'
}

const nonempty = value => typeof value === 'string' && value.trim() ? value : null
const modelIdOf = value => nonempty(value?.id) ?? nonempty(value)

function modelOptions(raw, current) {
  const options = new Map()
  for (const entry of Array.isArray(raw) ? raw : []) {
    const id = modelIdOf(entry)
    if (!id || options.has(id)) continue
    const label = nonempty(entry.label) ?? nonempty(entry.name) ?? id
    const provider = nonempty(entry.provider)
    options.set(id, { id, label, ...(provider ? { provider } : {}) })
    if (options.size === 64) break
  }
  if (!options.size && current) options.set(current, { id: current, label: current })
  return [...options.values()]
}

// The desktop SDK keys routes by both provider and model. Resolve the chosen
// option against this session's live directory again at the point of dispatch.
const routeId = (provider, model) => encodeURIComponent(provider) + '/' + model
function* directoryModels(state) {
  for (const group of Array.isArray(state?.groups) ? state.groups : []) {
    if (!nonempty(group?.id) || !Array.isArray(group.models)) continue
    for (const model of group.models) {
      if (nonempty(model?.id)) yield { group, model, id: routeId(group.id, model.id) }
    }
  }
}

export function dshSessionControls(target, session, modelDirectories) {
  let directory
  try { directory = modelDirectories?.directoryFor(target) }
  catch { /* Some hosts have no model projection for this binding. */ }
  const store = directory?.store
  const state = store?.getSnapshot()
  const current = state?.current
  const models = []
  for (const { group, model, id } of directoryModels(state)) {
    models.push({ id, label: model.name, provider: group.id })
    if (models.length === 64) break
  }
  // A failed selection can leave a resolved catalog available for a new choice.
  const selectable = state => state?.status === 'ready' || (state?.status === 'error' && typeof state.routable === 'boolean')
  function select(id) {
    const latest = store.getSnapshot()
    if (!selectable(latest)) return false
    for (const row of directoryModels(latest)) {
      if (row.id !== id) continue
      const same = latest.current?.provider === row.group.id && latest.current.model === row.model.id
      const reasoningEffort = (same ? latest.current.reasoningEffort : null) ?? row.model.reasoning?.defaultEffort
      return directory.select({ provider: row.group.id, model: row.model.id, ...(reasoningEffort ? { reasoningEffort } : {}) })
    }
    return false
  }
  return {
    model: nonempty(current?.provider) && nonempty(current.model) ? routeId(current.provider, current.model) : null,
    models,
    modelStore: store,
    setModel: selectable(state) && models.length && typeof directory.select === 'function' ? select : null,
    compact: typeof session.command === 'function' ? async () => {
      const result = await session.command('/compact')
      if (result?.ok === false) return result
      if (result?.ok !== true || typeof result.value?.matched !== 'boolean') throw new Error('Missing command receipt')
      return result.value.matched
    } : null,
  }
}

async function optionalModelRead(owner, method, ...args) {
  try { return await owner[method]?.(...args) }
  catch { return null }
}

async function hostWrite(action, kind) {
  const name = kind === 'MODEL' ? '切换模型' : '压缩对话'
  const rejected = () => problem('NATIVE_' + kind + '_REJECTED', '宿主拒绝了' + name + '。')
  const unknown = () => problem('NATIVE_' + kind + '_OUTCOME_UNKNOWN', '宿主未确认' + name + '。请刷新原对话核对。', { outcome: 'unknown' })
  let result
  try { result = await action() }
  catch (error) { throw deniedPrompts.has(error?.code) ? rejected() : unknown() }
  if (result?.ok === false && result.error?.code && !deniedPrompts.has(result.error.code)) throw unknown()
  if (result === false || result?.ok === false || result?.accepted === false || result?.value?.accepted === false) {
    throw rejected()
  }
}

/** Borrow DSH's real Session binding without navigating its main chat view. */
export function createNativeConversation({ sessions, sessionStatus, sessionId, directory, projectId, storeId, signal,
  currentScope, scopeCanWrite, base, renderEmbedded, workspaceState, scopeUpdates, hostControls }) {
  if (typeof sessions?.retain !== 'function') return undefined
  const authorizations = new Map()
  const watches = new Map()
  const readOnlyTargets = new Set()
  const keyFor = target => 'xiaobai:native-submit:' + JSON.stringify([projectId, storeId, directory, target])
  const unavailable = () => problem('NATIVE_SESSION_UNAVAILABLE', '无法打开此项目对话。')
  const scopeChanged = () => problem('HOST_SESSION_CHANGED', '请从已核对的当前项目会话继续。')
  const historyFailed = () => problem('NATIVE_HISTORY_UNAVAILABLE', '暂时无法读取原生对话历史。')
  const readOnly = () => problem('NATIVE_SESSION_FORBIDDEN', '当前会话没有回复权限。')
  const conflicting = () => problem('NATIVE_ALREADY_OPEN', '此会话的原生输入已在宿主主区打开。')
  const unavailableEmbed = () => problem('NATIVE_EMBED_UNAVAILABLE', '原生对话组件暂时无法打开。')
  const retainInfo = target => sessions.retainInfo?.(target)
  const independent = target => target !== sessionId && !(retainInfo(target)?.getSnapshot()?.retainedBy?.mainView > 0)
  const canMount = target => independent(target) && scopeCanWrite() && !archived(target) && !readOnlyTargets.has(target)

  function pendingInteraction(target) {
    const interaction = sessionStatus?.getSnapshot()?.get(target)?.pendingInteraction
    if (interaction?.sessionId !== target || interaction.review !== undefined ||
        !['approval', 'question', 'plan-review'].includes(interaction.kind)) return null
    const intent = interaction.kind === 'plan-review' ? interaction.questions?.[0]?.intent : null
    if (intent?.callId && interaction.callId && intent.callId !== interaction.callId) return null
    const id = interaction.callId || (intent?.kind === 'plan-review' && intent.callId)
    if (typeof id !== 'string' || !id) return null
    const prompt = interaction.kind === 'approval' ? interaction.reason : Array.isArray(interaction.questions)
      ? interaction.questions.map(item => item?.question).filter(text => typeof text === 'string').join('\n') : null
    return { kind: interaction.kind, callId: id, text: typeof prompt === 'string' ? prompt : '' }
  }

  function archived(target) {
    const ids = workspaceState?.getSnapshot()?.archivedSessionIds
    return Array.isArray(ids) && (ids.includes(target) || ids.includes(sessionId))
  }

  function authorizeScope(target) {
    if (!currentScope()) throw scopeChanged()
    if (typeof target !== 'string' || !sessionKey.test(target)) throw unavailable()
    if (authorizations.has(target)) return authorizations.get(target)
    const params = new URLSearchParams({ session: sessionId, target })
    if (projectId && storeId) {
      params.set('projectId', projectId)
      params.set('storeId', storeId)
    }
    const request = (async () => {
      const response = await fetch(base + '/native-conversation-scope?' + params, { credentials: 'same-origin', signal })
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) {
          for (const watch of watches.get(target) ?? []) watch.close()
        }
        throw problem(data?.code, data?.reason || '无法核对当前项目对话。', { status: response.status })
      }
      if (data?.sessionId !== target || data.directory !== directory
        || data.projectId !== (projectId ?? null) || data.storeId !== (storeId ?? null)) throw scopeChanged()
      if (!currentScope()) throw scopeChanged()
      const writable = data.writable === true
      if (writable) readOnlyTargets.delete(target)
      else readOnlyTargets.add(target)
      return { writable, outlineStatus: data.outlineStatus }
    })().finally(() => authorizations.delete(target))
    authorizations.set(target, request)
    return request
  }

  const authorize = async target => (await authorizeScope(target)).writable

  function checkBinding(target, binding) {
    const snapshot = binding?.session?.getSnapshot()
    if (!currentScope()) throw scopeChanged()
    if (binding?.sessionId !== target || snapshot?.sessionId !== target || snapshot.removed || snapshot.subagent) throw unavailable()
    if (snapshot.openState !== 'open' || !binding.eventSource) throw historyFailed()
    return snapshot
  }

  async function withBinding(target, use) {
    const writable = await authorize(target)
    const reference = sessions.retain(target, { source: 'xiaobaiWorkbench', signal })
    try {
      const binding = await reference.ready
      const snapshot = checkBinding(target, binding)
      for (const watch of watches.get(target) ?? []) watch.open(true)
      return await use(binding, snapshot, writable)
    } finally {
      reference.release()
    }
  }

  function reconcile(target, messages) {
    const key = keyFor(target)
    const requestId = pendingRequest(key)
    if (requestId && messages.some(message => message.requestId === requestId)) savePending(key, null)
  }

  function controlsFor(target, session) {
    const sdk = hostControls?.(target, session)
    const setModel = typeof session.setModel === 'function' ? session.setModel.bind(session)
      : typeof sessions.setModel === 'function' ? id => sessions.setModel(target, id) : sdk?.setModel
    const compact = typeof session.compact === 'function' ? session.compact.bind(session)
      : typeof sessions.compact === 'function' ? () => sessions.compact(target) : sdk?.compact
    return { sdk, setModel, compact }
  }

  async function readWindow(target, binding, snapshot, writable) {
    const { session } = binding
    const { sdk, setModel, compact } = controlsFor(target, session)
    const model = modelIdOf(snapshot.modelId) ?? modelIdOf(snapshot.model)
      ?? modelIdOf(await optionalModelRead(session, 'getModel')) ?? sdk?.model ?? null
    const raw = snapshot.availableModels ?? snapshot.models ?? await optionalModelRead(session, 'getModels')
      ?? await optionalModelRead(sessions, 'getModels', target) ?? await optionalModelRead(sessions, 'getModels') ?? sdk?.models
    const models = modelOptions(raw, model)
    checkBinding(target, binding)
    const messages = transcript(binding, pendingInteraction(target))
    reconcile(target, messages)
    const pendingRequestId = pendingRequest(keyFor(target))
    const writableScope = writable && !archived(target) && scopeCanWrite()
    return { sessionId: target, messages, hasMore: snapshot.hasMore,
      running: snapshot.running === true, canSend: writableScope && canPrompt(session), model, models, canMount: canMount(target),
      canSetModel: Boolean(writableScope && setModel && models.length), canCompact: Boolean(writableScope && (compact || canPrompt(session))),
      ...(pendingRequestId ? { pendingRequestId } : {}) }
  }

  async function mount(target, seat, { signal: caller, onUnavailable } = {}) {
    if (target === sessionId) throw conflicting()
    if (!scopeCanWrite()) throw scopeChanged()
    const lifetime = new AbortController()
    const linked = AbortSignal.any([lifetime.signal, signal, ...(caller ? [caller] : [])])
    let reference, mounted, offWorkspace, offRetention, offSession, offScope
    let stopped = false
    const close = () => {
      if (stopped) return
      stopped = true
      linked.removeEventListener('abort', close)
      lifetime.abort()
      offWorkspace?.()
      offRetention?.()
      offSession?.()
      offScope?.()
      const release = () => {
        if (reference) {
          reference.release()
          embeddedTargets.delete(target)
        }
      }
      if (mounted) void Promise.resolve().then(() => mounted.dispose()).then(release, release)
      else release()
    }
    linked.addEventListener('abort', close, { once: true })
    const invalidate = error => {
      if (stopped) return
      close()
      onUnavailable?.(error)
    }
    const checkScope = () => {
      if (!scopeCanWrite()) invalidate(scopeChanged())
      else if (archived(target)) invalidate(readOnly())
      else if (!independent(target)) invalidate(conflicting())
    }
    try {
      linked.throwIfAborted()
      const writable = await authorize(target)
      linked.throwIfAborted()
      if (!scopeCanWrite()) throw scopeChanged()
      if (!independent(target)) throw conflicting()
      if (!writable || archived(target)) throw readOnly()
      if (embeddedTargets.has(target)) throw unavailableEmbed()
      reference = sessions.retain(target, { source: 'xiaobaiWorkbench', signal: linked })
      embeddedTargets.add(target)
      const binding = await reference.ready
      linked.throwIfAborted()
      checkBinding(target, binding)
      if (!canPrompt(binding.session)) throw readOnly()
      const reauthorize = () => {
        checkScope()
        if (!stopped) void authorize(target).then(writable => {
          if (!writable) invalidate(readOnly())
        }, invalidate)
      }
      offWorkspace = workspaceState?.subscribe(reauthorize)
      offRetention = retainInfo(target)?.subscribe(checkScope)
      offSession = binding.session.subscribe(() => {
        if (binding.session.getSnapshot().removed) invalidate(unavailable())
      })
      offScope = scopeUpdates?.(reauthorize)
      checkScope()
      linked.throwIfAborted()
      mounted = renderEmbedded({ target, reference, seat, signal: linked })
      await mounted.ready
      linked.throwIfAborted()
      if (!await authorize(target)) throw readOnly()
      checkScope()
      linked.throwIfAborted()
      return close
    } catch (error) {
      close()
      throw error
    }
  }

  // Reserve the same slot before authorizing either action. The command
  // fallback gets the same queue receipt and reconciliation as any reply.
  async function submit(target, text, preferNativeCompact = false, onRequest) {
    if (!scopeCanWrite()) throw scopeChanged()
    if (typeof text !== 'string' || !text.trim()) throw problem('INVALID_INPUT', '请输入回复内容。')
    const key = keyFor(target)
    if (sending.has(key)) throw problem('NATIVE_SEND_IN_PROGRESS', '正在等待原生宿主接收回复。', { notAttempted: true })
    sending.add(key)
    let attempted = false
    try {
      return await withBinding(target, async (binding, _snapshot, writable) => {
        if (!scopeCanWrite()) throw scopeChanged()
        if (!writable || archived(target)) throw readOnly()
        const { session } = binding
        const compact = preferNativeCompact && controlsFor(target, session).compact
        if (!compact && !canPrompt(session)) {
          if (preferNativeCompact) throw problem('NATIVE_COMPACT_UNAVAILABLE', '宿主没有提供对话压缩。')
          throw readOnly()
        }
        if (pendingRequest(key)) reconcile(target, transcript(binding))
        const earlier = pendingRequest(key)
        if (earlier) throw Object.assign(uncertain(earlier), { notAttempted: true })
        if (compact) {
          attempted = true
          await hostWrite(compact, 'COMPACT')
          return { sessionId: target, accepted: true, mode: 'native' }
        }
        const submission = session.beginSubmission({ mode: 'queue', text, attachments: [] })
        const requestId = submission.requestId
        if (typeof requestId !== 'string' || !requestId) {
          submission.abandon?.()
          throw problem('NATIVE_SEND_UNAVAILABLE', '宿主未提供可核对的发送编号。', { notAttempted: true })
        }
        if (onRequest?.(requestId) === false) {
          submission.abandon?.()
          throw problem('NATIVE_SEND_UNAVAILABLE', '标签页无法保存原发送编号。', { notAttempted: true })
        }
        savePending(key, requestId)
        let result
        try {
          attempted = true
          result = await session.prompt([{ type: 'text', text }], 'queue', undefined, requestId)
        } catch {
          submission.abandon?.()
        }
        if ((result?.ok === true && result.value?.accepted === true)
          || transcript(binding).some(message => message.requestId === requestId)) {
          savePending(key, null)
          return { sessionId: target, accepted: true, requestId, ...(preferNativeCompact ? { mode: 'command' } : {}) }
        }
        if (result?.ok === false && deniedPrompts.has(result.error?.code)) {
          savePending(key, null)
          throw problem('NATIVE_SEND_REJECTED', '原生宿主拒绝了本次回复。请核对对话及模型状态。', { notAttempted: true })
        }
        throw uncertain(requestId)
      })
    } catch (error) {
      if (!attempted) throw Object.assign(error, { notAttempted: true })
      throw error
    } finally {
      sending.delete(key)
    }
  }

  return {
    ...(typeof renderEmbedded === 'function' ? { presentation:'embedded', canMount, mount } : {}),
    registersRequestBeforeSend: true,
    verify: authorize,
    async canDiscover(target) {
      const { writable, outlineStatus } = await authorizeScope(target)
      return writable && outlineStatus !== 'unavailable' && scopeCanWrite()
    },
    read(target) {
      return withBinding(target, (binding, snapshot, writable) => readWindow(target, binding, snapshot, writable))
    },
    loadOlder(target) {
      return withBinding(target, async (binding, snapshot, writable) => {
        if (!snapshot.hasMore) return readWindow(target, binding, snapshot, writable)
        if (typeof binding.session.loadOlder !== 'function') throw historyFailed()
        const before = binding.eventSource.getSnapshot().entries[0]?.event?.seq
        await binding.session.loadOlder()
        const after = checkBinding(target, binding)
        if (after.hasMore && binding.eventSource.getSnapshot().entries[0]?.event?.seq === before) throw historyFailed()
        return readWindow(target, binding, after, writable)
      })
    },
    subscribe(target, refresh) {
      let stopped = false
      let opening = false
      let reference
      let offHistory
      let offStatus
      let offModels
      let offInteraction
      let offRetention
      let scheduled = false
      const notify = () => {
        if (scheduled) return
        scheduled = true
        queueMicrotask(() => {
          scheduled = false
          if (!stopped && currentScope()) refresh()
        })
      }
      const close = () => {
        offHistory?.()
        offStatus?.()
        offModels?.()
        offInteraction?.()
        offRetention?.()
        reference?.release()
        offHistory = undefined
        offStatus = undefined
        offModels = undefined
        offInteraction = undefined
        offRetention = undefined
        reference = undefined
      }
      function openWatch(authorized) {
        if (stopped || opening || reference) return
        opening = true
        void (async () => {
          if (!authorized) await authorize(target)
          if (stopped) return
          const held = reference = sessions.retain(target, { source: 'xiaobaiWorkbench', signal })
          const binding = await held.ready
          if (stopped || reference !== held) return
          let previous = checkBinding(target, binding)
          offModels = hostControls?.(target, binding.session)?.modelStore?.subscribe(notify)
          let previousIndependent = independent(target)
          offRetention = retainInfo(target)?.subscribe(() => {
            // Reads temporarily retain the session. Only main-view ownership affects embedding.
            const next = independent(target)
            if (next === previousIndependent) return
            previousIndependent = next
            notify()
          })
          let previousPending = pendingInteraction(target)
          offInteraction = sessionStatus?.subscribe(() => {
            const next = pendingInteraction(target)
            if (next?.kind !== previousPending?.kind || next?.callId !== previousPending?.callId || next?.text !== previousPending?.text) notify()
            previousPending = next
          })
          offHistory = binding.eventSource.subscribe(() => {
            const change = binding.eventSource.getSnapshot().change
            if (change.kind !== 'append' || change.entries.some(({ event }) => dialogueEvent(event) || activityEvents.has(event?.type))) notify()
          })
          offStatus = binding.session.subscribe(() => {
            const latest = binding.session.getSnapshot()
            if (latest.openState !== previous.openState || latest.running !== previous.running || latest.removed !== previous.removed
              || latest.model !== previous.model || latest.modelId !== previous.modelId || latest.availableModels !== previous.availableModels
              || latest.models !== previous.models) notify()
            previous = latest
            if (latest.removed) close()
          })
          notify()
        })().catch(close).finally(() => { opening = false })
      }
      const watch = { open: openWatch, close }
      const targetWatches = watches.get(target) ?? new Set()
      targetWatches.add(watch)
      watches.set(target, targetWatches)
      const release = () => {
        if (stopped) return
        stopped = true
        close()
        targetWatches.delete(watch)
        if (!targetWatches.size) watches.delete(target)
        signal.removeEventListener('abort', release)
      }
      signal.addEventListener('abort', release, { once: true })
      openWatch(false)
      return release
    },
    async setModel(target, modelId) {
      if (!scopeCanWrite()) throw scopeChanged()
      if (!nonempty(modelId)) throw problem('INVALID_INPUT', '请选择模型。')
      return withBinding(target, async (binding, _snapshot, writable) => {
        if (!scopeCanWrite()) throw scopeChanged()
        if (!writable || archived(target)) throw readOnly()
        const { setModel } = controlsFor(target, binding.session)
        if (!setModel) throw problem('NATIVE_MODEL_UNAVAILABLE', '宿主没有提供模型切换。')
        await hostWrite(() => setModel(modelId), 'MODEL')
        return { sessionId: target, model: modelId, accepted: true }
      })
    },
    compact(target) {
      return submit(target, '/compact', true)
    },
    send(target, text, onRequest) {
      return submit(target, text, false, onRequest)
    },
  }
}
