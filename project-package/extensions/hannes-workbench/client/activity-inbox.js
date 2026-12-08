// One server page can contain up to eight sources with sixteen items each.
const MAX_ITEMS = 160;
const TRANSIENT_STATUS = new Set([408, 429, 502, 503, 504]);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function empty(status = 'idle', reason = null) {
  return { status, reason, items: [], sources: [], cursor: undefined, scopeKey: null, hasMore: false, omitted: false };
}

function transient(error) {
  if (error?.status != null) return TRANSIENT_STATUS.has(error.status);
  return error?.name === 'TimeoutError' || (error instanceof TypeError &&
    /^(Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed)$/i.test(error.message));
}

export function createActivityInbox({ read, changed }) {
  let generation = 0;
  let selection = null;
  let state = empty();
  let flight = null;

  function reset() {
    generation += 1;
    selection = null;
    state = empty();
    flight = null;
  }

  function load(projectKey, projectId) {
    if (!read || !projectKey || !projectId) return Promise.resolve();
    if (selection?.key !== projectKey || selection?.id !== projectId) {
      reset();
      selection = { key: projectKey, id: projectId };
    }
    if (flight) return flight;
    const captured = generation;
    const cursor = state.cursor;
    const input = { project_key: projectKey, ...(cursor === undefined ? {} : { cursor }) };
    if (state.status === 'idle') {
      state = empty('loading');
      changed();
    }

    flight = Promise.resolve().then(() => read(input)).then(result => {
      if (generation !== captured) return;
      if (result?.status === 'unavailable') {
        state = empty('unavailable', result.reason);
        return;
      }
      const data = result?.data;
      if (result?.status !== 'available' || data?.projectId !== projectId ||
          !Array.isArray(data.items) || !Array.isArray(data.sources) ||
          typeof data.scopeKey !== 'string' || typeof data.cursor !== 'string' ||
          typeof data.hasMore !== 'boolean') {
        throw new Error('收件箱返回缺少当前项目或读取水位');
      }
      const items = new Map();
      const sameScope = !data.reset && state.scopeKey === data.scopeKey;
      const retained = sameScope ? state.items : [];
      const continuation = sameScope && state.hasMore;
      for (const item of continuation ? [...retained, ...data.items] : [...data.items, ...retained]) {
        const key = JSON.stringify([item.source, item.id]);
        if (!items.has(key)) items.set(key, item);
      }
      const rows = [...items.values()];
      state = {
        status: 'available', reason: null,
        items: continuation ? rows.slice(-MAX_ITEMS) : rows.slice(0, MAX_ITEMS),
        sources: data.sources, cursor: data.cursor, scopeKey: data.scopeKey, hasMore: data.hasMore,
        omitted: rows.length > MAX_ITEMS || (sameScope && state.omitted),
      };
    }).catch(error => {
      if (generation !== captured) return;
      // Untyped failure may be a denied read or invalid cursor. Retain only
      // a previously authorized page on an identifiable transient outage.
      const reason = String(error?.message ?? error);
      state = state.scopeKey && transient(error)
        ? { ...state, status:'stale', reason }
        : empty('failed', reason);
    }).finally(() => {
      if (generation === captured) {
        flight = null;
        changed();
      }
    });
    return flight;
  }

  return { load, reset, snapshot: () => state };
}

const SOURCE_STATUS = { stale: '待同步', unavailable: '未接入' };
const ATTENTION = { unread: '未读', seen: '已读', ack: '已确认', snoozed: '稍后处理' };
const DELIVERY = { pending: '待投递', delivered: '已投递', failed: '投递失败', unknown: '投递状态未知' };

function renderItem(item) {
  const ref = item.ref ?? {};
  const id = ref.object_id ?? ref.record_id ?? ref.recordId ?? ref.id;
  const revision = ref.revision_id ?? ref.revision ?? ref.revisionId;
  const identity = [id, revision].filter(Boolean).join(' @ ');
  const statuses = [DELIVERY[item.delivery], ATTENTION[item.attention]].filter(Boolean);
  const impact = item.kind === 'project-impact'
    ? `<small class="muted">${escape({ review_needed: '候选影响', resolved: '已处理' }[item.domain] ?? '影响未知')}</small>` +
      `${item.affectedModules?.length ? `<div>关联模块 ${item.affectedModules.map(module => escape(`${module.object_id}@${module.revision_id}`)).join('、')}</div>` : ''}` +
      `${item.affectedMore && item.affectedModules?.length ? '<div>其他影响待核对。</div>' : ''}` +
      `<div>${escape(item.nextStep)}</div>` : '';
  return `<li><div><strong>${escape(item.summary)}</strong></div>` +
    (impact || `<small class="muted">${[item.source, item.kind, ...statuses].filter(Boolean).map(escape).join(' · ')}</small>`) +
    `${identity ? `<details><summary>${escape(identity)}</summary><code>${escape(JSON.stringify(ref))}</code></details>` : ''}</li>`;
}

export function renderActivityInbox(state) {
  if (state.status === 'idle') return '';
  const gap = state.sources.filter(source => source.status !== 'current');
  const summary = state.status === 'loading' ? '正在读取' : state.status === 'stale'
    ? `读取暂时失败，保留上次结果 · ${state.reason}` :
    state.reason || (state.status === 'available' && !state.items.length ? '当前没有相关变化' : '');
  const sources = gap.length ? `<p role="status">${gap.map(source =>
    `${escape(source.id)} ${escape(SOURCE_STATUS[source.status] ?? source.status)}`).join(' · ')}</p>` : '';
  return `<section class="board activity-inbox" aria-label="交互收件箱"><h2>交互收件箱</h2>` +
    `${summary ? `<p role="status">${escape(summary)}</p>` : ''}${sources}` +
    `${state.omitted ? `<p>仅显示当前窗口的 ${MAX_ITEMS} 条变化。</p>` : ''}` +
    `${state.items.length ? `<ul>${state.items.map(renderItem).join('')}</ul>` : ''}` +
    `${state.hasMore ? '<button type="button" class="btn" data-action="inbox:more">读取更多变化</button>' : ''}</section>`;
}
