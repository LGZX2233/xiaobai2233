import { createElement, useEffect, useRef, useState } from 'react';
import { hannesConversation } from './hannes-conversation.js';

const locations = new WeakMap();
const projectImportOperations = ['inspect', 'read', 'save', 'open', 'bind', 'export'];
const importQuery = 'kernel.workbench.project.import';
const importEffect = 'kernel.workbench.project.import.write';
const handoffEffect = 'kernel.workbench.project.handoff.write';

async function decodeImportTransfer(initial, readPage) {
  const {resultId, length} = initial;
  if (!Number.isSafeInteger(length) || length < 1 || length > 8 * 1024 * 1024) throw new Error('工程材料下载大小无法核对。');
  const contents = new Uint8Array(length);
  let page = initial;
  let offset = 0;
  while (offset < length) {
    if (page?.status !== 'transfer' || page.resultId !== resultId || page.length !== length) {
      throw new Error(page?.issues?.[0]?.message || '工程材料读取未完成。');
    }
    const bytes = Uint8Array.from(atob(page.dataBase64), letter => letter.charCodeAt(0));
    const end = offset + bytes.length;
    if (!bytes.length || end > length || page.nextOffset !== (end === length ? null : end)) throw new Error('工程材料下载顺序无法核对。');
    contents.set(bytes, offset);
    if (end === length) return JSON.parse(new TextDecoder().decode(contents));
    offset = end;
    page = await readPage({resultId, offset});
  }
}

function createProjectImport(services, getScope, executeEffect) {
  const call = operation => async (input = {}) => {
    const {projectKey, projectId, storeId} = getScope() ?? {};
    const scoped = () => {
      const current = getScope();
      return current?.projectKey === projectKey && current.projectId === projectId && current.storeId === storeId;
    };
    const scopeError = () => new Error('请从已核对的当前项目重新打开工程导入。');
    if (!projectKey || !projectId || !storeId || !scoped()) throw scopeError();
    const effect = ['save', 'bind', 'export'].includes(operation);
    if (effect && !executeEffect) throw new Error('当前宿主未开放此工程操作。');
    const scope = {project_key: projectKey, project_id: projectId, store_id: storeId};
    const request = {...scope, operation, input};
    let result = await (effect ? executeEffect(request) : services.call(importQuery, request));
    if (result?.status === 'transfer') result = await decodeImportTransfer(result, input => {
      if (!scoped()) throw scopeError();
      return services.call(importQuery, {...scope, operation: 'transfer', input});
    });
    if (!scoped() || (result?.projectId && (result.projectId !== projectId || result.storeId !== storeId))) throw scopeError();
    return executeEffect || !result ? result : {...result, writable: false};
  };
  const operations = executeEffect ? projectImportOperations : ['inspect', 'read', 'open'];
  return {
    ...Object.fromEntries(operations.map(operation => [operation, call(operation)])),
    analysisCapability: () => ({status: 'unavailable', issues: [{message: '当前 Hannes 未接入可核对的原生工程分析。'}]}),
  };
}

function createProjectDetails(services, getScope) {
  const read = async (operation, input) => {
    const scope = getScope();
    if (!scope) return null;
    const active = () => {
      const latest = getScope();
      return latest?.projectKey === scope.projectKey && latest.projectId === scope.projectId && latest.storeId === scope.storeId;
    };
    const call = (operation, input) => services.call('kernel.workbench.project.details', {
      project_key: scope.projectKey, project_id: scope.projectId, store_id: scope.storeId, operation, input,
    });
    let reply = await call(operation, input);
    if (reply?.status === 'transfer') reply = await decodeImportTransfer(reply, page =>
      active() ? call('module-record-transfer', page) : null);
    if (!active()) return null;
    if (reply?.status !== 'available') throw Object.assign(new Error('当前项目的业务记录暂不可读。'), {
      code: reply?.code, status: reply?.status === 'denied' ? 403 : reply?.code === 'DIRECTORY_UNAVAILABLE' ? 404 : undefined,
    });
    return reply.data;
  };
  return {
    readRecord: (ref, asOf) => read('record', {ref, as_of_seq: asOf}),
    readDirectory: input => read('directory', input),
    readModuleRecords: input => read('module-records', input),
    async readProjectMarkdown(path) {
      const result = await read('module-record-source', {path});
      if (result?.path !== path || typeof result.text !== 'string') throw new Error('原文暂不可读。');
      return result.text;
    },
  };
}

