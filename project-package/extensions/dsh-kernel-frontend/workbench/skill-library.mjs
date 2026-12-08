import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, opendir, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { skillBodyLimit, skillFileId, skillIdPattern, skillMarkdown, suggestedSkillId, validGovernanceSource }
  from '../../hannes-workbench/client/module-ide/skill-markdown.js'
import { privateProjectPath, projectPathParts } from '../../hannes-workbench/client/project-path.js'

const dimensions = ['correctness', 'applicability', 'reuse_benefit', 'maintainability']
const bases = {
  project: 'kernel-management/skills/project',
  shared: 'kernel-management/skills/shared',
  framework: 'project-package/skills',
}
const workspaceBase = '.xiaobai/skills'
const discoveryBases = ['.agents/skills', '.claude/skills', 'kernel-management/.agents/skills']
const catalogLimit = 256 * 1024
const maxEntries = 100
const digest = value => createHash('sha256').update(value).digest('hex')
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
const denied = () => ({code: 'PERMISSION_DENIED', reason: '当前项目未授权写入技能目录，或路径无法安全核对。'})
const invalid = reason => ({status: 'invalid', code: 'INVALID_INPUT', reason})
const conflict = () => ({status: 'conflict', code: 'SKILL_EXISTS', reason: '已存在同名技能编号，请更换编号或编辑原文件。'})

function pathError(code) {
  return Object.assign(new Error(code), {code})
}

function validPath(path) {
  return typeof path === 'string' && path.length <= 1024 && path.split('/').every(part =>
    part && part !== '.' && part !== '..' && !/[\\:*?"<>|\u0000-\u001f]|[. ]$/u.test(part)
    && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part))
}

const pathInfo = path => lstat(path, {bigint: true}).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return null
})
const sameFile = (first, second) => first && second && first.dev === second.dev && first.ino === second.ino
const sameBytes = (first, second) => first ? Boolean(second?.equals(first)) : second === null

function inside(root, path) {
  const name = relative(root, path)
  return name && !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep)
}

async function verifyPath(root, path, expected) {
  const actual = await realpath(path)
  if (!inside(root, actual) || relative(path, actual) || (expected && !sameFile(expected, await pathInfo(path)))) {
    throw pathError('PERMISSION_DENIED')
  }
}

async function projectRoot(project) {
  const root = await realpath(project.directory)
  if (relative(resolve(project.directory), root)) throw pathError('PERMISSION_DENIED')
  return root
}

async function confined(root, path, {createParents = false, allowLinks = false} = {}) {
  if (!validPath(path)) throw pathError('INVALID_INPUT')
  const parts = path.split('/')
  let current = root
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part)
    const parent = index < parts.length - 1
    let info = await pathInfo(current)
    if (!info && createParents && parent) {
      if (index > 0) await verifyPath(root, dirname(current))
      else if (relative(root, await realpath(root))) throw pathError('PERMISSION_DENIED')
      await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error })
      info = await pathInfo(current)
    }
    if (!info) return {path: resolve(current, ...parts.slice(index + 1)), info: null}
    if (info.isSymbolicLink()) {
      if (!allowLinks) throw pathError('PERMISSION_DENIED')
      current = await realpath(current)
      if (!inside(root, current)) throw pathError('PERMISSION_DENIED')
      info = await pathInfo(current)
    }
    await verifyPath(root, current, info)
    if (!parent) return {path: current, info}
    if (!info.isDirectory()) throw pathError('INVALID_INPUT')
  }
}

async function readBytes(root, path, limit, options) {
  if (options?.skillImport && !publicImportPath(path)) throw pathError('PERMISSION_DENIED')
  const source = await confined(root, path, options)
  const target = relative(root, source.path).split(sep).join('/')
  const singleLink = options?.governance || options?.skillImport
  if (options?.governance && !validGovernanceSource(target) || options?.skillImport && !publicImportPath(target)) {
    throw pathError('PERMISSION_DENIED')
  }
  if (!source.info) return null
  if (!source.info.isFile() || source.info.size > limit) throw pathError('INVALID_INPUT')
  const file = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await file.stat({bigint: true})
    if (!opened.isFile() || !sameFile(opened, source.info) || (singleLink && opened.nlink !== 1n)) {
      throw pathError('PERMISSION_DENIED')
    }
    await verifyPath(root, source.path, opened)
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    while (length < buffer.length) {
      const {bytesRead} = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > limit) throw pathError('INVALID_INPUT')
    await verifyPath(root, source.path, opened)
    if (singleLink && (await file.stat({bigint: true})).nlink !== 1n) throw pathError('PERMISSION_DENIED')
    return buffer.subarray(0, length)
  } finally {
    await file.close()
  }
}

