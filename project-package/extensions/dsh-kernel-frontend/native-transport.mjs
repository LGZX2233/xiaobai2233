import { spawn } from 'node:child_process'

const PROTOCOL_VERSION = '2024-11-05'
// Only recognize a complete final Python exception line before the MCP handshake.
// Keep one preceding newline within the bound so a truncated line cannot match.
const STARTUP_STDERR_LIMIT = 128
const missingModules = new Map([
  ["ModuleNotFoundError: No module named 'pywintypes'", 'KERNEL_PYWINTYPES_MISSING'],
  ["ModuleNotFoundError: No module named 'mcp'", 'KERNEL_MCP_MISSING'],
])

function startupFailureCode(tail, exitCode) {
  if (typeof exitCode !== 'number' || exitCode === 0) return undefined
  const last = tail.replace(/\r?\n$/, '')
  const boundary = last.lastIndexOf('\n')
  return boundary < 0 ? undefined : missingModules.get(last.slice(boundary + 1))
}

/** Private stdio connection to the existing Kernel MCP server. */
export class KernelTransport {
  #config
  #spawn
  #child
  #closed
  #catalog
  #nextId = 0
  #pending = new Map()
  #buffer = ''

  constructor(config, spawnImpl = spawn) {
    this.#config = config
    this.#spawn = spawnImpl
  }

  get available() {
    return this.#closed === undefined
  }

  #fail(reason, graceful = false, code) {
    if (this.#closed !== undefined) return
    this.#closed = new Error(`${reason}. Dispatched outcomes may be unknown. Do not replay writes.`)
    if (code !== undefined) this.#closed.code = code
    for (const pending of this.#pending.values()) pending.reject(this.#closed)
    this.#pending.clear()
    const child = this.#child
    if (child === undefined) return
    if (!graceful) {
      child.kill()
      return
    }
    const deadline = setTimeout(() => child.kill(), 2000)
    deadline.unref()
    child.once('close', () => clearTimeout(deadline))
    child.stdin.end()
  }

  #receive(chunk) {
    if (this.#closed !== undefined) return
    this.#buffer += chunk
    for (let end = this.#buffer.indexOf('\n'); end >= 0; end = this.#buffer.indexOf('\n')) {
      const line = this.#buffer.slice(0, end)
      this.#buffer = this.#buffer.slice(end + 1)
      if (Buffer.byteLength(line) > this.#config.maxResponseBytes) {
        this.#fail('Kernel response exceeds its limit')
        return
      }
      let message
      try { message = JSON.parse(line) } catch {
        this.#fail('Kernel sent invalid JSON')
        return
      }
      if (message?.jsonrpc === '2.0' && message.id === undefined && message.method === 'notifications/message') {
        continue
      }
      const pending = this.#pending.get(message?.id)
      const hasResult = message != null && Object.hasOwn(message, 'result')
      const hasError = message != null && Object.hasOwn(message, 'error')
      if (message?.jsonrpc !== '2.0' || pending === undefined || hasResult === hasError) {
        this.#fail('Kernel sent an invalid response')
        return
      }
      this.#pending.delete(message.id)
      if (hasError) {
        pending.reject(new Error(`Kernel ${pending.method} failed (${message.error?.code ?? 'invalid response'}). Check the original receipt before any further write.`))
      } else {
        pending.resolve(message.result)
      }
    }
    if (Buffer.byteLength(this.#buffer) > this.#config.maxResponseBytes) {
      this.#fail('Kernel response exceeds its limit')
    }
  }

  #send(message) {
    if (this.#closed !== undefined) return
    try {
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    } catch {
      this.#fail('Kernel stdio write failed')
    }
  }

  async #request(method, params, signal) {
    if (this.#closed !== undefined) throw this.#closed
    if (signal?.aborted) throw new Error('Kernel request cancelled before dispatch')
    const id = ++this.#nextId
    const response = new Promise((resolve, reject) => this.#pending.set(id, { method, resolve, reject }))
    const abort = () => this.#fail('Kernel request cancelled after dispatch')
    const timer = setTimeout(() => this.#fail('Kernel request timed out'), this.#config.requestTimeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      this.#send({ id, method, params })
      return await response
    } finally {
      this.#pending.delete(id)
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  async #initialize() {
    if (this.#closed !== undefined) throw this.#closed
    const { pythonExecutable, entrypoint, kernelConfigPath, repoRoot, nativeProjectExperience } = this.#config
    const target = entrypoint === undefined ? ['-m', 'project_kernel.interfaces.headless.mcp'] : [entrypoint]
    const options = nativeProjectExperience ? ['--native-project-experience'] : []
    if (this.#config.registeredOrdinary) options.push('--registered-ordinary')
    if (this.#config.scopedOrdinary) options.push('--scoped-ordinary')
    if (this.#config.scopedDesign) options.push('--scoped-design')
    if (typeof this.#config.handoffScope === 'string' && this.#config.handoffScope.length > 0) {
      options.push('--handoff-scope', this.#config.handoffScope)
    }
    try {
      this.#child = this.#spawn(pythonExecutable, ['-B', ...target, '--config', kernelConfigPath, ...options], {
        cwd: repoRoot,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUTF8: '1' },
      })
      let startupStderr = '\n'
      this.#child.stderr.setEncoding('utf8')
      this.#child.stderr.on('data', chunk => {
        if (startupStderr !== null) {
          startupStderr = (startupStderr + chunk.slice(-STARTUP_STDERR_LIMIT)).slice(-STARTUP_STDERR_LIMIT)
        }
      })
      this.#child.stderr.on('error', () => { startupStderr = null })
      this.#child.stdout.setEncoding('utf8')
      this.#child.stdout.on('data', chunk => this.#receive(chunk))
      this.#child.stdout.on('error', () => this.#fail('Kernel stdio read failed'))
      this.#child.stdin.on('error', () => this.#fail('Kernel stdio input closed'))
      this.#child.on('error', () => this.#fail('Kernel process could not start'))
      this.#child.on('close', exitCode => {
        const code = startupStderr === null ? undefined : startupFailureCode(startupStderr, exitCode)
        startupStderr = null
        this.#fail('Kernel process closed', false, code)
      })
      const info = await this.#request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-kernel', version: '1.0.0' },
      })
      startupStderr = null
      if (info?.protocolVersion !== PROTOCOL_VERSION || !info.capabilities?.tools) {
        throw new Error('Kernel returned an incompatible protocol or capability set')
      }
      this.#send({ method: 'notifications/initialized' })
      const catalog = await this.#request('tools/list', {})
      if (!Array.isArray(catalog?.tools) || catalog.nextCursor !== undefined && catalog.nextCursor !== null) {
        throw new Error('Kernel returned an invalid compact tool catalog')
      }
      return { tools: catalog.tools, instructions: info.instructions }
    } catch (error) {
      this.#fail('Kernel initialization failed')
      throw error
    }
  }

  catalog() {
    if (this.#closed !== undefined) return Promise.reject(this.#closed)
    return this.#catalog ??= this.#initialize()
  }

  call(name, args, signal) {
    return this.#request('tools/call', { name, arguments: args }, signal)
  }

  dispose() {
    this.#fail('Kernel tool connection disposed', true)
  }
}
