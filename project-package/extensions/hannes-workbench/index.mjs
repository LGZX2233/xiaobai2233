import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { KernelConnection } from './server/connection.mjs';
import { createConversationHooks } from './server/gates.mjs';
import { validateWorkspace, validateLibrary, projectSelection } from './server/workspace.mjs';
import { validateRecordsProjection, validateRecordBody } from './server/records.mjs';
import { projectDirectory } from './server/projects.mjs';
import { createWorkflowService, validateWorkflowConfig } from './server/workflow.mjs';
import { createInboxReader, inboxCursorSchema } from './server/inbox.mjs';
import { createProjectImportBridge, createProjectImportTransfers, hannesServiceResultLimit, isProjectImportMutation,
  projectImportDeployment, projectImportKernelConfig, projectDetailsSchema, projectImportProblem, projectImportSchema, readImportedProject,
  validateProjectImportRequest } from './server/project-import.mjs';
import { maintenanceNodeId, readModuleRecords, readModuleRecordSource, recordsRoot } from './server/module-records.mjs';
import { saveCrossPlatformConversation } from './server/cross-platform-conversations.mjs';
import { crossPlatformRequestBytes, handoffConflictCode, handoffConflictReason, validModuleNamespace }
  from './client/cross-platform-conversations.js';

export const READ_QUERIES = Object.freeze(['project.overview', 'project.timeline', 'project.trace', 'requirements.coverage', 'attempts.compare', 'approvals.queue', 'environment.report', 'archive.status', 'command.receipt', 'operation.status', 'events.read', 'context.resolve', 'dataset.preview', 'evidence.read', 'capabilities.describe', 'skills.relevant', 'profile.view', 'knowledge.search', 'module.describe']);
const object = { type: 'object', additionalProperties: true };
const projectImportService = 'kernel.workbench.project.import';
const projectImportEffect = 'kernel.workbench.project.import.write';
const projectDetailsService = 'kernel.workbench.project.details';
const projectHandoffEffect = 'kernel.workbench.project.handoff.write';
const inputSchema = { type: 'object', additionalProperties: false, properties: {
  query: { type: 'string', enum: READ_QUERIES }, payload: object,
  project_key: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' },
  as_of_seq: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' }, page_token: { type: 'string', minLength: 1, maxLength: 8192 },
}, required: ['query', 'payload'] };

export function validateRead(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !READ_QUERIES.includes(input.query) || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) throw new TypeError('invalid read query');
  if (Object.keys(input).some(key => !['query', 'payload', 'project_key', 'as_of_seq', 'page_token'].includes(key))) throw new TypeError('unrecognized query field');
  if (input.project_key !== undefined && (typeof input.project_key !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.project_key))) throw new TypeError('invalid project key');
  if (input.as_of_seq !== undefined && (typeof input.as_of_seq !== 'string' || !/^(0|[1-9][0-9]*)$/.test(input.as_of_seq))) throw new TypeError('invalid as_of_seq');
  if (input.page_token !== undefined && (!['project.timeline', 'approvals.queue'].includes(input.query) || typeof input.page_token !== 'string' || !input.page_token || input.page_token.length > 8192)) throw new TypeError('invalid pagination');
  if (input.query === 'evidence.read' && (input.payload.artifact_ref !== undefined && (typeof input.payload.artifact_ref !== 'object' || input.payload.artifact_ref === null || Array.isArray(input.payload.artifact_ref)))) throw new TypeError('evidence.read artifact_ref must be an object');
  if (input.query === 'evidence.read' && input.payload.max_inline_bytes !== undefined && (!Number.isInteger(input.payload.max_inline_bytes) || input.payload.max_inline_bytes < 1 || input.payload.max_inline_bytes > 8388608)) throw new TypeError('evidence.read max_inline_bytes out of range');
  return input;
}

