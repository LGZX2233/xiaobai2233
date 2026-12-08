import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createWorkbenchPlugin } from '../index.mjs';
import { createConversationHooks } from './gates.mjs';
import { validateLifecycleRecordData, lifecycleConversationRef } from './lifecycle.mjs';
import { projectDirectory } from './projects.mjs';
import { createSkillObserver, skillStartSchema, skillFinishSchema, skillCorrectionSchema } from './skill-observer.mjs';
import { formatKernelContext } from './kernel-context.mjs';
import { createLifecycleInboxSource, createModuleExchangeInboxSource, createTaskInboxSource } from './inbox-sources.mjs';
import { createWorkRecovery } from './lifecycle-work-recovery.mjs';
import { validateWorkflowConfig } from './workflow.mjs';

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const recordKinds = ['requirement', 'architecture', 'flow', 'error', 'skill'];
const dependentCommands = new Set([
  'dispatch.confirm', 'attempt.start', 'execution_flow.task_form.freeze',
  'execution_flow.dispatch.create', 'execution_flow.dispatch.send', 'delivery.apply',
]);
const workflowBasisCommands = new Map([
  ['freeze', 'execution_flow.task_form.freeze'],
  ['create', 'execution_flow.dispatch.create'],
  ['send', 'execution_flow.dispatch.send'],
]);
const typeboxKind = Symbol.for('TypeBox.Kind');
const jsonObject = { [typeboxKind]: 'Object', type: 'object', properties: {}, additionalProperties: true };
const scopeSchema = { [typeboxKind]: 'Union', anyOf: ['project', 'session'].map(value => ({ [typeboxKind]: 'Literal', type: 'string', const: value })) };
const lifecycleItemSchema = { [typeboxKind]: 'Object', type: 'object', additionalProperties: false, properties: { kind: { [typeboxKind]: 'Union', anyOf: ['requirement', 'architecture', 'flow', 'error', 'skill'].map(kind => ({ [typeboxKind]: 'Literal', type: 'string', const: kind })) }, recordId: { [typeboxKind]: 'String', type: 'string', pattern: '^[a-zA-Z0-9_.-]{1,160}$' }, data: jsonObject, scope: scopeSchema, relations: { [typeboxKind]: 'Array', type: 'array', maxItems: 100, items: jsonObject } }, required: ['kind', 'recordId', 'data'] };
const lifecycleBatchSchema = { [typeboxKind]: 'Object', type: 'object', additionalProperties: false, properties: { items: { [typeboxKind]: 'Array', type: 'array', minItems: 1, maxItems: 100, items: lifecycleItemSchema } }, required: ['items'] };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
// Host UserMessage.kind is optional for historical rows; runtime_context is Core output.
const userInput = row => row?.type === 'user/message' && (row.origin === undefined || row.origin === 'principal') && (row.data?.kind === undefined || ['prompt', 'steer', 'follow_up'].includes(row.data.kind));

function validateToolInput(input) {
  validateLifecycleRecordData('host_event', { event: 'tool_input_validation', input });
  if (!object(input) || Object.keys(input).some(key => !['kind', 'recordId', 'data', 'scope', 'relations'].includes(key)) || !recordKinds.includes(input.kind) || typeof input.recordId !== 'string' || !/^[a-zA-Z0-9_.-]{1,160}$/.test(input.recordId) || (input.scope !== undefined && !['project', 'session'].includes(input.scope)) || (input.relations !== undefined && (!Array.isArray(input.relations) || input.relations.length > 100))) throw new TypeError('invalid lifecycle tool input');
  validateLifecycleRecordData(input.kind, input.data);
  if (Object.hasOwn(input.data, 'workId')) throw new TypeError('work input scope is supplied by the Host');
  if (input.kind === 'requirement') {
    const analysis = input.data.analysis;
    if (!text(input.data.inputId) || !object(analysis) || !text(analysis.goal) || !['continue', 'adjust', 'branch', 'pause'].includes(analysis.decision) || !['scope', 'constraints', 'acceptance', 'risks', 'unknowns'].every(key => Array.isArray(analysis[key]) && analysis[key].every(item => typeof item === 'string')) || !analysis.scope.length || !analysis.acceptance.length) throw new TypeError('requirement analysis inputId, goal, scope, constraints, acceptance, risks, unknowns and decision required');
  }
  return structuredClone(input);
}

function validateBatchInput(input) {
  if (!object(input) || Object.keys(input).some(key => key !== 'items') || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) throw new TypeError('lifecycle batch must contain 1 to 100 items and no extra fields');
  const items = input.items.map(validateToolInput), identities = new Set(), analyzed = new Set();
  for (const item of items) {
    const identity = item.kind + ':' + item.recordId;
    if (identities.has(identity)) throw new TypeError('duplicate lifecycle record in batch');
    identities.add(identity);
    if (item.kind === 'requirement') {
      if (analyzed.has(item.data.inputId)) throw new TypeError('duplicate requirement analysis input in batch');
      analyzed.add(item.data.inputId);
    }
  }
  return items;
}

function pendingAnalysis(view) {
  return view.pendingAnalysis ?? view.inputs.filter(input => input.data.analysis == null && !view.requirements.some(record => record.data.inputId === input.recordId && object(record.data.analysis) && Object.keys(record.data.analysis).length)).map(input => input.recordId);
}

const inputId = (sessionKey, seq) => 'input-' + hash(sessionKey + ':' + seq).slice(0, 32);
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : object(value) ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value);
const active = context => { if (context.signal?.aborted) throw new Error('lifecycle invocation cancelled'); };

