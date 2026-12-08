import { realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { modelBasisProposal, modelModuleProposal } from '../../hannes-workbench/client/module-ide/module-proposals.js'
import { completedAutomaticImport, completedImportProposal } from './import-analysis.mjs'

const sessionLimit = 4
const eventLimit = 5000
const archiveLimit = 8 * 1024 * 1024
const resultLimit = 16
const fileLimit = 8
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const terminalReasons = new Set(['completed', 'aborted', 'error', 'blocked', 'max-tokens', 'interrupted'])
const mutations = new Set(['write', 'edit', 'str_replace_editor'])
const todoStates = new Set(['pending', 'in_progress', 'completed'])

export function workspacePathKey(path) {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path
}

export async function sessionDirectory(snapshot) {
  const cwd = snapshot?.header?.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null
  return realpath(cwd).catch(() => null)
}

export async function boundSession(snapshot, workspace) {
  const directory = await sessionDirectory(snapshot)
  return directory !== null && workspacePathKey(directory) === workspacePathKey(workspace)
}

function relativeFile(root, path) {
  if (typeof path !== 'string' || !path.trim() || path.length > 1024
    || /[\u0000-\u001f]/.test(path) || path.split(/[\\/]/).includes('..')) return null
  const file = relative(root, resolve(root, path))
  if (!file || isAbsolute(file) || file === '..' || file.startsWith('..' + sep)
    || /[:\\]/.test(file.split(sep).join('/'))) return null
  return file.split(sep).join('/')
}

function cursor(session, result = null) {
  const sessionKey = session && [session.header.createdAt, session.header.id]
  const resultKey = result && [result.endedAt, result.sessionId, result.endSeq]
  return Buffer.from(JSON.stringify([sessionKey, resultKey])).toString('base64url')
}

export function readHostResultCursor(raw) {
  if (raw == null) return undefined
  if (!/^[A-Za-z0-9_-]{1,448}$/.test(raw)) return null
  try {
    const keys = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!Array.isArray(keys) || keys.length !== 2 || keys.every(key => key === null)) return null
    const [session, result] = keys
    const validKey = key => Array.isArray(key) && Number.isSafeInteger(key[0]) && key[0] >= 0
      && typeof key[1] === 'string' && id.test(key[1])
    if (session !== null && (!validKey(session) || session.length !== 2)) return null
    if (result !== null && (!validKey(result) || result.length !== 3 || !Number.isSafeInteger(result[2]) || result[2] < 0)) return null
    return {
      session: session && { header: { createdAt: session[0], id: session[1] } },
      result: result && { endedAt: result[0], sessionId: result[1], endSeq: result[2] },
    }
  } catch { return null }
}

function bySession(left, right) {
  return right.header.createdAt - left.header.createdAt || compareId(left.header.id, right.header.id)
}

function compareId(left, right) {
  return left === right ? 0 : left < right ? -1 : 1
}

function byResult(left, right) {
  return right.endedAt - left.endedAt || compareId(left.sessionId, right.sessionId) || right.endSeq - left.endSeq
}

function existingSession(snapshot) {
  const header = snapshot?.header
  return typeof header?.id === 'string' && id.test(header.id) && Number.isSafeInteger(header.createdAt)
    && header.createdAt >= 0 && header.origin !== 'subagent' && !(header.delegationDepth > 0)
}

function boundedText(value, size) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, size).replace(/[\uD800-\uDBFF]$/, '')
}

function requestAt(event, includeDialogue, includeContent, requestOffset) {
  const content = event.data.content
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : ''
  const limit = includeContent ? 6000 : 320
  const excerpt = includeContent ? text.slice(requestOffset, requestOffset + limit).replace(/[\uD800-\uDBFF]$/, '') : boundedText(text, limit)
  return { seq: event.seq, text: excerpt,
    ...(includeDialogue ? { digest: createHash('sha256').update(text, 'utf8').digest('hex') } : {}),
    ...(includeContent ? { truncated: requestOffset + excerpt.length < text.length } : {}) }
}