function publicImportPath(path) {
  const parts = projectPathParts(path)
  if (!parts) return false
  const [first, second] = parts.map(part => part.toLowerCase())
  return !privateProjectPath(first === '.claude' && second === 'skills' ? parts.slice(2) : parts)
}

export async function readGovernanceSource(project, path) {
  if (!validGovernanceSource(path)) return {code: 'INVALID_INPUT'}
  if (!(await projectConfig(project))?.capabilities.includes('project.read')) return {code: 'PERMISSION_DENIED'}
  try {
    const root = await projectRoot(project)
    const bytes = await readBytes(root, path, 1024 * 1024, {allowLinks: true, governance: true})
    return bytes ? {projectId: project.projectId, storeId: project.storeId, path, text: utf8.decode(bytes)} : {code: 'NOT_FOUND'}
  } catch (error) {
    if (['PERMISSION_DENIED', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return {code: 'PERMISSION_DENIED'}
    if (error.code === 'ENOENT') return {code: 'NOT_FOUND'}
    if (['INVALID_INPUT', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(error.code)) return {code: 'INVALID_INPUT'}
    throw error
  }
}

async function registry(root, relative) {
  const bytes = await readBytes(root, relative, catalogLimit)
  return bytes ? JSON.parse(utf8.decode(bytes)) : null
}

async function projectConfig(project) {
  try {
    const config = JSON.parse(await readFile(project.configPath, 'utf8'))
    if (config.project_id === project.projectId && config.store_id === project.storeId && Array.isArray(config.capabilities)) return config
  } catch {}
  return null
}

async function discover(root, registeredIds, registeredSources) {
  const discovered = []
  let visited = 0
  for (const base of discoveryBases) {
    const location = await confined(root, base, {allowLinks: true}).catch(() => null)
    if (!location?.info?.isDirectory()) continue
    const directories = await opendir(location.path).catch(() => null)
    if (!directories) continue
    for await (const entry of directories) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (visited++ >= maxEntries) return discovered
      const source = `${base}/${entry.name}/SKILL.md`
      try {
        const bytes = await readBytes(root, source, catalogLimit, {allowLinks: true, governance: true})
        if (!bytes?.length) continue
        const text = utf8.decode(bytes)
        if (!text.trim()) continue
        const {name, description} = skillMarkdown(text)
        const suggestedId = suggestedSkillId(name, entry.name)
        if (!suggestedId) continue
        discovered.push({suggestedId, name: name.slice(0, 160) || entry.name, description: description.slice(0, 600),
          source, bodyDigest: digest(bytes), alreadyRegistered: registeredSources.has(source)
            || registeredIds.has(suggestedId) || registeredIds.has(entry.name)})
      } catch {
        // Unreadable, oversized and out-of-workspace discovery entries stay outside the catalog.
      }
    }
  }
  return discovered
}

const strings = values => Array.isArray(values) ? values.filter(value => typeof value === 'string').slice(0, 40) : []
const entries = value => Array.isArray(value?.skills) ? value.skills : []
const assessmentFor = (records, id, source) => records.find(entry => entry?.skill_id === id && entry.path === source)

function versionSummary(version) {
  const coverage = Object.fromEntries(dimensions.flatMap(key => {
    const value = version.coverage?.[key]
    if (!value || typeof value !== 'object') return []
    return [[key, {
      highestRecorded: Number.isFinite(value.best) ? value.best : null,
      independent_requests: Number.isSafeInteger(value.independent_requests) && value.independent_requests >= 0
        ? value.independent_requests : null,
      independent_pairs: key === 'reuse_benefit' && Number.isSafeInteger(value.independent_pairs) && value.independent_pairs >= 0
        ? value.independent_pairs : null,
      nullReasons: strings(value.null_reasons),
    }]]
  }))
  return { version: version.version, status: version.status, validationStatus: version.validation_status,
    digest: version.body_digest, assessment: coverage, evidenceRefs: strings(version.evidence_refs),
    reviewRefs: strings(version.review_refs), decisionRef: typeof version.decision_ref === 'string' ? version.decision_ref : null }
}

export async function skillLibrary(project) {
  const config = await projectConfig(project)
  if (!config?.capabilities.includes('project.read')) return { code: 'PERMISSION_DENIED' }
  try {
    const root = await projectRoot(project)
    const [projectCatalog, workspaceCatalog, sharedCatalog, frameworkCatalog, projectAssessments, sharedAssessments, frameworkAssessments] = await Promise.all([
      registry(root, bases.project + '/registry.json'),
      registry(root, workspaceBase + '/registry.json'),
      registry(root, bases.shared + '/registry.json'),
      registry(root, bases.framework + '/registry.json'),
      registry(root, bases.project + '/assessments/registry.json'),
      registry(root, bases.shared + '/assessments/registry.json'),
      registry(root, bases.framework + '/assessments/registry.json'),
    ])
    const frameworkProject = frameworkCatalog?.project_id ?? projectCatalog?.project_id
    const migratedAssessments = projectAssessments?.library_scope === 'project'
      && (frameworkProject === undefined || projectAssessments.project_id === frameworkProject)
      ? entries(projectAssessments) : []
    const items = []
    const winners = new Map()
    const registeredSources = new Set()
    let hasRegistry = false
    for (const [scope, base, catalog, assessments] of [
      ['project', bases.project, projectCatalog, projectAssessments],
      ['project', workspaceBase, workspaceCatalog?.project_id === project.projectId ? workspaceCatalog : null, null],
      ['shared', bases.shared, sharedCatalog, sharedAssessments],
      ['framework', bases.framework, frameworkCatalog, frameworkAssessments],
    ]) {
      if (catalog?.schema_version !== 1 || catalog?.scope !== scope) continue
      hasRegistry = true
      const matchingAssessments = assessments?.library_scope === scope && assessments.project_id === catalog.project_id
        ? entries(assessments) : []
      for (const item of entries(catalog).slice(0, maxEntries)) {
        if (typeof item?.skill_id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,95}$/u.test(item.skill_id) ||
            typeof item.version !== 'string' || item.version.length > 60 ||
            item.source !== `${base}/${item.skill_id}/SKILL.md`) continue
        if (typeof item.imported_from?.relative_path === 'string') registeredSources.add(item.imported_from.relative_path)
        const alias = typeof item.discovery_name === 'string' && /^[\w-]+$/u.test(item.discovery_name)
          ? item.discovery_name : null
        const names = new Set([item.skill_id, alias ?? item.skill_id])
        const conflicts = [...names].map(name => winners.get(name)).filter(Boolean)
        if (conflicts.length) {
          for (const winner of conflicts) {
            if (scope === 'framework' && winner.scope === 'project') winner.overridesFramework = true
          }
          continue
        }
        let associated = assessmentFor(matchingAssessments, item.skill_id, item.source)
        if (!associated && scope === 'framework') {
          const legacySource = `${bases.project}/${item.skill_id}/SKILL.md`
          associated = assessmentFor(migratedAssessments, item.skill_id, item.source)
          if (!associated && item.legacy_source === legacySource) {
            associated = assessmentFor(migratedAssessments, item.skill_id, legacySource)
          }
        }
        const versions = Array.isArray(associated?.versions) ?
          associated.versions.filter(entry => typeof entry?.version === 'string').slice(0, 24).map(versionSummary) : []
        const current = versions.find(version => version.version === item.version
          && (!item.body_digest || version.digest === item.body_digest))
        const row = { id: item.skill_id, title: typeof item.title === 'string' ? item.title : alias ? '$' + alias : item.skill_id, scope, baseScope: scope,
          version: item.version, digest: item.body_digest ?? null, status: current?.status ?? item.status ?? null, source: item.source, versions }
        if (typeof item.description === 'string') row.description = item.description.slice(0, 600)
        items.push(row)
        for (const name of names) winners.set(name, row)
      }
    }
    const discovered = await discover(root, winners, registeredSources)
    const targetBase = projectCatalog ? bases.project : workspaceBase
    const writable = config.capabilities.includes('knowledge.write')
    if (!hasRegistry) return { status: 'unavailable', data: null, projectId: project.projectId, storeId: project.storeId,
      reason: '此项目没有登记 Skill 目录。', discovered, targetBase, writable }
    const version = digest(JSON.stringify([project.projectId, project.storeId, items]))
    return { status: 'available', data: { projectId: project.projectId, storeId: project.storeId, version, items },
      discovered, targetBase, writable }
  } catch (error) {
    if (error.code === 'PERMISSION_DENIED') return { code: error.code }
    throw error
  }
}

async function writeNewFile(root, path, content) {
  await verifyPath(root, dirname(path))
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0))
  let info
  try {
    info = await file.stat({bigint: true})
    await verifyPath(root, path, info)
    await file.writeFile(content)
    return info
  } catch (error) {
    if (info) await unlinkChecked(root, path, info).catch(() => {})
    throw error
  } finally {
    await file.close()
  }
}

