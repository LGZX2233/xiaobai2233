import { createHash, randomUUID } from 'node:crypto'
import { normalize } from 'node:path'

const pending = (status, reason) => ({ status, ...(reason ? { reason } : {}) })
const defaultManifest = 'xiaobai.project.json'
const hosts = new Map()
const pathKey = value => process.platform === 'win32' ? normalize(value).toLowerCase() : normalize(value)
const automaticScope = (project, sessionId) => 'imp-' + createHash('sha256').update(JSON.stringify([
  project.projectId, project.storeId, pathKey(project.directory), sessionId,
])).digest('hex').slice(0, 32) + '-'

export function automaticImportId(project, sessionId, id) {
  return typeof id === 'string' && /^imp-[a-f0-9]{32}-[a-f0-9-]{36}$/.test(id) && id.startsWith(automaticScope(project, sessionId))
}

export function importInventoryDigest(preview) {
  if (!preview?.analysisBase || !Array.isArray(preview.documents) || !Array.isArray(preview.modules)) return null
  const {analysisBase, manifestPath, modules, documents, project, defaultSelection, adapter} = preview
  return createHash('sha256').update(JSON.stringify([manifestPath ?? defaultManifest,
    analysisBase.structureId, analysisBase.manifestSha256, defaultSelection, adapter,
    project?.name, project?.doc, modules, [...documents].sort((left, right) => left.path.localeCompare(right.path)),
  ], (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex')
}

export function registerImportAnalysisHost(root, host) {
  const key = pathKey(root)
  const providers = hosts.get(key) ?? new Set()
  hosts.set(key, providers)
  providers.add(host)
  return () => {
    providers.delete(host)
    if (!providers.size) hosts.delete(key)
  }
}
const reviewReasons = {
  analysis_quote_ambiguous: '同一句话在原件中出现了多次。请助手多引用一些上下文，再核对出处。',
  analysis_quote_not_found: '原件中找不到这句引文。请助手重读原件并按原文修订。',
  analysis_structure_requires_user_input: '这次建议涉及调整模块职责。请在项目对话中说明希望怎样调整。',
  analysis_structure_quote_not_in_user_input: '无法在这轮用户原话中找到拆分要求。请助手保留原来的职责，或告诉它希望怎样拆。',
}

function sameProject(entry, project) {
  return entry?.projectId === project.projectId && entry?.storeId === project.storeId &&
    entry.directory === project.directory
}

function matchesRequest(entry, project, sessionId, input) {
  return entry && sameProject(entry, project) && entry.sessionId === sessionId &&
    entry.analysisId === input.analysisId && entry.pin.previewId === input.previewId &&
    entry.pin.previewToken === input.previewToken &&
    (entry.pin.manifestPath ?? defaultManifest) === (input.manifestPath ?? defaultManifest)
}

// One active preview per native project discussion, scoped to the plugin instance.
export function createImportAnalysis({projectDataRoot} = {}) {
  const entries = new Map()
  const preparing = new Map()
  function remember(target, entry) {
    entries.delete(target)
    if (entries.size >= 64) entries.delete(entries.keys().next().value)
    entries.set(target, entry)
  }
  function context(project, target) {
    const entry = entries.get(target)
    if (!entry || !sameProject(entry, project)) return null
    const current = () => entries.get(target) === entry
    return {
      analysisId: entry.analysisId, base: entry.base, automatic: entry.automatic === true,
      inventoryDigest: entry.inventoryDigest,
      async discover() {
        if (!current()) return pending('stale')
        const value = await entry.verifyPreview(entry.pin)
        if (current() && entry.automatic && value?.status === 'conflict') entries.delete(target)
        return current() ? value : pending('stale')
      },
      async read({ path, locator }) {
        if (!current()) return pending('stale')
        const value = await entry.readSource({ ...entry.pin, path, ...(locator ? { locator } : {}) })
        return current() ? value : pending('stale')
      },
    }
  }
  function host() {
    const providers = projectDataRoot && hosts.get(pathKey(projectDataRoot))
    return providers?.size === 1 ? providers.values().next().value : null
  }
  return {
    context,
    finishAutomatic(project, target, id) {
      const entry = entries.get(target)
      if (entry?.automatic && entry.analysisId === id && sameProject(entry, project)) entries.delete(target)
    },
    async ensure(project, target) {
      const existing = context(project, target)
      if (existing) return existing
      const provider = host()
      if (!provider || entries.has(target)) return null
      const scope = automaticScope(project, target)
      const key = scope + target
      if (!preparing.has(key)) preparing.set(key, (async () => {
        const source = await provider.prepare(project, target)
        const inventoryDigest = importInventoryDigest(source?.preview)
        if (source?.preview?.status !== 'preview' || !inventoryDigest || entries.has(target)) return
        const {previewId, previewToken, manifestPath} = source.preview
        remember(target, {projectId: project.projectId, storeId: project.storeId, directory: project.directory,
          sessionId: target, target, analysisId: scope + randomUUID(), automatic: true,
          pin: {previewId, previewToken, manifestPath}, base: source.preview.analysisBase, inventoryDigest,
          verifyPreview: source.verifyPreview, readSource: source.readSource})
      })().finally(() => preparing.delete(key)))
      await preparing.get(key)
      return context(project, target)
    },
    previous(project, target, analysisId, beforeTurn) {
      return context(project, target)?.analysisId === analysisId
        ? host()?.readPrevious(project, target, beforeTurn) ?? null : null
    },
    async begin({ project, sessionId, target, input, verifyPreview, readSource }) {
      const previous = entries.get(target)
      const pin = { previewId: input.previewId, previewToken: input.previewToken,
        ...(input.manifestPath ? { manifestPath: input.manifestPath } : {}) }
      const preview = await verifyPreview(pin)
      if (entries.get(target) !== previous) return pending('stale', '这个项目已经打开了另一份预览。')
      if (preview?.status !== 'preview' || !preview.analysisBase || preview.previewId !== pin.previewId) {
        return pending('stale', '工程材料已变化，请重新打开预览。')
      }
      const entry = { projectId: project.projectId, storeId: project.storeId, directory: project.directory,
        sessionId, target, analysisId: randomUUID(), startedAt: Date.now(), pin, base: preview.analysisBase, verifyPreview, readSource }
      remember(target, entry)
      return { status: 'pending', analysisId: entry.analysisId, sessionId: target, targetSessionId: target }
    },

    finish(project, sessionId, input) {
      for (const [target, entry] of entries) {
        if (sameProject(entry, project) && entry.sessionId === sessionId &&
            entry.pin.previewId === input.previewId && entry.pin.previewToken === input.previewToken) {
          entries.delete(target)
        }
      }
    },

    end({project, sessionId, target, input}) {
      if (!matchesRequest(entries.get(target), project, sessionId, input)) return pending('stale')
      entries.delete(target)
      return {status: 'ended'}
    },

    async read({ project, sessionId, target, input, readTurn, validateAnalysis }) {
      const entry = entries.get(target)
      if (!matchesRequest(entry, project, sessionId, input)) {
        return pending('stale', '适配所用的工程或预览已变化。请从当前工程重新开始。')
      }
      const turn = await readTurn(entry.startedAt)
      if (entries.get(target) !== entry) return pending('stale')
      if (turn?.state !== 'ready') return pending(turn?.state ?? 'unavailable', turn?.reason)
      const { selection, structureIntent } = turn.proposal
      const analysis = { purpose: turn.request, base: entry.base, ...(structureIntent ? { structureIntent } : {}) }
      const preview = await validateAnalysis({ ...entry.pin, selection, analysis })
      if (entries.get(target) !== entry) return pending('stale')
      if (preview?.status !== 'preview' || preview.analysis?.status !== 'verified') {
        const issues = Array.isArray(preview?.issues) ? preview.issues : []
        const changed = issues.some(issue => issue?.action === 'reinspect' ||
          ['analysis_baseline_changed', 'analysis_source_changed', 'manifest_changed', 'ANALYSIS_PREVIEW_CHANGED'].includes(issue?.code))
        return { status: changed ? 'stale' : 'unavailable',
          reason: changed ? '工程材料已变化，请重读工程后再整理。' :
            reviewReasons[issues[0]?.code] ?? '候选中的原件或引用未能核对，请让助手按现有材料修订。', issues }
      }
      return { status: 'ready', analysisId: entry.analysisId, sessionId: target, targetSessionId: target,
        requestRef: { sessionId: target, turnId: turn.turn, messageId: String(turn.requestSeq) }, preview }
    },
  }
}

function eventText(content) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n') : ''
}

function objectFrom(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string' || value.length > 512 * 1024) return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

export function mergeImportRevision(selection, previous) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection) || !previous ||
      Object.keys(selection).some(key => !['project', 'modules'].includes(key))) return null
  if (Object.hasOwn(selection, 'project') && (!selection.project || typeof selection.project !== 'object' ||
      Array.isArray(selection.project))) return null
  const modules = previous.modules ?? []
  const revisions = selection.modules ?? []
  if (!Array.isArray(modules) || !Array.isArray(revisions) ||
      modules.some(item => !item || typeof item.candidateId !== 'string')) return null
  const previousById = new Map(modules.map(item => [item.candidateId, item]))
  const changed = new Map()
  for (const item of revisions) {
    const original = previousById.get(item?.candidateId)
    if (!original || changed.has(item.candidateId) ||
        Object.keys(item).some(key => !['candidateId', 'id', 'archived', 'name', 'doc', 'description', 'sources'].includes(key)) ||
        (Object.hasOwn(item, 'id') && item.id !== original.id) ||
        (Object.hasOwn(item, 'archived') && item.archived !== original.archived)) return null
    changed.set(item.candidateId, item)
  }
  return {...previous, ...(selection.project ? {project: {...previous.project, ...selection.project}} : {}),
    ...(Object.hasOwn(previous, 'modules') ? {modules: modules.map(item => ({...item, ...changed.get(item.candidateId)}))} : {})}
}

