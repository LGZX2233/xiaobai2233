const projectSession = /^xiaobai-project-discussion-[a-f0-9]{32}$/

function projectEventSource(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !projectSession.test(sessionId)) return null
  const binding = ctx.sessions?.binding?.(sessionId)
  const events = binding?.eventSource
  return binding?.sessionId === sessionId && typeof events?.getSnapshot === 'function' &&
    typeof events.subscribe === 'function' ? events : null
}

function authoredByProjectAssistant(data) {
  return data.interrupted !== true && data.message?.role === 'assistant' &&
    data.message?.source?.kind === 'model' && Number.isSafeInteger(data.turn) && data.turn > 0
}

export function makeProposalFence(ctx, React) {
  const { createElement: h, useMemo, useState, useEffect, useSyncExternalStore } = React
  const basis = 'xiaobai-basis-proposal'
  const module = 'xiaobai-module-proposal'
  const workbench = '/project-kernel/workbench'
  const records = new Map()
  let proposalAssets
  const normalize = text => text.replace(/\r\n/g, '\n')
  const comparable = text => text.split('\n').map(line =>
    line.replace(/^[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)*/, '').trimStart()).join('\n')

  function textParts(content, types) {
    if (typeof content === 'string') return types.includes('text') ? [normalize(content)] : []
    if (!Array.isArray(content)) return []
    return content.flatMap(part => {
      const text = part?.text ?? part?.thinking
      return types.includes(part?.type) && typeof text === 'string' ? [normalize(text)] : []
    })
  }

  function otherMarkdown(event) {
    const data = event.data
    if (event.type === 'compaction/summary') return textParts(data.summary, ['text']).join('')
    if (event.type !== 'user/message' && event.type !== 'tool/result') return ''
    const parts = textParts((data.message ?? data).content, ['text'])
    return parts.join('\n')
  }

  function hasExactFence(text, lang, code) {
    const delimiter = String.fromCharCode(96).repeat(3)
    const lines = text.split('\n')
    const opener = lines.indexOf(delimiter + lang)
    if (opener < 0) return false
    const end = lines.indexOf(delimiter, opener + 1)
    return end >= 0 && lines.slice(opener + 1, end).join('\n') === code
  }

  function updateLiveBlocks(steps, step, chunk) {
    if (!Number.isSafeInteger(chunk?.index)) return
    const { index, type } = chunk
    if (!['block-start', 'text-delta', 'reasoning-delta', 'block-end'].includes(type)) return
    if (!steps.has(step)) steps.set(step, new Map())
    const blocks = steps.get(step)
    if (type === 'block-start') blocks.delete(index)
    else if (type === 'block-end') blocks.set(index, textParts([chunk.block], ['text', 'reasoning', 'thinking']).join(''))
    else if (typeof chunk.text === 'string') blocks.set(index, (blocks.get(index) ?? '') + chunk.text)
  }

  function matchingAssistant(entries, lang, code) {
    if (!Array.isArray(entries)) return null
    const turns = new Map()
    const liveSteps = new Map()
    const searchable = comparable(code)
    const hits = value => {
      const text = comparable(normalize(value))
      const first = text.indexOf(searchable)
      return first < 0 ? 0 : first === text.lastIndexOf(searchable) ? 1 : 2
    }
    let source
    for (const entry of entries) {
      const event = entry?.event
      if (!event?.data || !Number.isSafeInteger(event.seq)) continue
      const { data, seq, type, surfaceOp } = event
      const step = data.turn + ':' + data.step
      if (type === 'assistant/live-chunk' && entry.type === 'transient') {
        updateLiveBlocks(liveSteps, step, data.chunk)
        continue
      }
      if (entry.type !== 'event') continue
      if (type === 'llm/retry') liveSteps.delete(step)
      if (type === 'turn/end' && turns.has(data.turn)) {
        turns.get(data.turn).end = data.reason?.kind === 'completed' ? seq : null
      }
      if (hits(otherMarkdown(event))) return null
      if (type !== 'assistant/message' || surfaceOp !== 'append') continue
      liveSteps.delete(step)
      if (!turns.has(data.turn)) turns.set(data.turn, {})
      const turn = turns.get(data.turn)
      turn.last = seq
      const content = data.message?.content
      const reasoning = textParts(content, ['reasoning', 'thinking'])
      for (const frame of Array.isArray(data.stream) ? data.stream : []) {
        const block = frame?.chunk?.block
        if (['reasoning', 'thinking'].includes(block?.type)) reasoning.push(...textParts([block], ['reasoning', 'thinking']))
      }
      if (hits(reasoning.join(''))) return null
      const parts = textParts(content, ['text'])
      const text = parts.join('\n')
      const matches = hits(text)
      if (!matches) {
        if (parts.length > 1 && hits(parts.join(''))) return null
        continue
      }
      if (source || matches !== 1 || !authoredByProjectAssistant(data) ||
          !parts.some(part => hasExactFence(part, lang, code))) return null
      source = { text, seq, turn }
    }
    for (const blocks of liveSteps.values()) {
      if ([...blocks.values()].some(hits)) return null
    }
    return source && source.turn.last === source.seq && source.turn.end > source.seq ? source.text : null
  }

  // The existing connection read resolves the precise project/store binding.
  // Parallel fences share the in-flight read; completed results stay local
  // to the mounted fence so a subsequent visit rechecks the binding.
  async function verifySession(sessionId, projectDiscussionId) {
    if (!records.has(sessionId)) {
      const params = new URLSearchParams({ operation: 'connection', session: sessionId })
      const request = (async () => {
        const response = await fetch(workbench + '/read?' + params, { credentials: 'same-origin', redirect: 'error' })
        if (!response.ok) return false
        const { status, projectIdentity } = await response.json()
        const { projectId, storeId } = projectIdentity ?? {}
        return status === 'connected' && typeof projectId === 'string' && projectId.length > 0 &&
          typeof storeId === 'string' && storeId.length > 0 && sessionId === await projectDiscussionId(projectId, storeId)
      })().finally(() => records.delete(sessionId))
      records.set(sessionId, request)
    }
    return records.get(sessionId)
  }

  function loadProposalAssets() {
    if (!proposalAssets) {
      proposalAssets = Promise.all([
        import('/project-kernel/workbench/assets/module-ide/module-proposals.js'),
        import('/project-kernel/workbench/assets/module-ide/format.js'),
      ]).catch(error => {
        proposalAssets = undefined
        throw error
      })
    }
    return proposalAssets
  }

  function BoundProposalFence({ lang, code, sessionId, children, eventSource }) {
    const [summary, setSummary] = useState(null)
    const store = useMemo(() => ({
      subscribe: listener => eventSource.subscribe(listener),
      snapshot: () => eventSource.getSnapshot(),
    }), [eventSource])
    const snapshot = useSyncExternalStore(store.subscribe, store.snapshot)
    const text = useMemo(() => matchingAssistant(snapshot?.entries, lang, code), [snapshot, lang, code])
    useEffect(() => {
      if (!text) return
      let active = true
      const projectProposal = { role: 'assistant', text, complete: true }
      void loadProposalAssets().then(async ([proposals, { truncate }]) => {
        if (!active) return
        const value = (lang === basis ? proposals.modelBasisProposal : proposals.modelModuleProposal)(projectProposal)
        if (!value || !await verifySession(sessionId, proposals.projectDiscussionId) || !active) return
        const title = truncate(lang === basis ? value.title : value.name, 72)
        const preview = truncate(lang === basis ? value.goal : value.responsibility, 110)
        setSummary({ sessionId, lang, code, text, title, preview })
      }).catch(() => { /* The owner's original code block remains usable. */ })
      return () => { active = false }
    }, [sessionId, lang, text, code])
    if (!text || summary?.sessionId !== sessionId || summary.lang !== lang || summary.text !== text ||
        summary.code !== code) return children
    return h('div', {
      'data-project-proposal-card': lang,
      style: { marginBlock: '0.5em', overflowWrap: 'anywhere' },
    },
    h('p', { style: { margin: 0 } },
      h('strong', { 'data-project-proposal-title': '' }, summary.title),
      h('span', { 'data-project-proposal-preview': '', style: { display: 'block' } }, summary.preview)),
    h('details', { 'data-project-proposal-fence': lang },
      h('summary', { style: { cursor: 'pointer' } }, '查看 JSON 原文'), children))
  }


  return function ProposalFence(props) {
    const { lang, code, meta, streaming, sessionId, children } = props
    if ((lang !== basis && lang !== module) ||
        streaming !== false || meta != null || typeof code !== 'string' || !code.trim() ||
        code.length > (lang === basis ? 65536 : 8192) || !children) return children
    const events = projectEventSource(ctx, sessionId)
    if (!events) return children
    return h(BoundProposalFence, { ...props, eventSource: events, key: sessionId })
  }
}