async function publish(root, temporary, info, destination, replace = false) {
  await verifyPath(root, temporary, info)
  await verifyPath(root, dirname(destination))
  if (replace) await rename(temporary, destination)
  else await link(temporary, destination)
}

async function unlinkChecked(root, path, info) {
  await verifyPath(root, path, info)
  await unlink(path)
}

async function syncDiscovery(root, skillId, body) {
  try {
    const target = await confined(root, `.agents/skills/${skillId}/SKILL.md`, {createParents: true})
    if (target.info) return false
    const temporary = resolve(dirname(target.path), `.skill-${randomUUID()}.tmp`)
    const info = await writeNewFile(root, temporary, body)
    try { await publish(root, temporary, info, target.path) }
    finally { await unlinkChecked(root, temporary, info) }
    return true
  } catch {
    return false
  }
}

const busy = () => ({status: 'conflict', code: 'CATALOG_BUSY', reason: '技能目录正在更新，请稍后重试。'})
const pendingWrites = new Map()
const staleLockMs = 60_000

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code !== 'ESRCH' }
}

async function clearLock(root, lock, info) {
  for (const name of ['registry.tmp', 'body', 'owner.json']) {
    await verifyPath(root, lock, info)
    const path = resolve(lock, name)
    const file = await pathInfo(path)
    if (file) await unlinkChecked(root, path, file)
  }
  await verifyPath(root, lock, info)
  await rmdir(lock)
}