// Deployment alone owns session selection and the ledger reader. The browser receives readers.
export function createLifecycleWorkbenchPlugin({ lifecycleStore, resolveSessionProject, readSessionEvents, readSessionInputs, requiresLifecycleBasis, workContinuation, resolveInboxScope, resolveInboxConnection, resolveInboxExchange, inboxSources = [], ...options } = {}) {
  if (!lifecycleStore || typeof lifecycleStore.record !== 'function' || typeof lifecycleStore.read !== 'function' || typeof resolveSessionProject !== 'function' || typeof readSessionEvents !== 'function') throw new TypeError('trusted lifecycle store, session mapping and ledger reader required');
  if (readSessionInputs !== undefined && typeof readSessionInputs !== 'function') throw new TypeError('trusted incremental ledger reader must be a function');
  if (requiresLifecycleBasis !== undefined && typeof requiresLifecycleBasis !== 'function') throw new TypeError('trusted lifecycle dependency resolver must be a function');
  if (workContinuation !== undefined && (!readSessionInputs || typeof lifecycleStore.readSessionInput !== 'function' ||
      typeof lifecycleStore.readSharedWorkInputs !== 'function')) throw new TypeError('durable trusted input capture required for work continuation');
  const recovery = createWorkRecovery(workContinuation, lifecycleStore.readSharedWorkInputs?.bind(lifecycleStore));
  if (!Array.isArray(inboxSources) || (resolveInboxScope === undefined && (inboxSources.length || resolveInboxConnection !== undefined || resolveInboxExchange !== undefined))) throw new TypeError('trusted inbox scope resolver and sources must be configured together');
  const cursorMethods = ['inputCursor', 'advanceInputCursor'];
  const durableCursor = cursorMethods.every(name => typeof lifecycleStore[name] === 'function');
  if (cursorMethods.some(name => typeof lifecycleStore[name] === 'function') && !durableCursor) throw new TypeError('complete lifecycle input cursor API required');
  const localCursors = new Map();
  const durableMethods = ['stageBatch', 'pendingBatches', 'settleBatch'];
  const durable = durableMethods.every(name => typeof lifecycleStore[name] === 'function');
  if (durableMethods.some(name => typeof lifecycleStore[name] === 'function') && (!durable || typeof lifecycleStore.recordBatch !== 'function')) throw new TypeError('complete durable lifecycle batch API required');
  const failed = new Map(), ledgerFailures = new Map(), lastLifecycleContext = new Map(), latestInputs = new Map();
  const positions = new Map(), unlocated = new Map(), preparedContexts = new WeakMap();
  const positionKey = context => JSON.stringify([context.session.key, context.session.lane ?? 'main']);
  const contextKey = (project, context) => JSON.stringify([project, context.session.key, context.session.lane ?? 'main']);
  const forgetLifecycleContext = context => {
    for (const [key, entry] of lastLifecycleContext) if (entry.sessionKey === context.session.key && entry.lane === (context.session.lane ?? 'main')) lastLifecycleContext.delete(key);
  };
  const location = value => Number.isSafeInteger(value?.turn) && value.turn >= 1 && Number.isSafeInteger(value?.step) && value.step >= 0 ? { turn: value.turn, step: value.step } : null;
  const missing = (project, context, event, reason) => {
    if (!unlocated.has(project)) unlocated.set(project, new Map());
    unlocated.get(project).set(positionKey(context) + ':' + event, { kind: 'host', sessionKey: context.session.key, status: 'pending_sync', since: new Date().toISOString(), reason });
    throw new Error(reason);
  };
  let projectKeys;
  let projectsByKey = new Map();
  const queue = project => { if (!failed.has(project)) failed.set(project, new Map()); return failed.get(project); };
  const enqueue = (project, event, reason, sessionKey, batchId, atomic = false) => {
    const pending = queue(project), previous = pending.get(event.eventId);
    if (previous && canonical(previous.event) !== canonical(event)) throw new Error('pending lifecycle event identity conflict');
    if (previous?.batchId !== undefined && batchId !== undefined && previous.batchId !== batchId) throw new Error('pending lifecycle batch identity conflict');
    pending.set(event.eventId, { event: previous?.event ?? structuredClone(event), reason, since: previous?.since ?? new Date().toISOString(), sessionKey: previous?.sessionKey ?? sessionKey, batchId: previous?.batchId ?? batchId, atomic: previous?.atomic === true || atomic });
  };
  const remember = (project, key, reason) => { if (!ledgerFailures.has(project)) ledgerFailures.set(project, new Map()); ledgerFailures.get(project).set(key, { reason: String(reason.message ?? reason), since: new Date().toISOString() }); };
  async function mapped(context) {
    const key = context?.session?.key;
    if (!text(key) || context.signal?.aborted) throw new Error('trusted active lifecycle session required');
    const project = await resolveSessionProject(key, context);
    active(context);
    if (project === null) return null;
    if (!text(project) || !projectKeys?.has(project)) throw new Error('trusted lifecycle project mapping is not allowlisted');
    return project;
  }
  function read(project, context) {
    try { return lifecycleStore.read(project); }
    catch (error) { if (context) remember(project, context.session.key, error); throw error; }
  }
  async function selected(context) {
    const project = await mapped(context);
    if (project !== null) read(project, context);
    return project;
  }
  async function save(project, event, context) {
    if (context) active(context);
    if (durable) return (await saveMany(project, [event], context))[0];
    try {
      const receipt = await lifecycleStore.record(project, event);
      failed.get(project)?.delete(event.eventId);
      return receipt;
    } catch (error) {
      // Invalid/conflicting requests were refused, so they are not accepted pending facts.
      if (!(error instanceof TypeError)) enqueue(project, event, String(error.message ?? error), context?.session?.key);
      throw error;
    }
  }
  function eventBatches(events) {
    const batches = [];
    let batch = [], bytes = 0;
    for (const event of events) {
      const size = Buffer.byteLength(canonical(event));
      if (size > 1024 * 1024) throw new TypeError('lifecycle batch too large');
      if (batch.length && (batch.length === 100 || bytes + size > 1024 * 1024)) {
        batches.push(batch); batch = []; bytes = 0;
      }
      batch.push(event); bytes += size;
    }
    if (batch.length) batches.push(batch);
    return batches;
  }
  const batchSession = (events, context) => {
    const sessioned = events.map(event => event.scope?.kind === 'session' ? event.scope.sessionKey : event.data?.sessionKey).filter(value => value !== undefined);
    const unique = [...new Set(sessioned)];
    return unique.length === 0 ? null : unique.length === 1 ? unique[0] : undefined;
  };
  async function saveMany(project, events, context, { atomic = false } = {}) {
    if (!events.length) return [];
    if (typeof lifecycleStore.recordBatch !== 'function') {
      if (atomic) throw new TypeError('atomic lifecycle batch persistence unavailable');
      const receipts = [];
      for (const event of events) receipts.push(await save(project, event, context));
      return receipts;
    }
    const batches = eventBatches(events);
    if (atomic && batches.length !== 1) throw new TypeError('lifecycle batch item or byte limit exceeded');
    const receipts = [];
    for (const batch of batches) {
      if (context) active(context);
      const sessionKey = batchSession(batch, context);
      const durableId = durable ? lifecycleStore.stageBatch(project, batch, { sessionKey: sessionKey ?? null }) : null;
      let journalCommitted = false;
      try {
        receipts.push(...await lifecycleStore.recordBatch(project, batch));
        journalCommitted = true;
        if (durable) {
          lifecycleStore.settleBatch(project, durableId, 'committed');
          lifecycleStore.settleBatch(project, durableId, 'reconciled');
        }
        for (const event of batch) failed.get(project)?.delete(event.eventId);
      } catch (error) {
        const nonRetryable = error?.retryClass === 'non_retryable' || error instanceof TypeError;
        const backpressured = error?.code === 'LIFECYCLE_BACKPRESSURE';
        if (durable && durableId) {
          try { lifecycleStore.settleBatch(project, durableId, nonRetryable && !journalCommitted ? 'rejected' : 'unknown', String(error.message ?? error).slice(0, 12000) || 'lifecycle write failed'); }
          catch { /* Original staged intent remains a recovery anchor. */ }
        }
        if (!nonRetryable && !backpressured) {
          const batchId = hash(canonical(batch.map(event => event.eventId)));
          for (const event of batch) enqueue(project, event, String(error.message ?? error), context?.session?.key, batchId, true);
        }
        throw error;
      }
    }
    return receipts;
  }
  async function retrySaved(project, context, { inputOnly = false } = {}) {
    if (durable) for (const batch of lifecycleStore.pendingBatches(project, context ? { sessionKey: context.session.key } : {})) {
      const batchId = hash(canonical(batch.events.map(event => event.eventId)));
      for (const event of batch.events) enqueue(project, event, batch.reason ?? 'durable lifecycle batch awaiting reconciliation', batch.sessionKey, batchId, true);
    }
    const entries = [...(failed.get(project)?.values() ?? [])].filter(entry => (!context || entry.sessionKey === context.session.key) && (!inputOnly || entry.event.kind === 'input'));
    if (!entries.length) return;
    const groups = new Map();
    for (const entry of entries) {
      const key = entry.batchId ?? entry.event.eventId;
      if (!groups.has(key)) groups.set(key, { events: [], atomic: entry.atomic === true });
      const group = groups.get(key);
      group.atomic ||= entry.atomic === true;
      group.events.push(entry.event);
    }
    try { for (const { events, atomic } of groups.values()) await saveMany(project, events, context, { atomic }); }
    catch (error) { throw new AggregateError([error], 'lifecycle saved facts still pending synchronization'); }
  }
  function failures(project, sessionKey) {
    const persisted = durable ? lifecycleStore.pendingBatches(project, sessionKey === undefined ? {} : { sessionKey }).map(batch => ({ kind: 'host', sessionKey: batch.sessionKey, batchId: batch.batchId, status: 'pending_sync', recoveryState: batch.state, ...(batch.updatedAt ? { since: batch.updatedAt } : {}), reason: batch.reason ?? 'durable lifecycle batch awaiting reconciliation' })) : [];
    return [...(failed.get(project)?.values() ?? [])].filter(entry => sessionKey === undefined || entry.sessionKey === sessionKey).map(entry => ({ kind: 'host', sessionKey: entry.sessionKey, recordId: entry.event.recordId, eventId: entry.event.eventId, status: 'pending_sync', since: entry.since, reason: entry.reason })).concat(persisted, [...(ledgerFailures.get(project)?.entries() ?? [])].filter(([key]) => sessionKey === undefined || key === sessionKey).map(([key, info]) => ({ kind: 'host', sessionKey: key, status: 'pending_sync', since: info.since, reason: info.reason })), [...(unlocated.get(project)?.values() ?? [])].filter(entry => sessionKey === undefined || entry.sessionKey === sessionKey));
  }
  async function ownPending(project, context, view) {
    if (typeof lifecycleStore.readPendingInputs === 'function') {
      const rows = lifecycleStore.readPendingInputs(project, context.session.key);
      return new Map(rows.map(input => [input.recordId, { inputId: input.recordId, text: input.data.text }]));
    }
    view ??= read(project, context);
    const pending = new Set(pendingAnalysis(view));
    const known = new Map(view.inputs.map(input => [input.recordId, input]));
    const own = new Map(view.inputs.filter(input => pending.has(input.recordId) && input.data.sessionKey === context.session.key).map(input => [input.recordId, { inputId: input.recordId, text: input.data.text }]));
    if (own.size || [...pending].some(id => !known.has(id))) {
      const rows = await readSessionEvents(context.session.key, context);
      active(context);
      if (!Array.isArray(rows)) throw new Error('trusted session ledger reader returned no events');
      for (const row of rows) {
        const id = inputId(context.session.key, row.seq);
        if (row.type === 'user/message' && pending.has(id) && !userInput(row)) own.delete(id);
        if (userInput(row) && pending.has(id) && !own.has(id) && Array.isArray(row.data?.content)) own.set(id, { inputId: id, text: row.data.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n') });
      }
    }
    return own;
  }
  async function saveInputs(context) {
    const project = readSessionInputs ? await mapped(context) : await selected(context);
    if (project === null) return null;
    const key = context.session.key;
    try {
      // Reconcile failed captures before consulting the next source watermark.
      await retrySaved(project, context, { inputOnly: true });
      const cursorKey = JSON.stringify([project, key]);
      const afterSeq = readSessionInputs ? (durableCursor ? lifecycleStore.inputCursor(project, key) : localCursors.get(cursorKey) ?? -1) : -1;
      const snapshot = readSessionInputs ? await readSessionInputs(key, context, afterSeq) : { rows: await readSessionEvents(key, context) };
      active(context);
      const { rows, throughSeq } = snapshot;
      if (!Array.isArray(rows)) throw new Error('trusted session ledger reader returned no events');
      if (readSessionInputs && (!Number.isSafeInteger(throughSeq) || throughSeq < 0 || throughSeq < afterSeq)) throw new Error('trusted session ledger watermark regressed');
      const work = recovery && await recovery.binding(projectsByKey.get(project), context);
      const events = [];
      let previous = afterSeq;
      for (const row of rows) {
        if (!userInput(row)) continue;
        if (!Number.isSafeInteger(row.seq) || row.seq < 1 || !Array.isArray(row.data?.content)) throw new Error('invalid trusted user message');
        if (readSessionInputs && (row.seq <= previous || row.seq > throughSeq)) throw new Error('trusted session ledger returned an invalid incremental range');
        previous = row.seq;
        const content = structuredClone(row.data.content);
        if (content.some(block => !object(block) || !text(block.type) || (block.type === 'text' && typeof block.text !== 'string'))) throw new Error('invalid trusted user content');
        const original = content.filter(block => block.type === 'text').map(block => block.text).join('\n');
        const recordId = inputId(key, row.seq);
        const ref = 'host-session:' + key + ':' + row.seq;
        if (recovery) {
          const existing = lifecycleStore.readSessionInput(project, key, recordId);
          if (existing) {
            if (existing.source.ref !== ref || existing.data.text !== original || canonical(existing.data.content) !== canonical(content)) {
              throw new Error('trusted Host input identity conflict');
            }
            continue;
          }
        }
        const workSource = work && row.seq >= work.captureFromSeq ? {
          workId: work.workId,
          ...(work.shareThroughSeq !== undefined && row.seq <= work.shareThroughSeq ? { sharedWithWork: true } : {}),
          ...(work.revisionFromSeq !== undefined && row.seq >= work.revisionFromSeq && row.seq <= work.revisionThroughSeq ? { requiresRevision: true } : {}),
          ...(Number.isSafeInteger(row.data.turn) && row.data.turn >= 1 ? { turn: row.data.turn } : {}),
        } : {};
        events.push({ eventId: recordId, kind: 'input', recordId, source: { ref }, data: { sessionKey: key, seq: String(row.seq), text: original, content, analysis: null, ...workSource } });
      }
      await saveMany(project, events, context);
      active(context);
      if (readSessionInputs && throughSeq > afterSeq) {
        if (durableCursor) lifecycleStore.advanceInputCursor(project, key, throughSeq);
        else localCursors.set(cursorKey, Math.max(throughSeq, localCursors.get(cursorKey) ?? -1));
      }
      const latest = events.reduce((current, event) => !current || BigInt(event.data.seq) > BigInt(current.data.seq) ? event : current, null);
      const previousInput = latestInputs.get(positionKey(context));
      if (previousInput?.project !== project || (latest && (!previousInput.input || BigInt(latest.data.seq) >= BigInt(previousInput.input.data.seq)))) {
        latestInputs.set(positionKey(context), { project, input: latest });
      }
      // Only this session's ledger-read failure clears; other failed observations retain their queue.
      ledgerFailures.get(project)?.delete(key);
    } catch (error) { remember(project, key, error); throw error; }
    // Routine observation failures remain pending and block dependent actions.
    try { await retrySaved(project, context); } catch { active(context); }
    if ([...(unlocated.get(project)?.values() ?? [])].some(entry => entry.sessionKey === key)) throw new Error('unlocated host observations require trusted reconciliation');
    return project;
  }
  async function observe(event, payload, context) {
    const project = await mapped(context);
    if (project === null) return;
    validateLifecycleRecordData('host_event', { event, payload });
    const body = structuredClone(payload), session = context.session;
    if (event === 'tool_result' && !text(body.toolUseId)) throw new Error('trusted tool result identity required');
    let position = null, discriminator;
    if (event === 'tool_result') discriminator = body.toolUseId;
    else if (event === 'request_error') {
      const current = positions.get(positionKey(context));
      position = current ? current.admitted ? current.location : null : location(session);
      if (!position || !Number.isSafeInteger(body.attempt) || body.attempt < 0) missing(project, context, event, 'trusted admitted request position and attempt required; observation pending reconciliation');
      discriminator = body.attempt;
    } else if (event === 'turn_stopping') {
      position = location(body);
      if (!position) missing(project, context, event, 'trusted stopping turn and step required; observation pending reconciliation');
      discriminator = body.proposedReason;
    } else {
      if (!['close', 'revoke', 'reload'].includes(body.reason)) missing(project, context, event, 'trusted shutdown reason required; observation pending reconciliation');
      discriminator = body.reason;
    }
    const identity = [session.key, session.lane ?? 'main', position, discriminator];
    const eventId = event + '-' + hash(JSON.stringify(identity));
    const source = { ref: 'host-hook:' + session.key + ':' + event + (body.toolUseId ? ':' + body.toolUseId : '') };
    const events = [{ eventId, recordId: eventId, kind: 'host_event', source, data: { event, sessionKey: session.key, position, payload: body } }];
    if (event === 'request_error' || (event === 'tool_result' && body.result?.isError === true)) events.push({ eventId: eventId + '-error', recordId: eventId + '-error', kind: 'error', source, data: { issueId: 'host-' + hash(JSON.stringify([event, body.code ?? body.name ?? 'tool-error'])).slice(0, 24), occurrenceId: eventId, summary: String(body.message ?? body.code ?? body.name ?? 'Host tool returned an error'), status: 'observed', cause: null, evidence: ['host-event:' + eventId] } });
    // Queue the complete observation pair before its first write, preserving both on a failure.
    const batchId = hash(canonical(events.map(value => value.eventId)));
    for (const value of events) enqueue(project, value, 'host observation awaiting durable save', context.session.key, batchId, typeof lifecycleStore.recordBatch === 'function');
    if (!durable) {
      read(project, context);
      await retrySaved(project, context);
      return;
    }
    try { await saveMany(project, events, context, { atomic: true }); }
    catch (error) { throw new AggregateError([error], 'lifecycle saved facts still pending synchronization'); }
  }
  const { resolvePolicy, authorizeTool, observeResult, renderContext, verifyContextCurrent, skillObservation, hostHooks: extraHooks = {}, ...pluginOptions } = options;
  if (skillObservation !== undefined && (!object(skillObservation) || Object.keys(skillObservation).some(key => key !== 'methods'))) throw new TypeError('invalid opt-in skill observation configuration');
  const skillObserver = skillObservation === undefined ? null : createSkillObserver({
    methods: skillObservation.methods, select: mapped, save, read,
    history: (project, selection) => {
      if (typeof lifecycleStore.history !== 'function') throw new Error('exact skill lifecycle history reader unavailable');
      return lifecycleStore.history(project, selection);
    },
    guard: async (project, context) => {
      if (failures(project, context.session.key).length || (await ownPending(project, context)).size) throw new Error('current session requirement analysis and pending synchronization must be saved before dependent skill observations');
    },
  });
  const skillToolNames = skillObserver ? ['kernel_skill_start', 'kernel_skill_finish', 'kernel_skill_correct'] : [];
  if (renderContext !== undefined && typeof renderContext !== 'function') throw new TypeError('trusted context renderer must be a function');
  if (verifyContextCurrent !== undefined && typeof verifyContextCurrent !== 'function') throw new TypeError('trusted current-context verifier must be a function');
  if ((renderContext === undefined) !== (verifyContextCurrent === undefined)) throw new TypeError('trusted context renderer and current-context verifier must be configured together');
  async function renderCurrentContext(project, session, position, signal) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const data = await renderContext({ project, session, position, signal });
      active({ signal });
      const note = formatKernelContext(data, project.projectId);
      const current = await verifyContextCurrent({ project, session, position, signal, data });
      active({ signal });
      if (current === true) return note;
      if (current !== false || attempt === 1) throw new Error('Kernel context basis changed during the bounded freshness retry');
    }
    throw new Error('Kernel context basis could not be verified');
  }
  const gates = resolvePolicy ? createConversationHooks(resolvePolicy, { authorizeTool, observeResult }) : {};
  async function workDependencyPending(project, invocation, tool) {
    const scope = await recovery.binding(project, invocation);
    return Boolean(scope && await recovery.toolDependsOnWork(project, invocation, tool, scope) &&
      (await recovery.pending(project, invocation, scope, { limit: 0 })).hasMore);
  }
  const lifecycleHooks = {
    before_step: async (payload, context) => {
      const key = positionKey(context), value = location(payload) ?? location(context.session);
      positions.set(key, { location: value, admitted: false });
      try {
        if (!value) throw new Error('trusted before_step turn and step required');
        const projectKey = await saveInputs(context);
        let additionalContext;
        if (renderContext && projectKey !== null) {
          const project = projectsByKey.get(projectKey);
          if (!project) throw new Error('trusted context renderer project is unavailable');
          try {
            additionalContext = await renderCurrentContext(project, context.session, value, context.signal);
          } catch {
            return { block: true, reason: '当前项目状态卡不可用或校验失败，本步未放行。' };
          }
        }
        positions.set(key, { location: value, admitted: true });
        return additionalContext ? { additionalContext } : {};
      } catch (error) { return { block: true, reason: '生命周期记录保存失败，下一依赖步骤未放行：' + String(error.message ?? error) }; }
    },
    context: async (_payload, context) => {
      const project = await mapped(context); if (project === null) return {};
      const view = read(project, context);
      const own = await ownPending(project, context, view);
      const sessionInputs = view.inputs.filter(input => input.data.sessionKey === context.session.key).sort((left, right) => Number(BigInt(left.data.seq) - BigInt(right.data.seq)));
      const cached = latestInputs.get(positionKey(context));
      const latest = (cached?.project === project ? cached.input : null) ?? lifecycleStore.readSessionInput?.(project, context.session.key) ?? sessionInputs.at(-1) ?? null;
      const latestRequirement = latest ? [...view.requirements].reverse().find(record => record.data.inputId === latest.recordId) ?? null : null;
      const otherPending = [...own.values()].filter(input => input.inputId !== latest?.recordId);
      let remainingBytes = 32 * 1024;
      const pendingInputs = otherPending.slice(0, latest && own.has(latest.recordId) ? 19 : 20).map(input => {
        const bytes = Buffer.byteLength(JSON.stringify(input));
        if (bytes <= remainingBytes) { remainingBytes -= bytes; return input; }
        return { inputId: input.inputId, textOmitted: true, textBytes: Buffer.byteLength(input.text), textDigest: hash(input.text), reference: 'lifecycle-input:' + input.inputId };
      });
      const allPendingSync = failures(project, context.session.key);
      const pendingSync = allPendingSync.slice(0, 20).map(entry => ({ ...entry, reason: entry.reason.length > 1000 ? entry.reason.slice(0, 1000) + ' [truncated]' : entry.reason }));
      const current = latest ? { inputId: latest.recordId, seq: latest.data.seq, text: latest.data.text, analysisStatus: own.has(latest.recordId) ? 'pending' : latestRequirement ? 'recorded' : 'unknown', analysis: latestRequirement?.data.analysis ?? null } : null;
      const pendingInputIds = [...own.keys()].slice(0, 100);
      const pendingSummary = { pendingInputCount: own.size, pendingInputIdsOmitted: Math.max(0, own.size - pendingInputIds.length), pendingInputIdsDigest: hash(canonical([...own.keys()])), pendingSyncCount: allPendingSync.length, pendingSyncOmitted: Math.max(0, allPendingSync.length - pendingSync.length), pendingSyncDigest: hash(canonical(allPendingSync)), analysisProjection: view.gaps.some(gap => gap.kind === 'requirement' && gap.status === 'partial') ? 'partial' : 'complete' };
      let continuation;
      if (recovery) {
        const trustedProject = projectsByKey.get(project);
        try {
          const scope = await recovery.binding(trustedProject, context);
          const recovered = scope?.canReadSharedInputs ? await recovery.pending(trustedProject, context, scope) : null;
          if (recovered?.inputs.length) {
            const sources = await Promise.all(recovered.inputs.map(async input => {
              if (!recovery.sourceForInput) return {};
              try {
                const sourceRef = await recovery.sourceForInput({ project: trustedProject, invocation: context, workId: scope.workId, input });
                active(context);
                return sourceRef ? { sourceRef } : { sourceStatus: 'unlinked' };
              } catch {
                active(context);
                return { sourceStatus: 'unavailable' };
              }
            }));
            continuation = {
              workId: scope.workId,
              ...(scope.affectedModules ? { affectedModules: scope.affectedModules } : { affectedModulesStatus: 'pending_review' }),
              pendingInputs: recovered.inputs.map((input, index) => {
                const source = { inputId: input.recordId, source: input.source, seq: input.data.seq, journalSeq: input.seq, digest: input.digest,
                  ...(input.data.turn === undefined ? {} : { turn: input.data.turn }), ...sources[index],
                  ...(recovered.verificationUnavailable.has(input.recordId) ? { dispositionStatus: 'unavailable' } : {}) };
                const bytes = Buffer.byteLength(input.data.text);
                if (bytes <= remainingBytes) { remainingBytes -= bytes; return { ...source, text: input.data.text }; }
                return { ...source, textOmitted: true, textBytes: bytes, textDigest: hash(input.data.text) };
              }),
              ...(recovered.hasMore ? { hasMore: true } : {}),
              instruction: '将先前原话作为当前工作待处理的用户输入。核对受影响模块，沿现有项目修订和审批入口处理后再派发。' +
                (recovery.sourceForInput ? ' 正式需求保留原话，并将已核对的 sourceRef 填入 source_refs。未取得引用时，先核对共享和落账状态。' : ''),
            };
          }
        } catch (error) {
          active(context);
          continuation = { status: 'unavailable', reason: '工作交接来源或处置尚无法确认。' };
        }
      }
      const state = { current, pendingInputs, pendingInputIds, pendingSync, continuation: continuation ?? null, ...pendingSummary };
      const digest = hash(canonical(state)), key = contextKey(project, context), at = location(context.session);
      const previous = lastLifecycleContext.get(key);
      // Empty context revokes the prior note in the reference Host; reuse its exact text instead.
      if (at && previous?.digest === digest && previous.location?.turn === at.turn) return { additionalContext: previous.additionalContext };
      const result = { additionalContext: JSON.stringify({ lifecycle: { asOf: view.asOf, contextMode: 'latest_input_priority', currentInput: current, pendingInputIds, pendingInputs, omittedPendingInputs: Math.max(0, own.size - pendingInputs.length - (latest && own.has(latest.recordId) ? 1 : 0)), pendingSync, ...pendingSummary, ...(continuation ? { workContinuation: continuation } : {}), instruction: '最新原话优先，保留未被更改的约束。分析属于模型观察。只在依赖动作前或自然检查点批量保存实质变化；待分析和待同步仅阻断相关动作。省略项仍待处理。保留来源与未知，批准和验收沿用受信入口。' } }) };
      preparedContexts.set(result, { key, digest, location: at, sessionKey: context.session.key, lane: context.session.lane ?? 'main', additionalContext: result.additionalContext });
      return result;
    },
    tool_call: async (payload, context) => {
      const recorder = ['kernel_record_lifecycle', 'kernel_record_lifecycle_batch', ...skillToolNames].includes(payload.name);
      const directCommand = dependentCommands.has(payload.name);
      const candidateCommand = Boolean(resolvePolicy) && dependentCommands.has(payload.args?.command);
      if (!recorder && !directCommand && !candidateCommand && !requiresLifecycleBasis) return { allow: true };
      const project = await mapped(context);
      if (project === null) return recorder ? { allow: false, reason: 'session has no lifecycle project binding' } : { allow: true };
      if (skillToolNames.includes(payload.name)) {
        if (failures(project, context.session.key).length || (await ownPending(project, context)).size) return { allow: false, reason: '请先保存当前会话需求分析与待同步记录，再保存方法使用观察。' };
        return { allow: true };
      }
      if (payload.name === 'kernel_record_lifecycle') {
        const valid = validateToolInput(payload.args);
        if (['architecture', 'flow', 'skill'].includes(valid.kind) && (await ownPending(project, context)).size) return { allow: false, reason: '请先保存当前会话需求分析，再保存依赖设计或方法观察。' };
        return { allow: true };
      }
      if (payload.name === 'kernel_record_lifecycle_batch') {
        const items = validateBatchInput(payload.args);
        if (!items.some(item => ['architecture', 'flow', 'skill'].includes(item.kind))) return { allow: true };
        const ownIds = new Set((await ownPending(project, context)).keys());
        const covered = new Set(items.filter(item => item.kind === 'requirement').map(item => item.data.inputId));
        if ([...ownIds].some(id => !covered.has(id))) return { allow: false, reason: '请在同一批次中先覆盖当前会话的待分析输入，再保存依赖设计或方法观察。' };
        return { allow: true };
      }
      const policy = candidateCommand ? await resolvePolicy(context.session.key, context) : null;
      const wrappedCommand = policy?.projectId === projectsByKey.get(project)?.projectId && policy?.tools?.[payload.name]?.kind === 'kernel';
      const requiresBasis = directCommand || wrappedCommand || (requiresLifecycleBasis ? await requiresLifecycleBasis({ projectKey: project, invocation: context, tool: payload }) : false);
      active(context);
      if (typeof requiresBasis !== 'boolean') throw new TypeError('trusted lifecycle dependency resolver must return a boolean');
      if (requiresBasis && (failures(project, context.session.key).length || (await ownPending(project, context)).size)) return { allow: false, reason: '此动作依赖当前会话的需求分析或待同步事实，请先在检查点提交。' };
      if (requiresBasis && recovery) {
        const trustedProject = projectsByKey.get(project);
        try {
          if (await workDependencyPending(trustedProject, context, payload)) {
            return { allow: false, reason: '此动作依赖同一工作尚未处置的用户纠正，请先核对原话与项目修订。' };
          }
        } catch (error) {
          active(context);
          return { allow: false, reason: '工作交接依据暂无法确认，本次依赖动作未放行。' };
        }
      }
      return { allow: true };
    },
    tool_result: async (payload, context) => {
      if (!skillObserver) { await observe('tool_result', payload, context); return {}; }
      // Both accepted facts must reach their own save path even if one writer fails.
      const errors = [];
      try { await observe('tool_result', payload, context); } catch (error) { errors.push(error); }
      try { await skillObserver.observeToolResult(payload, context); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'host or skill observation pending synchronization');
      return {};
    },
    request_error: async (payload, context) => { forgetLifecycleContext(context); await observe('request_error', payload, context); },
    before_compact: async (_payload, context) => { forgetLifecycleContext(context); return {}; },
    turn_stopping: async (payload, context) => { await observe('turn_stopping', payload, context); return { action: 'stop' }; },
    shutdown: async (payload, context) => { try { await observe('shutdown', payload, context); } finally { const key = positionKey(context); positions.set(key, { location: null, admitted: false }); forgetLifecycleContext(context); latestInputs.delete(key); skillObserver?.clearSession(context); } },
  };
  const hostHooks = {};
  for (const event of new Set([...Object.keys(lifecycleHooks), ...Object.keys(gates), ...Object.keys(extraHooks)])) hostHooks[event] = async (payload, context) => {
    const invalidate = () => {
      if (event === 'before_step') { const position = positions.get(positionKey(context)); if (position) position.admitted = false; }
      if (event === 'context') forgetLifecycleContext(context);
    };
    try {
      const saved = await lifecycleHooks[event]?.(payload, context);
      if (saved?.block === true || saved?.allow === false) { invalidate(); return saved; }
      const extra = await extraHooks[event]?.(payload, context);
      if (extra?.block === true || extra?.allow === false) { invalidate(); return extra; }
      // Only the scoped lifecycle recorders bypass the ordinary tool allowlist.
      if (event === 'tool_call' && ['kernel_record_lifecycle', 'kernel_record_lifecycle_batch', ...skillToolNames].includes(payload.name)) return saved;
      const gated = await gates[event]?.(payload, context);
      if (gated?.block === true || gated?.allow === false) { invalidate(); return gated; }
      if (event === 'context') {
        const result = { ...saved, ...extra, ...gated, additionalContext: [saved?.additionalContext, extra?.additionalContext, gated?.additionalContext].filter(Boolean).join('\n') };
        active(context);
        const prepared = saved && preparedContexts.get(saved);
        // This watermark acknowledges successful local hook composition, not provider delivery.
        if (prepared) lastLifecycleContext.set(prepared.key, prepared);
        return result;
      }
      if (event === 'before_step') {
        const result = { ...saved, ...extra, ...gated };
        const additionalContext = [saved?.additionalContext, extra?.additionalContext, gated?.additionalContext].filter(Boolean);
        if (additionalContext.length) result.additionalContext = additionalContext.join('\n');
        return result;
      }
      if (event === 'tool_call') await skillObserver?.observeToolCall(payload, context);
      return gated ?? extra ?? saved;
    } catch (error) { invalidate(); throw error; }
  };
  const inbox = resolveInboxScope === undefined ? {} : { inbox: { resolveInboxScope, sources: [
    createLifecycleInboxSource(lifecycleStore),
    ...(resolveInboxConnection === undefined ? [] : [createTaskInboxSource({ resolveConnection: resolveInboxConnection })]),
    ...(resolveInboxExchange === undefined ? [] : [createModuleExchangeInboxSource({ resolveExchange: resolveInboxExchange })]),
    ...inboxSources,
  ] } };
  const workflow = validateWorkflowConfig(pluginOptions.workflow);
  const recoveryWorkflow = workflow && recovery ? { ...workflow, async execute(project, invocation, input) {
    const name = workflowBasisCommands.get(input.action);
    if (name && await workDependencyPending(project, invocation, { name, args: input.payload, taskRef: input.task_ref })) {
      throw new Error('此动作依赖同一工作尚未处置的用户纠正，请先核对原话与项目修订。');
    }
    return workflow.execute(project, invocation, input);
  } } : pluginOptions.workflow;
  const plugin = createWorkbenchPlugin({ ...pluginOptions, ...inbox, workflow: recoveryWorkflow, conversationGatesConfigured: Boolean(resolvePolicy), hostHooks, readLifecycle: async (project, _invocation, selection = {}) => {
    if (selection.history) {
      if (typeof lifecycleStore.history !== 'function') throw new Error('lifecycle history reader unavailable');
      return lifecycleStore.history(project.key, selection.history, { omitWorkInputs: true });
    }
    const view = lifecycleStore.read(project.key, selection, { omitWorkInputs: true }), gaps = selection.asOf === undefined ? failures(project.key) : [];
    if (gaps.length) { view.completeness = 'partial'; view.gaps.push(...gaps); }
    return view;
  } });
  return { inject: plugin.inject, ...(skillObserver ? { skillObserver } : {}), async apply(ctx) {
    const configPath = process.env.PK_WORKBENCH_CONFIG;
    if (configPath && !isAbsolute(configPath)) throw new Error('absolute deployment configuration path required');
    const config = configPath ? JSON.parse(await readFile(configPath, 'utf8')) : null;
    const directory = projectDirectory(config, { connect: pluginOptions.connect, projects: pluginOptions.projects });
    const availableProjects = directory.list();
    projectKeys = new Set(availableProjects.map(project => project.key));
    projectsByKey = new Map(availableProjects.map(project => [project.key, project]));
    const registrations = [], lifetime = new AbortController(); let baseDispose, closed = false;
    const invocation = context => ({ ...context, signal: context.signal ? AbortSignal.any([context.signal, lifetime.signal]) : lifetime.signal });
    const track = off => {
      if (typeof off !== 'function') return off;
      let removed = false;
      const once = () => { if (!removed) { removed = true; return off(); } };
      registrations.push(once); return once;
    };
    const api = ctx.extension(), wrapped = Object.create(ctx);
    Object.defineProperties(wrapped, {
      services: { value: { register: definition => track(ctx.services.register(definition)) } },
      extension: { value: () => ({ ...api, registerHook: (event, handler) => track(api.registerHook(event, (payload, context) => { if (closed) throw new Error('lifecycle plugin disposed'); return handler(payload, invocation(context)); })) }) },
      effect: { value: () => {} },
    });
    const dispose = async () => {
      if (closed) return; closed = true; lifetime.abort(); skillObserver?.close();
      const results = await Promise.allSettled([...registrations].reverse().map(off => Promise.resolve().then(off)));
      if (baseDispose) results.push(...await Promise.allSettled([Promise.resolve().then(baseDispose)]));
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'lifecycle plugin cleanup failed');
    };
    try {
      baseDispose = await plugin.apply(wrapped);
      const validateOriginals = async (project, context, items) => {
        const requirements = items.filter(item => item.kind === 'requirement');
        if (!requirements.length) return;
        if (typeof lifecycleStore.readSessionInput === 'function') {
          const sessionKey = context.session.key;
          for (const item of requirements) {
            const original = lifecycleStore.readSessionInput(project, sessionKey, item.data.inputId);
            if (!original || original.source.ref !== 'host-session:' + sessionKey + ':' + original.data.seq ||
                inputId(sessionKey, original.data.seq) !== item.data.inputId || original.data.text !== item.data.text) {
              throw new TypeError('requirement must analyze this session original input');
            }
            if (original.data.workId !== undefined) {
              if (item.scope === 'project') throw new TypeError('work input analysis must remain session scoped');
              item.data.workId = original.data.workId;
            }
          }
          return;
        }
        const view = read(project, context), rows = await readSessionEvents(context.session.key, context);
        active(context);
        if (!Array.isArray(rows)) throw new Error('trusted session ledger reader returned no events');
        for (const item of requirements) {
          let original = view.inputs.find(record => record.recordId === item.data.inputId);
          const row = rows.find(row => row.type === 'user/message' && inputId(context.session.key, row.seq) === item.data.inputId);
          if (row && !userInput(row)) throw new TypeError('requirement cannot analyze host runtime context as user input');
          if (!original && userInput(row) && Array.isArray(row.data?.content)) original = { data: { sessionKey: context.session.key, text: row.data.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n') } };
          if (!original || original.data.sessionKey !== context.session.key || original.data.text !== item.data.text) throw new TypeError('requirement must analyze this session original input');
        }
      };
      const metadata = (project, context, item) => {
        for (const relation of item.relations ?? []) {
          if (!relation || !/^[1-9][0-9]*$/.test(relation.seq ?? '') || typeof lifecycleStore.history !== 'function') throw new TypeError('exact lifecycle relation reader required');
          const target = lifecycleStore.history(project, { kind: relation.kind, recordId: relation.recordId, beforeSeq: String(BigInt(relation.seq) + 1n), limit: 1 }).records[0];
          if (!target || target.seq !== relation.seq || target.digest !== relation.digest) throw new TypeError('lifecycle relation target mismatch');
          if (target.scope?.kind === 'session' && target.scope.conversationRef !== lifecycleConversationRef(project, context.session.key)) throw new TypeError('cross-session lifecycle relation refused');
        }
        return { scope: item.scope === 'project' ? { kind: 'project' } : { kind: 'session', sessionKey: context.session.key }, ...(item.relations !== undefined ? { relations: item.relations } : {}) };
      };
      const recorderMeta = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false, replay: 'never', costHint: undefined, deferLoading: false, requiresApproval: 'never' };
      const encodeResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
      if (skillObserver) for (const [name, method, parameters] of [['kernel_skill_start', 'start', skillStartSchema], ['kernel_skill_finish', 'finish', skillFinishSchema], ['kernel_skill_correct', 'correct', skillCorrectionSchema]]) {
        track(api.registerTool({ name, description: 'Explicitly declare, finish or correct a precise registered skill use in this host session. Unknown scores remain null; this records observations and grants no approval.', parameters, meta: recorderMeta, async execute(input, context) {
          if (closed) throw new Error('lifecycle plugin disposed');
          context = invocation(context);
          if (!text(context.session.toolUseId)) throw new Error('trusted skill tool invocation identity required');
          const receipt = await skillObserver[method](input, context);
          return encodeResult({ status: 'recorded', changed: !receipt.duplicate, eventId: receipt.eventId, recordId: receipt.recordId, seq: receipt.seq, digest: receipt.digest, duplicate: receipt.duplicate });
        } }));
      }
      track(api.registerTool({ name: 'kernel_record_lifecycle', description: 'Record one project or current-session observation, optionally linking an exact earlier correction or replacement. data.semantics may explain intent, context, reason, action, result, applicability, intervention, evidence and unknowns. No execution, verification or human approval is inferred.', parameters: lifecycleItemSchema, meta: recorderMeta, async execute(input, context) {
        if (closed) throw new Error('lifecycle plugin disposed');
        context = invocation(context);
        const valid = validateToolInput(input), project = await (readSessionInputs ? mapped(context) : selected(context));
        if (project === null) throw new Error('session has no lifecycle project binding');
        const toolUseId = context.session.toolUseId;
        if (!text(toolUseId)) throw new Error('trusted lifecycle tool invocation identity required');
        if (['architecture', 'flow', 'skill'].includes(valid.kind) && (await ownPending(project, context)).size) throw new Error('current session requirement analysis must be saved before dependent lifecycle records');
        await validateOriginals(project, context, [valid]);
        const eventId = 'tool-' + hash(context.session.key + ':' + toolUseId);
        const receipt = await save(project, { eventId, kind: valid.kind, recordId: valid.recordId, ...metadata(project, context, valid), source: { ref: 'host-tool:' + context.session.key + ':' + toolUseId }, data: { ...valid.data, provenance: 'machine_observation' } }, context);
        return encodeResult({ status: 'recorded', changed: !receipt.duplicate, eventId: receipt.eventId, recordId: receipt.recordId, seq: receipt.seq, digest: receipt.digest, duplicate: receipt.duplicate, meaning: 'Scoped observation saved; no execution, verification or human approval inferred.' });
      } }));
      track(api.registerTool({ name: 'kernel_record_lifecycle_batch', description: 'Atomically save up to 100 related lifecycle observations in one call at a natural checkpoint. Include all pending requirement analyses needed by dependent records. This does not approve execution or delivery.', parameters: lifecycleBatchSchema, meta: recorderMeta, async execute(input, context) {
        if (closed) throw new Error('lifecycle plugin disposed');
        context = invocation(context);
        const items = validateBatchInput(input), analyzed = new Set(items.filter(item => item.kind === 'requirement').map(item => item.data.inputId));
        const project = await (readSessionInputs ? mapped(context) : selected(context));
        if (project === null) throw new Error('session has no lifecycle project binding');
        const toolUseId = context.session.toolUseId;
        if (!text(toolUseId)) throw new Error('trusted lifecycle tool invocation identity required');
        if (items.some(item => ['architecture', 'flow', 'skill'].includes(item.kind)) && [...(await ownPending(project, context)).keys()].some(id => !analyzed.has(id))) throw new Error('current session requirement analyses must be included before dependent lifecycle records');
        await validateOriginals(project, context, items);
        const events = items.map((item, index) => ({ eventId: 'tool-' + hash(context.session.key + ':' + toolUseId + ':' + index), kind: item.kind, recordId: item.recordId, ...metadata(project, context, item), source: { ref: 'host-tool:' + context.session.key + ':' + toolUseId + ':' + index }, data: { ...item.data, provenance: 'machine_observation' } }));
        const receipts = await saveMany(project, events, context, { atomic: true });
        return encodeResult({ status: 'recorded', changed: receipts.some(receipt => !receipt.duplicate), count: receipts.length, receipts: receipts.map(({ eventId, recordId, seq, digest, duplicate }) => ({ eventId, recordId, seq, digest, duplicate })), meaning: 'Scoped observations saved atomically; no execution, verification or human approval inferred.' });
      } }));
      ctx.effect(() => dispose);
      return dispose;
    } catch (error) {
      try { await dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'lifecycle registration and rollback failed'); }
      throw error;
    }
  } };
}
