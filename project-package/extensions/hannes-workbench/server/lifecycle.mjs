import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const KINDS = Object.freeze(['input', 'requirement', 'architecture', 'flow', 'error', 'skill', 'host_event']);
const DIMENSIONS = Object.freeze(['correctness', 'applicability', 'reuse_benefit', 'maintainability']);
const FLOW_STATES = new Set(['not_started', 'running', 'blocked', 'failed', 'unknown', 'cancelled', 'completed']);
const MAX_RECORD_BYTES = 128 * 1024;
const MAX_BATCH_ITEMS = 100;
const MAX_BATCH_BYTES = 1024 * 1024;
const MAX_ITEMS = 500;
const MAX_PENDING_BATCHES = 50;
const DEFAULT_STALE_PENDING_MS = 15 * 60 * 1000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 12000) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
const identifier = value => text(value, 240) && /^[a-zA-Z0-9_.:/-]+$/.test(value);
const list = (value, max = MAX_ITEMS) => Array.isArray(value) && value.length <= max;
const strings = value => list(value) && value.every(item => text(item));
const own = (value, key) => Object.hasOwn(value, key);
const workInput = record => ['input', 'requirement'].includes(record.kind) && record.data.workId !== undefined;
const fail = (message, code = 'LIFECYCLE_INVALID_INPUT', retryClass = 'non_retryable') => {
  const err = new TypeError(message);
  err.code = code;
  err.retryClass = retryClass;
  throw err;
};
const backpressure = (message) => {
  const err = new Error(message);
  err.code = 'LIFECYCLE_BACKPRESSURE';
  err.retryClass = 'retryable_after_reconcile';
  throw err;
};
const SEMANTIC_FIELDS = new Set(['intent', 'context', 'reason', 'action', 'result', 'limitations', 'evidence', 'applicability', 'intervention', 'unknowns']);
export const lifecycleConversationRef = (projectKey, sessionKey) => createHash('sha256').update(JSON.stringify([projectKey, sessionKey])).digest('hex');

function validateSemantics(value) {
  if (!object(value) || Object.keys(value).some(key => !SEMANTIC_FIELDS.has(key))) fail('invalid lifecycle semantics');
  for (const entry of Object.values(value)) if (entry !== null && !text(entry, 12000) && !strings(entry)) fail('semantic content must be text, text list or unknown');
}

function validateScope(scope) {
  if (!object(scope) || !['project', 'session'].includes(scope.kind) || Object.keys(scope).some(key => !['kind', 'sessionKey'].includes(key)) || (scope.kind === 'session' ? !text(scope.sessionKey, 240) : own(scope, 'sessionKey'))) fail('invalid lifecycle scope');
}

function validateRelations(relations) {
  if (!list(relations, 100)) fail('bounded lifecycle relations required');
  const seen = new Set();
  for (const relation of relations) {
    if (!object(relation) || Object.keys(relation).some(key => !['type', 'kind', 'recordId', 'seq', 'digest'].includes(key)) || !['corrects', 'supersedes'].includes(relation.type) || !KINDS.includes(relation.kind) || !identifier(relation.recordId) || !/^[1-9][0-9]*$/.test(relation.seq ?? '') || !/^[a-f0-9]{64}$/.test(relation.digest ?? '')) fail('invalid exact lifecycle relation');
    const key = relation.type + ':' + relation.seq;
    if (seen.has(key)) fail('duplicate lifecycle relation');
    seen.add(key);
  }
}

function effectiveScope(event, projectKey) {
  const sessionKey = event.scope?.kind === 'session' ? event.scope.sessionKey : ['input', 'host_event'].includes(event.kind) ? event.data.sessionKey : undefined;
  if (event.scope?.kind === 'project') return { kind: 'project', classification: 'explicit' };
  if (sessionKey !== undefined) return { kind: 'session', conversationRef: lifecycleConversationRef(projectKey, sessionKey), classification: event.scope ? 'explicit' : 'derived' };
  return { kind: 'unknown', classification: 'unknown' };
}

export function validateLifecycleReadOptions(options = {}) {
  if (!object(options) || Object.keys(options).some(key => !['scope', 'conversationRef', 'asOf'].includes(key))) fail('invalid lifecycle read options');
  if (options.scope !== undefined && !['all', 'project', 'session', 'unknown'].includes(options.scope)) fail('invalid lifecycle read scope');
  if (options.conversationRef !== undefined && (!/^[a-f0-9]{64}$/.test(options.conversationRef) || options.scope !== 'session')) fail('conversation filter requires session scope');
  if (options.asOf !== undefined && !/^(0|[1-9][0-9]*)$/.test(options.asOf)) fail('invalid lifecycle asOf');
  return options;
}

