import { createHash } from 'node:crypto';
import { createWorkbenchPlugin } from '../index.mjs';
import { createHannesObserver } from './observer.mjs';
import { formatKernelContext, verifyKernelContextCurrent } from './kernel-context.mjs';

/** Read every ledger sequence, keeping one fixed cut across paginated refreshes. */
export function createHannesLedgerSource({ instanceId, sessionKey, revision, session }) {
  if (![instanceId, sessionKey, revision].every(v => typeof v === 'string' && v.trim()) ||
      typeof session?.scan !== 'function') throw new TypeError('trusted ledger identity and reader required');
  const sourceId = 'ledger-' + createHash('sha256').update(JSON.stringify([instanceId, sessionKey])).digest('hex');
  let cut = null;
  return {
    hostId: 'hannes-workbench', sourceId, revision,
    async readAfter(afterSeq, limit) {
      const cursor = Number(afterSeq);
      const head = session.lastSeq;
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(head) || head < 0 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('invalid ledger range');
      if (cut === null || cursor >= cut || head < cut) cut = head;
      const rows = cursor < cut ? await session.scan({ fromSeq: cursor + 1, toSeq: cut, limit, order: 'asc' }) : [];
      return { sourceId, revision, watermark: String(cut), events: rows.map(row => ({
        seq: String(row.seq), eventId: row.id, type: row.type,
        // Host envelopes are JSON; remove optional undefined properties, without altering the ledger.
        payload: JSON.parse(JSON.stringify(row)),
      })) };
    },
  };
}

