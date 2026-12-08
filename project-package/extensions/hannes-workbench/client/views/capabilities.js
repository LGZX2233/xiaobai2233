import { esc, badge, table } from '../ui/shell-html.js';
import { capabilityReport } from '../capabilities.js';
import { renderCapabilityPanel } from '../inbox-board.js';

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
  function capabilities() {
    const head = title('能力与环境', '按宿主实际声明显示可用范围。');
    const panel = renderCapabilityPanel(capabilityCatalog(), {
      report: capabilityReport(capabilityCatalog()),
    });
    if (sampleOnly())
      return (
        head +
        panel +
        (state.data ? rawData() : unavailable('环境报告尚未读取', '先选定任务，再读取实测环境。'))
      );
    const reviewCap = capability('delivery.human_review');
    const previewTag = '<span class="muted">预览</span>';
    return (
      head +
      panel +
      ('<div class="notice" role="status" style="display:block"><strong>交互预览 · 未连接实' +
        '际项目</strong><span style="display:block">下表为示例 provider 状态；真实项目的连接与能力以宿主提供的能' +
        '力清单为准。</span></div>') +
      table(
        ['能力', '当前状态', '运行范围'],
        [
          ['内核连接', badge('ready') + ' ' + previewTag, '固定项目与 store（示例）'],
          ['只读查询', badge('ready') + ' ' + previewTag, '按水位读取（示例）'],
          [
            '执行器',
            badge('ready') + ' <span class="muted">预览 provider</span>',
            '测试 provider 示例数据；非真实项目连接',
          ],
          ['隔离层级', badge('directory_only'), '独立实际目录'],
          ['取消', badge('cancel_pending'), '请求已记录 ≠ 执行已停止'],
          ['外部交付', badge('ready') + ' ' + previewTag, 'bundle（示例）'],
          ['人工审阅', badge('unavailable'), esc(reviewCap.reason)],
          ['对话 hook', badge('unavailable'), '宿主需显式绑定'],
          ['语料导出', '默认关闭', '样本审核与独立授权'],
        ],
      ) +
      ('<div class="section-title"><h2>来源缺口</h2></div><div class="kv-line"><span>事件' +
        '连续序号</span><span>' +
        esc(projectionRange().source) +
        '</span></div><div class="kv-line"><span>完整性</span>' +
        badge('completed') +
        '</div>')
    );
  }
  return capabilities();
}
