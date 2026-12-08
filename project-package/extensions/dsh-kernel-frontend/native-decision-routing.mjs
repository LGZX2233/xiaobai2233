import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { KernelTransport } from './native-transport.mjs'

const OBJECT_REF_FIELDS = ['project_id', 'object_type', 'object_id', 'revision_id']
const DESIGN_ACTIONS = ['report_verification_block', 'request_design', 'respond_board', 'settle_design']
const WORKSPACE_MODES = ['inherit', 'share', 'branch']
const BOARD_MAX_ROUNDS = 2

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function normalizeModuleName(value) {
  return value.trim().replace(/^@+/, '')
}

function formatMention(value) {
  return `@${normalizeModuleName(value)}`
}

function structured(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
}

function invalidInput(message, details = {}) {
  return structured({ status: 'invalid_input', code: 'INVALID_INPUT', message, ...details })
}

function validateDecisionRef(ref, expectedProjectId) {
  if (!isObject(ref)) return 'decision_ref must be an object'
  const keys = Object.keys(ref)
  if (keys.length !== OBJECT_REF_FIELDS.length || OBJECT_REF_FIELDS.some(field => !isNonEmptyString(ref[field]))) {
    return 'decision_ref must contain non-empty project_id, object_type, object_id, and revision_id'
  }
  if (ref.project_id !== expectedProjectId) {
    return 'decision_ref.project_id does not match the active project'
  }
  return null
}

function validateAndNormalizeSlices(rawSlices, defaultModules, defaultAcceptance, decisionRef) {
  if (rawSlices !== undefined) {
    if (!Array.isArray(rawSlices) || rawSlices.length === 0) {
      return { error: 'module_slices must be a non-empty array when provided' }
    }
    const defaultWorkspace = rawSlices.length > 1 ? 'share' : 'inherit'
    const normalized = []
    for (const item of rawSlices) {
      if (!isObject(item) || !isNonEmptyString(item.module)) {
        return { error: 'each module_slice requires a non-empty module name' }
      }
      if (!Array.isArray(item.owns) || item.owns.length === 0 || item.owns.some(p => !isNonEmptyString(p))) {
        return { error: `module_slice for ${item.module} requires a non-empty owns array (what it owns)` }
      }
      if (!isNonEmptyString(item.done_when)) {
        return { error: `module_slice for ${item.module} requires non-empty done_when (what done looks like)` }
      }
      const ws = item.workspace === undefined ? defaultWorkspace : item.workspace
      if (!WORKSPACE_MODES.includes(ws)) {
        return { error: `module_slice workspace must be one of ${WORKSPACE_MODES.join(', ')}` }
      }
      const modName = normalizeModuleName(item.module)
      normalized.push({
        module: modName,
        mention: formatMention(modName),
        owns: item.owns.map(p => p.trim()),
        done_when: item.done_when.trim(),
        workspace: ws,
        mode: 'light',
        decision_ref: { ...decisionRef },
      })
    }
    return { slices: normalized }
  }
  if (!Array.isArray(defaultModules) || defaultModules.length === 0) {
    return { slices: [] }
  }
  const defaultWorkspace = defaultModules.length > 1 ? 'share' : 'inherit'
  const doneWhen = isNonEmptyString(defaultAcceptance)
    ? defaultAcceptance.trim()
    : 'Pass module acceptance against pinned decision_ref'
  return {
    slices: defaultModules.map(mod => {
      const modName = normalizeModuleName(mod)
      return {
        module: modName,
        mention: formatMention(modName),
        owns: [modName],
        done_when: doneWhen,
        workspace: defaultWorkspace,
        mode: 'light',
        decision_ref: { ...decisionRef },
      }
    }),
  }
}

function buildSpecificTradeoffQuestion(args) {
  if (isNonEmptyString(args.tradeoff_question)) return args.tradeoff_question.trim()
  const parties = args.dependent_parties.map(item => item.trim()).join('、')
  return `在「${args.missing_or_conflicting_contract.trim()}」约定下（影响 ${parties}，卡住步骤：${args.blocked_step.trim()}），你希望采用哪一种具体业务/模块边界方案？`
}

