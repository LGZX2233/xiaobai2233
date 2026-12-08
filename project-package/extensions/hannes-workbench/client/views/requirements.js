import { wsHTML } from '../ui/workspace-html.js';

const { e, b, tag, section, empty, table, tabs, head, detailRows } = wsHTML;

export function createRequirementsViews(ctx) {
  const {
    state,
    ui,
    data,
    workflow,
    capability,
    options,
    render,
    conversationRows,
    filterConversation,
    loadExperience,
  } = ctx;
  function requirementRows(d, qs) {
    return (
      '<div class="requirement-rows">' +
      (qs
        .map(
          (q) =>
            '<button class="requirement-row hover-surface" data-action="ws:requirement:' +
            e(q.id) +
            '"><span class="requirement-symbol ' +
            e(q.status) +
            '">' +
            (q.status === 'passed' ? '✓' : q.status === 'unknown' ? '?' : '○') +
            '</span><span><strong>' +
            e(q.title) +
            '</strong><small>' +
            e(q.id) +
            ' · ' +
            e(q.revision) +
            ' · ' +
            (q.required ? '必需' : '可选') +
            '</small></span>' +
            tag(q.status) +
            '<span>↗</span></button>',
        )
        .join('') || empty('没有匹配需求')) +
      '</div>'
    );
  }
  function goalView(d) {
    const qs = (d?.requirements ?? []).filter(
      (r) => ui.requirementFilter === 'all' || r.status === ui.requirementFilter,
    );
    return (
      head('PROJECT / REQUIREMENTS', '总需求与约束', '', b('需求关联图', 'requirement-map', 'btn')) +
      ('<div class="goal-document"><span class="document-gutter">' +
        e(d?.goal?.revision ?? '—') +
        '</span><div><h2>' +
        e(d?.goal?.title ?? '尚无总需求') +
        '</h2><p>' +
        e(d?.goal?.text ?? '由项目查询提供确认的总需求正文。') +
        '</p><div class="goal-criteria">' +
        (d?.goal?.criteria ?? []).map((x) => '<span>✓ ' + e(x) + '</span>').join('') +
        '</div>' +
        (d?.goal?.exclusions?.length
          ? '<details><summary>范围之外 · ' +
            d.goal.exclusions.length +
            ' 项</summary><ul>' +
            d.goal.exclusions.map((x) => '<li>' + e(x) + '</li>').join('') +
            '</ul></details>'
          : '') +
        '</div></div><div class="work-toolbar"><div class="filter-group">' +
        [
          ['all', '全部 ' + (d?.requirements?.length ?? 0)],
          ['passed', '已通过'],
          ['running', '检查中'],
          ['human', '待审阅'],
          ['planning', '待确认'],
          ['unknown', '效果未知'],
        ]
          .map(([id, label]) =>
            b(
              label,
              'req-filter:' + id,
              ui.requirementFilter === id ? 'selected' : '',
              'aria-pressed="' + (id === ui.requirementFilter) + '"',
            ),
          )
          .join('') +
        '</div></div>' +
        requirementRows(d, qs) +
        '' +
        section('按对话查看') +
        '' +
        (d?.conversations ?? [])
          .map((c) =>
            b(
              '<span>' + e(c.title) + '</span><small>' + c.taskIds.length + ' 个任务</small><span>→</span>',
              'conversation:' + c.id,
              'related-object',
            ),
          )
          .join('') +
        '')
    );
  }
  return { requirementRows, goalView };
}
/** Render the existing requirements surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('requirements');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return goalView(d);
}
