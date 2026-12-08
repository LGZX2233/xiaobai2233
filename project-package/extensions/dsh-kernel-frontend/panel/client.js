window.__ModuleLoader__.load({
  id: '@project-kernel/dsh-panel',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useId, useRef, useState } = React
    const headerSlot = 'conversation.session.header.actions'
    const draftSlot = 'conversation.input.dock'

    const colors = {
      surface: 'var(--dsw-alias-bg-base, Canvas)',
      text: 'var(--dsw-alias-label-primary, CanvasText)',
      border: 'var(--dsw-alias-border-l1, GrayText)',
    }
    const buttonStyle = {
      background: 'transparent',
      color: colors.text,
      border: `1px solid ${colors.border}`,
      borderRadius: 6,
      padding: '4px 9px',
      font: 'inherit',
      cursor: 'pointer',
    }
    const dialogStyle = {
      width: 'min(680px, calc(100vw - 32px))',
      maxHeight: 'min(720px, calc(100vh - 32px))',
      padding: 20,
      border: `1px solid ${colors.border}`,
      borderRadius: 12,
      background: colors.surface,
      color: colors.text,
      boxSizing: 'border-box',
      overflowWrap: 'anywhere',
    }
    const flex = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
    }
    const muted = { fontSize: '0.86em', opacity: 0.85 }

    const errors = {
      unauthorized: 'DSH 登录已失效，请重新进入会话。',
      missing_session: '请先打开一个已创建的 DSH 会话。',
      workspace_unbound: '当前会话的工作区尚未绑定到这个 xiaobai 项目。',
      store_unavailable: 'xiaobai 尚未创建项目库。',
      project_read_unavailable: '此 xiaobai 配置未授予项目读取权限。',
      snapshot_unavailable: 'xiaobai 项目记录读取失败。可以刷新重试。',
    }
    const statuses = {
      draft: '草稿',
      design_confirmed: '设计已确认',
      pending: '待审阅',
      expired: '已过期',
      approved: '已同意',
      denied: '已拒绝',
      planned: '待执行',
      running: '执行中',
      completed: '已完成',
      succeeded: '已成功',
      failed: '失败',
      cancelled: '已取消',
    }

    function Record({ row }) {
      const labels = [row.pointer === 'draft' ? '草稿' : '当前']
      const status = statuses[row.status] ?? row.status
      if (status && !labels.includes(status)) labels.push(status)
      return h('li', { style: { marginTop: 8 } },
        h('strong', null, row.title), ' · ', labels.join(' · '),
        h('div', { style: muted }, row.objectId, ' / ', row.revisionId),
        ...Object.entries(row.details).map(([label, value]) =>
          h('div', { key: label, style: { fontSize: '0.9em' } },
            label, '　', Array.isArray(value) ? value.join('、') : value)))
    }

    function Snapshot({ value }) {
      return h(React.Fragment, null,
        h('p', { style: muted }, '项目 ', value.projectId, ' · 账本提交 ', value.asOfSeq),
        value.sections.map(section => h('section', {
          key: section.type,
          style: { padding: '9px 0', borderTop: `1px solid ${colors.border}` },
        },
        h('div', { style: flex },
          h('h3', { style: { margin: 0, fontSize: '1em' } }, section.title),
          h('span', { style: muted }, section.total ? `${section.total} 条记录` : '暂无记录')),
        section.rows.length > 0 && h('ul', { style: { margin: 0, paddingInlineStart: 20 } },
          section.rows.map(row => h(Record, { key: `${row.objectId}:${row.pointer}`, row }))),
        section.total > section.rows.length && h('div', { style: muted }, '显示最近 ', section.rows.length, ' 条'))))
    }

    function Panel({ sessionId }) {
      const heading = useId()
      const dialog = useRef(null)
      const active = useRef(null)
      const [open, setOpen] = useState(false)
      const [snapshot, setSnapshot] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(false)

      async function refresh() {
        active.current?.abort()
        const request = new AbortController()
        active.current = request
        setLoading(true)
        setError(null)
        setSnapshot(null)
        try {
          const url = '/project-kernel/snapshot?session=' + encodeURIComponent(sessionId)
          const response = await fetch(url, { credentials: 'same-origin', signal: request.signal })
          const value = await response.json()
          if (request.signal.aborted) return
          if (response.ok && value.state === 'available') setSnapshot(value)
          else setError(value.code ?? 'snapshot_unavailable')
        } catch {
          if (!request.signal.aborted) setError('snapshot_unavailable')
        } finally {
          if (active.current === request) {
            active.current = null
            setLoading(false)
          }
        }
      }

      useEffect(() => () => {
        active.current?.abort()
        active.current = null
      }, [sessionId])

      function show() {
        dialog.current.showModal()
        setOpen(true)
        void refresh()
      }

      function onClose() {
        active.current?.abort()
        active.current = null
        setOpen(false)
        setLoading(false)
        setSnapshot(null)
        setError(null)
      }

      return h(React.Fragment, null,
        h('button', { type: 'button', style: buttonStyle, 'aria-haspopup': 'dialog', 'aria-expanded': open, onClick: show }, 'xiaobai'),
        h('dialog', { ref: dialog, 'aria-labelledby': heading, style: dialogStyle, onClose },
          h('header', { style: flex },
            h('h2', { id: heading, style: { margin: 0, fontSize: '1.2em' } }, 'xiaobai'),
            h('div', { style: { display: 'flex', gap: 8 } },
              h('button', { type: 'button', style: buttonStyle, disabled: loading, onClick: refresh }, '刷新'),
              h('button', { type: 'button', style: buttonStyle, onClick: () => dialog.current.close() }, '关闭'))),
          loading && h('p', { role: 'status' }, '读取项目记录…'),
          error && h('p', { role: 'alert' }, errors[error] ?? errors.snapshot_unavailable),
          snapshot && h(Snapshot, { value: snapshot })))
    }

    function DraftPanel({ sessionId, session, useConversation }) {
      const hasActiveTarget = useConversation(conversation => (conversation?.activeTargets.size ?? 0) > 0)
      if (!session.blank || session.running || session.promptAttempted || hasActiveTarget) return null
      return h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
        h(Panel, { key: sessionId, sessionId }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(headerSlot, () => ctx.slots.register(
          { name: headerSlot, id: 'kernel', order: 10, label: 'xiaobai' },
          ({ sessionId }) => h(Panel, { key: sessionId, sessionId }),
        ))
        ctx.slots.inject(draftSlot, () => ctx.slots.register(
          { name: draftSlot, id: 'kernel', order: 10, label: 'xiaobai' },
          DraftPanel,
        ))
      },
    }
  },
})