async function rollbackBody(root, lock, source) {
  const staged = await pathInfo(resolve(lock, 'body'))
  if (!staged?.isFile()) return
  const target = await confined(root, source)
  if (sameFile(staged, target.info)) await unlinkChecked(root, target.path, staged)
}

async function catalogLock(root, lock, base, id) {
  await verifyPath(root, dirname(lock))
  try {
    await mkdir(lock)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const old = await pathInfo(lock)
    if (old?.isSymbolicLink()) throw pathError('PERMISSION_DENIED')
    if (!old?.isDirectory() || Date.now() - Number(old.mtimeMs) <= staleLockMs) return null
    await verifyPath(root, lock, old)
    const bytes = await readBytes(root, `${base}/.registry-write.lock/owner.json`, 1024)
    // The writer may have stopped before finishing the owner file.
    let owner
    try { if (bytes) owner = JSON.parse(utf8.decode(bytes)) } catch {}
    if (processAlive(owner?.pid)) return null
    try {
      if (typeof owner?.id === 'string' && skillIdPattern.test(owner.id)) {
        const source = `${base}/${owner.id}/SKILL.md`
        const live = await registry(root, base + '/registry.json')
        await verifyPath(root, lock, old)
        if (!entries(live).some(item => item?.source === source)) await rollbackBody(root, lock, source)
      }
      await clearLock(root, lock, old)
      await verifyPath(root, dirname(lock))
      await mkdir(lock)
    } catch (recoveryError) {
      if (['ENOENT', 'EEXIST', 'ENOTEMPTY', 'PERMISSION_DENIED'].includes(recoveryError.code)) return null
      throw recoveryError
    }
  }
  const info = await pathInfo(lock)
  await verifyPath(root, lock, info)
  await writeNewFile(root, resolve(lock, 'owner.json'), JSON.stringify({pid: process.pid, id}))
  return info
}

