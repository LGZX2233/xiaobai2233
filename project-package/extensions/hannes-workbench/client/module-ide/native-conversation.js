const unknownMessage = '发送结果待核对。草稿已保留，请刷新会话确认。';
const pageOperations = new Map();
export const NATIVE_REPLY_LIMIT = 12000;

export function nativeReplyQuote(message) {
  const text = typeof message?.text === 'string' ? message.text.trim() : '';
  if (!text || !['user', 'assistant'].includes(message.role)) return '';
  const excerpt = text.length > 400 ? text.slice(0, 400).trimEnd() + '…' : text;
  return [`> 引用 · ${message.role === 'user' ? '你' : '助手'}`, ...excerpt.split(/\r?\n/).map(line => '> ' + line)].join('\n');
}

export function nativeReplyText(draft, quote) {
  return draft.trim() ? (quote ? quote + '\n\n' + draft : draft) : '';
}

function nativeFailure(error) {
  if (error?.status === 401) return 'unauthenticated';
  if (error?.status === 403) return 'denied';
  if (error?.status === 404) return 'missing';
  if (error?.status) return 'error';
  switch (error?.code) {
    case 'UNAUTHORIZED': return 'unauthenticated';
    case 'FORBIDDEN':
    case 'PERMISSION_DENIED': return 'denied';
    case 'NOT_FOUND':
    case 'NATIVE_SESSION_UNAVAILABLE': return 'missing';
    case 'NATIVE_SESSION_FORBIDDEN': return 'read-only';
    case 'NATIVE_ALREADY_OPEN': return 'already-open';
    case 'HOST_SESSION_CHANGED': return 'scope-changed';
    default: return 'error';
  }
}

const activityKinds = new Set(['tool', 'summary', 'plan', 'decision']);
const activityStatuses = new Set(['planned', 'running', 'completed', 'failed', 'waiting', 'cancelled', 'denied', 'unknown']);

function publicModels(models) {
  const choices = new Map();
  for (const item of Array.isArray(models) ? models : []) {
    if (typeof item?.id !== 'string' || !item.id.trim() || typeof item.label !== 'string' || !item.label.trim()) continue;
    const choice = { id: item.id, label: item.label };
    if (typeof item.provider === 'string' && item.provider.trim()) choice.provider = item.provider;
    if (!choices.has(item.id)) choices.set(item.id, choice);
  }
  return [...choices.values()];
}

function publicHistory(messages) {
  const rows = new Map();
  for (const message of messages) {
    if (typeof message?.id !== 'string' || !message.id) continue;
    const { id, role, text, requestId } = message;
    if (role === 'activity') {
      if (!Array.isArray(message.activity)) continue;
      const items = new Map();
      for (const item of message.activity) {
        if (typeof item?.id !== 'string' || !item.id || !activityKinds.has(item.kind)) continue;
        const visible = { id: item.id, kind: item.kind, status: activityStatuses.has(item.status) ? item.status : 'unknown' };
        for (const key of ['name', 'input', 'result', 'text']) {
          if (typeof item[key] === 'string' && item[key]) visible[key] = item[key];
        }
        if (item.preview === true) visible.preview = true;
        if (visible.status === 'waiting' && ['answer', 'plan-review'].includes(item.waitingFor)) visible.waitingFor = item.waitingFor;
        items.set(item.id, visible);
      }
      if (items.size) rows.set(id, { id, role, text: '', activity: [...items.values()] });
    } else if (['user', 'assistant', 'tool', 'system'].includes(role) && typeof text === 'string') {
      rows.set(id, { id, role, text, requestId: typeof requestId === 'string' ? requestId : undefined,
        ...(role === 'assistant' && message.complete === false ? { complete: false } : {}) });
    }
  }
  return [...rows.values()];
}

