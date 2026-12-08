import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { sessionDirectory, workspacePathKey } from './workbench/host-results.mjs'

const execute = promisify(execFile)
const helper = fileURLToPath(new URL('./project_registration.py', import.meta.url))

export function rootSession(snapshot) {
  const header = snapshot?.header
  return header && header.origin !== 'subagent' && !(header.delegationDepth > 0)
}

/** Shared directory resolver for both installed DSH plugin entry points. */
export function createProjectResolver(config, legacy) {
  const { projectDataRoot, repoRoot, pythonExecutable } = config
  if (projectDataRoot !== undefined && (typeof projectDataRoot !== 'string' || !isAbsolute(projectDataRoot))) {
    throw new TypeError('Kernel projectDataRoot must be an absolute path')
  }
  const inFlight = new Map()
  async function run(operation, directory, learningEnabled, registrationSession, identity) {
    const args = ['-B', helper, operation, projectDataRoot, directory]
    if (typeof learningEnabled === 'boolean') args.push('--learning-enabled', String(learningEnabled))
    if (typeof registrationSession === 'string') args.push('--workbench-admin-session', registrationSession)
    if (identity) args.push('--expected-project-id', identity.projectId, '--expected-store-id', identity.storeId)
    const { stdout } = await execute(pythonExecutable, args, {
      cwd: repoRoot, timeout: 25_000, maxBuffer: 32 * 1024, windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' }, encoding: 'utf8',
    })
    const result = JSON.parse(stdout)
    if (['needs_attention', 'learning_policy_conflict', 'membership_operator_conflict'].includes(result.problem)) {
      throw Object.assign(new Error('Kernel project data needs attention'), { code: result.problem })
    }
    return result
  }
  function legacyAt(directory) {
    return legacy && workspacePathKey(directory) === workspacePathKey(legacy.directory) ? legacy : null
  }
  function detachedMarker(sessionId) {
    const key = createHash('sha256').update(sessionId).digest('hex')
    return join(projectDataRoot, 'detached-sessions', key)
  }
  async function detached(sessionId) {
    if (!projectDataRoot || typeof sessionId !== 'string') return false
    try { await stat(detachedMarker(sessionId)); return true }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
  }
  return {
    registrationEnabled: projectDataRoot !== undefined,
    async setAttached(sessionId, attached) {
      const marker = detachedMarker(sessionId)
      if (attached) {
        await unlink(marker).catch(error => { if (error.code !== 'ENOENT') throw error })
      } else {
        await mkdir(join(projectDataRoot, 'detached-sessions'), { recursive: true })
        await writeFile(marker, '')
      }
    },
    async resolve(snapshot, { includeDetached = false } = {}) {
      const directory = rootSession(snapshot) ? await sessionDirectory(snapshot) : null
      if (directory === null) return { directory, project: null, canRegister: false }
      const staticProject = legacyAt(directory)
      if (!staticProject && !includeDetached && await detached(snapshot.header.id)) {
        return { directory, project: null, canRegister: false, detached: true }
      }
      if (staticProject || projectDataRoot === undefined) {
        return { directory, project: staticProject, canRegister: false }
      }
      const key = workspacePathKey(directory)
      if (!inFlight.has(key)) {
        inFlight.set(key, run('resolve', directory).finally(() => { inFlight.delete(key) }))
      }
      return { directory, ...await inFlight.get(key) }
    },
    async register(snapshot, learningEnabled) {
      if (projectDataRoot === undefined || !rootSession(snapshot)) return null
      const directory = await sessionDirectory(snapshot)
      if (directory === null) return null
      return legacyAt(directory) ?? run('register', directory, learningEnabled, snapshot.header.id)
    },
    async enrollWorkbenchOperator(snapshot) {
      if (projectDataRoot === undefined || !rootSession(snapshot) || snapshot.header.isSeeded) return null
      const directory = await sessionDirectory(snapshot)
      if (directory === null || legacyAt(directory)) return null
      return (await run('enroll-workbench-operator', directory, undefined, snapshot.header.id)).project
    },
    async enableCollaboration(snapshot) {
      if (projectDataRoot === undefined || !rootSession(snapshot)) return null
      const directory = await sessionDirectory(snapshot)
      if (directory === null || legacyAt(directory)) return null
      return (await run('enable-collaboration', directory)).project
    },
    async enableBranchAdoption(snapshot, project) {
      if (projectDataRoot === undefined || !rootSession(snapshot) || snapshot.header.isSeeded) return null
      const directory = await sessionDirectory(snapshot)
      if (directory === null || legacyAt(directory)) return null
      return run('enable-branch-adoption', directory, undefined, snapshot.header.id, project)
    },
  }
}
