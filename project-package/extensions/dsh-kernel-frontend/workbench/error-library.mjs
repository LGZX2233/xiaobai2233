import { createHash } from 'node:crypto'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Only the registered workspace's own curated error records belong to this reader.
export async function errorLibrary(project, cursor = null, limit = 12) {
  const config = JSON.parse(await readFile(project.configPath, 'utf8'))
  if (config.project_id !== project.projectId || config.store_id !== project.storeId
    || !config.capabilities?.includes('project.read')) return { code: 'PERMISSION_DENIED' }
  if (!Number.isInteger(limit) || limit < 1 || limit > 24) return { code: 'INVALID_INPUT' }
  const root = await realpath(project.directory)
  const directory = resolve(root, 'kernel-management', 'errors')
  let names
  try {
    if (await realpath(directory) !== directory) return { code: 'PERMISSION_DENIED' }
    names = (await readdir(directory, { withFileTypes: true })).filter(entry =>
      entry.isFile() && /^ERR-[\w-]+\.md$/u.test(entry.name)).map(entry => entry.name).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'unavailable', data: null, reason: '此项目没有登记历史错误目录。' }
    throw error
  }
  const boundary = cursor && /^([0-9a-f]{64})\.(ERR-[\w-]+\.md)$/u.exec(cursor)
  if (cursor !== null && !boundary) return { code: 'INVALID_INPUT' }
  const start = boundary ? names.indexOf(boundary[2]) + 1 : 0
  const snapshot = createHash('sha256').update(JSON.stringify([project.projectId, project.storeId]))
  const items = []
  let pageBytes = 0
  let pageFull = false
  let latest = 0
  for (const [i, name] of names.entries()) {
    const path = join(directory, name)
    if (await realpath(path) !== path) return { code: 'PERMISSION_DENIED' }
    const info = await stat(path)
    if (!info.isFile() || info.size > 512 * 1024) return { status: 'unavailable', data: null, reason: '错误记录超出支持的文件范围。' }
    const bytes = await readFile(path)
    const digest = createHash('sha256').update(bytes).digest('hex')
    snapshot.update(JSON.stringify([name, digest]))
    latest = Math.max(latest, info.mtimeMs)
    if (i >= start && items.length === limit) pageFull = true
    if (i >= start && !pageFull) {
      const body = bytes.toString('utf8')
      const title = /^#\s+(.+)$/mu.exec(body)?.[1] ?? name.slice(0, -3)
      const item = { id: name.slice(0, -3), title, kind: 'error', category: '项目错误记录',
        source: 'kernel-management/errors/' + name, digest, tags: [], body }
      const itemBytes = Buffer.byteLength(JSON.stringify(item))
      if (itemBytes > 780000) return { status: 'unavailable', data: null, reason: '错误记录正文超出单页大小限制。' }
      pageFull = pageBytes + itemBytes > 780000
      if (!pageFull) {
        items.push(item)
        pageBytes += itemBytes
      }
    }
  }
  const version = snapshot.digest('hex')
  if (boundary && (!start || boundary[1] !== version)) return { code: 'STALE_REVISION' }
  return { status: 'available', data: { projectId: project.projectId, storeId: project.storeId,
    generatedAt: new Date(latest || (await stat(directory)).mtimeMs).toISOString(), version, items,
    nextCursor: pageFull ? version + '.' + names[start + items.length - 1] : null } }
}
