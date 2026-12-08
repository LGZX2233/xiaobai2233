import { esc, btn, tabs, pill } from '../ui/shell-html.js';

export function render(ctx) {
  const {
    state,
    workspace,
    title,
    unavailable,
    sampleOnly,
    projectionRange,
    rawData,
    capability,
    capabilityCatalog,
    SCENARIOS,
    boardContext,
    boardBinding,
  } = ctx;
  function conversation() {
    const head = title('对话控制', '当前阶段决定可用操作，回合结束保留待办。');
    const scenario = SCENARIOS[state.scenario];
    return (
      head +
      (state.preview
        ? '<div class="tabs-inline">' +
          Object.entries(SCENARIOS)
            .map(([k, [label]]) => pill(label, 'scenario:' + k + '', state.scenario === k))
            .join('') +
          '</div>'
        : '<div class="notice">' +
          (state.gates
            ? '宿主已声明对话绑定。实际约束由可信 hook 和内核共同校验。'
            : '尚未接入对话约束。安装只读面板后，宿主需显式提供可信任务绑定。') +
          '</div>') +
      ('<div class="section-title"><h2>' +
        (state.preview ? scenario[0] : '会话与任务绑定') +
        '</h2>' +
        (state.preview ? '<code>' + scenario[1].phase + '</code>' : '') +
        '</div>' +
        [
          ['01', '回合开始', '注入任务与版本', '当前项目、需求版本、上下文清单、水位与待办进入本回合。'],
          [
            '02',
            '工具调用前',
            '检查动作范围',
            '核对阶段、能力与执行目录；未知工具和未纳入范围的写操作被拒绝。',
          ],
          [
            '03',
            '工具返回后',
            '记录真实结果',
            '已连接的来源采集器关联原始事件、制品与回执；待确认状态分别保留。',
          ],
          [
            '04',
            '准备结束',
            '核对待办与交接',
            '可执行的缺失步骤提醒一次；人审、未知效果、用户暂停与预算停止直接交接。',
          ],
        ]
          .map(
            ([i, t, h, d]) =>
              '<div class="control-step ' +
              (state.simulation?.step === i ? 'active' : '') +
              '"><span class="index">' +
              i +
              '</span><div><strong>' +
              t +
              '</strong><small>' +
              h +
              '</small></div><p>' +
              d +
              '</p></div>',
          )
          .join('') +
        '<div class="section-title"><h2>约束观察</h2><span class="muted">' +
        (state.preview ? '本地交互演练' : '读取绑定状态') +
        '</span></div>' +
        (state.preview
          ? '<div class="row">' +
            btn('尝试写入输出', 'simulate:write', 'class="btn"') +
            '' +
            btn('尝试人工批准', 'simulate:approve', 'class="btn"') +
            '' +
            btn('提出结束本回合', 'simulate:stop', 'class="btn"') +
            '' +
            btn('读取项目状态', 'simulate:read', 'class="btn"') +
            '</div><div class="result-detail" role="status">' +
            esc(state.simulation?.message ?? '选择一个动作，查看当前阶段的放行或阻断结果。') +
            '</div>'
          : '<p class="muted">需要宿主可信绑定才能展示实际约束事件。</p>') +
        '<div class="section-title"><h2>持续边界</h2></div><div class="kv-line"><span>对话' +
        '输入与用户补充</span><span>仍由 Hannes 接收</span></div><div class="kv-line"><span>范围变' +
        '更</span><span>新草稿与新基线，旧依据保留</span></div><div class="kv-line"><span>结束回复</sp' +
        'an><span>不等于项目交付完成</span></div><div class="kv-line"><span>失去连接</span><span>' +
        '停止新增写操作，读取原键回执</span></div>')
    );
  }
  return conversation();
}
