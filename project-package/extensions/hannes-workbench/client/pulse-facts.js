// Read a recent bounded commit window at one immutable watermark. RPC sequences
// are decimal strings and must never pass through Number.
const sequence = value => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('事件水位不是有效的十进制字符串');
  return BigInt(value);
};
const compare = (left, right) => {
  const a = sequence(left.commit_seq), b = sequence(right.commit_seq);
  return a < b ? -1 : a > b ? 1 : left.event_index - right.event_index;
};
const stale = () => new Error('事件读取范围已变化');

export async function readRecentFacts({query, projectKey, asOf = null, stillCurrent = () => true, maxPages = 8, pageSize = 1000, commitWindow = 128n}) {
  if (!projectKey || typeof query !== 'function') throw new Error('事件读取尚未连接项目');
  if (!Number.isInteger(maxPages) || maxPages < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000 || typeof commitWindow !== 'bigint' || commitWindow < 1n) throw new Error('事件读取预算无效');
  let watermark = asOf;
  if (watermark === null) {
    const overview = await query({query: 'project.overview', payload: {}, project_key: projectKey});
    if (!stillCurrent()) throw stale();
    watermark = overview?.as_of_seq;
  }
  const head = sequence(watermark);
  const lower = head > commitWindow ? head - commitWindow : 0n;
  let cursor = {commit_seq: lower.toString(), event_index: 0};
  let meta = null, exhausted = false, incompleteSource = false, pages = 0;
  const events = [];
  for (; pages < maxPages;) {
    if (!stillCurrent()) throw stale();
    const result = await query({query: 'events.read', payload: {after: cursor, limit: pageSize}, project_key: projectKey, as_of_seq: watermark});
    if (!stillCurrent()) throw stale();
    if (result?.as_of_seq !== watermark) throw new Error('事件读取水位与固定范围不一致');
    const page = Array.isArray(result.data) ? result.data : result.data?.events;
    if (!Array.isArray(page) || page.length > pageSize) throw new Error('事件读取返回无效分页');
    pages++;
    meta = {...result, data: undefined};
    incompleteSource ||= result.completeness !== 'complete' || (result.gaps?.length ?? 0) > 0;
    let previous = cursor;
    for (const event of page) {
      if (!event || typeof event !== 'object' || !Number.isSafeInteger(event.event_index) || event.event_index < 0 || sequence(event.commit_seq) > head || compare(event, previous) <= 0) throw new Error('事件分页顺序或游标无效');
      previous = event;
      // The RPC cursor also admits later indexes of its boundary commit; the
      // announced window includes only commits strictly after that boundary.
      if (sequence(event.commit_seq) > lower) events.push(event);
    }
    if (page.length < pageSize) { exhausted = true; break; }
    const last = page.at(-1);
    cursor = {commit_seq: last.commit_seq, event_index: last.event_index};
  }
  return {
    events: exhausted ? events.sort((a, b) => compare(b, a)).slice(0, 7) : [],
    meta,
    coverage: {watermark, afterSeq: lower.toString(), pages, rangeComplete: exhausted,
      complete: exhausted && !incompleteSource, reason: !exhausted ? 'page_limit' : incompleteSource ? 'source_gaps' : null},
  };
}

export function createPulseFactsReader({query, onChange = () => {}}) {
  let epoch = 0, activeScope = null, pending = null;
  let state = {status: 'idle', events: [], meta: null, coverage: null, error: null};
  const snapshot = () => structuredClone(state);
  const publish = value => { state = value; onChange(snapshot()); };
  return {
    snapshot,
    invalidate() {
      epoch++; activeScope = null; pending = null;
      publish({status: 'idle', events: [], meta: null, coverage: null, error: null});
    },
    load({projectKey, asOf = null}) {
      const scope = JSON.stringify([projectKey, asOf]);
      if (pending && activeScope === scope) return pending;
      const current = ++epoch;
      activeScope = scope;
      publish({status: 'loading', events: [], meta: null, coverage: null, error: null});
      const result = readRecentFacts({query, projectKey, asOf, stillCurrent: () => current === epoch})
        .then(value => { if (current === epoch) publish({status: value.coverage.complete ? 'ready' : 'incomplete', ...value, error: null}); })
        .catch(error => { if (current === epoch) publish({status: 'error', events: [], meta: null, coverage: null, error: String(error?.message ?? error)}); })
        .finally(() => { if (current === epoch) pending = null; });
      pending = result;
      return result;
    },
  };
}