function createCrossPlatformWriter(getScope, execute) {
  return async input => {
    const scope = getScope();
    if (!scope) throw new Error('请从可写的当前项目保存交接。');
    const {projectKey, projectId, storeId} = scope;
    const result = await execute({project_key:projectKey, project_id:projectId, store_id:storeId, operation:'save', input});
    if (result?.code) throw Object.assign(new Error(result.reason || '交接内容无效。'), {code:result.code, status:result.http});
    const active = getScope();
    if (active?.projectKey !== projectKey || active.projectId !== projectId || active.storeId !== storeId ||
        result?.projectId !== projectId || result.storeId !== storeId) throw new Error('项目连接已变化，请重新读取交接记录。');
    return result;
  };
}

function sessionLocation(service, id) {
  if (!service || !id) return undefined;
  if (!locations.has(service)) locations.set(service, new Map());
  const recent = locations.get(service);
  return {
    get: () => recent.get(id),
    set(value) {
      recent.delete(id);
      if (value) recent.set(id, value);
      if (recent.size > 24) recent.delete(recent.keys().next().value);
    },
  };
}

function optionalHostOptions(ctx) {
  // Cordis guards property reads for undeclared services. Its explicit lookup
  // also supports deployments that provide additional host services.
  const optional = name => Object.getOwnPropertyDescriptor(ctx, name)?.value ?? ctx.get?.(name);
  const workspace = optional('uiWorkspace');
  const workspaceOpen = typeof workspace?.openSession === 'function' ? workspace.openSession.bind(workspace) : undefined;
  return {
    sessions: optional('sessions'),
    openSession: optional('openSession') ?? workspaceOpen,
    createConversation: optional('createConversation'),
    revealConversation: optional('revealConversation'),
    hostDisplay: optional('hostDisplay'),
    hostSessions: optional('hostSessions'),
    openCrossPlatformConversation: optional('openCrossPlatformConversation'),
  };
}

