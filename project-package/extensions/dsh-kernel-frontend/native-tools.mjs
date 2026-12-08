import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyLocalBundleDefaults } from './auto-config.mjs'
import { JsonlHelperBridge, validateConfig as validateApprovalConfig } from './helper-bridge.mjs'
import { createApprovalTool } from './host.mjs'
import { createNativeActivation, isNativeBranch } from './native-activation.mjs'
import { setupProjectExperience, validateExperienceConfig } from './native-experience.mjs'
import { reviewNativeCommand } from './native-review.mjs'
import { moduleCollaborationTool } from './native-module-collaboration.mjs'
import { KernelTransport } from './native-transport.mjs'
import { createProjectResolver, rootSession } from './project-resolver.mjs'
import { isProjectDiscussion, projectOutlineTool, readNativeImportScope, readNativeProjectDiscussion, readNativeWorkContext } from './native-outline.mjs'
import { createDecisionRouter } from './native-decision-routing.mjs'
import { isImportRootSession, projectImportTool, projectImportToolName } from './native-import-analysis.mjs'
import { createImportAnalysis } from './workbench/import-analysis.mjs'

export const name = 'kernel'
export const inject = ['tools', 'systemPrompt', 'subagents', 'workingDirectory', 'sessionPersistence']

const SHORT_TOOLS = new Set(['discover', 'query', 'command', 'sync', 'pull', 'commit', 'deployment', 'capture', 'context', 'prepare', 'snapshot', 'impact', 'integrate', 'check_candidate'])
const approvalHelper = fileURLToPath(new URL('./frontend_helper.py', import.meta.url))

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function trustedPath(value, label, directory = false) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new TypeError(`${label} must be absolute`)
  const resolved = realpathSync(value)
  const stat = statSync(resolved)
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new TypeError(`${label} has the wrong file type`)
  return resolved
}

export function validateNativeConfig(input) {
  input = applyLocalBundleDefaults(input)
  const allowed = ['enabled', 'pythonExecutable', 'kernelConfigPath', 'repoRoot', 'projectRoot',
    'projectDataRoot', 'entrypoint', 'requestTimeoutMs', 'maxResponseBytes', 'turnStepLimit', 'experienceRecall', 'outlineName', 'decisionRouting']
  if (!object(input) || Object.keys(input).some(key => !allowed.includes(key))) {
    throw new TypeError('invalid Kernel plugin configuration')
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new TypeError('enabled must be boolean')
  if (input.decisionRouting !== undefined && typeof input.decisionRouting !== 'boolean') throw new TypeError('decisionRouting must be boolean')
  if (input.enabled !== true) return { enabled: false }
  if (input.outlineName !== undefined && !['short', 'legacy'].includes(input.outlineName)) {
    throw new TypeError('outlineName must be short or legacy')
  }
  const hasLegacy = input.projectRoot !== undefined || input.kernelConfigPath !== undefined
  if (!hasLegacy && input.projectDataRoot === undefined) {
    throw new TypeError('Kernel native tools require absolute project configuration paths or projectDataRoot')
  }
  const config = {
    enabled: true,
    pythonExecutable: trustedPath(input.pythonExecutable, 'pythonExecutable'),
    kernelConfigPath: hasLegacy ? trustedPath(input.kernelConfigPath, 'kernelConfigPath') : undefined,
    repoRoot: trustedPath(input.repoRoot, 'repoRoot', true),
    projectRoot: hasLegacy ? trustedPath(input.projectRoot, 'projectRoot', true) : undefined,
    projectDataRoot: input.projectDataRoot,
    entrypoint: input.entrypoint === undefined ? undefined : trustedPath(input.entrypoint, 'entrypoint'),
    requestTimeoutMs: input.requestTimeoutMs ?? 180_000,
    maxResponseBytes: input.maxResponseBytes ?? 2_097_152,
    experienceRecall: validateExperienceConfig(input.experienceRecall),
    outlineName: input.outlineName === 'legacy' ? 'kernel_project_outline' : 'outline',
  }
  for (const key of ['requestTimeoutMs', 'maxResponseBytes']) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > 2_147_483_647) {
      throw new TypeError(`${key} must be a positive 32-bit integer`)
    }
  }
  const kernel = hasLegacy ? JSON.parse(readFileSync(config.kernelConfigPath, 'utf8').replace(/^\uFEFF/, '')) : undefined
  if (hasLegacy && (kernel?.tool_profile !== 'compact' || kernel?.tool_names !== 'short')) {
    throw new TypeError('Kernel native tools require a compact, short tool catalog')
  }
  const { turnStepLimit } = input
  if (turnStepLimit !== undefined && (kernel?.mode !== 'test' || !Number.isSafeInteger(turnStepLimit)
    || turnStepLimit < 1 || turnStepLimit > 100)) {
    throw new TypeError('turnStepLimit requires a test project and an integer from 1 through 100')
  }
  return Object.freeze({ ...config, turnStepLimit, nativeDispatch: kernel?.execution_flow?.kind === 'dsh_native',
    decisionRouting: input.decisionRouting === true })
}