export function createWorkbenchPlugin({ connect, projects, resolvePolicy, conversationGatesConfigured = Boolean(resolvePolicy), authorizeTool, observeResult, catalog, readWorkspace, trustedWorkspaceRuntime = false, readLibrary, readRecords, readLifecycle, hostHooks = {}, authorizeProjectRead, authorizeHookProjectRead, readHandoffSession, workflow, inbox } = {}) {
  if (typeof trustedWorkspaceRuntime !== 'boolean') throw new TypeError('trustedWorkspaceRuntime must be a boolean');
  if (authorizeProjectRead !== undefined && typeof authorizeProjectRead !== 'function') throw new TypeError('trusted project read authorizer must be a function');
  if (authorizeHookProjectRead !== undefined && typeof authorizeHookProjectRead !== 'function') throw new TypeError('trusted hook project read authorizer must be a function');
  if (readRecords !== undefined && typeof readRecords !== 'function') throw new TypeError('trusted records reader must be a function');
  if (readHandoffSession !== undefined && typeof readHandoffSession !== 'function') throw new TypeError('trusted handoff session reader must be a function');
  const trustedWorkflow=validateWorkflowConfig(workflow);
  const readInbox = inbox === undefined ? null : createInboxReader(inbox);
  return { inject: ['extension'], async apply(ctx) {
    const configPath = process.env.PK_WORKBENCH_CONFIG;
    if (configPath && !isAbsolute(configPath)) throw new Error('absolute deployment configuration path required');
    const config = configPath ? JSON.parse(await readFile(configPath, 'utf8')) : null;
    const directory = projectDirectory(config, { connect, projects });
    const hasActor = invocation => typeof invocation?.actor?.id === 'string' && Boolean(invocation.actor.id.trim());
    const importProjects = new Map((await Promise.all(directory.all().map(async project =>
      [project.key, await projectImportDeployment(project)]))).filter(([, enabled]) => enabled));
    const connections = new Map(); let disposed = false; const hookDisposers=[];
    const authorize = async (project, service, invocation) => {
      if (!authorizeProjectRead) return true;
      if (!invocation || !invocation.actor || typeof invocation.actor.id !== 'string' || !invocation.actor.id.trim()) throw new Error('trusted invocation actor required for project read');
      let allowed;
      try { allowed = await authorizeProjectRead({ project, service, invocation }); } catch { throw new Error('project read authorization is unknown'); }
      if (allowed !== true) throw new Error('project read is not authorized');
      return true;
    };
    const authorizedProjects = async (service, invocation) => {
      if (!authorizeProjectRead) return directory.list();
      const visibleKeys = new Set();
      for (const project of directory.all()) {
        try { await authorize(project, service, invocation); visibleKeys.add(project.key); } catch { /* fail closed: hide denied project metadata */ }
      }
      return directory.list().filter(project => visibleKeys.has(project.key));
    };
    const hookHostAccess = (event, context) => Object.freeze({ getProjectConnection: async key => {
      const selected = directory.get(key);
      if (authorizeProjectRead || authorizeHookProjectRead) {
        const sessionKey = context?.session?.key;
        if (typeof sessionKey !== 'string' || !sessionKey.trim()) throw new Error('trusted hook session required for project read');
        if (!authorizeHookProjectRead) throw new Error('trusted hook project read authorization is unavailable');
        let allowed;
        try { allowed = await authorizeHookProjectRead({ project: selected, service: `kernel.workbench.hook.${event}`, sessionKey }); }
        catch { throw new Error('hook project read authorization is unknown'); }
        if (allowed !== true) throw new Error('hook project read is not authorized');
      }
      return getConnection(selected.key);
    } });
    const getConnection = async key => {
      if (disposed) throw new Error('workbench disposed');
      if (!directory.list().length) throw new Error('尚未连接项目：请由宿主配置内核连接。');
      const selected = directory.get(key);
      if (!connections.has(selected.key)) connections.set(selected.key, Promise.resolve().then(() => connect ? connect(selected) : new KernelConnection(selected)).then(async value => {
        if (disposed) { await value.close?.(); throw new Error('workbench disposed'); } return value;
      }));
      return connections.get(selected.key);
    };
    const service = (name, schema, handler) => ({ name, kind: 'query', timeoutMs: 10000, maxResultBytes: 1048576, inputSchema: schema, outputSchema: object, handler:async(...args)=>{if(disposed)throw new Error('workbench disposed');const result=await handler(...args);if(disposed)throw new Error('workbench disposed');return result;} });
    ctx.services.register(service('kernel.workbench.query', inputSchema, async (input, invocation) => {
      const valid = validateRead(input);
      const selected = directory.get(valid.project_key);
      await authorize(selected, 'kernel.workbench.query', invocation);
      const { project_key, ...query } = valid;
      const refs = [query.payload.task_ref, query.payload.root_ref].filter(Boolean);
      const artifact = query.query === 'evidence.read' ? query.payload.artifact_ref : null;
      if (artifact?.project_id != null) refs.push(artifact);
      if (refs.some(ref => selected.projectId && ref.project_id !== selected.projectId)) {
        throw new Error('项目引用与当前查看项目不一致。');
      }
      if (artifact) {
        const { object_type, object_id, revision_id } = artifact;
        query.payload = { ...query.payload, artifact_ref: { object_type, object_id,
          ...(revision_id == null ? {} : { revision_id }) } };
      }
      return (await getConnection(selected.key)).query(query);
    }));
    ctx.services.register(service('kernel.workbench.catalog', { type: 'object', additionalProperties: false, properties: {} }, async (_input, invocation) => {
      const modules = JSON.parse(await readFile(new URL('./client/catalog.json', import.meta.url), 'utf8'));
      const available=await authorizedProjects('kernel.workbench.catalog', invocation);
      const extra = catalog ? await catalog({ projects: available, projectKeys: new Set(available.map(project => project.key)) }) : {};
      const allowedProjectIds = new Set(available.map(project => project.projectId).filter(Boolean));
      const projectId = available.length === 1 ? available[0].projectId : authorizeProjectRead
        ? (allowedProjectIds.has(extra?.projectId) ? extra.projectId : null)
        : (extra?.projectId ?? null);
      const projects = available.map(project => importProjects.has(project.key) ? {...project, projectImport: true} : project);
      return { ...extra, modules, projects, configured: projects.length>0, projectId, conversationGates: conversationGatesConfigured, conversationStatus: conversationGatesConfigured?'hooks-registered':'not-connected', lifecycleRecords:Boolean(readLifecycle), records:Boolean(readRecords), inbox:Boolean(readInbox), workflow:Boolean(trustedWorkflow), interfaceVersion: '1.6.0' };
    }));
    const selectionSchema={type:'object',additionalProperties:false,properties:{project_key:inputSchema.properties.project_key}};
    const lifecycleSchema={type:'object',additionalProperties:false,properties:{...selectionSchema.properties,scope:{type:'string',enum:['all','project','session','unknown']},conversation_ref:{type:'string',pattern:'^[a-f0-9]{64}$'},as_of_seq:inputSchema.properties.as_of_seq,history:{type:'object',additionalProperties:false,properties:{kind:{type:'string'},recordId:{type:'string'},beforeSeq:{type:'string',pattern:'^[1-9][0-9]*$'},limit:{type:'integer',minimum:1,maximum:100},scope:{type:'string',enum:['all','project','session','unknown']},conversationRef:{type:'string',pattern:'^[a-f0-9]{64}$'},asOf:{type:'string',pattern:'^(0|[1-9][0-9]*)$'}},required:['kind','recordId']}}};
    ctx.services.register(service('kernel.workbench.workspace',selectionSchema,async(input,invocation)=>{
      const selected=directory.get(projectSelection(input));
      await authorize(selected, 'kernel.workbench.workspace', invocation);
      if (!readWorkspace) {
        if (!importProjects.has(selected.key)) return {status:'unavailable',data:null,projectId:selected.projectId,reason:'host workspace reader not configured'};
        if (!hasActor(invocation)) return {status:'denied',data:null};
        const result = await readImportedProject(selected, invocation, 'workspace');
        if (result.status !== 'available') return {...result, reason: '本机 Store 暂不可读，可打开已选工程的资料。'};
        return {status: 'available', data: validateWorkspace(result.data, selected)};
      }
      const value=validateWorkspace(await readWorkspace(selected,invocation),selected,{trustedRuntime:trustedWorkspaceRuntime});
      return {status:value?'available':'unavailable',data:value};
    }));
    if (importProjects.size) {
      const importProject = createProjectImportBridge();
      const transfers = createProjectImportTransfers();
      const handleImport = name => async (request, invocation) => {
        const deny = () => projectImportProblem('denied', 'PERMISSION_DENIED', '当前身份未获该工程导入授权。');
        if (!validateProjectImportRequest(request)) return projectImportProblem('invalid', 'INVALID_INPUT', '工程导入请求无效。');
        const mutation = isProjectImportMutation(request.operation);
        const effect = mutation || request.operation === 'export';
        if (effect !== (name === projectImportEffect)) return deny();
        if (!hasActor(invocation)) return deny();
        const actorId = invocation.actor.id;
        const configured = importProjects.get(request.project_key);
        if (!configured) return deny();
        const selected = directory.get(request.project_key);
        try { await authorize(selected, name, invocation); } catch { return deny(); }
        const {projectId, storeId, python, cwd, hostConfig: configPath} = selected;
        const mismatch = () => projectImportProblem('conflict', 'SCOPE_MISMATCH', '当前项目或 Store 已变化，请重新打开其工作台。');
        if (request.project_id !== projectId || request.store_id !== storeId) return mismatch();
        const transferScope = JSON.stringify([actorId, projectId, storeId]);
        try {
          const kernel = await projectImportKernelConfig(configPath, projectId, storeId);
          if (!kernel) return mismatch();
          if (request.operation === 'transfer') return transfers.next(transferScope, request.input);
          const writable = kernel.allow_commands !== false && configured.writeActorIds.includes(actorId);
          if (mutation && !writable) return deny();
          const sessionId = `hannes-import-${createHash('sha256').update(JSON.stringify([actorId, projectId, storeId])).digest('hex')}`;
          const result = await importProject({root: configured.root, projectId, storeId, configPath, sessionId,
            principal: kernel.principal, writable, hostAuthorizedWrite: mutation && writable,
            python, cwd, signal: invocation.signal}, request);
          return transfers.first(transferScope, {...result, projectId, storeId});
        } catch {
          return projectImportProblem('unavailable', 'SCOPE_UNVERIFIED', '暂时无法核对当前登记工程。');
        }
      };
      ctx.services.register({...service(projectImportService, projectImportSchema, handleImport(projectImportService)),
        timeoutMs: 30000, maxResultBytes: hannesServiceResultLimit});
      ctx.services.register({...service(projectImportEffect, projectImportSchema, handleImport(projectImportEffect)),
        kind: 'effect', timeoutMs: 30000, maxResultBytes: hannesServiceResultLimit});
      ctx.services.register(service(projectDetailsService, projectDetailsSchema, async (request, invocation) => {
        const unavailable = (code, status = 'unavailable') => ({status, code, data: null});
        if (!request || !importProjects.has(request.project_key) ||
          !hasActor(invocation)) return unavailable('PERMISSION_DENIED', 'denied');
        const project = directory.get(request.project_key);
        try { await authorize(project, projectDetailsService, invocation); } catch { return unavailable('PERMISSION_DENIED', 'denied'); }
        if (request.project_id !== project.projectId || request.store_id !== project.storeId) return unavailable('SCOPE_MISMATCH');
        const {operation, input} = request;
        if (['record', 'directory'].includes(operation)) return readImportedProject(project, invocation, operation, input);
        const {projectId, storeId} = project;
        const {root} = importProjects.get(project.key);
        const kernel = await projectImportKernelConfig(project.hostConfig, projectId, storeId).catch(() => null);
        if (!kernel) return unavailable('PERMISSION_DENIED', 'denied');
        const transferScope = JSON.stringify([projectDetailsService, invocation.actor.id, projectId, storeId]);
        if (operation === 'module-record-transfer') {
          if (!input || Object.keys(input).length !== 2 || typeof input.resultId !== 'string' ||
              !/^[0-9a-f]{32}$/.test(input.resultId) || !Number.isSafeInteger(input.offset)) return unavailable('INVALID_INPUT');
          return transfers.next(transferScope, input);
        }
        if (operation === 'module-record-source') {
          if (!input || Object.keys(input).length !== 1 || typeof input.path !== 'string') return unavailable('INVALID_INPUT');
          const data = await readModuleRecordSource(root, {path:input.path, projectId, storeId});
          return data.code ? unavailable(data.code) : transfers.first(transferScope, {status:'available', data});
        }
        if (operation !== 'module-records' || !input || !Object.keys(input).every(key => ['nodeId', 'moduleName', 'docPath', 'moduleNamespace'].includes(key)) ||
            typeof input.nodeId !== 'string' || !maintenanceNodeId.test(input.nodeId) ||
            input.moduleNamespace !== undefined && !validModuleNamespace(input.moduleNamespace) ||
            input.moduleName != null && (typeof input.moduleName !== 'string' || input.moduleName.length > 240) ||
            input.docPath != null && (typeof input.docPath !== 'string' || input.docPath.length > 1024)) return unavailable('INVALID_INPUT');
        return {status:'available', data:await readModuleRecords(root, {...input, projectId, storeId})};
      }));
      const handoffSchema = {
        ...projectImportSchema,
        properties:{...projectImportSchema.properties, operation:{const:'save'}},
      };
      ctx.services.register({...service(projectHandoffEffect, handoffSchema, async (request, invocation) => {
        const denied = () => ({code:'PERMISSION_DENIED', reason:'当前身份未获本项目的交接记录写入权限。'});
        if (request?.operation !== 'save' || !request.input || !hasActor(invocation)) return denied();
        const sessionKey = request.input.sourceSessionId;
        if (typeof sessionKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionKey)) return {code:'INVALID_INPUT'};
        const configured = importProjects.get(request.project_key);
        if (!configured?.writeActorIds.includes(invocation.actor.id)) return denied();
        const project = directory.get(request.project_key);
        const {projectId, storeId} = project;
        if (request.project_id !== projectId || request.store_id !== storeId) return denied();
        try { await authorize(project, projectHandoffEffect, invocation); } catch { return denied(); }
        const kernel = await projectImportKernelConfig(project.hostConfig, projectId, storeId).catch(() => null);
        if (!kernel || kernel.allow_commands === false) return denied();
        try {
          const persistence = readHandoffSession ? null :
            Object.getOwnPropertyDescriptor(ctx, 'sessionPersistence')?.value ?? ctx.get?.('sessionPersistence');
          const header = readHandoffSession ? await readHandoffSession(sessionKey, invocation) :
            (await persistence?.stat?.(sessionKey))?.header;
          if (header?.id !== sessionKey || header.isSeeded || header.deleted || header.archived ||
              header.origin === 'subagent' || header.delegationDepth > 0
              || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)
              || relative(configured.root, await recordsRoot(header.cwd))) return denied();
          const sharesRoot = directory.all().some(other => (other.projectId !== projectId || other.storeId !== storeId) &&
            importProjects.has(other.key) && !relative(configured.root, importProjects.get(other.key).root));
          if ((sharesRoot || header.projectId != null) && header.projectId !== projectId ||
              (sharesRoot || header.storeId != null) && header.storeId !== storeId) return denied();
        } catch { return denied(); }
        try {
          if (Buffer.byteLength(JSON.stringify(request.input)) > crossPlatformRequestBytes) return {code:'INVALID_INPUT'};
          const entry = await saveCrossPlatformConversation(configured.root, {...request.input, sourceHost:'Hannes'});
          return {projectId, storeId, entry};
        } catch (error) {
          if (error.code === handoffConflictCode) return {code:handoffConflictCode, http:409, reason:handoffConflictReason};
          return {code:error.code ?? 'CONVERSATION_WRITE_UNCONFIRMED', reason:'暂未确认交接记录保存，请重新读取本项目的交接记录。'};
        }
      }), kind:'effect'});
    }
    const inboxSchema = { type:'object', additionalProperties:false, properties:{...selectionSchema.properties, cursor:inboxCursorSchema} };
    ctx.services.register(service('kernel.workbench.inbox', inboxSchema, async (input, invocation) => {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['project_key','cursor'].includes(key))) throw new TypeError('invalid inbox selection');
      const selected = directory.get(projectSelection({project_key:input.project_key}));
      await authorize(selected, 'kernel.workbench.inbox', invocation);
      if (!readInbox) return {status:'unavailable',data:null,reason:'host inbox reader not configured'};
      const data = await readInbox(selected, invocation, {cursor:input.cursor});
      return data ? {status:'available',data} : {status:'unavailable',data:null,reason:'no trusted inbox binding for this view'};
    }));
    ctx.services.register(service('kernel.workbench.library',selectionSchema,async(input,invocation)=>{
      const selected=directory.get(projectSelection(input));
      await authorize(selected, 'kernel.workbench.library', invocation);
      if(!readLibrary)return {status:'unavailable',data:null,projectId:selected.projectId,reason:'project library reader not configured'};
      const value=validateLibrary(await readLibrary(selected,invocation),selected);
      return {status:'available',data:value};
    }));
    // M4b: document projections (L0/L1). The reader is host-supplied; without it
    // the service is explicitly unavailable instead of loading a packaged snapshot.
    const recordsSchema={type:'object',additionalProperties:false,properties:{...selectionSchema.properties,id:{type:'string',minLength:1,maxLength:512},body:{type:'boolean'},expected_digest:{type:'string',pattern:'^[a-f0-9]{64}$'}}};
    ctx.services.register(service('kernel.workbench.records',recordsSchema,async(input,invocation)=>{
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['project_key','id','body','expected_digest'].includes(key)))throw new TypeError('invalid records selection');
      const selected=directory.get(projectSelection({project_key:input.project_key}));
      if(input.id!==undefined&&input.body!==true)throw new TypeError('record body requires body:true');
      if(input.body===true&&input.id===undefined)throw new TypeError('record body requires an id');
      await authorize(selected, 'kernel.workbench.records', invocation);
      if(!readRecords)return {status:'unavailable',data:null,projectId:selected.projectId,reason:'host records reader not configured'};
      const selection=input.id===undefined?{}:{id:input.id,...(input.expected_digest?{expected_digest:input.expected_digest}:{})};
      const value=input.id===undefined
        ? validateRecordsProjection(await readRecords(selected,invocation,selection),selected)
        : validateRecordBody(await readRecords(selected,invocation,selection),selected);
      return {status:value?'available':'unavailable',data:value};
    }));
    ctx.services.register(service('kernel.workbench.lifecycle',lifecycleSchema,async(input,invocation)=>{
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['project_key','scope','conversation_ref','as_of_seq','history'].includes(key)))throw new TypeError('invalid lifecycle selection');
      const selected=directory.get(projectSelection({project_key:input.project_key}));
      await authorize(selected, 'kernel.workbench.lifecycle', invocation);
      const {validateLifecycleReadOptions,validateLifecycleHistoryOptions}=await import('./server/lifecycle.mjs');
      const selection={...(input.scope!==undefined?{scope:input.scope}:{}),...(input.conversation_ref!==undefined?{conversationRef:input.conversation_ref}:{}),...(input.as_of_seq!==undefined?{asOf:input.as_of_seq}:{})};
      validateLifecycleReadOptions(selection);
      if(input.history!==undefined){if(Object.keys(selection).length)throw new TypeError('history cannot be combined with projection filters');selection.history=validateLifecycleHistoryOptions(input.history);}
      if(!readLifecycle)return {status:'unavailable',data:null,reason:'host lifecycle collector not configured'};
      const value=await readLifecycle(selected,invocation,selection);
      const {validateLifecycleProjection,validateLifecycleHistory}=await import('./server/lifecycle-view.mjs');
      return {status:'available',data:input.history!==undefined?validateLifecycleHistory(value,selected):validateLifecycleProjection(value,selected)};
    }));
    if(trustedWorkflow)ctx.services.register(createWorkflowService({workflow:trustedWorkflow,directory,authorizeProject:authorize,isDisposed:()=>disposed}));
    if (resolvePolicy || Object.keys(hostHooks).length) {
      const agnes = ctx.extension();
      const gates=resolvePolicy?createConversationHooks(resolvePolicy,{authorizeTool,observeResult}):{};
      for(const event of new Set([...Object.keys(gates),...Object.keys(hostHooks)])){
        hookDisposers.push(agnes.registerHook(event,async(payload,context)=>{
          const saved=await hostHooks[event]?.(payload,context,hookHostAccess(event,context));
          if(saved?.block===true || saved?.allow===false)return saved;
          const gated=await gates[event]?.(payload,context);
          if(event==='context')return {...saved,...gated,additionalContext:[saved?.additionalContext,gated?.additionalContext].filter(Boolean).join('\n')};
          return gated??saved;
        }));
      }
    }
    const dispose = async () => { if (!disposed) { disposed = true; for(const off of hookDisposers.reverse()) off?.(); await Promise.allSettled([...connections.values()].map(async promise=>(await promise).close?.())); connections.clear(); } };
    ctx.effect(() => dispose);
    return dispose;
  } };
}

