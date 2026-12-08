const sessionKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const automaticAnalysis = /^imp-[a-f0-9]{32}-[a-f0-9-]{36}$/u
const validTurn = value => Number.isSafeInteger(value) && value > 0
const statuses = new Set(['ready', 'pending', 'adopted', 'saved-unbound', 'dismissed', 'stale', 'unavailable', 'unknown', 'read', 'partial'])
const pinnedStatuses = new Set(['ready', 'adopted', 'saved-unbound', 'dismissed', 'read', 'partial'])
const reviewRetryDelays = [300, 700, 1400, 2800, 4500, 7000]
const reviewDeadline = 24_000
const actionLabels = { create: '新建', update: '调整', archive: '结束当前职责' }
const cardStyle = { display: 'grid', gap: 12, marginBlock: 10, padding: 16, minWidth: 0, overflowWrap: 'anywhere',
  border: '1px solid var(--dsw-alias-border-l1, color-mix(in srgb,currentColor 25%,transparent))', borderRadius: 8 }
const headerStyle = { display: 'grid', gap: 4 }
const contentStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 19rem), 1fr))',
  gap: '16px 24px', alignItems: 'start' }
const sectionStyle = { display: 'grid', gap: 6, minWidth: 0 }
const rowStyle = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }
const sourceLineStyle = { ...rowStyle, gap: '4px 10px', marginBlockStart: 4, fontSize: '.875em' }
const footerStyle = { ...rowStyle, gap: '8px 12px', paddingBlockStart: 12,
  borderBlockStart: '1px solid var(--dsw-alias-border-l1, color-mix(in srgb,currentColor 25%,transparent))' }
const listStyle = { margin: 0, paddingInlineStart: 20, display: 'grid', gap: 8 }
const textStyle = { margin: 0 }
const quoteStyle = { margin: '4px 0', paddingInlineStart: 10, borderInlineStart: '2px solid var(--dsw-alias-label-secondary, currentColor)', whiteSpace: 'pre-wrap' }
const buttonStyle = { background: 'transparent', color: 'inherit', border: '1px solid var(--dsw-alias-border-l1, currentColor)',
  borderRadius: 6, padding: '6px 10px', font: 'inherit', cursor: 'pointer', minHeight: 32 }
const primaryButtonStyle = { ...buttonStyle, background: 'var(--dsw-alias-label-primary, CanvasText)',
  color: 'var(--dsw-alias-bg-base, Canvas)', borderColor: 'transparent', fontWeight: 650 }

function eventObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string' || value.length > 512 * 1024) return null
  try { return JSON.parse(value) } catch { return null }
}

function resultObject(message) {
  const content = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ?
    message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : ''
  return eventObject(message.structuredContent) ?? eventObject(content)
}

// A locally witnessed tool proposal discovers the slot, not the approval outcome.
// The service independently verifies the same turn, its evidence and its writer.
export function indexImportTurns(snapshot) {
  const index = new Map()
  if (!Array.isArray(snapshot?.entries)) return index
  let active
  for (const entry of snapshot.entries) {
    const event = entry?.event
    if (entry?.type !== 'event' || !event?.data || !Number.isSafeInteger(event.seq)) continue
    const { type, data, seq, surfaceOp } = event
    if (type === 'turn/start') {
      active = validTurn(data.turn) ? { turn: data.turn, start: seq } : null
      continue
    }
    if (!active || seq <= active.start || (data.turn != null && data.turn !== active.turn)) continue
    if (type === 'user/message' && surfaceOp === 'append' && data.role === 'user' && data.source?.kind === 'user') {
      active.userSeq = seq
      active.call = active.proposal = null
    } else if (type === 'assistant/message' && surfaceOp === 'append') {
      active.assistantSeq = data.message?.role === 'assistant' && data.message.source?.kind === 'model' && data.interrupted !== true ? seq : null
    } else if (type === 'tool/call' && data.name === 'project_import') {
      const args = eventObject(data.arguments)
      if (args?.operation !== 'propose') continue
      active.call = typeof data.callId === 'string' && automaticAnalysis.test(args.analysisId ?? '') ?
        { id: data.callId, step: data.step, analysisId: args.analysisId, seq } : null
      active.proposal = null
    } else if (type === 'tool/result' && surfaceOp === 'append' && active.call) {
      const { message } = data
      const call = active.call
      if (seq <= call.seq || message?.toolCallId !== call.id || message.source?.kind !== 'tool' ||
          message.source.callId !== call.id || data.step !== call.step) continue
      active.call = null
      const result = resultObject(message)
      if (message.isError === false && result?.status === 'proposed' && result.analysisId === call.analysisId) active.proposal = call.analysisId
    } else if (type === 'turn/end' && data.turn === active.turn) {
      if (data.reason?.kind === 'completed' && active.proposal && active.userSeq != null && active.assistantSeq > active.userSeq && seq > active.assistantSeq) {
        index.set(active.turn, { analysisId: active.proposal, assistantSeq: active.assistantSeq, endSeq: seq })
      }
      active = null
    }
  }
  return index
}

