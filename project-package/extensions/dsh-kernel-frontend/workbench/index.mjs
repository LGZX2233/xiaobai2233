import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { applyLocalBundleDefaults } from '../auto-config.mjs'
import { createInboxReader, inboxCursorSchema } from '../../hannes-workbench/server/inbox.mjs'
import { createProjectImpactInboxSource } from '../../hannes-workbench/server/inbox-sources.mjs'
import { validateWorkspace } from '../../hannes-workbench/server/workspace.mjs'
import { createProjectImportBridge, isProjectImportMutation, projectImportBodyLimit, projectImportKernelConfig,
  projectImportProblem, validateProjectImportRequest } from '../../hannes-workbench/server/project-import.mjs'
import { whaleWorkspaceStatus } from '../../hannes-workbench/client/mascot/whale.js'
import { collaborationKinds, collaborationRecords, memberActions, operatorActions, runContinuity }
  from '../module-collaboration-boundary.mjs'
import { createSessionBindingReader } from '../panel/session-bindings.mjs'
import { createProjectResolver, rootSession } from '../project-resolver.mjs'
import { readNativeImportScope } from '../native-outline.mjs'
import { isImportRootSession } from '../native-import-analysis.mjs'
import { createHostResultsReader, readHostResultCursor, workspacePathKey } from './host-results.mjs'
import { automaticImportId, importInventoryDigest, registerImportAnalysisHost } from './import-analysis.mjs'
import { errorLibrary } from './error-library.mjs'
import { createProjectSkill, importProjectSkill, readGovernanceSource, skillLibrary } from './skill-library.mjs'
import { validGovernanceSource } from '../../hannes-workbench/client/module-ide/skill-markdown.js'
import { crossPlatformRequestBytes, handoffConflictCode, handoffConflictReason, validModuleNamespace }
  from '../../hannes-workbench/client/cross-platform-conversations.js'
import { saveCrossPlatformConversation } from '../../hannes-workbench/server/cross-platform-conversations.mjs'
import { maintenanceNodeId, readMaintenanceDocument, readModuleRecords, readModuleRecordSource,
  readProjectArchitectureSource, readWorkspaceArchitecture } from './maintenance-architecture.mjs'

export const name = 'kernel-workbench'
export const inject = ['connection', 'sessionPersistence', 'webServer']

const execute = promisify(execFile)
const assetRoot = fileURLToPath(new URL('../../hannes-workbench/client/', import.meta.url))
const projection = fileURLToPath(new URL('../panel/workspace.py', import.meta.url))
const learningProjection = fileURLToPath(new URL('../panel/learning.py', import.meta.url))
const base = '/project-kernel/workbench'
const sessionKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const operationKey = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/
const decimalWatermark = /^[0-9]{1,19}$/
const maxContextTokens = 1200
const branchDecisions = new Set(['adopt-work-branch', 'retry-work-branch'])
const branchDecisionDirectory = 'work-branch-decisions'
const projectActions = new Set([...operatorActions, ...memberActions,
  'publish-basis', 'create-work', 'continue-work', 'attach-work-source', 'confirm-work-result',
  'end-work', 'bind-work-conversation', 'prepare-formal-work', 'discard-formal-preparation', 'create-formal-root',
  'save-basis-intake', 'save-basis-draft', 'import-basis-proposal', 'save-business-module', 'save-project-document', 'rebase-business-module', 'decide-business-impact',
  'patch-business-module', 'reserve-work-conversation', 'claim-work-conversation', 'cancel-work-conversation', 'record-work-conversation-native',
  'seal-combination-package', 'propose-combination', 'prepare-checked-candidate', 'record-attempt-retry', ...branchDecisions])
const operationReads = new Set(['operation-status', 'operation-acknowledge', 'operation-cancel'])
const operatorDirectoryKinds = new Set(['module-conversations', 'module-conversation-intent', 'module-members'])
const operatorRecordTypes = new Set(['module_conversation', 'module_conversation_intent', 'module_member_term'])

function workbenchOperator(project, session) {
  const operator = project.workbenchMembershipAdminSession
  return operator && session?.header?.id === operator && !session.header.isSeeded ? operator : null
}
function managementSessionState(project, session) {
  if (!session?.header?.id || session.header.isSeeded || !rootSession(session) ||
    !sessionKey.test(project.workbenchMembershipAdminSession ?? '')) return 'unavailable'
  return workbenchOperator(project, session) ? 'current' : 'available'
}
const assets = new Set(`
activity-inbox.js board.css capabilities.js cognitive-views.js cognitive.css data.js experience.js explorer.js fixtures.js project-package-trial.js project-execution-desk.css
mascot/whale.js mascot/whale.css mascot/whale-eating.png mascot/whale-happy.png mascot/whale-confused.png mascot/whale-panicked.png
mascot/preferences.js mascot/local-image.js mascot/xiaobai-eating.png mascot/xiaobai-happy.png mascot/xiaobai-confused.png mascot/xiaobai-panicked.png mascot/xiaobai-look.png
mascot/xiaobai-look-strip.png mascot/xiaobai-carry-strip.png mascot/cat-carry-strip.png mascot/whale-carry-strip.png
mascot/cat-eating.png mascot/cat-happy.png mascot/cat-confused.png mascot/cat-panicked.png module-ide/first-sheet-plate.js
mascot/xiaobai-eating-strip.png mascot/xiaobai-happy-strip.png mascot/xiaobai-confused-strip.png mascot/xiaobai-panicked-strip.png
mascot/cat-eating-strip.png mascot/cat-happy-strip.png mascot/cat-confused-strip.png mascot/cat-panicked-strip.png
inbox-board.js lifecycle-ui.js module-version.js next-action.js palette.js pane.css policy.js polish.css project-manager.js
project-records.js project-brief.js project-brief.css project-shell.css pulse-facts.js pulse.css pulse.js refresh.js style.css visual-refresh.css workbench.js workbench-shell.css workbench-design.css
project-studio.js project-studio.css project-documents.js project-document-reader.css project-execution.js project-workface.css project-knowledge.css project-issues.js
project-module-directory.js project-module-directory.css project-module-home.css project-relations-view.js project-relations-view.css
acceptance-rows.js workspace-actions.js workspace-data.js workspace-evidence.js workspace-library.js workspace-task-form.js
module-ide/index.js module-ide/data.js module-ide/vm.js module-ide/components.js module-ide/personal.js module-ide/format.js module-ide/shell.js
module-ide/desktop.js module-ide/desktop.css module-ide/appearance-pack.js module-ide/module-session.js module-ide/governance.js module-ide/skill-markdown.js
project-path.js cross-platform-conversations.js module-ide/cross-platform-handoff.js
module-ide/project-import.js module-ide/project-import.css
module-ide/home.js module-ide/activation.js module-ide/map.js module-ide/conversations.js module-ide/native-conversation.js module-ide/execution.js module-ide/versions.js module-ide/work.js module-ide/work-continuation.js module-ide/branch-decisions.js
module-ide/phase-approval.js module-ide/strategy-comparison.js module-ide/background-activity.js module-ide/module-proposals.js module-ide/product-progress.js module-ide/product-declaration.js
module-ide/background.js module-ide/motion.js module-ide/visual.css module-ide/ide.css module-ide/frame.css module-ide/components.css
module-ide/map.css module-ide/drafting-compass.webp module-ide/conversations.css module-ide/execution.css module-ide/versions.css module-ide/governance.css
workspace-task.css workspace-ui.js workspace-workflow.js workspace.css
ui/particles.js ui/scenarios.js ui/shell-html.js ui/status.js ui/workspace-html.js
views/board.js views/capabilities.js views/compare.js views/context.js views/conversation-parts.js
views/conversation.js views/conversations.js views/current-basis.js views/delivery.js views/dispatch.js
views/errors.js views/events.js views/execution-evidence.js views/execution.js views/knowledge.js
views/lifecycle.js views/modules.js views/outputs.js views/overview.js views/records.js views/recovery.js
views/requirements.js views/skills.js views/task-page.js views/tasks.js views/trace.js views/versions.js
`.trim().split(/\s+/))

const workspaceNoise = new Set(['.git', 'node_modules', '.venv', '.validation-tmp', '__pycache__', '.ds_store', 'thumbs.db'])

async function scanWorkspace(directory) {
  if (!directory) return null
  try {
    const dirents = await readdir(directory, { withFileTypes: true })
    const visible = dirents.filter(entry => !workspaceNoise.has(entry.name.toLowerCase()))
    visible.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    const readme = visible.find(entry => !entry.isDirectory() && /^readme(\.(md|txt))?$/i.test(entry.name))
      ?? visible.find(entry => !entry.isDirectory() && /^agents\.md$/i.test(entry.name))
    return {
      hasExistingFiles: visible.length > 0,
      fileCount: visible.length,
      readme: readme?.name ?? null,
      entries: visible.slice(0, 20).map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file' })),
    }
  } catch {
    return null
  }
}

async function registeredProjects(projectDataRoot) {
  if (!projectDataRoot) return []
  try {
    const path = resolve(projectDataRoot, 'shared.sqlite')
    if (!(await lstat(path)).isFile()) return []
    const { DatabaseSync } = await import('node:sqlite')
    const registry = new DatabaseSync(path, { readOnly: true })
    try {
      return registry.prepare(`
        SELECT DISTINCT p.display_name AS name, p.canonical_root AS directory, p.project_id AS projectId, p.store_id AS storeId
        FROM identity_binding b JOIN identity_project p ON p.project_id = b.project_id
        WHERE b.host_id = 'dsh-local' AND b.binding_kind = 'root' AND p.state = 'active'
        ORDER BY name COLLATE NOCASE, projectId LIMIT 12
      `).all()
    } finally {
      registry.close()
    }
  } catch {
    return []
  }
}

function reply(res, status, data, type = 'application/json; charset=utf-8') {
  res.statusCode = status
  res.setHeader('content-type', type)
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data)
}

async function readObject(req, limit) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > limit) return null
    chunks.push(bytes)
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return input && typeof input === 'object' && !Array.isArray(input) ? input : null
}

const invalidHandoff = {code:'INVALID_INPUT', reason:'跨平台交接记录无效。'}

export async function writeDshCrossPlatformConversation(body, projectScope) {
  const invalid = {http:400, body:invalidHandoff}
  if (!body || Object.keys(body).length !== 4 || typeof body.session !== 'string' || !sessionKey.test(body.session)
    || typeof body.projectId !== 'string' || typeof body.storeId !== 'string'
    || !body.input || Array.isArray(body.input) || typeof body.input !== 'object'
    || typeof body.input.sourceSessionId !== 'string' || !sessionKey.test(body.input.sourceSessionId)) return invalid
  const {session, projectId, storeId, input} = body
  try {
    const expected = {project_id:projectId, store_id:storeId}
    const owner = await projectScope(session, expected)
    const denied = {http:403, body:{code:'PERMISSION_DENIED', reason:'当前会话未获本项目的交接记录写入权限。'}}
    if (owner.http === 409) return {http:409, body:owner.problem}
    if (!owner.context?.writable) return denied
    const source = input.sourceSessionId === session ? owner : await projectScope(input.sourceSessionId, expected)
    if (!source.context?.writable || workspacePathKey(source.context.root) !== workspacePathKey(owner.context.root)) return denied
    const entry = await saveCrossPlatformConversation(owner.context.root, {...input, sourceHost:'DSH'})
    return {http:200, body:{projectId, storeId, entry}}
  } catch (error) {
    if (error.code === 'INVALID_INPUT') return invalid
    const http = ({PERMISSION_DENIED:403, EACCES:403, EPERM:403, ELOOP:403, CONVERSATION_INDEX_BUSY:409,
      CONVERSATION_INDEX_CHANGED:409, INVALID_CONVERSATION_INDEX:409, CONVERSATION_INDEX_FULL:409,
      [handoffConflictCode]:409})[error.code] ?? 503
    return {http, body:{code:error.code ?? 'CONVERSATION_WRITE_UNCONFIRMED',
      reason:error.code === handoffConflictCode ? handoffConflictReason : '暂未确认交接记录保存，请重新读取本项目的交接记录。'}}
  }
}

