import { encode, escape, exactRef, list, sameRef } from './format.js';
import { businessVersion, cleanBusinessTitle } from './vm.js';
import { scopedBranchDecision } from './branch-decisions.js';
import { renderSemanticButton, signalLabel } from './components.js';

const stateLabels = {
  planned: '待派发', sent: '已发送', dispatched: '已派发', acknowledged: '已接收', starting: '启动中',
  running: '运行中', executing: '运行中', collecting: '收集结果中', completed: '执行已完成',
  settled: '执行已结束', failed: '运行失败', rejected: '派发被拒绝', interrupted: '运行已中断',
  cancelled: '已取消', timeout: '已超时', unknown: '运行结果未知',
};
const sandboxLabels = { none: '无隔离要求', directory_only: '目录隔离', partial: '部分隔离', os_enforced: '操作系统强制隔离' };
const comparisonFields = {
  task_ref: '正式任务版本', baseline_ref: '执行基线', acceptance_ref: '验收依据',
  environment_digest: '环境', provider_model_digest: '模型与提供方',
  prompt_runbook_digest: '提示词与操作规程', tool_capability_digest: '工具能力',
  input_digest: '输入样本', budget_digest: '预算', checker_version: '检查器版本', checker_principal: '检查人',
};

function comparisonReason(reason) {
  if (reason === 'baseline contains unknown execution facts') return '执行基线包含未确认的运行事实';
  if (reason === 'checker version unavailable for reproduction') return '检查器版本无法复现';
  const field = typeof reason === 'string' && /^(\w+) differs from baseline$/.exec(reason)?.[1];
  return field && comparisonFields[field] ? comparisonFields[field] + '与基线不一致' : reason;
}

function comparisonEntryMatches(attempt, entry) {
  return sameRef(attempt?.ref, entry.attemptRef) &&
    (!entry.candidateRef || sameRef(attempt?.candidateRef, entry.candidateRef));
}

function comparisonFacts(comparisons, columns) {
  const pairs = [];
  for (const comparison of comparisons) {
    const candidates = list(comparison.candidates);
    for (const entry of candidates) {
      const column = columns.find(row => comparisonEntryMatches(row.attempt, entry));
      if (!column || entry.comparable !== false) continue;
      column.incomparable = true;
      column.reasons.push(...list(entry.incomparableReasons).map(comparisonReason).filter(Boolean));
    }
    for (const pair of list(comparison.differences)) {
      const left = columns.find(row => sameRef(row.attempt?.candidateRef, pair.left));
      const right = columns.find(row => sameRef(row.attempt?.candidateRef, pair.right));
      if (left && right && left !== right) pairs.push({ ...pair, left, right });
    }
  }
  return pairs;
}

function comparisonSummary(columns, pairs, stale, changedBase) {
  if (stale) return { label: '比较快照待更新', tone: 'warn' };
  if (changedBase || columns.some(column => column.incomparable) || pairs.some(pair => pair.comparable === false)) {
    return { label: '存在不可直接比较的尝试', tone: 'warn', incomparable: true };
  }
  const indexes = new Map(columns.map((column, index) => [column, index]));
  const verifiedPairs = new Set(pairs.filter(pair => pair.comparable === true).map(pair =>
    [indexes.get(pair.left), indexes.get(pair.right)].sort().join(':')));
  const comparable = columns.length > 1 && verifiedPairs.size === columns.length * (columns.length - 1) / 2;
  return { label: comparable ? '正式记录确认所列尝试可比较' : '正式比较结论待核对', tone: comparable ? 'ok' : 'muted' };
}

function runStatus({ lane, attempt }) {
  const state = attempt ? attempt.status : lane.status;
  return Object.hasOwn(stateLabels, state) ? stateLabels[state] : '待核对';
}

function checkStatus(attempt) {
  const verdict = attempt?.verdict;
  if (verdict === 'pass') return ['通过', 'ok'];
  if (verdict === 'fail') return ['未通过', 'bad'];
  return ['回执待核对', 'muted'];
}

