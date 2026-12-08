import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export const name = 'kernel-panel'
export const inject = ['connection', 'sessionPersistence', 'webServer']

const snapshotPath = '/project-kernel/snapshot'
const script = fileURLToPath(new URL('./snapshot.py', import.meta.url))
const execute = promisify(execFile)

function reply(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(body))
}

function pathKey(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

function snapshotReader(config) {
  let pending
  return function read() {
    if (!pending) {
      pending = execute(config.pythonExecutable, ['-B', script, config.kernelConfigPath], {
        cwd: config.repoRoot,
        timeout: 8_000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      }).then(({ stdout }) => JSON.parse(stdout)).finally(() => { pending = undefined })
    }
    return pending
  }
}

export async function apply(ctx, config = {}) {
  if (config.enabled !== true) return
  for (const key of ['workspaceRoot', 'repoRoot', 'pythonExecutable', 'kernelConfigPath']) {
    if (typeof config[key] !== 'string' || !isAbsolute(config[key])) {
      throw new TypeError(`Kernel panel requires an absolute ${key}`)
    }
  }
  const workspace = pathKey(await realpath(config.workspaceRoot))
  const read = snapshotReader(config)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: snapshotPath,
    async handler(req, res) {
      const rejection = ctx.connection.requestRejection(req)
      if (rejection !== undefined) return reply(res, rejection, { code: 'unauthorized' })
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET')
        return reply(res, 405, { code: 'method_not_allowed' })
      }

      const sessionId = new URL(req.url, 'http://localhost').searchParams.get('session')
      if (!sessionId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) {
        return reply(res, 400, { code: 'missing_session' })
      }
      try {
        const session = await ctx.sessionPersistence.stat(sessionId)
        const cwd = session?.header.cwd
        const scope = cwd && isAbsolute(cwd) && await realpath(cwd).catch(() => null)
        if (!scope || pathKey(scope) !== workspace) {
          return reply(res, 404, { code: 'workspace_unbound' })
        }
        const snapshot = await read()
        return reply(res, snapshot.state === 'available' ? 200 : 503, snapshot)
      } catch {
        return reply(res, 503, { code: 'snapshot_unavailable' })
      }
    },
  }), 'kernel panel: authenticated read-only snapshot')
}