function Workbench({ ctx, executeImportEffect, executeHandoffEffect, mountWorkbench }) {
  const anchor = useRef(null);
  const capable = typeof ctx.agnes?.session?.load === 'function';
  const [projectMode, setProjectMode] = useState(capable);
  const [owner, setOwner] = useState(() => ctx.session?.getSnapshot?.() ?? ctx.session?.sessionId);
  useEffect(() => {
    if (!capable) return;
    const update = () => setOwner(ctx.session?.getSnapshot?.() ?? ctx.session?.sessionId);
    const off = ctx.session?.subscribe?.(update);
    update();
    return off;
  }, [ctx, capable]);
  useEffect(() => {
    const view = mountWorkbench(anchor.current, {
      ...optionalHostOptions(ctx),
      projectWorkbench: capable && projectMode,
      contained: capable,
      initialOpen: capable,
      currentConversationId: typeof owner === 'string' ? owner : undefined,
      conversationHost: 'Hannes',
      nativeDraftHostScope: () => typeof owner === 'string' && owner ? ['hannes', owner] : undefined,
      restoreWorkLocation: true,
      workLocation: capable && projectMode ? sessionLocation(ctx.session, owner) : undefined,
      createNativeConversation: capable ? scope => hannesConversation(ctx, scope) : undefined,
      openGeneralWorkbench: capable && projectMode ? () => setProjectMode(false) : undefined,
      query: input => ctx.agnes.services.call('kernel.workbench.query', input),
      readEvidence: input => ctx.agnes.services.call('kernel.workbench.query', input),
      async catalog() {
        try {
          return await ctx.agnes.services.call('kernel.workbench.catalog', {});
        } catch (error) {
          if (error?.message === 'client service requires an active session') {
            throw new Error('请先在 Hannes 的会话列表选择一个会话，再重新读取工程。可以选择尚未发言的空会话。', { cause: error });
          }
          throw error;
        }
      },
      workspace: input => ctx.agnes.services.call('kernel.workbench.workspace', input),
      createProjectImport: getScope => createProjectImport(ctx.agnes.services, getScope, executeImportEffect),
      createProjectDetails: getScope => createProjectDetails(ctx.agnes.services, getScope),
      createCrossPlatformWriter: executeHandoffEffect && (getScope => createCrossPlatformWriter(getScope, executeHandoffEffect)),
      library: input => ctx.agnes.services.call('kernel.workbench.library', input),
      lifecycle: input => ctx.agnes.services.call('kernel.workbench.lifecycle', input),
      records: input => ctx.agnes.services.call('kernel.workbench.records', input),
      inbox: input => ctx.agnes.services.call('kernel.workbench.inbox', input),
      workflow: input => ctx.agnes.services.call('kernel.workbench.workflow', input),
      session: ctx.session, theme: ctx.theme,
      whale: true,
      readWhaleSessionId: () => {
        const active = ctx.session?.getSnapshot?.() ?? ctx.session;
        return typeof active === 'string' ? active : active?.sessionId ?? active?.id ?? active?.key;
      },
    });
    return () => view.dispose();
  }, [ctx, capable, projectMode, owner]);
  const panel = createElement('span', { ref: anchor, 'data-project-kernel-extension': '',
    style: capable ? { display: 'block', minHeight: 0, height: '100%' } : undefined });
  if (!capable || projectMode) return panel;
  return createElement('section', { style: { display: 'grid', height: '100%', minHeight: 0, gridTemplateRows: 'auto minmax(0,1fr)' } },
    createElement('div', { style: { padding: '6px 12px' } }, createElement('button', { type: 'button',
      style: { color: 'inherit', background: 'transparent', border: '1px solid currentColor', padding: '4px 10px',
        borderRadius: 0, cursor: 'pointer', font: 'inherit' },
      onClick: () => setProjectMode(true) }, '返回模块工作台')), panel);
}

// Register the slot before loading the workbench's full dependency tree.
function WorkbenchSlot(props) {
  const [loaded, setLoaded] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    import('./workbench.js').then(module => {
      if (active) setLoaded(module);
    }, () => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [attempt]);
  if (loaded) return createElement(Workbench, { ...props, mountWorkbench: loaded.mountWorkbench });
  if (failed) return createElement('div', { role: 'status' }, '工作台加载失败。 ',
    createElement('button', { type: 'button', onClick() { setFailed(false); setAttempt(value => value + 1); } }, '重新打开'));
  return createElement('p', { role: 'status' }, '正在打开项目工作台…');
}

export function apply(ctx) {
  let unregisterImportEffect;
  let executeImportEffect;
  let unregisterHandoffEffect;
  let executeHandoffEffect;
  if (typeof ctx.commands?.registerEffect === 'function' && typeof ctx.commands.execute === 'function') {
    try {
      unregisterImportEffect = ctx.commands.registerEffect({id: importEffect, service: importEffect, title: '导出、保存或登记工程资料'});
      executeImportEffect = request => ctx.commands.execute(importEffect, request);
    } catch { /* Some deployments provide only the query relay. */ }
    try {
      unregisterHandoffEffect = ctx.commands.registerEffect({id:handoffEffect, service:handoffEffect, title:'记录为跨平台交接'});
      executeHandoffEffect = request => ctx.commands.execute(handoffEffect, request);
    } catch { /* A read-only deployment still opens shared handoffs. */ }
  }
  const off = ctx.slots.register('workbench.panel', () => createElement(WorkbenchSlot, { ctx, executeImportEffect, executeHandoffEffect }), { priority: 0 });
  let disposed = false;
  const dispose = () => { if (!disposed) { disposed = true; off?.(); unregisterImportEffect?.(); unregisterHandoffEffect?.(); } };
  ctx.effect?.(() => dispose);
  return dispose;
}