function renderAttemptGroups(columns, vm, scene) {
  const groups = new Map();
  for (const column of columns) {
    const key = column.lane.strategyId ?? column.lane.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(column);
  }
  return `<div class="desk-strategy-groups desk-track-readout">
    ${[...groups].map(([key, group]) => `<div class="desk-strategy-group" data-strategy-group="${escape(key)}"
      data-circuit-detail="strategy-comparison:${escape(key)}">
      <h3>${escape(group[0].title)}</h3>
      <ul>${group.map(column => {
        const { attempt, title, lane, attemptLabel } = column;
        const current = attempt?.id === scene.attemptId && Boolean(scene.attemptId);
        const status = attempt ? signalLabel(...checkStatus(attempt)) : '';
        const label = attempt ? attempt.id + (attempt.isRetry ? ' · 重试' : '') : attemptLabel;
        const branchLabel = [title, attempt?.id].join(' · ');
        const action = attempt?.sessionId && attempt.sessionId !== scene.session?.sessionId ? renderSemanticButton({
          label: '打开分支对话',
          action: 'module-ide:ide:open-conversation:' + encode(attempt.sessionId),
          semantic: 'subtle',
          extra: `data-strategy-open-attempt="${escape(attempt.id)}" data-attempt-id="${escape(attempt.id)}"
            data-work-id="${escape(vm.id)}" data-module-id="${escape(vm.work.moduleId)}"
            aria-label="打开分支对话 · ${escape(branchLabel)}"`,
        }) : current ? '<small>当前对话</small>' : '';
        const variant = title !== group[0].title ? '<small>' + escape(title) + '</small>' : '';
        return `<li data-strategy-attempt-row="${escape(attempt?.id ?? lane.id)}">
          <span><strong>${escape(label)}</strong>${variant}</span>
          ${attempt ? `<span class="desk-strategy-result" data-strategy-result>
            <span>${escape(runStatus(column))}</span>${status}</span>` : ''}
          ${action}
        </li>`;
      }).join('')}</ul>
    </div>`).join('')}
  </div>`;
}

