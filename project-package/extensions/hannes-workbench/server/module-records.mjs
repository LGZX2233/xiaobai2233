import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { posix, relative, resolve } from 'node:path'
import { privateProjectPath, projectPathParts } from '../client/project-path.js'
import { readCrossPlatformConversations } from './cross-platform-conversations.mjs'

export const moduleDirectories = ['project-package/docs/modules', 'docs/modules']
const maxSourceBytes = 1024 * 1024
export const maintenanceNodeId = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,120}$/
const utf8 = new TextDecoder('utf-8', {fatal: true})

const executionAreas = ['kernel-management/executions', '.xiaobai/executions', '.xiaobai/records', 'executions', 'records']
const executionDirectories = [...executionAreas, '.xiaobai', 'docs', 'project-package/docs']
const errorDirectories = ['kernel-management/errors', '.xiaobai/errors', 'docs/errors', 'errors']
const scanPrefixBytes = 12 * 1024
const scanDeadlineMs = 50
const scanBatchSize = 12
const recordLabel = /handoff|report|postmortem|execution|record|decision|(?:^|\/)adr|changelog|交接|执行|记录|决策|复盘|验收/iu
const designLabel = /design|architecture|spec|interface|contract|设计|架构|规格|接口/iu

function pathIssue(code) {
  return Object.assign(new Error(code), {code})
}

// Validate portable path components before handing them to the OS. In particular,
// Windows folds trailing dots/spaces and accepts alternate streams and DOS aliases.
function recordPathParts(path) {
  const parts = projectPathParts(path)
  if (!parts) return null
  if (privateProjectPath(parts)) throw pathIssue('PERMISSION_DENIED')
  return parts
}

function markdownPath(path) {
  return /\.md$/i.test(path ?? '') && recordPathParts(path) !== null
}

export async function recordsRoot(directory) {
  const root = await realpath(directory)
  if (relative(resolve(directory), root) || !(await lstat(directory)).isDirectory()) throw pathIssue('PERMISSION_DENIED')
  return root
}

async function verifyRecordPath(absolute) {
  if (relative(absolute, await realpath(absolute))) throw pathIssue('PERMISSION_DENIED')
}

async function readRecordFile(root, path, limit = maxSourceBytes, {prefix = false, raw = false} = {}) {
  const absolute = resolve(root, ...recordPathParts(path))
  await verifyRecordPath(absolute)
  const info = await lstat(absolute, {bigint: true})
  if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1n)) throw pathIssue('PERMISSION_DENIED')
  if (!info.isFile() || info.size > maxSourceBytes) throw pathIssue('INVALID_INPUT')
  const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await file.stat({bigint: true})
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== info.dev || opened.ino !== info.ino) {
      throw pathIssue('PERMISSION_DENIED')
    }
    if (opened.size > maxSourceBytes) throw pathIssue('INVALID_INPUT')
    await verifyRecordPath(absolute)
    const size = Number(opened.size)
    const buffer = Buffer.alloc(Math.min(limit + 1, size + 1))
    let length = 0
    while (length < buffer.length) {
      const {bytesRead} = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    await verifyRecordPath(absolute)
    const after = await lstat(absolute, {bigint: true})
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size
      || after.nlink !== 1n || after.mtimeNs !== opened.mtimeNs) throw pathIssue('PERMISSION_DENIED')
    if (!prefix && length !== size) throw pathIssue('INVALID_INPUT')
    if (raw) return buffer.subarray(0, length)
    // A prefix may end mid-character. Full source reads still require valid UTF-8.
    const text = prefix && length < size ? buffer.subarray(0, limit).toString('utf8')
      : utf8.decode(buffer.subarray(0, length))
    return {text, updatedAt: opened.mtime.toISOString()}
  } finally {
    await file.close()
  }
}

export function readModuleSourceBytes(root, path) {
  return readRecordFile(root, path, maxSourceBytes, {raw:true})
}