/** Trusted, explicit deployment. No write tools, tool_call gate, background poll or model client. */
export function createSidecarWorkbenchDeployment({ instanceId, revision, projects, lifecycleStore, checkpointStore,
  selectContext, resolveContextRequest, ...workbench } = {}) {
  if (typeof instanceId !== 'string' || !instanceId.trim() || typeof revision !== 'string' || !revision.trim() ||
      !Array.isArray(projects) || !projects.length || !lifecycleStore || !checkpointStore ||
      (selectContext !== undefined && typeof selectContext !== 'function') ||
      (resolveContextRequest !== undefined && typeof resolveContextRequest !== 'function') ||
      (selectContext !== undefined && resolveContextRequest !== undefined)) throw new TypeError('trusted sidecar configuration required');
  // Policy/gated hooks are a separate deployment, never an implicit side effect of this sidecar.
  for (const key of ['resolvePolicy', 'authorizeTool', 'observeResult', 'hostHooks', 'readLifecycle', 'catalog']) {
    if (workbench[key] !== undefined) throw new TypeError(`sidecar owns ${key}`);
  }
  const entries = new Map();
  const hookCounts = {};
  let closed = false;
  let closePromise;
  const entryFor = key => {
    const entry = entries.get(key);
    if (closed || !entry || entry.closed) throw new Error('sidecar session unavailable');
    return entry;
  };
  const refreshEntry = async entry => {
    entry.state = await entry.observer.refresh();
    return entry.state;
  };
  const projectionEntry = async entry => {
    if (entry.closed) return { ...entry.state, complete: false, status: 'stale', reason: 'session closed', events: [] };
    return entry.observer.projection();
  };
  async function detach(entry) {
    if (entry.closed) return;
    entry.closed = true; entry.enabled = false; entry.epoch++;
    entry.off();
    await entry.observer.close();
  }
  async function close() {
    if (!closePromise) {
      closed = true;
      closePromise = Promise.all([...entries.values()].map(detach)).then(() => undefined);
    }
    return closePromise;
  }
  const observeHook = event => async (_payload, context) => {
    const unchanged = ['before_step', 'tool_result'].includes(event) ? {} : undefined;
    if (closed) return unchanged;
    hookCounts[event] = (hookCounts[event] ?? 0) + 1;
    const entry = entries.get(context?.session?.key);
    if (!entry || entry.closed) return unchanged;
    await refreshEntry(entry);
    if (event === 'shutdown') await detach(entry);
    return unchanged;
  };
  const hostHooks = Object.fromEntries(['session_start', 'before_step', 'tool_result', 'compact', 'shutdown'].map(event => [event, observeHook(event)]));
  hostHooks.context = async (payload, context, hostAccess) => {
    if (closed) return {};
    hookCounts.context = (hookCounts.context ?? 0) + 1;
    const entry = entries.get(context?.session?.key);
    if (!entry || entry.closed || !entry.enabled || (!selectContext && !resolveContextRequest)) return {};
    const epoch = entry.epoch;
    await refreshEntry(entry);
    const projection = await projectionEntry(entry);
    if (closed || entry.closed || !entry.enabled || entry.epoch !== epoch) return {};
    if (!projection.complete || projection.status !== 'current') { entry.contextStatus = projection.status === 'stale' ? 'stale' : 'unknown'; return {}; }
    if (resolveContextRequest) {
      const project = projects.find(value => value.key === entry.projectKey);
      const session = context?.session;
      const position = Number.isSafeInteger(session?.turn) && session.turn >= 1 && Number.isSafeInteger(session?.step) && session.step >= 0
        ? { turn: session.turn, step: session.step } : null;
      if (!project || !position || typeof hostAccess?.getProjectConnection !== 'function') { entry.contextStatus = 'unknown'; return {}; }
      const signal = context?.signal;
      try {
        const connection = await hostAccess.getProjectConnection(project.key);
        if (typeof connection?.contextRender !== 'function' || typeof connection?.query !== 'function') throw new Error('Kernel context connection unavailable');
        const request = await resolveContextRequest({ project, session, position, signal, observer: projection });
        if (!request || typeof request !== 'object' || Array.isArray(request) || request.task_ref?.project_id !== project.projectId ||
            (request.attempt_ref && request.attempt_ref.project_id !== project.projectId) ||
            (request.mandatory_refs !== undefined && (!Array.isArray(request.mandatory_refs) || request.mandatory_refs.some(ref => ref?.project_id !== project.projectId)))) {
          throw new Error('trusted task/ref resolution did not match the configured project');
        }
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (signal?.aborted) throw new Error('context render cancelled');
          const result = await connection.contextRender(request);
          const note = formatKernelContext(result?.data, project.projectId);
          const current = await verifyKernelContextCurrent(connection, result.data, project.projectId);
          if (signal?.aborted) throw new Error('context verification cancelled');
          if (current === true) {
            if (closed || entry.closed || !entry.enabled || entry.epoch !== epoch || projection.sourceWatermark !== String(entry.session.lastSeq)) { entry.contextStatus = 'stale'; return {}; }
            entry.contextStatus = 'current';
            return { additionalContext: note };
          }
          if (current !== false || attempt === 1) throw new Error('Kernel context currentness remains unknown');
        }
      } catch {
        entry.contextStatus = 'unknown';
        return {};
      }
      entry.contextStatus = 'stale';
      return {};
    }
    let selection;
    try { selection = await selectContext({ sessionKey: entry.key, projectKey: entry.projectKey, observer: projection, payload }); }
    catch { entry.contextStatus = 'unknown'; return {}; }
    if (closed || entry.closed || !entry.enabled || entry.epoch !== epoch || context?.signal?.aborted) return {};
    if (projection.sourceWatermark !== String(entry.session.lastSeq)) { entry.contextStatus = 'stale'; return {}; }
    entry.contextStatus = selection?.status ?? 'unknown';
    if (selection?.injectable !== true || typeof selection.text !== 'string' || !selection.text || Buffer.byteLength(selection.text) > 32768) return {};
    return { additionalContext: selection.text };
  };
  const base = createWorkbenchPlugin({ ...workbench, projects, conversationGatesConfigured: false, hostHooks,
    readLifecycle: (selected, _invocation, options) => lifecycleStore.read(selected.key, options),
    catalog: async ({ projectKeys } = {}) => ({ sidecar: {
      instanceId, revision, contextDefaultEnabled: false, hookCounts: { ...hookCounts },
      sources: await Promise.all([...entries.values()].filter(entry => !projectKeys || projectKeys.has(entry.projectKey)).map(async entry => ({
        sessionKey: entry.key, projectKey: entry.projectKey, contextEnabled: entry.enabled,
        contextStatus: entry.contextStatus, observer: (({ events, ...state }) => state)(await projectionEntry(entry)),
      }))),
    } }),
  });
  return {
    plugin: { inject: ['extension'], async apply(ctx) {
      const dispose = await base.apply(ctx);
      const cleanup = async () => { await dispose(); await close(); };
      ctx.effect(() => cleanup);
      return cleanup;
    } },
    async attachSession(session, projectKey) {
      if (closed || entries.has(session?.key) || !projects.some(project => project.key === projectKey) ||
          typeof session?.d?.log?.observeCommitted !== 'function') throw new Error('unique live trusted session and project binding required');
      const source = createHannesLedgerSource({ instanceId, revision, sessionKey: session.key, session });
      const observer = createHannesObserver({ projectKey, source, lifecycleStore, checkpointStore });
      const entry = { key: session.key, session, projectKey, observer, enabled: false, epoch: 0, closed: false, contextStatus: 'disabled', state: null, off: () => {} };
      entries.set(session.key, entry);
      entry.off = session.d.log.observeCommitted('*', () => {
        // Advisory notifications cannot reject a committed native operation.
        refreshEntry(entry).catch(error => { entry.state = { ...entry.state, status: 'unknown', reason: String(error.message) }; });
      });
      return refreshEntry(entry);
    },
    setContextEnabled(key, enabled) {
      if (typeof enabled !== 'boolean') throw new TypeError('explicit boolean required');
      const entry = entryFor(key);
      entry.enabled = enabled; entry.epoch++; entry.contextStatus = enabled ? 'pending' : 'disabled';
    },
    refresh(key) { return refreshEntry(entryFor(key)); },
    projection(key) { return projectionEntry(entryFor(key)); },
    close,
  };
}
