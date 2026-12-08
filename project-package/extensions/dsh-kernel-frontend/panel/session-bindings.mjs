const accepted = new Set(['accepted', 'committed'])
const commandNames = new Set(['command', 'mcp__kernel__command', 'mcp__kernel__kernel_command'])
const archiveLimit = 8 * 1024 * 1024
const eventLimit = 5000
const bindingCommands = new Map([
  ['task.create', { type: 'task', marker: 'task_created_in_call' }],
  ['requirement.save', { type: 'requirement', marker: 'requirement_saved_in_call' }],
])

function parse(value) {
  if (typeof value !== 'string' || value.length > 8000) return null
  try { return JSON.parse(value) } catch { return null }
}

function projectBindings(events, { projectId, storeId }) {
  const calls = new Map()
  const tasks = new Map()
  const requirements = new Map()
  const unverifiedTasks = new Set()
  const unverifiedRequirements = new Set()
  let inputTruncated = false
  for (const event of events) {
    const { data } = event
    if (event.type === 'tool/call' && commandNames.has(data?.name)) {
      if (typeof data.arguments === 'string' && data.arguments.length > 8000) inputTruncated = true
      const request = parse(data.arguments)
      if (bindingCommands.has(request?.command) && typeof request.idempotency_key === 'string') {
        calls.set(data.callId, { command: request.command, key: request.idempotency_key })
      }
      continue
    }
    if (event.type !== 'tool/result') continue
    const result = data?.message
    const call = calls.get(result?.toolCallId)
    if (!call || result.isError !== false || result.source?.callId !== result.toolCallId) continue
    calls.delete(result.toolCallId)
    const { type, marker } = bindingCommands.get(call.command)
    for (const content of result.content ?? []) {
      if (content.type !== 'text') continue
      const body = parse(content.text)
      if (typeof content.text === 'string' && content.text.length > 8000) inputTruncated = true
      const receipt = body?.receipt
      if (receipt?.command !== call.command || !accepted.has(receipt.status)
          || receipt.store_id !== storeId || receipt.idempotency_key !== call.key) continue
      for (const ref of receipt.object_refs ?? []) {
        if (ref.project_id !== projectId || ref.object_type !== type || typeof ref.object_id !== 'string') continue
        if (type === 'task') {
          if (body[marker] === true) tasks.set(ref.object_id, { taskId: ref.object_id, receiptKey: call.key })
          else unverifiedTasks.add(ref.object_id)
        } else if (typeof ref.revision_id === 'string') {
          const key = JSON.stringify([ref.object_id, ref.revision_id])
          if (body[marker] === true) requirements.set(key, { ref, receiptKey: call.key })
          else unverifiedRequirements.add(key)
        }
      }
    }
  }
  const unknown = inputTruncated || tasks.size > 60 || requirements.size > 60
    || [...unverifiedTasks].some(id => !tasks.has(id))
    || [...unverifiedRequirements].some(key => !requirements.has(key))
  return {
    taskReceipts: [...tasks.values()].slice(-60),
    requirementReceipts: [...requirements.values()].slice(-60),
    bindingCoverage: unknown ? 'unknown' : 'verified',
  }
}

export function projectSessionReceipts(events, project) {
  return projectBindings(events, project).taskReceipts
}

export function createSessionBindingReader(persistence, project) {
  const cache = new Map()
  return async function readSessionBinding(sessionId, stat, signal) {
    const title = stat.header?.title ?? stat.title ?? sessionId
    const item = { id: sessionId, title, status: 'unknown', bindingCoverage: 'unknown', taskReceipts: [], requirementReceipts: [] }
    if (stat.header?.isSeeded || !Number.isSafeInteger(stat.sizeBytes) || stat.sizeBytes > archiveLimit
        || (stat.eventCount != null && (!Number.isSafeInteger(stat.eventCount) || stat.eventCount > eventLimit))) return item
    const cached = cache.get(sessionId)
    if (cached?.revision === stat.revision && stat.revision != null) {
      return { ...item, ...cached.binding }
    }
    const reader = await persistence.open(sessionId, 'read', { signal })
    try {
      const { events } = await reader.read(0, eventLimit + 1, { signal })
      if (events.length > eventLimit || (stat.eventCount != null && events.length < stat.eventCount)) return item
      const binding = projectBindings(events, project)
      if (cache.size >= 16) cache.delete(cache.keys().next().value)
      cache.set(sessionId, { revision: stat.revision, binding })
      return { ...item, ...binding }
    } finally {
      await reader.close()
    }
  }
}