// One native transcript subscription belongs to the currently visible dock.
// In-flight sends are tracked by session independently of view navigation.
export function createNativeConversation(api, { render, isCurrent }) {
  let active;
  const localOperations = new Map();
  const sendErrors = new Map();

  const current = entry => active === entry && isCurrent(entry.target);
  const refreshView = (entry, follow = false) => { if (current(entry)) render(follow); };
  const notify = (operation, syncDraft, refreshHistory) => {
    for (const listener of [...operation.listeners]) listener(syncDraft, refreshHistory);
  };
  const prune = ({ operations, operation, target }) => {
    if (!operation.sending && !operation.switchingModel && !operation.compacting && !operation.uncertain && !operation.listeners.size) {
      operations.delete(target.sessionKey);
    }
  };

  function stop() {
    const entry = active;
    active = undefined;
    if (entry) {
      entry.operation.listeners.delete(entry.onOperation);
      prune(entry);
    }
    try { entry?.unsubscribe?.(); } catch { /* The detached callback is ignored. */ }
    clearInterval(entry?.poll);
  }

  async function read(entry = active, older = false) {
    if (!entry || !current(entry)) return;
    if (entry.reading) {
      if (!older) entry.refreshAgain = true;
      return;
    }
    entry.reading = true;
    const { sessionId } = entry.target;
    const { operation } = entry;
    const revision = operation.controlRevision;
    try {
      const snapshot = older ? await api.loadOlder(sessionId) : await api.read(sessionId);
      if (!current(entry) || revision !== operation.controlRevision) return;
      if (snapshot?.sessionId !== sessionId || !Array.isArray(snapshot.messages)) throw new Error('Invalid native history');
      const messages = publicHistory(snapshot.messages);
      const pending = operation.uncertain;
      let confirmed = false;
      if (pending?.requestId && messages.some(message => message.role === 'user' && message.requestId === pending.requestId)) {
        pending.clearDraft();
        operation.uncertain = null;
        confirmed = true;
      }
      const model = { status: 'ready', messages, running: snapshot.running === true,
        model: typeof snapshot.model === 'string' ? snapshot.model : null,
        models: publicModels(snapshot.models),
        canSetModel: Boolean(snapshot.canSetModel && typeof api.setModel === 'function'),
        canCompact: Boolean(snapshot.canCompact && typeof api.compact === 'function'),
        historyComplete: snapshot.hasMore === false,
        hasMore: snapshot.hasMore === true && typeof api.loadOlder === 'function',
        writable: snapshot.canSend !== false && snapshot.writable !== false, pendingRequestId: snapshot.pendingRequestId,
        canMount: snapshot.canMount };
      const signature = JSON.stringify(model);
      if (signature !== entry.signature || confirmed) {
        entry.model = model;
        entry.signature = signature;
        if (confirmed) notify(operation, true, false);
        else refreshView(entry, !older);
      }
    } catch (error) {
      if (!current(entry) || revision !== operation.controlRevision) return;
      const status = nativeFailure(error);
      if (entry.model.status !== status) {
        entry.model = { status, messages: [] };
        entry.signature = null;
        refreshView(entry);
      }
    } finally {
      entry.reading = false;
      if (current(entry) && entry.refreshAgain) {
        entry.refreshAgain = false;
        void read(entry);
      }
    }
  }

  function activate(target) {
    if (active && target?.key === active.target.key) return;
    stop();
    if (!target) return;
    if (sendErrors.get(target.key)?.readOnly) sendErrors.delete(target.key);
    const operations = target.retain ? pageOperations : localOperations;
    const operation = operations.get(target.sessionKey) ?? {
      sending: false, uncertain: null, switchingModel: false, compacting: false, controlRevision: 0, listeners: new Set(),
    };
    operations.set(target.sessionKey, operation);
    const entry = active = { target, operation, operations, model: { status: 'loading', messages: [] } };
    entry.onOperation = (syncDraft, refreshHistory) => {
      if (current(entry)) render(false, syncDraft);
      if (refreshHistory) void read(entry);
    };
    operation.listeners.add(entry.onOperation);
    queueMicrotask(() => {
      if (!current(entry)) return;
      const refresh = () => { void read(entry); };
      try {
        const unsubscribe = api.subscribe?.(target.sessionId, refresh);
        if (typeof unsubscribe === 'function') entry.unsubscribe = unsubscribe;
      } catch { /* History remains readable when the subscription is unavailable. */ }
      if (!entry.unsubscribe) {
        entry.poll = setInterval(refresh, 3000);
        entry.poll.unref?.();
      }
      refresh();
    });
  }

  function model(target) {
    if (!target || target.key !== active?.target.key) return null;
    const { operation } = active;
    const blocked = Boolean(operation.uncertain || active.model.pendingRequestId);
    const error = sendErrors.get(target.key);
    return {
      model: null, models: [], canSetModel: false, canCompact: false,
      ...active.model,
      canSend: active.model.status === 'ready' && active.model.writable && typeof api.send === 'function' && !error?.readOnly,
      sending: operation.sending,
      switchingModel: operation.switchingModel,
      compacting: operation.compacting,
      blocked,
      sendError: blocked ? unknownMessage : active.controlError?.message ?? error?.message,
    };
  }

  async function send(target, text, clearDraft, onStart, onRequest) {
    const entry = active;
    const view = model(target);
    if (!entry || !current(entry) || !view?.canSend || view.sending || view.blocked ||
        !text.trim() || text.length > NATIVE_REPLY_LIMIT) return;
    const { sessionId, key } = target;
    const { operation } = entry;
    operation.sending = true;
    sendErrors.delete(key);
    entry.controlError = null;
    onStart?.();
    notify(operation, false, false);
    let accepted = false;
    let uncertain = false;
    try {
      const receipt = await api.send(sessionId, text, onRequest);
      if (receipt?.sessionId !== sessionId || receipt?.accepted !== true) {
        throw Object.assign(new Error('Unconfirmed native send'), { outcome: 'unknown' });
      }
      clearDraft();
      accepted = true;
    } catch (error) {
      if (error?.outcome === 'unknown' || error?.code === 'NATIVE_SEND_OUTCOME_UNKNOWN') {
        operation.uncertain = { requestId: error.requestId, clearDraft };
        uncertain = true;
      } else {
        const failure = nativeFailure(error);
        const readOnly = ['unauthenticated', 'denied', 'read-only', 'missing'].includes(failure) || error?.code === 'NATIVE_SEND_UNAVAILABLE';
        const message = failure === 'unauthenticated' ? '宿主会话需要重新认证。草稿已保留。' :
          failure === 'missing' ? '宿主暂时无法提供这段原生记录。草稿已保留。' :
          readOnly ? '当前会话无回复权限。草稿已保留。' : '发送失败。草稿已保留，可重试。';
        sendErrors.set(key, { readOnly, message });
      }
      return { accepted, uncertain, notAttempted: error?.notAttempted === true, requestId: error?.requestId };
    } finally {
      operation.sending = false;
      notify(operation, accepted, true);
      prune(entry);
    }
    return { accepted, uncertain };
  }

  async function runControl(target, action, modelId) {
    const entry = active;
    const view = model(target);
    if (!entry || !current(entry) || !view) return false;
    const switching = action === 'setModel';
    const busy = switching ? 'switchingModel' : 'compacting';
    if (view[busy]) return false;
    if (switching) {
      if (!view.canSetModel || view.model === modelId || !view.models.some(choice => choice.id === modelId)) return false;
    } else if (!view.canCompact || !view.canSend || view.sending || view.blocked || view.running) return false;

    const { operation } = entry;
    const { sessionId } = target;
    operation[busy] = true;
    entry.controlError = null;
    notify(operation, false, false);
    try {
      const receipt = switching ? await api.setModel(sessionId, modelId) : await api.compact(sessionId);
      if (receipt?.accepted !== true || receipt.sessionId !== sessionId || (switching && receipt.model !== modelId)) {
        throw new Error(switching ? '宿主未确认模型切换，请核对当前模型。' : '宿主未确认压缩结果，请核对对话。');
      }
      return current(entry);
    } catch (error) {
      if (current(entry)) entry.controlError = { code: error?.code, message: error?.message ||
        (switching ? '模型切换失败。' : '对话压缩失败。') };
      return false;
    } finally {
      operation[busy] = false;
      operation.controlRevision += 1;
      notify(operation, false, true);
      prune(entry);
    }
  }

  return { activate, stop, model, send,
    setModel: (target, modelId) => runControl(target, 'setModel', modelId),
    compact: target => runControl(target, 'compact'),
    refresh: () => read(), loadOlder: () => {
    if (active?.model.hasMore) return read(active, true);
  } };
}

