import { escape } from './format.js';

const deniedSession = '当前会话无权新建模块对话。请切换回原会话，并确认模块成员资格仍有效。';
const pendingSession = '新对话暂未确认。已保留名称和用途，可重新打开本窗口核对原建会记录。';
const isDenied = error => [401, 403].includes(error?.status) ||
  ['HOST_SESSION_CHANGED', 'FORBIDDEN', 'PERMISSION_DENIED', 'MEMBER_TERM_ENDED'].includes(error?.code);

export function hasModuleSessionHost({data, ctx}, module) {
  return Boolean(module?.ref && ctx.host?.createConversation && ctx.run && ctx.readDirectory && ctx.dialog && data.scope());
}

export function canAttachModuleSession(ui, module) {
  return Boolean(module?.ref && !module.archived && ui.ctx.run && ui.ctx.readDirectory && ui.data.scope() &&
    ui.capability('prepare-module-conversation') && ui.ctx.isWriteScopeCurrent?.() !== false);
}

export async function attachModuleSession(ui, id, { sessionId, displayTitle }, isCurrent) {
  const { data, ctx, personal } = ui;
  const module = data.moduleOf(id);
  if (!canAttachModuleSession(ui, module)) throw new Error('当前连接未开放模块对话接入。');
  const { projectId, storeId } = data.scope();
  const live = () => isCurrent() && data.scope()?.projectId === projectId && data.scope()?.storeId === storeId &&
    ctx.isWriteScopeCurrent?.() !== false && !data.readState().stale;
  if (!live()) return false;
  const pending = personal.get().moduleIntents ??= new Map();
  let intent = pending.get(id);
  if (intent && intent.sessionId !== sessionId) throw new Error('请先核对本模块上次接入或建会。');
  if (intent?.busy) return false;
  if (!intent) {
    intent = { id: globalThis.crypto.randomUUID(), sessionId, moduleRef: module.ref,
      name: Array.from(displayTitle || '原生对话').slice(0, 120).join(''), purpose: '从项目对话接入模块' };
    pending.set(id, intent);
  }
  intent.busy = true;
  const { moduleRef, id: clientIntentId } = intent;
  const fields = { moduleRef, clientIntentId };
  const write = (action, input) => {
    if (!live()) throw new Error(deniedSession);
    return ctx.run({ action, key: `${action}-${clientIntentId}`, projectId, storeId, input });
  };
  const read = async () => {
    const result = await ctx.readDirectory({ kind: 'module-conversation-intent', moduleId: id, clientIntentId });
    if (!live() || result?.projectId !== projectId || result.storeId !== storeId || result.moduleId !== id ||
        result.clientIntentId !== clientIntentId) throw new Error('会话意图归属无法核对。');
    return result.items?.[0];
  };
  try {
    if (!intent.prepared) {
      await write('prepare-module-conversation', { ...fields, name: intent.name, purpose: intent.purpose });
      intent.prepared = true;
    }
    let row = await read();
    if (row?.phase === 'reserved') {
      await write('link-module-conversation', { ...fields, expectedIntentRef: row.ref, sessionId });
      row = await read();
    }
    if (row?.phase !== 'bound' || row.sessionId !== sessionId) throw new Error('原生对话接入结果待核对，请重新选择同一会话。');
    pending.delete(id);
    data.invalidate();
    await ctx.refresh?.();
    return data.scope()?.projectId === projectId && data.scope()?.storeId === storeId;
  } catch (error) {
    if (!intent.prepared && [400, 403, 409, 422].includes(error?.status)) pending.delete(id);
    throw error;
  } finally { intent.busy = false; }
}