function newTurn(turn) {
  return { turn, request: null, presented: new Map(), modified: new Map(), reads: new Map(), calls: new Map(), todos: null }
}

function mutationPath(call, meta) {
  if (call.name !== 'str_replace_editor' && typeof meta?.path === 'string') return meta.path
  if (typeof call.arguments !== 'string' || call.arguments.length > 128 * 1024) return null
  // Some DSH releases persist the path only on the successful call's arguments.
  let args
  try { args = JSON.parse(call.arguments) } catch { return null }
  if (call.name === 'write' && typeof args?.content === 'string') return args.file_path
  if (call.name === 'edit' && typeof args?.old_string === 'string' && args.old_string
    && typeof args.new_string === 'string' && args.new_string !== args.old_string) return args.file_path
  if (call.name === 'str_replace_editor' && ['create', 'str_replace', 'insert'].includes(args?.command)) return args.path
  return null
}

function recordResult(active, event, root) {
  const { data, seq } = event
  const message = data.message
  const call = active.calls.get(message?.toolCallId)
  if (event.surfaceOp !== 'append' || !call || call.step !== data.step || message.source?.kind !== 'tool'
    || message.source?.callId !== message.toolCallId) return
  active.calls.delete(message.toolCallId)
  if (message.isError !== false) return
  const path = relativeFile(root, call.name === 'read' ? data.meta?.path : mutationPath(call, data.meta))
  if (!path) return
  const key = workspacePathKey(path)
  if (mutations.has(call.name)) {
    active.modified.set(key, { path, seq, kind: 'modified' })
  } else if (call.name === 'read') {
    const { offset, lines, totalLines } = data.meta
    const full = offset === 1 && Array.isArray(lines) && Number.isSafeInteger(totalLines) && lines.length === totalLines
    active.reads.set(key, { seq, full })
  }
}

function endedResult(active, event, sessionId, includeDialogue, includeContent) {
  const reason = event.data.reason?.kind
  if (!active.request || !terminalReasons.has(reason) || !Number.isSafeInteger(event.time) || event.time < 0) return null
  const files = active.presented.size ? active.presented : active.modified
  if (!includeDialogue && !files.size && reason === 'completed' && !active.todos?.items.length) return null
  const artifacts = Array.from(files, ([key, file]) => {
    const read = active.reads.get(key)
    const mutation = active.modified.get(key)
    return { ...file, readback: read && (!mutation || read.seq > mutation.seq) ? read : null }
  }).slice(0, fileLimit)
  return { sessionId, turn: active.turn, endSeq: event.seq, endedAt: event.time,
    hostState: reason, request: active.request, artifacts, todos: active.todos, filesTruncated: files.size > fileLimit,
    ...(includeDialogue ? { textSeq: active.textSeq ?? null, textDigest: active.textDigest ?? null } : {}),
    ...(includeContent ? { answerText: active.answerText ?? '', answerTruncated: active.answerTruncated ?? false } : {}) }
}