export function renderStrategyComparison(ui, vm, scene, strategies, decisions, samples, titles) {
  if (!strategies.length) return '';
  const { track, work } = vm;
  const projectId = ui.data.scope?.()?.projectId;
  const baselines = [];
  const comparisons = list(track.evidence?.comparisons).filter(row => row.sourceState === 'current');
  const currentEntries = comparisons.flatMap(row => list(row.candidates));
  const columns = strategies.flatMap(lane => (lane.attempts.length ? lane.attempts : [null]).map(attempt => {
    const receipt = list(track.evidence?.checkRows).find(row =>
      sameRef(row.objectRef ?? row.ref, attempt?.receiptRef) && sameRef(row.attemptRef, attempt?.ref));
    const entry = currentEntries.find(row => row.baselineRef && comparisonEntryMatches(attempt, row));
    const baseline = receipt?.baselineRef ?? entry?.baselineRef ?? lane.form?.payload?.baseline_ref;
    let baselineIndex = -1;
    if (exactRef(baseline, projectId, 'execution_flow_baseline')) {
      baselineIndex = baselines.findIndex(ref => sameRef(ref, baseline));
      if (baselineIndex === -1) baselineIndex = baselines.push(baseline) - 1;
    }
    return { lane, attempt, baseline, baselineIndex, reasons: [],
      decision: attempt ? scopedBranchDecision(decisions, work, lane, attempt) : null,
      title: titles.get(lane.id) };
  }));
  const stale = track.wfData?.stale === true || ui.data.readState?.()?.stale === true;
  const pairs = comparisonFacts(comparisons, columns);
  const status = comparisonSummary(columns, pairs, stale, baselines.length > 1);
  const differentPairs = pairs.filter(pair => pair.comparable === false && list(pair.differentFields).length);
  const selectionKnown = columns.some(column => column.decision?.selected) || decisions?.coverage?.state === 'complete';
  const attemptTotals = new Map();
  for (const column of columns) {
    if (!column.attempt) continue;
    column.strategy = column.lane.strategyId ?? column.title;
    column.attemptNumber = (attemptTotals.get(column.strategy) ?? 0) + 1;
    attemptTotals.set(column.strategy, column.attemptNumber);
  }
  for (const column of columns) {
    const { attempt, strategy, attemptNumber } = column;
    column.attemptLabel = !attempt ? '未见尝试记录' : attemptTotals.get(strategy) > 1
      ? '尝试 ' + attemptNumber + (attempt.isRetry ? ' · 重试' : '') : attempt.isRetry ? '重试' : '';
  }
  const baselineSummary = baselines.length > 1 ? '执行基线不同'
    : columns.length > 1 && columns.every(column => column.baselineIndex === 0) ? '同一冻结执行基线'
      : columns.length === 1 && baselines.length ? '已登记冻结执行基线' : '执行基线待核对';
  const fields = [
    ['执行基线', ({ baseline, baselineIndex }) => baselineIndex < 0 ? '待核对'
      : '基线 ' + (baselineIndex + 1) + ' · ' + escape(businessVersion(baseline, baseline.revision_id))],
    ['运行状态', column => escape(runStatus(column))],
    ['独立核验', ({ attempt }) => stateValue(...checkStatus(attempt)) +
      (attempt?.checker ? '<small>检查器 ' + escape(attempt.checker) + '</small>' : '')],
    ['候选成果', ({ attempt, decision }) => attempt?.candidateRef || decision?.candidateRef ? '已记录' : '未见记录'],
    ['人工采用', ({ attempt, decision }) => stateValue(
      decision?.selected ? '已采用' : selectionKnown && decision && (attempt?.candidateRef || decision.candidateRef) ? '未采用' : '待核对',
      decision?.selected ? 'ok' : 'muted')],
    ['尝试环境', ({ lane, attempt }) => {
      const level = lane.form?.payload?.execution_contract?.packet_scope?.required_sandbox_level;
      const requirement = Object.hasOwn(sandboxLabels, level) ? sandboxLabels[level] : '';
      return (attempt ? '本次实测环境未返回' : '未见尝试记录') +
        (requirement ? '<small>要求 ' + requirement + '</small>' : '');
    }],
    ['实测成本', ({ attempt }) => attempt ? '未返回计量' : '未见尝试记录'],
    ['核验样本', ({ attempt }) => {
      const linked = new Map(list(attempt?.checkItems).map(check => {
        const id = check.sampleId ?? check.itemId ?? check.id;
        return [id, samples.get(id)];
      }).filter(([, sample]) => sample));
      if (!linked.size) return '未见样本记录';
      return [...linked].map(([id, sample]) => {
        const label = cleanBusinessTitle(sample.label, '检查样本');
        return `<button type="button" class="desk-strategy-sample" data-strategy-sample="${escape(id)}"
          data-strategy-attempt="${escape(attempt.id)}" aria-label="查看${escape(label)}的核验明细">${escape(label)}</button>`;
      }).join('');
    }],
    ['比较依据', ({ reasons, incomparable }) => [...new Set(reasons)].map(escape).join(' · ') ||
      (incomparable ? '记录判定不可比较' : '—')],
  ];
  return `<section class="desk-strategies desk-flow-panel" aria-label="策略对比">
    <header class="desk-panel-title"><h2>策略对比</h2></header>
    <p class="desk-strategy-basis"${status.incomparable ? ' data-check-incomparable' : ''}>
      <strong>${baselineSummary}</strong><span>${stateValue(status.label, status.tone)}</span>
    </p>
    ${renderAttemptGroups(columns, vm, scene)}
    <div class="desk-strategy-scroll" role="region" aria-label="并排策略尝试" tabindex="0">
      <table class="desk-strategy-table">
        <thead><tr><th scope="col">比较项目</th>${columns.map(column => {
          const { attempt, title, attemptLabel } = column;
          const current = attempt?.id === scene.attemptId && Boolean(scene.attemptId);
          const note = [attemptLabel, current ? '当前对话' : ''].filter(Boolean).join(' · ');
          const detail = [attempt?.id, note].filter(Boolean).join(' · ');
          return `<th scope="col"${current ? ' data-current-attempt' : ''}>${escape(title)}${detail ? '<small>' + escape(detail) + '</small>' : ''}</th>`;
        }).join('')}</tr></thead>
        <tbody>${fields.map(([label, render]) => `<tr><th scope="row">${label}</th>
          ${columns.map(column => `<td>${render(column)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
    </div>
    ${differentPairs.length ? `<details class="desk-strategy-differences">
      <summary>查看正式比较记录的差异</summary>
      <ul>${differentPairs.map(({ left, right, differentFields }) => `<li><strong>${[left,right].map(column =>
        escape([column.title, column.attemptLabel].filter(Boolean).join(' · '))).join(' ↔ ')}</strong>
        <span>${list(differentFields).map(field => escape(Object.hasOwn(comparisonFields, field) ? comparisonFields[field] : field)).join(' · ')}</span></li>`).join('')}</ul>
    </details>` : ''}
  </section>`;
}

function stateValue(label, tone) {
  return `<strong data-tone="${tone}">${escape(label)}</strong>`;
}
