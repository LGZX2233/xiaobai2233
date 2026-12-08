// Workbench landing view: "工作台总览 · 项目脉搏".
//
// Presentation-only aggregation of facts the workbench already reads. Every
// number is derived from the current read projection (or the explicit preview
// fixture); nothing here writes, approves, or infers effects. The view states
// its own approximation where one exists ("阶段计数按任务记录近似").
import { esc, btn } from './ui/shell-html.js';
import { taskVersionAction } from './inbox-board.js';

const STATUS_LABELS = {
  human: '待审阅',
  running: '执行中',
  unknown: '待确认',
  planning: '待选择',
  completed: '已完成',
  passed: '通过',
  failed: '失败',
  not_run: '未检查',
};
const STATUS_TONE = {
  human: 'warn',
  running: 'accent',
  unknown: 'blue',
  planning: 'muted',
  completed: 'ok',
  failed: 'danger',
};
const WAITING_LABELS = { me: '等你', human: '等人审', external: '等外部', system: '等回执' };
const GROUP_LABELS = { decide: '决定', clarify: '澄清', unknown: '未知', invalidated: '依据漂移' };

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const ratio = (part, total) => (total > 0 ? part / total : 0);
const percent = (part, total) => Math.round(ratio(part, total) * 100);

function donut(segments, total) {
  const size = 168;
  const radius = size / 2 - 13;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const arcs = segments
    .filter((segment) => segment.value > 0)
    .map((segment) => {
      const length = ratio(segment.value, total) * circumference;
      const arc = `<circle class="pulse-arc tone-${segment.tone}" cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke-width="13" stroke-dasharray="${length.toFixed(2)} ${(circumference - length).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"><title>${esc(segment.label)} ${segment.value}</title></circle>`;
      offset += length;
      return arc;
    })
    .join('');
  const spoken = segments.map((segment) => `${segment.label} ${segment.value} 项`).join('，');
  return `<svg class="pulse-donut" viewBox="0 0 ${size} ${size}" role="img" aria-label="任务状态分布：${esc(spoken)}">
    <circle class="pulse-arc-track" cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke-width="13"/>
    ${arcs}
    <text class="pulse-donut-value" x="${size / 2}" y="${size / 2 - 2}" text-anchor="middle">${total}</text>
    <text class="pulse-donut-label" x="${size / 2}" y="${size / 2 + 17}" text-anchor="middle">任务</text>
  </svg>`;
}

function readinessRing(percentValue) {
  const size = 96;
  const radius = size / 2 - 8;
  const circumference = 2 * Math.PI * radius;
  const filled = circumference * clamp(percentValue, 0, 100) / 100;
  return `<svg class="pulse-readiness" viewBox="0 0 ${size} ${size}" role="img" aria-label="必需需求通过率 ${percentValue}%">
    <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke-width="7" class="pulse-readiness-track"/>
    <circle cx="${size / 2}" cy="${size / 2}" r="${radius}" fill="none" stroke-width="7" class="pulse-readiness-value" stroke-dasharray="${filled.toFixed(2)} ${circumference.toFixed(2)}" stroke-linecap="round" transform="rotate(-90 ${size / 2} ${size / 2})"/>
    <text x="${size / 2}" y="${size / 2 + 1}" text-anchor="middle" class="pulse-readiness-value-text">${percentValue}%</text>
    <text x="${size / 2}" y="${size / 2 + 16}" text-anchor="middle" class="pulse-readiness-label">需求通过</text>
  </svg>`;
}

function cardHead(title, meta = '', action = '') {
  return `<header class="pulse-card-head"><div><h2>${esc(title)}</h2>${meta}</div>${action}</header>`;
}

/** Build the "过程/阶段" counts. These are coarse counters over task records,
 *  not an acceptance gate; the card labels them as approximations. */