// Keep a single reservation across retries. A dispatched intent can only be
// reconciled against the original native ID supplied by the authenticated host.
export function openModuleSessionDialog(ui, id, { onBound } = {}) {
  const { data, ctx, personal } = ui;
  const module = data.moduleOf(id);
  if (!hasModuleSessionHost(ui, module)) {
    ctx.toast?.('当前环境暂无法新建模块对话。'); return;
  }
  const { projectId, storeId } = data.scope();
  const pending = personal.get().moduleIntents ??= new Map();
  let intent = pending.get(id);
  if (intent?.sessionId) { ctx.toast?.('请先在接入列表选择上次的原生对话以核对绑定。'); return; }
  if (ctx.isWriteScopeCurrent?.() === false) { ctx.toast?.(deniedSession); return; }
  const capacity = data.moduleConversationCapacity?.(id);
  if (!intent && capacity?.reached) { ctx.toast?.(`已达 ${capacity.limit} 条独立对话上限。`); return; }
  const live = () => data.scope()?.projectId === projectId && data.scope()?.storeId === storeId && ctx.isWriteScopeCurrent?.() !== false;
  const lookup = async () => {
    const result = await ctx.readDirectory({kind:'module-conversation-intent',moduleId:id,clientIntentId:intent.id});
    if (!live() || result?.projectId !== projectId || result.storeId !== storeId || result.moduleId !== id || result.clientIntentId !== intent.id) throw new Error('会话意图归属无法核对。');
    return result.items?.[0];
  };
  async function requestHost(input) {
    if (!live()) throw Object.assign(new Error(deniedSession), { code: 'HOST_SESSION_CHANGED' });
    try { await ctx.host.createConversation(input); }
    catch (problem) {
      if (isDenied(problem)) throw problem;
      throw new Error(pendingSession, { cause: problem });
    }
  }
  ctx.dialog?.(intent ? '核对上次建会' : '新建模块会话', `<label class="ide-field">会话名称<input name="name" maxlength="120" value="${escape(intent?.name)}" ${intent ? 'readonly' : ''}></label>
    <label class="ide-field">用途<textarea name="purpose" maxlength="1200" ${intent ? 'readonly' : ''}>${escape(intent?.purpose)}</textarea></label>
    <p data-ide-error role="alert"></p>
    ${ctx.openProjectManagementSession ? '<button type="button" class="btn" data-management-recovery data-action="module-ide:ide:project-management-session" hidden>打开项目管理会话</button>' : ''}
    <button type="button" class="btn primary" data-dialog-apply>${intent ? '核对原意图' : '预留并创建'}</button>`, panel => {
    if (intent?.busy) return false;
    const error = panel.querySelector('[data-ide-error]');
    const managementRecovery = panel.querySelector('[data-management-recovery]');
    if (managementRecovery) managementRecovery.hidden = true;
    const name = panel.querySelector('[name=name]').value.trim(), purpose = panel.querySelector('[name=purpose]').value.trim();
    if (!name || !purpose) { error.textContent = '请填写会话名称与用途。'; return false; }
    if (!intent) {
      intent = { id:crypto.randomUUID(), name, purpose, moduleRef:module.ref };
      pending.set(id,intent);
    }
    intent.busy = true;
    const submitButton = panel.querySelector('[data-dialog-apply]');
    if (submitButton) submitButton.disabled = true;
    const fields = { moduleRef:intent.moduleRef, clientIntentId:intent.id };
    const submit = (action, input) => ctx.run({action,key:action+'-'+intent.id,projectId,storeId,input});
    (async () => {
      if (!live()) throw new Error(deniedSession);
      if (!intent.prepared) {
        // The stable key covers a lost prepare response and never creates a second reservation.
        await submit('prepare-module-conversation',{...fields,name:intent.name,purpose:intent.purpose});
        intent.prepared = true;
      }
      let row = await lookup();
      if (row?.phase === 'reserved') {
        const claim = await submit('claim-module-conversation',{...fields,expectedIntentRef:row.ref});
        row = await lookup();
        if (claim?.dispatchGranted && row?.phase === 'dispatched') {
          await requestHost({...fields,expectedIntentRef:row.ref});
          row = await lookup();
        }
      }
      if (row?.phase === 'dispatched' && row.expectedNativeSessionId) {
        await requestHost({...fields,action:'reconcile',expectedIntentRef:row.ref,expectedNativeSessionId:row.expectedNativeSessionId});
        row = await lookup();
      }
      if (row?.phase !== 'bound' || !row.sessionId) throw new Error(pendingSession);
      pending.delete(id);
      const isOpen = panel.isConnected !== false;
      if (isOpen) ctx.closeDialog?.(panel);
      data.invalidate(); await ctx.refresh?.();
      if (live() && isOpen) {
        ui.state.dockSelections.set(JSON.stringify([id,null]),row.sessionId);
        await onBound?.(row.sessionId);
        ctx.render?.();
      }
    })().catch(problem => {
      if (!intent.prepared && [400,403,409,422].includes(problem?.status)) {
        pending.delete(id);
        intent.busy = false;
        intent = null;
      }
      error.textContent = isDenied(problem) ? deniedSession : problem?.message || pendingSession;
      if (managementRecovery && live() && (problem?.status === 403 || ['PERMISSION_DENIED', 'MEMBER_TERM_ENDED'].includes(problem?.code))) {
        managementRecovery.hidden = false;
      }
      if (live() && intent?.prepared) ctx.render?.();
    }).finally(() => {
      if (intent) intent.busy = false;
      if (submitButton) submitButton.disabled = false;
    });
    return false;
  });
}