export async function readModuleRecordSource(directory, {path, projectId, storeId}) {
  try {
    if (!markdownPath(path)) return {code: 'INVALID_INPUT'}
    const {text} = await readRecordFile(await recordsRoot(directory), path)
    if (text.includes('\0')) return {code: 'INVALID_INPUT'}
    return {projectId, storeId, path, text}
  } catch (error) {
    if (['EACCES', 'EPERM', 'ELOOP', 'PERMISSION_DENIED'].includes(error.code)) return {code: 'PERMISSION_DENIED'}
    if (['INVALID_INPUT', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(error.code)) return {code: 'INVALID_INPUT'}
    return {code: 'NOT_FOUND'}
  }
}

function markdownLinks(text, document) {
  const targets = new Set()
  const links = /(?<!!)\[[^\]\r\n]*\]\(\s*(<[^>\r\n]+>|(?:[^()\s]|\([^()\s]*\))+)|^ {0,3}\[[^\]\r\n]+\]:[ \t]*(<[^>\r\n]+>|\S+)/gmu
  for (const match of text.matchAll(links)) {
    if (targets.size >= 64) break
    try {
      const target = decodeURIComponent((match[1] ?? match[2]).replace(/^<|>$/g, '').split(/[#?]/u, 1)[0])
      if (!/\.md$/i.test(target) || target.startsWith('//')) continue
      const base = posix.dirname(document)
      const candidates = target.startsWith('/') ? [target.slice(1)] : [posix.join(base, target), target]
      for (const path of candidates) if (path !== document && markdownPath(path)) targets.add(path)
    } catch { /* Invalid, external or excluded link. */ }
  }
  return [...targets]
}

function metadata(text, name) {
  return new RegExp(`^(?:[ \\t]*\\|[ \\t]*${name}[ \\t]*\\|[ \\t]*|${name}:[ \\t]*)[\\x60"']?([^\\x60"'|\\r\\n]+)`, 'im')
    .exec(text)?.[1]?.trim() || null
}

const markdownTitle = (text, path) => /^#[ \t]+([^\r\n]+)/mu.exec(text)?.[1]?.trim().slice(0, 200)
  || posix.basename(path, posix.extname(path))

function inDirectories(path, directories) {
  const key = path.toLowerCase()
  return directories.some(directory => key === directory || key.startsWith(directory + '/'))
}

function moduleMatch(terms) {
  const escaped = [...new Set(terms.filter(Boolean))].map(term => {
    const value = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return /^[\x20-\x7e]+$/.test(term) ? `(?<![\\p{L}\\p{N}])${value}(?![\\p{L}\\p{N}])` : value
  })
  return escaped.length ? new RegExp(escaped.join('|'), 'iu') : null
}

async function listRecordDirectory(root, path, limit, expired) {
  let directory
  try {
    const parts = recordPathParts(path)
    if (!parts) return []
    const absolute = resolve(root, ...parts)
    await verifyRecordPath(absolute)
    directory = await opendir(absolute)
    await verifyRecordPath(absolute)
    const entries = []
    while (entries.length < limit && !expired()) {
      const entry = await directory.read()
      if (!entry) break
      entries.push(entry)
    }
    return entries
  } catch {
    return []
  } finally {
    await directory?.close().catch(() => {})
  }
}

async function collectRecords(root, bases, links, match, {kind, limit, expires, fileLimit, excluded = []}) {
  const rows = []
  const seen = new Set()
  const scanDirs = new Set(bases)
  const directoryLimit = kind === 'error-record' ? 20 : 72
  let entriesLeft = kind === 'error-record' ? 160 : 768
  let visited = 0
  let partial = false
  const expired = () => performance.now() >= expires
  const readCandidates = async candidates => {
    const unique = [...new Set(candidates)].filter(path => !seen.has(path)).sort((a, b) =>
      Number(match.test(b)) - Number(match.test(a)) || b.localeCompare(a))
    const count = Math.min(fileLimit - seen.size, unique.length)
    for (let index = 0; index < count && !expired(); index += scanBatchSize) {
      const batch = unique.slice(index, Math.min(index + scanBatchSize, count))
      for (const path of batch) seen.add(path)
      const documents = await Promise.all(batch.map(async path => {
        const file = await readRecordFile(root, path, scanPrefixBytes, {prefix: true}).catch(() => null)
        if (!file || file.text.includes('\0')) return null
        const title = markdownTitle(file.text, path)
        if (kind === 'execution-record' && !inDirectories(path, executionAreas) && !recordLabel.test(`${path} ${title}`)) return null
        const at = file.text.search(match)
        if (at < 0 && !match.test(path)) return null
        const start = Math.max(0, at - 60)
        const excerpt = file.text.slice(start, start + 300).replace(/\s+/gu, ' ').trim().slice(0, 240)
        return {path, kind, title, updatedAt: file.updatedAt, excerpt}
      }))
      rows.push(...documents.filter(Boolean))
    }
    if (count < unique.length) partial = true
  }
  await readCandidates(links)
  let level = bases
  for (let depth = 0; level.length && depth < 5; depth++) {
    const count = Math.min(directoryLimit - visited, level.length, entriesLeft)
    if (count < level.length) partial = true
    const next = []
    for (let index = 0; index < count && entriesLeft && !expired() && seen.size < fileLimit; index += scanBatchSize) {
      const batch = level.slice(index, Math.min(index + scanBatchSize, count))
      const capacity = depth === 0 && batch[0] === executionAreas[0] ? Math.min(192, Math.floor(entriesLeft / 3)) : 0
      const perDirectory = Math.min(depth === 0 ? 224 : 40, Math.floor((entriesLeft - capacity) / batch.length))
      const limits = batch.map((_path, offset) => perDirectory + (offset === 0 ? capacity : 0))
      const results = await Promise.all(batch.map((path, offset) => listRecordDirectory(root, path, limits[offset], expired)))
      visited += batch.length
      const files = []
      for (const [offset, entries] of results.entries()) {
        entriesLeft -= entries.length
        if (entries.length === limits[offset]) partial = true
        for (const entry of entries) {
          const path = batch[offset] + '/' + entry.name
          try {
            if (!recordPathParts(path) || inDirectories(path, excluded)) continue
          } catch { continue }
          if (entry.isDirectory() && !scanDirs.has(path)) {
            if (path.split('/').length >= 10) continue
            scanDirs.add(path)
            next.push(path)
          } else if (entry.isFile() && /\.md$/i.test(path)) files.push(path)
        }
      }
      await readCandidates(files)
    }
    level = next.sort((a, b) => {
      const first = posix.basename(a), second = posix.basename(b)
      return Number(/^\d{8}[-_]/.test(second)) - Number(/^\d{8}[-_]/.test(first)) || second.localeCompare(first)
    })
    if (visited >= directoryLimit || !entriesLeft || seen.size >= fileLimit || expired()) {
      partial = true
      break
    }
  }
  return {items: rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path)).slice(0, limit),
    partial: partial || level.length > 0}
}

export async function readModuleRecords(directory, {nodeId = null, moduleName = null, docPath = null, moduleNamespace, projectId, storeId}) {
  const result = {schema: 'module-records/1', projectId, storeId, nodeId,
    ...(moduleNamespace && {moduleNamespace}), specs: [], records: [], errors: [], partial: false}
  const handoffs = nodeId && readCrossPlatformConversations(directory, nodeId, moduleNamespace)
  const root = await recordsRoot(directory).catch(() => null)
  if (!root) return {...result, partial: true, ...(handoffs && {crossPlatformConversations: await handoffs})}
  const expires = performance.now() + scanDeadlineMs
  let catalog
  const registeredDocuments = []
  if (nodeId) {
    for (const base of moduleDirectories) {
      const path = base + '/registry.json'
      const file = await readRecordFile(root, path).catch(() => null)
      if (!file) continue
      // Record indexes only need the document declaration, including migrated registries
      // that predate the complete workspace architecture projection.
      try {
        const nodes = JSON.parse(file.text)?.nodes
        if (!Array.isArray(nodes) || nodes.length > 256) continue
        if (moduleNamespace === 'business') {
          for (const entry of nodes) {
            if (typeof entry?.document === 'string' && projectPathParts(entry.document)) {
              registeredDocuments.push(`${base}/${entry.document.toLowerCase()}`)
            }
          }
          continue
        }
        const entry = nodes.find(entry => entry?.node_id === nodeId)
        if (!entry || typeof entry.document !== 'string' || !markdownPath(entry.document)) continue
        catalog = {node: entry, document: `${base}/${entry.document}`}
        break
      } catch { /* Invalid registries do not block project records. */ }
    }
  }
  const node = catalog?.node
  const registeredPath = catalog?.document
  let links = []
  for (const document of new Set([docPath, registeredPath].filter(Boolean))) {
    if (inDirectories(document, registeredDocuments)) continue
    const file = await Promise.resolve().then(() => markdownPath(document) && readRecordFile(root, document)).catch(() => null)
    if (!file || file.text.includes('\0')) continue
    result.specs.push({path: document, kind: 'module-doc', title: markdownTitle(file.text, document),
      version: (document === registeredPath && typeof node.document_version === 'string' ? node.document_version : null)
        ?? metadata(file.text, '(?:document_version|version)'),
      updatedAt: (document === registeredPath && typeof node.updated_at === 'string' ? node.updated_at : null)
        ?? metadata(file.text, '(?:updated_at|updatedAt)') ?? file.updatedAt})
    links.push(...markdownLinks(file.text, document))
  }
  const documents = new Set(result.specs.map(item => item.path))
  links = [...new Set(links)].filter(path => !documents.has(path) && !inDirectories(path, registeredDocuments))
  const documentNames = [...documents].map(path => posix.basename(path, posix.extname(path)))
    .filter(name => !/^(?:readme|index)$/i.test(name))
  const match = moduleMatch([nodeId, moduleName, ...documentNames])
  const designLinks = links.filter(path => !inDirectories(path, errorDirectories) &&
    (!inDirectories(path, executionAreas) || designLabel.test(posix.basename(path))))
    .sort((a, b) => Number(designLabel.test(b)) - Number(designLabel.test(a)))
  const [designs, records, errors] = await Promise.all([
    (async () => {
      const found = []
      for (let index = 0; index < Math.min(designLinks.length, 24) && found.length < 12 && performance.now() < expires; index += scanBatchSize) {
        const batch = await Promise.all(designLinks.slice(index, index + scanBatchSize).map(async path => {
          const file = await readRecordFile(root, path, scanPrefixBytes, {prefix: true}).catch(() => null)
          if (!file || file.text.includes('\0')) return null
          return {path, kind: 'design-doc', title: markdownTitle(file.text, path),
            version: metadata(file.text, '(?:document_version|version)'),
            updatedAt: metadata(file.text, '(?:updated_at|updatedAt)') ?? file.updatedAt}
        }))
        found.push(...batch.filter(Boolean))
      }
      return found
    })(),
    match && collectRecords(root, executionDirectories, links.filter(path => inDirectories(path, executionDirectories)
      && !inDirectories(path, errorDirectories)), match,
    {kind: 'execution-record', limit: 12, expires, fileLimit: 112, excluded: [...errorDirectories, ...registeredDocuments]}),
    match && collectRecords(root, errorDirectories, links.filter(path => inDirectories(path, errorDirectories)), match,
      {kind: 'error-record', limit: 8, expires, fileLimit: 32, excluded: registeredDocuments}),
  ])
  result.specs.push(...designs.slice(0, 12 - result.specs.length))
  return {...result, records: records?.items ?? [], errors: errors?.items ?? [],
    partial: Boolean(records?.partial || errors?.partial || performance.now() >= expires),
    ...(handoffs && {crossPlatformConversations: await handoffs})}
}
