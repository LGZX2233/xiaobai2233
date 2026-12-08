const pageSize = 100;
const validIndex = value => Number.isSafeInteger(value) && value >= 0;
const validGeneration = value => validIndex(value) && value > 0;
const validCursor = value => typeof value === 'string' && value.length > 0 && value.length <= 2048;
const sameScope = (a, b) => a?.projectKey === b?.projectKey && a?.projectId === b?.projectId && a?.storeId === b?.storeId;
const incompatible = () => new Error('对话历史与当前选择不一致。');

const toolStates = new Map([
  ['planned', 'planned'], ['awaiting_approval', 'waiting'], ['running', 'running'],
  ['completed', 'completed'], ['failed', 'failed'], ['cancelled', 'cancelled'],
]);
const approvalVerdicts = new Map([
  ['allowed-once', ['completed', '本次允许']], ['allowed-session', ['completed', '本会话允许']],
  ['allowed-permanent', ['completed', '始终允许']], ['rejected', ['denied', '已拒绝']],
  ['cancelled', ['cancelled', '已取消']], ['unavailable', ['failed', '无法取得确认']],
]);

// Use only fields from the public Web UINode projection. The host generates
// the bounded tool previews; arbitrary slot payloads and assistant.thinking
// are outside the activity display contract.
function publicActivity(node) {
  if (node.kind === 'tool' && typeof node.name === 'string' && node.name) {
    return { id: node.id, kind: 'tool', name: node.name, status: toolStates.get(node.status) ?? 'unknown',
      ...(typeof node.summary === 'string' && node.summary !== node.name && { text: node.summary }),
      ...((typeof node.argsPreview === 'string' || typeof node.resultPreview === 'string') && { preview: true }),
      ...(typeof node.argsPreview === 'string' && { input: node.argsPreview }),
      ...(typeof node.resultPreview === 'string' && { result: node.resultPreview }) };
  }
  if (node.kind !== 'approval' || typeof node.summary !== 'string') return null;
  const approval = { id: node.id, kind: 'decision', name: '操作确认', text: node.summary };
  if (node.state === 'pending') return { ...approval, status: 'waiting' };
  if (node.state === 'expired') return { ...approval, status: 'failed', result: '确认已过期' };
  if (node.state !== 'decided') return { ...approval, status: 'unknown' };
  const verdict = node.decision?.verdict;
  const [status, label] = approvalVerdicts.get(verdict) ?? ['unknown', typeof verdict === 'string' ? verdict : ''];
  const reason = node.decision?.reason;
  return { ...approval, status, result: [label, typeof reason === 'string' && reason].filter(Boolean).join(' · ') };
}

function projectNodes(nodes, turns) {
  if (!Array.isArray(nodes)) throw incompatible();
  const turnOf = new Map();
  for (const turn of turns ?? []) {
    if (typeof turn?.id !== 'string' || !turn.id || !Array.isArray(turn.nodeIds)) throw incompatible();
    for (const id of turn.nodeIds) {
      // Ambiguous nodes can stand at their own location in the timeline.
      if (!turnOf.has(id)) turnOf.set(id, turn.id);
      else if (turnOf.get(id) !== turn.id) turnOf.set(id, null);
    }
  }
  const seen = new Set();
  return nodes.map(node => {
    if (typeof node?.id !== 'string' || !node.id || seen.has(node.id)) throw incompatible();
    seen.add(node.id);
    const record = { id: node.id };
    if (node.kind === 'assistant' && typeof node.text === 'string' && node.text.trim()) {
      record.message = { id: node.id, role: node.kind, text: node.text };
    } else if (node.kind === 'user' && Array.isArray(node.content)) {
      const text = node.content.map(part => part?.type === 'text' ? part.text : '〔附件〕').join('\n');
      record.message = { id: node.id, role: node.kind, text };
    } else {
      record.activity = publicActivity(node);
      if (record.activity) record.turnId = turnOf.get(node.id);
    }
    return record;
  });
}

function historyMessages(nodes) {
  const messages = [];
  const byTurn = new Map();
  for (const node of nodes) {
    if (node.message) messages.push(node.message);
    if (!node.activity) continue;
    let group = node.turnId && byTurn.get(node.turnId);
    if (!group) {
      const id = node.turnId ? 'hannes-activity:turn:' + node.turnId : 'hannes-activity:node:' + node.id;
      group = { id, role: 'activity', text: '', activity: [] };
      if (node.turnId) byTurn.set(node.turnId, group);
      messages.push(group);
    }
    group.activity.push(node.activity);
  }
  return messages;
}