const pendingWorkspaces = new Map()
const invalidations = new WeakMap()
const snapshotRecords = new WeakMap()
const refFields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest']
const unavailable = { state: 'unavailable', label: '采用情况待核实 · 项目记录暂不可完整读取' }
const unconfirmed = { state: 'unconfirmed', label: '尚未查到这条原消息的采用记录' }
const adopted = { state: 'adopted', label: '已采用 · 现行需求引用了这条回复的草案' }

function invalidateAdoptionRead(event, sessionId) {
  if (!invalidations.has(event)) invalidations.set(event, new Set())
  const sessions = invalidations.get(event)
  if (sessions.has(sessionId)) return
  sessions.add(sessionId)
  pendingWorkspaces.delete(sessionId)
}

async function readFacts(params) {
  const response = await fetch('/project-kernel/workbench/read?' + new URLSearchParams(params),
    { credentials: 'same-origin', redirect: 'error' })
  if (!response.ok) throw new Error('项目记录读取失败')
  const value = await response.json()
  if (value.status !== 'available' || !value.data) throw new Error('项目记录不可用')
  return value.data
}

function workspaceRead(sessionId) {
  if (!pendingWorkspaces.has(sessionId)) {
    const request = readFacts({ operation: 'workspace', session: sessionId }).finally(() => {
      if (pendingWorkspaces.get(sessionId) === request) pendingWorkspaces.delete(sessionId)
    })
    pendingWorkspaces.set(sessionId, request)
  }
  return pendingWorkspaces.get(sessionId)
}

