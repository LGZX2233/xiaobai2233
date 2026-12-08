import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

const CHILD_ID = /^kernel-child-[a-f0-9]{32,64}$/
export const isNativeBranch = agent => CHILD_ID.test(agent?.id ?? '')
const FILE_TOOLS = new Set(['read', 'write'])
const FILE_ARGUMENTS = {
  read: new Set(['file_path', 'offset', 'limit']),
  write: new Set(['file_path', 'content']),
}
const DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i

function relativeFile(file) {
  return typeof file === 'string' && file.length > 0 && file.length <= 4096
    && !/[\\:<>"|*?\[\]\x00-\x1F\x7F]/u.test(file)
    && file.split('/').every(part => part !== '' && part !== '.' && part !== '..'
      && !/[. ]$/u.test(part) && !DEVICE.test(part.split('.')[0].trimEnd()))
}

function patterns(values) {
  return Array.isArray(values) && values.every(value => relativeFile(
    typeof value === 'string' && value.endsWith('/**') ? value.slice(0, -3) : value,
  ))
}

function allowed(file, values) {
  return values.some(value => value.endsWith('/**') ? file.startsWith(value.slice(0, -2)) : file === value)
}

function identity(directory) {
  const info = lstatSync(directory, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('branch root is not a plain directory')
  return `${info.dev}:${info.ino}`
}

function exactFile(root, file, writing) {
  const parts = file.split('/')
  let target = root
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part)
    const leaf = index === parts.length - 1
    const info = lstatSync(target, { throwIfNoEntry: false })
    if (info === undefined) return writing
    if (info.isSymbolicLink() || (leaf ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) return false
    const resolved = path.relative(root, realpathSync(target)).split(path.sep).join('/')
    if (resolved !== parts.slice(0, index + 1).join('/')) return false
  }
  return true
}

function grant(value, projectRoot) {
  const scope = value.scope
  if (!CHILD_ID.test(value.activation_id) || typeof value.prompt !== 'string' || value.prompt.length === 0
    || typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd)
    || scope?.profile !== 'relative-files.v1' || scope.network_policy !== 'deny'
    || !patterns(scope.read_paths) || !patterns(scope.write_paths)
    || !Number.isFinite(value.timeout_seconds) || value.timeout_seconds < 1 || value.timeout_seconds > 900) {
    throw new Error('invalid native Kernel activation handoff')
  }
  const root = realpathSync(value.cwd)
  const relative = path.relative(projectRoot, root)
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    || path.relative(root, value.cwd) !== '' || typeof scope.root !== 'string' || !path.isAbsolute(scope.root)
    || path.relative(root, scope.root) !== '') {
    throw new Error('native Kernel activation root differs from its bound branch')
  }
  return { root, rootIdentity: identity(root), read: scope.read_paths, write: scope.write_paths }
}

function terminal(result) {
  switch (result?.stopReason) {
    case 'completed': return 'completed'
    case 'aborted': return 'cancelled'
    case 'error':
    case 'refusal':
    case 'max-tokens': return 'failed'
    default: return 'unknown'
  }
}

