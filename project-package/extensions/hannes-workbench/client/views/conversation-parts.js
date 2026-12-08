import { conversationFor } from '../workspace-data.js';

import { wsHTML } from '../ui/workspace-html.js';

const { e, b, tag, section, empty, table, tabs, head, detailRows } = wsHTML;

export function createConversationPartsViews(ctx) {
  const {
    state,
    ui,
    data,
    workflow,
    capability,
    options,
    render,
    filterConversation,
    requirementRows,
    loadExperience,
  } = ctx;
  function conversationRows(list) {
    return (
      '<div class="conversation-list"><div class="conversation-columns"><span>对话 /' +
      ' 工作任务</span><span>当前阶段</span><span>任务进度</span><span>更新</span></div>' +
      list
        .map((c) => {
          const ts = (data()?.tasks ?? []).filter((t) => c.taskIds?.includes(t.id)),
            done = ts.filter((t) => t.status === 'completed').length;
          return (
            '<button class="conversation-row hover-surface" data-action="ws:conversation' +
            ':' +
            e(c.id) +
            '"><span class="conversation-identity"><span class="conversation-avatar ' +
            e(c.status) +
            '">' +
            e(c.title.slice(0, 1)) +
            '</span><span><strong>' +
            e(c.title) +
            '</strong><small>' +
            ts.length +
            ' 个任务 · ' +
            e(c.next ?? '查看工作详情') +
            '</small></span></span><span>' +
            tag(c.status) +
            '<small>' +
            e(c.phase ?? '') +
            '</small></span><span class="task-progress"><span class="tiny-track"><i styl' +
            'e="width:' +
            (ts.length ? (done / ts.length) * 100 : 0) +
            '%"></i></span><small>' +
            done +
            ' / ' +
            ts.length +
            '</small></span><span class="row-updated">' +
            e(c.updated ?? '未知') +
            ' <i>↗</i></span></button>'
          );
        })
        .join('') +
      '</div>'
    );
  }
  function listView(d) {
    const cs = (d?.conversations ?? []).filter(
      (c) =>
        filterConversation(c) &&
        (c.title + ' ' + c.id + ' ' + c.next).toLowerCase().includes(ui.search.toLowerCase()),
    );
    return (
      head(
        'WORK / CONVERSATIONS',
        '对话工作',
        '按对话组织任务、方案与执行记录',
        b('项目总览', 'navigate:overview', 'btn'),
      ) +
      ('<div class="work-toolbar"><div class="filter-group">' +
        [
          ['all', '全部'],
          ['active', '进行中'],
          ['running', '执行中'],
          ['human', '待审阅'],
          ['planning', '待选择'],
          ['unknown', '待确认'],
          ['completed', '已完成'],
        ]
          .map(([id, label]) =>
            b(
              label,
              'filter:' + id,
              ui.filter === id ? 'selected' : '',
              'aria-pressed="' + (ui.filter === id) + '"',
            ),
          )
          .join('') +
        '</div><input data-ws-input="conversation-search" aria-label="筛选对话" placehol' +
        'der="搜索对话或下一步" value="' +
        e(ui.search) +
        '"></div>' +
        (cs.length ? conversationRows(cs) : empty('没有匹配对话')) +
        '')
    );
  }
  function taskRows(ts) {
    return (
      ts
        .map(
          (t) =>
            '<button class="work-task-row hover-surface" data-action="ws:task:' +
            e(t.id) +
            '"><span class="task-outline">◇</span><span><strong>' +
            e(t.title) +
            '</strong><small>' +
            e(t.id) +
            ' · ' +
            e(t.revision) +
            ' · ' +
            t.requirementIds.length +
            ' 项需求</small></span>' +
            tag(t.status) +
            '<span class="muted">' +
            t.attempts.length +
            ' 次尝试</span><span>进入 →</span></button>',
        )
        .join('') || empty('暂无任务')
    );
  }
  function conversationView(d, r) {
    const c = conversationFor(d, r.id);
    if (!c) return empty('对话详情不可用');
    const ts = (d.tasks ?? []).filter((t) => c.taskIds.includes(t.id)),
      tab = r.tab ?? 'tasks';
    return (
      head('CONVERSATION', c.title, '', tag(c.status)) +
      detailRows([
        ['下一步', c.next],
        ['任务绑定', c.binding === 'verified' ? '已核验 · 查看不会改变绑定' : '待核验'],
        ['更新时间', c.updated],
      ]) +
      tabs(
        [
          ['tasks', '工作任务'],
          ['requirements', '关联需求'],
          ['flow', '执行路径'],
          ['control', '对话约束'],
        ],
        tab,
      ) +
      (tab === 'tasks'
        ? taskRows(ts)
        : tab === 'requirements'
          ? requirementRows(
              d,
              (d.requirements ?? []).filter((q) => ts.some((t) => t.requirementIds.includes(q.id))),
            )
          : tab === 'flow'
            ? '<div class="vertical-flow">' +
              ts
                .map(
                  (t) =>
                    '<div class="flow-work-row">' +
                    b(e(t.title), 'task:' + t.id, 'flow-work-title') +
                    '<div class="workflow-stations">' +
                    [
                      ['需求', 'requirements'],
                      ['方案', 'plans'],
                      ['执行', 'attempts'],
                      ['证据', 'evidence'],
                    ]
                      .map(([label, key]) =>
                        b(
                          label,
                          'task-tab:' + t.id + ':' + key,
                          'flow-station ' + (t.status === 'running' && key === 'attempts' ? 'active' : ''),
                        ),
                      )
                      .join('<span>→</span>') +
                    '</div></div>',
                )
                .join('') +
              '</div>'
            : controlDetails(c, ts))
    );
  }
  function controlDetails(c, ts) {
    return (
      '<div class="control-pipeline">' +
      [
        ['01', '读取绑定', '项目 / 对话 / 任务版本'],
        ['02', '装配上下文', '固定需求、范围与待办'],
        ['03', '逐次授权', '每次工具调用重新核验'],
        ['04', '核对结果', '检查、审阅与效果分开'],
      ]
        .map(
          ([n, t, s]) =>
            '<div><span>' + n + '</span><strong>' + t + '</strong><small>' + s + '</small></div>',
        )
        .join('') +
      '</div>' +
      section('当前操作范围') +
      '' +
      detailRows([
        ['只读查询', '允许'],
        ['普通写入', c.status === 'running' ? '仅限核验范围' : '阻断'],
        ['人工批准', '独立可信审阅入口'],
        ['结束回合', c.status === 'running' ? '可执行待办提醒一次' : '允许交接，保留项目待办'],
        ['绑定任务', ts.map((t) => t.id + '@' + t.revision).join(' / ')],
      ]) +
      '' +
      b('查看门控演练 →', 'navigate:conversation') +
      ''
    );
  }
  return { conversationRows, listView, taskRows, conversationView };
}