function historyCoordinates(history) {
  return validIndex(history?.startIndex) && validIndex(history.totalNodes) &&
    history.hasEarlier === (history.startIndex > 0) &&
    (history.hasEarlier ? validCursor(history.cursor) : history.cursor === undefined);
}

function openingWindow(result, sessionId, previous) {
  const { timeline, history } = result ?? {};
  if (timeline?.sessionId !== sessionId || !validGeneration(timeline.generation) || !validIndex(timeline.upto)
    || !historyCoordinates(history)) throw incompatible();
  const nodes = projectNodes(timeline.nodes, timeline.turns);
  if (nodes.length > pageSize || history.startIndex + nodes.length !== history.totalNodes) throw incompatible();
  const tail = { generation: timeline.generation, upto: timeline.upto, nodes,
    history: { ...history, cut: timeline.upto } };
  if (!previous) return tail;
  if (previous.generation > tail.generation || (previous.generation === tail.generation && previous.upto > tail.upto)) {
    throw incompatible();
  }
  const start = history.startIndex - previous.history.startIndex;
  const overlap = previous.nodes.length - start;
  if (previous.generation !== tail.generation || start <= 0 || overlap <= 0 || overlap > nodes.length
    || !previous.nodes.slice(start).every((node, i) => node.id === nodes[i].id)) return tail;
  // The opening covers the same suffix. Retain the earlier prefix and its
  // original cursor, which still addresses an immutable ledger cut.
  const prefix = previous.nodes.slice(0, start);
  // A tool or approval can change in place after it has left the visible
  // tail. Its old snapshot cannot establish its current status. Let the new
  // cut's cursor retrieve that page again.
  if (previous.upto !== tail.upto && prefix.some(node =>
    node.activity && ['planned', 'waiting', 'running', 'unknown'].includes(node.activity.status))) return tail;
  const prefixIds = new Set(prefix.map(node => node.id));
  if (nodes.some(node => prefixIds.has(node.id))) return tail;
  return { ...tail, nodes: [...prefix, ...nodes], history: previous.history };
}

function prependHistory(page, sessionId, window) {
  const { generation, history } = window;
  if (page?.sessionId !== sessionId || page.generation !== generation || page.cut !== history.cut ||
    !historyCoordinates(page) || page.totalNodes !== history.totalNodes || page.startIndex >= history.startIndex ||
    page.cursor === history.cursor) throw incompatible();
  const nodes = projectNodes(page.nodes, page.turns);
  if (nodes.length > pageSize || page.startIndex + nodes.length !== history.startIndex) throw incompatible();
  const existing = new Set(window.nodes.map(node => node.id));
  if (nodes.some(node => existing.has(node.id))) throw incompatible();
  return { ...window, nodes: [...nodes, ...window.nodes], history: {
    cut: page.cut, startIndex: page.startIndex, totalNodes: page.totalNodes, hasEarlier: page.hasEarlier, cursor: page.cursor,
  } };
}

