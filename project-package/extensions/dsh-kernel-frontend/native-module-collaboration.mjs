import { collaborationKinds, collaborationRecords, memberActions, readNativeCollaboration, runContinuity }
  from './module-collaboration-boundary.mjs'
import { createHostResultsReader, workspacePathKey } from './workbench/host-results.mjs'

const sessionKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const operationRef = /^op_(?:[a-f0-9]{32}|[a-f0-9]{64})$/
const recovery = ['operation-register', 'operation-list', 'operation-status', 'operation-acknowledge', 'operation-cancel']
const actions = ['read-directory', 'read-record', ...recovery, ...memberActions]
const directoryFields = {
  kind: 'kind', moduleId: 'module_id', conversationId: 'conversation_id', workId: 'work_id',
  asOf: 'as_of', cursor: 'cursor', limit: 'limit',
}
const pinFields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest']
const deliverableRecords = new Set(['work_deliverable', 'work_deliverable_decision'])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = { status: 'unavailable', code: 'INVALID_INPUT' }
const missing = { status: 'unavailable', code: 'PROJECT_NOT_BOUND' }

function structured(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
}

export function moduleCollaborationTool(owner, project, config, persistence, resolver, isCurrent) {
  const sessionId = owner.session.header.id
  const reader = createHostResultsReader(persistence, project.directory)
  return {
    name: 'collaborate',
    description: '在当前原生会话读取模块、定向资料包与问答，按当前成员任期处理交接和工作交付项。read-directory 输入 kind 和对应的 moduleId、conversationId 或 workId。read-record 输入精确 pin。写入先用 operation-register 登记 {action,input}，再传原操作 key 和相同业务输入。失联后通过 operation-status 核对原操作。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: actions }, key: { type: 'string' }, input_json: { type: 'string' },
    } },
    output: { schema: { type: 'object', properties: { content: { type: 'array', items: {} }, structuredContent: {} },
      required: ['content', 'structuredContent'], additionalProperties: false }, render: (args, result) => result.content },
    async execute(args, exec) {
      if (exec?.agent !== owner || !isCurrent() || owner.session.header.id !== sessionId) {
        throw new Error('模块协作只能由绑定的原生活动会话执行。')
      }
      if (!object(args) || Object.keys(args).some(field => !['action', 'input_json', 'key'].includes(field))
        || !actions.includes(args.action) || !sessionKey.test(sessionId)
        || (args.input_json !== undefined && (typeof args.input_json !== 'string' || Buffer.byteLength(args.input_json) > 64 * 1024))) {
        return structured(invalid)
      }
      let input = {}
      try {
        if (args.input_json !== undefined) input = JSON.parse(args.input_json)
      } catch { return structured(invalid) }
      if (!object(input)) return structured(invalid)
      const { action, key } = args
      const keyless = ['read-directory', 'read-record', 'operation-list', 'operation-register'].includes(action)
      if (keyless ? key !== undefined : typeof key !== 'string' || !operationRef.test(key)) return structured(invalid)
      try {
        const snapshot = await persistence.stat(sessionId)
        if (snapshot?.header?.id !== sessionId || snapshot.header.isSeeded || owner.session.header.isSeeded) return structured(missing)
        const bindings = await Promise.all([resolver.resolve(snapshot), resolver.resolve(owner.session)])
        const valid = bindings.every(bound => bound.project?.projectId === project.projectId
          && bound.project?.storeId === project.storeId
          && workspacePathKey(bound.project.directory) === workspacePathKey(project.directory))
        if (!valid || !isCurrent() || exec.signal?.aborted) return structured(missing)
        const [bound] = bindings
        if (action === 'read-directory') {
          if (Object.keys(input).some(field => !Object.hasOwn(directoryFields, field))
            || (!collaborationKinds.has(input.kind) && input.kind !== 'work-deliverables')
            || input.kind === 'module-conversation-intent') return structured(invalid)
          const query = Object.fromEntries(Object.entries(input).map(([field, value]) => [directoryFields[field], value]))
          const value = await readNativeCollaboration(config, bound.project, sessionId, '--project-directory', query, exec.signal)
          return structured(isCurrent() ? value : missing)
        }
        if (action === 'read-record') {
          if (Object.keys(input).length !== pinFields.length || pinFields.some(field => typeof input[field] !== 'string')
            || input.project_id !== project.projectId || !/^[a-f0-9]{64}$/.test(input.digest)
            || (!collaborationRecords.has(input.object_type) && !deliverableRecords.has(input.object_type))
            || input.object_type === 'module_conversation_intent') return structured(invalid)
          const value = await readNativeCollaboration(config, bound.project, sessionId, '--project-record', input, exec.signal)
          return structured(isCurrent() ? value : missing)
        }
        if ((action === 'operation-register' && (Object.keys(input).length !== 2 || !memberActions.has(input.action) || !object(input.input)))
          || (action === 'operation-list' && Object.keys(input).some(field => field !== 'workId'))
          || (recovery.includes(action) && !keyless && Object.keys(input).length !== 0)) return structured(invalid)
        const request = { action, input, ...(keyless ? {} : { key }) }
        if (action === 'share-context-packet' && Array.isArray(input.entries)) {
          request.source = await reader.verifyFragments(snapshot, input.entries)
        }
        if (!isCurrent() || exec.signal?.aborted) return structured(missing)
        const value = await runContinuity(config, bound.project, bound.project.configPath, sessionId, request,
          { channel: 'native', signal: exec.signal })
        return structured(isCurrent() ? value : missing)
      } catch {
        return structured({ status: 'unavailable', code: keyless && action.startsWith('read-')
          ? 'TEMPORARY_UNAVAILABLE' : 'OPERATION_OUTCOME_UNKNOWN' })
      }
    },
  }
}