async function requestTurn(sessionId, payload, signal) {
  const query = new URLSearchParams({ session: sessionId })
  const response = await fetch(`/project-kernel/workbench/project-import-turn?${query}`, {
    method: 'POST', credentials: 'same-origin', redirect: 'error', signal,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  })
  const value = await response.json()
  if (!statuses.has(value?.status)) throw new Error('invalid turn receipt')
  return value
}

function discussionSource(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionKey.test(sessionId)) return null
  const binding = ctx.sessions?.binding?.(sessionId)
  const source = binding?.eventSource
  return binding?.sessionId === sessionId && typeof source?.getSnapshot === 'function' && typeof source.subscribe === 'function' ? source : null
}

export function makeImportTurnCard(ctx, React, {
  request = requestTurn,
  loadReview = () => import('/project-kernel/workbench/assets/module-ide/project-import.js'),
  onSettled,
  hostDocument = globalThis.document,
} = {}) {
  const { createElement: h, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React
  const indexes = new WeakMap()
  const paragraph = (text, props) => text ? h('p', { style: textStyle, ...props }, text) : null
  const action = (label, onClick, disabled = false, primary = false, props) => h('button', {
    type: 'button', onClick, disabled, style: primary ? primaryButtonStyle : buttonStyle, ...props,
  }, label)
  const notice = (status, text, extra) => h('section', {
    'data-import-turn-card': status, style: cardStyle, 'aria-label': '工程整理',
  }, paragraph(text, { role: 'status' }), extra)

  function excerpt(text, helpers, limit, quote = false) {
    const short = helpers.importReviewExcerpt(text, limit)
    const tag = quote ? 'blockquote' : 'p'
    const style = quote ? quoteStyle : textStyle
    return short.text ? h('div', null, h(tag, { style }, short.text), short.clipped ?
      h('details', null, h('summary', null, quote ? '查看完整引文' : '查看全文'), h(tag, { style }, text)) : null) : null
  }

  function Original({ call, reference, onStale }) {
    const [state, setState] = useState({ loading: true })
    useEffect(() => {
      const controller = new AbortController()
      void call('source', controller.signal, reference.sourceIndex).then(result => {
        if (controller.signal.aborted) return
        if (result.status === 'stale') return onStale()
        const document = result.document
        const same = document?.path === reference.doc.path && (document.locator || '') === (reference.doc.locator || '')
        setState(same && ['read', 'partial'].includes(result.status) ? { document } : { unavailable: true })
      }, () => {
        if (!controller.signal.aborted) setState({ unavailable: true })
      })
      return () => controller.abort()
    }, [call, reference, onStale])
    const { loading, document } = state
    return h('div', { 'data-import-turn-original': '', 'aria-label': '原件' },
      loading ? paragraph('正在读原件…', { role: 'status' }) : document ? [
        h('p', { key: 'path', style: textStyle }, document.path, document.locator ? ` · ${document.locator}` : ''),
        typeof document.text === 'string' ? h('pre', { key: 'text', tabIndex: 0, style: { ...quoteStyle, maxHeight: '22rem', overflow: 'auto', paddingBlock: 8 } }, document.text) :
          paragraph('原件正文暂不可读。', { key: 'status', role: 'status' }),
      ] : paragraph('原件暂不可读，请在项目资料中核对。', { role: 'status' }))
  }

  function Review({ projection, helpers, call, pending, onAction, onStale, canAdopt, statusText }) {
    const [selected, setSelected] = useState(null)
    const source = projection.evidence.find(item => item.sourceIndex === selected)
    const renderEvidence = item => h('li', { key: item.sourceIndex },
      excerpt(item.quote, helpers, 120, true),
      h('div', { style: sourceLineStyle }, paragraph([...item.owners.values()].join('、')),
        action(item.title, () => setSelected(selected === item.sourceIndex ? null : item.sourceIndex), false, false,
          { 'aria-expanded': selected === item.sourceIndex })),
      source === item ? h(Original, { key: item.sourceIndex, call, reference: item, onStale }) : null)
    const section = (title, ...children) => h('section', { style: sectionStyle }, h('strong', null, title), ...children)
    const plan = projection.changed.length ? h('ul', { style: listStyle }, projection.changed.map(item => h('li', { key: item.id },
      h('strong', null, item.label), ' · ', item.previousName ? '模块改名' : actionLabels[item.action] || '模块变更',
      item.previousName ? paragraph(`原模块名：${item.previousName}。`) : null,
      excerpt(item.description, helpers, 160),
      item.action === 'archive' ? paragraph('已有工作仍按原模块及其固定版本查阅。') : null,
      item.endingQuote ? excerpt(item.endingQuote, helpers, 120, true) : null))) : paragraph('模块分工沿用现有结构。')
    return h('section', { 'data-import-turn-card': 'ready', 'aria-label': '核对工程整理建议', style: cardStyle },
      h('header', { style: headerStyle },
        h('strong', { style: { fontSize: '1.125em' } }, '待你确认工程整理建议'),
        paragraph(statusText, { role: 'status' }),
        section('采用后的变化', paragraph(projection.adoption.effects, { 'data-import-turn-impact': '', style: { ...textStyle, fontWeight: 650 } }),
          paragraph([projection.adoption.fileText, projection.adoption.registration].filter(Boolean).join(' ')))),
      h('div', { 'data-import-turn-review-content': '', style: contentStyle },
        section('如何组织', excerpt(projection.projectChange, helpers, 160), plan,
          projection.unchanged.length ? h('details', null, h('summary', null, `保留 ${projection.unchanged.length} 个模块`),
            h('ul', { style: listStyle }, projection.unchanged.map(item => h('li', { key: item.id }, item.label)))) : null),
        section('依据的原文', projection.evidence.length ? h('ul', { style: listStyle }, projection.evidence.slice(0, 3).map(renderEvidence)) : paragraph('未收到可核对的原文。'),
          projection.evidence.length > 3 ? h('details', null, h('summary', null, `其余 ${projection.evidence.length - 3} 条原文`),
            h('ul', { style: listStyle }, projection.evidence.slice(3).map(renderEvidence))) : null)),
      h('footer', { style: footerStyle },
        canAdopt && !projection.conflicts ? action('确认采用', () => void onAction('adopt'), pending, true) : null,
        action('暂缓', () => void onAction('dismiss'), pending),
        h('small', null, '需要修改时，可以直接在原生对话继续说。')))
  }

  function Candidate({ sessionId, turnId, analysisId, superseded }) {
    const [state, setState] = useState({ status: 'pending' })
    const [busy, setBusy] = useState(false)
    const [reviewAttempt, setReviewAttempt] = useState(0)
    const alive = useRef(false)
    const moving = useRef(false)
    const terminal = useRef(false)
    const markStale = useMemo(() => () => { if (!moving.current) setState({ status: 'stale' }) }, [])
    const call = useMemo(() => async (operation, signal, sourceIndex, reviewId) => {
      const receipt = await request(sessionId, {
        operation, analysisId, turnId, ...(sourceIndex === undefined ? {} : { sourceIndex }),
        ...(reviewId === undefined ? {} : { reviewId }),
      }, signal)
      if (pinnedStatuses.has(receipt?.status) && (receipt.analysisId !== analysisId ||
          receipt.requestRef?.sessionId !== sessionId || receipt.requestRef.turnId !== turnId)) return { status: 'unavailable' }
      return receipt
    }, [sessionId, turnId, analysisId])

    async function showReview(receipt, { signal, statusText } = {}) {
      const helpers = await loadReview()
      if (!alive.current || signal?.aborted) return
      const reviewId = typeof receipt.reviewId === 'string' && /^[a-f0-9]{64}$/.test(receipt.reviewId) ? receipt.reviewId : undefined
      const canWrite = receipt.preview?.writable === true && receipt.canAdopt !== false
      const projection = helpers.importReviewProjection(receipt.preview, { opened: receipt.opened,
        canWrite, canBind: receipt.canBind !== false })
      setState(projection ? { status: 'ready', helpers, projection, reviewId, canAdopt: canWrite && !!reviewId, statusText } :
        { status: 'unavailable' })
    }

    async function readReview(signal) {
      try {
        const receipt = await call('review', signal)
        if (!alive.current || signal?.aborted) return
        if (superseded && (receipt.status === 'pending' || receipt.status === 'ready')) {
          setState({ status: 'stale' })
          return 'stale'
        }
        if (receipt.status === 'ready') return await showReview(receipt, { signal })
        if (receipt.status === 'adopted' || receipt.status === 'dismissed') terminal.current = true
        setState(current => receipt.status === 'pending' && current.status === 'pending' && !current.retryExpired ? current : receipt)
        return receipt.status
      } catch {
        if (alive.current && !signal?.aborted) setState({ status: 'unavailable' })
      }
    }

    useEffect(() => {
      alive.current = true
      if (terminal.current) return () => { alive.current = false }
      const hostWindow = hostDocument?.defaultView
      let active, timer, deadline
      let retry = 0
      let finished = false

      function stop() {
        clearTimeout(timer)
        clearTimeout(deadline)
        active?.abort()
        active = undefined
      }

      function expire() {
        finished = true
        stop()
        setState({ status: 'pending', retryExpired: true })
      }

      function syncVisibility() {
        if (hostDocument?.hidden || (hostWindow && !hostDocument.hasFocus())) return stop()
        if (finished || active || moving.current) return
        const run = new AbortController()
        active = run
        deadline = setTimeout(expire, reviewDeadline)
        deadline.unref?.()

        async function check() {
          const status = await readReview(run.signal)
          if (run.signal.aborted) return
          if (status !== 'pending') {
            finished = true
            return stop()
          }
          if (retry === reviewRetryDelays.length) return expire()
          timer = setTimeout(check, reviewRetryDelays[retry++])
          timer.unref?.()
        }

        void check()
      }

      hostDocument?.addEventListener('visibilitychange', syncVisibility)
      hostWindow?.addEventListener('focus', syncVisibility)
      hostWindow?.addEventListener('blur', syncVisibility)
      syncVisibility()
      return () => {
        alive.current = false
        hostDocument?.removeEventListener('visibilitychange', syncVisibility)
        hostWindow?.removeEventListener('focus', syncVisibility)
        hostWindow?.removeEventListener('blur', syncVisibility)
        stop()
      }
    }, [call, superseded, reviewAttempt])

    async function operate(operation) {
      if (moving.current || !alive.current) return
      if (operation === 'review') {
        setState({ status: 'pending' })
        setReviewAttempt(attempt => attempt + 1)
        return
      }
      moving.current = true
      setBusy(true)
      try {
        const reviewId = operation === 'adopt' && state.status !== 'saved-unbound' ? state.reviewId : undefined
        const receipt = await call(operation, undefined, undefined, reviewId)
        if (!alive.current) return
        const expected = operation === 'adopt' ? 'adopted' : 'dismissed'
        if (receipt.status === expected || (operation === 'adopt' && receipt.status === 'saved-unbound')) {
          terminal.current = receipt.status === 'adopted' || receipt.status === 'dismissed'
          setState(receipt)
          onSettled?.({ sessionId, analysisId, turnId, receipt })
        } else if (receipt.status === 'ready') {
          const changed = receipt.reasonCode === 'REVIEW_PLAN_CHANGED' || (operation === 'adopt' && reviewId !== receipt.reviewId)
          await showReview(receipt, { statusText: changed ? '文件变更计划已更新，请核对后再采用。' : '暂未收到操作回执，请重新核对。' })
        } else {
          setState(receipt.status === 'unknown' ? { ...receipt, reviewId } : receipt)
          if (receipt.status === 'pending') setReviewAttempt(attempt => attempt + 1)
        }
      } catch {
        if (alive.current) setState({ status: 'unknown' })
      } finally {
        moving.current = false
        if (alive.current) setBusy(false)
      }
    }

    if (state.status === 'ready') return h(Review, { key: state.reviewId, ...state, call, pending: busy || superseded, onAction: operate, onStale: markStale })
    if (state.status === 'adopted') return notice('adopted', state.receipt?.binding?.status === 'bound' ?
      '已采用并登记本机模块。' : '工程结构已保存。可在工程资料里核对本机登记。')
    if (state.status === 'saved-unbound') return notice('saved-unbound', '工程结构已保存，本机登记还需核对。',
      action('重试登记', () => void operate('adopt'), busy))
    if (state.status === 'dismissed') return notice('dismissed', '已暂缓这份建议。可以继续在原生对话里说修改意见。')
    if (state.status === 'stale') return notice('stale', superseded ? '这份建议已由后续建议更新。请查看后续回复。' :
      '这份建议已失效。可以在原生对话里重新整理。')
    const text = state.status === 'pending' ? (state.retryExpired ? '暂未收到这份建议的核对结果。' : '正在等这份建议的核对结果。') : state.status === 'unknown' ?
      '暂未收到操作回执，请重新核对结果。' : '暂时无法核对这份建议。'
    if (state.status === 'pending' && !state.retryExpired) return notice(state.status, text)
    const retriable = state.status === 'unknown' && state.analysisId === analysisId && state.requestRef?.sessionId === sessionId &&
      state.requestRef.turnId === turnId
    return notice(state.status, text, h('div', { style: rowStyle }, action('重新核对', () => void operate('review'), busy),
      retriable ? action('重试采用', () => void operate('adopt'), busy) : null))
  }

  function BoundTurn({ source, sessionId, seq, turnId, endSeq }) {
    const store = useMemo(() => ({ subscribe: listener => source.subscribe(listener), read() {
      const snapshot = source.getSnapshot()
      if (!snapshot || typeof snapshot !== 'object') return null
      if (!indexes.has(snapshot)) {
        const turns = indexImportTurns(snapshot)
        let latest = 0
        for (const turn of turns.keys()) latest = Math.max(latest, turn)
        indexes.set(snapshot, { turns, latest })
      }
      const { turns, latest } = indexes.get(snapshot)
      const candidate = turns.get(turnId)
      return candidate?.assistantSeq === seq && candidate.endSeq === endSeq ? JSON.stringify([candidate.analysisId, latest > turnId]) : null
    } }), [source, seq, turnId, endSeq])
    const indexed = useSyncExternalStore(store.subscribe, store.read)
    if (!indexed) return null
    const [analysisId, superseded] = JSON.parse(indexed)
    return h(Candidate, { key: `${sessionId}:${turnId}:${analysisId}`, sessionId, turnId, analysisId, superseded })
  }

  return function ImportTurnCard({ sessionId, seq, turn }) {
    const end = turn?.end
    if (!validTurn(turn?.turn) || !Number.isSafeInteger(seq) || seq < 0 || turn.status !== 'closed' ||
        end?.type !== 'turn/end' || end.data?.reason?.kind !== 'completed' || end.data.turn !== turn.turn || !(end.seq > seq)) return null
    const source = discussionSource(ctx, sessionId)
    return source ? h(BoundTurn, { key: `${sessionId}:${seq}`, source, sessionId, seq, turnId: turn.turn, endSeq: end.seq }) : null
  }
}
