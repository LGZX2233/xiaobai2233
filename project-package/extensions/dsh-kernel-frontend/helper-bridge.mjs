import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'

export const PROTOCOL = 'dsh-kernel-frontend/v1'

function trustedPath(value, label, directory = false) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new TypeError(`${label} must be absolute`)
  const resolved = realpathSync(value)
  const stat = statSync(resolved)
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new TypeError(`${label} has the wrong file type`)
  return resolved
}

export function validateConfig(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('plugin config must be an object')
  const allowed = ['enabled', 'verificationEnabled', 'toolNames', 'pythonExecutable', 'helperPath', 'trustedConfigPath', 'repoRoot', 'requestTimeoutMs', 'approvalTimeoutMs', 'maxResponseBytes']
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new TypeError('unknown plugin configuration field')
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new TypeError('enabled must be boolean')
  if (input.verificationEnabled !== undefined && typeof input.verificationEnabled !== 'boolean') {
    throw new TypeError('verificationEnabled must be boolean')
  }
  if (input.toolNames !== undefined && !['short', 'legacy'].includes(input.toolNames)) {
    throw new TypeError('toolNames must be short or legacy')
  }
  if (input.enabled !== true) return { enabled: false }
  const config = {
    enabled: true,
    verificationEnabled: input.verificationEnabled ?? true,
    toolNames: input.toolNames ?? 'short',
    pythonExecutable: trustedPath(input.pythonExecutable, 'pythonExecutable'),
    helperPath: trustedPath(input.helperPath, 'helperPath'),
    trustedConfigPath: trustedPath(input.trustedConfigPath, 'trustedConfigPath'),
    repoRoot: trustedPath(input.repoRoot, 'repoRoot', true),
    requestTimeoutMs: input.requestTimeoutMs ?? 30_000,
    approvalTimeoutMs: input.approvalTimeoutMs ?? 120_000,
    maxResponseBytes: input.maxResponseBytes ?? 2_097_152,
  }
  for (const key of ['requestTimeoutMs', 'approvalTimeoutMs', 'maxResponseBytes']) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > 2_147_483_647) {
      throw new TypeError(`${key} must be a positive 32-bit integer`)
    }
  }
  return Object.freeze(config)
}

/** One authenticated, non-restarting helper process; auth never enters args/env/logs. */
export class JsonlHelperBridge {
  #config
  #spawn
  #child
  #auth = randomBytes(32).toString('hex')
  #pending = new Map()
  #buffer = ''
  #closed = false
  #ready
  #readyResolve
  #readyReject

  constructor(config, { spawnImpl = spawn } = {}) {
    this.#config = config
    this.#spawn = spawnImpl
  }

  #fail(message) {
    if (this.#closed) return
    this.#closed = true
    const error = new Error(message)
    this.#readyReject?.(error)
    for (const item of this.#pending.values()) item.reject(error)
    this.#pending.clear()
    this.#auth = ''
    this.#child?.kill()
  }

  #receive(chunk) {
    if (this.#closed) return
    this.#buffer += chunk
    if (Buffer.byteLength(this.#buffer) > this.#config.maxResponseBytes) {
      this.#fail('trusted helper response exceeded its configured limit; outcome unknown, do not replay')
      return
    }
    for (let at = this.#buffer.indexOf('\n'); at !== -1; at = this.#buffer.indexOf('\n')) {
      const line = this.#buffer.slice(0, at)
      this.#buffer = this.#buffer.slice(at + 1)
      let message
      try { message = JSON.parse(line) } catch {
        this.#fail('trusted helper sent invalid JSON; outcome unknown, do not replay')
        return
      }
      if (message?.request_id === 'bootstrap') {
        if (message.ok !== true || message.result?.ready !== true || this.#readyResolve === undefined) {
          this.#fail('trusted helper did not authenticate its bootstrap')
          return
        }
        this.#readyResolve()
        this.#readyResolve = undefined
        this.#readyReject = undefined
        continue
      }
      const pending = this.#pending.get(message?.request_id)
      if (pending === undefined) {
        this.#fail('trusted helper returned an unknown request id; outcome unknown, do not replay')
        return
      }
      this.#pending.delete(message.request_id)
      if (message.ok === true && message.result !== null && typeof message.result === 'object' && !Array.isArray(message.result)) {
        if (JSON.stringify(message.result).includes(this.#auth)) {
          pending.reject(new Error('trusted helper attempted to expose host authentication; response withheld'))
        } else {
          pending.resolve(message.result)
        }
      } else if (message.ok === false && typeof message.error?.code === 'string' && typeof message.error?.message === 'string') {
        // The helper contract requires safe error text. Always redact the live
        // credential as a second boundary before any DSH tool error can see it.
        const redact = value => value.split(this.#auth).join('[redacted]')
        pending.reject(new Error(`${redact(message.error.code)}: ${redact(message.error.message)}`))
      } else {
        pending.reject(new Error('trusted helper returned an invalid response envelope; outcome unknown, do not replay'))
      }
    }
  }

  #start() {
    if (this.#ready !== undefined) return this.#ready
    this.#ready = new Promise((resolve, reject) => {
      this.#readyResolve = resolve
      this.#readyReject = reject
    })
    try {
      this.#child = this.#spawn(this.#config.pythonExecutable, [
        '-B', this.#config.helperPath, '--host-jsonl', '--config', this.#config.trustedConfigPath,
      ], {
        cwd: this.#config.repoRoot,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      this.#child.stdout.setEncoding('utf8')
      this.#child.stdout.on('data', chunk => this.#receive(chunk))
      this.#child.on('error', () => this.#fail('trusted helper could not start'))
      this.#child.on('exit', () => this.#fail('trusted helper exited; outcome unknown, do not replay'))
      this.#child.stdin.on('error', () => this.#fail('trusted helper input closed; outcome unknown, do not replay'))
      this.#child.stdin.write(`${JSON.stringify({ operation: 'bootstrap', protocol: PROTOCOL, host_auth: this.#auth })}\n`)
    } catch {
      this.#fail('trusted helper could not start')
    }
    return this.#ready
  }

  async request(payload, signal) {
    if (this.#closed) throw new Error('trusted helper is closed; do not replay unknown outcomes')
    if (signal?.aborted) throw new Error('tool call cancelled before helper dispatch')
    if (!['prepare', 'decide', 'verify'].includes(payload?.operation)
      || Object.hasOwn(payload, 'host_auth') || Object.hasOwn(payload, 'request_id')) {
      throw new TypeError('invalid host-owned helper request')
    }
    const abort = () => this.#fail('trusted helper request cancelled; outcome unknown, do not replay')
    const timer = setTimeout(() => this.#fail('trusted helper request timed out; outcome unknown, do not replay'), this.#config.requestTimeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await this.#start()
      if (this.#closed || signal?.aborted) throw new Error('tool call cancelled before helper dispatch')
      const requestId = randomUUID()
      const line = `${JSON.stringify({ ...payload, request_id: requestId, host_auth: this.#auth })}\n`
      const response = new Promise((resolve, reject) => this.#pending.set(requestId, { resolve, reject }))
      try {
        this.#child.stdin.write(line)
      } catch {
        this.#fail('trusted helper input failed; outcome unknown, do not replay')
      }
      return await response
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  dispose() {
    this.#fail('trusted helper disposed; unfinished outcomes remain unknown')
  }
}
