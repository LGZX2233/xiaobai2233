// Host/manual triggers read the full batch. A visible live IDE can also opt
// into a workspace-only read for events from other sessions.
export function createReadRefresher({ read, active, backgroundScope, readBackground, hasQueuedRead,
  schedule = setTimeout, cancel = clearTimeout }) {
  let flight = null, scheduled = null, disposed = false, queued = false;
  let timer = null, scope = null, epoch = 0, backgroundFlight = null;
  function cancelTimer() {
    if (timer != null) cancel(timer);
    timer = null;
  }
  function sync() {
    const next = !disposed && active() ? backgroundScope?.() ?? null : null;
    if (next !== scope) {
      cancelTimer();
      scope = next;
      epoch++;
      backgroundFlight = null;
    }
    if (scope && !flight && !backgroundFlight && timer == null) {
      const token = epoch;
      const current = () => !disposed && active() && epoch === token && backgroundScope() === scope;
      timer = schedule(() => {
        timer = null;
        if (!current()) { sync(); return; }
        const reading = Promise.resolve().then(() => current() && readBackground(current));
        backgroundFlight = reading;
        reading.catch(() => {}).finally(() => {
          if (backgroundFlight === reading) backgroundFlight = null;
          sync();
        });
      }, 60_000);
    }
    return Promise.resolve();
  }
  function request(fresh = false) {
    if (disposed || !active()) return Promise.resolve();
    if (flight) {
      if (fresh && scheduled) scheduled.fresh = true;
      else if (fresh && !hasQueuedRead?.()) queued = true;
      return flight;
    }
    cancelTimer();
    const batch = scheduled = { fresh };
    flight = Promise.resolve().then(() => {
      scheduled = null;
      if (!disposed && active()) return read(batch.fresh);
    }).catch(() => {}).finally(() => {
      flight = null;
      if (queued) { queued = false; request(true); }
      else sync();
    });
    return flight;
  }
  return { request, sync, dispose() { disposed = true; sync(); } };
}

export const emptyReadState = () => ({ data: null, status: 'idle', reason: null, lastSuccessAt: null, lastCheckedAt: null, stale: false });
export function projectionResult(previous, result, kind, time = new Date().toISOString()) {
  const next = { ...previous, lastCheckedAt: time };
  const fail = (status, reason) => previous.status === 'forbidden'
    ? next
    : { ...next, status, reason, stale: previous.data !== null };
  if (result.status === 'rejected') {
    const { status, code } = result.reason ?? {};
    const unbound = kind === 'workspace' && status === 404 && code === 'PROJECT_NOT_BOUND';
    if (status === 401 || status === 403 || unbound) {
      const reason = unbound ? '当前会话未绑定到可读项目。' : '当前授权无法读取项目记录。';
      return { ...emptyReadState(), status: 'forbidden', reason, lastCheckedAt: time };
    }
    return fail('failed', String(result.reason?.message ?? result.reason ?? '读取失败'));
  }
  const value = result.value;
  if (value?.status === 'unavailable') return fail('unavailable', String(value.reason ?? (kind === 'library' ? '项目资料 reader 尚未接入' : '项目工作空间 reader 尚未接入')));
  if (value?.status !== 'available' || !value.data || typeof value.data !== 'object' || Array.isArray(value.data) || (kind === 'library' && (!Array.isArray(value.data.items) || typeof value.data.generatedAt !== 'string'))) return fail('failed', '读取返回缺少有效数据与状态');
  return { data: value.data, status: 'available', reason: null, lastSuccessAt: time, lastCheckedAt: time, stale: false };
}
