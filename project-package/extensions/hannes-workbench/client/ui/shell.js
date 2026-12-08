import { GROUPS, LABELS, resolveView, renderSectionNavigation } from '../views/registry.js';
import { explorerBreadcrumbs } from '../explorer.js';
import { esc, btn } from './shell-html.js';
export function renderShell({
  state,
  group,
  inboxTotal,
  projectName,
  deliveryBadgeCount,
  workspace,
  projectionRange,
  content,
}) {
  return (
    '' +
    (!state.open
      ? btn(
          '<span class="mark" aria-hidden="true">x</span> xiaobai <span class="tag">' +
            (state.preview ? '交互预览' : '项目') +
            '</span>',
          'open',
          'class="launcher" aria-label="打开 xiaobai 工作台"',
        )
      : '') +
    '<div class="product" ' +
    (state.open ? '' : 'hidden') +
    ' role="region" aria-label="xiaobai 工作台"><header class="chrome"><div class="brand"><span class="mark" ar' +
    'ia-hidden="true">x</span><span class="chrome-title">xiaobai</span>' +
    '</div><div class="chrome-meta"><span c' +
    'lass="connection-label">' +
    (state.preview
      ? '交互预览'
      : state.loading
        ? '读取中'
        : state.error
          ? '读取失败'
          : state.projectKey
            ? '只读项目'
            : '未选择项目') +
    '</span><div class="shell-controls">' +
    btn('⌕', 'search', 'aria-label="搜索页面"') +
    '' +
    btn('◐', 'theme', 'aria-label="切换主题" class="optional"') +
    '' +
    btn('↻', 'refresh', 'aria-label="刷新数据"') +
    '' +
    btn('×', 'close', 'aria-label="关闭 xiaobai 工作台"') +
    '</div></div></header><div class="body"><nav class="sidebar" aria-label="工作台' +
    '导航"><button class="project-switch" data-action="project-picker"><span>' +
    esc(projectName()) +
    '<small class="muted" style="display:block">' +
    esc(state.taskRef?.object_id ?? '未选择任务') +
    '</small></span><span>⌄</span></button>' +
    GROUPS.map(
      (g) =>
        '<div class="nav-group"><button class="nav-item" data-action="navigate:' +
        g.id +
        '" ' +
        (g.id === resolveView(state.view)?.nav ? 'aria-current="page"' : '') +
        '><span>' +
        g.label +
        '</span>' +
        (g.id === 'board' && inboxTotal ? '<span class="count">' + inboxTotal + '</span>' : '') +
        '</button></div>',
    ).join('') +
    '<div class="sidebar-note">' +
    (state.preview ? '示例数据 · 测试项目' : '项目事实 · 精确版本') +
    '<br>v0.52.0 / ' +
    (state.gates ? '门控已注册 · 绑定待核实' : '对话约束未接入') +
    '</div></nav><main class="main"><div class="breadcrumbs">' +
    btn(esc(projectName()), 'project-picker') +
    '<span>/</span><span>' +
    esc(group?.label) +
    '</span><span>/</span><strong>' +
    LABELS[state.view] +
    '</strong></div>' +
    renderSectionNavigation(state.view, btn) +
    '' +
    explorerBreadcrumbs(state) +
    '' +
    (state.preview
      ? '<div class="notice" style="margin-bottom:22px"><span>演示环境 · 示例记录</span><span>未连接实际项目</span></div>'
      : state.error
        ? '<div class="notice" role="alert">' + esc(state.error) + '</div>'
        : '') +
    '' +
    workspace.status() +
    '' +
    (state.asOf
      ? '<div class="notice">历史水位 #' +
        esc(state.asOf) +
        ' · 只读 ' +
        btn('回到当前', 'history:current') +
        '</div>'
      : '') +
    '<div class="page-enter">' +
    content() +
    '</div></main></div><footer class="footer"><div class="row"><span>' +
    (state.preview ? '测试数据' : '项目账本') +
    '</span><span>读取 #' +
    esc(projectionRange().read) +
    '</span><span class="meta-secondary">完整性 ' +
    (state.preview && !workspace.snapshot().data
      ? '未知'
      : state.preview
        ? '示例完整'
        : esc(state.meta?.completeness ?? '未知')) +
    '</span><span class="meta-secondary">来源 ' +
    esc(projectionRange().source) +
    '</span></div><div>' +
    btn('历史水位', 'history', 'style="padding:0;font-size:10px"') +
    ' <span class="meta-secondary">· ' +
    (state.preview ? 'PREVIEW' : esc(state.catalog?.updated_at ?? '')) +
    '</span></div></footer></div>'
  );
}
