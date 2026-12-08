import { mountWhale } from './assets/mascot/whale.js'

// The chat owns this mount, so closing the workbench leaves its entry reachable.
export function mountSessionWhale({ sidebar, read, open, sessionList, showConnection, getDock, subscribeDock, theme }) {
  const current = () => sidebar.mounted.getSnapshot() ?? null
  const panelOpen = () => Boolean(sidebar.isExpanded?.() && sidebar.active?.()?.kind === 'kernel')
  let scope
  let reading
  let changing = false
  let connection
  let status = {}
  let workbench = {}
  let workbenchAppearance = {}
  let forwarding
  let disposed = false
  let dirty = false
  const pet = mountWhale(document.body, {
    storageKey: 'xiaobai-dsh-whale-layout',
    getStatus: () => {
      const opened = panelOpen()
      const appearance = opened ? workbenchAppearance : undefined
      return { ...status, ...workbench, theme: appearance?.theme ?? theme?.getSnapshot?.(), palette: appearance?.palette,
        notifications: sameProject() ? workbench.notifications : [], cue: sameProject() ? workbench.cue : null,
        overlayOpen: Boolean(workbench.overlayOpen && opened && getDock?.(current())),
        panelOpen: opened, scope, canOpen: Boolean(scope) }
    },
    onAction: act,
    onInspect: () => { void refresh() },
  })
  const syncDock = () => { pet.setDock(getDock?.(current())); pet.update() }
  const unsubscribeDock = subscribeDock?.(syncDock)
  const unsubscribeTheme = theme?.subscribe?.(() => pet.update())

  function requestSync() {
    if (scope) window.dispatchEvent(new CustomEvent('xiaobai:workbench-mascot-request', { detail: { sessionId: scope } }))
  }

  function sameProject() {
    const identity = connection?.projectIdentity
    return connection?.status === 'connected' && identity?.projectId && identity.storeId &&
      workbench.projectId === identity.projectId && workbench.storeId === identity.storeId
  }

  function syncWorkbench(event) {
    const next = event.detail
    if (!scope || next?.sessionId !== scope || scope !== current()) return
    workbenchAppearance = { theme: next.theme, palette: next.palette }
    workbench = {
      projectId: next.projectId, storeId: next.storeId,
      motionOff: Boolean(next.motionOff),
      overlayOpen: Boolean(next.overlayOpen), notifications: Array.isArray(next.notifications) ? next.notifications : [],
      cue: next.cue ?? null,
    }
    pet.update()
    if (next.ready === true && sameProject() && forwarding?.revealed) deliver(forwarding)
  }

  function deliver(pending) {
    if (forwarding !== pending || pending.sending || !pending.revealed || pending.id !== current() || !sameProject() ||
        pending.projectId !== workbench.projectId || pending.storeId !== workbench.storeId) return
    // The mounted IDE acknowledges only actions it can route at the current session and read watermark.
    pending.sending = true
    const handled = !window.dispatchEvent(new CustomEvent('xiaobai:workbench-mascot-action', {
      cancelable: true, detail: { sessionId: pending.id, projectId: pending.projectId, storeId: pending.storeId,
        action: pending.action, cueKey: pending.cueKey },
    }))
    pending.sending = false
    if (handled) pending.finish()
  }

  function openNotification(id, action) {
    return new Promise((resolve, reject) => {
      if (!sameProject()) throw new Error('当前项目已变化，请重新打开通知。')
      const pending = { id, action, projectId: workbench.projectId, storeId: workbench.storeId,
        cueKey: workbench.cue?.key, revealed: false, finish(error) {
        if (forwarding !== pending) return
        forwarding = undefined
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      } }
      const timer = setTimeout(() => pending.finish(new Error('工作台尚未就绪，请重新打开通知。')), 10000)
      forwarding = pending
      try {
        if (!panelOpen() && !open(id, 'project')) throw new Error('工作台尚未打开。')
        pending.revealed = true
        deliver(pending)
        if (forwarding === pending) requestSync()
      } catch (error) { pending.finish(error) }
    })
  }

  function resetScope() {
    reading?.abort()
    reading = null
    scope = current()
    connection = null
    workbench = {}
    workbenchAppearance = {}
    forwarding?.finish(new Error('当前会话已切换。'))
    status = { connected: false, canConnect: false, message: scope ? '正在核对当前项目。' : '打开有工作目录的原生会话即可接入。' }
    pet.update()
    requestSync()
  }
  async function refresh() {
    if (disposed) return
    if (scope !== current()) resetScope()
    syncDock()
    if (!scope || document.hidden) return
    if (reading) { dirty = true; return }
    const id = scope
    const request = new AbortController()
    reading = request
    const live = () => !request.signal.aborted && !disposed && current() === id
    try {
      const value = await read(id, 'connection', request.signal)
      if (!live()) return
      const changedProject = value.status !== connection?.status || value.projectIdentity?.projectId !== connection?.projectIdentity?.projectId ||
        value.projectIdentity?.storeId !== connection?.projectIdentity?.storeId
      connection = value
      if (changedProject) {
        forwarding?.finish(new Error('当前项目已变化，请重新打开通知。'))
        if (!sameProject()) workbench = {}
      }
      const connected = value.status === 'connected'
      status = {
        connected, project: value.project?.name, canConnect: Boolean(value.canRegister || value.detached),
        canDisconnect: Boolean(value.projectIdentity),
        connection: connected ? '原生会话已绑定' : '原生会话',
        fault: value.toolsStatus === 'unavailable',
        message: value.toolsStatus === 'unavailable' ? '项目工具未能加载，请查看连接诊断。'
          : connected && value.toolsStatus !== 'ready' ? '项目已绑定，工具将在原生会话启动时装配。' : undefined,
      }
      pet.update()
      if (connected && changedProject) requestSync()
      if (connected) {
        const result = await read(id, 'whale-status', request.signal)
        if (!live()) return
        if (result?.status?.seq == null || (value.projectIdentity &&
            (result.projectId !== value.projectIdentity.projectId || result.storeId !== value.projectIdentity.storeId))) {
          throw new Error('当前会话的项目账本暂时无法核对。')
        }
        const facts = result.status
        status = { ...status, ...facts, fault: Boolean(status.fault || facts.fault) }
      }
    } catch (error) {
      if (live()) {
        workbench = {}
        connection = null
        status = { ...status, fault: true, canConnect: false, message: error.message || '连接读取失败。' }
      }
    } finally {
      if (reading === request) reading = null
      if (live()) pet.update()
      if (!reading && dirty && !disposed) { dirty = false; void refresh() }
    }
  }

  async function act(action) {
    const id = scope
    if (!id || id !== current()) throw new Error('请先选择当前原生会话。')
    if (action.startsWith('notification:') || action === 'dismiss-cue') return openNotification(id, action)
    if (action === 'connect' || action === 'disconnect') {
      if (changing || !connection?.cwd) throw new Error('请先核对当前会话的目录。')
      changing = true
      const before = connection
      try {
        const identity = before.projectIdentity
        const response = await fetch('/project-kernel/workbench/session-mode', {
          method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: id, cwd: before.cwd, attached: action === 'connect',
            projectId: identity?.projectId ?? null, storeId: identity?.storeId ?? null }),
        })
        const receipt = await response.json()
        if (!response.ok || (action === 'disconnect' ? !receipt.detached : receipt.status !== 'connected')) {
          throw new Error(receipt.reason || '接入状态已变化，请核对后重试。')
        }
        if (id === current()) {
          if (action === 'disconnect') { connection = null; workbench = {}; pet.update(); closePanel() }
          else open(id, 'project')
        }
      } finally {
        changing = false
        reading?.abort()
        reading = null
        await refresh()
      }
      return
    }
    if (action === 'diagnostics' && (!connection || status.fault && !connection.project)) {
      if (!showConnection(id, document.activeElement)) open(id, 'project')
    } else if (action === 'toggle' && panelOpen()) closePanel()
    else if (!open(id, ['version', 'candidate', 'diagnostics'].includes(action) ? action : 'project')) {
      throw new Error('工作台尚未打开。')
    }
    pet.update()
  }
  function closePanel() {
    const tab = sidebar.active?.()
    if (tab?.kind === 'kernel') sidebar.close(tab.id)
  }

  const unsubscribe = sidebar.mounted.subscribe(refresh)
  let debounce
  const unsubscribeList = sessionList?.subscribe?.(() => {
    clearTimeout(debounce)
    debounce = setTimeout(refresh, 350)
  })
  function projectChanged(event) {
    const sessionId = current()
    if (sessionId && (event.detail === sessionId || event.detail?.sessionId === sessionId)) {
      resetScope()
      void refresh()
    }
  }
  document.addEventListener('visibilitychange', refresh)
  window.addEventListener('focus', refresh)
  window.addEventListener('xiaobai:project-changed', projectChanged)
  window.addEventListener('xiaobai:workbench-mascot-sync', syncWorkbench)
  void refresh()
  return () => {
    disposed = true
    reading?.abort()
    unsubscribe?.()
    unsubscribeList?.()
    unsubscribeDock?.()
    unsubscribeTheme?.()
    forwarding?.finish(new Error('工作台已关闭。'))
    clearTimeout(debounce)
    document.removeEventListener('visibilitychange', refresh)
    window.removeEventListener('focus', refresh)
    window.removeEventListener('xiaobai:project-changed', projectChanged)
    window.removeEventListener('xiaobai:workbench-mascot-sync', syncWorkbench)
    pet.destroy()
  }
}