export function projectHostTurns(events, sessionId, root, { includeDialogue = false, includeContent = false, requestOffset = 0 } = {}) {
  let active
  const results = []
  for (const event of events) {
    const { data, type, seq } = event
    if (!data || !Number.isSafeInteger(seq)) continue
    if (type === 'turn/start' && Number.isSafeInteger(data.turn) && data.turn > 0) {
      active = newTurn(data.turn)
      continue
    }
    if (!active || (data.turn !== undefined && data.turn !== active.turn)) continue
    if (type === 'user/message' && event.surfaceOp === 'append' && data.role === 'user' && data.source?.kind === 'user') {
      active.request = requestAt(event, includeDialogue, includeContent, requestOffset)
    } else if (includeDialogue && type === 'assistant/message' && event.surfaceOp === 'append') {
      const message = data.message ?? data
      const content = message.content
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : ''
      if (message.role === 'assistant' && text.trim()) {
        active.textSeq = seq
        active.textDigest = createHash('sha256').update(text, 'utf8').digest('hex')
        if (includeContent) {
          active.answerText = boundedText(text, 6000)
          active.answerTruncated = text.trim().length > 6000
        }
      }
    } else if (type === 'tool/call' && data.turn === active.turn && typeof data.callId === 'string'
      && (data.name === 'read' || mutations.has(data.name))) {
      active.calls.set(data.callId, { name: data.name, step: data.step, arguments: data.arguments })
    } else if (type === 'tool/result' && data.turn === active.turn) {
      recordResult(active, event, root)
    } else if (type === 'deliverables/presented' && data.turn === active.turn && Array.isArray(data.files)) {
      for (const file of data.files) {
        const path = relativeFile(root, file?.path)
        if (path) active.presented.set(workspacePathKey(path), {
          path, seq, kind: 'presented', description: boundedText(file.description, 160),
        })
      }
    } else if (type === 'todo/write' && Array.isArray(data.todos)
      && data.todos.every(todo => todoStates.has(todo?.status) && typeof todo.content === 'string')) {
      const notes = data.todos.filter(todo => todo.status !== 'completed')
      active.todos = { seq, items: notes.slice(0, 6).map(todo => ({
        text: boundedText(todo.content, 160), state: todo.status,
      })), truncated: notes.length > 6 }
    } else if (type === 'turn/end' && data.turn === active.turn) {
      const result = endedResult(active, event, sessionId, includeDialogue, includeContent)
      if (result) results.push(result)
      active = null
    }
  }
  return results
}

async function checkCurrentFile(root, artifact) {
  try {
    const local = resolve(root, artifact.path)
    const canonical = await realpath(local)
    if (!relativeFile(root, canonical) || !(await stat(canonical)).isFile()) {
      return { ...artifact, current: 'unavailable' }
    }
    return { ...artifact, current: 'available' }
  } catch (error) {
    return { ...artifact, current: error.code === 'ENOENT' ? 'missing' : 'unavailable' }
  }
}

