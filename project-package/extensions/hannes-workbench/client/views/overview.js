import { workspaceCounts } from '../workspace-data.js';

import { wsHTML } from '../ui/workspace-html.js';

const { e, b, tag, section, empty, table, tabs, head, detailRows } = wsHTML;

export function createOverviewViews(ctx) {
  const {
    state,
    ui,
    data,
    workflow,
    capability,
    options,
    render,
    conversationRows,
    requirementRows,
    loadExperience,
  } = ctx;
  function metrics(d) {
    const n = workspaceCounts(d);
    return (
      '<div class="metric-ribbon" aria-label="项目关键指标">' +
      [
        ['active', '进行中对话', n.active, 'active'],
        ['running', '正在执行', n.running, 'running'],
        ['human', '等待审阅', n.human, 'human'],
        ['unknown', '效果待确认', n.unknown, 'unknown'],
      ]
        .map(([key, label, count, filter]) =>
          b(
            '<span>' +
              label +
              '</span><strong><span class="metric-value">' +
              count +
              '<small>项</small></span><i>↗</i></strong>',
            'filter:' + filter,
            'metric-cell hover-surface ' + key,
            'aria-pressed="' + (ui.filter === filter) + '"',
          ),
        )
        .join('') +
      '</div>'
    );
  }
  function activity(d) {
    const cs = d.conversations ?? [];
    if (!cs.some((c) => c.steps?.length)) return '';
    return (
      '<section class="activity-chart" aria-label="对话执行趋势"><div class="activity-he' +
      'ading"><div><span class="eyebrow">EXECUTION WINDOW</span><h2>对话执行窗口</h2><p>' +
      '按相对时间查看各对话的执行阶段与当前状态</p></div><span class="activity-unit">单位 / 时间进度 %</span' +
      '></div><div class="activity-legend" aria-label="状态图例"><span><i class="runni' +
      'ng"></i>执行中</span><span><i class="human"></i>等待审阅</span><span><i class="unk' +
      'nown"></i>效果待确认</span><span><i class="planning"></i>等待选择</span></div><div c' +
      'lass="activity-axis"><span>对话 / 阶段</span>' +
      (d.windowLabels ?? ['开始', '1/3', '2/3', '当前']).map((x) => '<span>' + e(x) + '</span>').join('') +
      '</div>' +
      cs
        .filter((c) => c.status !== 'completed')
        .map(
          (c) =>
            '<div class="activity-lane">' +
            b(e(c.title), 'conversation:' + c.id, 'lane-label') +
            '<div class="activity-track">' +
            (c.steps ?? [])
              .map(([label, start, end], i) =>
                b(
                  '<span>' + e(label) + '</span>',
                  'conversation:' + c.id,
                  'activity-segment ' +
                    c.status +
                    (i === c.steps.length - 1 && c.status === 'running' ? ' live' : ''),
                  'style="left:' +
                    start +
                    '%;width:' +
                    (end - start) +
                    '%" aria-label="' +
                    e(c.title + ' / ' + label + ' / ' + start + '% 至 ' + end + '%') +
                    '" data-tooltip="' +
                    e(c.title + ' · ' + label + ' · ' + start + '%–' + end + '%') +
                    '"',
                ),
              )
              .join('') +
            '</div></div>',
        )
        .join('') +
      '</section>'
    );
  }
  const filterConversation = (c) =>
    ui.filter === 'all' || (ui.filter === 'active' ? c.status !== 'completed' : c.status === ui.filter);
  function dashboard(d) {
    const cs = d?.conversations ?? [],
      list = cs.filter(filterConversation);
    return (
      head(
        'PROJECT / OVERVIEW',
        '项目运行总览',
        state.projects.find((p) => p.key === state.projectKey)?.name ?? state.projectId ?? '选择项目',
        b('查看总需求', 'goal', 'btn') + b('全部对话 →', 'list', 'btn primary'),
      ) +
      metrics(d) +
      ('<div class="dashboard-layout"><section>' +
        activity(d) +
        '' +
        section(
          '对话工作',
          '<div class="row">' +
            (ui.filter !== 'all' ? b('清除筛选', 'filter:all') : '') +
            '' +
            b('全部 ' + cs.length + ' 个', 'list') +
            '</div>',
        ) +
        '' +
        (cs.length
          ? conversationRows(list)
          : empty('还没有关联对话', '宿主登记的项目对话会显示在这里。') +
            ('<div class="row" style="margin-top:14px"><button type="button" class="btn" ' +
              'data-action="project-picker">连接项目</button><button type="button" class="btn"' +
              ' data-action="project-management">项目管理 / 新建</button><span class="muted">对话由' +
              '宿主登记；预览不创建真实项目。</span></div>')) +
        '</section><aside class="attention-rail">' +
        section(
          '需要处理',
          '<span class="muted">' +
            cs.filter((c) => ['human', 'unknown', 'planning'].includes(c.status)).length +
            ' 项</span>',
        ) +
        '' +
        (cs
          .filter((c) => ['human', 'unknown', 'planning'].includes(c.status))
          .map((c) =>
            b(
              '<span class="attention-mark ' +
                c.status +
                '">' +
                (c.status === 'human' ? '◉' : c.status === 'unknown' ? '?' : '◇') +
                '</span><span><strong>' +
                e(c.next) +
                '</strong><small>' +
                e(c.title) +
                '</small></span><span>→</span>',
              'conversation:' + c.id,
              'attention-row hover-surface',
            ),
          )
          .join('') || '<p class="muted">当前没有待处理事项</p>') +
        '' +
        section('项目目标') +
        '' +
        (d?.goal
          ? b(
              '<strong>' +
                e(d.goal.title) +
                '</strong><small>' +
                e(d.goal.id) +
                ' · ' +
                e(d.goal.revision) +
                ' · ' +
                (d.requirements?.length ?? 0) +
                ' 项需求</small><span>进入总需求 ↗</span>',
              'goal',
              'goal-link hover-surface',
            )
          : '<p class="muted">尚无总需求投影</p>') +
        '' +
        section('常用入口') +
        '<div class="quick-links">' +
        b('技能库 →', 'navigate:skills') +
        '' +
        b('错误库 →', 'navigate:errors') +
        '' +
        b('版本恢复 →', 'navigate:versions') +
        '</div></aside></div>')
    );
  }
  return { dashboard, filterConversation };
}
/** Render the existing overview surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('overview');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return dashboard(d);
}