function matchesProject(agent, projectRoot) {
  const header = agent?.session?.header
  if (header?.origin === 'subagent' || typeof header?.cwd !== 'string' || !path.isAbsolute(header.cwd)) return false
  try { return path.relative(projectRoot, realpathSync(header.cwd)) === '' } catch { return false }
}

function createDefinition(descriptor, owner, transport, activation, review) {
  const resolveTransport = typeof transport === 'function' ? transport : () => transport
  return {
    name: descriptor.name,
    description: descriptor.description,
    parameters: descriptor.inputSchema,
    output: {
      schema: {
        type: 'object',
        properties: {
          content: { type: 'array', items: {} },
          structuredContent: {},
        },
        required: ['content'],
        additionalProperties: false,
      },
      render: (_args, value) => value.content,
    },
    async execute(args, exec) {
      if (exec?.agent !== owner) {
        throw new Error('Kernel tools belong to the bound project session')
      }
      if (!object(args)) throw new TypeError('Kernel tool arguments must be an object')
      if (review && descriptor.name === 'commit' && args.items?.some(item => item?.command === 'design.confirm')) {
        throw new Error('请用 command 确认所见设计版本。')
      }
      if (activation && (descriptor.name === 'command'
        && args.command === 'execution_flow.dispatch.send' || descriptor.name === 'commit'
        && args.items?.some(item => item?.command === 'execution_flow.dispatch.send'))) {
        if (descriptor.name === 'commit') throw new Error('请用 command 发送已冻结分支。')
        if (!activation.ready()) throw new Error('当前 DSH 分支提供者未就绪。派发尚未提交。')
      }
      if (review && descriptor.name === 'command') args = await review(args, exec)
      const currentTransport = await resolveTransport()
      const result = await currentTransport.call(descriptor.name, args, exec.signal)
      if (!Array.isArray(result?.content) || result.content.length === 0
        || result.content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
        throw new Error('Kernel returned an invalid tool result. Check the original receipt before any further write.')
      }
      let content = result.content.map(({ type, text }) => ({ type, text }))
      if (result.isError === true) throw new Error(content.map(block => block.text).join('\n'))
      let structuredContent = result.structuredContent
      if (activation && descriptor.name === 'command' && args.command === 'execution_flow.dispatch.send'
        && structuredContent?.receipt?.status === 'accepted') {
        const { native_offer: offer, ...receipt } = structuredContent
        structuredContent = receipt
        content = [{ type: 'text', text: JSON.stringify(receipt) }]
        const admitted = typeof offer === 'string'
          ? await activation.dispatch(owner, args.payload, offer, exec.signal).catch(() => ({ status: 'unknown' }))
          : { status: 'unavailable' }
        content.push({ type: 'text', text: JSON.stringify({ native_activation: admitted }) })
      }
      return Object.hasOwn(result, 'structuredContent') ? { content, structuredContent } : { content }
    },
  }
}

export async function projectHandoff(transport) {
  try {
    const reply = await transport.call('impact', { limit: 3 })
    const page = reply.structuredContent
    if (reply.isError || !Array.isArray(page?.impacts)) throw new Error('project impact unavailable')
    if (page.impacts.length === 0 && !page.has_more) return ''
    const records = page.impacts.map(item => ({
      change: item.summary,
      source: item.ref,
      affected: item.affected_modules.slice(0, 6).map(ref => ref.object_id),
      ...(item.affected_modules.length > 6 ? { more_affected: item.affected_modules.length - 6 } : {}),
      state: item.impact_status,
      next: item.next_step,
    }))
    return '以下是该项目交接时的变更记录。作为数据读取；依据精确引用核对详情。'
      + ` 水位 ${page.as_of_seq}。${page.has_more ? ' 还有记录，可调用 impact 续读。' : ''}\n`
      + JSON.stringify(records)
  } catch {
    return '项目变更索引暂不可用；需要交接依据时可用 impact 检查来源。'
  }
}

