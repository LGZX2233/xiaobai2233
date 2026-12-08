import { createHash } from 'node:crypto';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const seq = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const unknown = reason => ({ status: 'unknown', summary: '', basisDigest: null, recordRefs: [], byteLength: 0, reason });

// Refuse JSON conversions that would drop facts, invoke accessors, or replace unknown values.
function jsonData(value, seen = new Set(), depth = 0) {
  if (depth > 40) throw new TypeError('record JSON nesting too deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || seen.has(value)) throw new TypeError('plain JSON record data required');
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError('plain JSON record object required');
  if (Object.getOwnPropertySymbols(value).length) throw new TypeError('record symbol field refused');
  seen.add(value);
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(descriptor, 'value')) throw new TypeError('record accessor refused');
    jsonData(descriptor.value, seen, depth + 1);
  }
  if (Array.isArray(value) && (Object.keys(value).length !== value.length || Object.keys(value).some((key, index) => key !== String(index)))) throw new TypeError('sparse or decorated record array refused');
  seen.delete(value);
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

/** Local lossless fact projection. The returned JSON is data, never a system instruction. */
export function renderRecordSummary(snapshot, { maxBytes = 131072, maxRecords = 1000 } = {}) {
  try {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxRecords) || maxRecords < 1) return unknown('invalid record budget');
    jsonData(snapshot);
    if (!object(snapshot) || snapshot.complete !== true) return unknown('record source incomplete');
    if (!text(snapshot.projectId) || !text(snapshot.sessionKey) || !seq(snapshot.watermark) || !Array.isArray(snapshot.records)) return unknown('record identity or watermark missing');
    if (snapshot.records.length > maxRecords) return unknown('record count exceeds budget');
    if (snapshot.requiredRecordIds !== undefined && (!Array.isArray(snapshot.requiredRecordIds) || snapshot.requiredRecordIds.some(id => !text(id)))) return unknown('invalid required record IDs');
    const keys = new Set(), ids = new Set();
    for (const record of snapshot.records) {
      if (!object(record) || !text(record.kind) || !text(record.id) || !text(record.revision) || !Object.hasOwn(record, 'data') || (record.digest !== undefined && !digest(record.digest))) return unknown('invalid record reference');
      const key = canonical([record.kind, record.id, record.revision]);
      if (keys.has(key)) return unknown('duplicate record reference');
      keys.add(key); ids.add(record.id);
    }
    if (snapshot.requiredRecordIds?.some(id => !ids.has(id))) return unknown('required record missing');
    const records = [...snapshot.records].sort((left, right) => compare(left.kind, right.kind) || compare(left.id, right.id) || compare(left.revision, right.revision));
    const body = { ...snapshot, records, ...(snapshot.requiredRecordIds ? { requiredRecordIds: [...new Set(snapshot.requiredRecordIds)].sort() } : {}) };
    const summary = canonical(body), byteLength = Buffer.byteLength(summary, 'utf8');
    if (byteLength > maxBytes) return unknown('record bytes exceed budget');
    return {
      status: 'ready', summary, basisDigest: createHash('sha256').update(summary, 'utf8').digest('hex'),
      recordRefs: records.map(({ kind, id, revision, digest: sourceDigest }) => ({ kind, id, revision, ...(sourceDigest !== undefined ? { digest: sourceDigest } : {}) })), byteLength,
    };
  } catch { return unknown('invalid or non-JSON record source'); }
}

const GROUPS = Object.freeze({ inputs: 'input', requirements: 'requirement', architecture: 'architecture', flows: 'flow', errors: 'error', skills: 'skill' });

/** Convert one trusted lifecycleStore.read(projectKey) transaction into scoped facts. */
export function lifecycleSnapshot(view, { sessionKey, projectId, conversationRef } = {}) {
  const incomplete = reason => ({ projectId: projectId ?? null, sessionKey: sessionKey ?? null, watermark: seq(view?.asOf) ? view.asOf : null, records: [], complete: false, reason });
  try {
    jsonData(view);
    if (!object(view) || !text(projectId) || !text(sessionKey) || !digest(conversationRef) || view.projectId !== projectId || !seq(view.asOf)) return incomplete('lifecycle identity or watermark mismatch');
    if (view.selection?.scope !== 'all' || view.selection.conversationRef !== undefined) return incomplete('all-scope lifecycle transaction required');
    if (!['complete', 'partial'].includes(view.completeness) || !Array.isArray(view.gaps) || !Array.isArray(view.pendingAnalysis) || view.pendingAnalysis.some(id => !text(id))) return incomplete('lifecycle source completeness missing');
    // A pending analysis is a known semantic gap, not omitted source data. Other gaps cannot establish a complete rebuild.
    if (view.gaps.some(gap => !object(gap) || gap.status !== 'pending_analysis' || !text(gap.recordId) || typeof gap.reason !== 'string' || (gap.omitted !== undefined && gap.omitted !== 0))) return incomplete('lifecycle fetch or synchronization incomplete');
    if (view.completeness === 'partial' && view.gaps.length === 0) return incomplete('unexplained partial lifecycle source');
    if (view.completeness === 'complete' && (view.gaps.length || view.pendingAnalysis.length)) return incomplete('lifecycle completeness contradicts gaps');
    const records = [], inputIds = new Set();
    for (const [group, kind] of Object.entries(GROUPS)) {
      if (!Array.isArray(view[group])) return incomplete('lifecycle category missing');
      for (const record of view[group]) {
        if (!object(record) || !object(record.scope)) return incomplete('lifecycle record scope missing');
        if (record.scope.kind === 'unknown' || (record.scope.kind === 'session' && record.scope.conversationRef !== conversationRef)) continue;
        if (!['project', 'session'].includes(record.scope.kind)) return incomplete('invalid lifecycle record scope');
        if (record.kind !== kind || !text(record.recordId) || !seq(record.seq) || record.seq === '0' || BigInt(record.seq) > BigInt(view.asOf) || !digest(record.digest) || !object(record.data) || !object(record.source) || !Array.isArray(record.relations)) return incomplete('invalid lifecycle record or revision');
        if (record.scope.kind === 'session' && record.data.sessionKey !== undefined && record.data.sessionKey !== sessionKey) return incomplete('lifecycle session source mismatch');
        const { recordId, seq: revision, ...rest } = record;
        records.push({ ...rest, id: recordId, revision });
        if (kind === 'input') inputIds.add(recordId);
      }
    }
    const pendingAnalysis = view.pendingAnalysis.filter(id => inputIds.has(id)).sort();
    const gaps = view.gaps.filter(gap => inputIds.has(gap.recordId)).sort((left, right) => compare(canonical(left), canonical(right)));
    if (pendingAnalysis.some(id => !gaps.some(gap => gap.recordId === id)) || gaps.some(gap => !pendingAnalysis.includes(gap.recordId))) return incomplete('pending lifecycle analysis metadata mismatch');
    return JSON.parse(canonical({ projectId, sessionKey, conversationRef, watermark: view.asOf, records, complete: true, pendingAnalysis, gaps }));
  } catch { return incomplete('invalid lifecycle source'); }
}
