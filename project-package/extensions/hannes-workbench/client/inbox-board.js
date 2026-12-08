// Renderers for the sidebar board and the task workface (F1–F2).
//
// Pure functions over the derived domain facts: the board never reads the
// Kernel projection directly, and every control carries a channel from
// next-action.js. Unknown is rendered with its own card and never gets a retry
// control; human review controls never appear as buttons that submit.
import { deriveBoard, deriveInbox, deriveNextAction, waitingLabel, groupLabel, inferPhase } from './next-action.js';
import { renderCapabilityStatus as capabilityBadge, renderCollapsedCapability } from './capabilities.js';

const esc = value => String(value ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const btn = (label, action, extra = '') => `<button type="button" data-action="${esc(action)}" ${extra}>${esc(label)}</button>`;

const PHASE_LABELS = {
  draft:'草稿', designing:'设计', dispatch_ready:'待派发', executing:'分发执行', verifying:'验收',
  delivery_ready:'收尾', approval_pending:'待审阅', delivering:'交付中', closed:'已关闭',
};
const RULE_MARKS = { unknown:'?', invalidated:'⊘', decide:'●', clarify:'◇' };
const WAITING_MARKS = { me:'●', execution:'◐', system:'◐', provider:'◐', external:'◐', other:'◐', none:'✓' };

export function phaseLabel(phase) { return PHASE_LABELS[phase] ?? '未知阶段'; }

// The task page opens where the main action lives; the three stages stay one
// screen apart. Unknown attempts land on the execution stage that owns them.
const EXECUTION_KINDS = new Set(['attempt_unknown','attempt_interrupted','outputs_quarantined','delivery_unknown','workflow_read_only']);
const DESIGN_KINDS = new Set(['no_requirement','requirement_gap','requirement_unconfirmed','acceptance_mapping_missing','plan_unconfirmed','form_stale','form_review','freeze_conflict','freeze_timeout','dispatch_create','dispatch_send','send_timeout','ack_waiting','ack_timeout','workflow_unavailable']);
export function tabForAction(action) {
  if (!action) return 'overview';
  if (EXECUTION_KINDS.has(action.kind)) return 'execution';
  if (DESIGN_KINDS.has(action.kind)) return 'design';
  return 'closeout';
}

export function taskVersionAction(taskId, revision, action) {
  return `ws:task-version:${encodeURIComponent(taskId)}:${encodeURIComponent(revision)}:${tabForAction(action)}`;
}

function cardMark(action) {
  const group = action?.inboxGroup ?? null;
  if (group && RULE_MARKS[group]) return RULE_MARKS[group];
  return WAITING_MARKS[action?.waitingOn] ?? '○';
}

function cardClass(action) {
  if (action?.rule === 'L3' || action?.inboxGroup === 'unknown') return 'is-unknown';
  if (action?.inboxGroup === 'invalidated') return 'is-invalidated';
  if (action?.inboxGroup === 'clarify') return 'is-clarify';
  if (action?.waitingOn === 'me') return 'is-mine';
  if (action?.phase === 'closed') return 'is-done';
  return 'is-active';
}

const unknownCount = task => (task?.attempts ?? []).filter(item => item.status === 'unknown').length;
const attemptCount = task => (task?.attempts ?? []).length;

function basisText(task, ctx) {
  const basis = ctx?.basisOf?.(task) ?? null;
  if (!basis) return `依据 ${task?.revision ?? 'unknown'}`;
  return `依据：需求 ${basis.requirement ?? 'unknown'} / 方案 ${basis.plan ?? 'unknown'}`;
}

export function renderBindingBar(binding, action) {
  if (!binding) return '';
  const label = binding.preview ? '当前对话：示例任务（预览）' : '当前对话已绑定任务';
  if (!action) return `<div class="board-bind" data-binding="${esc(binding.taskId ?? '')}"><div role="status"><strong>${esc(label)} · 待核对</strong><p>当前投影没有对应的绑定任务与版本。刷新后核对。</p></div></div>`;
  return `<div class="board-bind" data-binding="${esc(binding.taskId ?? '')}"><button type="button" data-action="${esc(taskVersionAction(binding.taskId,binding.revision,action))}" aria-label="${esc(`${label} ${binding.taskTitle ?? ''}`)}"><span class="bind-mark" aria-hidden="true">●</span><span><strong>${esc(label)}</strong><small>${esc(binding.taskTitle ?? binding.taskId ?? '')} · ${esc(binding.revision ?? 'revision unknown')}</small></span><span class="bind-next">${esc(action.label)} · ${esc(waitingLabel(action.waitingOn))}</span></button></div>`;
}

export function renderBoard({ project, ctx = {}, binding = null, filter = 'all', columns = null } = {}) {
  if (ctx.readerUnavailable) {
    return `<section class="board board-unavailable" aria-label="项目看板"><div class="board-empty" data-reader="unavailable"><h2>项目数据未接入</h2><p>${esc(ctx.readerReason ?? '宿主尚未提供项目 reader；不回退示例数据。')}</p>${btn('查看接线状态','navigate:capabilities','class="btn"')}</div></section>`;
  }
  const board = columns ?? deriveBoard(project, ctx);
  const inbox = deriveInbox(project, ctx);
  const first = board.mine[0] ?? null;
  const boundTask = binding && Array.isArray(project?.tasks)
    ? project.tasks.find(task=>task.id===binding.taskId&&(binding.revision==null||task.revision===binding.revision))
    : null;
  const boundAction = boundTask ? deriveNextAction(boundTask, ctx) : null;
  const bound = boundTask ? {...binding,revision:boundTask.revision} : binding;
  const head = first ? `下一步：${first.action.label} · ${waitingLabel(first.action.waitingOn)}` : '没有等你处理的事项';
  const column = (id, title, cards, extra = '') => {
    const list = cards.length
      ? cards.map(card => renderCard(card.task, card.action, ctx)).join('')
      : `<p class="board-empty-line">${extra || '没有条目'}</p>`;
    return `<section class="board-column" data-column="${id}" aria-label="${esc(title)}"><header><h2>${esc(title)}</h2><span class="board-count">${cards.length}</span></header>${list}</section>`;
  };
  const done = board.done.length
    ? `<details class="board-done" data-column="done"><summary>已完成 ${board.done.length}</summary>${board.done.map(card => renderCard(card.task, card.action, ctx)).join('')}</details>`
    : '';
  const filterBar = `<div class="board-filter" role="tablist" aria-label="看板筛选">${[['all','全部'],['me','等我'],['active','进行中']].map(([id, label]) => btn(label, `board-filter:${id}`, `role="tab" aria-selected="${filter === id}" class="filter-chip ${filter === id ? 'selected' : ''}"`)).join('')}</div>`;
  const showMine = filter !== 'active';
  const showActive = filter !== 'me';
  return `<section class="board" data-board="waiting-parties" aria-label="项目看板"><div class="board-head"><div><span class="eyebrow">WORKBENCH / BOARD</span><h1>${esc(project?.goal?.title ?? '任务看板')}</h1><p role="status">${esc(head)}</p></div><div class="board-head-meta"><span>${esc(inbox.total)} 项等你</span>${filterBar}</div></div>${renderBindingBar(bound, boundAction)}${board.empty ? '<div class="board-empty"><h2>还没有关联任务</h2><p>宿主登记任务后会出现在这里；本页不创建任务，也不回退示例数据。</p></div>' : `<div class="board-columns">${showMine ? column('mine', '等我', board.mine, '没有需要你决定的事') : ''}${filter==='all'&&board.unconfirmed?.length?column('unconfirmed','待核对',board.unconfirmed):''}${showActive ? column('active', '进行中', board.active, '没有正在推进的任务') : ''}${board.other.length ? column('other', '等别人', board.other) : ''}</div>${done}`}</section>`;
}

export function renderCard(task, action, ctx = {}) {
  const meta = unknownCount(task) ? `未知 ${unknownCount(task)}` : `${attemptCount(task)} 次尝试`;
  const phase = phaseLabel(action?.phase ?? inferPhase(task));
  return `<button type="button" class="board-row ${cardClass(action)}" data-action="ws:task:${esc(task.id)}:${esc(tabForAction(action))}" data-rule="${esc(action?.rule ?? '')}" data-waiting="${esc(action?.waitingOn ?? '')}" aria-label="${esc(`${task.title} · ${action?.label ?? ''} · ${phase}`)}" title="${esc(action?.reason ?? '')}"><span class="board-mark" aria-hidden="true">${cardMark(action)}</span><span class="board-main"><strong>${esc(task.title)}</strong><small>${esc(action?.label ?? '状态未识别')}</small></span><span class="board-meta"><small>${esc(phase)}</small><span>${esc(meta)}</span></span></button>`;
}

export function renderTaskList({ project, ctx = {} } = {}) {
  const tasks = project?.tasks ?? [];
  if (!tasks.length) return `<section class="task-list"><p class="board-empty-line">还没有关联任务</p></section>`;
  return `<section class="task-list" aria-label="任务列表">${tasks.map(task => {
    const action = (ctx.derive ?? (() => null))(task) ?? null;
    return `<button type="button" class="task-list-row" data-action="ws:task:${esc(task.id)}:${esc(tabForAction(action))}" data-rule="${esc(action?.rule ?? '')}"><span class="board-mark" aria-hidden="true">${cardMark(action)}</span><span><strong>${esc(task.title)}</strong><small>${esc(task.id)} · ${esc(task.revision)} · ${esc(phaseLabel(action?.phase ?? inferPhase(task)))}</small></span>${unknownCount(task) ? `<span class="task-unknown">未知 ${unknownCount(task)}</span>` : ''}<span class="task-next">${esc(action?.label ?? '读取中')}</span></button>`;
  }).join('')}</section>`;
}

export function renderTaskHead(task, action, ctx = {}) {
  const phase = task.phase ?? action?.phase ?? inferPhase(task);
  const unknown = unknownCount(task);
  const primary = renderChannelAction(action, task, ctx);
  return `<header class="task-head" data-task-head="${esc(task.id)}"><div class="task-head-title"><h1 tabindex="-1">${esc(task.title)}</h1><span class="phase-chip">${esc(phaseLabel(phase))}</span></div><div class="task-head-meta"><span>${esc(basisText(task, ctx))}</span><span>${attemptCount(task)} 次尝试</span>${unknown ? `<span class="task-unknown">${unknown} 个结果不明</span>` : ''}<span class="mono">水位 #${esc(ctx.asOf ?? task.asOf ?? '未知')}</span></div><div class="task-head-next" role="status"><span>${esc(action?.label ?? '状态未识别')}</span><span class="muted">${esc(waitingLabel(action?.waitingOn ?? 'none'))}${action?.reason ? ` · ${esc(action.reason)}` : ''}</span>${primary}</div></header>`;
}

export function renderChannelAction(action, task, ctx = {}) {
  if (!action || action.withoutControl) return '';
  const unavailable = action.available === false || action.channel === 'unavailable';
  const attrs = unavailable ? `disabled title="${esc(action.channelReason ?? '')}" aria-disabled="true"` : '';
  if (action.channel === 'trusted_entry') {
    return `<span class="trusted-action">${btn(`盾 ${action.label}`, `ws:trusted:${esc(action.command ?? '')}:${esc(task?.id ?? '')}`, `class="btn trusted" ${attrs}`)}<small>前往可信入口操作，侧栏不提交</small></span>`;
  }
  if (unavailable) return `<span class="blocked-action">${btn(action.label, `ws:blocked:${esc(task?.id ?? '')}`, `class="btn" ${attrs}`)}<small>未接入 · ${esc(action.channelReason ?? '依赖尚未接入')}</small></span>`;
  if (action.kind === 'workflow_read_only') return btn('重新读取派发记录', `ws:workflow:read:${encodeURIComponent(task?.id ?? '')}`, 'class="btn"');
  if (action.kind === 'workflow_closeout') return btn('查看收尾依据', 'ws:tab:closeout', 'class="btn"');
  if (action.kind === 'closed' && task?.terminalOutcome === 'delivered') {
    return ctx.stage === 'closeout' ? '' : btn('查看收尾依据', 'ws:tab:closeout', 'class="btn"');
  }
  if (action.kind === 'projection_stale') return btn('重新读取项目', 'ws:workspace-reread', 'class="btn"');
  if (action.channel === 'observe') return btn('观察 / 重读', `ws:observe:${esc(task?.id ?? '')}`, `class="btn" ${attrs}`);
  if (action.channel === 'conversation') return btn('进入主对话', `ws:conversation:${esc(task?.conversationId ?? '')}`, `class="btn" ${attrs}`);
  if (action.channel === 'workbench') return btn(action.label, `ws:workflow:${esc(action.command ?? '')}:${esc(task?.id ?? '')}`, `class="btn primary" ${attrs}`);
  return btn(action.label, `ws:kernel:${esc(action.command ?? '')}:${esc(task?.id ?? '')}`, `class="btn" ${attrs}`);
}

const EVENT_KIND = { attempt:'执行', verification:'验收', approval:'审阅', delivery:'交付', dispatch:'派发', requirement:'需求', design:'方案', output:'输出', observation:'观察' };

export function taskTimeline(task) {
  const events = Array.isArray(task?.timeline) ? task.timeline : Array.isArray(task?.events) ? task.events : [];
  const normalized = events.map((item, index) => ({
    id: item.id ?? `event-${index + 1}`,
    at: item.occurred ?? item.observed ?? item.recorded ?? null,
    kind: item.kind ?? 'observation',
    label: item.label ?? item.title ?? '事件',
    state: item.state ?? null,
    unknown: item.unknown === true || item.state === 'unknown',
    index,
  }));
  normalized.sort((a, b) => {
    if (a.at && b.at) return String(a.at).localeCompare(String(b.at)) || a.index - b.index;
    if (a.at) return -1;
    if (b.at) return 1;
    return a.index - b.index;
  });
  return normalized;
}

export function renderTimeline(task) {
  const events = taskTimeline(task);
  if (!events.length) return `<section class="task-timeline" data-timeline="empty"><h2>时间线</h2><p class="muted">没有提供事件时间；不从阶段推断发生顺序。</p></section>`;
  return `<section class="task-timeline" data-timeline="${events.length}"><h2>时间线</h2><ol>${events.map(event => `<li class="${event.unknown ? 'is-unknown' : ''}" data-event="${esc(event.id)}"><span class="event-at mono">${esc(event.at ?? '时间未知')}</span><span class="event-body"><strong>${esc(EVENT_KIND[event.kind] ?? '记录')}</strong>${esc(event.label)}</span>${event.unknown ? '<span class="unknown-mark" aria-label="结果未知">!</span>' : ''}</li>`).join('')}</ol><p class="muted">按 occurred / observed / recorded 的可用时间排序；缺失时间保持“时间未知”。</p></section>`;
}

export function renderLanes(task) {
  const attempts = [...(task?.attempts ?? [])];
  if (!attempts.length) return '';
  const priority = { unknown:0, interrupted:1, cancel_pending:2, running:3, starting:4, planned:5, failed:6, completed:7, cancelled:8 };
  attempts.sort((a, b) => (priority[a.status] ?? 9) - (priority[b.status] ?? 9));
  const open = attempts.filter(item => ['unknown','interrupted','cancel_pending','running','planned','starting'].includes(item.status));
  const converged = attempts.filter(item => !open.includes(item));
  const lane = item => `<div class="lane-row ${item.status === 'unknown' ? 'is-unknown' : ''}" data-lane="${esc(item.id)}"><span class="lane-mark" aria-hidden="true">${item.status === 'unknown' ? '?' : item.status === 'completed' ? '✓' : item.status === 'failed' ? '×' : '◐'}</span><strong>${esc(item.id)}</strong><small>${esc(item.plan ?? '')}</small><span class="lane-status">${esc(item.status)}</span><span class="lane-check">${esc(item.check)}</span></div>`;
  return `<section class="task-lanes" aria-label="分支泳道"><h2>分支泳道</h2>${open.map(lane).join('')}${converged.length ? `<details><summary>已收敛 ${converged.length} 个分支</summary>${converged.map(lane).join('')}</details>` : ''}</section>`;
}

// Watermark delta is the first-layer freshness fact (F1): a card read at #4790
// while the store is at #4812 must say so and offer only a re-read.
export function renderEvidenceCard({ title, conclusion, source, state, readAtSeq, currentSeq, next, technical = null, esc: escape = esc } = {}) {
  const read = Number.parseInt(readAtSeq, 10);
  const current = Number.parseInt(currentSeq, 10);
  const behind = Number.isFinite(read) && Number.isFinite(current) && current > read;
  const freshness = Number.isFinite(read) && Number.isFinite(current)
    ? behind ? `读取于 #${read}，当前 #${current}，落后 ${current - read} 条` : `读取于 #${read}，当前 #${current}`
    : '来源水位未知';
  return `<article class="evidence-card" data-evidence-state="${escape(state ?? 'unknown')}"><header><h3>${escape(title ?? '用途未知')}</h3><span class="evidence-state">${escape(state ?? 'unknown')}</span></header><p>${escape(conclusion ?? '结论未知')}</p><dl class="evidence-facts"><div><dt>来源</dt><dd>${escape(source ?? 'unknown')}</dd></div><div><dt>新鲜度</dt><dd>${escape(freshness)}</dd></div><div><dt>下一步</dt><dd>${escape(next ?? (behind ? '重新读取' : '保持不变'))}</dd></div></dl>${behind ? btn('重新读取', 'ws:evidence-reread', 'class="btn"') : ''}<details class="evidence-technical"><summary>技术详情</summary><pre class="mono">${escape(technical ?? '未提供精确 ref / digest / 命令名')}</pre></details></article>`;
}

// The unknown card has exactly two actions: observe with the original key, or
// human reconciliation. It never offers retry / resend (§9).
export function renderUnknownCard({ task, attempt, operationId, receipt, idempotencyKey, reconcile = null } = {}) {
  const label = attempt?.id ?? operationId ?? '未知尝试';
  return `<article class="unknown-card" role="status" data-unknown="${esc(label)}"><header><span class="unknown-mark" aria-hidden="true">!</span><strong>交付结果不明</strong><span>${esc(label)}</span></header><p>${receipt ? `已受理（回执 ${esc(receipt)}），但没有观察到外部效果。` : '请求已记录，但没有观察到外部效果。'}内核不会自动重发，避免重复写入。</p><div class="unknown-actions">${btn('观察原操作', `ws:observe-original:${esc(task?.id ?? '')}:${esc(attempt?.id ?? '')}`, 'class="btn"')}${reconcile ? btn('人工对账…', `ws:reconcile:${esc(task?.id ?? '')}:${esc(attempt?.id ?? '')}`, 'class="btn"') : '<span class="muted">人工对账需要受信 workflow 服务</span>'}</div>${idempotencyKey ? `<small class="mono">原幂等键：${esc(idempotencyKey)}</small>` : ''}</article>`;
}

export function renderUnknownCards(task, ctx = {}) {
  const attempts = (task?.attempts ?? []).filter(item => item.status === 'unknown');
  if (!attempts.length && task?.delivery?.state !== 'unknown') return '';
  const cards = attempts.map(attempt => renderUnknownCard({ task, attempt, operationId: task?.delivery?.operationId, receipt: attempt.receipt, idempotencyKey: attempt.idempotencyKey, reconcile: ctx.workflowAvailable === true })).join('');
  return cards || renderUnknownCard({ task, operationId: task?.delivery?.operationId, reconcile: ctx.workflowAvailable === true });
}

export function renderCapabilityPanel(catalog, { report = null, esc: escape = esc } = {}) {
  const data = report ?? { groups:[] };
  const rows = data.groups.map(group => `<section class="cap-group" data-reason-group="${escape(group.code)}"><h3>${escape(group.label)} <span class="board-count">${group.items.length}</span></h3><div class="cap-table" role="table">${group.items.map(item => `<div class="cap-row" role="row" data-capability="${escape(item.key)}"><code>${escape(item.key)}</code>${capabilityBadge(item, {esc: escape})}<span class="cap-reason">${escape(item.reason || '—')}</span><span class="cap-source">${escape(item.source)}</span></div>`).join('')}</div></section>`).join('');
  return `<section class="cap-panel" aria-label="能力与接线状态"><h2>能力与接线状态</h2><p class="muted">数据来自能力清单与宿主配置；接通一项后这一页自动从缺口变为可用，前端不用改代码。最近一次成功调用时间未由查询提供，保持 unknown。</p>${rows || '<p class="muted">没有可显示的能力条目</p>'}</section>`;
}

export { esc as boardEsc, capabilityBadge, renderCollapsedCapability, groupLabel };
