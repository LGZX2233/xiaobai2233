import { isAbsolute } from 'node:path';

// Deployment owns connections. Browser receives opaque keys and display metadata only.
export function projectDirectory(config, { connect, projects } = {}) {
  const rows = projects ?? config?.projects ?? (connect || config ? [{ key: 'default', projectId: config?.projectId, name: config?.projectId ?? '当前项目', ...config }] : []);
  if (!Array.isArray(rows) || rows.length > 100) throw new TypeError('invalid project directory');
  const entries = new Map(), projectIds = new Set(), storeIds = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.projectId !== 'string' || !row.projectId.trim() || row.projectId.length > 160) throw new TypeError('explicit projectId required');
    if (row.storeId != null && (typeof row.storeId !== 'string' || !row.storeId.trim() || row.storeId.length > 160)) throw new TypeError('invalid storeId');
    if (projectIds.has(row.projectId) || (row.storeId != null && storeIds.has(row.storeId))) throw new TypeError('projectId and storeId must identify one configured project');
    const key = row.key ?? 'default';
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key) || entries.has(key)) throw new TypeError('unique opaque project keys required');
    if (!connect && (!row.projectId || ![row.python, row.cwd, row.hostConfig].every(value => typeof value === 'string' && isAbsolute(value)))) throw new TypeError('explicit absolute host paths and projectId required');
    entries.set(key, { ...row, key, name: row.name ?? row.projectId ?? '当前项目' });
    projectIds.add(row.projectId);
    if (row.storeId != null) storeIds.add(row.storeId);
  }
  return {
    list: () => [...entries.values()].map(row => ({ key: row.key, name: row.name, projectId: row.projectId ?? null, storeId: row.storeId ?? null, group: row.group ?? '本机项目', access: 'read', identity: 'deployment-configured' })),
    all: () => [...entries.values()],
    get(key) {
      const selected = key ?? (entries.size === 1 ? entries.keys().next().value : null);
      if (!selected || !entries.has(selected)) throw new Error('请选择已登记的项目。');
      return entries.get(selected);
    },
  };
}