// The result must come from the matching successful native tool call in a
// completed user turn. User text and assistant prose alone cannot submit a plan.
export function completedImportProposal(events, analysisId, startedAt) {
  let active
  let last = { state: 'pending' }
  for (const event of events) {
    const { type, data, seq } = event
    if (!data || !Number.isSafeInteger(seq)) continue
    if (type === 'turn/start') {
      active = Number.isSafeInteger(data.turn) && data.turn > 0 ? { turn: data.turn, calls: new Map(),
        startedHere: Number.isFinite(startedAt) && Number.isFinite(event.time) && event.time >= startedAt } : null
      continue
    }
    if (!active || (data.turn != null && data.turn !== active.turn)) continue
    if (type === 'user/message' && event.surfaceOp === 'append' && data.role === 'user' && data.source?.kind === 'user') {
      active.request = eventText(data.content)
      active.requestSeq = seq
      last = { state: 'pending' }
    } else if (type === 'assistant/message' && event.surfaceOp === 'append' && !data.interrupted &&
        data.message?.role === 'assistant' && eventText(data.message.content).trim()) {
      active.hasReply = true
    } else if (type === 'tool/call' && data.turn === active.turn && data.name === 'project_import' && typeof data.callId === 'string') {
      const args = objectFrom(data.arguments)
      if (args?.operation === 'propose' && args.analysisId === analysisId) {
        active.calls.set(data.callId, { args, step: data.step })
        active.lastCall = data.callId
        active.proposal = null
      } else if (active.startedHere && ['discover', 'read'].includes(args?.operation)) {
        active.calls.set(data.callId, { args, step: data.step })
      }
    } else if (type === 'tool/result' && data.turn === active.turn && event.surfaceOp === 'append') {
      const message = data.message
      const call = active.calls.get(message?.toolCallId)
      if (!call || message.source?.kind !== 'tool' || message.source.callId !== message.toolCallId ||
          data.step !== call.step) continue
      active.calls.delete(message.toolCallId)
      const result = objectFrom(message.structuredContent) ?? objectFrom(eventText(message.content))
      if (call.args.operation !== 'propose') {
        if (message.isError || ['unavailable', 'invalid', 'stale'].includes(result?.status)) active.readFailed = true
        continue
      }
      if (message.toolCallId !== active.lastCall) continue
      if (message.isError === false && result?.status === 'proposed' && result.analysisId === analysisId) {
        active.proposal = call.args
      }
    } else if (type === 'turn/end' && data.turn === active.turn) {
      if (active.request?.trim() && active.request.length <= 8000 && active.proposal &&
          data.reason?.kind === 'completed') {
        last = { state: 'ready', turn: active.turn, requestSeq: active.requestSeq,
          request: active.request, proposal: active.proposal }
      } else if (active.lastCall && active.request) {
        last = { state: 'unavailable', reason: data.reason?.kind === 'completed'
          ? '助手的建议还缺少可核对的原件。可以请它按原文修订。' : '这轮整理已中断，可回到项目对话继续。' }
      } else if (active.readFailed && active.request) {
        last = {state: 'unavailable', reason: '这轮整理没能读全所需材料。可以回到项目对话再试，或直接查看原件。'}
      } else if (active.startedHere && active.request && data.reason?.kind) {
        if (data.reason.kind !== 'completed') {
          last = {state: 'unavailable', reason: '这轮整理已中断。可以在项目对话里重新开始。'}
        } else if (active.hasReply) {
          last = {state: 'pending', reason: '助手已回复。可以在项目对话里接着说，整理好后建议会出现在这里。'}
        }
      }
      active = null
    }
  }
  return last
}