export function createHostResultsReader(persistence, root) {
  const cache = new Map()
  const importTurns = new Map()

  async function read(snapshot, signal, includeDialogue, includeContent = false, requestOffset = 0) {
    const { header, revision, sizeBytes, eventCount } = snapshot
    if (sizeBytes > archiveLimit || (eventCount != null && (!Number.isSafeInteger(eventCount) || eventCount < 0))) {
      return { items: [], gap: 'archive-limit' }
    }
    const cacheKey = JSON.stringify([header.id, Boolean(includeDialogue)])
    const cached = includeContent ? undefined : cache.get(cacheKey)
    if (revision != null && cached?.revision === revision) return cached.result
    const reader = await persistence.open(header.id, 'read', { signal })
    try {
      const inherited = reader.inheritedEventCount ?? (header.isSeeded ? null : 0)
      if (!Number.isSafeInteger(inherited) || inherited < 0) return { items: [], gap: 'unavailable' }
      const offset = Math.max(inherited, (eventCount ?? inherited) - eventLimit)
      // JSONL already decodes a size-bounded log in one pass and may omit eventCount.
      const { events } = await reader.read(offset, eventCount == null ? undefined : eventLimit + 1, { signal })
      const limited = offset > inherited || events.length > eventLimit || (eventCount != null && events.length + offset < eventCount)
      const result = { items: projectHostTurns(events.slice(-eventLimit), header.id, root, { includeDialogue, includeContent, requestOffset }),
        gap: limited ? 'event-limit' : null }
      if (!includeContent) {
        if (cache.size >= 24) cache.delete(cache.keys().next().value)
        cache.set(cacheKey, { revision, result })
      }
      return result
    } finally { await reader.close() }
  }

  async function readHostResults(current, after, { includeDialogue = false } = {}) {
    const signal = AbortSignal.timeout(5000)
    const selected = []
    let nextSession = null
    let incomplete = false
    if (!after?.session && existingSession(current)) selected.push(current)
    try {
      const known = new Map([[current.header.cwd, true]])
      const snapshots = await persistence.list({ signal })
      const candidates = snapshots.filter(item => existingSession(item) && item.header.id !== current.header.id
        && (!after?.session || bySession(item, after.session) > 0)).sort(bySession)
      for (const item of candidates) {
        signal.throwIfAborted()
        const rootKey = item.header.cwd
        if (!known.has(rootKey)) known.set(rootKey, await boundSession(item, root))
        if (!known.get(rootKey)) continue
        if (selected.length >= sessionLimit) {
          nextSession = selected.at(-1)
          break
        }
        selected.push(item)
      }
    } catch { incomplete = true }
    const sessions = await Promise.all(selected.map(snapshot => read(snapshot, signal, includeDialogue)
      .catch(() => ({ items: [], gap: 'unavailable' }))))
    const all = sessions.flatMap(session => session.items)
      .filter(item => !after?.result || byResult(item, after.result) > 0).sort(byResult)
    const items = await Promise.all(all.slice(0, resultLimit).map(async result => ({
      ...result, artifacts: await Promise.all(result.artifacts.map(artifact => checkCurrentFile(root, artifact))),
    })))
    const nextCursor = all.length > resultLimit ? cursor(after?.session ?? null, items.at(-1))
      : nextSession ? cursor(nextSession) : null
    const gaps = sessions.flatMap((session, index) => session.gap
      ? [{ sessionId: selected[index].header.id, reason: session.gap }] : [])
    return { items, nextCursor, gaps, limited: incomplete || gaps.length > 0 }
  }
  readHostResults.find = async (snapshot, endSeq) => {
    if (!existingSession(snapshot) || !await boundSession(snapshot, root)) return null
    const { items } = await read(snapshot, AbortSignal.timeout(5000))
    return items.find(result => result.endSeq === endSeq) ?? null
  }
  readHostResults.findSource = async (snapshot, endSeq, { includeContent = false, requestOffset = 0 } = {}) => {
    if (!existingSession(snapshot) || !await boundSession(snapshot, root)) return null
    const { items } = await read(snapshot, AbortSignal.timeout(5000), true, includeContent, requestOffset)
    return items.find(result => result.endSeq === endSeq) ?? null
  }
  async function readImportTurn(snapshot, identity, collect, {fixedOnly = true} = {}) {
    const unavailable = {state: 'unavailable', reason: '暂时无法从当前项目对话核对这次建议。'}
    if (!existingSession(snapshot) || snapshot.header.isSeeded ||
        (fixedOnly && !/^xiaobai-project-discussion-[a-f0-9]{32}$/.test(snapshot.header.id)) ||
        !await boundSession(snapshot, root) || snapshot.sizeBytes > archiveLimit) return unavailable
    const {eventCount, revision, header} = snapshot
    if (eventCount != null && (!Number.isSafeInteger(eventCount) || eventCount < 0)) return unavailable
    const key = JSON.stringify([header.id, identity])
    const cached = importTurns.get(key)
    if (revision != null && cached?.revision === revision) return cached.result
    const signal = AbortSignal.timeout(5000)
    const reader = await persistence.open(header.id, 'read', {signal})
    try {
      if ((reader.inheritedEventCount ?? 0) !== 0) return unavailable
      const offset = Math.max(0, (eventCount ?? 0) - eventLimit)
      const {events} = await reader.read(offset, eventCount == null ? undefined : eventLimit + 1, {signal})
      if (!Array.isArray(events) || (eventCount != null && events.length + offset < eventCount)) return unavailable
      const result = collect(events.slice(-eventLimit))
      if ((offset > 0 || events.length > eventLimit) && result.state === 'pending' &&
          !events.slice(-eventLimit).some(event => event.type === 'turn/start')) return unavailable
      if (revision != null) {
        if (importTurns.size >= 24) importTurns.delete(importTurns.keys().next().value)
        importTurns.set(key, {revision, result})
      }
      return result
    } finally { await reader.close() }
  }
  readHostResults.importAnalysisTurn = (snapshot, analysisId, startedAt) =>
    readImportTurn(snapshot, [analysisId, startedAt], events => completedImportProposal(events, analysisId, startedAt))
  readHostResults.automaticImportTurn = (snapshot, project, analysisId, turnId, beforeTurn) =>
    readImportTurn(snapshot, [analysisId, turnId, beforeTurn, project.projectId, project.storeId],
      events => completedAutomaticImport(events, project, snapshot.header.id, analysisId, turnId, beforeTurn), {fixedOnly: false})
  readHostResults.verifyProposalMessage = async (snapshot, locator, { basis = false, module = false } = {}) => {
    if (!existingSession(snapshot) || snapshot.header.isSeeded || snapshot.header.id !== locator.sessionId
      || !await boundSession(snapshot, root) || snapshot.sizeBytes > archiveLimit
      || !/^(?:0|[1-9][0-9]{0,15})$/.test(locator.messageId) || !/^[a-f0-9]{64}$/.test(locator.messageDigest)) return null
    const seq = Number(locator.messageId)
    const count = snapshot.eventCount
    if (!Number.isSafeInteger(seq) || (count != null && (!Number.isSafeInteger(count) || count < 0))) return null
    const signal = AbortSignal.timeout(5000)
    const reader = await persistence.open(locator.sessionId, 'read', { signal })
    try {
      const offset = Math.max(0, (count ?? 0) - eventLimit)
      const { events } = await reader.read(offset, count == null ? undefined : eventLimit + 1, { signal })
      const window = events.slice(-eventLimit)
      const event = window.find(event => event.seq === seq && event.surfaceOp === 'append'
        && (event.type === 'assistant/message'
          || (event.type === 'user/message' && event.data?.source?.kind === 'user')))
      const content = (event?.type === 'assistant/message' ? event.data?.message : event?.data)?.content
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.flatMap(part => {
        if (part?.type === 'text' && typeof part.text === 'string') return [part.text]
        if (part?.type === 'image') return ['[图片]']
        if (part?.type === 'file') return ['[文件]']
        return []
      }).join('\n') : ''
      const messageDigest = createHash('sha256').update(text, 'utf8').digest('hex')
      if (!text.trim() || messageDigest !== locator.messageDigest) return null
      const source = { sessionId: locator.sessionId, messageId: locator.messageId, messageDigest }
      if (!basis && !module) return source
      const message = event.data?.message
      if (event.type !== 'assistant/message' || event.data.interrupted === true || message?.role !== 'assistant' ||
          (message.source != null && message.source.kind !== 'model')) return null
      const proposal = (basis ? modelBasisProposal : modelModuleProposal)({ role: 'assistant', text })
      if (!proposal) return null
      // A streamed or intermediate assistant message is never an adoption source.
      const discussion = locator.sessionId.startsWith('xiaobai-project-discussion-')
      const completed = projectHostTurns(window, locator.sessionId, root, { includeDialogue: true, includeContent: discussion }).find(turn =>
        turn.hostState === 'completed' && turn.textSeq === seq && turn.textDigest === messageDigest)
      if (!completed) return null
      // The result summary retains the last human-readable text, even when a
      // later assistant step ended with only a tool call. That earlier text is
      // still history, but cannot be the final proposal from this turn.
      if (window.some(next => next.seq > seq && next.seq < completed.endSeq && next.type === 'assistant/message' &&
          next.surfaceOp === 'append' && (next.data?.turn == null || next.data.turn === completed.turn))) return null
      if (module) return { ...source, basisPin: proposal.basisPin }
      const request = completed.request
      return { ...source, proposal, ...(discussion &&
        Number.isSafeInteger(request?.seq) && request.text?.trim() && /^[a-f0-9]{64}$/.test(request.digest) &&
        { initialRequest: { messageId: String(request.seq), messageDigest: request.digest } }) }
    } finally { await reader.close() }
  }
  readHostResults.verifyFragments = async (snapshot, entries) => {
    const selected = entries.filter(entry => entry?.source != null)
    if (selected.length === 0 || selected.length > 24 || !existingSession(snapshot) || snapshot.header.isSeeded
      || !await boundSession(snapshot, root)) return {}
    const { items } = await read(snapshot, AbortSignal.timeout(5000), true, true)
    const verified = []
    for (const entry of selected) {
      const locator = entry.source
      if (locator?.sessionId !== snapshot.header.id || Object.keys(locator).length !== 6
        || typeof entry.text !== 'string' || typeof entry.id !== 'string'
        || ![locator.endSeq, locator.textSeq, locator.startByte, locator.endByte].every(Number.isSafeInteger)
        || locator.startByte < 0 || locator.endByte <= locator.startByte) continue
      const turn = items.find(item => item.endSeq === locator.endSeq)
      const answer = turn?.textSeq === locator.textSeq
      const request = turn?.request?.seq === locator.textSeq
      const digest = answer ? turn.textDigest : request ? turn.request.digest : null
      const content = answer ? turn.answerText : request ? turn.request.text : null
      if (digest == null || digest !== locator.digest || typeof content !== 'string') continue
      const bytes = Buffer.from(content, 'utf8')
      if (locator.endByte > bytes.length || createHash('sha256').update(bytes).digest('hex') !== digest) continue
      if (!bytes.subarray(locator.startByte, locator.endByte).equals(Buffer.from(entry.text, 'utf8'))) continue
      verified.push([entry.id, locator])
    }
    return Object.fromEntries(verified)
  }
  readHostResults.activity = async snapshot => {
    if (!existingSession(snapshot) || !await boundSession(snapshot, root) || snapshot.header.isSeeded
      || (snapshot.sizeBytes != null && (!Number.isSafeInteger(snapshot.sizeBytes) || snapshot.sizeBytes > archiveLimit))
      || (snapshot.eventCount != null && (!Number.isSafeInteger(snapshot.eventCount) || snapshot.eventCount > eventLimit))) {
      return 'unknown'
    }
    const signal = AbortSignal.timeout(5000)
    try {
      const { id } = snapshot.header
      const reader = await persistence.open(id, 'read', { signal })
      try {
        const { events } = await reader.read(0, eventLimit + 1, { signal })
        if (events.length > eventLimit || (snapshot.eventCount != null && events.length !== snapshot.eventCount)) return 'unknown'
        const pending = new Set()
        let queued = 0
        for (const { type, data } of events) {
          if (type === 'agent/inbox/spliced' && data?.target === 'next-turn') {
            const removed = data.removedCount ?? 0
            if (!Number.isSafeInteger(data.start) || data.start < 0 || data.start > queued
              || !Number.isSafeInteger(removed) || removed < 0 || removed > queued - data.start
              || !Array.isArray(data.inserted)) return 'unknown'
            queued += data.inserted.length - removed
          }
          if (type === 'turn/start' && Number.isSafeInteger(data?.turn)) pending.add(data.turn)
          if (type === 'turn/end' && terminalReasons.has(data?.reason?.kind)) pending.delete(data.turn)
        }
        const latest = await persistence.stat(id)
        if (!latest || latest.revision !== snapshot.revision || latest.eventCount !== snapshot.eventCount
          || latest.sizeBytes !== snapshot.sizeBytes) return 'unknown'
        return pending.size || queued ? 'unsettled' : 'settled'
      } finally { await reader.close() }
    } catch { return 'unknown' }
  }
  return readHostResults
}