function projectDirectoryRequest(params) {
  const kind = params.get('kind')
  const moduleId = params.get('moduleId')
  const workId = params.get('workId')
  const asOf = params.get('asOf')
  if (new Set(params.keys()).size !== params.size || (asOf !== null && !decimalWatermark.test(asOf))) return null

  if (kind === branchDecisionDirectory) {
    const fields = ['operation', 'session', 'kind', 'workId', 'conversationId']
    const conversationId = params.get('conversationId')
    if ([...params.keys()].some(field => !fields.includes(field)) || !sessionKey.test(workId ?? '')
      || !sessionKey.test(conversationId ?? '')) return null
    return { kind, work_id: workId, conversation_id: conversationId, as_of: null }
  }

  if (['work-branches', 'work-attempts', 'work-candidates', 'work-checks', 'module-packages', 'work-check-items'].includes(kind)) {
    const packages = kind === 'module-packages'
    const checkItems = kind === 'work-check-items'
    const fields = ['operation', 'session', 'kind', 'asOf', 'limit', 'cursor', packages ? 'moduleId' : 'workId',
      ...(checkItems ? ['checkRef', 'itemId'] : [])]
    const size = params.get('limit') ?? '50'
    const cursor = params.get('cursor')
    const itemId = params.get('itemId')
    if ([...params.keys()].some(field => !fields.includes(field))
      || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(size) || (cursor?.length ?? 0) > 2048
      || (packages ? !operationKey.test(moduleId ?? '') : !sessionKey.test(workId ?? ''))
      || (itemId != null && !sessionKey.test(itemId))) return null
    let checkRef
    if (checkItems) {
      const raw = params.get('checkRef')
      try { if (raw && raw.length <= 2048) checkRef = JSON.parse(raw) } catch {}
      if (!validPin(checkRef, 'execution_flow_checker_receipt')) return null
    }
    return { kind, cursor, limit: Number(size), as_of: asOf,
      ...(packages ? { module_id: moduleId } : { work_id: workId }),
      ...(checkItems ? { check_ref: checkRef, item_id: itemId } : {}) }
  }

  if (collaborationKinds.has(kind)) {
    const isIntent = kind === 'module-conversation-intent'
    const byConversation = kind === 'conversation-questions'
    const conversationId = params.get('conversationId')
    const clientIntentId = params.get('clientIntentId')
    const cursor = params.get('cursor')
    const size = params.get('limit') ?? '50'
    const fields = ['operation', 'session', 'kind', 'asOf', byConversation ? 'conversationId' : 'moduleId',
      ...(isIntent ? ['clientIntentId'] : ['cursor', 'limit'])]
    if ([...params.keys()].some(field => !fields.includes(field)) || (cursor?.length ?? 0) > 2048
      || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(size) || !operationKey.test((byConversation ? conversationId : moduleId) ?? '')
      || (isIntent && !operationKey.test(clientIntentId ?? ''))) return null
    return { kind, as_of: asOf, cursor, limit: Number(size), module_id: moduleId, conversation_id: conversationId,
      client_intent_id: clientIntentId }
  }
  if (kind === 'work-deliverables') {
    const fields = ['operation', 'session', 'kind', 'asOf', 'workId', 'moduleId', 'limit', 'cursor']
    const size = params.get('limit') ?? '50'
    const cursor = params.get('cursor')
    if ((workId === null) === (moduleId === null) || !sessionKey.test(workId ?? moduleId)
      || [...params.keys()].some(key => !fields.includes(key)) || (cursor?.length ?? 0) > 2048
      || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(size)) return null
    return { kind, as_of: asOf, work_id: workId, module_id: moduleId, limit: Number(size), cursor }
  }

  if (kind === 'module-context' || kind === 'work-session-intent') {
    const moduleContext = kind === 'module-context'
    const fields = ['operation', 'session', 'kind', 'asOf', ...(moduleContext ? ['moduleId'] : ['workId', 'clientIntentId'])]
    if ([...params.keys()].some(field => !fields.includes(field))) return null
    const clientIntentId = params.get('clientIntentId')
    if (moduleContext) return operationKey.test(moduleId ?? '') ? { kind, module_id: moduleId, as_of: asOf } : null
    if (!sessionKey.test(workId ?? '') || !operationKey.test(clientIntentId ?? '')) return null
    return { kind, work_id: workId, client_intent_id: clientIntentId, as_of: asOf }
  }

  const search = params.get('search') ?? ''
  const cursor = params.get('cursor')
  const size = params.get('limit') ?? '50'
  const direction = params.get('direction')
  const byWork = kind === 'work-sessions' || kind === 'work-context'
  if (!['modules', 'works', 'relations', 'work-sessions', 'work-context', 'participations'].includes(kind) || [...search].length > 160
    || (cursor?.length ?? 0) > 2048 || params.has('clientIntentId')
    || (moduleId !== null && (!['works', 'relations', 'participations'].includes(kind) || !operationKey.test(moduleId)))
    || (kind === 'participations' && (!moduleId || params.has('search')))
    || (kind === 'relations' && (!moduleId || !['parent', 'children', 'dependencies', 'dependents'].includes(direction) || search.trim()))
    || (kind !== 'relations' && direction !== null)
    || (byWork ? !workId || !sessionKey.test(workId) || params.has('search') : workId !== null)
    || (kind === 'work-context' && (cursor !== null || params.has('limit')))
    || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(size)) return null
  return { kind, search, cursor, limit: Number(size), as_of: asOf, module_id: moduleId, direction,
    ...(byWork ? { work_id: workId } : {}) }
}

const pinFields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest']
function validPin(ref, objectType) {
  return ref && Object.keys(ref).length === pinFields.length && pinFields.every(key => typeof ref[key] === 'string')
    && ref.object_type === objectType && /^[0-9a-f]{64}$/.test(ref.digest)
}

function directoryMatches(data, query) {
  if (data.kind !== query.kind || typeof data.asOf !== 'string' || !decimalWatermark.test(data.asOf)
    || (query.as_of !== null && data.asOf !== query.as_of.replace(/^0+(?=[0-9])/, ''))) return false
  if (collaborationKinds.has(query.kind)) {
    return Array.isArray(data.items) && (data.nextCursor === null || typeof data.nextCursor === 'string')
      && (query.kind === 'conversation-questions' ? data.conversationId === query.conversation_id : data.moduleId === query.module_id)
      && (query.kind !== 'module-conversation-intent' || data.clientIntentId === query.client_intent_id)
  }
  if (query.kind === 'module-context') {
    return data.moduleId === query.module_id && data.nextCursor === null
      && Array.isArray(data.items) && data.items.length === 1 && data.items[0]?.id === query.module_id
  }
  if (query.kind === 'work-session-intent') {
    return data.workId === query.work_id && data.clientIntentId === query.client_intent_id && data.nextCursor === null
      && Array.isArray(data.items) && data.items.length === 1 && data.items[0]?.id === query.client_intent_id
  }
  if (query.kind === branchDecisionDirectory) {
    return data.workId === query.work_id && data.conversationId === query.conversation_id
      && Array.isArray(data.items) && data.nextCursor === null
  }
  if (query.kind === 'module-packages') return data.moduleId === query.module_id
  if (['work-branches', 'work-attempts', 'work-candidates', 'work-checks', 'work-check-items'].includes(query.kind)) {
    return data.workId === query.work_id && Array.isArray(data.items)
      && (query.kind !== 'work-check-items' || pinFields.every(key => data.checkRef?.[key] === query.check_ref[key]))
  }
  return true
}

function nativeConversationId(project, workId, clientIntentId) {
  const correlation = createHash('sha256').update(JSON.stringify([
    project.projectId, project.storeId, workId, clientIntentId,
  ])).digest('hex')
  return `session-${correlation}`
}

function nativeModuleConversationId(project, operator, moduleId, clientIntentId) {
  return nativeConversationId(project, ['module-conversation', operator, moduleId], clientIntentId)
}

function trustedObservationSources(entries = []) {
  if (!Array.isArray(entries) || entries.length > 64) throw new TypeError('Invalid Skill observation source configuration')
  const sources = new Map()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      !['projectId', 'storeId', 'sourceId', 'projectKey', 'importerPrincipal'].every(key =>
        typeof entry[key] === 'string' && sessionKey.test(entry[key])) ||
      typeof entry.journalPath !== 'string' || !isAbsolute(entry.journalPath) || entry.journalPath.length > 2048) {
      throw new TypeError('Invalid Skill observation source configuration')
    }
    const sessions = entry.sessionKeys ?? {}
    if (typeof sessions !== 'object' || !sessions || Array.isArray(sessions) || Object.keys(sessions).length > 128 ||
      Object.entries(sessions).some(([session, key]) => !sessionKey.test(session) || typeof key !== 'string' || !sessionKey.test(key))) {
      throw new TypeError('Invalid Skill observation session mapping')
    }
    const identity = JSON.stringify([entry.projectId, entry.storeId])
    if (sources.has(identity)) throw new TypeError('Duplicate Skill observation project and Store')
    const { projectId, storeId, journalPath, sourceId, projectKey, importerPrincipal } = entry
    sources.set(identity, { projectId, storeId, journalPath, sourceId, projectKey, importerPrincipal, sessions: new Map(Object.entries(sessions)) })
  }
  return sources
}