export function validateLifecycleHistoryOptions(options) {
  if (!object(options) || Object.keys(options).some(key => !['kind', 'recordId', 'beforeSeq', 'limit', 'scope', 'conversationRef', 'asOf'].includes(key)) ||
      !KINDS.includes(options.kind) || !identifier(options.recordId) ||
      (options.beforeSeq !== undefined && !/^[1-9][0-9]*$/.test(options.beforeSeq)) ||
      (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100))) {
    fail('invalid lifecycle history selection');
  }
  validateLifecycleReadOptions({
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    ...(options.conversationRef !== undefined ? { conversationRef: options.conversationRef } : {}),
    ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
  });
  return options;
}

// Durable input must be JSON data. Reject lossy conversions before hashing or opening a transaction.
function jsonData(value, seen = new Set(), depth = 0) {
  if (depth > 40) fail('lifecycle JSON nesting too deep');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('lifecycle JSON number must be finite'); return; }
  if (typeof value !== 'object' || seen.has(value)) fail('lifecycle JSON data required');
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) fail('lifecycle plain JSON object required');
  if (Object.getOwnPropertySymbols(value).length) fail('lifecycle JSON symbol field refused');
  seen.add(value);
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!own(descriptor, 'value')) fail('lifecycle JSON accessor refused');
    jsonData(descriptor.value, seen, depth + 1);
  }
  if (Array.isArray(value) && Object.keys(value).length !== value.length) fail('lifecycle JSON sparse array refused');
  seen.delete(value);
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function validateFlow(data) {
  if (!list(data.nodes) || data.nodes.length === 0) fail('flow nodes required');
  const nodes = new Map();
  for (const node of data.nodes) {
    if (!object(node) || !identifier(node.id) || nodes.has(node.id) || !FLOW_STATES.has(node.status)) fail('invalid flow node or state');
    if (!strings(node.dependsOn) || new Set(node.dependsOn).size !== node.dependsOn.length) fail('flow dependencies required');
    if (node.title !== undefined && !text(node.title)) fail('invalid flow node title');
    if (node.references !== undefined && !strings(node.references)) fail('invalid flow references');
    if (node.semantics !== undefined) validateSemantics(node.semantics);
    if (node.range !== undefined && (!Array.isArray(node.range) || node.range.length !== 2 || !node.range.every(Number.isFinite) || node.range[0] < 0 || node.range[0] > node.range[1] || node.range[1] > 100)) fail('invalid flow range');
    nodes.set(node.id, node);
  }
  const visited = new Set(), active = new Set();
  function visit(id) {
    if (active.has(id)) fail('cyclic flow dependency');
    if (visited.has(id)) return;
    active.add(id);
    for (const dependency of nodes.get(id).dependsOn) {
      if (!nodes.has(dependency)) fail('missing flow dependency');
      visit(dependency);
    }
    active.delete(id); visited.add(id);
  }
  for (const id of nodes.keys()) visit(id);
  if (data.references !== undefined && !strings(data.references)) fail('invalid flow references');
}

function validateData(kind, data) {
  if (!object(data)) fail('lifecycle record data object required');
  if (data.semantics !== undefined) validateSemantics(data.semantics);
  if (kind === 'input') {
    if (!text(data.sessionKey, 240) || !((Number.isSafeInteger(data.seq) && data.seq >= 0) || (typeof data.seq === 'string' && /^(0|[1-9][0-9]*)$/.test(data.seq))) || typeof data.text !== 'string' || data.text.length > 64000 || !own(data, 'analysis') || (data.analysis !== null && !object(data.analysis))) fail('invalid lifecycle input');
    if (data.workId !== undefined && (!identifier(data.workId) ||
        (data.turn !== undefined && (!Number.isSafeInteger(data.turn) || data.turn < 1)))) fail('invalid lifecycle work source');
    if (data.sharedWithWork !== undefined && (data.sharedWithWork !== true || data.workId === undefined)) fail('invalid lifecycle work sharing scope');
    if (data.requiresRevision !== undefined && (data.requiresRevision !== true || data.sharedWithWork !== true)) fail('invalid lifecycle work correction scope');
  } else if (kind === 'requirement') {
    if (!text(data.title) || !(text(data.text, 64000) || (data.inputId !== undefined && data.text === '')) || (data.status !== undefined && !text(data.status, 120))) fail('invalid lifecycle requirement');
    if (data.inputId !== undefined && (!identifier(data.inputId) || !object(data.analysis) || Object.keys(data.analysis).length === 0)) fail('linked requirement analysis required');
  } else if (kind === 'architecture') {
    if (!text(data.title) || !text(data.diagramSource, 64000) || !text(data.status, 120) || (data.modules !== undefined && !strings(data.modules))) fail('invalid lifecycle architecture');
  } else if (kind === 'flow') {
    validateFlow(data);
  } else if (kind === 'error') {
    if (!identifier(data.issueId) || !identifier(data.occurrenceId) || !text(data.summary) || !text(data.status, 120) || !own(data, 'cause') || !(data.cause === null || text(data.cause) || object(data.cause)) || !strings(data.evidence)) fail('invalid lifecycle error');
  } else if (kind === 'skill') {
    if (![data.skillId, data.version, data.requestId, data.stage].every(value => text(value, 240)) || !object(data.scores) || !object(data.evidence)) fail('invalid lifecycle skill');
    if (Object.keys(data.scores).some(key => !DIMENSIONS.includes(key)) || Object.keys(data.evidence).some(key => !DIMENSIONS.includes(key))) fail('invalid skill scoring dimension');
    for (const dimension of DIMENSIONS) {
      if (!own(data.scores, dimension) || ![null, 0, 1, 2].includes(data.scores[dimension]) || !strings(data.evidence[dimension])) fail('invalid skill score or evidence');
      if (data.scores[dimension] !== null && data.evidence[dimension].length === 0) fail('skill score requires dimension evidence');
    }
  } else if (![data.event, data.type, data.name].some(value => text(value, 240))) fail('host event name required');
}