function samePin(a, b) {
  return a && b && refFields.every(field => a[field] === b[field])
}

function basisPin(scope, ref, type) {
  return ref?.project_id === scope.projectId && ref.object_type === type && ref.object_id === 'overview' &&
    typeof ref.revision_id === 'string' && ref.revision_id.length > 0 && /^[a-f0-9]{64}$/.test(ref.digest)
}

async function pinnedRecord(scope, session, ref, type, head) {
  if (!basisPin(scope, ref, type)) throw new Error('固定版本无效')
  if (samePin(ref, head?.ref)) return head
  if (!snapshotRecords.has(scope)) snapshotRecords.set(scope, new Map())
  const records = snapshotRecords.get(scope)
  const key = JSON.stringify(refFields.map(field => ref[field]))
  if (!records.has(key)) {
    records.set(key, readFacts({ operation: 'project-record', session, asOf: scope.asOf, ref: JSON.stringify(ref) })
      .then(data => {
        if (data.schema !== 'project-continuity-record/1' || data.projectId !== scope.projectId ||
            data.storeId !== scope.storeId || data.asOf !== scope.asOf || !samePin(data.ref, ref) || !data.record) {
          throw new Error('固定版本与读取快照不符')
        }
        return data.record
      }))
  }
  return records.get(key)
}

