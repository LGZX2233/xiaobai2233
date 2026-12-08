window.__ModuleLoader__.load({
  id: '@project-kernel/dsh-workbench',
  factory(require) {
    const { createElement: h, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } = require('react')
    const { createPortal } = require('react-dom')
    const panelId = 'kernel'
    const workbenchTitle = 'xiaobai'
    const paneSlot = 'sidebar.right.pane.tab'
    const nativePaneSlot = 'xiaobai.workbench.native.conversation'
    const entrySlot = 'sidebar.footer.action'
    const base = '/project-kernel/workbench'
    const ink = 'var(--dsw-alias-label-primary, CanvasText)'
    const line = 'var(--dsw-alias-border-l1, GrayText)'
    const button = {
      background: 'transparent', color: ink, border: `1px solid ${line}`,
      borderRadius: 8, padding: '7px 12px', minHeight: 32, font: 'inherit', cursor: 'pointer',
    }
    const statusText = {
      unconnected: '当前目录未对应内核项目', unknown: '当前目录无法核对',
      unavailable: '当前部署没有可打开的内核项目',
    }
    const toolsUnavailable = '此会话的项目工具不可用。可新建项目会话重试，持续失败时请检查部署。'
    const toolStatusText = {
      idle: '项目工具将在此会话启动时装配。',
      pending: '项目工具正在装配。',
      unavailable: toolsUnavailable,
    }

    function expectedProjectFile(directory, path, absolutePath) {
      const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(directory)
      const key = value => windows ? value.replaceAll('\\', '/').toLowerCase() : value
      const root = key(directory).replace(/\/$/, '')
      return typeof absolutePath === 'string' && key(absolutePath) === `${root}/${key(path)}`
    }

    function read(sessionId, operation, signal, input = {}) {
      const params = new URLSearchParams({ operation })
      if (sessionId != null) params.set('session', sessionId)
      if (input.as_of_seq != null) params.set('asOf', input.as_of_seq)
      if (input.task_ref !== undefined) params.set('task', JSON.stringify(input.task_ref))
      if (operation === 'workflow' && input.check_ref != null) params.set('check', JSON.stringify(input.check_ref))
      if (input.cursor != null) params.set('cursor', input.cursor)
      if (input.ref !== undefined) params.set('ref', JSON.stringify(input.ref))
      if (['maintenance-document', 'project-architecture-source'].includes(operation)) params.set('node', input.node)
      if (['governance-source', 'module-record-source'].includes(operation)) params.set('path', input.path)
      if (['module-records', 'module-record-source'].includes(operation)) {
        params.set('projectId', input.projectId)
        params.set('storeId', input.storeId)
      }
      if (operation === 'module-records') {
        for (const key of ['node', 'name', 'doc', 'moduleNamespace']) if (input[key] != null) params.set(key, input[key])
      }
      if (operation === 'operation-list') {
        for (const key of ['projectId', 'storeId', 'workId']) if (input[key] != null) params.set(key, input[key])
      }
      if (['evidence', 'context-render'].includes(operation) && input.limit != null) params.set('limit', input.limit)
      if (operation === 'context-render' && input.workId != null) params.set('workId', input.workId)
      if (operation === 'project-directory') {
        for (const key of ['kind', 'search', 'moduleId', 'workId', 'conversationId', 'clientIntentId', 'direction', 'limit', 'itemId']) {
          if (input[key] != null) params.set(key, input[key])
        }
        if (input.checkRef != null) params.set('checkRef', JSON.stringify(input.checkRef))
      }
      return fetch(base + '/read?' + params, { credentials: 'same-origin', signal }).then(async response => {
        if (!response.ok) {
          const problem = await response.json().catch(() => null)
          const message = typeof problem?.reason === 'string' ? problem.reason : '项目记录读取失败'
          throw Object.assign(new Error(message), { status: response.status, code: problem?.code })
        }
        return response.json()
      })
    }

    function boundProject(connection) {
      const project = connection?.project
      const identity = connection?.projectIdentity
      return identity?.projectId && identity.storeId ? { ...project, projectId: identity.projectId, storeId: identity.storeId } : project
    }

    async function registerProject(sessionId, signal, learningEnabled) {
      const response = await fetch(base + '/register', {
        method: 'POST', credentials: 'same-origin', signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: sessionId, learningEnabled }),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || result?.status !== 'connected' || !result.project?.directory) {
        throw new Error(result?.reason || '项目登记未确认，请重试。')
      }
      return boundProject(result)
    }

    async function projectLearning(sessionId, signal, mutation, cursor) {
      const params = new URLSearchParams({ session: sessionId })
      if (cursor != null) params.set('cursor', cursor)
      const response = await fetch(base + '/learning?' + params, {
        credentials: 'same-origin', signal,
        ...(mutation ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) } : {}),
      })
      const value = await response.json().catch(() => null)
      if (!response.ok || !Array.isArray(value?.experiences)) {
        throw Object.assign(new Error(value?.reason || '项目经验暂不可读取'), { status: response.status, code: value?.code })
      }
      return value
    }

    async function enableCollaboration(sessionId, signal) {
      const response = await fetch(base + '/collaboration', {
        method: 'POST', credentials: 'same-origin', signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: sessionId }),
      })
      const value = await response.json().catch(() => null)
      if (!response.ok || !value?.collaboration) {
        throw Object.assign(new Error('项目协作状态待核对'), { status: response.status })
      }
      return value.collaboration
    }

    async function requestProjectImport(sessionId, signal, request, endpoint = '/project-import') {
      const response = await fetch(base + endpoint, {
        method: 'POST', credentials: 'same-origin', signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, session: sessionId }),
      })
      const result = await response.json().catch(() => null)
      if (typeof result?.status !== 'string' || !Array.isArray(result.issues)) {
        throw Object.assign(new Error('暂未收到工程导入结果，请重新读取。'), { status: response.status })
      }
      return result
    }

    async function writeContinuity(sessionId, signal, action, { keepalive = false } = {}) {
      if (action.action === 'operation-list') {
        return read(sessionId, 'operation-list', signal, {
          projectId:action.projectId, storeId:action.storeId, workId:action.input?.workId,
        })
      }
      const response = await fetch(base + '/continuity', {
        method: 'POST', credentials: 'same-origin', signal, keepalive,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...action, session: sessionId }),
      })
      const value = await response.json().catch(() => null)
      if (response.ok) {
        if (value?.status === 'committed' && action.action !== 'operation-status'
            && typeof window.dispatchEvent === 'function') {
          const { projectId, storeId } = action
          const detail = projectId && storeId ? { sessionId, projectId, storeId } : sessionId
          window.dispatchEvent(new CustomEvent('xiaobai:project-changed', { detail }))
        }
        if (action.action === 'operation-register' && value?.operation?.ref) return value
        if (action.action === 'operation-acknowledge' && value?.acknowledged === true) return value
        if (action.action === 'operation-cancel' && value?.cancelled === true) return value
        if (action.action === 'operation-status' && value?.receipt && ['committed', 'rejected'].includes(value.status)) {
          return Array.isArray(value.pins) ? { ...value.receipt, pins: value.pins } : value.receipt
        }
      }
      if (!response.ok || value?.status !== 'committed') {
        throw Object.assign(new Error(value?.reason || '项目承接状态待核对'), { status: response.status, code: value?.code })
      }
      if (action.action === 'claim-work-conversation' && value.dispatchGranted === true) {
        return { ...value.receipt, dispatchGranted: true, nativeSessionId: value.nativeSessionId }
      }
      if (Array.isArray(value.pins)) {
        return { ...value.receipt, pins: value.pins, ...(action.action === 'claim-module-conversation'
          && value.dispatchGranted === true ? { dispatchGranted: true, nativeSessionId: value.nativeSessionId } : {}) }
      }
      return value.receipt
    }

    const decimalWatermark = /^[0-9]{1,19}$/
    const nativeSessionKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
    const referenceFields = ['project_id', 'object_type', 'object_id', 'revision_id']
    const nativeObservations = new Map()

    function loadNativeObservation(key) {
      let observation = nativeObservations.get(key)
      try { observation ??= window.localStorage.getItem(key) } catch { /* Storage can be disabled. */ }
      return typeof observation === 'string' && nativeSessionKey.test(observation) ? observation : null
    }

    function saveNativeObservation(key, observation) {
      if (observation === null) nativeObservations.delete(key)
      else nativeObservations.set(key, observation)
      try {
        if (observation === null) window.localStorage.removeItem(key)
        else window.localStorage.setItem(key, observation)
      } catch { /* The in-memory observation stays available for the mounted DSH client. */ }
    }

    function sameReference(first, second) {
      return Boolean(first && second && referenceFields.every(field => typeof first[field] === 'string' && first[field] === second[field]))
    }

    function checkedDirectory(data, input, projectId, storeId) {
      if (input.kind === 'work-branch-decisions') {
        if (data?.schema !== 'project-directory/1' || data.kind !== input.kind || data.projectId !== projectId
          || data.storeId !== storeId || data.workId !== input.workId || data.conversationId !== input.conversationId
          || typeof data.asOf !== 'string' || !decimalWatermark.test(data.asOf)
          || !Array.isArray(data.items) || data.nextCursor !== null) {
          throw Object.assign(new Error('分支决定目录无法核对。'), { status: 503, code: 'REQUIRED_FACT_UNKNOWN' })
        }
        return data
      }
      const moduleContext = input.kind === 'module-context'
      const moduleIntent = input.kind === 'module-conversation-intent'
      const intentContext = input.kind === 'work-session-intent' || moduleIntent
      if (!moduleContext && !intentContext) return data
      const identity = moduleContext ? input.moduleId : input.clientIntentId
      if (data?.schema !== 'project-directory/1' || data.projectId !== projectId || data.storeId !== storeId
        || data.kind !== input.kind || typeof data.asOf !== 'string' || !decimalWatermark.test(data.asOf)
        || (input.as_of_seq != null && data.asOf !== input.as_of_seq.replace(/^0+(?=[0-9])/, ''))
        || (moduleContext ? data.moduleId !== identity
          : ((moduleIntent ? data.moduleId !== input.moduleId : data.workId !== input.workId) || data.clientIntentId !== identity))
        || data.nextCursor !== null || !Array.isArray(data.items) || data.items.length !== 1 || data.items[0]?.id !== identity) {
        throw Object.assign(new Error('项目目录响应无法核对。'), { status: 503, code: 'REQUIRED_FACT_UNKNOWN' })
      }
      return data
    }

    function useConnection(sessionId, active, running, visible, agentAvailable, importNavigationToken) {
      const [attempt, setAttempt] = useState(0)
      const [value, setValue] = useState(null)
      useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        setValue(current => current?.error ? null : current)
        read(sessionId, sessionId == null ? 'project' : 'connection', controller.signal).then(result => {
          if (!controller.signal.aborted) setValue(result)
        }, error => {
          if (!controller.signal.aborted) {
            const unavailable = error?.name === 'TypeError' || error.status >= 500
            setValue(current => unavailable && current?.status === 'connected'
              ? { ...current, connectionStale: true, connectionReason: error.message }
              : { error: error.message })
          }
        })
        return () => controller.abort()
      }, [sessionId, active, attempt, running, visible, agentAvailable, importNavigationToken])
      return [value, () => setAttempt(current => current + 1)]
    }

    const projectBindingCss = `
      .pk-project-dialog, .pk-project-entry, .pk-project-refresh-note {
        --pk-bind-surface: light-dark(#f7f6f0, #172722);
        --pk-bind-ink: light-dark(#233831, #e9ede4);
        --pk-bind-muted: light-dark(#4f645b, #b9cbbf);
        --pk-bind-rule: light-dark(#c5d0c7, #3d554c);
        --pk-bind-border: light-dark(#627a70, #9bb5a7);
        --pk-bind-accent: light-dark(#075c50, #9bdbbd);
        --pk-bind-on-accent: light-dark(#fff, #182c24);
        --pk-bind-focus: var(--pk-bind-accent);
        --pk-bind-copper: light-dark(#854525, #efaf8b);
        font: 15px/1.6 'Noto Sans SC', 'Microsoft YaHei UI', 'Segoe UI', sans-serif;
        color: var(--pk-bind-ink);
        overflow-wrap: anywhere;
      }
      .pk-project-dialog {
        box-sizing: border-box; width: min(480px, calc(100vw - 24px)); max-height: calc(100dvh - 24px);
        background: var(--pk-bind-surface); border: 1px solid var(--pk-bind-border); border-radius: 0;
        padding: 0; overflow: auto; box-shadow: 0 16px 52px #07102040;
      }
      .pk-project-dialog::backdrop { background: light-dark(#193a2d50, #070e0a91); }
      .pk-project-dialog-head, .pk-project-dialog > .pk-project-connection {
        padding: 16px clamp(16px, 5vw, 24px);
      }
      .pk-project-dialog-head {
        display: flex; align-items: center; justify-content: space-between; gap: 12px;
        border-bottom: 1px solid var(--pk-bind-rule);
      }
      .pk-project-dialog-head h2, .pk-project-connection h3 {
        margin: 0; font: 600 26px/1.3 'Noto Serif SC', SimSun, Georgia, serif;
      }
      .pk-project-dialog > p { margin: 16px clamp(16px, 5vw, 24px) 0; }
      .pk-project-entry {
        box-sizing: border-box; min-height: 0; height: 100%; overflow: auto;
        background: var(--pk-bind-surface);
      }
      .pk-project-entry-header {
        min-height: 50px; box-sizing: border-box; display: flex; align-items: center;
        padding: 0 clamp(16px, 4vw, 32px); border-bottom: 1px solid var(--pk-bind-rule);
        color: var(--pk-bind-accent); font-weight: 650;
      }
      .pk-project-entry-body {
        box-sizing: border-box; width: min(100%, 1024px); margin-inline: auto;
        padding: clamp(30px, 7vh, 70px) clamp(20px, 7vw, 88px) 24px;
      }
      .pk-project-entry-body:has(.pk-project-stage, .pk-project-entry-error, [role="alert"]) {
        padding-block-start: clamp(60px, 17vh, 166px);
      }
      .pk-project-entry-body > .pk-project-connection,
      .pk-project-entry-body > .pk-project-stage, .pk-project-entry-body > .pk-project-entry-error { max-width: 620px; }
      .pk-project-entry h3 {
        color: var(--pk-bind-accent); font-size: clamp(25px, 4vw, 38px); letter-spacing: -.025em;
      }
      .pk-project-entry-header, .pk-project-connection, .pk-project-entry-error { overflow-wrap: anywhere; }
      .pk-project-stage {
        display: grid; align-items: center; gap: 16px; min-height: 60px; color: var(--pk-bind-accent);
        font: 600 clamp(22px, 2.6vw, 29px)/1.3 'Noto Serif SC', SimSun, Georgia, serif;
        visibility: hidden; animation: pk-entry-show 0s 200ms forwards;
      }
      .pk-project-stage::before {
        content: ""; display: block; height: 13px;
        background:
          linear-gradient(var(--pk-bind-accent), var(--pk-bind-accent)) -42px 0 / 42px 2px no-repeat,
          repeating-linear-gradient(90deg, var(--pk-bind-border) 0 1px, transparent 1px 16px) 0 0 / 100% 8px no-repeat,
          linear-gradient(var(--pk-bind-rule), var(--pk-bind-rule)) 0 0 / 100% 1px no-repeat;
        animation: pk-entry-sweep 1.7s 200ms ease-in-out infinite;
      }
      @keyframes pk-entry-show { to { visibility: visible; } }
      .pk-project-blueprint {
        display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); grid-template-rows: 1fr 1fr;
        gap: 10px; height: clamp(98px, 18vh, 178px); padding: 12px; box-sizing: border-box;
        margin-block-start: 24px; border-block: 1px solid var(--pk-bind-rule); opacity: .6;
        background: repeating-linear-gradient(90deg, var(--pk-bind-rule) 0 1px, transparent 1px 12px) 0 0 / 100% 4px no-repeat;
        visibility: hidden; animation: pk-entry-show 0s 200ms forwards;
      }
      .pk-project-blueprint span {
        border: 1px solid var(--pk-bind-rule);
        background: linear-gradient(var(--pk-bind-rule),var(--pk-bind-rule)) 9px 10px / 23% 2px no-repeat;
      }
      .pk-project-blueprint span:first-child { grid-row: span 2; }
      @keyframes pk-entry-sweep { to { background-position: calc(100% + 42px) 0, 0 0, 0 0; } }
      .pk-project-entry-error { display: grid; gap: 12px; }
      .pk-project-entry-error > p { margin: 0; }
      .pk-project-refresh-note {
        display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px;
        margin: 0; padding: 4px clamp(12px, 4vw, 24px); border-bottom: 1px solid var(--pk-bind-rule);
        background: var(--pk-bind-surface); color: var(--pk-bind-muted); font-size: 13px;
      }
      .pk-project-refresh-note .pk-project-button { min-height: 36px; margin-block: 2px; }
      .pk-project-connection { display: grid; gap: 16px; min-width: 0; }
      .pk-project-connection p { margin: 0; }
      .pk-project-connection header { display: grid; gap: 8px; }
      .pk-project-connection .pk-project-status { color: var(--pk-bind-muted); }
      .pk-project-facts { margin: 0; display: grid; gap: 8px; }
      .pk-project-facts > div { min-width: 0; }
      .pk-project-facts dt { color: var(--pk-bind-muted); font-size: 13px; }
      .pk-project-facts dd { margin: 2px 0 0; }
      .pk-project-facts code { font: 13px/1.6 'Cascadia Mono', Consolas, monospace; }
      .pk-project-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: start; }
      .pk-registered-projects { border-top: 1px solid var(--pk-bind-rule); padding-top: 12px; }
      .pk-registered-projects h4 { margin: 0 0 8px; }
      .pk-registered-projects ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
      .pk-registered-projects .pk-project-button { display: grid; width: 100%; text-align: start; overflow-wrap: anywhere; }
      .pk-registered-projects small { color: var(--pk-bind-muted); }
      .pk-project-button {
        min-height: 40px; padding: 7px 12px; border: 1px solid var(--pk-bind-border);
        border-radius: 0; background: transparent; color: inherit; font: inherit; cursor: pointer;
      }
      .pk-project-primary {
        min-height: 44px; background: var(--pk-bind-accent); color: var(--pk-bind-on-accent);
        border-color: var(--pk-bind-accent); font-weight: 600;
      }
      .pk-project-button:enabled:hover { box-shadow: inset 0 0 0 1px currentColor; }
      .pk-project-button:disabled { cursor: default; opacity: .65; }
      .pk-project-dialog :focus-visible, .pk-project-entry :focus-visible, .pk-project-refresh-note :focus-visible {
        outline: 2px solid var(--pk-bind-focus); outline-offset: 2px;
      }
      .pk-project-learning { display: flex; align-items: center; gap: 8px; min-height: 40px; }
      .pk-project-learning input { flex: none; accent-color: var(--pk-bind-accent); }
      .pk-project-notice { border-inline-start: 2px solid var(--pk-bind-copper); padding-inline-start: 12px; }
      .pk-project-connection details { border-top: 1px solid var(--pk-bind-rule); }
      .pk-project-connection details + details { margin-top: -16px; }
      .pk-project-connection summary { min-height: 40px; padding: 8px 0; box-sizing: border-box; cursor: pointer; }
      .pk-project-connection details[open] { padding-bottom: 8px; }
      @media (prefers-reduced-motion: reduce) {
        .pk-project-stage::before { animation: none; background-position: 0 0; }
      }
      @media (pointer: coarse) {
        .pk-project-button, .pk-project-learning, .pk-project-connection summary { min-height: 44px; }
      }
      @media (forced-colors: active) {
        .pk-project-primary { border-color: ButtonText; }
        .pk-project-notice { border-color: CanvasText; }
        .pk-project-dialog :focus-visible, .pk-project-entry :focus-visible, .pk-project-refresh-note :focus-visible {
          outline-color: Highlight;
        }
      }
    `

    function EntryShell({ title = 'xiaobai 工作台', children }) {
      return h('section', { className: 'pk-project-entry', 'aria-label': 'xiaobai 工作台' },
        h('style', null, projectBindingCss),
        h('header', { className: 'pk-project-entry-header' }, title),
        h('div', { className: 'pk-project-entry-body' }, children))
    }

    function ConnectionStage({ children }) {
      return h('div', { className: 'pk-project-loading' },
        h('div', { className: 'pk-project-stage', role: 'status' }, children),
        h('div', { className: 'pk-project-blueprint', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')))
    }

    function ConnectionDetails({ sessionId, value, refresh, openProject, openWorkbench, onOpened, recovery, operation }) {
      const localPending = useRef(null)
      const localRecovery = useRef(null)
      const errorNotice = useRef(null)
      const pending = operation ?? localPending
      const recoverySlot = recovery ?? localRecovery
      const [busy, setBusy] = useState('')
      const [error, setError] = useState(null)
      const [registration, setRegistration] = useState(recoverySlot.current)
      const [learningEnabled, setLearningEnabled] = useState(registration?.learningEnabled ?? true)
      useEffect(() => () => pending.current?.abort(), [])
      useEffect(() => { if (error || value?.error) errorNotice.current?.focus() }, [error, value?.error])

      const { status, cwd, canRegister, toolsStatus } = value ?? {}
      const project = boundProject(value)
      const connected = status === 'connected'
      const sameProject = (first, second) => first?.directory === second?.directory
        && first?.projectId === second?.projectId && first?.storeId === second?.storeId
      const attempt = registration?.sessionId === sessionId && registration?.cwd === cwd ? registration : null
      const checked = attempt && value !== attempt.before && !value?.error
      const canRetryOpen = checked && connected && project && (!attempt.project || sameProject(project, attempt.project))
      const canRetryRegister = checked && !attempt.project && canRegister
      const registrationUnresolved = attempt && !canRetryOpen && !canRetryRegister

      function remember(current) {
        recoverySlot.current = current
        setRegistration(current)
      }

      useEffect(() => {
        if (busy || !registration || !value || value.error || value === registration.before) return
        if (!attempt || (connected && registration.project && !sameProject(project, registration.project))) {
          recoverySlot.current = null
          setRegistration(null)
          setError(null)
        }
      }, [registration, value, busy, sessionId])

      async function enter(action, selectedProject = project) {
        if (pending.current) return
        const controller = new AbortController()
        pending.current = controller
        setBusy(action === 'switch' ? `switch:${selectedProject.directory}` : action)
        setError(null)
        let activeRegistration = action === 'retry-open' ? attempt : null
        let checkingRegistration = action === 'retry-open'
        const register = action === 'register' || action === 'register-import'
        const importEntry = action === 'import' || action === 'register-import' || activeRegistration?.entry === 'project-import'
        try {
          if (action === 'workbench' || action === 'results' || action === 'import') {
            const opened = await openWorkbench(action === 'results' ? 'results' : importEntry ? 'project-import' : 'project', selectedProject)
            if (!controller.signal.aborted) {
              if (opened === false) setError('打开请求已结束，请核对当前 DSH 会话。')
              else onOpened?.()
            }
            return
          }
          let target = selectedProject
          if (register) {
            activeRegistration = { sessionId, cwd, before: value, learningEnabled: attempt?.learningEnabled ?? learningEnabled,
              ...(importEntry ? {entry: 'project-import'} : {}) }
            remember(activeRegistration)
            target = await registerProject(sessionId, controller.signal, activeRegistration.learningEnabled)
            if (controller.signal.aborted) return
            activeRegistration = { ...activeRegistration, project: target }
            remember(activeRegistration)
          } else if (action === 'retry-open') {
            const current = await read(sessionId, 'connection', controller.signal)
            if (controller.signal.aborted) return
            const currentProject = boundProject(current)
            if (current.status !== 'connected' || current.cwd !== cwd || !sameProject(currentProject, target)) {
              remember(null)
              setError('当前项目连接已变化，请核对工作目录和项目身份。')
              refresh()
              return
            }
            target = currentProject
            checkingRegistration = false
          }
          if (controller.signal.aborted) return
          const opened = activeRegistration && openWorkbench
            ? await openWorkbench(importEntry ? 'project-import' : 'project', target)
            : await openProject(target, controller.signal, {
              fresh: ['register', 'retry-open', 'new'].includes(action), wide: action !== 'new', source: sessionId ?? null,
            })
          if (controller.signal.aborted) return
          if (activeRegistration) refresh()
          if (opened === false) {
            setError('打开请求已结束，请核对当前 DSH 会话。')
            return
          }
          if (activeRegistration) remember(null)
          onOpened?.()
        } catch (error) {
          if (controller.signal.aborted) return
          if (register || action === 'retry-open') {
            if (!activeRegistration.project && action === 'retry-open') {
              remember({ ...activeRegistration, project })
            }
            setError(checkingRegistration ? '项目已登记。暂时无法核对当前连接。'
              : activeRegistration?.project || action === 'retry-open' ? (importEntry ? '项目已登记。打开工程导入失败。' : '项目已登记。打开项目工作台失败。')
                : error?.name === 'TypeError' ? '未收到项目登记结果，请核对当前连接。' : error?.message || '项目登记结果待核对。')
            refresh()
          } else if (action === 'switch' && error?.name === 'SessionCreateError'
            && error.rpcError?.code === 'session/workspace-attach-failed') {
            setError('宿主已创建会话，但未能关联到这个工作区。请先核对会话列表。')
          } else setError(action === 'new' ? '无法打开新项目会话，请重试。'
            : action === 'workbench' || action === 'import' ? '无法打开项目工作台，请重试。'
              : action === 'results' ? '无法查看工作区成果，请重试。' : '无法打开项目目录，请重试。')
        } finally {
          if (!controller.signal.aborted) {
            pending.current = null
            setBusy('')
          }
        }
      }

      function action(label, onClick, primary = false, waiting) {
        return h('button', { type: 'button', className: primary ? 'pk-project-button pk-project-primary' : 'pk-project-button',
          disabled: !!busy, onClick }, waiting ?? label)
      }

      const facts = (label, text) => h('div', null, h('dt', null, label), h('dd', null, h('code', null, text)))
      const wrapper = (...children) => {
        const details = h('section', { className: 'pk-project-connection', 'aria-label': '项目连接' }, ...children)
        return onOpened ? details : h(EntryShell, null, details)
      }
      const workspaceHelp = h('details', null,
        h('summary', null, '在 DSH 选择工作区'),
        h('p', null, '在 DSH 左侧选择或添加工作区，再从该目录的会话打开「项目」。'))

      if (!value) return wrapper(h(ConnectionStage, null, '正在核对项目连接…'))
      if (value.error) return wrapper(h('header', null, h('h3', null, '项目连接暂不可读'),
        h('p', { ref: errorNotice, tabIndex: -1, className: 'pk-project-notice', role: 'alert' }, value.error)),
        h('div', { className: 'pk-project-actions' }, action('重新读取连接', refresh, true)), workspaceHelp)

      const offerRegistration = canRegister && (!registrationUnresolved || busy === 'register' || busy === 'register-import')
      const scan = value.workspaceScan
      const canImportDirectory = offerRegistration && scan?.hasExistingFiles && openWorkbench
      const projects = Array.isArray(value.projects) ? value.projects : []
      const actions = [
        canRetryOpen && action(attempt.entry === 'project-import' ? '打开工程导入' : '打开项目工作台', () => enter('retry-open'), true,
          busy === 'retry-open' ? '正在打开已登记项目…' : undefined),
        registrationUnresolved && !busy && action('核对项目登记', refresh, true),
        canImportDirectory && action('从现有工程导入', () => enter('register-import'), true,
          busy === 'register-import' ? '正在登记目录并打开工程导入…' : undefined),
        offerRegistration && action('从对话开始', () => enter('register'), !canImportDirectory, busy === 'register' ? '正在登记项目并打开工作台…' : undefined),
        project && !connected && !attempt && action('打开已有项目', () => enter('open'), !offerRegistration,
          busy === 'open' ? '正在打开项目…' : undefined),
        status === 'unknown' && !attempt && action('重新读取连接', refresh, !project),
        connected && openWorkbench && !registrationUnresolved && action('打开项目工作台', () => enter('workbench'), !canRetryOpen),
        connected && project?.projectId && project?.storeId && openWorkbench && !registrationUnresolved &&
          action('从现有工程导入', () => enter('import')),
        connected && openWorkbench && !registrationUnresolved && action('查看工作区成果', () => enter('results')),
        connected && openWorkbench && !attempt && action('新建项目会话', () => enter('new'), false,
          busy === 'new' ? '正在打开新会话…' : undefined),
        connected && toolsStatus === 'pending' && action('刷新工具状态', refresh),
      ].filter(Boolean)
      return wrapper(
        h('header', null, h('h3', null, connected ? project?.name : offerRegistration ? '从当前目录开始'
          : project?.name ?? '连接一个项目'),
          h('p', { className: 'pk-project-status' }, connected ? '项目已登记，当前会话已绑定。'
            : canImportDirectory ? '登记当前工作区后，可以先读工程材料，也可以开始项目对话。'
              : offerRegistration || attempt ? '将当前工作区登记后，即可打开项目工作台。'
              : project ? '可以打开此项目，接着已有记录工作。'
                : sessionId ? statusText[status] : projects.length ? '选择要打开的已登记项目。'
                  : '先在 DSH 选择或添加项目目录，再打开「项目」。'),
          offerRegistration && scan?.hasExistingFiles && h('p', { className: 'pk-project-status' },
            `已找到 ${scan.readme ? scan.readme + ' 等 ' : ''}${scan.fileCount} 项文件或目录。`)),
        (cwd || project?.directory) && h('dl', { className: 'pk-project-facts' },
          cwd && facts('当前会话目录', cwd),
          project?.directory !== cwd && project?.directory && facts('项目目录', project.directory)),
        connected && toolsStatus !== 'ready' && toolStatusText[toolsStatus]
          && h('p', { className: 'pk-project-status', role: 'status' }, toolStatusText[toolsStatus]),
        offerRegistration && h('div', null,
          canRetryRegister && h('p', null, '已核对当前目录。可沿用本次选项重新登记。'),
          h('label', { className: 'pk-project-learning' },
            h('input', { type: 'checkbox', checked: attempt?.learningEnabled ?? learningEnabled,
              disabled: !!busy || !!attempt, onChange: event => setLearningEnabled(event.target.checked) }),
            '保存工作经验，适时参考')),
        (error || canRetryOpen || (registrationUnresolved && !busy)) && h('p', {
          ref: error ? errorNotice : undefined, tabIndex: error ? -1 : undefined,
          className: 'pk-project-notice', role: error ? 'alert' : 'status',
        }, error || (canRetryOpen ? '项目已登记，可以打开新的项目会话。'
          : attempt.project ? '项目已登记，待核对当前连接。' : '项目登记结果待核对。')),
        actions.length > 0 && h('div', { className: 'pk-project-actions' }, ...actions),
        projects.length > 0 && h('section', { className: 'pk-registered-projects', 'aria-label': '已登记项目' },
          h('h4', null, '已登记项目'),
          h('ul', null, ...projects.map(registered => h('li', { key: registered.directory },
            h('button', { type: 'button', className: 'pk-project-button', disabled: !!busy,
              onClick: () => enter('switch', registered) },
              h('span', null, registered.name),
              h('small', null, busy === `switch:${registered.directory}` ? '正在打开项目…' : registered.directory)))))),
        (sessionId || project?.projectId || project?.storeId) && h('details', null,
          h('summary', null, '连接依据'), h('dl', { className: 'pk-project-facts' },
            sessionId && facts('宿主会话', sessionId),
            project?.projectId && facts('项目 ID', project.projectId),
            project?.storeId && facts('Store ID', project.storeId))),
        workspaceHelp)
    }

    function DialogConnection({ sessionId, ...props }) {
      const [value, refresh] = useConnection(sessionId, true)
      return h(ConnectionDetails, { ...props, sessionId, value, refresh })
    }

    function ProjectDialog({ sessionId, wide, openProject, openWorkbench, registerConnectionDialog }) {
      const anchor = useRef(null)
      const dialog = useRef(null)
      const title = useRef(null)
      const returnFocus = useRef(null)
      const recovery = useRef(null)
      const operation = useRef(null)
      const heading = useId()
      const [open, setOpen] = useState(false)

      function show(trigger = anchor.current) {
        returnFocus.current = trigger
        dialog.current.showModal()
        title.current?.focus()
        setOpen(true)
      }
      useEffect(() => registerConnectionDialog(sessionId, show), [sessionId, registerConnectionDialog])

      function close() {
        operation.current?.abort()
        operation.current = null
        setOpen(false)
        dialog.current?.close()
      }

      return h('div', { style: wide ? { flex: 1, minWidth: 0, marginInline: 8 } : undefined },
        h('button', {
          ref: anchor, type: 'button', title: 'xiaobai 项目',
          'aria-haspopup': !sessionId || open ? 'dialog' : undefined, 'aria-expanded': !sessionId || open ? open : undefined,
          style: { ...button, width: wide ? '100%' : 34, paddingInline: wide ? 12 : 0, textAlign: wide ? 'start' : 'center' },
          onClick: () => {
            if (sessionId) {
              try { if (openWorkbench('resume')) return } catch { /* Connection details remain available. */ }
            }
            show()
          },
        }, '项目'),
        h('dialog', {
          ref: dialog, className: 'pk-project-dialog', 'aria-labelledby': heading,
          onClose: () => {
            setOpen(false)
            const target = returnFocus.current?.isConnected ? returnFocus.current : anchor.current
            target?.focus()
          },
          onKeyDownCapture: event => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            close()
          },
        },
        h('style', null, projectBindingCss),
        h('header', { className: 'pk-project-dialog-head' },
          h('h2', { id: heading, ref: title, tabIndex: -1 }, '项目'),
          h('button', { type: 'button', className: 'pk-project-button', onClick: close }, '关闭')),
        h('p', null, 'xiaobai 是由人主导的开源 skill 工程，支持多模块项目协作、知识留存与交接。'),
        open && h(DialogConnection, {
          sessionId, openProject, openWorkbench, onOpened: close, recovery, operation,
        })))
    }

    function FixedNativeChat({ renderSlot }) {
      return renderSlot('conversation.session', { view: 'chat' })
    }

    function EmbeddedNativeConversation({ target, sessionId, useSession, renderFactorySlot }) {
      const value = useSession(snapshot => snapshot)
      if (target !== sessionId || value?.sessionId !== target || value.removed || value.subagent) return null
      return renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false },
        { slots: { views: FixedNativeChat } })
    }

    function ConversationToolsNotice({ portal, directory, projectId, storeId, sessions, visible }) {
      const hostState = useSyncExternalStore(listener => sessions?.subscribe(listener) ?? (() => {}), () => {
        const byId = sessions?.getSnapshot()?.byId
        const target = byId instanceof Map ? byId.get(portal.target) : byId?.[portal.target]
        return target?.running ? 'running' : target?.agentAvailable ? 'active' : 'idle'
      })
      const [value, refresh] = useConnection(portal.target, visible, hostState, visible)
      const [feedback, setFeedback] = useState('')
      const pending = useRef(null)
      useEffect(() => () => pending.current?.abort(), [])

      const matches = result => result?.status === 'connected' && result.cwd === directory
        && result.projectIdentity?.projectId === projectId && result.projectIdentity?.storeId === storeId
      if (!matches(value) || value.connectionStale || portal.closed) return null
      const failed = value.toolsStatus === 'unavailable'
      if (!failed && !(feedback === 'ready' && value.toolsStatus === 'ready')) return null
      const catalogFailure = value.toolsDiagnostic?.phase === 'catalog'
      const code = value.toolsDiagnostic?.code
      const reason = code === 'KERNEL_PYWINTYPES_MISSING'
        ? '项目工具目录未加载。宿主 Python 无法导入 pywintypes，请检查当前解释器的 pywin32 安装及加载路径。'
        : code === 'KERNEL_MCP_MISSING' ? '项目工具目录未加载。宿主 Python 无法导入 mcp，请检查当前解释器的 MCP 依赖。'
        : catalogFailure
          ? '宿主未能加载项目工具目录。请检查项目工具的 Python 环境后重试。'
          : '此会话的项目工具未能加载。可新建项目会话重试，持续失败时请检查部署。'

      async function retry() {
        if (pending.current || portal.closed || hostState === 'running') return
        const controller = new AbortController()
        pending.current = controller
        setFeedback('busy')
        try {
          const current = await read(portal.target, 'connection', controller.signal)
          if (portal.closed || !matches(current) || current.toolsStatus !== 'unavailable'
            || current.toolsDiagnostic?.phase !== 'catalog') {
            if (!portal.closed) { setFeedback(''); refresh() }
            return
          }
          const response = await fetch(base + '/session-mode', {
            method: 'POST', credentials: 'same-origin', signal: controller.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: portal.target, cwd: current.cwd, projectId, storeId, attached: true }),
          })
          const result = await response.json()
          if (!portal.closed && !controller.signal.aborted) {
            setFeedback(response.ok && matches(result) && result.toolsStatus === 'ready' ? 'ready' : 'failed')
            refresh()
          }
        } catch {
          if (!portal.closed && !controller.signal.aborted) { setFeedback('failed'); refresh() }
        } finally {
          pending.current = null
        }
      }
      return h('div', { className: 'pk-project-refresh-note', 'aria-label': '当前对话的项目工具' },
        h('style', null, projectBindingCss),
        h('span', { role: 'status' }, failed ? reason + ' 仍可继续普通聊天。' : '项目工具已恢复。'),
        failed && catalogFailure && h('button', { type: 'button', className: 'pk-project-button', onClick: retry,
          disabled: feedback === 'busy' || hostState === 'running' }, feedback === 'busy' ? '正在重试…' : '重试项目工具'),
        failed && feedback === 'failed' && h('span', { role: 'status' }, '这次重试未确认恢复。'))
    }

    function NativePortal({ entry, SessionProvider, renderSlot }) {
      useLayoutEffect(() => {
        if (entry.closed) return
        entry.committed = true
        return () => {
          entry.committed = false
          if (entry.closed) entry.detach()
        }
      }, [entry])
      if (entry.closed) return null
      return createPortal(h(SessionProvider, { session: entry.reference },
        renderSlot(nativePaneSlot, { target: entry.target })), entry.container)
    }

    // Native style sheets and Lexical focus handling belong to the host document.
    // The assigned light-DOM node participates in the shadow workbench's layout.
    function openNativePortal(setPortal, { target, reference, seat, signal }) {
      const container = seat.ownerDocument.createElement('div')
      container.setAttribute('data-xiaobai-native-portal', '')
      Object.assign(container.style, { display: 'flex', width: '100%', height: '100%', minHeight: '0',
        minWidth: '0', position: 'relative', overflow: 'hidden' })
      const root = seat.getRootNode()
      if (seat.localName === 'slot') {
        if (!root.host || !seat.name || !seat.isConnected) {
          throw Object.assign(new Error('对话挂载位置已变化。'), { code: 'NATIVE_EMBED_UNAVAILABLE' })
        }
        container.slot = seat.name
        root.host.append(container)
      } else {
        if (!seat.isConnected) throw Object.assign(new Error('对话挂载位置已变化。'), { code: 'NATIVE_EMBED_UNAVAILABLE' })
        seat.append(container)
      }
      let resolveDetached
      const detached = new Promise(resolve => { resolveDetached = resolve })
      const entry = { target, reference, container, closed: false, committed: false, detach() {
        container.remove()
        resolveDetached()
      } }
      const ready = new Promise((resolve, reject) => {
        let timeout
        const stop = () => {
          observer.disconnect()
          clearTimeout(timeout)
          signal.removeEventListener('abort', cancel)
        }
        const cancel = () => { stop(); reject(signal.reason) }
        const checkTarget = () => {
          const content = Array.from(container.querySelectorAll('[data-conversation-content][data-conversation-session]'))
            .find(node => node.getAttribute('data-conversation-session') === target)
          if (!content) return
          stop()
          resolve()
        }
        const observer = new MutationObserver(checkTarget)
        if (signal.aborted) { cancel(); return }
        observer.observe(container, { childList: true, subtree: true, attributes: true,
          attributeFilter: ['data-conversation-content', 'data-conversation-session'] })
        signal.addEventListener('abort', cancel, { once: true })
        timeout = setTimeout(() => {
          stop()
          reject(Object.assign(new Error('原生宿主未挂载此会话。'), { code: 'NATIVE_EMBED_UNAVAILABLE' }))
        }, 5000)
        setPortal(entry)
        checkTarget()
      })
      return { ready, dispose() {
        if (!entry.closed) {
          entry.closed = true
          container.inert = true
          setPortal(current => current === entry ? null : current)
          if (!entry.committed) entry.detach()
        }
        return detached
      } }
    }

    function Workbench({ sessionId, theme, running, activity, visible, panel, navigationRevision, fullscreen, hostDisplay,
      sessions, nativeSessions, modelDirectories, sessionStatus, projectName, projectDirectory, projectId, storeId, entry, connectionStale, connectionReason, toolsStatus,
      refreshConnection, connection, collaboration, managementSession, openFile, openFiles,
      openSession, openProject, createProjectConversation, openBoundConversation, showProjectConnection, downloadFile,
      workLocation, isCurrentHostSession, registerWhaleDock, SessionProvider, renderSlot, workspaceState, projectImportEntry }) {
      const anchor = useRef(null)
      const whaleDock = useRef(null)
      const mountedView = useRef(null)
      const hostFullscreen = useRef(undefined)
      const hostCollaboration = useRef(collaboration)
      const hostConnection = useRef(connection)
      const reopening = useRef(false)
      const [error, setError] = useState(null)
      const [mountAttempt, setMountAttempt] = useState(0)
      const [mountReady, setMountReady] = useState(false)
      const [portal, setPortal] = useState(null)
      const hostScheme = useSyncExternalStore(theme.subscribe, theme.getSnapshot)
      const session = useRef({ running, activity, visible, connectionStale, pending: false, workspaceRequested: false,
        listeners: new Set(), scopeListeners: new Set() })

      function flushProjection(current) {
        if (!current.pending || !current.visible || current.connectionStale || !current.listeners.size) return
        current.pending = false
        for (const listener of current.listeners) listener()
      }

      useEffect(() => {
        hostFullscreen.current = visible ? hostDisplay?.show(sessionId, anchor.current, fullscreen) : undefined
        mountedView.current?.setHostFullscreen(hostFullscreen.current)
      }, [sessionId, visible, panel, navigationRevision, fullscreen, hostDisplay])

      useEffect(() => {
        if (visible && isCurrentHostSession(sessionId)) return registerWhaleDock(sessionId, whaleDock.current)
      }, [sessionId, visible, isCurrentHostSession, registerWhaleDock])

      useEffect(() => {
        hostCollaboration.current = collaboration
        mountedView.current?.setHostCollaboration(collaboration)
      }, [collaboration])

      useEffect(() => {
        const previous = hostConnection.current
        hostConnection.current = connection
        if (previous !== connection && (JSON.stringify(previous?.workspaceScan) !== JSON.stringify(connection?.workspaceScan)
          || JSON.stringify(previous?.projects) !== JSON.stringify(connection?.projects))) {
          mountedView.current?.refreshHostProjectContext?.()
        }
      }, [connection])

      useEffect(() => {
        const current = session.current
        const visibilityChanged = current.visible !== visible
        const connectionChanged = current.connectionStale !== connectionStale
        if (!visible && !isCurrentHostSession(sessionId)) reopening.current = false
        if (current.running && !running) current.pending = true
        if (!current.visible && visible && !current.workspaceRequested) current.pending = true
        if (current.connectionStale && !connectionStale) current.pending = true
        current.running = running
        current.activity = activity
        current.visible = visible
        current.connectionStale = connectionStale
        if (visibilityChanged) mountedView.current?.setHostVisibility?.()
        if (visibilityChanged || connectionChanged) for (const listener of current.scopeListeners) listener()
        mountedView.current?.setHostActivity(activity)
        flushProjection(current)
      }, [running, activity, visible, connectionStale])

      useEffect(() => {
        let view
        const controller = new AbortController()
        setMountReady(false)
        setError(null)
        const current = session.current
        const currentScope = () => !controller.signal.aborted && current.visible && isCurrentHostSession(sessionId)
        const scopeCanWrite = () => currentScope() && !reopening.current && !current.connectionStale
        const skillWrite = operation => async input => {
          if (!scopeCanWrite()) throw scopeError()
          const response = await fetch(base + '/skill-library', {
            method: 'POST', credentials: 'same-origin', signal: controller.signal,
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({session: sessionId, projectId, storeId, operation, input}),
          })
          const result = await response.json()
          if (!response.ok) throw Object.assign(new Error(result.reason || '暂时无法保存技能。'), {status: response.status, code: result.code})
          if (!scopeCanWrite() || result.catalog?.data?.projectId !== projectId || result.catalog?.data?.storeId !== storeId) throw scopeError()
          return result
        }
        const projectChanged = ({ detail: scope }) => {
          const sameSession = sessionId && (scope === sessionId || scope?.sessionId === sessionId)
          if (!sameSession && !(projectId && storeId && scope?.projectId === projectId && scope?.storeId === storeId)) return
          current.pending = true
          flushProjection(current)
          for (const listener of current.scopeListeners) listener()
        }
        window.addEventListener?.('xiaobai:project-changed', projectChanged)
        const scopeUpdates = listener => {
          current.scopeListeners.add(listener)
          return () => current.scopeListeners.delete(listener)
        }
        const scopeError = () => Object.assign(new Error('请从已核对的当前项目会话继续。'),
          { status: 409, code: 'HOST_SESSION_CHANGED' })
        let openingManagementSession = false
        async function openProjectManagementSession() {
          if (openingManagementSession) return false
          if (!currentScope() || current.connectionStale) throw scopeError()
          openingManagementSession = true
          try {
            const target = await read(sessionId, 'management-session', controller.signal)
            if (!currentScope() || current.connectionStale || target?.schema !== 'project-management-session/1'
              || target.projectId !== projectId || target.storeId !== storeId || target.state !== 'available'
              || typeof target.sessionId !== 'string' || !nativeSessionKey.test(target.sessionId) || target.sessionId === sessionId) {
              throw scopeError()
            }
            return await openBoundConversation(target.sessionId, sessionId, controller.signal, { wide: hostFullscreen.current === true })
          } finally {
            openingManagementSession = false
          }
        }
        const dispatchGrants = new Map()
        const moduleDispatchGrants = new Map()
        const nativeObservationKey = (workId, clientIntentId) =>
          `xiaobai:work-native:${JSON.stringify([projectId, storeId, sessionId, workId, clientIntentId])}`
        const checkedRead = async (operation, input) => {
          const result = await read(sessionId, operation, controller.signal, input)
          const data = result.data
          if (projectId && storeId && (data?.projectId !== projectId || data?.storeId !== storeId)) {
            throw Object.assign(new Error('项目绑定已变化，请重新进入项目。'),
              { status: 404, code: 'PROJECT_NOT_BOUND' })
          }
          return result
        }
        const readArchitectureNode = async (operation, node) => {
          if (!currentScope()) throw scopeError()
          const result = await checkedRead(operation, { node })
          if (!currentScope() || result.status !== 'available' || result.data?.nodeId !== node) throw scopeError()
          return result.data
        }
        async function readModuleRecordIndex({nodeId, moduleName, docPath, moduleNamespace}) {
          if (!currentScope() || !projectId || !storeId) throw scopeError()
          const result = await checkedRead('module-records', {node: nodeId, name: moduleName, doc: docPath, moduleNamespace, projectId, storeId})
          const data = result.data
          if (!currentScope() || result.status !== 'available' || data?.schema !== 'module-records/1' || data.nodeId !== (nodeId ?? null)
            || !['specs', 'records', 'errors'].every(key => Array.isArray(data[key]))) throw scopeError()
          return data
        }
        async function readProjectMarkdown(path) {
          if (!currentScope() || !projectId || !storeId) throw scopeError()
          const result = await read(sessionId, 'module-record-source', controller.signal, {path, projectId, storeId})
          if (!currentScope() || result.projectId !== projectId || result.storeId !== storeId || result.path !== path
            || typeof result.text !== 'string') throw scopeError()
          return result.text
        }
        async function saveCrossPlatformConversation(input) {
          if (!scopeCanWrite() || !projectId || !storeId) throw scopeError()
          const response = await fetch(base + '/cross-platform-conversations', {
            method:'POST', credentials:'same-origin', signal:controller.signal,
            headers:{'content-type':'application/json'},
            body:JSON.stringify({session:sessionId, projectId, storeId, input}),
          })
          const result = await response.json()
          if (!response.ok) throw Object.assign(new Error(result.reason), {status:response.status, code:result.code})
          if (!scopeCanWrite() || result.projectId !== projectId || result.storeId !== storeId) throw scopeError()
          return result
        }
        const readSettings = async (operation, input) => {
          const result = await read(sessionId, operation, controller.signal, input)
          if (result.projectId !== projectId || result.storeId !== storeId) throw scopeError()
          return result.status === 'available' ? result.data : result
        }
        const activeMembershipReads = new Map()
        async function activeModuleMembership(moduleId) {
          const existing = activeMembershipReads.get(moduleId)
          if (existing) return existing
          const checking = (async () => {
            let cursor = null
            let asOf
            const seen = new Set()
            do {
              const { data } = await checkedRead('project-directory', { kind: 'module-members', moduleId, limit: 50,
                ...(cursor ? { cursor, as_of_seq: asOf } : {}) })
              if (data?.schema !== 'project-directory/1' || data.kind !== 'module-members' || data.moduleId !== moduleId
                || !decimalWatermark.test(data.asOf ?? '') || (asOf && asOf !== data.asOf) || !Array.isArray(data.items)) {
                throw Object.assign(new Error('暂时无法核对模块成员权限。'), { status: 503, code: 'REQUIRED_FACT_UNKNOWN' })
              }
              if (data.items.some(term => term?.principalId === 'dsh-workbench-operator' &&
                term.sessionId === sessionId && term.state === 'active')) return true
              asOf = data.asOf
              cursor = data.nextCursor
              if (!cursor) return false
              if (seen.has(cursor)) throw Object.assign(new Error('模块成员目录游标重复。'), { status: 503, code: 'REQUIRED_FACT_UNKNOWN' })
              seen.add(cursor)
            } while (currentScope())
            return false
          })()
          activeMembershipReads.set(moduleId, checking)
          try { return await checking }
          finally { activeMembershipReads.delete(moduleId) }
        }
        let readHostSessions = () => []
        async function readDirectory(input) {
          if (!currentScope()) throw scopeError()
          // The managed directory attests a module binding. Native host sessions
          // are available separately, including sessions with no module binding.
          if (['module-questions', 'conversation-questions'].includes(input.kind) ||
            (['module-conversation-intent', 'module-members'].includes(input.kind)
              && managementSession !== 'current')) return { status: 'denied' }
          if (input.kind === 'module-conversations' && (managementSession !== 'current' || !await activeModuleMembership(input.moduleId))) {
            return { status: 'denied', hostSessions: readHostSessions() }
          }
          if (['module-context', 'work-session-intent', 'module-conversation-intent'].includes(input.kind) && input.as_of_seq != null
            && (typeof input.as_of_seq !== 'string' || !decimalWatermark.test(input.as_of_seq))) {
            throw Object.assign(new Error('项目目录的快照编号无效。'), { status: 400, code: 'INVALID_INPUT' })
          }
          const result = await checkedRead('project-directory', input)
          const data = checkedDirectory(result.data, input, projectId, storeId)
          if (input.kind === 'work-session-intent') {
            const intent = data.items[0]
            const key = nativeObservationKey(input.workId, input.clientIntentId)
            if (['native_known', 'bound'].includes(intent.phase) && intent.sessionId === loadNativeObservation(key)) {
              saveNativeObservation(key, null)
            }
          }
          return data
        }
        async function writeProjectContinuity(action) {
          const readOnly = ['operation-list', 'operation-status'].includes(action.action)
          if (!readOnly && !scopeCanWrite()) throw scopeError()
          const receipt = await writeContinuity(sessionId, controller.signal, action)
          if (action.action === 'claim-work-conversation' && receipt?.dispatchGranted === true) {
            const { clientIntentId, workRef } = action.input
            const intent = receipt.object_refs?.find(ref => ref.object_type === 'project_work_native_intent'
              && ref.object_id === clientIntentId && ref.project_id === projectId)
            if (!intent || typeof receipt.nativeSessionId !== 'string' || !nativeSessionKey.test(receipt.nativeSessionId)) {
              throw Object.assign(new Error('建会认领结果无法核对。'), { status: 503, code: 'OPERATION_OUTCOME_UNKNOWN' })
            }
            dispatchGrants.set(clientIntentId, { workRef, intent, nativeSessionId: receipt.nativeSessionId })
          }
          if (action.action === 'claim-module-conversation' && receipt?.dispatchGranted === true) {
            const { moduleRef, clientIntentId } = action.input
            const intent = receipt.pins?.find(ref => ref.object_type === 'module_conversation_intent' && ref.project_id === projectId)
            if (!intent || !nativeSessionKey.test(receipt.nativeSessionId ?? '')) {
              throw Object.assign(new Error('建会认领结果无法核对。'), { status: 503, code: 'OPERATION_OUTCOME_UNKNOWN' })
            }
            moduleDispatchGrants.set(`${moduleRef.object_id}/${clientIntentId}`, { moduleRef, intent, sessionId: receipt.nativeSessionId })
          }
          return receipt
        }
        async function recordNativeResult(key, observationKey, input) {
          const receipt = await writeContinuity(sessionId, undefined, {
            action: 'record-work-conversation-native', projectId, storeId, key, input,
          }, { keepalive: true })
          if (receipt?.status !== 'committed' || !receipt.object_refs?.some(ref => ref.project_id === projectId
            && ref.object_type === 'project_work_native_intent' && ref.object_id === input.clientIntentId)) {
            throw Object.assign(new Error('原生会话记录结果无法核对。'), { status: 503, code: 'OPERATION_OUTCOME_UNKNOWN' })
          }
          if (input.sessionId !== null && input.sessionId === loadNativeObservation(observationKey)) {
            saveNativeObservation(observationKey, null)
          }
          return { ...receipt, sessionId: input.sessionId }
        }
        async function createHostConversation(request) {
          if (!scopeCanWrite()) throw scopeError()
          if (request === undefined) return createProjectConversation(projectDirectory, sessionId, controller.signal)
          if (request.moduleRef) {
            const { moduleRef, clientIntentId, expectedIntentRef } = request
            const grantKey = `${moduleRef.object_id}/${clientIntentId}`
            const grant = moduleDispatchGrants.get(grantKey)
            const reconcile = request.action === 'reconcile'
            if (!reconcile && (!grant || !sameReference(grant.moduleRef, moduleRef) || !sameReference(grant.intent, expectedIntentRef))) {
              throw Object.assign(new Error('请先认领本次建会意图。'), { status: 409, code: 'STALE_REVISION' })
            }
            const targetId = reconcile ? request.expectedNativeSessionId : grant.sessionId
            if (!nativeSessionKey.test(targetId ?? '')) throw scopeError()
            if (!reconcile) {
              moduleDispatchGrants.delete(grantKey)
              try {
                await createProjectConversation(projectDirectory, sessionId, controller.signal, targetId)
              } catch { /* Preserve the dispatched intent and reconcile the exact native ID below. */ }
            }
            return writeContinuity(sessionId, controller.signal, { action: 'link-module-conversation', projectId, storeId,
              key: `link-${targetId}`, input: { moduleRef, clientIntentId, expectedIntentRef, sessionId: targetId } })
          }
          const { workRef, clientIntentId, expectedIntentRef } = request
          const observationKey = nativeObservationKey(workRef?.object_id, clientIntentId)
          const intent = { workRef, clientIntentId, expectedIntentRef }
          if (request.action === 'reconcile') {
            const target = loadNativeObservation(observationKey)
            if (!target) return null
            const input = { ...intent, sessionId: target }
            // The intent CAS can accept a new record attempt even if a previous HTTP outcome is unknown.
            const { operation } = await writeContinuity(sessionId, controller.signal, {
              action: 'operation-register', projectId, storeId, input: { action: 'record-work-conversation-native', input },
            })
            return recordNativeResult(operation.ref, observationKey, input)
          }
          const grant = dispatchGrants.get(clientIntentId)
          if (!grant || !sameReference(grant.workRef, workRef) || grant.workRef.digest !== workRef.digest
            || !sameReference(grant.intent, expectedIntentRef)) {
            throw Object.assign(new Error('请先认领本次建会意图。'), { status: 409, code: 'STALE_REVISION' })
          }
          dispatchGrants.delete(clientIntentId)
          let target = null
          try {
            target = await createProjectConversation(projectDirectory, sessionId, controller.signal, grant.nativeSessionId)
          } catch {
            // The host may have accepted the create even if its reply was lost.
          }
          // Completion belongs to the authenticated origin and outlives the mounted view.
          if (target !== null) saveNativeObservation(observationKey, target)
          return recordNativeResult(`record-native-${grant.nativeSessionId}`, observationKey, { ...intent, sessionId: target })
        }
        Promise.all([
          mountAttempt ? import(`${base}/assets/workbench.js?attempt=${mountAttempt}`) : import('/project-kernel/workbench/assets/workbench.js'),
          mountAttempt ? import(`${base}/native-conversation.js?attempt=${mountAttempt}`) : import('/project-kernel/workbench/native-conversation.js'),
        ]).then(async ([{ mountWorkbench }, { createNativeConversation, dshSessionControls }]) => {
          if (controller.signal.aborted) return
          const normalizePath = value => {
            if (typeof value !== 'string' || !value.trim()) return ''
            const trimmed = value.trim().replaceAll('\\', '/').replace(/\/+$/, '')
            return /^[A-Za-z]:\//.test(trimmed) || trimmed.startsWith('//') ? trimmed.toLowerCase() : trimmed
          }
          readHostSessions = () => {
            if (!currentScope()) return []
            const snap = sessions?.getSnapshot?.()
            if (!snap) return []
            const byId = snap.byId
            const entries = byId instanceof Map ? [...byId.entries()]
              : byId && typeof byId === 'object' ? Object.entries(byId)
              : Array.isArray(snap.items ?? snap.sessions ?? snap)
                ? (snap.items ?? snap.sessions ?? snap).map(item => [item?.sessionId ?? item?.id, item])
                : []
            const expectedDir = normalizePath(projectDirectory)
            const workspaceSnapshot = workspaceState?.getSnapshot?.()
            const workspaces = Array.isArray(workspaceSnapshot?.items) ? workspaceSnapshot.items : []
            const workspacePaths = new Map(workspaces.filter(item => item?.workspaceId)
              .map(item => [item.workspaceId, normalizePath(item.path)]))
            const localWorkspaces = workspaces.filter(item => expectedDir && normalizePath(item?.path) === expectedDir)
            const localSessionIds = new Set(localWorkspaces.flatMap(item => Array.isArray(item.sessionIds) ? item.sessionIds : []))
            const localWorkspaceIds = new Set(localWorkspaces.map(item => item.workspaceId).filter(Boolean))
            const archivedIds = new Set(Array.isArray(workspaceSnapshot?.archivedSessionIds) ? workspaceSnapshot.archivedSessionIds : [])
            const currentEntry = entries.find(([id, item]) => (item?.sessionId ?? item?.id ?? id) === sessionId)?.[1]
            const currentDir = normalizePath(currentEntry?.workspaceDirectory ?? currentEntry?.directory ?? currentEntry?.cwd
              ?? currentEntry?.workspacePath ?? currentEntry?.workspace?.path)
            if (expectedDir && currentDir === expectedDir && currentEntry?.workspaceId && !workspacePaths.has(currentEntry.workspaceId)) {
              localWorkspaceIds.add(currentEntry.workspaceId)
            }
            const out = []
            const seen = new Set()
            for (const [key, s] of entries) {
              const id = s?.sessionId ?? s?.id ?? key
              if (typeof id !== 'string' || !nativeSessionKey.test(id) || seen.has(id) || !s) continue
              if (id !== sessionId) {
                if (s.archived || s.deleted || s.removed || s.detached || s.subagent || s.isSeeded || s.delegationDepth > 0
                  || s.origin === 'subagent' || archivedIds.has(id)) continue
                if ((s.projectId && s.projectId !== projectId) || (s.storeId && s.storeId !== storeId)) continue
                const itemDir = normalizePath(s.workspaceDirectory ?? s.directory ?? s.cwd ?? s.workspacePath ?? s.workspace?.path)
                const workspaceDir = workspacePaths.get(s.workspaceId)
                if (!expectedDir || (itemDir && itemDir !== expectedDir) || (workspaceDir && workspaceDir !== expectedDir)
                  || (!itemDir && !localWorkspaceIds.has(s.workspaceId) && !localSessionIds.has(id))) continue
              }
              seen.add(id)
              const updatedAt = s.updatedAt ?? s.lastActivityAt ?? s.createdAt
              const stamp = typeof updatedAt === 'number' ? updatedAt : Date.parse(updatedAt)
              out.push({
                sessionId: id,
                title: typeof s.title === 'string' ? s.title : (typeof s.name === 'string' ? s.name : ''),
                running: Boolean(s.running),
                agentAvailable: Boolean(s.agentAvailable),
                updatedAt: Number.isFinite(stamp) && Math.abs(stamp) <= 8.64e15 ? new Date(stamp).toISOString() : null,
              })
            }
            return out.sort((a, b) => Number(b.sessionId === sessionId) - Number(a.sessionId === sessionId)
              || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, 50)
          }
          const nativeConversation = createNativeConversation({
            sessions: nativeSessions, sessionStatus, sessionId, directory: projectDirectory, projectId, storeId,
            hostControls: (target, session) => dshSessionControls(target, session, modelDirectories),
            signal: controller.signal, currentScope, scopeCanWrite, base,
            workspaceState, scopeUpdates,
            renderEmbedded: typeof createPortal === 'function' && typeof SessionProvider === 'function'
              && typeof renderSlot === 'function' ? request => openNativePortal(setPortal, request) : undefined,
          })
          async function canOpenHostSession(target) {
            if (!currentScope() || typeof target !== 'string' || !nativeSessionKey.test(target)) return false
            if (target === sessionId) return true
            try {
              // A successful scope read also permits navigation to a read-only session.
              if (nativeConversation) await nativeConversation.verify(target)
              else {
                const params = new URLSearchParams({session: sessionId, target})
                if (projectId && storeId) {
                  params.set('projectId', projectId)
                  params.set('storeId', storeId)
                }
                const response = await fetch(base + '/native-conversation-scope?' + params,
                  {credentials: 'same-origin', signal: controller.signal})
                if (!response.ok) return false
                const data = await response.json()
                if (data.sessionId !== target || data.directory !== projectDirectory || data.projectId !== (projectId ?? null)
                  || data.storeId !== (storeId ?? null)) return false
              }
              return currentScope()
            } catch (error) {
              if ([401, 403, 404].includes(error.status) || !currentScope()) return false
              throw error
            }
          }
          const createIndependentConversation = nativeConversation && (async ({ clientIntentId, reconcile }) => {
            if (!scopeCanWrite() || !/^[a-f0-9-]{36}$/i.test(clientIntentId ?? '')) {
              throw Object.assign(scopeError(), { creationNotAttempted: true })
            }
            const target = `xiaobai-project-${clientIntentId}`
            if (!reconcile) {
              try {
                const created = await createProjectConversation(projectDirectory, sessionId, controller.signal, target)
                if (created !== target) throw Object.assign(new Error('新会话标识无法核对。'), { creationUnconfirmed: true })
              } catch (error) {
                if (!error?.creationUnconfirmed) throw error
                // The authenticated lookup below can recover a lost create reply.
              }
            }
            if (!scopeCanWrite()) throw scopeError()
            try {
              if (await nativeConversation.verify(target) && scopeCanWrite()) return target
            } catch (error) {
              if (error?.code === 'HOST_SESSION_CHANGED') throw error
            }
            throw Object.assign(new Error('新会话结果待核对。可重新读取原建会结果。'), { creationUnconfirmed: true })
          })
          const openProjectDiscussion = nativeConversation && (async target => {
            if (!scopeCanWrite() || !/^xiaobai-project-discussion-[a-f0-9]{32}$/.test(target)) throw scopeError()
            const verify = async () => {
              try { return await nativeConversation.verify(target) && scopeCanWrite() }
              catch (error) { if (error?.code === 'HOST_SESSION_CHANGED') throw error; return false }
            }
            if (await verify()) return target
            if (!scopeCanWrite()) throw scopeError()
            try { await createProjectConversation(projectDirectory, sessionId, controller.signal, target) }
            catch (error) { if (!error?.creationUnconfirmed) throw error }
            if (await verify()) return target
            throw Object.assign(new Error('项目对话连接待核对。再次打开会核对同一个会话。'), { creationUnconfirmed: true })
          })
          view = mountWorkbench(anchor.current, {
            initialOpen: true,
            initialView: entry === 'results' ? 'host-results' : 'overview',
            initialProjectImport: Boolean(projectImportEntry),
            initialWhaleTarget: ['version', 'candidate', 'diagnostics'].includes(entry) ? entry : undefined,
            contained: true,
            projectWorkbench: true,
            currentConversationId: sessionId,
            mascotSessionActive: () => isCurrentHostSession(sessionId) && !controller.signal.aborted,
            hostSessions: readHostSessions,
            nativeConversation,
            createIndependentConversation,
            openProjectDiscussion,
            revealHostConversation: hostDisplay ? (targetId = sessionId) => (
              currentScope() && targetId === sessionId
                ? hostDisplay.revealConversation(sessionId, anchor.current, hostFullscreen.current)
                : false
            ) : undefined,
            restoreWorkLocation: entry === 'resume',
            workLocation,
            hostProject: { name: projectName, directory: projectDirectory, projectId, storeId },
            get hostWorkspaceScan() { return hostConnection.current?.workspaceScan ?? null },
            get hostOutlineName() { return hostConnection.current?.outlineName ?? 'outline' },
            get hostProjects() { return hostConnection.current?.projects ?? [] },
            switchProject: target => openProject(target, controller.signal, {
              fresh: false, wide: hostFullscreen.current === true, source: sessionId ?? null,
            }),
            hostFullscreen: hostFullscreen.current,
            toggleHostFullscreen: hostDisplay ? () => hostDisplay.toggle(sessionId, anchor.current) : undefined,
            showHostProjectConnection: trigger => currentScope() && showProjectConnection(sessionId, trigger),
            createProjectImport: projectId && storeId ? getScope => {
              const selected = () => {
                const scope = getScope()
                return currentScope() && !current.connectionStale && scope?.projectKey === 'default'
                  && scope.projectId === projectId && scope.storeId === storeId
              }
              const call = (operation, endpoint) => async (input = {}) => {
                if (!selected() || (['save', 'bind'].includes(operation) && !scopeCanWrite())) throw scopeError()
                const result = await requestProjectImport(sessionId, controller.signal, {
                  project_key: 'default', project_id: projectId, store_id: storeId, operation, input,
                }, endpoint)
                if (!selected() || (result.projectId && (result.projectId !== projectId || result.storeId !== storeId))) throw scopeError()
                if (result.binding?.status === 'bound' && ['save', 'bind'].includes(operation)) {
                  window.dispatchEvent(new CustomEvent('xiaobai:project-changed', { detail: sessionId }))
                }
                return result
              }
              const analysis = operation => call(operation, '/project-import-analysis')
              const unavailable = () => ({ status: 'unavailable', issues: [{message: '当前会话无法核对原生工程分析。'}] })
              return {
                ...Object.fromEntries(['inspect', 'read', 'save', 'open', 'bind', 'export'].map(operation => [operation, call(operation)])),
                autoReviewDefault: true,
                analysisCapability: () => selected() && nativeConversation ? analysis('capability')() : unavailable(),
                beginAnalysis: input => nativeConversation && scopeCanWrite() ? analysis('begin')(input) : unavailable(),
                readAnalysis: input => nativeConversation ? analysis('read')(input) : unavailable(),
                endAnalysis: input => nativeConversation ? analysis('end')(input) : unavailable(),
              }
            } : undefined,
            projectManagementSession: managementSession,
            openProjectManagementSession: managementSession === 'available' ? openProjectManagementSession : undefined,
            isVisible: () => current.visible,
            session: { projection: { subscribe(listener) {
              current.listeners.add(listener)
              flushProjection(current)
              return () => current.listeners.delete(listener)
            } } },
            theme,
            catalog: () => read(sessionId, 'catalog', controller.signal),
            inbox: input => read(sessionId, 'inbox', controller.signal, input),
            workspace: input => {
              current.workspaceRequested = true
              return checkedRead('workspace', input)
            },
            workflowReadOnly: true,
            workflow: input => input.action === 'read'
              ? read(sessionId, 'workflow', controller.signal, input)
              : Promise.reject(new Error('DSH 工作台只提供读取')),
            hostResultPage: cursor => read(sessionId, 'results', controller.signal, { cursor }).then(result => result.data),
            readWorkSources: cursor => read(sessionId, 'work-sources', controller.signal, cursor ? { cursor } : {}).then(result => result.data),
            readProjectRecord: (ref, asOf) => checkedRead('project-record', { ref, as_of_seq: asOf }).then(result => result.data),
            readMaintenanceDocument: node => readArchitectureNode('maintenance-document', node),
            readProjectArchitectureSource: node => readArchitectureNode('project-architecture-source', node),
            readModuleRecords: readModuleRecordIndex,
            readProjectMarkdown,
            conversationHost: 'DSH',
            saveCrossPlatformConversation,
            readProjectDirectory: readDirectory,
            readProfile: () => readSettings('profile-view'),
            renderContext: (taskRef, tokenBudget, asOf, workId) => readSettings('context-render', {
              task_ref: taskRef, limit: tokenBudget, as_of_seq: asOf, workId,
            }),
            readSkillCatalog: async () => {
              const result = await read(sessionId, 'skill-library', controller.signal)
              const scope = result.status === 'available' ? result.data : result
              if (!currentScope() || (['available', 'unavailable'].includes(result.status) &&
                (scope?.projectId !== projectId || scope?.storeId !== storeId))) throw scopeError()
              return result
            },
            readGovernanceSource: async path => {
              const result = await read(sessionId, 'governance-source', controller.signal, {path})
              if (!currentScope() || result.projectId !== projectId || result.storeId !== storeId || result.path !== path ||
                typeof result.text !== 'string') throw scopeError()
              return result.text
            },
            createSkill: projectId && storeId ? skillWrite('create') : undefined,
            importSkill: projectId && storeId ? skillWrite('import') : undefined,
            readEvidence: async ({ payload, as_of_seq }) => {
              const result = await read(sessionId, 'evidence', controller.signal, {
                ref: payload?.artifact_ref, limit: payload?.max_inline_bytes, as_of_seq,
              })
              if (result.projectId !== projectId || result.storeId !== storeId) throw scopeError()
              return result
            },
            library: async input => {
              const result = await read(sessionId, 'error-library', controller.signal, input)
              if (result.status === 'available' && (result.data.projectId !== projectId || result.data.storeId !== storeId)) throw scopeError()
              return result
            },
            errorLibraryOnly: true,
            projectLearning: {
              read: cursor => projectLearning(sessionId, controller.signal, null, cursor),
              update: input => scopeCanWrite() ? projectLearning(sessionId, controller.signal, input) : Promise.reject(scopeError()),
            },
            hostCollaboration: hostCollaboration.current,
            projectCollaboration: {
              read: () => read(sessionId, 'connection', controller.signal).then(connection => connection.collaboration),
              enable: () => scopeCanWrite() ? enableCollaboration(sessionId, controller.signal) : Promise.reject(scopeError()),
              reopen: async () => {
                if (!scopeCanWrite()) throw scopeError()
                reopening.current = true
                try {
                  const opened = await openProject({ name: projectName, directory: projectDirectory, projectId, storeId }, controller.signal, {
                    fresh: true, wide: hostFullscreen.current === true, source: sessionId, entry: 'resume',
                    location: workLocation.get(),
                  })
                  if (!opened) reopening.current = false
                  return opened
                } catch (problem) {
                  reopening.current = false
                  throw problem
                }
              },
            },
            isProjectReadScopeCurrent: currentScope,
            isProjectWriteScopeCurrent: scopeCanWrite,
            writeProjectContinuity,
            enableBranchAdoption: async () => {
              if (!scopeCanWrite() || managementSession !== 'current') throw scopeError()
              const response = await fetch(base + '/branch-adoption-permission', {
                method: 'POST', credentials: 'same-origin', signal: controller.signal,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ session: sessionId, projectId, storeId, confirm: true }),
              })
              const updated = await response.json().catch(() => null)
              if (!response.ok || updated?.enabled !== true || updated.projectId !== projectId || updated.storeId !== storeId) {
                throw Object.assign(new Error(updated?.reason || '人工选择权限待核对。'), { status: response.status, code: updated?.code })
              }
              if (scopeCanWrite()) for (const listener of current.listeners) listener()
              return updated
            },
            recoverProjectContinuity: true,
            createHostConversation,
            openBoundHostConversation: async target => await canOpenHostSession(target)
              && openBoundConversation(target, sessionId, controller.signal),
            openHostFile: path => currentScope() && openFile(`dsh-resource://file/session/${encodeURIComponent(sessionId)}/${path.split('/').map(encodeURIComponent).join('/')}`),
            openHostFiles: openFiles,
            openHostSession: async target => {
              if (!await canOpenHostSession(target) || !currentScope()) return false
              if (target !== sessionId) return openSession(target)
              return hostDisplay?.revealConversation(sessionId, anchor.current, hostFullscreen.current) || openSession(target)
            },
            showHostConversation: () => {
              if (currentScope() && !hostDisplay?.revealConversation(sessionId, anchor.current, hostFullscreen.current)) {
                return openSession(sessionId)
              }
            },
            downloadHostFile: downloadFile ? path => downloadFile(path, controller.signal) : undefined,
          })
          mountedView.current = view
          view.setHostActivity(current.activity)
          if (await view.whenStylesReady === false) throw new Error('工作台样式加载失败')
          if (!controller.signal.aborted) {
            projectImportEntry?.()
            setMountReady(true)
          }
        }).catch(() => {
          if (!controller.signal.aborted) {
            view?.dispose()
            view = undefined
            mountedView.current = null
            setError('工作台界面加载失败')
          }
        })
        return () => {
          controller.abort()
          window.removeEventListener?.('xiaobai:project-changed', projectChanged)
          mountedView.current = null
          view?.dispose()
        }
      }, [sessionId, theme, projectName, projectDirectory, projectId, storeId, entry, managementSession, mountAttempt])

      const notice = connectionStale ? '项目连接暂未核实，已显示上次确认的内容。'
        : !portal && ['pending', 'unavailable'].includes(toolsStatus) ? toolStatusText[toolsStatus] : null
      return h('div', { 'data-dsh-kernel-workbench': '', style: {
        display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, height: '100%',
        overflow: 'hidden', position: 'relative', contain: 'layout paint', isolation: 'isolate',
        '--desk-bg': hostScheme === 'dark' ? '#141b1b' : '#f7f6f0', backgroundColor: 'var(--desk-bg)',
      } },
        !mountReady && h('div', { style: { position: 'absolute', inset: 0, zIndex: 1 } },
          h(EntryShell, { title: projectName }, error
            ? h('div', { className: 'pk-project-entry-error' },
              h('p', { role: 'alert', className: 'pk-project-notice' }, error),
              h('div', null, h('button', { type: 'button', className: 'pk-project-button pk-project-primary',
                onClick: () => { setError(null); setMountAttempt(value => value + 1) } }, '重新加载工作台')))
            : h(ConnectionStage, null, '正在加载工作台界面…'))),
        mountReady && notice && h('div', { className: 'pk-project-refresh-note' },
          h('style', null, projectBindingCss), h('span', { role: 'status' }, notice), connectionStale &&
            h('button', { type: 'button', className: 'pk-project-button', onClick: refreshConnection }, '重新核对连接'),
          connectionReason && h('details', null, h('summary', null, '读取详情'), h('p', null, connectionReason))),
        mountReady && portal && projectId && storeId && !connectionStale && h(ConversationToolsNotice, {
          key: portal.target, portal, directory: projectDirectory, projectId, storeId, sessions, visible }),
        h('div', { ref: anchor, inert: !mountReady ? '' : undefined,
          style: { flex: '1 1 0', minHeight: 0, minWidth: 0, visibility: mountReady ? undefined : 'hidden' } }),
        h('div', { ref: whaleDock, 'data-dsh-whale-dock': '', style: {
          position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 6, overflow: 'visible',
        } }),
        portal && h(NativePortal, { entry: portal, SessionProvider, renderSlot }))
    }

    function KernelPane({ sessionId, useSession, useSessionStatus, useTabInfo, sessions, nativeSessions, modelDirectories, sessionStatus, theme, hostDisplay, workLocation,
      openFile, openFiles, openSession, openProject, createProjectConversation, openBoundConversation, downloadFile,
      isCurrentHostSession, showProjectConnection, registerWhaleDock, SessionProvider, renderSlot, workspaceState,
      openWorkbench, pendingProjectImport }) {
      const { sidebar, panel, tab } = useTabInfo()
      const visible = tab.visible
      const running = useSession(value => value?.running === true)
      const pending = useSessionStatus?.(states => states.get(sessionId)?.pendingInteraction?.kind)
      const agentAvailable = useSyncExternalStore(listener => sessions?.subscribe(listener) ?? (() => {}),
        () => sessions?.getSnapshot().byId?.[sessionId]?.agentAvailable)
      const activity = pending ? ['approval', 'question', 'plan-review'].includes(pending) ? pending : 'waiting'
        : running ? 'running' : null
      const [opened, setOpened] = useState(visible)
      useEffect(() => {
        if (visible) setOpened(true)
      }, [visible])
      const [value, refresh] = useConnection(sessionId, visible || opened, running, visible, agentAvailable,
        tab.navigation?.params?.kernelImportToken)
      if (value?.status === 'connected') {
        const project = boundProject(value)
        const requestedEntry = tab.navigation?.params?.kernelEntry
        const projectImportEntry = requestedEntry === 'project-import' ?
          pendingProjectImport(tab.navigation?.params?.kernelImportToken, project) : undefined
        const entry = ['results', 'version', 'candidate', 'diagnostics'].includes(requestedEntry) ? requestedEntry
          : (requestedEntry === 'resume' || tab.navigation?.revision === 0) ? 'resume' : 'project'
        const key = JSON.stringify([tab.id, tab.navigation?.revision, project.directory, project.projectId, project.storeId])
        return h(Workbench, { key, sessionId, theme, running, activity, visible, panel: panel?.id,
          navigationRevision: tab.navigation?.revision, fullscreen: sidebar?.fullscreen,
          hostDisplay, sessions, nativeSessions, modelDirectories, sessionStatus, projectName: project.name, projectDirectory: project.directory,
          projectId: project.projectId, storeId: project.storeId, entry, connectionStale: value.connectionStale,
          connection: value, connectionReason: value.connectionReason, toolsStatus: value.toolsStatus, refreshConnection: refresh,
          collaboration: value.collaboration, managementSession: value.managementSession,
          openFile, openFiles, openSession, openProject, createProjectConversation, openBoundConversation,
          workLocation, isCurrentHostSession, showProjectConnection, registerWhaleDock,
          SessionProvider, renderSlot, workspaceState, projectImportEntry,
          downloadFile: downloadFile ? (path, signal) => downloadFile(project.directory, path, signal) : undefined,
        })
      }
      return visible ? h('div', { style: { height: '100%', minHeight: 0 } },
        h(ConnectionDetails, { sessionId, value, refresh, openProject, openWorkbench })) : null
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight', 'theme', 'uiWorkspace', 'workspaces', 'sessions', 'remote', 'remote.workspaceFiles'],
      apply(ctx) {
        const mounted = ctx.sidebarRight.mounted
        const isCurrentHostSession = sessionId => mounted.getSnapshot() === sessionId
        const workspaceFiles = ctx.remote?.workspaceFiles
        const sidebar = ctx.sidebarRight
        const hostDisplay = typeof sidebar.focusedTarget === 'function' && typeof sidebar.toggleFullscreen === 'function'
          ? { show: showHostDisplay, toggle: (sessionId, element) => {
            const target = dockedTarget(sessionId, element)
            if (target) sidebar.toggleFullscreen(target)
          }, revealConversation: (sessionId, element, fullscreen) => {
            const target = dockedTarget(sessionId, element)
            if (!target) return false
            if (fullscreen) sidebar.toggleFullscreen(target)
            else if (sidebar.isExpanded?.()) sidebar.toggleExpanded?.()
            return true
          } } : undefined
        let reveal
        let expandOnOpen
        let connectionDialog
        let importNavigation
        let importSequence = 0
        let activeWhaleDock
        let onWhaleDockChanged
        function registerWhaleDock(sessionId, element) {
          const dock = { sessionId, element }
          activeWhaleDock = dock
          onWhaleDockChanged?.()
          return () => {
            if (activeWhaleDock !== dock) return
            activeWhaleDock = undefined
            onWhaleDockChanged?.()
          }
        }
        function registerConnectionDialog(sessionId, show) {
          const dialog = { sessionId, show }
          connectionDialog = dialog
          return () => { if (connectionDialog === dialog) connectionDialog = undefined }
        }
        function showProjectConnection(sessionId, trigger) {
          if (mounted.getSnapshot() !== sessionId || connectionDialog?.sessionId !== sessionId) return false
          connectionDialog.show(trigger)
          return true
        }
        const sessionLocations = new Map()
        const workLocationForSession = sessionId => ({
          get: () => sessionLocations.get(sessionId) ?? null,
          set(value) {
            sessionLocations.delete(sessionId)
            if (value && sessionId) {
              sessionLocations.set(sessionId, value)
              if (sessionLocations.size > 24) sessionLocations.delete(sessionLocations.keys().next().value)
            }
          },
        })
        const theme = {
          getSnapshot: () => ctx.theme.getTheme().active.colorScheme,
          subscribe: listener => ctx.on('theme/change', listener),
        }

        function dockedTarget(sessionId, element) {
          if (!element || mounted.getSnapshot() !== sessionId) return undefined
          const target = sidebar.focusedTarget(element)
          return target?.host === 'dock' && target.sessionId === sessionId ? target : undefined
        }

        function showHostDisplay(sessionId, element, fullscreen) {
          const target = dockedTarget(sessionId, element)
          if (expandOnOpen === sessionId) {
            expandOnOpen = undefined
            if (target && fullscreen === false && window.matchMedia('(min-width: 768px)').matches) sidebar.toggleFullscreen(target)
          }
          return target ? fullscreen : undefined
        }

        // A discussion with an unsent draft is still blank in DSH's session list.
        // Keep its native composer available to the workbench's embedded panel.
        const isProjectSession = id => typeof id === 'string' && /^xiaobai-project-(?:discussion-[a-f0-9]{32}|[a-f0-9-]{36})$/i.test(id)
        const pendingShells = new Map()
        function ordinaryShell(workspaceId) {
          const catalog = ctx.workspaces.list?.getSnapshot()
          const sessions = ctx.sessions.list?.getSnapshot()
          const workspace = catalog?.items?.find(item => item.workspaceId === workspaceId)
          if (catalog?.phase !== 'ready' || sessions?.phase !== 'ready' || !Array.isArray(sessions.ids)
            || !workspace?.path || !Array.isArray(workspace.sessionIds) || !Array.isArray(catalog.archivedSessionIds)) {
            throw new Error('暂时无法核对目标工作区的普通会话。')
          }
          const existing = sessions.ids.find(id => {
            const row = sessions.byId[id]
            return !isProjectSession(id) && row?.blank === true && row.cwd === workspace.path
              && workspace.sessionIds.includes(id) && !catalog.archivedSessionIds.includes(id)
          })
          if (existing) return existing
          if (!pendingShells.has(workspaceId)) {
            const creation = ctx.sessions.create({ workspaceId }).finally(() => pendingShells.delete(workspaceId))
            pendingShells.set(workspaceId, creation)
          }
          return pendingShells.get(workspaceId)
        }

        let projectNavigation = 0
        async function openProject(project, signal, { fresh = false, wide = true, source, entry = 'project', location } = {}) {
          const current = source === undefined ? mounted.getSnapshot() : source
          if (signal.aborted || (mounted.getSnapshot() ?? null) !== (current ?? null)) return false
          const navigation = ++projectNavigation
          const canOpen = retainedTarget => {
            if (signal.aborted || navigation !== projectNavigation) return false
            const mountedId = mounted.getSnapshot() ?? null
            // With no previous session, DSH publishes the retained target just before its beforeOpen callback.
            return mountedId === (current ?? null) || (current == null && typeof retainedTarget === 'string' && mountedId === retainedTarget)
          }
          let request
          const superseded = new Error('当前 DSH 会话已切换')
          try {
            const workspace = await ctx.workspaces.create({ path: project.directory })
            if (!canOpen()) return false
            if (fresh) {
              const target = await ctx.sessions.create({ workspaceId: workspace.workspaceId })
              if (!canOpen()) return false
              reveal = request = { current, target, wide, entry, location }
              await ctx.uiWorkspace.openSession(target)
              return true
            }
            const reserved = new Error('目标会话属于工作台的独立对话')
            try {
              await ctx.uiWorkspace.openWorkspace(workspace.workspaceId, target => {
                if (!canOpen(target)) throw superseded
                if (isProjectSession(target)) throw reserved
                reveal = request = { current, target, wide, entry }
              })
            } catch (error) {
              if (error !== reserved) throw error
              if (!canOpen()) return false
              const target = await ordinaryShell(workspace.workspaceId)
              if (!canOpen()) return false
              if (typeof target !== 'string' || !nativeSessionKey.test(target) || isProjectSession(target)) {
                throw new Error('未能核对普通会话的建会结果。')
              }
              reveal = request = { current, target, wide, entry }
              await ctx.uiWorkspace.openSession(target)
            }
            if (!request) return false
            if (reveal === request && request.target === current && canOpen()) revealWorkbench(current, request)
            return true
          } catch (error) {
            if (reveal === request) reveal = undefined
            if (error === superseded || (!request && !canOpen())) return false
            throw error
          }
        }

        async function createProjectConversation(directory, source, signal, nativeSessionId) {
          const workspace = await ctx.workspaces.create({ path: directory }).catch(cause => {
            throw Object.assign(new Error('暂时无法准备新会话的项目工作区。', { cause }), { creationNotAttempted: true })
          })
          if (signal.aborted || mounted.getSnapshot() !== source) {
            throw Object.assign(new Error('当前会话已切换'), { creationNotAttempted: true })
          }
          try {
            const target = await ctx.sessions.create({ workspaceId: workspace.workspaceId,
              ...(nativeSessionId ? { sessionId: nativeSessionId } : {}) })
            if (typeof target === 'string' && (nativeSessionId ? nativeSessionKey.test(target) : target)) return target
          } catch (error) {
            const rpc = error?.rpcError
            const publication = rpc?.details
            if (nativeSessionId && error?.name === 'SessionCreateError' && error.requestedSessionId === nativeSessionId
              && ['session/workspace-attach-failed', 'workspace-attach-failed'].includes(rpc?.code)
              && publication?.workspaceId === workspace.workspaceId
              && typeof publication.sessionId === 'string' && nativeSessionKey.test(publication.sessionId)) {
              return publication.sessionId
            }
            // The host may have created the session before its reply was lost.
          }
          throw Object.assign(new Error('未收到新会话标识'), { creationUnconfirmed: true })
        }

        async function openBoundConversation(target, source, signal, { wide = false } = {}) {
          if (signal.aborted || mounted.getSnapshot() !== source) return false
          if (target !== source) {
            const request = { current: source, target, wide, entry: 'resume' }
            reveal = request
            try {
              await ctx.uiWorkspace.openSession(target)
              if (reveal === request && mounted.getSnapshot() === target) revealWorkbench(target, request)
            } catch (error) {
              if (reveal === request) reveal = undefined
              throw error
            }
          }
          return true
        }

        function revealWorkbench(sessionId, { wide = true, entry = 'project', location, project } = {}) {
          if (sessionId == null || mounted.getSnapshot() !== sessionId) return false
          if (entry === 'project-import' && (!project?.projectId || !project?.storeId)) return false
          importNavigation = entry === 'project-import' ? {sessionId, token: ++importSequence,
            projectId: project.projectId, storeId: project.storeId} : undefined
          expandOnOpen = wide && hostDisplay && window.matchMedia('(min-width: 768px)').matches ? sessionId : undefined
          try {
            sidebar.openTab(panelId, { params: { kernelEntry: entry,
              ...(importNavigation ? {kernelImportToken: importNavigation.token} : {}) } })
            if (location) workLocationForSession(sessionId).set(location)
            reveal = undefined
            return true
          } catch (error) {
            expandOnOpen = undefined
            importNavigation = undefined
            throw error
          }
        }

        async function downloadFile(sessionId, directory, path, signal) {
          const name = path.split('/').at(-1)
          if (!/\.html?$/i.test(name) || path.split('/').some(part => !part || part === '.' || part === '..')
            || /[:\\\u0000-\u001f]/.test(path)) throw new Error('Invalid project HTML path')
          const response = await workspaceFiles.readBytes(sessionId, path, {}, signal)
          if (signal.aborted || mounted.getSnapshot() !== sessionId) return
          const value = response?.value
          if (response?.ok !== true || !expectedProjectFile(directory, path, value?.absolutePath)
            || !(value.data instanceof Uint8Array) || value.offset !== 0 || value.eof !== true
            || (value.bytes !== undefined && value.bytes !== value.data.byteLength)) throw new Error('Project HTML could not be read')
          const href = URL.createObjectURL(new Blob([value.data], { type: 'application/octet-stream' }))
          const link = document.createElement('a')
          link.href = href
          link.download = name
          try { link.click(); return true } finally { setTimeout(() => URL.revokeObjectURL(href), 1000) }
        }

        function ProjectEntry({ wide }) {
          const sessionId = useSyncExternalStore(listener => mounted.subscribe(listener), () => mounted.getSnapshot())
          useEffect(() => {
            if (expandOnOpen !== sessionId) expandOnOpen = undefined
            if (importNavigation?.sessionId !== sessionId) importNavigation = undefined
            if (!reveal || sessionId == null) return
            if (reveal.target === sessionId) {
              // A native navigation publishes the target before the right tab's store is adopted.
              try { revealWorkbench(sessionId, reveal) } catch { /* The Projects dialog can reopen the tab. */ }
            } else if (reveal.current !== sessionId) reveal = undefined
          }, [sessionId])
          return h(ProjectDialog, { key: sessionId, sessionId, wide, openProject, registerConnectionDialog,
            openWorkbench: (entry, project) => revealWorkbench(sessionId, { entry, project }),
          })
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: panelId, kind: panelId, title: () => workbenchTitle, keepMounted: true,
          guide: [{ id: panelId, order: 50, title: () => workbenchTitle, description: () => '查看项目需求、模块、知识与交接记录' }],
        }), 'kernel: native right pane type')
        ctx.slots.inject(paneSlot, () => ctx.slots.register(
          { name: paneSlot, key: panelId, children: { [nativePaneSlot]: { kind: 'single', scope: 'session' } } },
          props => h(KernelPane, { ...props, key: props.sessionId, theme, hostDisplay,
            registerWhaleDock,
            workLocation: workLocationForSession(props.sessionId),
            isCurrentHostSession,
            sessions: ctx.sessions.list,
            nativeSessions: ctx.sessions,
            modelDirectories: ctx.get?.('modelDirectories'),
            sessionStatus: ctx.get?.('uiSession')?.sessionStatus,
            workspaceState: ctx.workspaces.list,
            openFile: address => ctx.sidebarRight.openResource(address),
            openFiles: ctx.sidebarRightTabs.get?.('files') ? () => {
              if (mounted.getSnapshot() === props.sessionId) ctx.sidebarRight.openTab('files')
            } : undefined,
            openSession: id => ctx.uiWorkspace.openSession(id),
            openProject, createProjectConversation, openBoundConversation, showProjectConnection,
            openWorkbench: (entry, project) => revealWorkbench(props.sessionId, {entry, project}),
            pendingProjectImport: (token, project) => {
              const request = importNavigation
              if (!request || request.token !== token || request.sessionId !== props.sessionId ||
                request.projectId !== project.projectId || request.storeId !== project.storeId) return undefined
              return () => { if (importNavigation === request) importNavigation = undefined }
            },
            downloadFile: typeof workspaceFiles?.readBytes === 'function'
              ? (directory, path, signal) => downloadFile(props.sessionId, directory, path, signal) : undefined,
          }),
        ))
        ctx.slots.inject(nativePaneSlot, () => ctx.slots.register({ name: nativePaneSlot }, EmbeddedNativeConversation))
        const fenceSlot = 'conversation.chat.markdown.fence'
        const React = require('react')
        if (React.lazy && React.Suspense) {
          const ProjectFence = React.lazy(() => import('/project-kernel/workbench/proposal-fences.js')
            .then(({ makeProposalFence }) => ({ default: makeProposalFence(ctx, React) }))
            .catch(() => ({ default: ({ children }) => children })))
          function ProposalSource(props) {
            return h(React.Suspense, { fallback: props.children }, h(ProjectFence, props))
          }
          for (const key of ['xiaobai-basis-proposal', 'xiaobai-module-proposal']) {
            ctx.slots.inject(fenceSlot, () => ctx.slots.register({
              name: fenceSlot, key, id: '@project-kernel/dsh-workbench/' + key,
            }, ProposalSource))
          }
          const turnTail = 'conversation.chat.turnTail'
          const ProposalAdoption = React.lazy(() => import('/project-kernel/workbench/proposal-fences.js')
            .then(({ makeProposalAdoption }) => ({ default: makeProposalAdoption(ctx, React) }))
            .catch(() => ({ default: () => null })))
          ctx.slots.inject(turnTail, () => ctx.slots.register({
            name: turnTail, id: '@project-kernel/dsh-workbench/proposal-adoption',
          }, props => h(React.Suspense, { fallback: null }, h(ProposalAdoption, props))))
          async function refreshInlineImport({ sessionId, receipt }) {
            if (receipt.status !== 'adopted' && receipt.status !== 'saved-unbound') return
            try {
              let identity = receipt.projectId && receipt.storeId ? receipt : null
              if (!identity) {
                const connection = await read(sessionId, 'connection')
                if (connection.status === 'connected') identity = connection.projectIdentity
              }
              if (identity?.projectId && identity.storeId) window.dispatchEvent(new CustomEvent('xiaobai:project-changed', {
                detail: { projectId: identity.projectId, storeId: identity.storeId },
              }))
            } catch { /* The native card still displays the actual save receipt. */ }
          }
          const ImportTurnCard = React.lazy(() => import('/project-kernel/workbench/import-turn-card.js')
            .then(({ makeImportTurnCard }) => ({ default: makeImportTurnCard(ctx, React, { onSettled: refreshInlineImport }) }))
            .catch(() => ({ default: () => null })))
          ctx.slots.inject(turnTail, () => ctx.slots.register({
            name: turnTail, id: '@project-kernel/dsh-workbench/import-turn-review',
          }, props => typeof props.sessionId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(props.sessionId) &&
            props.turn?.status === 'closed' ? h(React.Suspense, { fallback: null }, h(ImportTurnCard, props)) : null))
        }
        ctx.slots.inject(entrySlot, () => ctx.slots.register(
          { name: entrySlot, id: 'kernel-project', order: 50, label: '项目' }, ProjectEntry,
        ))
        if (typeof document !== 'undefined' && document.body) ctx.effect(() => {
          let disposed = false
          let release
          import('/project-kernel/workbench/whale-session.js').then(({ mountSessionWhale }) => {
            if (!disposed) release = mountSessionWhale({ sidebar, read, theme, sessionList: ctx.sessions.list,
              open: (id, entry) => revealWorkbench(id, { wide: false, entry }), showConnection: showProjectConnection,
              getDock: id => activeWhaleDock?.sessionId === id ? activeWhaleDock?.element : null,
              subscribeDock(listener) {
                onWhaleDockChanged = listener
                return () => { if (onWhaleDockChanged === listener) onWhaleDockChanged = undefined }
              },
            })
          }).catch(error => { if (!disposed) console.error('助手伴侣加载失败', error.message) })
          return () => { disposed = true; release?.() }
        }, 'kernel: whale in native chat')
      },
    }
  },
})