function validateEvent(event) {
  jsonData(event);
  if (!object(event) || Object.keys(event).some(key => !['eventId', 'kind', 'recordId', 'source', 'data', 'scope', 'relations'].includes(key)) || !identifier(event.eventId) || !identifier(event.recordId) || !KINDS.includes(event.kind)) fail('invalid lifecycle event');
  if (!object(event.source) || !text(event.source.ref) || (event.source.revision !== undefined && !text(event.source.revision, 240)) || (event.source.digest !== undefined && !/^[a-f0-9]{64}$/.test(event.source.digest))) fail('lifecycle source required');
  if (event.scope !== undefined) validateScope(event.scope);
  if (event.relations !== undefined) validateRelations(event.relations);
  if (event.scope !== undefined && ['input', 'host_event'].includes(event.kind) && event.data.sessionKey !== undefined && (event.scope.kind !== 'session' || event.scope.sessionKey !== event.data.sessionKey)) fail('lifecycle source session scope mismatch');
  validateData(event.kind, event.data);
  const encoded = canonical(event);
  if (Buffer.byteLength(encoded) > MAX_RECORD_BYTES) fail('lifecycle record too large', 'LIFECYCLE_RECORD_TOO_LARGE');
  return { encoded, digest: createHash('sha256').update(encoded).digest('hex') };
}

/** Validate durable or projected record data without performing persistence. */
export function validateLifecycleRecordData(kind, data) {
  if (!KINDS.includes(kind)) fail('invalid lifecycle record kind');
  jsonData(data);
  validateData(kind, data);
  if (Buffer.byteLength(canonical(data)) > MAX_RECORD_BYTES) fail('lifecycle record too large', 'LIFECYCLE_RECORD_TOO_LARGE');
  return data;
}

function publicRecord(row) {
  const event = JSON.parse(row.payload);
  const { encoded, digest } = validateEvent(event);
  if (encoded !== row.payload || digest !== row.digest || event.kind !== row.kind || event.recordId !== row.record_id || event.eventId !== row.event_id) throw new Error('lifecycle journal integrity mismatch');
  return { recordId: row.record_id, kind: row.kind, seq: String(row.seq), source: event.source, digest: row.digest, recordedAt: row.recorded_at, data: event.data, scope: effectiveScope(event, row.project_key), relations: event.relations ?? [] };
}

