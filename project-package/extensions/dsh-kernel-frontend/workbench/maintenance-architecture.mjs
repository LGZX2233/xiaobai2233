import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { relative } from 'node:path'
import { moduleIntroduction } from '../../hannes-workbench/client/project-records.js'
import { projectPathParts, privateProjectPath } from '../../hannes-workbench/client/project-path.js'
import { maintenanceNodeId, moduleDirectories, readModuleSourceBytes, recordsRoot } from '../../hannes-workbench/server/module-records.mjs'

export { maintenanceNodeId, readModuleRecords, readModuleRecordSource } from '../../hannes-workbench/server/module-records.mjs'
const utf8 = new TextDecoder('utf-8', {fatal: true})
function nodeDocument(path) {
  const parts = projectPathParts(path)
  return parts && !parts.some(part => part.toLowerCase() === '.xiaobai') && !privateProjectPath(parts) && /\.md$/iu.test(path)
}

// Called only after the session's normal workspace read has verified the Store and project.
async function readRegistry(project) {
  const root = await recordsRoot(project.directory)
  for (const directory of moduleDirectories) {
    const path = directory + '/registry.json'
    const bytes = await readModuleSourceBytes(root, path).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (bytes) return parseRegistry(root, directory, path, bytes)
  }
  return null
}

function parseRegistry(root, directory, path, bytes) {
  const registry = JSON.parse(utf8.decode(bytes))
  if (typeof registry?.document_version !== 'string' || !Array.isArray(registry.nodes)
    || !registry.nodes.length || registry.nodes.length > 256) throw new Error('Invalid module registry')
  const byId = new Map(registry.nodes.map(node => [node?.node_id, node]))
  if (byId.size !== registry.nodes.length || registry.nodes.filter(node => node?.navigation_parent === null).length !== 1
    || registry.nodes.some(node =>
    typeof node?.node_id !== 'string' || !maintenanceNodeId.test(node.node_id)
    || typeof node.document !== 'string' || !nodeDocument(node.document)
    || (node.navigation_parent !== null && !byId.has(node.navigation_parent))
    || !Array.isArray(node.depends_on) || node.depends_on.some(id => !byId.has(id)))) {
    throw new Error('Invalid module declaration')
  }
  for (const node of registry.nodes) {
    const seen = new Set()
    for (let ancestor = node; ancestor; ancestor = byId.get(ancestor.navigation_parent)) {
      if (seen.has(ancestor.node_id)) throw new Error('Cyclic module navigation')
      seen.add(ancestor.node_id)
    }
  }
  const source = { path, sha256: createHash('sha256').update(bytes).digest('hex') }
  return { root, directory, registry, byId, source }
}

async function readNode({root, directory}, node) {
  const document = directory + '/' + node.document
  const body = utf8.decode(await readModuleSourceBytes(root, document))
  const heading = /^#[ \t]+([^\r\n]+)/mu.exec(body)
  const title = heading?.[1]?.trim()
  if (!title) throw new Error('Missing module heading')
  return { body, title, document }
}

async function projectNode(catalog, node) {
  const { body, title, document } = await readNode(catalog, node)
  const responsibility = moduleIntroduction(body)
  return { id: node.node_id, parentId: node.navigation_parent, dependencies: node.depends_on,
    document, title, ...(responsibility && { responsibility }), ...(typeof node.document_version === 'string' && node.document_version.trim() &&
      { documentVersion: node.document_version }) }
}

export async function readWorkspaceArchitecture(repoRoot, project) {
  const catalog = await readRegistry(project)
  if (!catalog) return null
  const { root, registry, source } = catalog
  const version = registry.document_version
  const nodes = await Promise.all(registry.nodes.map(node => projectNode(catalog, node)))
  const pluginRoot = await realpath(repoRoot).catch(() => null)
  return {
    projectArchitecture: { schema: 'project-architecture/1', version, source,
      nodes: nodes.map((node, index) => {
        const updatedAt = registry.nodes[index].updated_at
        return { ...node, ...(typeof updatedAt === 'string' && updatedAt.trim() && { updatedAt }),
          sourceLocator: `/nodes/${index}` }
      }) },
    ...(pluginRoot && relative(pluginRoot, root) === '' && { maintenanceArchitecture: { version, nodes } }),
  }
}

export async function readMaintenanceDocument(project, nodeId) {
  const catalog = await readRegistry(project)
  const node = catalog?.byId.get(nodeId)
  if (!node) return null
  const { document, title, body } = await readNode(catalog, node)
  return { projectId: project.projectId, storeId: project.storeId, nodeId, document, title, body,
    registrySha256: catalog.source.sha256 }
}

export async function readProjectArchitectureSource(project, nodeId) {
  const catalog = await readRegistry(project)
  const entry = catalog?.byId.get(nodeId)
  if (!entry) return null
  return { projectId: project.projectId, storeId: project.storeId, nodeId,
    document: catalog.source.path, sha256: catalog.source.sha256,
    locator: `/nodes/${catalog.registry.nodes.indexOf(entry)}`, entry }
}