function stageCounts(tasks) {
  const has = (predicate) => tasks.filter(predicate).length;
  return [
    ['需求', tasks.length],
    ['方案', has((task) => Boolean(task.selectedPlan))],
    ['派发', has((task) => Boolean(task.selectedPlan))],
    ['尝试', has((task) => (task.attempts?.length ?? 0) > 0)],
    ['验收', has((task) => (task.attempts ?? []).some((attempt) => attempt.check === 'passed' || attempt.status === 'completed'))],
    ['选择', has((task) => Boolean(task.selectedCandidate))],
    ['审阅', has((task) => task.approval?.state === 'pending' || task.status === 'human')],
    ['交付', has((task) => task.delivery?.state === 'applied' || task.status === 'completed')],
  ];
}

export function renderPulse({
  project,
  preview = false,
  inbox = { items: [], total: 0 },
  events = [],
  factsStatus = 'idle',
  factsCoverage = null,
  projection = { read: '—', source: '无来源' },
  capability = () => ({ state: 'unavailable', reason: '未接入' }),
  observedAt = '',
  emptyProject = false,
}) {
  const tasks = project?.tasks ?? [];
  const requirements = project?.requirements ?? [];
  const versions = project?.versions ?? [];
  const backups = project?.backups ?? [];
  const goal = project?.goal ?? null;
  const previewTag = preview ? '<span class="pulse-preview-tag">示例数据</span>' : '';

  if (!project || (emptyProject && !tasks.length)) {
    return `<div class="pulse pulse-empty">
      <div class="page-head"><div><div class="eyebrow">WORKBENCH / PULSE</div><h1>工作台总览</h1><p>还没有可读取的项目事实。项目连接后，这里汇总待决定、最近事实与目标状态。</p></div><div class="row">${btn('连接项目', 'project-picker', 'class="btn"')}${btn('查看模块目录', 'navigate:modules', 'class="btn"')}</div></div>
      <div class="pulse-empty-card"><span class="pulse-empty-orbit" aria-hidden="true"></span><h2>等待项目工作空间</h2><p>本页不填充示例数据；空白项目保持空白。</p></div>
    </div>`;
  }

  const statusOrder = ['human', 'running', 'unknown', 'planning', 'completed'];
  const statusSegments = statusOrder.map((key) => ({
    key,
    label: STATUS_LABELS[key],
    tone: STATUS_TONE[key],
    value: tasks.filter((task) => task.status === key).length,
  }));
  const required = requirements.filter((requirement) => requirement.required !== false);
  const requiredPassed = required.filter((requirement) => requirement.status === 'passed').length;
  const readyPercent = percent(requiredPassed, required.length);
  const running = tasks.filter((task) => task.status === 'running').length;
  const unknown = tasks.filter((task) => task.status === 'unknown').length;
  const done = tasks.filter((task) => task.status === 'completed').length;
  const stages = stageCounts(tasks);
  const stageMax = Math.max(...stages.map(([, count]) => count), 1);
  const recentFacts = (events ?? [])
    .slice(0, 7)
    .map((event) =>
      Array.isArray(event)
        ? { seq: event[0], type: event[1], label: event[2] }
        : {
            seq: event.commit_seq ?? event.seq,
            type: event.event_type ?? event.object_type ?? 'event',
            label: event.object_id ?? event.command_id ?? event.label ?? '未命名记录',
          },
    );
  const openDecisions = (inbox.items ?? []).slice(0, 4);

  const kpis = [
    { tone: 'warn', label: '待你决定', value: inbox.total ?? openDecisions.length, unit: '条', hint: '按待办规则排序', action: 'navigate:board', link: '打开看板' },
    { tone: 'accent', label: '正在执行', value: running, unit: '项', hint: '读取中的任务', action: 'navigate:tasks', link: '任务总表' },
    { tone: 'blue', label: '待确认', value: unknown, unit: '项', hint: '效果未知，先观察', action: 'navigate:board', link: '查看未知' },
    { tone: 'ok', label: '已完成', value: done, unit: '项', hint: `共 ${tasks.length} 个任务`, action: 'navigate:tasks', link: '全部任务' },
  ];

  const kpiHtml = kpis
    .map(
      (kpi) => `<article class="pulse-kpi tone-${kpi.tone}">
        <span class="pulse-kpi-label">${esc(kpi.label)}</span>
        <span class="pulse-kpi-value">${kpi.value}<small>${esc(kpi.unit)}</small></span>
        <span class="pulse-kpi-hint">${esc(kpi.hint)}</span>
        <button type="button" class="pulse-kpi-link" data-action="${kpi.action}">${esc(kpi.link)} →</button>
      </article>`,
    )
    .join('');

  const decisionsHtml = openDecisions.length
    ? `<ol class="pulse-decisions">${openDecisions
        .map(
          (item) => `<li><button type="button" class="pulse-decision" data-action="${esc(
            item.taskId && item.revision
              ? taskVersionAction(item.taskId,item.revision,item)
              : item.moduleId ? `enter-module:${item.moduleId}` : 'navigate:board',
          )}">
            <span class="pulse-rule" title="规则 ${esc(item.rule ?? '')}">${esc(item.rule ?? '·')}</span>
            <span class="pulse-decision-main"><strong>${esc(item.label ?? item.taskTitle ?? '待处理记录')}</strong><small>${esc(item.taskTitle ?? '')}${item.revision ? ` · ${esc(item.revision)}` : ''}${item.reason ? ` · ${esc(item.reason)}` : ''}</small></span>
            <span class="pulse-decision-side"><span class="pulse-wait">${esc(WAITING_LABELS[item.waitingOn] ?? GROUP_LABELS[item.group] ?? '等你')}</span><span class="pulse-arrow" aria-hidden="true">→</span></span>
          </button></li>`,
        )
        .join('')}</ol>`
    : `<div class="pulse-inline-empty"><strong>当前没有等待你决定的事项</strong><p>新待办来自任务记录；看板与任务表读取同一投影。</p></div>`;

  const factsHtml = recentFacts.length
    ? `<ol class="pulse-events">${recentFacts
        .map(
          (fact) => `<li><button type="button" class="pulse-event" data-action="event:${esc(fact.seq)}">
            <span class="pulse-seq">#${esc(fact.seq)}</span>
            <span class="pulse-event-main"><strong>${esc(fact.label)}</strong><small>${esc(fact.type)}</small></span>
            <span class="pulse-event-arrow" aria-hidden="true">↗</span>
          </button></li>`,
        )
        .join('')}</ol>`
    : `<div class="pulse-inline-empty"><strong>尚未读取到事件</strong><p>事件按提交序号读取；本页不回填示例事件。</p></div>`;

  const stagesHtml = stages
    .map(
      ([label, count]) => `<div class="pulse-stage">
        <span class="pulse-stage-label">${esc(label)}</span>
        <span class="pulse-stage-track"><i style="--fill:${(count / stageMax) * 100}%"></i></span>
        <span class="pulse-stage-count">${count}</span>
      </div>`,
    )
    .join('');

  const legendHtml = statusSegments
    .filter((segment) => segment.value > 0)
    .map(
      (segment) => `<li><i class="pulse-legend-dot tone-${segment.tone}" aria-hidden="true"></i><span>${esc(segment.label)}</span><strong>${segment.value}</strong></li>`,
    )
    .join('');

  const goalHtml = goal
    ? `<div class="pulse-goal">
        <div class="pulse-goal-copy"><span class="eyebrow">PROJECT GOAL</span><strong>${esc(goal.title ?? '项目目标')}</strong><small>${esc(goal.id ?? 'GOAL')} · ${esc(goal.revision ?? '未知版本')} · ${(goal.criteria ?? []).length} 条标准</small></div>
        ${readinessRing(readyPercent)}
      </div>
      <ul class="pulse-criteria">${(goal.criteria ?? [])
        .slice(0, 3)
        .map((criterion) => `<li><span class="pulse-criteria-mark" aria-hidden="true"></span>${esc(criterion)}</li>`)
        .join('')}</ul>
      <div class="pulse-req-block">
        <div class="pulse-req-head"><span>必需需求</span><button type="button" class="pulse-card-link" data-action="navigate:requirements">全部 ${required.length} 项 →</button></div>
        <ul class="pulse-reqs">${required.slice(0, 4).map((requirement) => `<li><span class="pulse-req-id">${esc(requirement.id)}</span><span class="pulse-req-title" title="${esc(requirement.title ?? '')}">${esc(requirement.title ?? '未命名需求')}</span><span class="pulse-req-state state-${esc(requirement.status ?? 'unknown')}">${esc(STATUS_LABELS[requirement.status] ?? '未知')}</span></li>`).join('')}</ul>
      </div>
      <p class="pulse-footnote">通过率来自需求状态（${requiredPassed}/${required.length} 项必需需求）；标准列表只表示目标已声明，不代表已验收。</p>`
    : `<div class="pulse-inline-empty"><strong>尚无项目目标投影</strong><p>目标来自项目记录，不由页面推断。</p></div>`;

  const capabilityKeys = [
    ['delivery.human_review', '人工审阅'],
    ['records.reader', '项目记录读取'],
    ['workflow', '受信 workflow'],
    ['conversation.gates', '对话约束'],
  ];
  const capStateLabels = { preview: '示例', available: '可用', ready: '就绪', unavailable: '未接入', degraded: '受限', unknown: '未知' };
  const capabilityHtml = capabilityKeys
    .map(([key, label]) => {
      const value = capability(key) ?? { state: 'unavailable', reason: '未接入' };
      const state = value.state ?? 'unknown';
      return `<li><span class="pulse-cap-label">${esc(label)}</span><span class="pulse-cap-state state-${esc(state)}" title="${esc(value.reason ?? '')}">${esc(capStateLabels[state] ?? state)}</span></li>`;
    })
    .join('');

  const ledgerHtml = versions.length
    ? `<div class="pulse-versions">${versions
        .map(
          (version) => `<button type="button" class="pulse-version" data-action="navigate:versions">
            <span class="pulse-version-main"><strong>${esc(version.title ?? version.id)}</strong><small>${esc(version.id ?? '')}${version.draft ? ` · 草稿 ${esc(version.draft)}` : ''}</small></span>
            <span class="pulse-version-revs">${(version.revisions ?? []).slice(0, 3).map((revision) => `<i class="pulse-rev ${revision.id === version.current ? 'current' : ''}">${esc(revision.id)}</i>`).join('')}</span>
            <span class="pulse-version-module">${esc(version.module ?? '')}</span>
          </button>`,
        )
        .join('')}</div>`
    : `<div class="pulse-inline-empty"><strong>尚无版本记录</strong><p>版本历史由项目记录读取。</p></div>`;

  return `<div class="pulse">
    <div class="pulse-head">
      <div class="pulse-head-copy">
        <div class="eyebrow">WORKBENCH / PULSE ${previewTag}</div>
        <h1>项目脉搏</h1>
        <p class="pulse-lede">把「待你决定、正在发生、需要证据」放在同一屏；每个数字都能回到原始记录。</p>
        <div class="pulse-actions">
          ${btn('打开看板', 'navigate:board', 'class="btn primary"')}
          ${btn('项目记录', 'navigate:records', 'class="btn"')}
          ${btn('能力与环境', 'navigate:capabilities', 'class="btn"')}
        </div>
      </div>
      <div class="pulse-head-meta">
        <span class="pulse-watermark"><strong>#${esc(projection.read ?? '—')}</strong><small>只读水位</small></span>
        <span class="pulse-watermark"><strong>${esc(observedAt || '示例')}</strong><small>观察时间</small></span>
        <span class="pulse-watermark"><strong>${esc(projection.source ?? '示例')}</strong><small>来源范围</small></span>
      </div>
    </div>

    <section class="pulse-kpis" aria-label="关键数字">${kpiHtml}</section>

    <div class="pulse-grid">
        <section class="pulse-card pulse-decisions-card" aria-labelledby="pulse-decisions-title">
          ${cardHead('待你决定', `<span class="pulse-count">${inbox.total ?? openDecisions.length}</span>`, `<button type="button" class="pulse-card-link" data-action="navigate:board">看板 →</button>`)}
          <div id="pulse-decisions-title" class="sr-only">待你决定</div>
          ${decisionsHtml}
          <p class="pulse-footnote">顺序来自待办规则（deriveInbox）；出现即“待决定”，不代表已授权。</p>
        </section>

        <section class="pulse-card pulse-facts-card" aria-labelledby="pulse-facts-title">
          ${cardHead('最近事实', `<span class="pulse-count">${recentFacts.length}</span>`, `<button type="button" class="pulse-card-link" data-action="navigate:events">事件与来源 →</button>`)}
          <div id="pulse-facts-title" class="sr-only">最近事实</div>
          ${factsHtml}
          <p class="pulse-footnote">${factsStatus === 'loading' ? '正在读取事件与来源…' : factsStatus === 'error' ? '事件读取失败；缺口保持可见，不补写。可重新读取或打开事件视图。' : factsStatus === 'idle' ? '尚未读取事件；打开或刷新本页后按当前水位读取。' : factsCoverage ? `事件固定水位 #${esc(factsCoverage.watermark)}；范围 (#${esc(factsCoverage.afterSeq)}, #${esc(factsCoverage.watermark)}]，与工作空间独立读取。${!factsCoverage.rangeComplete ? '分页预算已用尽，范围不完整，暂不显示最近事实。' : `按提交序号与事件序号倒序；${factsCoverage.complete ? '此窗口已读完，较早历史不在范围内。' : '此窗口已读完，但来源仍有缺口。'}`}` : '按提交序号倒序读取；缺口保持可见，不补写。'}</p>
        </section>

        <section class="pulse-card pulse-stages-card" aria-labelledby="pulse-stages-title">
          ${cardHead('阶段推进', `<span class="pulse-footnote-inline">按任务记录近似 · 仅用于定位</span>`, '')}
          <div id="pulse-stages-title" class="sr-only">阶段推进</div>
          <div class="pulse-stages">${stagesHtml}</div>
        </section>

        <section class="pulse-card pulse-donut-card" aria-labelledby="pulse-status-title">
          ${cardHead('任务状态', `<span class="pulse-card-sub">共 ${tasks.length} 项</span>`, `<button type="button" class="pulse-card-link" data-action="navigate:tasks">任务 →</button>`)}
          <div id="pulse-status-title" class="sr-only">任务状态</div>
          <div class="pulse-donut-wrap">${donut(statusSegments, tasks.length)}</div>
          <ul class="pulse-legend">${legendHtml || '<li class="pulse-muted">暂无任务</li>'}</ul>
        </section>

        <section class="pulse-card pulse-goal-card" aria-labelledby="pulse-goal-title">
          ${cardHead('目标与就绪度', '', `<button type="button" class="pulse-card-link" data-action="navigate:requirements">需求 →</button>`)}
          <div id="pulse-goal-title" class="sr-only">目标与就绪度</div>
          ${goalHtml}
        </section>

        <section class="pulse-card pulse-cap-card" aria-labelledby="pulse-cap-title">
          ${cardHead('能力接线', `<span class="pulse-preview-tag">${preview ? '示例能力清单' : '只读清单'}</span>`, `<button type="button" class="pulse-card-link" data-action="navigate:capabilities">诊断 →</button>`)}
          <div id="pulse-cap-title" class="sr-only">能力接线</div>
          <ul class="pulse-caps">${capabilityHtml}</ul>
        </section>
    </div>

    <section class="pulse-card pulse-ledger-card" aria-labelledby="pulse-ledger-title">
      ${cardHead('最近修订与账本水位', `<span class="pulse-card-sub">${versions.length} 个文档 · ${backups.length} 个检查点</span>`, `<button type="button" class="pulse-card-link" data-action="navigate:versions">资料与版本 →</button>`)}
      <div id="pulse-ledger-title" class="sr-only">最近修订与账本水位</div>
      <div class="pulse-ledger">
        ${ledgerHtml}
        <div class="pulse-backups">
          <span class="pulse-backups-title">检查点</span>
          ${(backups.length ? backups : [])
            .map((backup) => `<button type="button" class="pulse-backup" data-action="navigate:recovery"><span class="pulse-seq">#${esc(backup.seq)}</span><span>${esc(backup.title ?? '检查点')}</span><small>${esc(backup.digest ?? '')}</small></button>`)
            .join('') || '<span class="pulse-muted">暂无检查点</span>'}
        </div>
      </div>
      <p class="pulse-footnote">修订与检查点来自只读投影；本页不执行恢复、不改变水位。</p>
    </section>
  </div>`;
}