/** Own DSH child admission after the private Kernel bridge claims a committed handoff. */
export function createNativeActivation({ subagents, workingDirectory, transport, projectRoot, warn = () => {} }) {
  if (typeof subagents?.startActivation !== 'function' || typeof subagents.getProvider !== 'function'
    || typeof workingDirectory?.get !== 'function') {
    throw new Error('Kernel native dispatch requires DSH spawn activation and working-directory services')
  }
  const entries = new Map()
  let stopping = false

  async function privateCall(name, args, signal) {
    const reply = await transport.call(name, args, signal)
    if (reply?.isError === true || typeof reply?.structuredContent?.status !== 'string') {
      throw new Error('Kernel native activation bridge rejected the request')
    }
    return reply.structuredContent
  }

  async function report(entry, status, identity = {}) {
    return privateCall('kernel_native_report', { activation_id: entry.id, status, ...identity })
  }

  async function watch(entry, activation, identity, started) {
    let status = 'unknown'
    const timer = setTimeout(() => {
      void activation.dispose().catch(() => warn('Kernel native child timed-out disposal is unconfirmed.'))
    }, entry.timeoutMs)
    timer.unref()
    try {
      let result
      try { result = await activation.result } finally { await activation.dispose() }
      if (await started) status = terminal(result)
    } finally {
      clearTimeout(timer)
      entries.delete(entry.id)
      await report(entry, status, identity)
    }
  }

  return {
    manages: isNativeBranch,
    guard(exec) {
      const entry = entries.get(exec.agent.id)
      if (!entry || entry.parent.id !== exec.agent.session?.header?.parentSession
        || !FILE_TOOLS.has(exec.name)) return 'Kernel branch permits only its bound read and write tools.'
      const args = exec.arguments
      const file = args?.file_path
      if (!relativeFile(file) || !allowed(file, entry.scope[exec.name])
        || Object.keys(args).some(key => !FILE_ARGUMENTS[exec.name].has(key))) {
        return 'File path or arguments exceed the frozen Kernel branch scope.'
      }
      try {
        const cwd = workingDirectory.get(exec.agent.session)
        if (path.relative(entry.scope.root, cwd) === '' && entry.scope.rootIdentity === identity(entry.scope.root)
          && exactFile(entry.scope.root, file, exec.name === 'write')) return undefined
      } catch { /* Fail closed if a path or its root cannot be verified. */ }
      return 'File or working directory no longer matches the frozen Kernel branch scope.'
    },
    toolNames(agent) {
      const entry = entries.get(agent.id)
      return entry && entry.parent.id === agent.session?.header?.parentSession ? [...FILE_TOOLS] : []
    },
    async dispatch(parent, { batch_id, branch_id }, offer_token, signal) {
      if (stopping || signal?.aborted || !subagents.getProvider('spawn')) return { status: 'unavailable' }
      const value = await privateCall('kernel_native_claim', { batch_id, branch_id, offer_token })
      if (value.status !== 'claimed') return { status: 'unavailable' }
      const entry = { id: value.activation_id, parent, controller: new AbortController(), timeoutMs: value.timeout_seconds * 1000 }
      let activation
      try {
        entry.scope = grant(value, projectRoot)
        const startup = signal === undefined ? entry.controller.signal : AbortSignal.any([entry.controller.signal, signal])
        if (stopping) entry.controller.abort()
        startup.throwIfAborted()
        entries.set(entry.id, entry)
        activation = await subagents.startActivation({
          provider: 'spawn', childId: entry.id, label: typeof value.label === 'string' ? value.label : branch_id,
          request: { parent, cwd: entry.scope.root, prompt: [{ type: 'text', text: value.prompt }], maxDepth: 1 },
          signal: startup, delivery: 'caller',
        })
        entry.activation = activation
        if (activation.childId !== entry.id || typeof activation.messageId !== 'string' || !activation.messageId) {
          throw new Error('DSH returned an invalid native child admission receipt')
        }
      } catch (error) {
        entries.delete(entry.id)
        try { await activation?.dispose() } finally { await report(entry, 'unknown') }
        throw error
      }
      const admitted = { child_id: activation.childId, message_id: activation.messageId }
      const started = report(entry, 'running', admitted).then(value => value.status === 'running', () => false)
      entry.done = watch(entry, activation, admitted, started).catch(() => warn('Kernel native child settlement is unconfirmed.'))
      return { status: await started ? 'running' : 'unknown', child_id: admitted.child_id }
    },
    async dispose() {
      stopping = true
      const active = [...entries.values()]
      for (const entry of active) entry.controller.abort()
      await Promise.allSettled(active.map(async entry => {
        await entry.activation?.dispose()
        await entry.done
      }))
    },
  }
}
