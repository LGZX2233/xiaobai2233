import { STATUS } from '../workspace-data.js';

import { wsHTML } from '../ui/workspace-html.js';

const { e, b, tag, section, empty, table, tabs, head, detailRows } = wsHTML;

export function createDispatchViews(ctx) {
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
    requirementRows,
    loadExperience,
  } = ctx;
  function workIndex(d, target) {
    return (
      head(
        'WORK / ' + (target === 'plans' ? 'PLANS' : 'EXECUTION'),
        target === 'plans' ? '方案与派发' : '尝试与验收',
        '按对话进入所属任务',
        b('对话工作', 'list', 'btn'),
      ) +
      (d.conversations ?? [])
        .map(
          (c) =>
            '' +
            section(e(c.title), b(e(STATUS[c.status]), 'conversation:' + c.id)) +
            '' +
            (d.tasks ?? [])
              .filter((t) => c.taskIds.includes(t.id))
              .map((t) =>
                b(
                  '<span><strong>' +
                    e(t.title) +
                    '</strong><small>' +
                    e(t.id) +
                    ' · ' +
                    e(t.revision) +
                    '</small></span><span>' +
                    (target === 'plans'
                      ? t.selectedPlan
                        ? '已选方案'
                        : '等待选择'
                      : t.attempts.length + ' 次尝试') +
                    '</span>' +
                    tag(t.status) +
                    '<span>进入 →</span>',
                  'task-tab:' + t.id + ':' + target,
                  'work-task-row hover-surface',
                ),
              )
              .join('') +
            '',
        )
        .join('')
    );
  }
  return { workIndex };
}
/** Render the existing dispatch surface with injected readers. */
export function render(ctx) {
  return ctx.workspace.view('dispatch');
}

/** Render an already loaded workspace projection. */
export function renderWorkspace(ctx) {
  const { d, ui, dashboard, listView, goalView, workIndex } = ctx;
  return workIndex(d, 'plans');
}