/** Persist trusted lifecycle facts outside the frozen Kernel store. Browser services only receive read(). */
export function createLifecycleStore({ path, projects, maxPendingBatches = MAX_PENDING_BATCHES, stalePendingMs = DEFAULT_STALE_PENDING_MS } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) fail('absolute lifecycle database path required');
  if (!Array.isArray(projects) || projects.length === 0 || projects.length > 200) fail('explicit lifecycle projects required');
  if (!Number.isSafeInteger(maxPendingBatches) || maxPendingBatches < 1) fail('invalid maxPendingBatches limit');
  if (typeof stalePendingMs !== 'number' || !Number.isFinite(stalePendingMs) || stalePendingMs < 0) fail('invalid stalePendingMs threshold');
  const directory = new Map();
  for (const project of projects) {
    if (!object(project) || typeof project.key !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(project.key) || !text(project.projectId, 240) || (project.storeId !== undefined && !text(project.storeId, 240)) || directory.has(project.key)) fail('invalid lifecycle project whitelist');
    directory.set(project.key, { key: project.key, projectId: project.projectId, ...(project.storeId !== undefined ? { storeId: project.storeId } : {}) });
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    db.exec(`CREATE TABLE IF NOT EXISTS lifecycle_projects (project_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, store_id TEXT);
      CREATE TABLE IF NOT EXISTS lifecycle_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, project_key TEXT NOT NULL REFERENCES lifecycle_projects(project_key), event_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(project_key,event_id));
      CREATE INDEX IF NOT EXISTS lifecycle_latest ON lifecycle_journal(project_key,kind,record_id,seq);
      CREATE INDEX IF NOT EXISTS lifecycle_inbox ON lifecycle_journal(project_key,seq);
      CREATE INDEX IF NOT EXISTS lifecycle_input_session ON lifecycle_journal(project_key,json_extract(payload,'$.data.sessionKey'),seq) WHERE kind='input';
      CREATE INDEX IF NOT EXISTS lifecycle_input_work ON lifecycle_journal(project_key,json_extract(payload,'$.data.workId'),seq)
        WHERE kind='input' AND json_extract(payload,'$.data.sharedWithWork')=1;
      CREATE INDEX IF NOT EXISTS lifecycle_requirement_input ON lifecycle_journal(project_key,json_extract(payload,'$.data.inputId'),seq) WHERE kind='requirement';
      CREATE TABLE IF NOT EXISTS lifecycle_input_cursor (
        project_key TEXT NOT NULL REFERENCES lifecycle_projects(project_key), session_key TEXT NOT NULL,
        source_seq INTEGER NOT NULL CHECK(source_seq>=0), PRIMARY KEY(project_key,session_key));
      CREATE TABLE IF NOT EXISTS lifecycle_pending_batch (
        project_key TEXT NOT NULL REFERENCES lifecycle_projects(project_key), batch_id TEXT NOT NULL,
        session_key TEXT, payload TEXT NOT NULL, digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','unknown','committed','reconciled','rejected')),
        reason TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(project_key,batch_id));
      CREATE INDEX IF NOT EXISTS lifecycle_pending_scope ON lifecycle_pending_batch(project_key,session_key,state);`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const lookup = db.prepare('SELECT project_id,store_id FROM lifecycle_projects WHERE project_key=?');
      const insert = db.prepare('INSERT INTO lifecycle_projects(project_key,project_id,store_id) VALUES(?,?,?)');
      for (const project of directory.values()) {
        const row = lookup.get(project.key);
        if (row && (row.project_id !== project.projectId || row.store_id !== (project.storeId ?? null))) fail('lifecycle project identity mismatch');
        if (!row) insert.run(project.key, project.projectId, project.storeId ?? null);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } catch (error) { db.close(); throw error; }
  let closed = false;
  const selected = key => {
    if (closed) throw new Error('lifecycle store closed');
    const project = directory.get(key);
    if (!project) fail('lifecycle project not allowed');
    return project;
  };
  function preparedBatch(events) {
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_BATCH_ITEMS) fail('lifecycle batch item limit exceeded', 'LIFECYCLE_BATCH_LIMIT');
    const prepared = events.map(event => ({ event, ...validateEvent(event) }));
    if (prepared.reduce((total, item) => total + Buffer.byteLength(item.encoded), 0) > MAX_BATCH_BYTES) fail('lifecycle batch too large', 'LIFECYCLE_BATCH_LIMIT');
    return prepared;
  }
  function decodeBatch(row) {
    const payload = JSON.parse(row.payload);
    if (canonical(payload) !== row.payload || createHash('sha256').update(row.payload).digest('hex') !== row.digest ||
        payload.sessionKey !== row.session_key) throw new Error('lifecycle pending batch integrity mismatch');
    preparedBatch(payload.events);
    return { batchId: row.batch_id, sessionKey: row.session_key, events: payload.events, state: row.state, reason: row.reason, updatedAt: row.updated_at };
  }
  function stageBatch(projectKey, events, { sessionKey = null } = {}) {
    selected(projectKey);
    preparedBatch(events);
    if (sessionKey !== null && !text(sessionKey, 240)) fail('invalid lifecycle batch session', 'LIFECYCLE_SCOPE_MISMATCH');
    if (events.some(event => {
      const session = event.scope?.kind === 'session' ? event.scope.sessionKey : event.data.sessionKey;
      return session !== undefined && session !== sessionKey;
    })) fail('lifecycle batch session mismatch', 'LIFECYCLE_SCOPE_MISMATCH');
    const payload = canonical({ sessionKey, events });
    const batchId = createHash('sha256').update(canonical({ sessionKey, ids: events.map(event => event.eventId) })).digest('hex');
    const digest = createHash('sha256').update(payload).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare('SELECT * FROM lifecycle_pending_batch WHERE project_key=? AND batch_id=?').get(projectKey, batchId);
      if (prior && (prior.payload !== payload || prior.digest !== digest)) fail('lifecycle pending batch identity conflict', 'LIFECYCLE_IDENTITY_CONFLICT');
      if (!prior) {
        const pendingCount = db.prepare("SELECT COUNT(*) AS cnt FROM lifecycle_pending_batch WHERE project_key=? AND state IN ('pending','unknown','committed')").get(projectKey).cnt;
        if (pendingCount >= maxPendingBatches) backpressure('lifecycle pending batch backpressure limit reached; reconcile existing pending batches first');
        db.prepare("INSERT INTO lifecycle_pending_batch(project_key,batch_id,session_key,payload,digest,state,updated_at) VALUES(?,?,?,?,?,'pending',?)").run(projectKey, batchId, sessionKey, payload, digest, new Date().toISOString());
      }
      db.exec('COMMIT');
      return batchId;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function pendingBatches(projectKey, { sessionKey } = {}) {
    selected(projectKey);
    if (sessionKey !== undefined && !text(sessionKey, 240)) fail('invalid lifecycle batch session');
    const rows = sessionKey === undefined
      ? db.prepare("SELECT * FROM lifecycle_pending_batch WHERE project_key=? AND state IN ('pending','unknown','committed') ORDER BY rowid").all(projectKey)
      : db.prepare("SELECT * FROM lifecycle_pending_batch WHERE project_key=? AND session_key=? AND state IN ('pending','unknown','committed') ORDER BY rowid").all(projectKey, sessionKey);
    return rows.map(decodeBatch);
  }
  function settleBatch(projectKey, batchId, state, reason = null) {
    selected(projectKey);
    if (!['unknown', 'committed', 'reconciled', 'rejected'].includes(state) || (reason !== null && !text(reason))) fail('invalid lifecycle batch settlement');
    // Terminal acknowledgements cannot be downgraded by a delayed retry.
    const result = db.prepare("UPDATE lifecycle_pending_batch SET state=?,reason=?,updated_at=? WHERE project_key=? AND batch_id=? AND state NOT IN ('reconciled','rejected')").run(state, reason, new Date().toISOString(), projectKey, batchId);
    if (!result.changes && !db.prepare('SELECT 1 FROM lifecycle_pending_batch WHERE project_key=? AND batch_id=?').get(projectKey, batchId)) fail('lifecycle pending batch missing');
  }
  function recordBatch(projectKey, events) {
    selected(projectKey);
    const prepared = preparedBatch(events);
    db.exec('BEGIN IMMEDIATE');
    try {
      const recordedAt = new Date().toISOString();
      const receipts = [];
      for (const { event, encoded, digest } of prepared) {
        const previous = db.prepare('SELECT * FROM lifecycle_journal WHERE project_key=? AND event_id=?').get(projectKey, event.eventId);
        if (previous) {
          if (previous.digest !== digest || previous.payload !== encoded) fail('lifecycle event id conflict', 'LIFECYCLE_IDENTITY_CONFLICT');
          receipts.push({ ...publicRecord(previous), eventId: event.eventId, duplicate: true });
          continue;
        }
        const latest = db.prepare('SELECT payload FROM lifecycle_journal WHERE project_key=? AND kind=? AND record_id=? ORDER BY seq DESC LIMIT 1').get(projectKey, event.kind, event.recordId);
        if (latest) {
          const oldEvent = JSON.parse(latest.payload), old = oldEvent.data;
          const identityFields = { input: ['sessionKey', 'text'], error: ['issueId', 'occurrenceId'], skill: ['skillId', 'version', 'requestId', 'stage'] }[event.kind] ?? [];
          if (identityFields.some(key => old[key] !== event.data[key]) || (event.kind === 'input' && String(old.seq) !== String(event.data.seq))) fail('lifecycle record identity conflict', 'LIFECYCLE_IDENTITY_CONFLICT');
          if (oldEvent.scope && canonical(oldEvent.scope) !== canonical(event.scope ?? null)) fail('lifecycle record scope identity conflict', 'LIFECYCLE_SCOPE_MISMATCH');
        }
        for (const relation of event.relations ?? []) {
          const target = db.prepare('SELECT * FROM lifecycle_journal WHERE project_key=? AND seq=? AND kind=? AND record_id=? AND digest=?').get(projectKey, BigInt(relation.seq), relation.kind, relation.recordId, relation.digest);
          if (!target) fail('lifecycle relation target missing or mismatched in project', 'LIFECYCLE_RELATION_MISSING');
          const sourceScope = effectiveScope(event, projectKey), targetScope = effectiveScope(JSON.parse(target.payload), projectKey);
          if (sourceScope.kind === 'session' && targetScope.kind === 'session' && sourceScope.conversationRef !== targetScope.conversationRef) fail('cross-session lifecycle relation refused', 'LIFECYCLE_SCOPE_MISMATCH');
        }
        if (event.kind === 'error') {
          const occurrence = db.prepare("SELECT payload FROM lifecycle_journal WHERE project_key=? AND kind='error' AND json_extract(payload,'$.data.occurrenceId')=? LIMIT 1").get(projectKey, event.data.occurrenceId);
          if (occurrence && JSON.parse(occurrence.payload).data.issueId !== event.data.issueId) fail('error occurrence issue identity conflict', 'LIFECYCLE_IDENTITY_CONFLICT');
        }
        if (event.kind === 'requirement' && event.data.inputId !== undefined) {
          const input = db.prepare("SELECT payload FROM lifecycle_journal WHERE project_key=? AND kind='input' AND record_id=? ORDER BY seq DESC LIMIT 1").get(projectKey, event.data.inputId);
          if (!input || JSON.parse(input.payload).data.text !== event.data.text) fail('requirement input reference or original text mismatch', 'LIFECYCLE_RELATION_MISSING');
        }
        const result = db.prepare('INSERT INTO lifecycle_journal(project_key,event_id,kind,record_id,payload,digest,recorded_at) VALUES(?,?,?,?,?,?,?)').run(projectKey, event.eventId, event.kind, event.recordId, encoded, digest, recordedAt);
        const row = db.prepare('SELECT * FROM lifecycle_journal WHERE seq=?').get(result.lastInsertRowid);
        receipts.push({ ...publicRecord(row), eventId: event.eventId, duplicate: false });
      }
      db.exec('COMMIT');
      return receipts;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function checkSession(projectKey, sessionKey) {
    selected(projectKey);
    if (!text(sessionKey, 240)) fail('invalid lifecycle input session');
  }
  return {
    record(projectKey, event) { return recordBatch(projectKey, [event])[0]; },
    recordBatch,
    stageBatch,
    pendingBatches,
    settleBatch,
    inputCursor(projectKey, sessionKey) {
      checkSession(projectKey, sessionKey);
      return db.prepare('SELECT source_seq FROM lifecycle_input_cursor WHERE project_key=? AND session_key=?').get(projectKey, sessionKey)?.source_seq ?? -1;
    },
    advanceInputCursor(projectKey, sessionKey, sourceSeq) {
      checkSession(projectKey, sessionKey);
      if (!Number.isSafeInteger(sourceSeq) || sourceSeq < 0) fail('invalid lifecycle input cursor');
      db.prepare(`INSERT INTO lifecycle_input_cursor(project_key,session_key,source_seq) VALUES(?,?,?)
        ON CONFLICT(project_key,session_key) DO UPDATE SET source_seq=excluded.source_seq
        WHERE excluded.source_seq>lifecycle_input_cursor.source_seq`).run(projectKey, sessionKey, sourceSeq);
    },
    readSessionInput(projectKey, sessionKey, recordId) {
      checkSession(projectKey, sessionKey);
      if (recordId !== undefined && !text(recordId, 160)) fail('invalid lifecycle input record identity');
      const row = recordId === undefined
        ? db.prepare(`SELECT * FROM lifecycle_journal WHERE project_key=? AND kind='input' AND json_extract(payload,'$.data.sessionKey')=?
          ORDER BY CAST(json_extract(payload,'$.data.seq') AS INTEGER) DESC,seq DESC LIMIT 1`).get(projectKey, sessionKey)
        : db.prepare(`SELECT * FROM lifecycle_journal WHERE project_key=? AND kind='input' AND record_id=?
          AND json_extract(payload,'$.data.sessionKey')=? ORDER BY seq DESC LIMIT 1`).get(projectKey, recordId, sessionKey);
      return row ? publicRecord(row) : null;
    },
    readSharedWorkInputs(projectKey, workId, { before, limit = 100, correctionsOnly = false } = {}) {
      selected(projectKey);
      if (!identifier(workId) || (before !== undefined && (typeof before !== 'string' || !/^[1-9][0-9]{0,18}$/.test(before))) ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || typeof correctionsOnly !== 'boolean') fail('invalid shared lifecycle work selection');
      db.exec('BEGIN');
      try {
        const unsettled = db.prepare(`SELECT 1 FROM lifecycle_pending_batch b, json_each(b.payload,'$.events') e
          WHERE b.project_key=? AND b.state IN ('pending','unknown','committed') AND json_extract(e.value,'$.kind')='input'
          AND json_extract(e.value,'$.data.requiresRevision')=1 AND json_extract(e.value,'$.data.workId')=? LIMIT 1`).get(projectKey, workId);
        if (unsettled) throw new Error('shared lifecycle work input is pending synchronization');
        const query = db.prepare(`SELECT * FROM lifecycle_journal WHERE project_key=? AND kind='input'
          AND json_extract(payload,'$.data.sharedWithWork')=1 AND json_extract(payload,'$.data.workId')=?
          AND (?=0 OR json_extract(payload,'$.data.requiresRevision')=1)
          AND seq <= ? ORDER BY seq DESC LIMIT ?`);
        query.setReadBigInts(true);
        const rows = query.all(projectKey, workId, Number(correctionsOnly),
          before === undefined ? 9223372036854775807n : BigInt(before) - 1n, limit).map(publicRecord);
        db.exec('COMMIT');
        return rows;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    readPendingInputs(projectKey, sessionKey) {
      checkSession(projectKey, sessionKey);
      const rows = db.prepare(`SELECT i.*, r.seq AS analysis_seq, r.record_id AS analysis_record_id,
          r.event_id AS analysis_event_id, r.payload AS analysis_payload, r.digest AS analysis_digest, r.recorded_at AS analysis_recorded_at
        FROM lifecycle_journal i LEFT JOIN lifecycle_journal r ON r.project_key=i.project_key AND r.kind='requirement'
          AND json_extract(r.payload,'$.data.inputId')=i.record_id AND json_type(r.payload,'$.data.analysis')='object'
          AND json_extract(r.payload,'$.data.analysis')<>'{}'
          AND r.seq=(SELECT MAX(seq) FROM lifecycle_journal WHERE project_key=r.project_key AND kind='requirement' AND record_id=r.record_id)
        WHERE i.project_key=? AND i.kind='input' AND json_extract(i.payload,'$.data.sessionKey')=?
        AND i.seq=(SELECT MAX(seq) FROM lifecycle_journal WHERE project_key=i.project_key AND kind='input' AND record_id=i.record_id)
        ORDER BY i.seq`).all(projectKey, sessionKey);
      const pending = [];
      for (const row of rows) {
        const input = publicRecord(row);
        if (row.analysis_seq !== null) {
          publicRecord({ project_key: projectKey, kind: 'requirement', seq: row.analysis_seq, record_id: row.analysis_record_id,
            event_id: row.analysis_event_id, payload: row.analysis_payload, digest: row.analysis_digest, recorded_at: row.analysis_recorded_at });
        } else if (input.data.analysis === null || Object.keys(input.data.analysis).length === 0) pending.push(input);
      }
      return pending;
    },
    read(projectKey, options = {}, { omitWorkInputs = false } = {}) {
      const project = selected(projectKey);
      validateLifecycleReadOptions(options);
      // One read transaction keeps the independent projection watermark and all categories consistent.
      db.exec('BEGIN');
      try {
        const head = db.prepare('SELECT MAX(seq) AS seq FROM lifecycle_journal WHERE project_key=?').get(projectKey);
        const asOf = options.asOf === undefined ? BigInt(head.seq ?? 0) : BigInt(options.asOf);
        if (asOf > BigInt(head.seq ?? 0)) fail('lifecycle asOf exceeds project journal head');
        const rows = db.prepare(`SELECT j.* FROM lifecycle_journal j JOIN
          (SELECT kind,record_id,MAX(seq) AS latest_seq FROM lifecycle_journal WHERE project_key=? AND seq<=? GROUP BY kind,record_id) latest
          ON j.seq=latest.latest_seq ORDER BY j.seq`).all(projectKey, asOf);
        const groups = Object.fromEntries(KINDS.map(kind => [kind, []])), gaps = [];
        // Pending intents are live recovery facts, never retroactively attached to an as-of view.
        if (options.asOf === undefined) for (const batch of pendingBatches(projectKey)) {
          if (options.conversationRef !== undefined && lifecycleConversationRef(projectKey, batch.sessionKey) !== options.conversationRef) continue;
          if (options.scope === 'project' && batch.sessionKey !== null) continue;
          if (options.scope === 'session' && batch.sessionKey === null) continue;
          const updatedMs = Date.parse(batch.updatedAt ?? '');
          const aged = Number.isFinite(updatedMs) && (Date.now() - updatedMs) >= stalePendingMs;
          gaps.push({
            kind: 'host',
            batchId: batch.batchId,
            sessionKey: batch.sessionKey,
            status: 'pending_sync',
            recoveryState: batch.state,
            since: batch.updatedAt,
            ...(aged ? { escalated: true } : {}),
            reason: batch.reason ?? 'durable lifecycle batch awaiting reconciliation',
          });
        }
        const all = rows.map(publicRecord).filter(record => !omitWorkInputs || !workInput(record));
        const conversations = [...new Set(all.filter(record => record.scope.kind === 'session').map(record => record.scope.conversationRef))].map(ref => ({ ref }));
        if (options.conversationRef !== undefined && !conversations.some(item => item.ref === options.conversationRef)) fail('lifecycle conversation not found in project at watermark');
        for (const record of all) if ((options.scope === undefined || options.scope === 'all' || record.scope.kind === options.scope) && (options.conversationRef === undefined || record.scope.conversationRef === options.conversationRef)) groups[record.kind].push(record);
        const analyzed = new Set(all.filter(record => record.kind === 'requirement' && record.data.inputId !== undefined && object(record.data.analysis) && Object.keys(record.data.analysis).length > 0).map(record => record.data.inputId));
        const pendingAnalysis = groups.input.filter(input => (input.data.analysis === null || Object.keys(input.data.analysis).length === 0) && !analyzed.has(input.recordId)).map(input => input.recordId);
        const occurrences = new Map();
        for (const error of groups.error) occurrences.set(error.data.occurrenceId, error);
        const issues = new Set([...occurrences.values()].map(record => record.data.issueId));
        const statistics = { errors: { uniqueIssues: issues.size, occurrences: occurrences.size, denominator: null, failureRate: null, sample: 'latest saved error occurrences in selected lifecycle scope', deduplicationKey: 'occurrenceId' }, skills: { observations: groups.skill.length, aggregateScore: null } };
        for (const kind of KINDS) if (groups[kind].length > MAX_ITEMS) {
          gaps.push({ kind, status: 'partial', reason: 'latest record limit exceeded', omitted: groups[kind].length - MAX_ITEMS });
          groups[kind] = groups[kind].slice(-MAX_ITEMS);
        }
        for (const recordId of pendingAnalysis) gaps.push({ kind: 'input', recordId, status: 'pending_analysis', reason: 'input saved; analysis not recorded' });
        const projection = { projectId: project.projectId, ...(project.storeId !== undefined ? { storeId: project.storeId } : {}), asOf: String(asOf), generatedAt: new Date().toISOString(), completeness: gaps.length ? 'partial' : 'complete', gaps, pendingAnalysis, selection: { scope: options.scope ?? 'all', ...(options.conversationRef ? { conversationRef: options.conversationRef } : {}) }, conversations, inputs: groups.input, requirements: groups.requirement, architecture: groups.architecture, flows: groups.flow, errors: groups.error, skills: groups.skill, hostEvents: groups.host_event, statistics };
        db.exec('COMMIT');
        return projection;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    readInboxPage(projectKey, { after = '0', watermark = null, limit = 20, sessionKey } = {}) {
      const project = selected(projectKey);
      const sequence = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value);
      if (!sequence(after) || (watermark !== null && !sequence(watermark)) ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          (sessionKey !== undefined && !text(sessionKey, 240))) fail('invalid lifecycle inbox selection');
      db.exec('BEGIN');
      try {
        const head = db.prepare('SELECT COALESCE(CAST(MAX(seq) AS TEXT), \'0\') AS seq FROM lifecycle_journal WHERE project_key=?').get(projectKey).seq;
        const asOf = watermark ?? head;
        if (BigInt(after) > BigInt(asOf) || BigInt(asOf) > BigInt(head)) fail('lifecycle inbox watermark is unavailable');
        const scopedPending = sessionKey !== undefined && db.prepare(`SELECT 1 FROM lifecycle_pending_batch
          WHERE project_key=? AND session_key=? AND state IN ('pending','unknown','committed') LIMIT 1`).get(projectKey, sessionKey);
        const projectPending = db.prepare(`SELECT 1 FROM lifecycle_pending_batch AS batch
          WHERE project_key=? AND session_key IS NULL AND state='committed'
          AND EXISTS (SELECT 1 FROM json_each(batch.payload,'$.events') AS item
            WHERE json_extract(item.value,'$.scope.kind')='project') LIMIT 1`).get(projectKey);
        if (scopedPending || projectPending) {
          db.exec('COMMIT');
          return { status: 'stale', projectId: project.projectId, storeId: project.storeId ?? null };
        }
        const query = db.prepare(`SELECT * FROM lifecycle_journal WHERE project_key=? AND seq>? AND seq<=?
          AND kind IN ('requirement','architecture','flow','error','skill')
          AND (json_extract(payload,'$.scope.kind')='project'
            OR (json_extract(payload,'$.scope.kind')='session' AND json_extract(payload,'$.scope.sessionKey')=?))
          ORDER BY seq LIMIT ?`);
        query.setReadBigInts(true);
        const rows = query.all(projectKey, BigInt(after), BigInt(asOf), sessionKey ?? null, limit + 1);
        const hasMore = rows.length > limit;
        const scanned = rows.slice(0, limit);
        const records = scanned.map(publicRecord);
        db.exec('COMMIT');
        return { projectId: project.projectId, storeId: project.storeId ?? null,
          watermark: asOf, cursor: hasMore ? String(scanned.at(-1).seq) : asOf, hasMore, records };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    history(projectKey, options, { omitWorkInputs = false } = {}) {
      const project = selected(projectKey);
      validateLifecycleHistoryOptions(options);
      const limit = options.limit ?? 50;
      const head = db.prepare('SELECT MAX(seq) AS seq FROM lifecycle_journal WHERE project_key=?').get(projectKey);
      const asOf = options.asOf === undefined ? BigInt(head.seq ?? 0) : BigInt(options.asOf);
      if (asOf > BigInt(head.seq ?? 0)) fail('lifecycle history asOf exceeds project journal head');
      const upper = options.beforeSeq === undefined ? asOf + 1n : BigInt(options.beforeSeq);
      const matching = [];
      const batchSize = Math.max(100, limit + 1);
      const query = db.prepare('SELECT * FROM lifecycle_journal WHERE project_key=? AND kind=? AND record_id=? AND seq<=? AND seq<? ORDER BY seq DESC LIMIT ?');
      let before = upper;
      while (matching.length <= limit) {
        const rows = query.all(projectKey, options.kind, options.recordId, asOf, before, batchSize);
        if (!rows.length) break;
        for (const row of rows) {
          const record = publicRecord(row);
          if (omitWorkInputs && workInput(record)) continue;
          if ((options.scope === undefined || options.scope === 'all' || record.scope.kind === options.scope) &&
              (options.conversationRef === undefined || record.scope.conversationRef === options.conversationRef)) matching.push(record);
          if (matching.length > limit) break;
        }
        if (matching.length > limit || rows.length < batchSize) break;
        before = BigInt(rows.at(-1).seq);
      }
      const records = matching.slice(0, limit);
      const selection = { scope: options.scope ?? 'all', ...(options.conversationRef ? { conversationRef: options.conversationRef } : {}) };
      return { projectId: project.projectId, ...(project.storeId ? { storeId: project.storeId } : {}), asOf: String(asOf), selection, kind: options.kind, recordId: options.recordId, records, nextBeforeSeq: matching.length > limit ? records.at(-1).seq : null };
    },
    close() { if (!closed) { db.close(); closed = true; } },
  };
}