function sameSource(draft, source) {
  const saved = draft?.sourceMessage
  if (saved?.sessionId !== source.sessionId || saved.messageId !== source.messageId) return false
  if (saved.messageDigest !== source.messageDigest) throw new Error('原消息摘要与草案记录不符')
  return true
}

async function basisAdoption(scope, sessionId, source) {
  const current = scope.requirement
  const draft = scope.requirementDraft
  const readDraft = ref => pinnedRecord(scope, sessionId, ref, 'business_requirement_draft', draft)
  if (current && !basisPin(scope, current.ref, 'business_requirement')) return unavailable
  if (draft && !basisPin(scope, draft.ref, 'business_requirement_draft')) return unavailable
  if (sameSource(draft, source)) {
    if (samePin(current?.adoptedDraftRef, draft.ref)) return adopted
    // The importer permits a source message to enter the draft history only once.
    if (draft.state === 'draft') return { state: 'draft', label: '待审阅 · 这条回复已进入需求草案' }
    return unavailable
  }
  if (current?.adoptedDraftRef && sameSource(await readDraft(current.adoptedDraftRef), source)) return adopted
  if (!Array.isArray(scope.versions) || !Array.isArray(scope.coverage?.truncated)) return unavailable
  for (const version of scope.versions) {
    if (version.type !== 'requirement' || samePin(version.ref, current?.ref)) continue
    const record = await pinnedRecord(scope, sessionId, version.ref, 'business_requirement', current)
    if (record.adoptedDraftRef && sameSource(await readDraft(record.adoptedDraftRef), source)) {
      return { state: 'adopted', label: '已采用 · 历史需求版本 ' + version.ref.revision_id + ' 引用了这条回复的草案' }
    }
  }
  return scope.coverage.truncated.includes('versions') ? unavailable : unconfirmed
}

// The source of an adoption is resolved at one project/store watermark.
// Neither the label nor locating the archive message performs an operation.
export async function readProposalAdoption(sessionId, seq, text, kind, proposals) {
  try {
    const data = await workspaceRead(sessionId)
    const scope = data.projectContinuity
    if (scope?.schema !== 'project-continuity/1' || !scope.projectId || !scope.storeId ||
        sessionId !== await proposals.projectDiscussionId(scope.projectId, scope.storeId)) return null
    if (scope.projectId !== data.projectId || scope.storeId !== data.storeId ||
        scope.asOf !== data.asOf || typeof scope.asOf !== 'string' || !/^\d+$/.test(scope.asOf)) return unavailable
    const messageId = String(seq)
    if (kind === 'module') {
      if (!Array.isArray(scope.moduleProposalDecisions) || !Array.isArray(scope.coverage?.truncated)) return unavailable
      const id = await proposals.proposalSendDigest(JSON.stringify([sessionId, messageId]))
      if (scope.moduleProposalDecisions.includes(id)) {
        return { state: 'module-decision', label: '此消息有模块采用决定 · 原文摘要待核实' }
      }
      return scope.coverage.truncated.includes('business_module_proposal_decision') ? unavailable : unconfirmed
    }
    if (kind !== 'basis') return null
    const source = await proposals.basisProposalSource(sessionId, { id: messageId, text })
    return await basisAdoption(scope, sessionId, source)
  } catch { return unavailable }
}

// Use the archive reader's exact text representation for the source digest.
// In particular, preserve CRLF and the positions of file and image parts.
function adoptionMessageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(part => {
    if (part?.type === 'text' && typeof part.text === 'string') return [part.text]
    if (part?.type === 'image') return ['[图片]']
    if (part?.type === 'file') return ['[文件]']
    return []
  }).join('\n')
}

