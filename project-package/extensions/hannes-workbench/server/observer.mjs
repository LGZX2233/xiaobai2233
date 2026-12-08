import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute } from 'node:path';

const HOST_ID = 'hannes-workbench';
const ZERO_DIGEST = '0'.repeat(64);
const SOURCE_ID = /^[a-zA-Z0-9._:-]{1,200}$/;
const EVENT_ID = /^[a-zA-Z0-9._:-]{1,240}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex');

function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value) && Object.getPrototypeOf(value) === Object.prototype) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  throw new TypeError('observer event must contain finite JSON values');
}

function watermark(value, label) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new TypeError(`invalid observer ${label}`);
  const text = String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new TypeError(`invalid observer ${label}`);
  return text;
}

function projectionDigest(state) {
  return hash(canonical({
    hostId: HOST_ID,
    sourceId: state.sourceId,
    sourceRevision: state.sourceRevision,
    sourceWatermark: state.sourceWatermark,
    sourceSeq: state.sourceSeq,
    journalWatermark: state.journalWatermark,
    chainDigest: state.chainDigest,
    status: state.status,
    reason: state.reason ?? null,
  }));
}

function emptyState(sourceId, sourceRevision) {
  const state = {
    hostId: HOST_ID,
    sourceId,
    sourceRevision,
    sourceWatermark: '0',
    sourceSeq: '0',
    journalWatermark: '0',
    chainDigest: ZERO_DIGEST,
    status: 'unknown',
    reason: 'source has not been observed',
  };
  return { ...state, projectionDigest: projectionDigest(state) };
}

function validateCheckpoint(state) {
  if (!object(state) || state.hostId !== HOST_ID || !SOURCE_ID.test(state.sourceId ?? '') || typeof state.sourceRevision !== 'string' || !state.sourceRevision.trim() ||
      !['sourceWatermark', 'sourceSeq', 'journalWatermark'].every(key => /^(0|[1-9][0-9]*)$/.test(state[key] ?? '')) ||
      BigInt(state.sourceSeq) > BigInt(state.sourceWatermark) || !SHA256.test(state.chainDigest ?? '') ||
      !['current', 'stale', 'unknown'].includes(state.status) || (state.reason !== null && typeof state.reason !== 'string') ||
      !SHA256.test(state.projectionDigest ?? '') || projectionDigest(state) !== state.projectionDigest) {
    throw new Error('observer checkpoint integrity mismatch');
  }
  return state;
}

function validateSource(source) {
  if (!object(source) || source.hostId !== HOST_ID || typeof source.sourceId !== 'string' || !SOURCE_ID.test(source.sourceId) ||
      typeof source.revision !== 'string' || !source.revision.trim() || source.revision.length > 240 || typeof source.readAfter !== 'function') {
    throw new TypeError('trusted Hannes source identity, revision and readAfter function required');
  }
}

function validateReadPage(page, source, cursor, limit, expectedWatermark) {
  if (!object(page) || page.sourceId !== source.sourceId || page.revision !== source.revision ||
      !Array.isArray(page.events) || page.events.length > limit) throw new TypeError('invalid Hannes observer source page');
  const head = watermark(page.watermark, 'source watermark');
  if (BigInt(head) < BigInt(cursor) || (expectedWatermark !== null && head !== expectedWatermark)) {
    throw new Error('Hannes observer source watermark changed or moved backwards');
  }
  let expected = BigInt(cursor);
  const events = page.events.map(event => {
    if (!object(event) || !EVENT_ID.test(event.eventId ?? '') || typeof event.type !== 'string' || !event.type.trim() || event.type.length > 240 || !object(event.payload)) {
      throw new TypeError('invalid Hannes observer event');
    }
    const seq = watermark(event.seq, 'event sequence');
    expected += 1n;
    if (BigInt(seq) !== expected || BigInt(seq) > BigInt(head)) throw new Error('Hannes observer source sequence gap');
    if (Buffer.byteLength(canonical(event.payload)) > 512 * 1024) throw new TypeError('Hannes observer event exceeds the capture size limit');
    return { seq, eventId: event.eventId, type: event.type, payload: structuredClone(event.payload) };
  });
  if (!events.length && BigInt(cursor) < BigInt(head)) throw new Error('Hannes observer source page omitted events before its watermark');
  return { events, watermark: head };
}