// Deployment may explicitly wrap createWorkbenchPlugin with its trusted policy resolver.
// Installing the read-only UI alone does not turn on conversation interception.
export const kernelWorkbench = createWorkbenchPlugin();

export { createLifecycleWorkbenchPlugin } from './server/lifecycle-host.mjs';
export { createLifecycleStore } from './server/lifecycle.mjs';
export { createLifecycleWorkbenchDeployment } from './server/lifecycle-deployment.mjs';
export { createKernelWorkCorrectionReader, createKernelWorkCorrectionSourceProjector } from './server/work-correction-kernel.mjs';

export { selectModelPrice, priceModelUsage, compareContextCosts } from './server/model-pricing.mjs';
export { renderRecordSummary, lifecycleSnapshot } from './server/record-context.mjs';
export { buildContextCostForecast, createCostAwareCompactionController } from './server/cost-aware-compaction.mjs';
export { createDshCostCompactionPlugin, installDshCostCompaction, selectDshCompactionRegion } from './server/dsh-cost-compaction.mjs';
export { installDshRecordCompaction, loadModelPricingSnapshot } from './server/cost-compaction-deployment.mjs';
export { createKernelContextCallbacks } from './server/kernel-context.mjs';
export { createKernelWorkflowCallbacks } from './server/workflow-kernel.mjs';
export { createInboxReader } from './server/inbox.mjs';
export { createLifecycleInboxSource, createModuleExchangeInboxSource, createTaskInboxSource } from './server/inbox-sources.mjs';