// The inline card stays attached to its completed turn even when an ordinary question follows it.
// A newer completed proposal in the same conversation replaces it, including one with a new ID.
export function completedAutomaticImport(events, project, sessionId, analysisId, turnId, beforeTurn) {
  const discoveries = new Map()
  const structureOrigins = new Map()
  let active
  let latest
  for (const { type, seq, surfaceOp, data } of events) {
    if (!data || !Number.isSafeInteger(seq)) continue
    if (type === 'turn/start') {
      if (beforeTurn !== undefined && data.turn >= beforeTurn) break
      active = Number.isSafeInteger(data.turn) && data.turn > 0 ? { turn: data.turn, calls: new Map() } : null
      continue
    }
    // DSH user-message append events may omit their turn. Their archive position still places
    // them inside the open turn; explicit mismatches and all unscoped tool events stay excluded.
    if (!active || (data.turn !== active.turn && (type !== 'user/message' || Object.hasOwn(data, 'turn')))) continue
    if (type === 'user/message' && surfaceOp === 'append' && data.role === 'user' && data.source?.kind === 'user') {
      active.request = eventText(data.content)
      active.requestSeq = seq
    } else if (type === 'tool/call' && data.name === 'project_import' && typeof data.callId === 'string') {
      const args = objectFrom(data.arguments)
      if (args?.operation === 'discover' || (args?.operation === 'propose' && automaticImportId(project, sessionId, args.analysisId))) {
        active.calls.set(data.callId, {args, step: data.step})
        if (args.operation === 'propose') {
          active.lastProposal = data.callId
          active.proposal = null
        }
      }
    } else if (type === 'tool/result' && surfaceOp === 'append') {
      const message = data.message
      const call = active.calls.get(message?.toolCallId)
      if (!call || call.step !== data.step || message.source?.kind !== 'tool' || message.source.callId !== message.toolCallId) continue
      active.calls.delete(message.toolCallId)
      const result = objectFrom(message.structuredContent) ?? objectFrom(eventText(message.content))
      if (message.isError !== false || !automaticImportId(project, sessionId, result?.analysisId)) continue
      if (call.args.operation === 'discover' && result.status === 'available') {
        const base = objectFrom(result.base)
        if (base && Object.keys(base).length === 2 && /^[a-f0-9]{64}$/.test(result.inventoryDigest) &&
            (base.structureId === null || typeof base.structureId === 'string') &&
            (base.manifestSha256 === null || /^[a-f0-9]{64}$/.test(base.manifestSha256))) {
          const previous = discoveries.get(result.analysisId)
          const matching = !previous || (previous.inventoryDigest === result.inventoryDigest &&
            previous.base.structureId === base.structureId && previous.base.manifestSha256 === base.manifestSha256)
          discoveries.set(result.analysisId, matching ? {base, inventoryDigest: result.inventoryDigest} : {base: {}})
        }
      } else if (message.toolCallId === active.lastProposal && result.status === 'proposed' &&
          result.analysisId === call.args.analysisId && result.turnId === active.turn) {
        const discovery = discoveries.get(result.analysisId)
        if (discovery?.inventoryDigest) active.proposal = {...discovery, args: call.args}
      }
    } else if (type === 'turn/end') {
      if (active.request?.trim() && active.request.length <= 8000 && active.proposal && data.reason?.kind === 'completed') {
        let {args} = active.proposal
        let revisedFrom
        if (Object.hasOwn(args, 'revisesTurnId')) {
          if (!latest || args.revisesTurnId !== latest.turn || latest.inventoryDigest !== active.proposal.inventoryDigest ||
              args.structureIntent !== undefined) { active = null; continue }
          const merged = mergeImportRevision(args.selection, latest.proposal.selection)
          if (!merged) { active = null; continue }
          revisedFrom = latest.analysisId
          args = {...args, selection: merged}
        }
        const quote = args.structureIntent?.quote
        const prior = structureOrigins.get(revisedFrom ?? args.analysisId)
        const fresh = typeof quote === 'string' && quote.trim() && active.request.replaceAll('\r\n', '\n').includes(quote.replaceAll('\r\n', '\n'))
        const inherited = prior && prior.inventoryDigest === active.proposal.inventoryDigest &&
          (!args.structureIntent || (!fresh && quote === prior.structureIntent.quote))
        if (fresh) structureOrigins.set(args.analysisId, {purpose: active.request, structureIntent: args.structureIntent,
          selection: args.selection, inventoryDigest: active.proposal.inventoryDigest})
        else if (inherited) structureOrigins.set(args.analysisId, prior)
        latest = {state: 'ready', turn: active.turn, request: active.request, requestSeq: active.requestSeq,
          analysisId: args.analysisId, base: active.proposal.base,
          inventoryDigest: active.proposal.inventoryDigest, proposal: args,
          ...(inherited ? {priorStructure: {purpose: prior.purpose, structureIntent: prior.structureIntent, selection: prior.selection}} : {})}
      }
      active = null
    }
  }
  if (!latest) return {state: 'pending'}
  if (beforeTurn !== undefined) return latest
  return latest.turn === turnId && (analysisId === undefined || latest.analysisId === analysisId) ? latest : {state: 'stale'}
}