async function registerSkill(project, root, skill, body, status, syncAgentsDiscovery) {
  const {skill_id: id, discovery_name: alias} = skill
  const previous = pendingWrites.get(root)
  const {promise, resolve: release} = Promise.withResolvers()
  pendingWrites.set(root, promise)
  try {
    await previous
    const legacy = await confined(root, bases.project + '/registry.json')
    const base = legacy.info ? bases.project : workspaceBase
    const pathname = base + '/registry.json'
    const targetRegistry = await confined(root, pathname, {createParents: true})
    const lock = resolve(dirname(targetRegistry.path), '.registry-write.lock')
    const locked = await catalogLock(root, lock, base, id)
    if (!locked) return busy()
    let cleanup = true
    try {
      const otherPathname = (base === workspaceBase ? bases.project : workspaceBase) + '/registry.json'
      const [before, otherBefore] = await Promise.all([
        readBytes(root, pathname, catalogLimit), readBytes(root, otherPathname, catalogLimit),
      ])
      const catalog = before ? JSON.parse(utf8.decode(before))
        : {schema_version: 1, scope: 'project', project_id: project.projectId, skills: []}
      const other = otherBefore ? JSON.parse(utf8.decode(otherBefore)) : null
      if (catalog?.schema_version !== 1 || catalog.scope !== 'project' || !Array.isArray(catalog.skills)
        || (base === workspaceBase && catalog.project_id !== project.projectId)) return denied()
      if ([...catalog.skills, ...entries(other)].some(item => [item?.skill_id, item?.discovery_name].some(
        name => name && (name === id || name === alias)))) return conflict()
      if (catalog.skills.length >= maxEntries) return invalid('技能目录已达到当前可登记的条目上限。')
      const source = `${base}/${id}/SKILL.md`
      const target = await confined(root, source, {createParents: true})
      if (target.info) return conflict()
      const entry = {...skill, source, version: '0.1.0', status: 'draft', body_digest: digest(body),
        created_at: new Date().toISOString()}
      const next = JSON.stringify({...catalog, skills: [...catalog.skills, entry]}, null, 2) + '\n'
      if (Buffer.byteLength(next) > catalogLimit) return invalid('技能目录已达到当前可保存的大小上限。')
      const stagedBody = resolve(lock, 'body')
      const stagedRegistry = resolve(lock, 'registry.tmp')
      await verifyPath(root, lock, locked)
      const bodyInfo = await writeNewFile(root, stagedBody, body)
      const registryInfo = await writeNewFile(root, stagedRegistry, next)
      let bodyPublished = false
      try {
        await publish(root, stagedBody, bodyInfo, target.path)
        bodyPublished = true
        const [live, otherLive] = await Promise.all([
          readBytes(root, pathname, catalogLimit), readBytes(root, otherPathname, catalogLimit),
        ])
        if (!sameBytes(before, live) || !sameBytes(otherBefore, otherLive)) {
          await rollbackBody(root, lock, source)
          return busy()
        }
        await publish(root, stagedRegistry, registryInfo, targetRegistry.path, Boolean(before))
      } catch (error) {
        if (bodyPublished) {
          cleanup = false
          await rollbackBody(root, lock, source)
          cleanup = true
        }
        throw error
      }
      const discoverySynced = syncAgentsDiscovery === true && await syncDiscovery(root, id, body)
      return {status, skill: entry, discoverySynced, catalog: await skillLibrary(project)}
    } finally {
      if (cleanup) await clearLock(root, lock, locked)
    }
  } finally {
    if (pendingWrites.get(root) === promise) pendingWrites.delete(root)
    release()
  }
}