export function createEmbeddedConversation(mount, { render, isCurrent }) {
  let active;
  let failure;

  const current = entry => active === entry && !entry.controller.signal.aborted && entry.slot.isConnected && isCurrent(entry.target);

  function stop() {
    const entry = active;
    active = null;
    entry?.controller.abort();
    entry?.dispose?.();
  }

  function unavailable(entry, error) {
    if (!current(entry)) return;
    entry.status = nativeFailure(error);
    failure = { target: entry.target, status: entry.status };
    entry.controller.abort();
    entry.dispose?.();
    entry.dispose = null;
    render();
  }

  function sync(slot, target) {
    if (slot && slot === active?.slot && target?.sessionKey === active.target.sessionKey) return;
    stop();
    if (!slot || !target || slot.dataset.nativeEmbedKey !== target.sessionKey) return;
    const entry = active = { slot, target, controller: new AbortController(), status: 'loading' };
    void Promise.resolve().then(async () => {
      if (!current(entry)) return;
      try {
        const dispose = await mount(target.sessionId, slot, { signal: entry.controller.signal,
          onUnavailable: error => unavailable(entry, error) });
        if (typeof dispose !== 'function') throw new Error('Missing host conversation disposal');
        if (!current(entry)) {
          dispose();
          return;
        }
        entry.dispose = dispose;
        entry.status = 'ready';
      } catch (error) {
        unavailable(entry, error);
        return;
      }
      render();
    });
  }

  function retry(target = active?.target) {
    if (!target || failure?.target.sessionKey !== target.sessionKey) return;
    failure = undefined;
    if (active?.target.sessionKey === target.sessionKey) {
      const { slot } = active;
      stop();
      sync(slot, target);
    }
    render();
  }

  return { stop, sync, retry,
    status: target => {
      if (target && failure?.target.sessionKey === target.sessionKey) return failure.status;
      return target && active?.target.sessionKey === target.sessionKey ? active.status : 'loading';
    } };
}

