import { wsHTML } from './ui/workspace-html.js';

const { e: escape } = wsHTML;

const terminalStates = new Map([
  ['error', '回合报错'], ['blocked', '回合受阻'], ['interrupted', '回合中断'],
  ['aborted', '回合已停止'], ['max-tokens', '达到回合长度上限'],
]);
const validSource = item => typeof item.sessionId === 'string' && item.sessionId.length > 0 &&
  Number.isSafeInteger(item.endSeq) && item.endSeq >= 0;
const sourceKey = item => encodeURIComponent(JSON.stringify([item.sessionId, item.endSeq]));
const requestTitle = item => {
  const text = typeof item.request?.text === 'string' ? item.request.text.trim().replace(/\s+/g, ' ') : '';
  return text.length > 72 ? `${text.slice(0, 72).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
};
const turnName = item => Number.isSafeInteger(item.turn) ? `第 ${item.turn} 回合` : '会话回合';
const issueState = item => `<span class="kw-inline-state"${['error', 'blocked'].includes(item.hostState) ? ' data-tone="blocked"' : ''}>${terminalStates.get(item.hostState)}</span>`;
const sameOccurrence = (item, source) => source.sessionId === item.sessionId && source.endSeq === item.endSeq;

function issueScope(item, works, currentSessionId) {
  const linked = works.filter(work => work.sources?.some(source => sameOccurrence(item, source)));
  const owners = linked.length ? linked : works.filter(work => work.boundSessions?.some(binding => binding.sessionId === item.sessionId));
  return [item.sessionId === currentSessionId ? '当前对话' : null,
    owners.length ? owners.map(owner => owner.title ?? owner.goal).filter(Boolean).join('、') || '已关联工作' : '关联工作未读到',
  ].filter(Boolean).join(' · ');
}

function observedIssues(page) {
  return (page?.items ?? []).filter(item => terminalStates.has(item.hostState) && validSource(item));
}

export function issueSession(page, key) {
  if (!page?.sessionNavigation || page.stale) return null;
  return observedIssues(page).find(item => sourceKey(item) === key)?.sessionId ?? null;
}

export function workIssueEvidence({ page, work }) {
  if (!page || page.stale || !work) return '';
  const items = observedIssues(page).filter(item =>
    work.sources?.some(source => sameOccurrence(item, source)) ||
    work.boundSessions?.some(binding => binding.sessionId === item.sessionId));
  if (!items.length) return '';
  return `<section class="studio-section knowledge-work-evidence" aria-label="工作中的异常回合">
    <header class="studio-section-heading"><h2>工作中的异常回合</h2></header>
    <ul>${items.map(item => {
      const request = requestTitle(item);
      return `<li><div><strong>${escape(request || turnName(item))}</strong>
        <div class="knowledge-work-meta">${issueState(item)}${request ? `<span>${escape(turnName(item))}</span>` : ''}</div>
        <button type="button" class="text-button" data-action="issue-inspect:${sourceKey(item)}">查看发生经过</button></div></li>`;
    }).join('')}</ul>
  </section>`;
}

function occurrence(item, canOpen, scope, duplicate) {
  const title = terminalStates.get(item.hostState);
  const request = requestTitle(item);
  const detail = request && request !== item.request?.text?.trim() ?
    `<div class="knowledge-issue-request"><h3>本轮请求摘录</h3><p>${escape(item.request.text)}</p></div>` : '';
  const date = typeof item.endedAt === 'number' ? new Date(item.endedAt) : null;
  const time = date && Number.isFinite(date.getTime()) ?
    `<time datetime="${date.toISOString()}">${escape(date.toLocaleString('zh-CN'))}</time>` : '';
  const action = canOpen ? `<button type="button" class="text-button" data-action="host-issue-session:${sourceKey(item)}">打开原会话</button>` : '';
  return `<li class="knowledge-issue" data-issue-source="${sourceKey(item)}">
    <details data-source-record="issue-${sourceKey(item)}">
      <summary><span class="knowledge-issue-heading"><strong>${escape(request || turnName(item))}</strong>${issueState(item)}</span>
        <span class="knowledge-issue-meta"><span>${escape(scope)}</span>
          ${request ? `<span>${escape(turnName(item))}</span>` : ''}${time}${duplicate ? `<span>终止事件 #${escape(item.endSeq)}${duplicate === 'same-event' ? ` · ${escape(item.sessionId.slice(-8))}` : ''}</span>` : ''}</span></summary>
      <div class="knowledge-issue-detail">${detail}<p class="knowledge-diagnosis"><strong>分诊与复验待核对</strong>
        <span>此来源未提供问题关联、根因或复验结论。</span></p>
        <div class="knowledge-source-actions">${action}
          <details class="knowledge-evidence-details"><summary>发生证据</summary><dl class="studio-exact">
            <div><dt>来源会话</dt><dd><code>${escape(item.sessionId)}</code></dd></div>
            <div><dt>终止事件</dt><dd>#${escape(item.endSeq)} · ${title}</dd></div></dl></details>
        </div>
      </div>
    </details>
  </li>`;
}

export function projectIssuesView({ page, pending, lastRead, historical, currentSessionId, works = [] }) {
  const rows = page?.stale ? [] : observedIssues(page);
  const labeled = rows.map(item => {
    const scope = issueScope(item, works, currentSessionId);
    return { item, scope, identity: JSON.stringify([scope, requestTitle(item), item.turn, item.endedAt, item.hostState]) };
  });
  const state = !page ? (pending ? '正在读取宿主发生。' : '当前连接尚未返回宿主发生。') :
    page.stale ? `宿主发生未能更新${lastRead ? `，上次读取于 ${lastRead}` : ''}。` :
      page.limited || page.nextCursor ? '当前只显示已读取的会话与回合，历史覆盖有限。' : '';
  const paging = !page?.stale && (page?.older || page?.nextCursor) ? `<nav class="knowledge-issue-paging" aria-label="会话发生分页">
    ${page.older ? '<button type="button" class="btn" data-action="host-results-current">回到最近发生</button>' : ''}
    ${page.nextCursor ? `<button type="button" class="btn" data-action="host-results-older" ${page.loading ? 'disabled' : ''}>${page.loading ? '正在读取…' : '读取更早会话'}</button>` : ''}</nav>` : '';
  return `<div class="project-workbench-page knowledge-issues">
    <header class="studio-page-head"><h1 tabindex="-1">问题</h1></header>
    <section class="knowledge-issue-list" aria-labelledby="knowledge-occurrence-title">
      <h2 id="knowledge-occurrence-title">会话发生</h2>
      ${state ? `<p class="knowledge-read-note" role="status">${escape(state)}</p>` : ''}
      ${labeled.length ? `<ul>${labeled.map(row => {
        const peers = labeled.filter(peer => peer !== row && peer.identity === row.identity);
        const duplicate = peers.some(peer => peer.item.endSeq === row.item.endSeq) ? 'same-event' : peers.length > 0;
        return occurrence(row.item, page.sessionNavigation, row.scope, duplicate);
      }).join('')}</ul>` :
        page && !page.stale ? '<p class="knowledge-read-note">当前读取范围没有已观察的异常回合。</p>' : ''}
      ${paging}
    </section>
    ${historical || '<details class="knowledge-issue-library"><summary>问题记录目录</summary><p>当前连接未提供此目录。</p></details>'}
  </div>`;
}