async function mutateSkill(project, input, prepare, status) {
  const config = await projectConfig(project)
  if (!config?.capabilities.includes('knowledge.write')) return denied()
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || (input.syncAgentsDiscovery !== undefined && typeof input.syncAgentsDiscovery !== 'boolean')) {
    return invalid('技能请求无效。')
  }
  try {
    const root = await projectRoot(project)
    const prepared = await prepare(root, input)
    if (prepared.code) return prepared
    if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu.test(prepared.skill.skill_id)) return invalid('技能编号不能用作目录名。')
    if (config.capabilities.includes('project.read') && (await skillLibrary(project)).code) return denied()
    return await registerSkill(project, root, prepared.skill, prepared.body, status, input.syncAgentsDiscovery)
  } catch (error) {
    if (['PERMISSION_DENIED', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return denied()
    if (error.code === 'EEXIST') return conflict()
    if (error.code === 'INVALID_INPUT') return invalid('技能文件路径、格式或大小无效。')
    throw error
  }
}

function validBody(body) {
  return typeof body === 'string' && body.trim() && !body.includes('\0') && Buffer.byteLength(body) <= skillBodyLimit
}

export function createProjectSkill(project, input) {
  return mutateSkill(project, input, (_root, {skillId, title, description, body, discoveryName}) => {
    if (typeof skillId !== 'string' || !skillIdPattern.test(skillId) || !validBody(body)
      || typeof description !== 'string' || !description.trim() || description.length > 600
      || (title !== undefined && (typeof title !== 'string' || title.length > 160))
      || (discoveryName !== undefined && (typeof discoveryName !== 'string' || !/^[\w-]{1,64}$/u.test(discoveryName)))) {
      return invalid('请填写有效的技能编号、适用说明和 Markdown 正文，正文上限为 128 KB。')
    }
    const name = title?.trim()
    const alias = discoveryName ?? skillId
    const skill = {skill_id: skillId, discovery_name: alias, description: description.trim(), ...(name ? {title: name} : {})}
    if (!/^\uFEFF?---[ \t]*(?:\r?\n|$)/u.test(body)) {
      body = `---\nname: ${JSON.stringify(name || alias)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${body}`
    }
    if (!validBody(body)) return invalid('加入技能说明后正文超过 128 KB。')
    return {skill, body}
  }, 'created')
}

export function importProjectSkill(project, input) {
  return mutateSkill(project, input, async (root, {relativePath, filename, content, skillId}) => {
    if (skillId !== undefined && (typeof skillId !== 'string' || !skillIdPattern.test(skillId))) {
      return invalid('技能编号仅允许小写字母、数字和连字符。')
    }
    let body = content
    let provenance
    if (relativePath !== undefined) {
      if (!validPath(relativePath) || !/\.md$/iu.test(relativePath) || content !== undefined || filename !== undefined) {
        return invalid('请选择一个工作区内的 Markdown 文件。')
      }
      const buffer = await readBytes(root, relativePath, skillBodyLimit, {allowLinks: true, skillImport: true})
      if (!buffer) return invalid('找不到指定的工作区技能文件。')
      try { body = utf8.decode(buffer) } catch { return invalid('技能文件必须使用 UTF-8 编码。') }
      provenance = {relative_path: relativePath, source_digest: digest(buffer)}
    } else {
      if (!validBody(content) || (filename !== undefined && (!validPath(filename) || filename.includes('/')))) {
        return invalid('请选择 UTF-8 文本文件或粘贴技能正文，正文上限为 128 KB。')
      }
      provenance = {filename: filename || 'SKILL.md', source_digest: digest(content)}
    }
    if (!validBody(body)) return invalid('技能正文为空或超过 128 KB。')
    const {name, description} = skillMarkdown(body)
    const id = skillId ?? suggestedSkillId(name, skillFileId(relativePath ?? filename))
    if (!skillIdPattern.test(id)) return invalid('无法从正文或文件名确定技能编号，请填写技能编号。')
    return {body, skill: {skill_id: id, discovery_name: id, description: description.slice(0, 600),
      ...(name ? {title: name.slice(0, 160)} : {}), imported_from: provenance}}
  }, 'imported')
}