// Keep the in-place editor connected across updates to the surrounding view.
// Disconnecting a textarea ends composition. The host owns its slotted editor.
export function replaceWorkbenchMarkup(shell, markup) {
  const slot = shell.querySelector('slot[data-native-embed-key]');
  const key = slot ? 'nativeEmbedKey' : 'nativeEditorKey';
  const selector = slot ? 'slot[data-native-embed-key]' : 'textarea[data-native-editor-key]';
  const held = slot ?? shell.querySelector(selector);
  if (!held) {
    shell.innerHTML = markup;
    return;
  }
  const template = shell.ownerDocument.createElement('template');
  template.innerHTML = markup;
  const incoming = template.content.querySelector(selector);
  const path = (node, root) => {
    const result = [];
    for (let cursor = node; cursor !== root; cursor = cursor.parentNode) result.unshift(cursor);
    return result;
  };
  const retained = path(held, shell);
  const desired = incoming ? path(incoming, template.content) : [];
  if (!held.dataset[key] || held.dataset[key] !== incoming?.dataset[key] || retained.length !== desired.length ||
      retained.some((element, index) => element.tagName !== desired[index].tagName)) {
    shell.replaceChildren(template.content);
    return;
  }
  for (const [index, element] of retained.entries()) {
    const replacement = desired[index];
    const parent = element.parentNode;
    const nextSiblings = [...replacement.parentNode.childNodes];
    for (const child of [...parent.childNodes]) if (child !== element) child.remove();
    for (const sibling of nextSiblings.slice(0, nextSiblings.indexOf(replacement))) parent.insertBefore(sibling, element);
    for (const sibling of nextSiblings.slice(nextSiblings.indexOf(replacement) + 1)) parent.append(sibling);

    for (const { name } of [...element.attributes]) {
      if (element !== held || name !== 'name') {
        if (!replacement.hasAttribute(name)) element.removeAttribute(name);
      }
    }
    for (const { name, value } of [...replacement.attributes]) element.setAttribute(name, value);
  }
  if (slot) slot.replaceChildren(...incoming.childNodes);
}

export function fromEmbeddedConversation(event) {
  return !event.target?.closest?.('slot[data-native-embed]') &&
    event.composedPath?.().some(node => node.matches?.('slot[data-native-embed]'));
}