export async function apply(ctx, config = {}) {
  config = applyLocalBundleDefaults(config)
  if (config.enabled !== true) return
  const hasLegacy = config.workspaceRoot !== undefined || config.kernelConfigPath !== undefined
  if (!hasLegacy && config.projectDataRoot === undefined) {
    throw new TypeError('Kernel Workbench requires a workspace configuration or projectDataRoot')
  }
  for (const key of ['repoRoot', 'pythonExecutable', ...(hasLegacy ? ['workspaceRoot', 'kernelConfigPath'] : [])]) {
    if (typeof config[key] !== 'string' || !isAbsolute(config[key])) {
      throw new TypeError(`Kernel Workbench requires an absolute ${key}`)
    }
  }
  if (config.sessionBindingsPath !== undefined && !isAbsolute(config.sessionBindingsPath)) {
    throw new TypeError('Kernel Workbench session bindings must be an absolute path')
  }
  const observationSources = trustedObservationSources(config.skillObservationSources)
  const trustedAssets = await realpath(assetRoot)
  const modules = JSON.parse(await readFile(resolve(trustedAssets, 'catalog.json'), 'utf8'))
  let legacy
  if (hasLegacy) {
    const directory = await realpath(config.workspaceRoot)
    const kernel = JSON.parse((await readFile(config.kernelConfigPath, 'utf8')).replace(/^\uFEFF/, ''))
    if ([kernel.project_id, kernel.store_id].every(id => typeof id === 'string' && id.length > 0)
      && Array.isArray(kernel.capabilities) && kernel.capabilities.includes('project.read')) {
      legacy = { projectId: kernel.project_id, storeId: kernel.store_id, name: kernel.project_id, directory,
        configPath: config.kernelConfigPath, sessionBindingsPath: config.sessionBindingsPath }
    }
  }
  const resolver = createProjectResolver(config, legacy)
  const importProject = createProjectImportBridge()

  async function verifiesProjectConversation(project, sessionId, session, conversationId) {
    if (session?.header?.id !== sessionId || session.header.isSeeded || !sessionKey.test(conversationId ?? '')) return false
    if (conversationId === sessionId) return true
    const target = await ctx.sessionPersistence.stat(conversationId)
    if (target?.header?.id !== conversationId || target.header.isSeeded) return false
    const bound = await resolver.resolve(target)
    return bound.project?.storeId === project.storeId && bound.project?.projectId === project.projectId
      && workspacePathKey(bound.directory) === workspacePathKey(project.directory)
  }

  function verifiesDecisionConversation(project, sessionId, session, operator, conversationId) {
    return (conversationId === sessionId || operator === sessionId) &&
      verifiesProjectConversation(project, sessionId, session, conversationId)
  }

  function register(kind, path, handler, methods = ['GET']) {
    const allowed = Array.isArray(methods) ? methods : [methods]
    ctx.effect(() => ctx.webServer.register({
      kind, path,
      async handler(req, res) {
        const rejection = ctx.connection.requestRejection(req)
        if (rejection !== undefined) return reply(res, rejection, { reason: 'DSH 浏览器授权无效' })
        if (!allowed.includes(req.method)) {
          res.setHeader('allow', allowed.join(', '))
          return reply(res, 405, { reason: '此请求方法不可用' })
        }
        return handler(new URL(req.url, 'http://localhost'), res, req)
      },
    }), `kernel workbench: ${path}`)
  }

  register('exact', base + '/whale-session.js', async (_url, res) =>
    reply(res, 200, await readFile(new URL('./whale-session.js', import.meta.url)), 'text/javascript; charset=utf-8'))

  register('exact', base + '/native-conversation.js', async (_url, res) =>
    reply(res, 200, await readFile(new URL('./native-conversation.js', import.meta.url)), 'text/javascript; charset=utf-8'))

  register('exact', base + '/proposal-fences.js', async (_url, res) =>
    reply(res, 200, await readFile(new URL('./proposal-fences.js', import.meta.url)), 'text/javascript; charset=utf-8'))
  register('exact', base + '/import-turn-card.js', async (_url, res) =>
    reply(res, 200, await readFile(new URL('./import-turn-card.js', import.meta.url)), 'text/javascript; charset=utf-8'))

  register('exact', base + '/native-conversation-scope', async (url, res) => {
    const params = url.searchParams
    const sourceId = params.get('session')
    const targetId = params.get('target')
    const projectId = params.get('projectId')
    const storeId = params.get('storeId')
    const legacyScope = projectId === null && storeId === null
    if (!sessionKey.test(sourceId ?? '') || !sessionKey.test(targetId ?? '')
      || params.size !== (legacyScope ? 2 : 4) || (!legacyScope && (!projectId || !storeId))) {
      return reply(res, 400, { code: 'INVALID_INPUT' })
    }
    const unavailable = () => reply(res, 404, { code: 'NATIVE_SESSION_UNAVAILABLE', reason: '此对话不在已核对的项目范围内。' })
    async function scope(id) {
      const session = await ctx.sessionPersistence.stat(id)
      if (session?.header?.id !== id || session.header.isSeeded || !rootSession(session)) return null
      return resolver.resolve(session)
    }
    try {
      const source = scope(sourceId)
      const [from, to] = await Promise.all([source, sourceId === targetId ? source : scope(targetId)])
      if (!from?.project || !to?.project || from.project.projectId !== to.project.projectId
        || from.project.storeId !== to.project.storeId || workspacePathKey(from.directory) !== workspacePathKey(to.directory)
        || (legacyScope ? from.project !== legacy : from.project.projectId !== projectId || from.project.storeId !== storeId)) {
        return unavailable()
      }
      const archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds
      const writable = Array.isArray(archived) && !archived.includes(sourceId) && !archived.includes(targetId)
      const tools = to.project !== legacy && ctx.get?.('kernelProjectTools')
      return reply(res, 200, { sessionId: targetId, directory: from.project.directory, projectId, storeId, writable,
        ...(tools ? { outlineStatus: tools.outlineState?.(targetId, to.project) ?? 'unavailable',
          toolsDiagnostic: tools.diagnostic?.(targetId, to.project) } : {}) })
    } catch {
      return reply(res, 503, { code: 'NATIVE_SCOPE_UNKNOWN', reason: '暂时无法核对项目对话范围。' })
    }
  })

  register('prefix', base + '/assets', async (url, res) => {
    const asset = url.pathname.slice((base + '/assets/').length)
    if (!assets.has(asset)) return reply(res, 404, { reason: '资源不存在' })
    try {
      const path = await realpath(resolve(trustedAssets, asset))
      const within = relative(trustedAssets, path)
      if (!within || isAbsolute(within) || within === '..' || within.startsWith('..' + sep)) {
        return reply(res, 404, { reason: '资源不存在' })
      }
      const type = asset.endsWith('.png') ? 'image/png'
        : asset.endsWith('.webp') ? 'image/webp'
        : asset.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'
      return reply(res, 200, await readFile(path), type)
    } catch {
      return reply(res, 404, { reason: '资源不存在' })
    }
  })

  const reads = new Map()
  const projectReaders = new Map()
  function readersFor(project) {
    const key = JSON.stringify([project.storeId, project.directory])
    if (!projectReaders.has(key)) {
      if (projectReaders.size >= 16) projectReaders.delete(projectReaders.keys().next().value)
      projectReaders.set(key, {
        readSessionBinding: createSessionBindingReader(ctx.sessionPersistence, project),
        readHostResults: createHostResultsReader(ctx.sessionPersistence, project.directory),
      })
    }
    return projectReaders.get(key)
  }

  function readWorkspace(project, sessionId, session, { taskRef, checkRef, workflowAsOf, impact, recordRef, recordAsOf,
    directory, evidence, evidenceAsOf, profileView, contextRender, contextAsOf } = {}) {
    const overview = !taskRef && !impact && !recordRef && !directory && !evidence && !profileView && !contextRender
    const decisions = directory?.kind === branchDecisionDirectory
    const executionDirectory = decisions || ['work-branches', 'work-attempts', 'work-candidates', 'work-checks', 'work-check-items'].includes(directory?.kind)
    const readConfig = taskRef || executionDirectory || evidence ? project.collaborationConfigPath ?? project.configPath : project.configPath
    const key = JSON.stringify([project.storeId, readConfig, sessionId, taskRef, checkRef, workflowAsOf, impact,
      recordRef, recordAsOf, directory, evidence, evidenceAsOf, profileView, contextRender, contextAsOf])
    if (!reads.has(key)) {
      reads.set(key, (async () => {
        const args = ['-B', projection, readConfig]
        if (project.sessionBindingsPath) args.push(project.sessionBindingsPath)
        if (taskRef) args.push('--workflow', JSON.stringify(taskRef))
        if (checkRef) args.push('--workflow-check', JSON.stringify(checkRef))
        if (workflowAsOf != null) args.push('--workflow-as-of', workflowAsOf)
        if (impact) args.push('--impact', JSON.stringify(impact))
        if (recordRef) args.push('--project-record', JSON.stringify(recordRef))
        if (recordAsOf != null) args.push('--project-record-as-of', recordAsOf)
        if (evidence) args.push('--evidence-read', JSON.stringify(evidence))
        if (evidenceAsOf != null) args.push('--evidence-as-of', evidenceAsOf)
        if (profileView) args.push('--profile-view')
        if (contextRender) args.push('--context-render', JSON.stringify(contextRender), '--context-as-of', contextAsOf)
        if (directory) args.push('--project-directory', JSON.stringify(directory))
        if (overview && project !== legacy) args.push('--project-continuity', '--current-conversation', sessionId)
        const source = overview && project !== legacy && observationSources.get(JSON.stringify([project.projectId, project.storeId]))
        if (source) {
          const { sessions, ...basis } = source
          args.push('--skill-observations-source', JSON.stringify({ ...basis, sessionKey: sessions.get(sessionId) ?? null }))
        }
        if (contextRender || decisions || directory?.kind === 'work-session-intent' || collaborationKinds.has(directory?.kind)
          || collaborationRecords.has(recordRef?.object_type)) args.push('--current-conversation', sessionId)
        if (project.workbenchMembershipAdminSession === sessionId
          && (decisions || directory?.kind === 'module-members' || recordRef?.object_type === 'module_member_term')) args.push('--membership-admin')
        let bindings
        if (overview && !project.sessionBindingsPath) {
          const { readSessionBinding } = readersFor(project)
          const binding = await readSessionBinding(sessionId, session).catch(() => ({
            id: sessionId, status: 'unknown', bindingCoverage: 'unknown',
          }))
          args.push('--bindings-stdin')
          bindings = { projectId: project.projectId, storeId: project.storeId, sessions: [binding] }
        }
        const job = execute(config.pythonExecutable, args, {
          cwd: config.repoRoot, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true,
          encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' },
        })
        job.child.stdin.on('error', () => {})
        job.child.stdin.end(bindings ? JSON.stringify(bindings) : undefined)
        const { stdout } = await job
        return JSON.parse(stdout)
      })().finally(() => { reads.delete(key) }))
    }
    return reads.get(key)
  }

  function readInbox(project, sessionId, session, cursor) {
    const reader = createInboxReader({
      resolveInboxScope: () => ({ projectId: project.projectId, sessionKey: sessionId, bindingId: workspacePathKey(project.directory) }),
      sources: [createProjectImpactInboxSource({ resolveImpact: () => ({
        async readImpact({ after, asOfSeq, limit }) {
          if (after == null && asOfSeq == null) {
            return (await readWorkspace(project, sessionId, session)).data?.projectImpact
          }
          return readWorkspace(project, sessionId, session, { impact: { after, as_of_seq: asOfSeq, limit } })
        },
      }) })],
    })
    return reader({ key: 'default', projectId: project.projectId, storeId: project.storeId }, { sessionId, session }, { cursor })
  }

  function publicProject(project) {
    return project ? { name: project.name, directory: project.directory } : null
  }

  function collaborationState(session, project) {
    const tools = ctx.get?.('kernelProjectTools')
    const available = tools?.collaborationAvailable?.(config.projectDataRoot) === true
    const enabled = Boolean(project.collaborationConfigPath)
    let state = 'disabled'
    let reason = '可启用同一项目的受管设计、分支和测试交付。'
    if (!available) {
      state = 'unavailable'
      reason = '当前宿主缺少已绑定的原生分支提供者或版本确认入口。'
    } else if (enabled) {
      const ready = tools.collaborationMounted(session?.header?.id, project)
      state = ready ? 'ready' : 'reload_required'
      reason = ready ? '受管试验工作流已在当前会话加载。验收、审批及交付需要各自的证据。'
        : '协作已启用。请在此目录打开新会话以加载工作流。'
    }
    return { state, can_enable: available && !enabled, reason, qualification: 'test_directory_only',
      testApproval: tools?.testApprovalAvailable?.(session?.header?.id, project) === true ? 'available' : 'unavailable' }
  }

  async function connection(session, resolution = {}) {
    const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : null
    const [workspaceScan, projects] = await Promise.all([
      scanWorkspace(resolution.project?.directory ?? resolution.directory), registeredProjects(config.projectDataRoot),
    ])
    const context = { cwd, workspaceScan, projects }
    if (resolution.detached) return { status: 'unconnected', ...context, project: null, detached: true }
    if (resolution.project) {
      const selected = resolution.project
      const result = { status: 'connected', ...context, project: publicProject(selected) }
      if (selected !== legacy) {
        if (selected.projectId && selected.storeId) {
          result.projectIdentity = { projectId: selected.projectId, storeId: selected.storeId }
        }
        result.managementSession = managementSessionState(selected, session)
        const tools = ctx.get?.('kernelProjectTools')
        result.toolsStatus = tools?.state(session?.header?.id, selected) ?? 'unavailable'
        result.toolsDiagnostic = tools?.diagnostic?.(session?.header?.id, selected) ?? { phase: 'native-service-unavailable' }
        result.outlineStatus = tools?.outlineState?.(session?.header?.id, selected) ?? 'unavailable'
        result.outlineName = tools?.outlineName ?? 'outline'
        result.collaboration = collaborationState(session, selected)
      }
      return result
    }
    const root = legacy ? await stat(legacy.directory).catch(() => null) : null
    const selected = root?.isDirectory() ? publicProject(legacy) : null
    if (!selected && !resolver.registrationEnabled) return { status: 'unavailable', ...context, project: null }
    if (!session) return { status: 'unconnected', ...context, project: selected }
    const status = resolution.directory === null ? 'unknown' : 'unconnected'
    return { status, ...context, project: selected, ...(resolution.canRegister ? { canRegister: true } : {}) }
  }

  if (resolver.registrationEnabled) register('exact', base + '/session-mode', async (url, res, req) => {
    let input
    if (!url.search && req.headers['content-type']?.split(';', 1)[0].trim() === 'application/json') {
      try { input = await readObject(req, 4096) } catch {}
    }
    if (!input || !sessionKey.test(typeof input.session === 'string' ? input.session : '')
      || typeof input.attached !== 'boolean' || typeof input.cwd !== 'string'
      || !['projectId', 'storeId'].every(k => input[k] === null || typeof input[k] === 'string')
      || ((input.projectId === null) !== (input.storeId === null)) || (!input.attached && input.projectId === null)) {
      return reply(res, 400, { code: 'INVALID_INPUT' })
    }
    try {
      const session = await ctx.sessionPersistence.stat(input.session)
      if (session?.header?.id !== input.session || session.header.isSeeded || !rootSession(session)
        || session.header.cwd !== input.cwd) return reply(res, 409, { code: 'SESSION_CHANGED' })
      const service = ctx.get?.('kernelProjectTools')
      if (!service?.setSessionAttached) return reply(res, 503, { reason: '原生项目工具尚未加载。' })
      const scope = await resolver.resolve(session, { includeDetached: true })
      let project = scope.project
      if (input.projectId !== null && (input.projectId !== project?.projectId || input.storeId !== project?.storeId)) {
        return reply(res, 409, { code: 'SCOPE_MISMATCH' })
      }
      if (!project && input.attached && scope.canRegister) project = await resolver.register(session, false)
      if (!project || project === legacy) return reply(res, 409, { reason: '当前目录不能更改项目接入。' })
      await service.setSessionAttached(session, input.attached, project)
      return reply(res, 200, await connection(session, await resolver.resolve(session)))
    } catch { return reply(res, 503, { reason: '未收到完整接入回执，请重新核对当前会话。' }) }
  }, 'POST')

  if (resolver.registrationEnabled) register('exact', base + '/register', async (url, res, req) => {
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
      return reply(res, 400, { reason: '项目登记请求无效' })
    }
    let input
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (Buffer.byteLength(body) > 1024) return reply(res, 413, { reason: '项目登记请求过长' })
      }
      input = JSON.parse(body)
    } catch {
      return reply(res, 400, { reason: '项目登记请求无效' })
    }
    if (!input || typeof input.session !== 'string' || !sessionKey.test(input.session)
      || Object.keys(input).some(key => !['session', 'learningEnabled'].includes(key))
      || (Object.hasOwn(input, 'learningEnabled') && typeof input.learningEnabled !== 'boolean')) {
      return reply(res, 400, { reason: '项目登记需要一个有效会话' })
    }
    try {
      const session = await ctx.sessionPersistence.stat(input.session)
      if (session?.header?.id !== input.session || session.header.isSeeded) {
        return reply(res, 404, { reason: '没有可登记的工作目录' })
      }
      if (!activeSession(input.session)) {
        return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '请在当前未归档会话登记项目。' })
      }
      const project = await resolver.register(session, input.learningEnabled)
      if (!project) return reply(res, 404, { reason: '没有可登记的工作目录' })
      if (project !== legacy) {
        try { await ctx.get?.('kernelProjectTools')?.refreshRegisteredSession?.(session, project) }
        catch { ctx.logger.warn('Kernel project registered; native session tools require a new readiness check.') }
      }
      return reply(res, 200, await connection(session, { project }))
    } catch (error) {
      if (error.code === 'learning_policy_conflict') {
        return reply(res, 409, { code: error.code, reason: '已有未完成的项目登记，请核对原学习选项。' })
      }
      if (error.code === 'needs_attention') {
        return reply(res, 503, { code: error.code, reason: '项目登记需要处理，请核对宿主项目数据。' })
      }
      return reply(res, 503, { reason: '项目登记未确认，请在同一目录重试' })
    }
  }, 'POST')

  function activeSession(sessionId, archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds) {
    return Array.isArray(archived) && !archived.includes(sessionId)
  }

  async function projectImportScope(sessionId, request, known) {
    const denied = (http, status, code, message) => ({http, problem: projectImportProblem(status, code, message)})
    const unavailable = () => denied(404, 'unavailable', 'PROJECT_NOT_BOUND', '当前会话没有可读取的登记工程。')
    const changed = message => denied(409, 'conflict', 'SCOPE_MISMATCH', message)
    const session = known ? known.session : await ctx.sessionPersistence.stat(sessionId)
    if (session?.header?.id !== sessionId || session.header.isSeeded || !rootSession(session)) return unavailable()
    const {project, directory} = known?.resolution ?? await resolver.resolve(session)
    if (!project || workspacePathKey(project.directory) !== workspacePathKey(directory)) return unavailable()
    const {projectId, storeId, configPath} = project
    if (request && (request.project_id !== projectId || request.store_id !== storeId)) {
      return changed('当前项目或 Store 已变化，请重新打开其工作台。')
    }
    const kernel = await projectImportKernelConfig(configPath, projectId, storeId)
    if (!kernel) return changed('宿主配置的项目或 Store 无法核对。')
    const archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds
    const writable = project !== legacy && kernel.allow_commands === true && activeSession(sessionId, archived)
    return {project, archived, snapshot: session, context: {root: directory, projectId, storeId, configPath, sessionId,
      principal: kernel.principal, writable, python: config.pythonExecutable, cwd: config.repoRoot}}
  }

  async function automaticImportScope(sessionId, expected) {
    const scope = await projectImportScope(sessionId, expected && {project_id: expected.projectId, store_id: expected.storeId})
    if (!scope.context?.writable) return null
    const {project, snapshot} = scope
    if (expected && workspacePathKey(expected.directory) !== workspacePathKey(project.directory)) return null
    if (!isImportRootSession(snapshot, project)) return null
    if (!(await readNativeImportScope({session: snapshot}, project, config).catch(() => false))) return null
    return scope
  }

  async function prepareAutomaticImport(project, sessionId) {
    async function executeImport(operation, input) {
      const current = await automaticImportScope(sessionId, project)
      if (!current) return projectImportProblem('unavailable', 'ANALYSIS_SCOPE_UNAVAILABLE', '当前对话暂不可核对工程材料。')
      return importProject(current.context, {operation, input})
    }
    const preview = await executeImport('inspect', {})
    let first = preview
    return {preview, verifyPreview: input => {
      if (!first) return executeImport('inspect', input)
      const prepared = first
      first = null
      return prepared
    }, readSource: input => executeImport('read', input)}
  }

  if (resolver.registrationEnabled) {
    ctx.effect(() => registerImportAnalysisHost(config.projectDataRoot, {
      prepare: prepareAutomaticImport,
      async readPrevious(project, sessionId, beforeTurn) {
        if (!Number.isSafeInteger(beforeTurn) || beforeTurn < 2) return null
        const scope = await automaticImportScope(sessionId, project)
        if (!scope) return null
        const candidate = await verifyInlineCandidate(scope, {beforeTurn})
        return candidate.result.status === 'ready' ? candidate.turn : null
      },
    }), 'native project import preview')
  }

  const inlineImports = new Map()
  const inlinePreviews = new Map()
  const inlineReceipt = (sessionId, input) => ({sessionId, turnId: input.turnId, analysisId: input.analysisId})
  function inlineIdentity(project, sessionId, input) {
    const scope = JSON.stringify([project.projectId, project.storeId, workspacePathKey(project.directory), sessionId])
    const digest = createHash('sha256').update(JSON.stringify([scope, input.analysisId, input.turnId])).digest('hex')
    const receiptDirectory = resolve(config.projectDataRoot, 'import-turn-receipts')
    return {scope, digest, receiptDirectory, path: resolve(receiptDirectory, `${digest}.json`)}
  }

  async function readInlineReceipt(identity, ref) {
    try {
      const info = await lstat(identity.path)
      if (!info.isFile() || info.size > 256 * 1024) throw new Error('invalid import receipt')
      const record = JSON.parse(await readFile(identity.path, 'utf8'))
      if (record.scope !== identity.scope || record.analysisId !== ref.analysisId ||
          record.requestRef?.sessionId !== ref.sessionId || record.requestRef?.turnId !== ref.turnId ||
          !['unknown', 'adopted', 'saved-unbound', 'dismissed'].includes(record.status)) throw new Error('invalid import receipt')
      const {scope, ...result} = record
      return result
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  async function saveInlineReceipt(identity, record) {
    await mkdir(identity.receiptDirectory, {recursive: true})
    const temporary = resolve(identity.receiptDirectory, `${identity.digest}-${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify({scope: identity.scope, ...record}), {flag: 'wx', mode: 0o600})
      await rename(temporary, identity.path)
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    return record
  }

  async function verifyInlineCandidate(scope, input) {
    const {project, context, snapshot} = scope
    const readTurn = latest => readersFor(project).readHostResults.automaticImportTurn(latest, project,
      input.analysisId, input.turnId, input.beforeTurn)
    const turn = await readTurn(snapshot)
    if (turn.state !== 'ready') return {result: {status: turn.state, reason: turn.reason}}
    const preview = await importProject(context, {operation: 'inspect', input: {}})
    if (preview.status !== 'preview') return {result: {status: 'unavailable', issues: preview.issues}}
    if (importInventoryDigest(preview) !== turn.inventoryDigest || preview.analysisBase?.structureId !== turn.base.structureId ||
        preview.analysisBase?.manifestSha256 !== turn.base.manifestSha256) return {result: {status: 'stale'}}
    // An unregistered portable structure receives a tentative logical ID from Core. Keep the
    // checked pin in this host instance so its file plan is identical at review and adoption.
    const key = JSON.stringify([turn.analysisId, turn.inventoryDigest])
    let pin = inlinePreviews.get(key)
    if (!pin) {
      pin = {previewId: preview.previewId, previewToken: preview.previewToken, manifestPath: preview.manifestPath}
      if (inlinePreviews.size >= 64) inlinePreviews.delete(inlinePreviews.keys().next().value)
      inlinePreviews.set(key, pin)
    }
    const {selection, structureIntent} = turn.proposal
    const analysis = {purpose: turn.request, base: turn.base,
      ...(turn.priorStructure ? {priorStructure: turn.priorStructure} : structureIntent ? {structureIntent} : {})}
    const checked = await importProject(context, {operation: 'inspect', input: {...pin, selection}}, {trustedAnalysis: analysis})
    if (checked.status !== 'preview' || checked.analysis?.status !== 'verified') {
      const stale = checked.issues?.some(issue => issue.action === 'reinspect' || issue.code === 'analysis_source_changed')
      return {result: {status: stale ? 'stale' : 'unavailable', issues: checked.issues}}
    }
    const latest = await automaticImportScope(context.sessionId, project)
    if (!latest) return {result: {status: 'unavailable'}}
    const stable = await readTurn(latest.snapshot)
    if (stable.state !== 'ready' || stable.requestSeq !== turn.requestSeq) return {result: {status: 'stale'}}
    const requestRef = {sessionId: context.sessionId, turnId: turn.turn, messageId: String(turn.requestSeq)}
    const {previewToken, ...safePreview} = checked
    const reviewId = createHash('sha256').update(JSON.stringify([turn.analysisId, requestRef, turn.inventoryDigest,
      checked.analysis, checked.candidateMap, checked.fileChanges, checked.structureChanges,
    ])).digest('hex')
    return {result: {status: 'ready', analysisId: turn.analysisId, requestRef, preview: safePreview, reviewId},
      pin, turn, context: latest.context}
  }

  async function actOnInlineCandidate(scope, input) {
    const {project, context} = scope
    if (!automaticImportId(project, context.sessionId, input.analysisId)) return {status: 'unavailable'}
    const ref = inlineReceipt(context.sessionId, input)
    const identity = inlineIdentity(project, context.sessionId, input)
    const previous = await readInlineReceipt(identity, ref)
    if (previous && previous.status !== 'unknown' && previous.status !== 'saved-unbound') return previous
    if (previous?.status === 'saved-unbound') {
      if (input.operation !== 'adopt') return previous
      const {manifestPath, structureId, manifestSha256} = previous.receipt
      const retried = await importProject(context, {operation: 'bind', input: {manifestPath, structureId, manifestSha256}})
      if (retried.binding?.status !== 'bound') return previous
      return saveInlineReceipt(identity, {...previous, status: 'adopted',
        receipt: {...previous.receipt, binding: retried.binding}})
    }
    if (previous && input.operation === 'dismiss') return previous
    const candidate = await verifyInlineCandidate(scope, input)
    const {result, pin} = candidate
    if (result.status !== 'ready') return previous ?? result
    if (input.operation === 'review') return result
    const {requestRef, preview} = result
    if (input.operation === 'source') {
      const evidence = preview.analysis.evidence[input.sourceIndex]
      if (!evidence) return {status: 'unavailable'}
      const read = await importProject(candidate.context, {operation: 'read', input: {...pin,
        path: evidence.doc.path, locator: evidence.doc.locator}})
      if (read.document?.textSha256 !== evidence.doc.textSha256 || read.document?.status !== 'readable') return {status: 'stale'}
      return {status: 'read', analysisId: input.analysisId, requestRef, document: read.document, evidence}
    }
    const receipt = {analysisId: input.analysisId, requestRef}
    if (input.operation === 'dismiss') {
      const result = await saveInlineReceipt(identity, {...receipt, status: 'dismissed'})
      ctx.get?.('kernelProjectTools')?.importAnalysis?.finishAutomatic?.(project, context.sessionId, input.analysisId)
      return result
    }
    if (input.reviewId !== result.reviewId) {
      return {...result, reasonCode: 'REVIEW_PLAN_CHANGED', reason: '文件变更计划已更新，请核对后再采用。'}
    }
    const uncertain = previous ?? await saveInlineReceipt(identity, {...receipt, status: 'unknown'})
    const saved = await importProject(candidate.context, {operation: 'save', input: {...pin,
      operationKey: `inline-${identity.digest}`, selection: preview.analysis.selection}})
    if (saved.status !== 'saved') {
      if (!previous && ['conflict', 'invalid', 'denied'].includes(saved.status)) {
        await unlink(identity.path)
        return {status: saved.status === 'conflict' ? 'stale' : 'unavailable', issues: saved.issues}
      }
      return {...uncertain, issues: saved.issues}
    }
    const adopted = await saveInlineReceipt(identity, {...receipt,
      status: saved.binding?.status === 'bound' ? 'adopted' : 'saved-unbound',
      receipt: {manifestPath: saved.manifestPath, structureId: saved.structure.id,
        manifestSha256: saved.manifestSha256, binding: saved.binding}})
    ctx.get?.('kernelProjectTools')?.importAnalysis?.finishAutomatic?.(project, context.sessionId, input.analysisId)
    return adopted
  }

  if (resolver.registrationEnabled) register('exact', base + '/project-import-turn', async (url, res, req) => {
    const invalid = () => reply(res, 400, projectImportProblem('invalid', 'INVALID_INPUT', '工程分析请求无效。'))
    const sessionId = url.searchParams.get('session')
    if (url.searchParams.size !== 1 || !sessionKey.test(sessionId ?? '') ||
        req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') return invalid()
    let input
    try { input = await readObject(req, 4096) } catch { return invalid() }
    if (!input || !['review', 'source', 'adopt', 'dismiss'].includes(input.operation) ||
        !sessionKey.test(typeof input.analysisId === 'string' ? input.analysisId : '') ||
        !Number.isSafeInteger(input.turnId) || input.turnId < 1 ||
        Object.keys(input).some(key => !['operation', 'analysisId', 'turnId', 'sourceIndex', 'reviewId'].includes(key)) ||
        (Object.hasOwn(input, 'reviewId') && (input.operation !== 'adopt' || typeof input.reviewId !== 'string' ||
          !/^[a-f0-9]{64}$/.test(input.reviewId))) ||
        (input.operation === 'source' ? !Number.isSafeInteger(input.sourceIndex) || input.sourceIndex < 0 || input.sourceIndex >= 128
          : Object.hasOwn(input, 'sourceIndex'))) return invalid()
    try {
      const scope = await automaticImportScope(sessionId)
      if (!scope) return reply(res, 200, {status: 'unavailable'})
      const {scope: key} = inlineIdentity(scope.project, sessionId, input)
      const previous = inlineImports.get(key)
      const result = (previous ?? Promise.resolve()).catch(() => {}).then(() => actOnInlineCandidate(scope, input))
      inlineImports.set(key, result)
      try { return reply(res, 200, await result) }
      finally { if (inlineImports.get(key) === result) inlineImports.delete(key) }
    } catch {
      return reply(res, 503, projectImportProblem('unavailable', 'ANALYSIS_SCOPE_UNVERIFIED', '暂时无法核对这次工程分析。'))
    }
  }, 'POST')

  register('exact', base + '/project-import', async (url, res, req) => {
    const fail = (http, status, code, message) => reply(res, http, projectImportProblem(status, code, message))
    const invalid = () => fail(400, 'invalid', 'INVALID_INPUT', '工程导入请求无效。')
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') return invalid()
    let body
    try { body = await readObject(req, projectImportBodyLimit) } catch { return invalid() }
    if (!body || typeof body.session !== 'string' || !sessionKey.test(body.session)) return invalid()
    const {session: sessionId, ...request} = body
    if (!validateProjectImportRequest(request) || request.project_key !== 'default' || request.operation === 'transfer') return invalid()
    try {
      const scope = await projectImportScope(sessionId, request)
      if (scope.problem) return reply(res, scope.http, scope.problem)
      const {context} = scope
      const {projectId, storeId, writable} = context
      if (isProjectImportMutation(request.operation) && !writable) {
        return fail(403, 'denied', 'PERMISSION_DENIED', '当前宿主会话只可读取工程材料。')
      }
      const result = await importProject(context, request)
      if (request.operation === 'save' && result.status === 'saved') {
        try { await ctx.get?.('kernelProjectTools')?.importAnalysis?.finish?.(scope.project, sessionId, request.input) }
        catch { ctx.logger?.warn('Saved project import; could not retire its native analysis.') }
      }
      return reply(res, 200, {...result, projectId, storeId})
    } catch {
      return fail(503, 'unavailable', 'SCOPE_UNVERIFIED', '暂时无法核对当前登记工程。')
    }
  }, 'POST')

  register('exact', base + '/cross-platform-conversations', async (url, res, req) => {
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
      return reply(res, 400, invalidHandoff)
    }
    let body
    try { body = await readObject(req, crossPlatformRequestBytes) } catch { return reply(res, 400, invalidHandoff) }
    const result = await writeDshCrossPlatformConversation(body, projectImportScope)
    return reply(res, result.http, result.body)
  }, 'POST')

  register('exact', base + '/skill-library', async (url, res, req) => {
    const invalid = () => reply(res, 400, {code: 'INVALID_INPUT', reason: '技能请求无效。'})
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') return invalid()
    let body
    try { body = await readObject(req, 256 * 1024) } catch { return invalid() }
    if (!body || Object.keys(body).length !== 5 || typeof body.session !== 'string' || !sessionKey.test(body.session)
      || typeof body.projectId !== 'string' || typeof body.storeId !== 'string'
      || !['create', 'import'].includes(body.operation) || !body.input || typeof body.input !== 'object' || Array.isArray(body.input)) {
      return invalid()
    }
    try {
      const {session: sessionId, projectId, storeId, operation, input} = body
      const scope = await projectImportScope(sessionId, {project_id: projectId, store_id: storeId})
      if (scope.http === 409) return reply(res, 409, scope.problem)
      if (!scope.context?.writable) {
        return reply(res, 403, {code: 'PERMISSION_DENIED', reason: '请在当前已登记的可写项目会话操作。'})
      }
      const result = await (operation === 'create' ? createProjectSkill : importProjectSkill)(scope.project, input)
      const status = {INVALID_INPUT: 400, PERMISSION_DENIED: 403, SKILL_EXISTS: 409, CATALOG_BUSY: 409}[result.code] ?? 200
      return reply(res, status, result)
    } catch {
      return reply(res, 503, {code: 'SKILL_WRITE_UNCONFIRMED', reason: '暂未确认技能保存结果，请重新读取技能目录。'})
    }
  }, 'POST')

  register('exact', base + '/project-import-analysis', async (url, res, req) => {
    const fail = (http, status, code, message) => reply(res, http, projectImportProblem(status, code, message))
    const invalid = () => fail(400, 'invalid', 'INVALID_INPUT', '工程分析请求无效。')
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') return invalid()
    let body
    try { body = await readObject(req, projectImportBodyLimit) } catch { return invalid() }
    if (!body || typeof body.session !== 'string' || !sessionKey.test(body.session)) return invalid()
    const {session: sessionId, ...request} = body
    const {operation, input} = request
    if (!['capability', 'begin', 'read', 'end'].includes(operation) || !input || typeof input !== 'object' || Array.isArray(input)) return invalid()
    const {analysisId, ...preview} = input
    const previewFields = ['previewId', 'previewToken', 'manifestPath']
    if (Object.keys(preview).some(key => !previewFields.includes(key)) ||
        (operation === 'capability' ? Object.keys(input).length !== 0 : !preview.previewId || !preview.previewToken) ||
        (['read', 'end'].includes(operation) ? typeof analysisId !== 'string' || !sessionKey.test(analysisId) : analysisId !== undefined) ||
        !validateProjectImportRequest({...request, operation: 'inspect', input: preview}) || request.project_key !== 'default') return invalid()
    try {
      const scope = await projectImportScope(sessionId, request)
      if (scope.problem) return reply(res, scope.http, scope.problem)
      const {project, context, archived} = scope
      const {projectId, storeId} = context
      const coordinator = ctx.get?.('kernelProjectTools')?.importAnalysis
      const authorized = context.writable && typeof coordinator?.begin === 'function' && typeof coordinator?.read === 'function'
      if (!authorized) return fail(200, 'unavailable', 'ANALYSIS_UNAVAILABLE', '当前会话未接入可核对的原生工程分析。')
      const target = `xiaobai-project-discussion-${createHash('sha256').update(JSON.stringify([projectId, storeId])).digest('hex').slice(0, 32)}`
      async function currentTarget(archive, allowMissing = false) {
        if (archive.includes(target)) return null
        const snapshot = await ctx.sessionPersistence.stat(target)
        if (!snapshot) return allowMissing ? {snapshot: null} : null
        if (snapshot.header?.id !== target || snapshot.header.isSeeded || !rootSession(snapshot)) return null
        const bound = await resolver.resolve(snapshot)
        return bound.project?.projectId === projectId && bound.project?.storeId === storeId &&
          workspacePathKey(bound.directory) === workspacePathKey(context.root) ? {snapshot} : null
      }
      if (!await currentTarget(archived, true)) {
        return fail(409, 'unavailable', 'ANALYSIS_SCOPE_UNAVAILABLE', '当前项目的原生讨论暂不可核对。')
      }
      if (operation === 'capability') return reply(res, 200, {status: 'available', projectId, storeId, issues: []})
      if (operation === 'end') {
        const result = coordinator.end({project, sessionId, target, input})
        return reply(res, 200, {...result, projectId, storeId, targetSessionId: target, issues: []})
      }
      async function currentAnalysisScope(allowMissing = false) {
        if (ctx.get?.('kernelProjectTools')?.importAnalysis !== coordinator) return null
        const current = await projectImportScope(sessionId, request)
        if (!current.context?.writable || workspacePathKey(current.context.root) !== workspacePathKey(context.root)) return null
        const bound = await currentTarget(current.archived, allowMissing)
        return bound ? {...current, snapshot: bound.snapshot} : null
      }
      const defaultManifest = 'xiaobai.project.json'
      let preparing = operation === 'begin'
      async function coreRequest(operation, {analysis, ...fields} = {}, allowMissing = false) {
        const scopedRequest = {...request, operation, input: {...preview, ...fields}}
        if (!validateProjectImportRequest(scopedRequest) || scopedRequest.input.previewId !== preview.previewId ||
            scopedRequest.input.previewToken !== preview.previewToken ||
            (scopedRequest.input.manifestPath ?? defaultManifest) !== (preview.manifestPath ?? defaultManifest)) {
          return projectImportProblem('conflict', 'ANALYSIS_PREVIEW_CHANGED', '工程分析对应的预览已变化，请重新核对。')
        }
        const current = await currentAnalysisScope(allowMissing)
        if (!current) return projectImportProblem('unavailable', 'ANALYSIS_SCOPE_UNAVAILABLE', '当前项目的原生讨论暂不可核对。')
        const result = await importProject(current.context, scopedRequest, {trustedAnalysis: analysis})
        if (result.previewId === preview.previewId && result.previewToken) result.previewToken = preview.previewToken
        return result
      }
      let result
      if (operation === 'begin') {
        try {
          result = await coordinator.begin({project, sessionId, target, input,
            verifyPreview: value => coreRequest('inspect', value, preparing), readSource: value => coreRequest('read', value)})
        } finally { preparing = false }
      } else {
        result = await coordinator.read({project, sessionId, target, input, validateAnalysis: value => coreRequest('inspect', value),
          readTurn: async startedAt => {
            const current = await currentAnalysisScope(true)
            if (!current) return {state: 'unavailable'}
            return current.snapshot ? readersFor(current.project).readHostResults.importAnalysisTurn(current.snapshot, analysisId, startedAt) : {state: 'pending'}
          }})
      }
      if (!result || typeof result.status !== 'string') return fail(503, 'unavailable', 'ANALYSIS_UNVERIFIED', '暂未收到这次分析的回读结果。')
      return reply(res, 200, {...result, issues: Array.isArray(result.issues) ? result.issues : [], projectId, storeId, targetSessionId: target})
    } catch {
      return fail(503, 'unavailable', 'ANALYSIS_SCOPE_UNVERIFIED', '暂时无法核对这次工程分析。')
    }
  }, 'POST')

  if (resolver.registrationEnabled) register('exact', base + '/collaboration', async (url, res, req) => {
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
      return reply(res, 400, { reason: '项目协作请求无效' })
    }
    let input
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (Buffer.byteLength(body) > 1024) return reply(res, 413, { reason: '项目协作请求过长' })
      }
      input = JSON.parse(body)
    } catch {
      return reply(res, 400, { reason: '项目协作请求无效' })
    }
    if (!input || typeof input.session !== 'string' || !sessionKey.test(input.session)
      || Object.keys(input).some(key => key !== 'session')) {
      return reply(res, 400, { reason: '项目协作需要一个有效会话' })
    }
    try {
      const session = await ctx.sessionPersistence.stat(input.session)
      const { project } = await resolver.resolve(session)
      if (!project || project === legacy) return reply(res, 404, { reason: '当前会话没有自助登记的项目' })
      if (project.collaborationConfigPath) return reply(res, 200, await connection(session, { project }))
      const state = collaborationState(session, project)
      if (!state.can_enable) return reply(res, 503, { reason: state.reason })
      const enabled = await resolver.enableCollaboration(session)
      if (!enabled) return reply(res, 404, { reason: '项目绑定已变化，请重新打开当前项目。' })
      return reply(res, 200, await connection(session, { project: enabled }))
    } catch {
      return reply(res, 503, { reason: '未能核对协作设置，请重新读取连接状态。' })
    }
  }, 'POST')

  if (resolver.registrationEnabled) register('exact', base + '/membership-operator', async (url, res, req) => {
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
      return reply(res, 400, { code: 'INVALID_INPUT' })
    }
    let input
    try { input = await readObject(req, 1024) } catch {}
    const fields = ['session', 'projectId', 'storeId']
    if (!input || Object.keys(input).length !== fields.length || fields.some(field => typeof input[field] !== 'string')
      || !sessionKey.test(input.session)) return reply(res, 400, { code: 'INVALID_INPUT' })
    try {
      const session = await ctx.sessionPersistence.stat(input.session)
      const { project } = await resolver.resolve(session)
      if (!project || project === legacy || session?.header?.id !== input.session || session.header.isSeeded) {
        return reply(res, 404, { code: 'PROJECT_NOT_BOUND' })
      }
      if (project.projectId !== input.projectId || project.storeId !== input.storeId) {
        return reply(res, 409, { code: 'SCOPE_MISMATCH' })
      }
      const enrolled = await resolver.enrollWorkbenchOperator(session)
      if (!enrolled || enrolled.projectId !== project.projectId || enrolled.storeId !== project.storeId) {
        return reply(res, 409, { code: 'SCOPE_MISMATCH' })
      }
      return reply(res, 200, { enrolled: true, projectId: enrolled.projectId, storeId: enrolled.storeId })
    } catch (error) {
      if (error.code === 'membership_operator_conflict') return reply(res, 409, { code: 'OPERATOR_ALREADY_ENROLLED' })
      return reply(res, 503, { code: 'OPERATION_OUTCOME_UNKNOWN' })
    }
  }, 'POST')

  if (resolver.registrationEnabled) register('exact', base + '/branch-adoption-permission', async (url, res, req) => {
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
      return reply(res, 400, { code: 'INVALID_INPUT' })
    }
    let input
    try { input = await readObject(req, 1024) } catch {}
    if (!input || Object.keys(input).length !== 4 || input.confirm !== true || !sessionKey.test(input.session ?? '')
      || typeof input.projectId !== 'string' || typeof input.storeId !== 'string') {
      return reply(res, 400, { code: 'INVALID_INPUT' })
    }
    try {
      const session = await ctx.sessionPersistence.stat(input.session)
      const { project } = await resolver.resolve(session)
      if (!project || project === legacy || workbenchOperator(project, session) !== input.session) {
        return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '请从已登记的项目管理会话确认授权。' })
      }
      if (project.projectId !== input.projectId || project.storeId !== input.storeId) {
        return reply(res, 409, { code: 'SCOPE_MISMATCH' })
      }
      const result = await resolver.enableBranchAdoption(session, project)
      if (result?.problem === 'scope_mismatch') return reply(res, 409, { code: 'SCOPE_MISMATCH' })
      if (result?.problem === 'permission_denied') return reply(res, 403, { code: 'PERMISSION_DENIED' })
      if (result?.problem === 'collaboration_not_enabled') return reply(res, 409, { code: 'CAPABILITY_UNAVAILABLE' })
      const updated = result?.project
      if (updated?.projectId === input.projectId && updated.storeId === input.storeId
        && updated.workbenchBranchDecisionActions?.includes('adopt-work-branch')) {
        return reply(res, 200, { enabled: true, projectId: updated.projectId, storeId: updated.storeId })
      }
    } catch { /* Read back the scoped setting before offering another action. */ }
    return reply(res, 503, { code: 'OPERATION_OUTCOME_UNKNOWN', reason: '暂未确认人工选择权限。请刷新项目。' })
  }, 'POST')

  if (resolver.registrationEnabled) register('exact', base + '/learning', async (url, res, req) => {
    const sessionId = url.searchParams.get('session')
    const cursor = url.searchParams.get('cursor')
    if (!sessionId || !sessionKey.test(sessionId) || url.searchParams.size !== (cursor === null ? 1 : 2)
      || (cursor !== null && (req.method === 'POST' || !cursor || cursor.length > 2048))) {
      return reply(res, 400, { reason: '会话无效' })
    }
    let review
    if (req.method === 'POST') {
      if (req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
        return reply(res, 400, { reason: '经验审核需要 JSON 请求' })
      }
      try {
        const parts = []
        let bytes = 0
        for await (const chunk of req) {
          const part = Buffer.from(chunk)
          bytes += part.length
          if (bytes > 8192) return reply(res, 413, { reason: '经验审核请求过长' })
          parts.push(part)
        }
        review = JSON.parse(Buffer.concat(parts).toString('utf8'))
        if (!review || typeof review !== 'object' || Array.isArray(review)) throw new Error()
        if (review.action === 'set-policy') {
          if (typeof review.enabled !== 'boolean' || !Object.hasOwn(review, 'ref')
            || (review.ref !== null && (typeof review.ref !== 'object' || Array.isArray(review.ref)))) throw new Error()
        } else if (!review.ref) throw new Error()
      } catch {
        return reply(res, 400, { reason: '经验审核请求无效' })
      }
    }
    try {
      const session = await ctx.sessionPersistence.stat(sessionId)
      const { project } = await resolver.resolve(session)
      if (!project || project === legacy) return reply(res, 404, { reason: '会话未绑定到已登记项目' })
      const args = ['-B', learningProjection, project.configPath, project.projectId, project.storeId]
      if (cursor !== null) args.push('--cursor', cursor)
      if (review) args.push('--review')
      const job = execute(config.pythonExecutable, args, {
        cwd: config.repoRoot, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true,
        encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' },
      })
      job.child.stdin.on('error', () => {})
      job.child.stdin.end(review ? JSON.stringify(review) : undefined)
      const result = JSON.parse((await job).stdout)
      if (result.project_id === project.projectId && result.store_id === project.storeId) return reply(res, 200, result)
      const errors = {
        PERMISSION_DENIED: [403, '当前项目未授予经验审核权限'],
        INVALID_INPUT: [400, '经验审核请求无效'],
        SCOPE_MISMATCH: [409, '项目绑定已变，请重新读取'],
        STALE_REVISION: [409, '所见经验版本已变，请重新读取'],
        IDEMPOTENCY_CONFLICT: [409, '该版本已有不同审核提交，请重新读取'],
      }
      if (Object.hasOwn(errors, result.code)) {
        const [status, reason] = errors[result.code]
        return reply(res, status, { code: result.code, reason })
      }
    } catch {
      // Missing replies leave the outcome unknown; the caller can read the ledger again.
    }
    return reply(res, 503, { reason: '项目经验状态暂不可确认，请重新读取' })
  }, ['GET', 'POST'])

  if (resolver.registrationEnabled) register('exact', base + '/continuity', async (url, res, req) => {
    if (url.search || req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/json') {
      return reply(res, 400, { reason: '项目续接请求无效' })
    }
    let input
    try { input = await readObject(req, 64 * 1024) } catch {}
    const action = input?.action
    const keyless = action === 'operation-register' || action === 'operation-list'
    const projectAction = keyless || projectActions.has(action) || operationReads.has(action)
    const fields = action === 'decide-impact' ? ['source', 'basis', 'disposition', 'reason']
      : action === 'attach-result' ? ['task', 'sourceSession', 'endSeq']
        : projectAction ? ['projectId', 'storeId', 'input', ...(keyless ? [] : ['key'])] : null
    if (!fields || typeof input.session !== 'string' || !sessionKey.test(input.session)
      || Object.keys(input).length !== fields.length + 2 || fields.some(key => !Object.hasOwn(input, key))
      || (projectAction && (typeof input.projectId !== 'string' || typeof input.storeId !== 'string'
        || (!keyless && (typeof input.key !== 'string' || !operationKey.test(input.key)))
        || !input.input || typeof input.input !== 'object' || Array.isArray(input.input)
        || (operationReads.has(action) && Object.keys(input.input).length !== 0)))) {
      return reply(res, 400, { reason: '项目续接请求无效' })
    }
    if (action === 'operation-register' && (Object.keys(input.input).length !== 2
      || !projectActions.has(input.input.action) || !input.input.input || typeof input.input.input !== 'object'
      || Array.isArray(input.input.input))) {
      return reply(res, 400, { code: 'INVALID_INPUT', reason: '操作登记无效' })
    }
    if (action === 'operation-list' && Object.keys(input.input).some(field => field !== 'workId')) {
      return reply(res, 400, { code: 'INVALID_INPUT', reason: '操作查询无效' })
    }
    try {
      const session = await ctx.sessionPersistence.stat(input.session)
      const { project } = await resolver.resolve(session)
      if (session?.header?.id !== input.session || !project || project === legacy) {
        return reply(res, 404, { reason: '当前会话没有自助登记的项目' })
      }
      const { session: sessionId, projectId, storeId, ...request } = input
      if (projectAction && (projectId !== project.projectId || storeId !== project.storeId)) {
        return reply(res, 409, { code: 'SCOPE_MISMATCH', reason: '项目绑定已变，请重新打开当前项目。' })
      }
      const mutation = action === 'operation-register' ? request.input.action : action
      const operator = workbenchOperator(project, session)
      if (memberActions.has(mutation) || (operatorActions.has(mutation) && operator !== sessionId)) {
        return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '当前入口未获该协作操作授权。' })
      }
      if (branchDecisions.has(mutation)) {
        const input = action === 'operation-register' ? request.input.input : request.input
        if (!await verifiesDecisionConversation(project, sessionId, session, operator, input?.conversationId)) {
          return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '当前会话无权办理这个对话的分支决定。' })
        }
      }
      if (mutation === 'save-business-module' || mutation === 'patch-business-module') {
        const payload = action === 'operation-register' ? request.input.input : request.input
        if (Object.hasOwn(payload, 'moduleProposal')) {
          const proposal = payload.moduleProposal
          if (!proposal || !await verifiesProjectConversation(project, sessionId, session, proposal.sessionId)) {
            return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '当前会话无权采用所选消息中的模块建议。' })
          }
          const { readHostResults } = readersFor(project)
          const snapshot = await ctx.sessionPersistence.stat(proposal.sessionId)
          const discussion = proposal.sessionId.startsWith('xiaobai-project-discussion-')
          const source = rootSession(snapshot) && await readHostResults.verifyProposalMessage(snapshot, proposal, { module: discussion })
          if (!source) return reply(res, 404, { code: 'SOURCE_UNAVAILABLE', reason: '项目无法核对建议的原消息。' })
          if (discussion && (!source.basisPin || source.basisPin.split('/')[0] !== proposal.requirementRef?.digest)) {
            return reply(res, 409, { code: 'STALE_REVISION', reason: '原模块提案的需求依据已更新，请在原对话重新提出。' })
          }
          if (action !== 'operation-register') request.source = source
        }
      }
      if (mutation === 'import-basis-proposal') {
        const locator = action === 'operation-register' ? request.input.input : request.input
        const archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds
        if (!rootSession(session) || !Array.isArray(archived) || archived.includes(sessionId)
          || archived.includes(locator.sessionId) || !await verifiesProjectConversation(project, sessionId, session, locator.sessionId)) {
          return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '当前会话无权导入此项目对话中的草案。' })
        }
        const snapshot = await ctx.sessionPersistence.stat(locator.sessionId)
        const source = rootSession(snapshot) && await readersFor(project).readHostResults.verifyProposalMessage(snapshot, locator, { basis: true })
        if (!source) return reply(res, 404, { code: 'SOURCE_UNAVAILABLE', reason: '当前项目无法核对已完成的助手提案。' })
        const { basisPin, ...proposal } = source.proposal
        if ((basisPin !== undefined || locator.sessionId.startsWith('xiaobai-project-discussion-')) &&
          basisPin !== [locator.baseRef, locator.intakeRef, locator.expectedDraftRef].map(ref => ref?.digest ?? 'none').join('/')) {
          return reply(res, 409, { code: 'STALE_REVISION', reason: '原提案的项目依据已更新，请在原对话重新整理。' })
        }
        source.proposal = proposal
        if (action !== 'operation-register') request.source = source
      }
      if (request.action === 'attach-work-source' || (request.action === 'save-basis-intake'
        && (Object.hasOwn(request.input, 'sourceSession') || Object.hasOwn(request.input, 'endSeq')))) {
        const { sourceSession, endSeq } = request.input
        if (typeof sourceSession !== 'string' || !sessionKey.test(sourceSession) || !Number.isSafeInteger(endSeq)
          || endSeq < 0) return reply(res, 400, { reason: '会话来源引用无效' })
        if (Object.hasOwn(request.input, 'shareRequest') &&
            (request.action !== 'attach-work-source' || request.input.shareRequest !== true ||
             sessionId !== sourceSession || session.header.isSeeded)) {
          return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '共享原用户输入须由来源会话办理。' })
        }
        const { readHostResults } = readersFor(project)
        const snapshot = await ctx.sessionPersistence.stat(sourceSession)
        request.source = await readHostResults.findSource(snapshot, endSeq)
      }
      if (request.action === 'attach-result') {
        if (!project.collaborationConfigPath) return reply(res, 409, { reason: '请先启用项目协作' })
        const { sourceSession, endSeq } = request
        if (typeof sourceSession !== 'string' || !sessionKey.test(sourceSession) || !Number.isSafeInteger(endSeq)
          || endSeq < 0) return reply(res, 400, { reason: '成果来源引用无效' })
        const { readHostResults } = readersFor(project)
        const snapshot = await ctx.sessionPersistence.stat(sourceSession)
        const source = await readHostResults.find(snapshot, endSeq)
        if (!source) return reply(res, 404, { reason: '当前项目无法核对该成果的原会话' })
        delete request.sourceSession
        delete request.endSeq
        request.result = source
      }
      if (request.action === 'bind-work-conversation') {
        const { sessionId: targetId, clientIntentId } = request.input
        if (typeof targetId !== 'string' || !sessionKey.test(targetId)) return reply(res, 400, { code: 'INVALID_INPUT' })
        const hasIntent = Object.hasOwn(request.input, 'clientIntentId')
        if (hasIntent !== Object.hasOwn(request.input, 'expectedIntentRef')
          || (hasIntent && (typeof clientIntentId !== 'string' || !operationKey.test(clientIntentId)))) {
          return reply(res, 400, { code: 'INVALID_INPUT' })
        }
        if (hasIntent) {
          const workId = request.input.workRef?.object_id
          if (typeof workId !== 'string' || !sessionKey.test(workId)) return reply(res, 400, { code: 'INVALID_INPUT' })
          if (targetId !== nativeConversationId(project, workId, clientIntentId)) {
            return reply(res, 409, { code: 'SOURCE_UNAVAILABLE', reason: '原生会话与这次建会意图的关联标识不一致。' })
          }
        }
        const target = await ctx.sessionPersistence.stat(targetId)
        const bound = await resolver.resolve(target)
        if (target?.header?.id !== targetId || target.header.isSeeded
          || bound.project?.storeId !== project.storeId || bound.project?.projectId !== project.projectId
          || workspacePathKey(bound.directory) !== workspacePathKey(project.directory)) {
          return reply(res, 404, { code: 'SOURCE_UNAVAILABLE', reason: '无法核对这条对话是否属于当前项目。' })
        }
        request.source = { sessionId: targetId, ...(hasIntent ? { clientIntentId } : {}) }
      }
      let configPath = project.configPath
      const membershipAction = ['grant-module-member', 'end-module-member'].includes(mutation)
      if (mutation === 'grant-module-member') {
        const grant = action === 'operation-register' ? request.input.input : request.input
        if (grant.principalId !== 'dsh-workbench-operator' || typeof grant.sessionId !== 'string' || !sessionKey.test(grant.sessionId)) {
          return reply(res, 400, { code: 'INVALID_INPUT' })
        }
        const target = await ctx.sessionPersistence.stat(grant.sessionId)
        const bound = await resolver.resolve(target)
        if (target?.header?.id !== grant.sessionId || target.header.isSeeded || bound.project?.storeId !== project.storeId
          || bound.project?.projectId !== project.projectId) return reply(res, 404, { code: 'SOURCE_UNAVAILABLE' })
      }
      if (request.action === 'link-module-conversation') {
        const { sessionId: nativeId, moduleRef, clientIntentId } = request.input
        if (typeof nativeId !== 'string' || !sessionKey.test(nativeId) || !operationKey.test(moduleRef?.object_id ?? '')
          || !operationKey.test(clientIntentId ?? '')) return reply(res, 400, { code: 'INVALID_INPUT' })
        const target = await ctx.sessionPersistence.stat(nativeId)
        const bound = await resolver.resolve(target)
        if (target?.header?.id !== nativeId || target.header.isSeeded || bound.project?.storeId !== project.storeId
          || bound.project?.projectId !== project.projectId || workspacePathKey(bound.directory) !== workspacePathKey(project.directory)) {
          return reply(res, 404, { code: 'SOURCE_UNAVAILABLE' })
        }
        const workspaceId = `workspace-${createHash('sha256').update(workspacePathKey(bound.directory)).digest('hex')}`
        request.source = { sessionId: nativeId, workspaceId, host: 'dsh',
          correlatesToIntent: nativeId === nativeModuleConversationId(project, operator, moduleRef.object_id, clientIntentId) }
      }
      if (branchDecisions.has(mutation)
        || ['prepare-formal-work', 'create-formal-root', 'prepare-checked-candidate', 'record-attempt-retry'].includes(mutation)) {
        configPath = project.collaborationConfigPath
      }
      if (['seal-combination-package', 'propose-combination'].includes(mutation)) {
        configPath = project.collaborationConfigPath ?? project.configPath
      }
      if (!configPath) return reply(res, 409, { code: 'CAPABILITY_UNAVAILABLE', reason: '请先启用项目协作。' })
      const runRequest = body => runContinuity(config, project, configPath, operator ?? sessionId, body,
        { channel: operator ? 'operator' : 'public', membershipAdmin: membershipAction,
          decisionAdmin: branchDecisions.has(mutation) && operator === sessionId })
      if (request.action === 'end-work' && typeof request.input.workRef?.object_id === 'string') {
        const inventory = await runRequest({ action: 'read-work-sessions', workId: request.input.workRef.object_id })
        if (!Array.isArray(inventory.sessions)) {
          return reply(res, 503, { code: 'REQUIRED_FACT_UNKNOWN', reason: '暂时无法读取工作的对话归属。' })
        }
        const { readHostResults } = readersFor(project)
        request.source = Object.fromEntries(await Promise.all(inventory.sessions.map(async id =>
          [id, await readHostResults.activity(await ctx.sessionPersistence.stat(id))])))
      }
      const result = await runRequest(request)
      if (action === 'claim-work-conversation' && result.status === 'committed' && result.dispatchGranted === true) {
        const nativeSessionId = nativeConversationId(project, request.input.workRef.object_id, request.input.clientIntentId)
        return reply(res, 200, { ...result, nativeSessionId })
      }
      if (action === 'claim-module-conversation' && result.status === 'committed' && result.dispatchGranted === true) {
        const nativeSessionId = nativeModuleConversationId(project, operator, request.input.moduleRef.object_id, request.input.clientIntentId)
        return reply(res, 200, { ...result, nativeSessionId })
      }
      if ((action === 'operation-register' && result.operation) || (action === 'operation-list' && Array.isArray(result.operations))
        || (action === 'operation-acknowledge' && result.acknowledged) || (action === 'operation-cancel' && result.cancelled)) {
        return reply(res, 200, result)
      }
      if (result.status === 'committed' || (request.action === 'operation-status' && result.receipt)) return reply(res, 200, result)
      if (result.code === 'STALE_REVISION') return reply(res, 409, { code: result.code, reason: '依据已改变，请刷新后复核。' })
      if (result.code === 'REFERENCE_NOT_FOUND' || result.code === 'OPERATION_NOT_FOUND') {
        return reply(res, 404, { code: result.code, reason: '尚未核实原操作或来源。' })
      }
      if (result.code === 'SCOPE_MISMATCH' || result.code === 'IDEMPOTENCY_CONFLICT') {
        return reply(res, 409, { code: result.code, reason: '项目范围或原提交内容不一致。' })
      }
      if (result.code === 'PERMISSION_DENIED') return reply(res, 403, { code: result.code, reason: '当前操作未授权。' })
      if (result.code === 'WORK_SESSION_LIMIT') {
        return reply(res, 409, { code: result.code, reason: '这件工作已达到 24 条对话的上限，请先核对已有对话和建会预留。' })
      }
      if (result.code === 'REQUIRED_FACT_UNKNOWN') {
        if (action === 'operation-register' || operationReads.has(action)) {
          return reply(res, 409, { code: result.code, reason: '先核对原操作登记和回执。' })
        }
        return reply(res, 409, { code: result.code, reason: '先核对仍未结算的会话或正式任务。' })
      }
      if (result.code === 'INVALID_INPUT') {
        if (request.action === 'attach-work-source' && !request.source) {
          return reply(res, 404, { code: 'SOURCE_UNAVAILABLE', reason: '当前项目无法核对所选会话片段。' })
        }
        return reply(res, 400, { code: result.code, reason: '项目续接记录无效' })
      }
      return reply(res, 503, { code: result.code ?? 'OPERATION_OUTCOME_UNKNOWN', reason: '保存结果未确认，请核对原操作。' })
    } catch {
      return reply(res, 503, { code: 'OPERATION_OUTCOME_UNKNOWN', reason: '保存结果未确认，请核对原操作。' })
    }
  }, 'POST')

  register('exact', base + '/read', async (url, res) => {
    const sessionId = url.searchParams.get('session')
    const operation = url.searchParams.get('operation')
    if (!(operation === 'project' && sessionId === null)
      && (!sessionId || !sessionKey.test(sessionId))) {
      return reply(res, 400, { reason: '会话无效' })
    }
    if (!['catalog', 'workspace', 'workflow', 'inbox', 'results', 'work-sources', 'project-record', 'project-directory', 'evidence', 'management-session',
        'profile-view', 'context-render', 'error-library', 'skill-library', 'governance-source', 'maintenance-document', 'project-architecture-source',
        'module-records', 'module-record-source', 'operation-list',
        'connection', 'whale-status', 'project'].includes(operation)
      || (!['project-directory', 'project-record', 'workflow', 'evidence', 'context-render'].includes(operation) && url.searchParams.has('asOf'))
      || (operation !== 'workflow' && url.searchParams.has('check'))
      || (operation === 'project' && sessionId !== null)) {
      return reply(res, 422, { reason: '此读取能力尚未接入 DSH' })
    }
    try {
      if (operation === 'project') return reply(res, 200, await connection())
      const session = await ctx.sessionPersistence.stat(sessionId)
      const resolution = await resolver.resolve(session)
      const { project } = resolution
      if (operation === 'connection') {
        if (!session) return reply(res, 404, { reason: '未找到当前会话' })
        return reply(res, 200, await connection(session, resolution))
      }
      if (!project) {
        if (['workspace', 'project-directory', 'project-record', 'maintenance-document', 'project-architecture-source'].includes(operation)) {
          const ineligibleSession = !session || (session.header && !rootSession(session))
          const unboundDirectory = resolution.directory !== null
            && (!resolver.registrationEnabled || resolution.canRegister === true || resolution.detached)
          if (ineligibleSession || unboundDirectory) {
            return reply(res, 404, { code: 'PROJECT_NOT_BOUND', reason: '会话未绑定到可读项目' })
          }
          return reply(res, 503, { reason: '会话的项目绑定暂无法核对' })
        }
        return reply(res, 404, { reason: '会话未绑定到此内核项目' })
      }
      if (operation === 'management-session') {
        if (url.searchParams.size !== 2 || new Set(url.searchParams.keys()).size !== 2) {
          return reply(res, 400, { code: 'INVALID_INPUT', reason: '项目管理会话查询无效。' })
        }
        const state = project === legacy || session?.header?.id !== sessionId ? 'unavailable' : managementSessionState(project, session)
        const targetId = project.workbenchMembershipAdminSession
        const unavailable = () => reply(res, 404, { code: 'MANAGEMENT_SESSION_UNAVAILABLE', reason: '项目管理会话归属暂不可核对。' })
        if (state === 'unavailable') return unavailable()
        if (state === 'available') {
          const target = await ctx.sessionPersistence.stat(targetId)
          if (target?.header?.id !== targetId || target.header.isSeeded || !rootSession(target)) return unavailable()
          const targetBinding = (await resolver.resolve(target)).project
          if (!targetBinding || targetBinding.projectId !== project.projectId || targetBinding.storeId !== project.storeId
            || workspacePathKey(targetBinding.directory) !== workspacePathKey(project.directory)
            || !workbenchOperator(targetBinding, target)) return unavailable()
        }
        return reply(res, 200, { schema: 'project-management-session/1', projectId: project.projectId, storeId: project.storeId,
          state, sessionId: targetId })
      }
      if (operation === 'operation-list') {
        const params = url.searchParams
        const keys = ['operation', 'session', 'projectId', 'storeId', 'workId']
        const projectId = params.get('projectId'), storeId = params.get('storeId'), workId = params.get('workId')
        if (new Set(params.keys()).size !== params.size || [...params.keys()].some(key => !keys.includes(key))
          || !projectId || !storeId || (workId !== null && !operationKey.test(workId))) {
          return reply(res, 400, {code:'INVALID_INPUT', reason:'操作查询无效。'})
        }
        if (session?.header?.id !== sessionId || session.header.isSeeded || !rootSession(session) || project === legacy
          || workspacePathKey(project.directory) !== workspacePathKey(resolution.directory)) {
          return reply(res, 404, {code:'PROJECT_NOT_BOUND', reason:'会话未绑定到可读项目。'})
        }
        if (project.projectId !== projectId || project.storeId !== storeId) {
          return reply(res, 409, {code:'SCOPE_MISMATCH', reason:'项目绑定已变，请重新打开当前项目。'})
        }
        const operator = workbenchOperator(project, session)
        const result = await runContinuity(config, project, project.configPath, operator ?? sessionId,
          {action:'operation-list', projectId, storeId, input:workId === null ? {} : {workId}},
          {channel:operator ? 'operator' : 'public'})
        if (Array.isArray(result.operations)) return reply(res, 200, result)
        const status = {INVALID_INPUT:400, PERMISSION_DENIED:403, SCOPE_MISMATCH:409}[result.code] ?? 503
        return reply(res, status, {code:result.code ?? 'OPERATION_OUTCOME_UNKNOWN', reason:'操作登记暂不可读。'})
      }
      if (operation === 'module-records' || operation === 'module-record-source') {
        const params = url.searchParams
        const source = operation === 'module-record-source'
        const keys = new Set(['session', 'operation', 'projectId', 'storeId', ...(source ? ['path'] : ['node', 'name', 'doc', 'moduleNamespace'])])
        const projectId = params.get('projectId'), storeId = params.get('storeId')
        const nodeId = params.get('node'), moduleName = params.get('name'), docPath = params.get('doc')
        const path = params.get('path')
        const moduleNamespace = params.get('moduleNamespace') ?? undefined
        if (new Set(params.keys()).size !== params.size || [...params.keys()].some(key => !keys.has(key))
          || !projectId || !storeId || projectId.length > 256 || storeId.length > 256
          || (source ? !path || path.length > 1024 : (!nodeId && !moduleName && !docPath)
            || (nodeId !== null && !maintenanceNodeId.test(nodeId))
            || (moduleNamespace !== undefined && !validModuleNamespace(moduleNamespace))
            || (moduleName !== null && (!moduleName.trim() || moduleName.length > 240 || /\p{Cc}/u.test(moduleName)))
            || (docPath !== null && (!docPath || docPath.length > 1024)))) {
          return reply(res, 400, {code: 'INVALID_INPUT', reason: '模块资料查询无效。'})
        }
        if (session?.header?.id !== sessionId || session.header.isSeeded || !rootSession(session)
          || project.projectId !== projectId || project.storeId !== storeId
          || workspacePathKey(project.directory) !== workspacePathKey(resolution.directory)) {
          return reply(res, 404, {code: 'PROJECT_NOT_BOUND', reason: '会话未绑定到可读项目。'})
        }
        const kernel = await readFile(project.configPath, 'utf8').then(raw => JSON.parse(raw.replace(/^\uFEFF/, ''))).catch(() => null)
        if (kernel?.project_id !== projectId || kernel.store_id !== storeId || !Array.isArray(kernel.capabilities)
          || !kernel.capabilities.includes('project.read')) {
          return reply(res, 403, {code: 'PERMISSION_DENIED', reason: '当前项目未授权读取资料。'})
        }
        if (source) {
          const result = await readModuleRecordSource(project.directory, {path, projectId, storeId})
          const http = {INVALID_INPUT: 400, PERMISSION_DENIED: 403, NOT_FOUND: 404}[result.code]
          return http ? reply(res, http, {...result, reason: '项目资料暂不可读。'}) : reply(res, 200, result)
        }
        const data = await readModuleRecords(project.directory, {nodeId, moduleName, docPath, moduleNamespace, projectId, storeId})
        return reply(res, 200, {status: 'available', data})
      }
      const { readHostResults } = readersFor(project)
      if (operation === 'error-library') {
        if (project === legacy) return reply(res, 404, { reason: '历史错误库需要已登记项目。' })
        const result = await errorLibrary(project, url.searchParams.get('cursor'), Number(url.searchParams.get('limit') ?? 12))
        return reply(res, ({ INVALID_INPUT: 400, PERMISSION_DENIED: 403, STALE_REVISION: 409 })[result.code] ?? 200, result)
      }
      if (operation === 'skill-library') {
        if (project === legacy) return reply(res, 404, { reason: 'Skill 目录需要已登记项目。' })
        const result = await skillLibrary(project)
        if (result.writable) {
          const scope = await projectImportScope(sessionId, null, {session, resolution})
          if (scope.http === 409) return reply(res, 409, scope.problem)
          result.writable = scope.context?.writable === true
        }
        return reply(res, result.code === 'PERMISSION_DENIED' ? 403 : 200, result)
      }
      if (operation === 'governance-source') {
        const params = url.searchParams
        const path = params.get('path')
        if (params.size !== 3 || !validGovernanceSource(path)) {
          return reply(res, 400, {code: 'INVALID_INPUT', reason: '来源文件路径无效。'})
        }
        if (session?.header?.id !== sessionId || session.header.isSeeded || !rootSession(session)) {
          return reply(res, 404, {reason: '来源文件暂不可读。'})
        }
        const result = await readGovernanceSource(project, path)
        return reply(res, ({INVALID_INPUT: 400, PERMISSION_DENIED: 403, NOT_FOUND: 404})[result.code] ?? 200, result)
      }
      if (operation === 'catalog') {
        return reply(res, 200, {
          modules: { ...modules, capabilities: null },
          projects: [{ key: 'default', name: project.name, projectId: project.projectId, group: project.directory, access: 'read' }],
          workflow: true,
          inbox: true,
        })
      }
      if (operation === 'inbox') {
        const cursor = url.searchParams.get('cursor') ?? undefined
        if (cursor !== undefined && (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > inboxCursorSchema.maxLength)) {
          return reply(res, 400, { reason: '收件箱游标无效' })
        }
        const data = await readInbox(project, sessionId, session, cursor)
        return reply(res, 200, { status: 'available', data })
      }
      if (operation === 'results' || operation === 'work-sources') {
        const cursor = readHostResultCursor(url.searchParams.get('cursor'))
        if (cursor === null) return reply(res, 400, { reason: '成果游标无效' })
        return reply(res, 200, { status: 'available', data: await readHostResults(session, cursor,
          { includeDialogue: operation === 'work-sources' }) })
      }
      if (operation === 'project-directory') {
        if (project === legacy) return reply(res, 404, { reason: '项目没有业务目录入口。' })
        const directory = projectDirectoryRequest(url.searchParams)
        if (!directory) return reply(res, 400, { code: 'INVALID_INPUT', reason: '项目目录查询无效。' })
        if ((directory.kind === 'work-session-intent' || collaborationKinds.has(directory.kind))
          && (session?.header?.id !== sessionId || session.header.isSeeded)) {
          return reply(res, 404, { code: 'PROJECT_NOT_BOUND', reason: '会话未绑定到可读项目' })
        }
        const operator = workbenchOperator(project, session)
        if (directory.kind === branchDecisionDirectory
          && !await verifiesDecisionConversation(project, sessionId, session, operator, directory.conversation_id)) {
          return reply(res, 403, { code: 'PERMISSION_DENIED', reason: '当前会话无权读取这个对话的分支决定。' })
        }
        if (collaborationKinds.has(directory.kind) && (!operatorDirectoryKinds.has(directory.kind) || operator !== sessionId)) {
          return reply(res, 404, { code: 'REFERENCE_NOT_FOUND', reason: '未找到当前入口可读的协作目录。' })
        }
        const result = await readWorkspace(project, operator ?? sessionId, session, { directory })
        if (result.code === 'PERMISSION_DENIED') return reply(res, 403, { code: result.code, reason: '当前项目未授权读取。' })
        if (result.code === 'INVALID_INPUT') return reply(res, 400, { code: result.code, reason: '项目目录参数或游标无效。' })
        if (result.code === 'REFERENCE_NOT_FOUND') return reply(res, 404, { code: result.code, reason: '这个快照中找不到请求的来源对象。' })
        if (result.code === 'AS_OF_UNAVAILABLE') return reply(res, 409, { code: result.code, reason: '请求的数据快照尚未生成。' })
        if (result.status !== 'available' || result.data?.schema !== 'project-directory/1'
          || result.data.projectId !== project.projectId || result.data.storeId !== project.storeId
          || !directoryMatches(result.data, directory)) {
          return reply(res, 503, { reason: '项目目录暂不可读。' })
        }
        if (directory.kind === 'module-conversation-intent' && result.data.items[0]?.phase === 'dispatched') {
          result.data.items[0].expectedNativeSessionId = nativeModuleConversationId(
            project, operator, directory.module_id, directory.client_intent_id,
          )
        }
        return reply(res, 200, result)
      }
      if (operation === 'project-record') {
        if (project === legacy) return reply(res, 404, { reason: '项目没有普通工作记录入口。' })
        let ref
        const raw = url.searchParams.get('ref')
        try { if (raw && raw.length <= 2048) ref = JSON.parse(raw) } catch {}
        const fields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest']
        if (!ref || Object.keys(ref).length !== fields.length || fields.some(field => typeof ref[field] !== 'string')
          || ref.project_id !== project.projectId || !/^[0-9a-f]{64}$/.test(ref.digest)) {
          return reply(res, 400, { reason: '项目记录引用无效。' })
        }
        const operator = workbenchOperator(project, session)
        if (collaborationRecords.has(ref.object_type) && (!operatorRecordTypes.has(ref.object_type) || operator !== sessionId)) {
          return reply(res, 404, { code: 'REFERENCE_NOT_FOUND', reason: '未找到该记录版本。' })
        }
        const recordAsOf = url.searchParams.get('asOf')
        if (new Set(url.searchParams.keys()).size !== url.searchParams.size
          || (recordAsOf != null && !decimalWatermark.test(recordAsOf))) {
          return reply(res, 400, { code: 'INVALID_INPUT', reason: '正文的快照编号无效。' })
        }
        const result = await readWorkspace(project, operator ?? sessionId, session, { recordRef: ref, recordAsOf })
        if (result.code === 'PERMISSION_DENIED') return reply(res, 403, { code: result.code, reason: '当前项目未授权读取。' })
        if (result.code === 'REFERENCE_NOT_FOUND') return reply(res, 404, { code: result.code, reason: '未找到该记录版本。' })
        if (result.code === 'AS_OF_UNAVAILABLE') return reply(res, 409, { code: result.code, reason: '请求的数据快照尚未生成。' })
        if (result.status !== 'available' || result.data?.schema !== 'project-continuity-record/1'
          || result.data?.projectId !== project.projectId || result.data?.storeId !== project.storeId
          || (recordAsOf != null && result.data.asOf !== recordAsOf.replace(/^0+(?=[0-9])/, ''))
          || fields.some(field => result.data.ref?.[field] !== ref[field])) {
          return reply(res, 503, { reason: '项目记录暂不可读。' })
        }
        return reply(res, 200, result)
      }
      if (operation === 'evidence') {
        const params = url.searchParams
        const evidenceAsOf = params.get('asOf')
        const size = params.get('limit')
        let ref
        const raw = params.get('ref')
        try { if (raw && raw.length <= 2048) ref = JSON.parse(raw) } catch {}
        const validRef = ref?.object_type === 'artifact' && typeof ref.object_id === 'string' && sessionKey.test(ref.object_id)
          && (ref.revision_id == null || typeof ref.revision_id === 'string' && sessionKey.test(ref.revision_id))
          && (ref.project_id == null || ref.project_id === project.projectId)
          && (ref.digest == null || validPin(ref, 'artifact'))
          && Object.keys(ref).every(key => pinFields.includes(key))
        if (!validRef || (size != null && !/^[1-9][0-9]{0,6}$/.test(size)) || Number(size) > 8388608
          || (evidenceAsOf != null && !decimalWatermark.test(evidenceAsOf))
          || new Set(params.keys()).size !== params.size
          || [...params.keys()].some(key => !['operation', 'session', 'ref', 'limit', 'asOf'].includes(key))) {
          return reply(res, 400, { code: 'INVALID_INPUT', reason: '制品证据查询无效。' })
        }
        const evidence = { artifact_ref: ref, ...(size != null ? { max_inline_bytes: Number(size) } : {}) }
        const result = await readWorkspace(project, sessionId, session, { evidence, evidenceAsOf })
        const errorStatus = { INVALID_INPUT: 400, PERMISSION_DENIED: 403, REFERENCE_NOT_FOUND: 404, AS_OF_UNAVAILABLE: 409 }[result.code]
        if (errorStatus) return reply(res, errorStatus, { code: result.code, reason: '制品证据暂不可读。' })
        const source = result.data?.artifact_ref
        if (result.status !== 'available' || result.projectId !== project.projectId || result.storeId !== project.storeId
          || (evidenceAsOf != null && result.asOf !== evidenceAsOf.replace(/^0+(?=[0-9])/, ''))
          || source?.project_id !== project.projectId || source?.object_type !== 'artifact' || source?.object_id !== ref.object_id
          || (ref.revision_id != null && source.revision_id !== ref.revision_id)) {
          return reply(res, 503, { reason: '制品来源无法核对。' })
        }
        return reply(res, 200, result)
      }
      if (operation === 'profile-view' || operation === 'context-render') {
        const profileView = operation === 'profile-view'
        const params = url.searchParams
        const fields = ['operation', 'session', ...(profileView ? [] : ['task', 'workId', 'limit', 'asOf'])]
        if (new Set(params.keys()).size !== params.size || [...params.keys()].some(key => !fields.includes(key))) {
          return reply(res, 400, { code: 'INVALID_INPUT', reason: '项目设置查询无效。' })
        }
        let contextRender, contextAsOf
        if (!profileView) {
          const raw = params.get('task')
          const budget = params.get('limit')
          const workId = params.get('workId')
          contextAsOf = params.get('asOf')
          let taskRef
          try { if (raw && raw.length <= 2048) taskRef = JSON.parse(raw) } catch {}
          if (!sessionKey.test(workId ?? '') || !validPin(taskRef, 'task') || taskRef.project_id !== project.projectId
            || !decimalWatermark.test(contextAsOf ?? '') || !/^[1-9][0-9]{0,3}$/.test(budget ?? '') || Number(budget) > maxContextTokens) {
            return reply(res, 400, { code: 'INVALID_INPUT', reason: '上下文查询的任务引用、快照编号或预算无效。' })
          }
          contextRender = { task_ref: taskRef, work_id: workId, token_budget: Number(budget) }
        }
        const result = await readWorkspace(project, sessionId, session, { profileView, contextRender, contextAsOf })
        const errorStatus = { INVALID_INPUT: 400, PERMISSION_DENIED: 403, REFERENCE_NOT_FOUND: 404,
          AS_OF_UNAVAILABLE: 409, REQUIRED_FACT_UNKNOWN: 409 }[result.code]
        if (errorStatus) return reply(res, errorStatus, { code: result.code, reason: '当前项目设置读取条件尚未满足。' })
        if (result.projectId !== project.projectId || result.storeId !== project.storeId) {
          return reply(res, 503, { reason: '项目设置来源无法核对。' })
        }
        if (result.status === 'unavailable') return reply(res, 200, result)
        const data = result.data
        const valid = result.status === 'available' && (profileView
          ? data?.schema === 'profile.view/1' && Array.isArray(data.claims)
          : data?.schema_version === '2.0.0' && data.project_id === project.projectId
            && data.task_id === contextRender.task_ref.object_id && data.token_budget === contextRender.token_budget
            && data.as_of_seq === contextAsOf.replace(/^0+(?=[0-9])/, '') && typeof data.card === 'string')
        if (!valid) return reply(res, 503, { reason: '项目设置内容无法核对。' })
        return reply(res, 200, result)
      }
      const architectureRead = operation === 'maintenance-document' ? readMaintenanceDocument
        : operation === 'project-architecture-source' ? readProjectArchitectureSource : null
      let nodeId
      if (architectureRead) {
        nodeId = url.searchParams.get('node')
        if (url.searchParams.size !== 3 || !nodeId || nodeId.length > 120 || !maintenanceNodeId.test(nodeId)) {
          return reply(res, 400, { code: 'INVALID_INPUT', reason: '登记节点查询无效。' })
        }
      }
      let taskRef, checkRef, workflowAsOf
      if (operation === 'workflow') {
        workflowAsOf = url.searchParams.get('asOf')
        if (new Set(url.searchParams.keys()).size !== url.searchParams.size
          || (workflowAsOf !== null && !decimalWatermark.test(workflowAsOf))) {
          return reply(res, 400, { code: 'INVALID_INPUT', reason: '执行流的快照编号无效' })
        }
        const raw = url.searchParams.get('task')
        try { if (raw && raw.length <= 2048) taskRef = JSON.parse(raw) } catch {}
        if (!validPin(taskRef, 'task') || taskRef.project_id !== project.projectId) {
          return reply(res, 400, { reason: '任务引用与当前项目不一致' })
        }
        if (url.searchParams.has('check')) {
          const rawCheck = url.searchParams.get('check')
          try { if (rawCheck.length <= 2048) checkRef = JSON.parse(rawCheck) } catch {}
          if (!validPin(checkRef, 'execution_flow_checker_receipt') || checkRef.project_id !== project.projectId) {
            return reply(res, 400, { reason: '检查回执引用无效' })
          }
        }
      }
      const result = await readWorkspace(project, sessionId, session, { taskRef, checkRef, workflowAsOf })
      if (operation === 'workflow') {
        if (result.code === 'PERMISSION_DENIED') return reply(res, 403, { code: result.code, reason: '当前项目未授权读取。' })
        if (result.code === 'INVALID_INPUT') return reply(res, 400, { code: result.code, reason: '工作流参数无效。' })
        if (result.code === 'REFERENCE_NOT_FOUND') return reply(res, 404, { code: result.code, reason: '这个快照中找不到请求的任务。' })
        if (result.code === 'AS_OF_UNAVAILABLE') return reply(res, 409, { code: result.code, reason: '请求的数据快照尚未生成。' })
        if (result.code === 'ARTIFACT_DIGEST_MISMATCH') return reply(res, 409, { code: result.code, reason: '工作流任务摘要无法核对。' })
      }
      if (operation === 'workflow' && result.schema === 'workbench-workflow/1'
        && result.projectId === project.projectId && result.storeId === project.storeId
        && (workflowAsOf == null || result.asOf === workflowAsOf.replace(/^0+(?=[0-9])/, ''))
        && pinFields.every(key => result.taskRef?.[key] === taskRef[key])) {
        return reply(res, 200, result)
      }
      if (result.status !== 'available') {
        return reply(res, 503, { reason: result.reason ?? '项目记录暂不可读' })
      }
      const data = validateWorkspace(result.data, project, { trustedRuntime: true })
      if (!data) return reply(res, 503, { reason: '项目记录暂不可读' })
      if (data.projectContinuity && (data.projectContinuity.schema !== 'project-continuity/1'
        || data.projectContinuity.projectId !== project.projectId
        || data.projectContinuity.storeId !== project.storeId || data.projectContinuity.asOf !== data.asOf)) {
        return reply(res, 503, { reason: '工作记录与请求的项目或快照不一致' })
      }
      if (architectureRead) {
        const document = project === legacy ? null : await architectureRead(project, nodeId)
        return document ? reply(res, 200, { status: 'available', data: document })
          : reply(res, 404, { code: 'REFERENCE_NOT_FOUND', reason: '当前项目没有这份登记资料。' })
      }
      if (operation === 'whale-status') {
        return reply(res, 200, { projectId: project.projectId, storeId: project.storeId,
          status: whaleWorkspaceStatus(data, sessionId) })
      }
      if (data.projectContinuity) {
        const tools = ctx.get?.('kernelProjectTools')
        const outline = tools?.outlineState?.(sessionId, project)
        const diagnostic = tools?.diagnostic?.(sessionId, project)
        const unavailableReason = diagnostic?.phase === 'outline-mount' && diagnostic.code === 'UNSUPPORTED_SCHEMA'
          ? '当前安装版拒绝整理工具的格式。请查看连接详情并核对插件版本。'
          : outline === 'idle' || outline === 'pending'
            ? '整理入口正在等待本会话装配，可刷新连接状态。'
            : diagnostic?.phase === 'unbound-at-activation'
              ? '此会话启动时尚未绑定项目。可打开同项目新会话。'
              : '整理工具当前不可用。请查看连接详情。'
        data.projectContinuity.capabilities['prepare-outline'] = outline === 'ready'
          ? { state: 'available', reason: '可在已绑定的原生会话中请助手整理。' }
          : { state: 'unavailable', reason: unavailableReason }
        const preparation = project.collaborationConfigPath
          ? { state: 'available', reason: '可保存协作准备。正式任务另行创建。' }
          : { state: 'unavailable', reason: '请先启用项目协作。' }
        data.projectContinuity.capabilities['prepare-formal-work'] = preparation
        data.projectContinuity.capabilities['create-formal-root'] = project.collaborationConfigPath
          ? { state: 'available', reason: '可从当前准备创建正式任务，实际运行按原入口。' } : preparation
        data.projectContinuity.capabilities['discard-formal-preparation'] = { state: 'available', reason: '' }
        data.projectContinuity.capabilities['operation-list'] = { state: 'available', reason: '' }
        data.projectContinuity.capabilities['import-basis-proposal'] = { state: 'available', reason: '从当前项目已完成的助手回复核对草案。' }
        const nativeWorkId = data.projectContinuity.nativeBranchDecisionWorkId
        delete data.projectContinuity.nativeBranchDecisionWorkId
        const decisionOperator = workbenchOperator(project, session) === sessionId
        const decisionWorkId = session?.header?.id === sessionId && !session.header.isSeeded ? nativeWorkId : null
        data.projectContinuity.branchDecisionScope = { operator: decisionOperator, workId: decisionWorkId ?? null,
          canEnableAdoption: decisionOperator && Boolean(project.collaborationConfigPath) &&
            !project.workbenchBranchDecisionActions?.includes('adopt-work-branch') }
        for (const action of branchDecisions) {
          const available = (decisionOperator || decisionWorkId) && project.workbenchBranchDecisionActions?.includes(action)
          data.projectContinuity.capabilities[action] = available
            ? { state: 'available', reason: '可在有权限的已绑定工作对话中办理。' }
            : { state: 'unavailable', reason: '当前会话未获分支决定权限。' }
        }
        data.projectContinuity.capabilities['prepare-module-conversation'] = session?.header?.id === sessionId && workbenchOperator(project, session)
          ? { state: 'available', reason: '建会需要当前管理会话持有对应模块的有效成员任期。' }
          : { state: 'unavailable', reason: '请打开已登记的项目管理会话，并核对对应模块的成员任期。' }
        data.projectContinuity.capabilities['propose-combination'] = { state: 'available', reason: '可在已登记项目中提交组合提案。' }
        data.projectContinuity.capabilities['native-rules-workflow'] = tools?.rulesWorkflowMounted?.(sessionId, project)
          ? { state: 'available', reason: '当前原生会话的受管试验工具已声明规则保存、预览和发布。' }
          : { state: 'unavailable', reason: '此会话未声明完整的受管规则办理工具。' }
      }
      if (operation === 'workspace') {
        data.hostResults = await readHostResults(session)
        const portable = data.projectContinuity?.portableProject
        if (portable?.id && portable.structureId) {
          data.projectContinuity.portableProject = {...portable, status: 'bound'}
        }
        const architecture = project === legacy ? null
          : await readWorkspaceArchitecture(config.repoRoot, project).catch(() => null)
        delete data.projectArchitecture
        delete data.maintenanceArchitecture
        Object.assign(data, architecture)
      }
      return reply(res, 200, { status: 'available', data })
    } catch (error) {
      if (error.code === 'needs_attention') {
        return reply(res, 503, { code: error.code, reason: '项目记录无法核对，请检查宿主项目数据。' })
      }
      return reply(res, 503, { reason: '项目记录读取失败' })
    }
  })
}
