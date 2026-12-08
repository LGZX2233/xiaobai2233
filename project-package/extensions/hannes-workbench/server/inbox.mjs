import { createHash } from 'node:crypto';

const MAX_CURSOR = 16384;
const SOURCE_LIMIT = 16;
const SOURCE_ID = /^[a-z][a-z0-9-]{0,39}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const DIGEST = /^[a-f0-9]{64}$/;
const TARGET_FIELDS = ['moduleId', 'taskId', 'sessionKey'];
const STATE_FIELDS = ['domain', 'delivery', 'attention'];
const INITIAL = Object.freeze({ cursor: null, watermark: null, more: false });

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const offset = value => value === null || (bounded(value, 256) && /^[\x20-\x7e]+$/.test(value));

export const inboxCursorSchema = Object.freeze({ type: 'string', minLength: 1, maxLength: MAX_CURSOR });

function scopeKey(project, scope, invocation) {
  return createHash('sha256').update(JSON.stringify([
    project.key, project.projectId, project.storeId ?? null,
    invocation?.actor?.id ?? null, scope.bindingId ?? null,
    ...TARGET_FIELDS.map(field => scope[field] ?? null),
  ])).digest('hex');
}

function unpackCursor(cursor, key, sources) {
  if (cursor === undefined) return { positions: {}, reset: false };
  if (!bounded(cursor, MAX_CURSOR) || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new TypeError('invalid inbox cursor');
  try {
    const state = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (state.version === 1 && state.scopeKey === key && object(state.positions) &&
      Object.keys(state.positions).length === sources.length && sources.every(({ id }) => {
        const position = state.positions[id];
        return Object.hasOwn(state.positions, id) && object(position) && offset(position.cursor) && offset(position.watermark) && typeof position.more === 'boolean';
      })) return { positions: state.positions, reset: false };
  } catch { /* Rebuild a display cursor from trusted sources. */ }
  return { positions: {}, reset: true };
}

function exactRef(ref, projectId) {
  if (!object(ref) || !DIGEST.test(ref.digest ?? '')) throw new TypeError('inbox item requires an exact source digest');
  if (ref.project_id === projectId && ['object_type', 'object_id', 'revision_id'].every(field => bounded(ref[field], 256))) {
    return { project_id: ref.project_id, object_type: ref.object_type, object_id: ref.object_id, revision_id: ref.revision_id, digest: ref.digest };
  }
  if (ref.project_id === undefined && bounded(ref.kind, 80) && bounded(ref.recordId, 256) && typeof ref.seq === 'string' && ref.seq.length <= 32 && DECIMAL.test(ref.seq)) {
    return { kind: ref.kind, recordId: ref.recordId, seq: ref.seq, digest: ref.digest };
  }
  throw new TypeError('inbox reference is malformed or belongs to another project');
}

function visibleItem(item, source, scope) {
  if (!object(item) || item.projectId !== scope.projectId) throw new TypeError('inbox item belongs to another project');
  // Target selectors narrow a source-authorized row. They cannot grant access.
  if (TARGET_FIELDS.some(field => item[field] !== undefined && item[field] !== scope[field])) return null;
  if (!bounded(item.id, 240) || !bounded(item.kind, 80) || !bounded(item.summary, 240)) throw new TypeError('invalid inbox item');
  const ref = exactRef(item.ref, scope.projectId);
  const states = Object.fromEntries(STATE_FIELDS.filter(field => bounded(item[field], 80)).map(field => [field, item[field]]));
  const result = { id: `${source}:${item.id}`, source, kind: item.kind, summary: item.summary, ref, ...states };
  if (item.kind === 'project-impact') {
    if (!bounded(item.nextStep, 240) || !Array.isArray(item.affectedModules) || item.affectedModules.length > 4 ||
        typeof item.affectedMore !== 'boolean') throw new TypeError('invalid project impact item');
    const affectedModules = item.affectedModules.map(module => exactRef(module, scope.projectId));
    if (affectedModules.some(module => module.object_type !== 'module')) throw new TypeError('invalid project impact module');
    return { ...result, nextStep: item.nextStep, affectedModules, affectedMore: item.affectedMore };
  }
  return result;
}

async function sourcePage(source, context, previous) {
  const retained = status => ({ items: [], position: previous, info: { id: source.id, status, watermark: previous.watermark, hasMore: false } });
  try {
    const pinned = previous.more ? previous.watermark : null;
    const page = await source.readPage({ ...context, after: previous.cursor, watermark: pinned, limit: SOURCE_LIMIT });
    if (page?.status === 'unavailable' || page?.status === 'stale') return retained(page.status);
    if (!object(page) || !Array.isArray(page.items) || page.items.length > SOURCE_LIMIT ||
      !offset(page.cursor) || page.watermark === null || !offset(page.watermark) || typeof page.hasMore !== 'boolean' ||
      (pinned !== null && page.watermark !== pinned) ||
      (previous.cursor !== null && page.cursor === null) ||
      ((page.hasMore || page.items.length > 0) && page.cursor === previous.cursor)) throw new TypeError('invalid inbox source page');
    return {
      items: page.items.map(item => visibleItem(item, source.id, context.scope)).filter(Boolean),
      position: { cursor: page.cursor, watermark: page.watermark, more: page.hasMore },
      info: { id: source.id, status: 'current', watermark: page.watermark, hasMore: page.hasMore },
    };
  } catch {
    // A bad or unavailable source cannot advance its position or expose its error text.
    return retained('stale');
  }
}

/** Host-owned read projection. A display cursor carries no read or write authority. */
export function createInboxReader({ resolveInboxScope, sources } = {}) {
  if (typeof resolveInboxScope !== 'function' || !Array.isArray(sources) || sources.length < 1 || sources.length > 8 ||
    sources.some(source => !object(source) || typeof source.id !== 'string' || !SOURCE_ID.test(source.id) || typeof source.readPage !== 'function') ||
    new Set(sources.map(source => source.id)).size !== sources.length) throw new TypeError('trusted inbox resolver and unique sources are required');
  const readers = sources.map(source => ({ id: source.id, readPage: source.readPage.bind(source) }));
  return async (project, invocation, { cursor } = {}) => {
    const resolved = await resolveInboxScope(project, invocation);
    if (resolved == null) return null;
    if (!object(resolved) || !bounded(project.projectId, 256) || resolved.projectId !== project.projectId ||
      [...TARGET_FIELDS, 'bindingId'].some(field => resolved[field] !== undefined && !bounded(resolved[field], 512))) {
      throw new Error('trusted inbox binding does not identify this project');
    }
    const scope = Object.freeze({ ...resolved });
    const key = scopeKey(project, scope, invocation);
    const { positions, reset } = unpackCursor(cursor, key, readers);
    const pages = await Promise.all(readers.map(source => sourcePage(source, { project, invocation, scope }, Object.hasOwn(positions, source.id) ? positions[source.id] : INITIAL)));
    const next = Object.fromEntries(pages.map(({ info, position }) => [info.id, position]));
    const ids = new Set(), exact = new Set(), items = [];
    for (const item of pages.flatMap(page => page.items)) {
      const identity = JSON.stringify([item.kind, item.ref]);
      if (ids.has(item.id) || exact.has(identity)) continue;
      ids.add(item.id);
      exact.add(identity);
      items.push(item);
    }
    return {
      projectId: project.projectId, scopeKey: key, reset, items,
      cursor: Buffer.from(JSON.stringify({ version: 1, scopeKey: key, positions: next })).toString('base64url'),
      hasMore: pages.some(({ info }) => info.hasMore), sources: pages.map(({ info }) => info),
    };
  };
}