const MODULE_SLICE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['module', 'owns', 'done_when'],
  properties: {
    module: { type: 'string', minLength: 1 },
    owns: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    done_when: { type: 'string', minLength: 1 },
    workspace: { type: 'string', enum: WORKSPACE_MODES },
  },
}

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: DESIGN_ACTIONS },
    missing_or_conflicting_contract: { type: 'string', minLength: 1 },
    dependent_parties: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    blocked_step: { type: 'string', minLength: 1 },
    failure_kind: { type: 'string', enum: ['contract_gap', 'tool_or_environment'] },
    requires_user_tradeoff: { type: 'boolean' },
    tradeoff_question: { type: 'string', minLength: 1 },
    tradeoff_options: { type: 'array', items: { type: 'string', minLength: 1 } },
    work_id: { type: 'string', minLength: 1 },
    tool_or_check: { type: 'string', minLength: 1 },
    reason: { type: 'string', minLength: 1 },
    unverified_scope: { type: 'string', minLength: 1 },
    from_module: { type: 'string', minLength: 1 },
    proposal: { type: 'string', minLength: 1 },
    decision_summary: { type: 'string', minLength: 1 },
    decision_ref: {
      type: 'object',
      additionalProperties: false,
      required: OBJECT_REF_FIELDS,
      properties: Object.fromEntries(OBJECT_REF_FIELDS.map(field => [field, { type: 'string', minLength: 1 }])),
    },
    affected_modules: { type: 'array', items: { type: 'string', minLength: 1 } },
    acceptance_check: { type: 'string', minLength: 1 },
    module_slices: { type: 'array', minItems: 1, items: MODULE_SLICE_SCHEMA },
  },
}

/**
 * Decision-unit dynamic router: starts sessions light, escalates only on unmet
 * module contracts (never on tool/ACL failures), and returns to light once settled.
 */
