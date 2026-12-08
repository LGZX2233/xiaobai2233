import { SAMPLE } from '../fixtures.js';

import { esc, badge, btn } from '../ui/shell-html.js';

export const EVENTS_PAGE_SIZE = 100;

export function eventsPageCursor(data, asOf) {
  const rows = Array.isArray(data) ? data : data?.events;
  if (rows?.length !== EVENTS_PAGE_SIZE || !/^[0-9]+$/.test(asOf ?? '')) return null;
  const event = rows.at(-1);
  if (typeof event?.commit_seq !== 'string' || !/^[0-9]+$/.test(event.commit_seq) ||
    !Number.isSafeInteger(event.event_index) || event.event_index < 0 || BigInt(event.commit_seq) > BigInt(asOf)) return null;
  return { commit_seq: event.commit_seq, event_index: event.event_index };
}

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
  function eventView() {
    const head = title('事件与来源', '读取已发生的事实，缺口保持可见。');
    const rows = state.preview
      ? SAMPLE.events
      : (Array.isArray(state.data) ? state.data : (state.data?.events ?? [])).map((e) => [
          e.commit_seq,
          e.event_type ?? e.object_type,
          e.object_id ?? e.command_id,
        ]);
    return (
      head +
      ('<div class="scope-row"><span>提交序号 ' +
        (state.preview ? esc(projectionRange().source) : esc(state.meta?.as_of_seq ?? '—')) +
        '</span><span>' +
        (state.preview ? badge('completed') : esc(state.meta?.completeness ?? '未知')) +
        '</span></div>' +
        (rows.length
          ? '<div class="timeline">' +
            rows
              .map(
                ([seq, event, detail]) =>
                  '<div class="event"><code>#' +
                  esc(seq) +
                  '</code><div>' +
                  esc(detail) +
                  '<small>' +
                  esc(event) +
                  '</small></div>' +
                  btn('查看记录', 'event:' + seq + '') +
                  '</div>',
              )
              .join('') +
            '</div>'
          : unavailable('暂无事件', '尚未读取到当前来源的事件。')) +
        '' +
        (eventsPageCursor(state.data, state.meta?.as_of_seq) ? btn('继续读取', 'events-next', 'class="btn"') : '') +
        '')
    );
  }
  return eventView();
}