/** Create the observer-owned SQLite checkpoint store; the caller owns its close lifecycle. */
export function createObserverCheckpointStore({ path } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new TypeError('absolute observer checkpoint path required');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS observer_checkpoint (
      project_key TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_revision TEXT NOT NULL,
      source_watermark TEXT NOT NULL,
      source_seq TEXT NOT NULL,
      journal_watermark TEXT NOT NULL,
      chain_digest TEXT NOT NULL,
      projection_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('current','stale','unknown')),
      reason TEXT,
      PRIMARY KEY(project_key, source_id)
    );`);
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error('observer checkpoint store closed'); };
  const decode = row => {
    if (!row) return null;
    return validateCheckpoint({
      hostId: HOST_ID,
      sourceId: row.source_id,
      sourceRevision: row.source_revision,
      sourceWatermark: row.source_watermark,
      sourceSeq: row.source_seq,
      journalWatermark: row.journal_watermark,
      chainDigest: row.chain_digest,
      projectionDigest: row.projection_digest,
      status: row.status,
      reason: row.reason,
    });
  };
  function save(projectKey, state, expectedSeq) {
    assertOpen();
    const expected = watermark(expectedSeq, 'checkpoint compare sequence');
    const next = validateCheckpoint({ ...state, projectionDigest: projectionDigest(state) });
    db.exec('BEGIN IMMEDIATE');
    try {
      const old = db.prepare('SELECT * FROM observer_checkpoint WHERE project_key=? AND source_id=?').get(projectKey, state.sourceId);
      if ((old?.source_seq ?? '0') !== expected) throw new Error('observer checkpoint compare-and-set conflict');
      if (old && old.source_revision !== state.sourceRevision) throw new Error('observer checkpoint source revision conflict');
      const values = [projectKey, state.sourceId, state.sourceRevision, state.sourceWatermark, state.sourceSeq, state.journalWatermark, state.chainDigest, next.projectionDigest, state.status, state.reason ?? null];
      if (old) db.prepare(`UPDATE observer_checkpoint SET source_watermark=?,source_seq=?,journal_watermark=?,chain_digest=?,projection_digest=?,status=?,reason=?
        WHERE project_key=? AND source_id=?`).run(state.sourceWatermark, state.sourceSeq, state.journalWatermark, state.chainDigest, next.projectionDigest, state.status, state.reason ?? null, projectKey, state.sourceId);
      else db.prepare('INSERT INTO observer_checkpoint(project_key,source_id,source_revision,source_watermark,source_seq,journal_watermark,chain_digest,projection_digest,status,reason) VALUES(?,?,?,?,?,?,?,?,?,?)').run(...values);
      db.exec('COMMIT');
      return next;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return {
    get(projectKey, sourceId) { assertOpen(); return decode(db.prepare('SELECT * FROM observer_checkpoint WHERE project_key=? AND source_id=?').get(projectKey, sourceId)); },
    mark(projectKey, current, { status, reason, sourceWatermark: sourceHead } = {}) {
      assertOpen();
      if (!['current', 'stale', 'unknown'].includes(status)) throw new TypeError('invalid observer checkpoint status');
      const old = decode(db.prepare('SELECT * FROM observer_checkpoint WHERE project_key=? AND source_id=?').get(projectKey, current.sourceId));
      const state = {
        ...(old ?? current), status, reason: reason ?? null,
        sourceWatermark: sourceHead === undefined ? (old?.sourceWatermark ?? current.sourceWatermark) : watermark(sourceHead, 'source watermark'),
      };
      return save(projectKey, state, old?.sourceSeq ?? '0');
    },
    advance(projectKey, current, next) { return save(projectKey, next, current.sourceSeq); },
    close() { if (!closed) { closed = true; db.close(); } },
  };
}

/**
 * Create a manually refreshed, read-only event observer for one Hannes Workbench source.
 * @param {{projectKey: string, source: object, lifecycleStore: object, checkpointStore: object, pageSize?: number, maxEventsPerRefresh?: number}} options Trusted Host source and persistence adapters.
 * @returns {{refresh: () => Promise<object>, projection: () => Promise<object>, close: () => Promise<void>}} Observer controls; close never closes injected adapters.
 */
export function createHannesObserver({ projectKey, source, lifecycleStore, checkpointStore, pageSize = 100, maxEventsPerRefresh = 500 } = {}) {
  validateSource(source);
  if (typeof projectKey !== 'string' || !projectKey.trim() || !lifecycleStore || typeof lifecycleStore.record !== 'function' ||
      typeof lifecycleStore.read !== 'function' || !checkpointStore || typeof checkpointStore.get !== 'function' ||
      typeof checkpointStore.mark !== 'function' || typeof checkpointStore.advance !== 'function' ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500 ||
      !Number.isSafeInteger(maxEventsPerRefresh) || maxEventsPerRefresh < 1 || maxEventsPerRefresh > 10000) {
    throw new TypeError('project, lifecycle journal, checkpoint store and bounded refresh sizes required');
  }
  let closing = false;
  let closed = false;
  let tail = Promise.resolve();
  let closePromise;
  const sourceRef = `observer:${source.sourceId}`;
  const readState = () => checkpointStore.get(projectKey, source.sourceId) ?? emptyState(source.sourceId, source.revision);
  const unavailableState = reason => {
    const state = { ...emptyState(source.sourceId, source.revision), status: 'unknown', reason };
    return { ...state, projectionDigest: projectionDigest(state) };
  };
  const mark = (state, status, reason, sourceWatermark) => checkpointStore.mark(projectKey, state, { status, reason, sourceWatermark });
  const enqueue = work => {
    if (closing || closed) return Promise.reject(new Error('Hannes observer closed'));
    const run = tail.then(work);
    tail = run.catch(() => {});
    return run;
  };

  async function refreshNow() {
    let state;
    try { state = readState(); }
    catch (error) { return unavailableState(`observer checkpoint unavailable: ${String(error?.message ?? error).slice(0, 400)}`); }
    if (state.sourceRevision !== source.revision) {
      try { return await mark(state, 'unknown', 'source revision changed; cursor continuity cannot be established'); }
      catch (error) { return unavailableState(`observer checkpoint unavailable: ${String(error?.message ?? error).slice(0, 400)}`); }
    }
    let cursor;
    let targetWatermark = null;
    let processed = 0;
    try {
      state = await mark(state, 'stale', 'observer refresh in progress');
      cursor = state.sourceSeq;
      while (true) {
        if (processed >= maxEventsPerRefresh && targetWatermark !== null && BigInt(cursor) < BigInt(targetWatermark)) {
          return { ...(await mark(state, 'stale', 'observer refresh event limit reached', targetWatermark)), processed };
        }
        const page = await source.readAfter(cursor, Math.min(pageSize, maxEventsPerRefresh - processed));
        const checked = validateReadPage(page, source, cursor, Math.min(pageSize, maxEventsPerRefresh - processed), targetWatermark);
        targetWatermark ??= checked.watermark;
        state = await mark(state, 'stale', 'observer refresh in progress', targetWatermark);
        for (const event of checked.events) {
          if (processed >= maxEventsPerRefresh) return { ...(await mark(state, 'stale', 'observer refresh event limit reached', targetWatermark)), processed };
          const sourceDigest = hash(canonical({ hostId: HOST_ID, sourceId: source.sourceId, revision: source.revision, ...event }));
          const eventId = 'obs-' + hash(canonical([projectKey, source.sourceId, event.eventId]));
          const journalEvent = {
            eventId,
            recordId: eventId,
            kind: 'host_event',
            source: { ref: sourceRef, revision: source.revision, digest: sourceDigest },
            data: {
              event: 'observer.capture',
              observerId: HOST_ID,
              sourceId: source.sourceId,
              sourceSeq: event.seq,
              sourceEventId: event.eventId,
              sourceType: event.type,
              sourceDigest,
              payload: event.payload,
            },
          };
          let receipt;
          try { receipt = await lifecycleStore.record(projectKey, journalEvent); }
          catch (error) {
            return { ...(await mark(state, 'unknown', `lifecycle journal write outcome unknown: ${String(error?.message ?? error).slice(0, 400)}`, targetWatermark)), processed };
          }
          if (!object(receipt) || receipt.eventId !== eventId || !SHA256.test(receipt.digest ?? '') || !/^[1-9][0-9]*$/.test(String(receipt.seq)) || BigInt(receipt.seq) <= BigInt(state.journalWatermark)) {
            return { ...(await mark(state, 'unknown', 'lifecycle journal receipt could not be reconciled', targetWatermark)), processed };
          }
          const next = {
            ...state,
            sourceRevision: source.revision,
            sourceWatermark: targetWatermark,
            sourceSeq: event.seq,
            journalWatermark: String(receipt.seq),
            chainDigest: hash(canonical({ previous: state.chainDigest, sourceDigest, journalDigest: receipt.digest, journalSeq: String(receipt.seq) })),
            status: 'stale',
            reason: 'observer refresh in progress',
          };
          try { state = await checkpointStore.advance(projectKey, state, next); }
          catch (error) {
            return { ...(await mark(state, 'unknown', `observer checkpoint outcome unknown: ${String(error?.message ?? error).slice(0, 400)}`, targetWatermark)), processed };
          }
          cursor = event.seq;
          processed += 1;
        }
        if (cursor === targetWatermark) return { ...(await mark(state, 'current', null, targetWatermark)), processed };
      }
    } catch (error) {
      const status = error instanceof TypeError ? 'unknown' : 'stale';
      try { return { ...(await mark(state, status, String(error?.message ?? error).slice(0, 400), targetWatermark ?? undefined)), processed }; }
      catch { return { ...state, status: 'unknown', reason: 'observer checkpoint could not record refresh status', processed }; }
    }
  }

  async function projectionNow() {
    let state;
    try { state = readState(); }
    catch (error) { return { ...unavailableState(`observer checkpoint unavailable: ${String(error?.message ?? error).slice(0, 400)}`), events: [], complete: false }; }
    if (state.status === 'unknown' && state.sourceSeq === '0') return { ...state, events: [], complete: false };
    try {
      const view = await lifecycleStore.read(projectKey, { asOf: state.journalWatermark });
      const events = (view.hostEvents ?? []).filter(record => record.source?.ref === sourceRef && record.data?.observerId === HOST_ID && record.data?.sourceId === source.sourceId)
        .sort((left, right) => BigInt(left.data.sourceSeq) < BigInt(right.data.sourceSeq) ? -1 : 1);
      let chain = ZERO_DIGEST;
      let expectedSeq = 0n;
      for (const record of events) {
        const seq = BigInt(record.data.sourceSeq);
        expectedSeq += 1n;
        const sourceDigest = hash(canonical({
          hostId: HOST_ID,
          sourceId: state.sourceId,
          revision: state.sourceRevision,
          seq: record.data.sourceSeq,
          eventId: record.data.sourceEventId,
          type: record.data.sourceType,
          payload: record.data.payload,
        }));
        const expectedEventId = 'obs-' + hash(canonical([projectKey, state.sourceId, record.data.sourceEventId]));
        if (seq !== expectedSeq || !SHA256.test(record.data.sourceDigest ?? '') || record.source?.digest !== record.data.sourceDigest ||
            sourceDigest !== record.data.sourceDigest || record.recordId !== expectedEventId) throw new Error('observer journal projection sequence or digest mismatch');
        chain = hash(canonical({ previous: chain, sourceDigest: record.data.sourceDigest, journalDigest: record.digest, journalSeq: record.seq }));
      }
      const complete = state.status === 'current' && BigInt(state.sourceSeq) === BigInt(state.sourceWatermark) &&
        view.completeness === 'complete' && expectedSeq === BigInt(state.sourceSeq) && chain === state.chainDigest;
      const digestMatches = projectionDigest(state) === state.projectionDigest;
      const valid = complete && digestMatches;
      return {
        ...state,
        events,
        complete: valid,
        status: valid || state.status === 'unknown' ? state.status : 'stale',
        reason: valid || state.status === 'unknown' ? state.reason : 'journal projection is incomplete or does not match its checkpoint',
      };
    } catch (error) {
      return { ...state, events: [], complete: false, status: state.status === 'unknown' ? 'unknown' : 'stale', reason: `lifecycle journal projection unavailable: ${String(error?.message ?? error).slice(0, 400)}` };
    }
  }

  return {
    refresh() { return enqueue(refreshNow); },
    projection() { return enqueue(projectionNow); },
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = tail.then(() => { closed = true; });
      }
      return closePromise;
    },
  };
}