export function createDecisionRouter({
  agent,
  project,
  canEscalateDesign,
  designConfig,
  questions,
  handoffScope,
  createToolDefinition,
  transportFactory = cfg => new KernelTransport(cfg),
}) {
  let mode = 'light'
  let activeDesign = null
  let pendingTradeoff = null
  const stateFile = typeof project?.configPath === 'string' && project.configPath
    ? join(dirname(project.configPath), 'decision-routing-state.v1.json')
    : null
  let scopeKey = typeof handoffScope === 'string' && handoffScope.length > 0 ? handoffScope : 'project'
  function readStateFile() {
    if (!stateFile) return null
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (!isObject(parsed) || parsed.version !== 1
        || parsed.projectId !== (project?.projectId ?? null)
        || parsed.storeId !== (project?.storeId ?? null)
        || !isObject(parsed.scopes)) {
        return null
      }
      return parsed
    } catch {
      return null
    }
  }
  const initialScopeState = readStateFile()?.scopes?.[scopeKey]
  const settledDecisions = Array.isArray(initialScopeState?.settledDecisions)
    ? initialScopeState.settledDecisions
      .filter(item => isObject(item) && isNonEmptyString(item.contract_key) && isObject(item.decision_ref))
      .map(item => ({ ...item }))
    : []
  const verificationBlocks = Array.isArray(initialScopeState?.verificationBlocks)
    ? initialScopeState.verificationBlocks
      .filter(item => isObject(item) && isNonEmptyString(item.tool_or_check) && isNonEmptyString(item.unverified_scope))
      .map(item => ({ ...item }))
    : []
  const boardPosts = new Map()

  function setScope(nextScope) {
    if (typeof nextScope !== 'string' || !nextScope || nextScope === scopeKey) return false
    scopeKey = nextScope
    const nextState = readStateFile()?.scopes?.[scopeKey]
    if (Array.isArray(nextState?.settledDecisions)) {
      const seenContracts = new Set(settledDecisions.map(item => item.contract_key))
      for (const item of nextState.settledDecisions) {
        if (isObject(item) && isNonEmptyString(item.contract_key) && isObject(item.decision_ref)
          && !seenContracts.has(item.contract_key)) {
          seenContracts.add(item.contract_key)
          settledDecisions.push({ ...item })
        }
      }
    }
    if (Array.isArray(nextState?.verificationBlocks)) {
      const blockKey = item => `${item.tool_or_check}\0${item.unverified_scope}`
      const seenBlocks = new Set(verificationBlocks.map(blockKey))
      for (const item of nextState.verificationBlocks) {
        if (isObject(item) && isNonEmptyString(item.tool_or_check) && isNonEmptyString(item.unverified_scope)
          && !seenBlocks.has(blockKey(item))) {
          seenBlocks.add(blockKey(item))
          verificationBlocks.push({ ...item })
        }
      }
    }
    return true
  }

  function persistState() {
    if (!stateFile) return
    try {
      mkdirSync(dirname(stateFile), { recursive: true })
      const existing = readStateFile()
      const scopes = isObject(existing?.scopes) ? { ...existing.scopes } : {}
      scopes[scopeKey] = {
        settledDecisions: settledDecisions.map(item => ({ ...item })),
        verificationBlocks: verificationBlocks.map(item => ({ ...item })),
      }
      const payload = {
        version: 1,
        projectId: project?.projectId ?? null,
        storeId: project?.storeId ?? null,
        scopes,
      }
      const tempPath = `${stateFile}.tmp-${process.pid}-${Date.now()}`
      writeFileSync(tempPath, JSON.stringify(payload), 'utf8')
      renameSync(tempPath, stateFile)
    } catch {}
  }

  function unmountActiveDesign() {
    if (!activeDesign) return
    const current = activeDesign
    activeDesign = null
    for (const dispose of [...current.disposers].reverse()) {
      if (typeof dispose === 'function') dispose()
    }
    try { current.transport?.dispose() } catch {}
    mode = 'light'
  }

  function upsertBoardPost(contractKey, contract, parties, blockedStep) {
    const normalizedParties = [...new Set(parties.map(normalizeModuleName))]
    const mentions = normalizedParties.map(formatMention)
    const existing = boardPosts.get(contractKey)
    if (existing && existing.status === 'open') return existing
    const post = {
      contract_key: contractKey,
      contract,
      blocked_step: blockedStep,
      dependent_modules: normalizedParties,
      mentions,
      unmentioned_state: 'waiting',
      max_rounds: BOARD_MAX_ROUNDS,
      rounds_used: 0,
      status: 'open',
      responses: [],
    }
    boardPosts.set(contractKey, post)
    return post
  }

  function publicBoardPost(post) {
    if (!post) return undefined
    const { contract_key, ...rest } = post
    return { ...rest, responses: [...post.responses] }
  }

  function recordVerificationBlock({ tool_or_check, reason, unverified_scope }) {
    const entry = {
      tool_or_check: tool_or_check.trim(),
      reason: reason.trim(),
      unverified_scope: unverified_scope.trim(),
      subagent_retry_forbidden: true,
    }
    verificationBlocks.push(entry)
    persistState()
    return structured({
      status: 'verification_blocked',
      escalated: false,
      mode,
      auto_task_created: false,
      ...entry,
      guidance: 'Do not spawn subagents to retry blocked shell/environment checks; child agents inherit the same sandbox restriction. Record unverified_scope in handoffwrite and proceed.',
    })
  }

  async function handleRequestDesign(args, exec) {
    if (args.failure_kind === 'tool_or_environment') {
      const toolName = isNonEmptyString(args.tool_or_check) ? args.tool_or_check : 'environment_or_tool'
      const reasonText = isNonEmptyString(args.reason)
        ? args.reason
        : 'tool or environment failure does not trigger module design'
      const scopeText = isNonEmptyString(args.unverified_scope)
        ? args.unverified_scope
        : (isNonEmptyString(args.blocked_step) ? args.blocked_step : 'runtime verification')
      return recordVerificationBlock({ tool_or_check: toolName, reason: reasonText, unverified_scope: scopeText })
    }
    if (!isNonEmptyString(args.missing_or_conflicting_contract)) {
      return invalidInput('request_design requires non-empty missing_or_conflicting_contract')
    }
    if (!Array.isArray(args.dependent_parties) || args.dependent_parties.length === 0
      || args.dependent_parties.some(item => !isNonEmptyString(item))) {
      return invalidInput('request_design requires non-empty dependent_parties array')
    }
    if (!isNonEmptyString(args.blocked_step)) {
      return invalidInput('request_design requires non-empty blocked_step')
    }

    const contract = args.missing_or_conflicting_contract.trim()
    const contractKey = contract.toLowerCase()
    const parties = args.dependent_parties.map(item => item.trim())
    const blockedStep = args.blocked_step.trim()

    const settled = settledDecisions.find(item => item.contract_key === contractKey)
    if (settled) {
      return structured({
        status: 'already_settled',
        escalated: false,
        mode,
        auto_task_created: false,
        contract: settled.contract,
        decision_ref: settled.decision_ref,
        decision_summary: settled.decision_summary,
        ...(settled.module_slices ? { module_slices: settled.module_slices } : {}),
      })
    }

    const boardPost = upsertBoardPost(contractKey, contract, parties, blockedStep)
    const questioner = typeof questions === 'function' ? questions() : questions
    const needsQuestion = args.requires_user_tradeoff === true || !canEscalateDesign
    let userAnswer
    if (needsQuestion) {
      const question = buildSpecificTradeoffQuestion(args)
      if (typeof questioner?.ask !== 'function') {
        pendingTradeoff = { contractKey, contract, dependentParties: parties, blockedStep }
        return structured({
          status: 'user_decision_required',
          escalated: false,
          mode,
          auto_task_created: false,
          question,
          options: Array.isArray(args.tradeoff_options) ? args.tradeoff_options : [],
          missing_or_conflicting_contract: contract,
          dependent_parties: parties,
          blocked_step: blockedStep,
          board_post: publicBoardPost(boardPost),
        })
      }
      userAnswer = await questioner.ask({
        question,
        ...(Array.isArray(args.tradeoff_options) && args.tradeoff_options.length > 0
          ? { options: args.tradeoff_options }
          : {}),
        context: {
          missing_or_conflicting_contract: contract,
          dependent_parties: parties,
          blocked_step: blockedStep,
        },
      })
      if (!canEscalateDesign) {
        pendingTradeoff = { contractKey, contract, dependentParties: parties, blockedStep }
        return structured({
          status: 'user_answered',
          escalated: false,
          mode: 'light',
          auto_task_created: false,
          question,
          user_answer: userAnswer,
          board_post: publicBoardPost(boardPost),
          next: 'Record the confirmed decision with handoffwrite and finalize via designgate(action="settle_design").',
        })
      }
    }

    if (activeDesign) {
      return structured({
        status: 'design_active',
        escalated: true,
        mode,
        auto_task_created: false,
        mounted_tools: activeDesign.mountedTools,
        scope: activeDesign.scope,
        board_post: publicBoardPost(boardPosts.get(activeDesign.contractKey) ?? boardPost),
      })
    }

    const transport = transportFactory({
      ...designConfig,
      scopedDesign: true,
      registeredOrdinary: false,
      scopedOrdinary: false,
    })
    const disposers = []
    try {
      const { tools } = await transport.catalog()
      const mountedTools = []
      for (const descriptor of tools) {
        const def = createToolDefinition(descriptor, transport)
        const dispose = agent.ctx.tools.register(def)
        disposers.push(dispose)
        mountedTools.push(def.name)
      }
      if (typeof agent.ctx.systemPrompt?.section === 'function') {
        disposers.push(agent.ctx.systemPrompt.section({
          name: 'kernel-scoped-design',
          order: 2010,
          interpolate: false,
          text: `当前仅针对约定「${contract}」（定向唤醒：${boardPost.mentions.join(' ')}；未点名模块保持 waiting 零开销；阻塞：${blockedStep}）按需挂载局部设计工具。黑板协调上限 ${BOARD_MAX_ROUNDS} 轮，定版并保存后立即调用 designgate(action="settle_design") 绑定 decision_ref 与 module_slices 退回轻执行；禁止自动创建正式任务。确需将独立职责交给一个新业务模块时，可以单独发一条助手回复，整条回复只包含一个标记为 xiaobai-module-proposal 的围栏代码块。块内写一个 JSON 对象，填写 name、responsibility、requirement 和可选的 overlapModuleIds（已有模块 ID 数组）。由人在工作台核对并选择处理方式。整份模块拆分沿用已有草案与采用流程。`,
        }))
      }
      const scope = {
        missing_or_conflicting_contract: contract,
        dependent_parties: parties,
        blocked_step: blockedStep,
        mentions: boardPost.mentions,
        ...(isNonEmptyString(args.work_id) ? { work_id: args.work_id.trim() } : {}),
      }
      activeDesign = { contractKey, contract, scope, transport, disposers, mountedTools }
      pendingTradeoff = null
      mode = 'design'
      return structured({
        status: 'design_active',
        escalated: true,
        mode,
        auto_task_created: false,
        mounted_tools: mountedTools,
        scope,
        board_post: publicBoardPost(boardPost),
        ...(userAnswer !== undefined ? { user_answer: userAnswer } : {}),
      })
    } catch (error) {
      for (const dispose of [...disposers].reverse()) {
        if (typeof dispose === 'function') dispose()
      }
      try { transport.dispose() } catch {}
      throw error
    }
  }

  function handleRespondBoard(args) {
    if (!isNonEmptyString(args.from_module)) {
      return invalidInput('respond_board requires non-empty from_module')
    }
    if (!isNonEmptyString(args.proposal)) {
      return invalidInput('respond_board requires non-empty proposal')
    }
    const contractText = isNonEmptyString(args.missing_or_conflicting_contract)
      ? args.missing_or_conflicting_contract.trim()
      : (activeDesign?.contract ?? pendingTradeoff?.contract ?? '')
    if (!contractText) {
      return invalidInput('respond_board requires an active board post or missing_or_conflicting_contract')
    }
    const contractKey = contractText.toLowerCase()
    const post = boardPosts.get(contractKey)
    if (!post || post.status !== 'open') {
      return invalidInput('no open board post for the specified contract')
    }
    const sender = normalizeModuleName(args.from_module)
    const allowedSenders = post.dependent_modules.map(m => m.toLowerCase())
    if (!allowedSenders.includes(sender.toLowerCase())) {
      return invalidInput(
        `module @${sender} was not @mentioned on this board post (waiting modules stay asleep; mentioned: ${post.mentions.join(', ')})`,
      )
    }
    if (post.rounds_used >= post.max_rounds) {
      return invalidInput(
        `board coordination reached max_rounds (${post.max_rounds}); record the decision in the ledger and call settle_design`,
      )
    }
    post.rounds_used += 1
    const entry = {
      round: post.rounds_used,
      from_module: sender,
      mention: formatMention(sender),
      proposal: args.proposal.trim(),
    }
    post.responses.push(entry)
    return structured({
      status: 'board_responded',
      mode,
      contract: post.contract,
      from_module: sender,
      mention: entry.mention,
      round: post.rounds_used,
      max_rounds: post.max_rounds,
      ready_to_settle: true,
      board_post: publicBoardPost(post),
    })
  }

  function handleSettleDesign(args) {
    if (!isNonEmptyString(args.decision_summary)) {
      return invalidInput('settle_design requires non-empty decision_summary')
    }
    const refError = validateDecisionRef(args.decision_ref, project.projectId)
    if (refError) {
      return invalidInput(refError)
    }
    const contractText = activeDesign?.contract
      ?? pendingTradeoff?.contract
      ?? (isNonEmptyString(args.missing_or_conflicting_contract) ? args.missing_or_conflicting_contract.trim() : '')
    if (!contractText) {
      return invalidInput('settle_design requires an active design/tradeoff scope or missing_or_conflicting_contract')
    }
    const contractKey = contractText.toLowerCase()
    const post = boardPosts.get(contractKey)
    const defaultModules = Array.isArray(args.affected_modules) && args.affected_modules.length > 0
      ? args.affected_modules.map(item => String(item).trim()).filter(Boolean)
      : (post?.dependent_modules ?? activeDesign?.scope?.dependent_parties ?? pendingTradeoff?.dependentParties ?? [])
    const sliceResult = validateAndNormalizeSlices(
      args.module_slices,
      defaultModules,
      args.acceptance_check,
      args.decision_ref,
    )
    if (sliceResult.error) {
      return invalidInput(sliceResult.error)
    }
    const summary = args.decision_summary.trim()
    const affectedModules = Array.isArray(args.affected_modules) && args.affected_modules.length > 0
      ? args.affected_modules.map(item => String(item).trim()).filter(Boolean)
      : (sliceResult.slices.length > 0 ? sliceResult.slices.map(s => s.module) : undefined)
    if (post) {
      post.status = 'settled_to_ledger'
      post.decision_ref = { ...args.decision_ref }
    }
    const record = {
      contract_key: contractKey,
      contract: contractText,
      decision_ref: { ...args.decision_ref },
      decision_summary: summary,
      ...(affectedModules && affectedModules.length > 0 ? { affected_modules: affectedModules } : {}),
      ...(isNonEmptyString(args.acceptance_check) ? { acceptance_check: args.acceptance_check.trim() } : {}),
      ...(sliceResult.slices.length > 0 ? { module_slices: sliceResult.slices } : {}),
      ...(post ? { board_rounds_used: post.rounds_used } : {}),
    }
    const hadDesign = Boolean(activeDesign)
    unmountActiveDesign()
    pendingTradeoff = null
    const existingIndex = settledDecisions.findIndex(item => item.contract_key === contractKey)
    if (existingIndex >= 0) settledDecisions[existingIndex] = record
    else settledDecisions.push(record)
    persistState()

    return structured({
      status: 'returned_to_light',
      mode: 'light',
      design_tools_unmounted: hadDesign,
      auto_task_created: false,
      board_status: post ? 'settled_to_ledger' : 'direct_settled',
      contract: record.contract,
      decision_ref: record.decision_ref,
      decision_summary: record.decision_summary,
      ...(record.module_slices ? { module_slices: record.module_slices } : {}),
    })
  }

  const tool = {
    name: 'designgate',
    description: 'Decide only when an unmet module contract blocks downstream work: report_verification_block (for pwsh/tool failures without escalation or subagent retry), request_design (opens Swarm @mention board post & scoped design; requires missing_or_conflicting_contract, dependent_parties, blocked_step), respond_board (mentioned @module posts <=2 round response), or settle_design (pins decision_ref + module_slices with owns/done_when/workspace and returns to light mode).',
    parameters: TOOL_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        properties: { content: { type: 'array', items: {} }, structuredContent: {} },
        required: ['content'],
        additionalProperties: false,
      },
      render: (_args, value) => value.content,
    },
    async execute(args, exec) {
      if (exec?.agent !== agent) {
        throw new Error('Kernel design gate belongs to the bound project session')
      }
      if (!isObject(args) || !DESIGN_ACTIONS.includes(args.action)) {
        return invalidInput('designgate requires action in report_verification_block, request_design, respond_board, settle_design')
      }
      if (args.action === 'report_verification_block') {
        if (!isNonEmptyString(args.tool_or_check) || !isNonEmptyString(args.reason) || !isNonEmptyString(args.unverified_scope)) {
          return invalidInput('report_verification_block requires tool_or_check, reason, and unverified_scope')
        }
        return recordVerificationBlock(args)
      }
      if (args.action === 'request_design') {
        return handleRequestDesign(args, exec)
      }
      if (args.action === 'respond_board') {
        return handleRespondBoard(args)
      }
      return handleSettleDesign(args)
    },
  }

  function contextText() {
    if (settledDecisions.length === 0 && verificationBlocks.length === 0 && boardPosts.size === 0) return null
    const openPosts = [...boardPosts.values()].filter(p => p.status === 'open').map(publicBoardPost)
    const payload = {
      mode,
      settled_decisions: settledDecisions.map(({ contract_key, ...rest }) => rest),
      ...(openPosts.length > 0 ? { open_board_posts: openPosts } : {}),
      ...(verificationBlocks.length > 0 ? { verification_blocks: verificationBlocks } : {}),
    }
    return '以下为本会话已落定的设计、Swarm 模块切片（owns/done_when/workspace）与验证阻塞摘要。继续轻执行时直接继承已定 decision_ref 与对应模块切片，勿重复提问；已标阻塞的工具/沙箱问题不要升级模块设计，也不要派生 subagent 重复探测。\n'
      + JSON.stringify(payload)
  }

  return {
    tool,
    state: () => ({
      mode,
      scopeKey,
      settledDecisions: [...settledDecisions],
      verificationBlocks: [...verificationBlocks],
      boardPosts: [...boardPosts.values()].map(publicBoardPost),
    }),
    setScope,
    contextText,
    dispose: unmountActiveDesign,
  }
}