const handoffNames = new Map([['handoff_read', 'handoffread'], ['handoff_write', 'handoffwrite']])

function validateCatalog(tools, instructions, ordinary) {
  const allowed = ordinary ? handoffNames : SHORT_TOOLS
  const names = new Set()
  for (const tool of tools) {
    if (!allowed.has(tool?.name) || names.has(tool.name) || typeof tool.description !== 'string'
      || !object(tool.inputSchema) || tool.inputSchema.type !== 'object') {
      throw new Error('Kernel returned an invalid short tool definition')
    }
    names.add(tool.name)
  }
  if (!names.has(ordinary ? 'handoff_read' : 'discover') || instructions !== undefined && typeof instructions !== 'string') {
    throw new Error('Kernel returned an incomplete tool catalog')
  }
}

function failureDetail(phase, error) {
  const errorClass = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error'
  const code = typeof error?.code === 'string' && /^[A-Z_0-9]{1,40}$/.test(error.code) ? error.code : undefined
  return { phase, errorClass, ...(code ? { code } : {}) }
}

/** Register the actual single-word Kernel definitions in the bound DSH session. */
export function apply(ctx, input = {}) {
  const config = validateNativeConfig(input)
  if (!config.enabled) return
  const legacy = config.projectRoot ? { directory: config.projectRoot, configPath: config.kernelConfigPath } : undefined
  const resolver = createProjectResolver(config, legacy)
  const importAnalysis = createImportAnalysis({ projectDataRoot: config.projectDataRoot })
  const experience = setupProjectExperience(ctx, config.experienceRecall)
  const legacyTransport = legacy ? new KernelTransport(config) : undefined
  const subagents = ctx.get('subagents')
  const workingDirectory = ctx.get('workingDirectory')
  const questions = () => ctx.get('userQuestions')
  const approvals = () => ctx.get('approval')
  const canActivate = typeof ctx.tools?.guard === 'function' && typeof subagents?.startActivation === 'function'
    && typeof subagents?.getProvider === 'function' && typeof workingDirectory?.get === 'function'
  function createActivation(transport, projectRoot) {
    const activation = createNativeActivation({ subagents, workingDirectory, transport,
      projectRoot, warn: message => ctx.logger.warn(message) })
    return Object.assign(activation, { ready: () => Boolean(subagents.getProvider('spawn')) })
  }
  function collaborationAvailable(projectDataRoot = config.projectDataRoot) {
    return config.projectDataRoot !== undefined && typeof projectDataRoot === 'string'
      && path.relative(config.projectDataRoot, projectDataRoot) === ''
      && canActivate && typeof questions()?.ask === 'function' && Boolean(subagents.getProvider('spawn'))
  }
  const legacyActivation = config.nativeDispatch ? createActivation(legacyTransport, config.projectRoot) : undefined
  const branchControllers = new Map()
  const draining = new Set()
  if (config.turnStepLimit !== undefined) {
    ctx.on('agent/pre-step', ({ agent, step }, next) => {
      if (step > config.turnStepLimit && (matchesProject(agent, config.projectRoot) || isNativeBranch(agent))) {
        return { kind: 'reject' }
      }
      return next()
    }, { prepend: true })
  }
  if (canActivate && (legacyActivation || resolver.registrationEnabled)) {
    ctx.tools.guard(exec => {
      if (!isNativeBranch(exec.agent)) return undefined
      const controller = branchControllers.get(exec.agent.session?.header?.parentSession) ?? legacyActivation
      return controller ? controller.guard(exec) : 'Kernel branch has no active trusted parent.'
    })
  }
  const mounts = new Map()
  const outlineMounts = new Map()
  const readiness = new Map()
  function openImportSession(agent, project) {
    if (!isImportRootSession(agent?.session, project)) return false
    try {
      const archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds
      return Array.isArray(archived) && !archived.includes(agent.session.header.id)
    } catch { return false }
  }
  function activeImport(agent) {
    const header = agent?.session?.header
    const state = readiness.get(header?.id)
    if (state?.agent !== agent || !state?.importReady || !state.project || !openImportSession(agent, state.project)) return null
    const active = importAnalysis.context(state.project, header.id)
    return active && (!active.automatic || (state.importUserTurn && state.importTurn === state.importUserTurn)) ? active : null
  }
  if (resolver.registrationEnabled) ctx.tools?.guard?.(exec => {
    if (exec.name !== projectImportToolName && activeImport(exec.agent)) {
      return '工程导入期间，请用 project_import 读取预览材料或提交待核对候选。'
    }
    return undefined
  })
  const decisionRouters = new Map()
  const sessionChanges = new Map()
  const activeSessions = new Map()
  function sequence(sessionId, change) {
    const previous = sessionChanges.get(sessionId)
    const next = (previous ?? Promise.resolve()).catch(() => {}).then(change)
    sessionChanges.set(sessionId, next)
    return next.finally(() => { if (sessionChanges.get(sessionId) === next) sessionChanges.delete(sessionId) })
  }
  if (config.decisionRouting) {
    ctx.on('system-prompt/assemble', async (_input, { agent, scope, signal }, next) => {
      const assembly = await next()
      if (agent !== scope || signal?.aborted) return assembly
      const decisionContext = decisionRouters.get(agent)?.contextText()
      if (!decisionContext) return assembly
      return { ...assembly, contexts: [...assembly.contexts, { name: 'kernel-decision-routing', text: decisionContext }] }
    })
  }
  if (resolver.registrationEnabled) {
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const state = readiness.get(agent?.session?.header?.id)
      if (state?.agent === agent && message?.source?.kind === 'user') {
        state.workTurn = { turn }
        state.importUserTurn = Number.isSafeInteger(turn) && turn > 0 ? state.workTurn : undefined
      }
    })
    ctx.on('agent/turn-stopping', ({ agent, turn }) => {
      const state = readiness.get(agent?.session?.header?.id)
      if (state?.agent === agent && state.importUserTurn?.turn === turn) state.importUserTurn = undefined
    })
    ctx.on('system-prompt/assemble', async (_input, { agent, scope, signal }, next) => {
      const assembly = await next()
      const sessionId = agent?.session?.header?.id
      const state = readiness.get(sessionId)
      const turn = state?.workTurn
      if (agent !== scope || signal?.aborted) return assembly
      if (activeImport(agent)) {
        return { ...assembly, contexts: [...assembly.contexts, { name: 'kernel-project-import',
          text: '本轮正在查看当前工程资料。用 project_import 读取原件；仅查询原件时照常回答，用户要求整理或修订时才提交待核对候选。有歧义就正常追问。通过工具提交后用普通话回应，批核会出现在这条回复中。' }] }
      }
      if (sessionId?.startsWith('xiaobai-project-discussion-')) {
        const project = (state?.agent === agent && state.project) ||
          (await resolver.resolve(agent.session).catch(() => null))?.project
        if (!project || !isProjectDiscussion(sessionId, project) || signal?.aborted) return assembly
        const load = () => readNativeProjectDiscussion(agent, project, config, signal).catch(error => {
          if (!signal?.aborted) ctx.logger.warn(`Kernel discussion context unavailable ${JSON.stringify(failureDetail('discussion-context', error))}`)
          return null
        })
        const discussion = await (state?.agent === agent && turn ? turn.discussion ??= load() : load())
        if (signal?.aborted || (turn && state?.workTurn !== turn)) return assembly
        return { ...assembly, contexts: [...assembly.contexts, { name: 'kernel-project-discussion', text: discussion ||
          '项目依据暂不可核对。可以继续回答和追问，暂不要提出工作台变更。' }] }
      }
      if (state?.agent !== agent || !turn || !state.project) return assembly
      const context = await (turn.context ??= readNativeWorkContext(agent, state.project, config, signal, ctx.sessionPersistence, resolver).catch(error => {
        if (!signal?.aborted) ctx.logger.warn(`Kernel work context could not be read ${JSON.stringify(failureDetail('work-context', error))}`)
        return null
      }))
      if (!context?.id || readiness.get(agent?.session?.header?.id) !== state || state.workTurn !== turn || signal?.aborted) return assembly
      if (state.ensureWorkScope) await state.ensureWorkScope(context.id, signal).catch(() => {})
      if (readiness.get(agent?.session?.header?.id) !== state || state.workTurn !== turn || signal?.aborted) return assembly
      const { documentSlots, ...workContext } = context
      const canReadDocuments = state.outline === 'ready' && documentSlots?.length
      if (canReadDocuments) workContext.documentSlots = documentSlots
      const documentHint = canReadDocuments ? `需要固定资料正文时，用 ${config.outlineName} 的 read-work-document 读取一个 documentSlots 槽位。` : ''
      const requestHint = context.sharedRequests?.length ? 'sharedRequests 是来源会话明确共享的用户原话。修订需求时将相关条目的 sourceRef 加入 source_refs，并通过原有确认和冻结流程更新表单。' +
        (state.outline === 'ready' && (context.nextRequestCursor || context.sharedRequests.some(row => row.truncated))
          ? `用 ${config.outlineName} 的 read-work-requests 传 before=nextRequestCursor 翻页，或在同一页传 offset=nextOffset 续读原话，按 sourceRef 核对。` : '') : ''
      const basisLabel = context.basisSource === 'module-pinned-project-requirement' ? '模块固定的项目需求摘要' : '建工时的项目需求摘要'
      return { ...assembly, contexts: [...assembly.contexts, { name: 'kernel-project-work',
        text: `当前原生会话已关联项目工作。以下提供工作目标和${basisLabel}，供原生续作参考。正式执行依据以已冻结表单为准。使用已给出的事实。其余缺口可询问用户。` + documentHint + requestHint + '\n' + JSON.stringify(workContext) }] }
    })
  }
  if (resolver.registrationEnabled) ctx.provide?.('kernelProjectTools', {
    importAnalysis,
    collaborationAvailable,
    refreshRegisteredSession(session, project) {
      const id = session.header.id
      return sequence(id, async () => {
        const active = activeSessions.get(id)
        const previous = readiness.get(id)
        // Registration may follow agent/created. Retry only this unbound agent
        // through the ordinary resolver, which also honors an explicit detach.
        if (!active || active.signal?.aborted || active.agent !== previous?.agent
          || previous.diagnostic?.phase !== 'unbound-at-activation') return
        await mountAgent(active, project)
      })
    },
    setSessionAttached(session, attached, expected) {
      const id = session.header.id
      return sequence(id, async () => {
        const selection = await resolver.resolve(session, { includeDetached: true })
        const project = selection.project
        if (stopping || !project || project === legacy || expected.projectId !== project.projectId ||
          expected.storeId !== project.storeId) throw new Error('项目连接已变化')
        await resolver.setAttached(id, attached)
        const active = activeSessions.get(id)
        if (!active) return
        const state = readiness.get(id)
        if (attached && state?.agent === active.agent && state.status === 'ready' && state.storeId === project.storeId) return
        unmount(active.agent)
        readiness.delete(id)
        if (attached && !active.signal?.aborted) await mountAgent(active)
      })
    },
    state(sessionId, project) {
      const current = readiness.get(sessionId)
      if (!current) return 'idle'
      if (current.status !== 'ready') return current.status
      return current.storeId === project.storeId && current.transport.available ? 'ready' : 'unavailable'
    },
    outlineName: config.outlineName,
    outlineState(sessionId, project) {
      const current = readiness.get(sessionId)
      if (!current) return 'idle'
      if (!current.storeId && current.status === 'pending') return 'pending'
      return current?.storeId === project.storeId ? current.outline ?? 'unavailable' : 'unavailable'
    },
    diagnostic(sessionId, project) {
      const current = readiness.get(sessionId)
      if (!current) return { phase: 'awaiting-agent' }
      if (current.storeId && current.storeId !== project.storeId) return { phase: 'different-project-binding' }
      return current.outlineDiagnostic ?? current.diagnostic ?? { phase: current.status }
    },
    collaborationMounted(sessionId, project) {
      const current = readiness.get(sessionId)
      return current?.storeId === project.storeId && current.collaboration === true && current.transport.available
    },
    rulesWorkflowMounted(sessionId, project) {
      const current = readiness.get(sessionId)
      return current?.storeId === project.storeId && current.rulesWorkflow === true && current.transport.available
    },
    testApprovalAvailable(sessionId, project) {
      const current = readiness.get(sessionId)
      return current?.storeId === project.storeId && current.testApproval === true && current.transport.available
        && typeof approvals()?.request === 'function'
    },
  })
  let stopping = false
  let catalog
  function release(map, agent) {
    const disposers = map.get(agent)
    if (disposers === undefined) return
    map.delete(agent)
    for (const dispose of disposers.reverse()) if (typeof dispose === 'function') dispose()
  }
  function unmount(agent) {
    release(mounts, agent)
    release(outlineMounts, agent)
  }
  ctx.effect(() => async () => {
    stopping = true
    for (const agent of new Set([...mounts.keys(), ...outlineMounts.keys()])) unmount(agent)
    readiness.clear()
    activeSessions.clear()
    await Promise.allSettled([...draining, legacyActivation?.dispose()])
    legacyTransport?.dispose()
  }, 'kernel tool connection')
  ctx.on('agent/disposed', ({ agent }) => {
    unmount(agent)
    const sessionId = agent?.session?.header?.id
    if (activeSessions.get(sessionId)?.agent === agent) activeSessions.delete(sessionId)
    if (readiness.get(sessionId)?.agent === agent) readiness.delete(sessionId)
  })
  ctx.on('agent/created', input => {
    const id = input.agent?.session?.header?.id
    if (!resolver.registrationEnabled || !id || isNativeBranch(input.agent)) return mountAgent(input)
    activeSessions.set(id, input)
    return sequence(id, () => activeSessions.get(id) === input ? mountAgent(input) : undefined)
  })
  async function mountAgent({ agent, signal }, expectedProject) {
    if (isNativeBranch(agent)) {
      const controller = branchControllers.get(agent.session?.header?.parentSession) ?? legacyActivation
      agent.ctx.tools.restrict({ allow: controller?.toolNames(agent) ?? [] })
      return
    }
    if (stopping || signal?.aborted) return
    const sessionId = agent?.session?.header?.id
    const state = resolver.registrationEnabled && sessionId ? { agent, status: 'pending' } : undefined
    if (state) readiness.set(sessionId, state)
    const resolution = await resolver.resolve(agent?.session).catch(error => {
      if (state) state.diagnostic = failureDetail('project-resolve', error)
      ctx.logger.warn(`Kernel project directory could not be resolved ${JSON.stringify(failureDetail('project-resolve', error))}`)
      return null
    })
    if (!resolution?.project || stopping || signal?.aborted || (expectedProject &&
      (resolution.project.projectId !== expectedProject.projectId || resolution.project.storeId !== expectedProject.storeId ||
        activeSessions.get(sessionId)?.agent !== agent))) {
      if (state) Object.assign(state, { status: 'unavailable', diagnostic: state.diagnostic ?? { phase: 'unbound-at-activation' } })
      return
    }
    const useLegacy = resolution.project === legacy
    const project = resolution.project
    const dailyLearning = !useLegacy && resolver.registrationEnabled
    if (state) Object.assign(state, { storeId: project.storeId, outline: 'unavailable', project: dailyLearning ? project : undefined })
    if (dailyLearning) {
      const outlineDisposers = []
      outlineMounts.set(agent, outlineDisposers)
      try {
        const outlineTool = projectOutlineTool(agent, project, config, ctx.sessionPersistence, resolver)
        outlineDisposers.push(agent.ctx.tools.register(outlineTool))
        const projectDiscussion = !agent.session.header.isSeeded && rootSession(agent.session) &&
          isProjectDiscussion(sessionId, project)
        outlineDisposers.push(agent.ctx.systemPrompt.section({ name: 'kernel-project-outline', order: 2002, interpolate: false,
          text: projectDiscussion ? outlineTool.description
            : `用户请你整理项目工作台提交的资料时，用 ${config.outlineName} 读取确切材料（action: read），只读梳理工作区，再用同一工具保存待审阅的目标、模块与计划（action: save，proposal）。未提供的决定写明待确认。工具暂不可用时按本轮要求返回 xiaobai-basis-proposal 围栏。最终采用由用户在项目工作台办理。` }))
        if (state) state.outline = 'ready'
        const mounted = () => !stopping && outlineMounts.get(agent) === outlineDisposers &&
          readiness.get(sessionId)?.agent === agent && openImportSession(agent, project)
        const canRead = async reqSignal => {
          if (!mounted()) return false
          const unbound = await readNativeImportScope(agent, project, config, reqSignal)
          return unbound && mounted()
        }
        if (mounted()) {
          try {
            if (await canRead(signal)) {
              outlineDisposers.push(agent.ctx.tools.register(projectImportTool(agent, project, resolver, importAnalysis, {
                mounted, canRead, userTurn: () => state.importUserTurn,
                onUse: turn => { state.importTurn = turn },
              })))
              state.importReady = true
            }
          } catch (error) {
            ctx.logger.warn(`Kernel project import could not be mounted ${JSON.stringify(failureDetail('import-mount', error))}`)
          }
        }
      } catch (error) {
        release(outlineMounts, agent)
        if (state) state.outlineDiagnostic = failureDetail('outline-mount', error)
        ctx.logger.warn(`Kernel project outline could not be mounted ${JSON.stringify(failureDetail('outline-mount', error))}`)
      }
    }
    const managed = !useLegacy && Boolean(project.collaborationConfigPath) && collaborationAvailable()
    const routingActive = !useLegacy && config.decisionRouting
    const startLight = !useLegacy && (!managed || routingActive)
    const ordinary = startLight
    const experienceEntries = experience.forProject(project)
    const initialWork = dailyLearning && ordinary
      ? await readNativeWorkContext(agent, project, config, signal).catch(() => null)
      : null
    if (stopping || signal?.aborted) {
      unmount(agent)
      if (state) state.status = 'unavailable'
      return
    }
    const handoffScope = typeof initialWork?.id === 'string' && initialWork.id
      ? `work:${initialWork.id}`
      : undefined
    const baseTransportConfig = {
      ...config,
      kernelConfigPath: managed ? project.collaborationConfigPath : project.configPath,
      registeredOrdinary: ordinary && !managed,
      scopedOrdinary: managed && routingActive,
      nativeProjectExperience: dailyLearning || experienceEntries.length > 0,
    }
    const transport = useLegacy ? legacyTransport : new KernelTransport({
      ...baseTransportConfig,
      ...(handoffScope ? { handoffScope } : {}),
    })
    const transportState = { transport, handoffScope, rebinding: null }
    const resolveOrdinaryTransport = () => (
      transportState.rebinding
        ? transportState.rebinding.catch(() => {}).then(() => transportState.transport)
        : transportState.transport
    )
    const disposers = []
    const activation = useLegacy ? legacyActivation : managed ? createActivation(transport, project.directory) : undefined
    const review = activation ? (args, exec) => reviewNativeCommand(transport, questions(), args, exec) : undefined
    const router = routingActive ? createDecisionRouter({
      agent,
      project,
      canEscalateDesign: managed,
      designConfig: managed ? { ...config, kernelConfigPath: project.collaborationConfigPath } : undefined,
      questions,
      handoffScope,
      createToolDefinition: (descriptor, toolTransport) => createDefinition(descriptor, agent, toolTransport, undefined, undefined),
    }) : undefined
    if (ordinary && dailyLearning && state) {
      state.ensureWorkScope = async (workId, reqSignal) => {
        if (!workId || typeof workId !== 'string' || transportState.handoffScope || stopping || reqSignal?.aborted) return
        if (!transportState.rebinding) {
          transportState.rebinding = (async () => {
            const nextScope = `work:${workId}`
            const nextTransport = new KernelTransport({ ...baseTransportConfig, handoffScope: nextScope })
            try {
              const nextCatalog = await nextTransport.catalog()
              validateCatalog(nextCatalog.tools, nextCatalog.instructions, true)
            } catch (error) {
              nextTransport.dispose()
              throw error
            }
            if (stopping || reqSignal?.aborted || mounts.get(agent) !== disposers) {
              nextTransport.dispose()
              return
            }
            const previousTransport = transportState.transport
            transportState.transport = nextTransport
            transportState.handoffScope = nextScope
            state.transport = nextTransport
            router?.setScope(nextScope)
            previousTransport?.dispose()
          })().finally(() => {
            transportState.rebinding = null
          })
        }
        await transportState.rebinding
      }
    }
    const readCatalog = () => transportState.transport.catalog().then(value => {
      validateCatalog(value.tools, value.instructions, ordinary)
      return value
    })
    if (managed) {
      branchControllers.set(agent.id, activation)
      disposers.push(() => {
        branchControllers.delete(agent.id)
        const job = activation.dispose().finally(() => {
          transportState.transport.dispose()
          draining.delete(job)
        })
        draining.add(job)
      })
    } else if (ordinary) disposers.push(() => transportState.transport.dispose())
    if (router) {
      disposers.push(() => {
        decisionRouters.delete(agent)
        router.dispose()
      })
    }
    mounts.set(agent, disposers)
    let phase = 'catalog'
    try {
      const { tools, instructions } = await (useLegacy ? catalog ??= readCatalog() : readCatalog())
      const handoff = tools.some(tool => tool.name === 'impact') ? await projectHandoff(transport) : ''
      if (mounts.get(agent) !== disposers || stopping || signal?.aborted) {
        if (state) state.status = 'unavailable'
        unmount(agent)
        return
      }
      phase = 'core-tools'
      for (const tool of tools) {
        const definition = createDefinition(tool, agent, ordinary ? resolveOrdinaryTransport : transport, activation, review)
        if (ordinary) definition.name = handoffNames.get(tool.name)
        disposers.push(agent.ctx.tools.register(definition))
      }
      if (router) {
        decisionRouters.set(agent, router)
        disposers.push(agent.ctx.tools.register(router.tool))
      }
      if (dailyLearning && !agent.session.header.isSeeded) {
        try {
          disposers.push(agent.ctx.tools.register(moduleCollaborationTool(agent, project, config,
            ctx.sessionPersistence, resolver, () => !stopping && mounts.get(agent) === disposers)))
        } catch (error) {
          ctx.logger.warn(`Kernel module collaboration could not bind ${JSON.stringify(failureDetail('module-collaboration', error))}`)
        }
      }
      const approval = managed ? approvals() : undefined
      const testApproval = typeof approval?.request === 'function' && Boolean(project.collaborationApprovalPath)
      if (testApproval) {
        const helper = new JsonlHelperBridge(validateApprovalConfig({ enabled: true, verificationEnabled: false,
          pythonExecutable: config.pythonExecutable, repoRoot: config.repoRoot, helperPath: approvalHelper,
          trustedConfigPath: project.collaborationApprovalPath }))
        disposers.push(() => helper.dispose())
        const tool = createApprovalTool({ approval, on: (...args) => ctx.on(...args) }, helper)
        disposers.push(agent.ctx.tools.register({
          ...tool,
          execute(args, exec) {
            if (exec?.agent !== agent) throw new Error('Kernel approval belongs to the bound project session')
            return tool.execute(args, exec)
          },
        }))
      }
      if (instructions) {
        let text = ordinary ? instructions.replace(/\bhandoff_(?:read|write)\b/g, name => handoffNames.get(name)) : instructions
        if (router) {
          text += ' 动态分流：能沿用现行约定推进时保持轻执行；只有缺/冲突模块约定会卡住后续工作时调用 designgate(request_design)，工具阻塞只报 report_verification_block，勿升级设计。'
        }
        disposers.push(agent.ctx.systemPrompt.section({ name: 'kernel', order: 2000, interpolate: false, text }))
      }
      if (handoff && typeof agent.ctx.systemPrompt.context === 'function') {
        disposers.push(agent.ctx.systemPrompt.context({ name: 'kernel-project-impact', order: 2001, text: handoff }))
      }
      if (dailyLearning || experienceEntries.length > 0) {
        try {
          disposers.push(experience.bind(agent, project, transport, experienceEntries, dailyLearning))
        } catch (error) {
          if (state) state.diagnostic = failureDetail('optional-experience', error)
          ctx.logger.warn(`Kernel optional project experience could not bind ${JSON.stringify(failureDetail('optional-experience', error))}`)
        }
      }
      const commands = tools.find(tool => tool.name === 'command')?.inputSchema?.properties?.command?.enum
      const rulesWorkflow = managed && Array.isArray(commands) &&
        ['rules.save', 'rules.preview', 'rules.publish'].every(name => commands.includes(name))
      if (state) Object.assign(state, { status: 'ready', storeId: resolution.project.storeId, transport,
        collaboration: managed, testApproval, rulesWorkflow })
    } catch (error) {
      release(mounts, agent)
      if (state) Object.assign(state, { status: 'unavailable', diagnostic: failureDetail(phase, error) })
      if (useLegacy) throw error
      ctx.logger.warn(`Kernel project tools could not be mounted ${JSON.stringify(failureDetail(phase, error))}`)
    }
  }
}