// Use a session handle from the host's authenticated browser SDK. Selecting a
// conversation in the panel must not switch the host's active composer.
export function hannesConversation(ctx, getScope) {
  const sdk = ctx.agnes;
  const watchers = new Map();
  const windows = new Map();
  const requests = new Map();
  const active = () => ctx.session?.getSnapshot?.() ?? ctx.session?.sessionId;

  function selection(sessionId) {
    const scope = { ...getScope() };
    const owner = active();
    const watch = watchers.get(sessionId);
    return { scope, owner, watch, current: () => owner === active() && watch === watchers.get(sessionId) && sameScope(scope, getScope()) };
  }

  async function resolve(sessionId, pick = selection(sessionId)) {
    const { owner, scope, current } = pick;
    if (!scope?.projectKey || !scope.projectId || !sessionId || !owner) throw new Error('请先选择已接入项目的对话。');
    const reply = await sdk.services.call('kernel.workbench.workspace', { project_key: scope.projectKey });
    const data = reply?.status === 'available' ? reply.data : null;
    const bound = data?.projectContinuity?.works?.some(work => work.boundSessions?.some(item => item.sessionId === sessionId));
    const verified = data?.conversations?.some(item => item.id === sessionId && item.bindingCoverage === 'verified');
    if (!current()) throw incompatible();
    if (!data) throw new Error('暂时无法核对项目会话。');
    if (data.projectId !== scope.projectId || (scope.storeId && data.storeId !== scope.storeId) || !(bound || verified)) {
      windows.delete(sessionId);
      throw Object.assign(new Error('当前项目没有可供操作的这条会话。'), { code: 'NATIVE_SESSION_FORBIDDEN' });
    }
    const handle = sdk.sessions?.get(sessionId) ?? await sdk.session.load(sessionId);
    if (!current() || handle?.id !== sessionId) throw new Error('项目或会话已切换，请重新选择。');
    return { handle, current };
  }

  function check(sessionId, handle, current, generation) {
    const cached = sdk.sessions?.get(sessionId);
    if (!current() || (cached && cached !== handle) || handle.closed ||
      (validGeneration(generation) && handle.generation > generation)) throw incompatible();
  }

  async function readHistory(sessionId, older) {
    const pick = selection(sessionId);
    const { owner, scope, watch } = pick;
    const flight = {};
    requests.set(sessionId, flight);
    const current = () => pick.current() && requests.get(sessionId) === flight;
    try {
      const { handle } = await resolve(sessionId, { ...pick, current });
      check(sessionId, handle, current);
      if (watch && watch.handle !== handle) {
        watch.handle?.listeners?.delete(watch.notify);
        handle.listeners?.add(watch.notify);
        watch.handle = handle;
      }
      const saved = windows.get(sessionId);
      const matches = saved?.handle === handle && saved.owner === owner && saved.watch === watch &&
        sameScope(saved.scope, scope);
      const previous = matches ? saved.window : undefined;
      let window;
      let legacy = matches && saved.legacy;
      if (!legacy && typeof handle.projectUIOpening === 'function' && typeof handle.projectUIHistory === 'function') {
        try {
          if (older && previous) {
            check(sessionId, handle, current, previous.generation);
            window = previous.history.cursor
              ? prependHistory(await handle.projectUIHistory(previous.history.cursor, { limit: pageSize }), sessionId, previous)
              : previous;
          } else {
            window = openingWindow(await handle.projectUIOpening({ surface: 'web', maxNodes: pageSize }), sessionId, previous);
          }
        } catch (error) {
          if ((error?.code !== -32601 && error?.kind !== 'unsupported') || typeof handle.projectUI !== 'function') throw error;
          legacy = true;
        }
      } else legacy = true;
      if (legacy) {
        check(sessionId, handle, current);
        const timeline = await handle.projectUI();
        if (timeline?.sessionId !== sessionId) throw incompatible();
        window = { nodes: projectNodes(timeline.nodes, timeline.turns), generation: timeline.generation };
      }
      check(sessionId, handle, current, window.generation);
      windows.set(sessionId, { owner, scope, watch, handle, window, legacy });
      return { sessionId, messages: historyMessages(window.nodes),
        hasMore: Boolean(window.history?.cursor), canSend: typeof handle.prompt === 'function' };
    } finally {
      if (requests.get(sessionId) === flight) requests.delete(sessionId);
    }
  }

  return {
    async verify(sessionId) {
      const { handle, current } = await resolve(sessionId);
      check(sessionId, handle, current);
      return typeof handle.prompt === 'function';
    },
    read: sessionId => readHistory(sessionId, false),
    loadOlder: sessionId => readHistory(sessionId, true),
    async send(sessionId, text) {
      let handle;
      try {
        if (typeof text !== 'string' || !text.trim()) throw new Error('请先输入回复。');
        const binding = await resolve(sessionId);
        if (!binding.current()) throw new Error('当前项目已切换。');
        handle = binding.handle;
      } catch (error) { throw Object.assign(error, { notAttempted: true }); }
      try {
        const turn = await handle.prompt(text);
        if (!turn?.stopReason || !Number.isSafeInteger(turn.lastSeq)) throw new Error('缺少宿主回合回执。');
        return { sessionId, accepted: true, lastSeq: turn.lastSeq, reason: turn.reason };
      } catch (cause) {
        throw Object.assign(new Error('回复结果待核对，请先查看该会话的历史。', { cause }), { outcome: 'unknown' });
      }
    },
    subscribe(sessionId, refresh) {
      let timer;
      const watch = { handle: null, notify: () => {
        if (timer !== undefined) return;
        timer = setTimeout(() => { timer = undefined; refresh(); }, 180);
      } };
      watchers.set(sessionId, watch);
      return () => {
        clearTimeout(timer);
        watch.handle?.listeners?.delete(watch.notify);
        if (watchers.get(sessionId) === watch) {
          watchers.delete(sessionId);
          windows.delete(sessionId);
        }
      };
    },
  };
}