export function makeProposalAdoption(ctx, React) {
  const { createElement: h, useMemo, useEffect, useState, useSyncExternalStore } = React
  const indexes = new WeakMap()

  function lookup(snapshot, seq, turn) {
    if (!Array.isArray(snapshot?.entries)) return null
    let index = indexes.get(snapshot)
    if (!index) {
      index = new Map()
      for (const entry of snapshot.entries) {
        const event = entry?.event
        if (entry?.type !== 'event' || event?.type !== 'assistant/message' ||
            event.surfaceOp !== 'append' || !event.data || !authoredByProjectAssistant(event.data)) continue
        const text = adoptionMessageText(event.data.message.content)
        if (text.includes('xiaobai-basis-proposal') || text.includes('xiaobai-module-proposal')) {
          index.set(event.seq, { text, turn: event.data.turn })
        }
      }
      indexes.set(snapshot, index)
    }
    const source = index.get(seq)
    return source?.turn === turn ? source.text : null
  }

  function AdoptionLabel({ sessionId, seq, text }) {
    const [reading, setReading] = useState(null)
    useEffect(() => {
      let active = true
      let generation = 0
      async function refresh() {
        const request = ++generation
        setReading(null)
        try {
          const proposals = await import('/project-kernel/workbench/assets/module-ide/module-proposals.js')
          if (request !== generation) return
          const message = { role: 'assistant', complete: true, text }
          const basis = proposals.modelBasisProposal(message)
          const module = proposals.modelModuleProposal(message)
          if (Boolean(basis) === Boolean(module)) return
          const result = await readProposalAdoption(sessionId, seq, text, basis ? 'basis' : 'module', proposals)
          if (request === generation && result) setReading({ sessionId, seq, text, result })
        } catch { /* An unavailable read supplies no adoption evidence. */ }
      }
      async function changed(event) {
        if (event.type === 'xiaobai:project-changed') {
          const scope = event.detail
          if (scope !== sessionId && scope?.sessionId !== sessionId) {
            if (typeof scope?.projectId !== 'string' || !scope.projectId ||
                typeof scope.storeId !== 'string' || !scope.storeId) return
            try {
              const { projectDiscussionId } = await import('/project-kernel/workbench/assets/module-ide/module-proposals.js')
              if (await projectDiscussionId(scope.projectId, scope.storeId) !== sessionId) return
            } catch { return }
          }
        }
        if (!active) return
        invalidateAdoptionRead(event, sessionId)
        void refresh()
      }
      void refresh()
      window.addEventListener('xiaobai:project-changed', changed)
      window.addEventListener('focus', changed)
      return () => {
        active = false
        generation++
        window.removeEventListener('xiaobai:project-changed', changed)
        window.removeEventListener('focus', changed)
      }
    }, [sessionId, seq, text])
    if (!reading || reading.sessionId !== sessionId || reading.seq !== seq || reading.text !== text) return null
    const { state, label } = reading.result
    return h('p', {
      'data-proposal-adoption': state, 'data-message-seq': seq,
      'data-project-proposal-adoption': state, 'data-source-seq': seq,
      style: { margin: 0 },
    }, label)
  }

  function BoundTurn({ events, sessionId, seq, turn }) {
    const source = useMemo(() => ({
      subscribe: listener => events.subscribe(listener),
      read: () => lookup(events.getSnapshot(), seq, turn),
    }), [events, seq, turn])
    const text = useSyncExternalStore(source.subscribe, source.read)
    return text ? h(AdoptionLabel, { sessionId, seq, text }) : null
  }

  return function ProposalAdoption({ sessionId, seq, turn }) {
    const end = turn?.end
    if (!Number.isSafeInteger(seq) || seq < 0 || turn?.status !== 'closed' || end?.type !== 'turn/end' ||
        end.data?.reason?.kind !== 'completed' || end.data.turn !== turn.turn || !(end.seq > seq)) return null
    const events = projectEventSource(ctx, sessionId)
    return events ? h(BoundTurn, { key: sessionId + ':' + seq, events, sessionId, seq, turn: turn.turn }) : null
  }
}
