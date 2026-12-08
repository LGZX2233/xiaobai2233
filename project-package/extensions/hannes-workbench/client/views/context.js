import { SAMPLE } from '../fixtures.js';

import { empty } from '../ui/shell-html.js';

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
  function contextView() {
    const head = title('上下文装配', '先保留必需依据，再按预算选取材料。');
    if (sampleOnly())
      return (
        head +
        unavailable(
          '上下文清单尚未指定',
          'context.resolve 需要任务、必需版本与预算；它返回来源清单，实际内容由宿主装配。',
        )
      );
    let used = 0;
    const selections = SAMPLE.context.map(([label, tokens, required]) => {
      const include = required || used + tokens <= state.contextBudget;
      if (include) used += tokens;
      return { label, tokens, required, include };
    });
    const blocked = used > state.contextBudget;
    return (
      head +
      ('<div class="context-controls"><label for="context-budget">读取预算 <input id="c' +
        'ontext-budget" type="range" data-input="contextBudget" min="2000" max="8000' +
        '" step="200" value="' +
        state.contextBudget +
        '"></label><strong class="mono">' +
        state.contextBudget +
        ' tokens</strong></div>' +
        (blocked
          ? '<div class="notice" role="alert">必需材料超出预算，装配被阻断。</div>'
          : '<div class="row spread"><span>已选 <strong>' +
            used +
            '</strong> tokens</span><span class="muted">示例估算</span></div>') +
        '<div class="budget-bar" role="img" aria-label="上下文预算使用情况">' +
        selections
          .filter((x) => x.include)
          .map(
            (x) =>
              '<span style="flex:' + x.tokens + '" title="' + x.label + ' ' + x.tokens + ' tokens"></span>',
          )
          .join('') +
        '<span class="empty" style="flex:' +
        Math.max(1, state.contextBudget - used) +
        '"></span></div>' +
        selections
          .map(
            (x, i) =>
              '<div class="context-row ' +
              (x.include ? '' : 'excluded') +
              '"><div>' +
              String(i + 1).padStart(2, '0') +
              ' · ' +
              x.label +
              '<small>' +
              (x.required ? '必需材料' : '按优先级选取') +
              '</small></div><code>' +
              x.tokens +
              '</code><span class="context-result">' +
              (x.include ? (blocked && x.required ? '超出预算' : '已选入') : '预算不足') +
              '</span></div>',
          )
          .join('') +
        '<div class="result-detail">每次装配保留来源版本、摘要、选择和排除原因。</div>')
    );
  }
  return contextView();
}
