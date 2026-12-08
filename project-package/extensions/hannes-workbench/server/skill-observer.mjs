import { createHash } from 'node:crypto';
import { validateLifecycleRecordData, lifecycleConversationRef } from './lifecycle.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 12000) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');
const id = value => text(value, 240) && /^[a-zA-Z0-9_.:/-]+$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : object(value) ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value);
const dimensions = ['correctness', 'applicability', 'reuse_benefit', 'maintainability'];
const emptyScores = () => Object.fromEntries(dimensions.map(key => [key, null]));
const emptyEvidence = () => Object.fromEntries(dimensions.map(key => [key, []]));
const exactKeys = (value, keys) => { if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) throw new TypeError('invalid skill observation fields'); };
const list = value => Array.isArray(value) && value.length <= 100 && value.every(entry => text(entry));
const identityKeys = ['invocationId', 'taskRef'];
const startKeys = [...identityKeys, 'skillId', 'version', 'bodyDigest', 'reason', 'prerequisites', 'steps', 'deviations'];
const finishKeys = [...identityKeys, 'outcome', 'deviations', 'scores', 'evidence', 'comparison'];
const correctionKeys = [...identityKeys, 'correctionId', 'target', 'reason', 'outcome', 'deviations', 'scores', 'evidence', 'comparison'];

const kind = Symbol.for('TypeBox.Kind');
const stringSchema = { [kind]: 'String', type: 'string', minLength: 1, maxLength: 12000 };
const identifierSchema = { ...stringSchema, maxLength: 240, pattern: '^[a-zA-Z0-9_.:/-]+$' };
const stringsSchema = { [kind]: 'Array', type: 'array', maxItems: 100, items: stringSchema };
const objectSchema = properties => ({ [kind]: 'Object', type: 'object', additionalProperties: false, properties });
const scoreSchema = { [kind]: 'Union', anyOf: [0, 1, 2].map(value => ({ [kind]: 'Literal', type: 'integer', const: value })).concat({ [kind]: 'Null', type: 'null' }) };
const scoresSchema = { ...objectSchema(Object.fromEntries(dimensions.map(key => [key, scoreSchema]))), required: dimensions };
const evidenceSchema = { ...objectSchema(Object.fromEntries(dimensions.map(key => [key, stringsSchema]))), required: dimensions };
const outcomeSchema = { ...objectSchema({ status: { [kind]: 'Union', anyOf: ['completed', 'failed', 'unknown', 'cancelled'].map(value => ({ [kind]: 'Literal', type: 'string', const: value })) }, summary: stringSchema, evidence: stringsSchema }), required: ['status', 'summary', 'evidence'] };
const identities = { invocationId: identifierSchema, taskRef: identifierSchema };
const referenceSchema = { ...objectSchema({ kind: { [kind]: 'Union', anyOf: ['host_event', 'flow', 'skill'].map(value => ({ [kind]: 'Literal', type: 'string', const: value })) }, recordId: identifierSchema, seq: { ...stringSchema, pattern: '^[1-9][0-9]*$' }, digest: { ...stringSchema, pattern: '^[a-f0-9]{64}$', maxLength: 64 } }), required: ['kind', 'recordId', 'seq', 'digest'] };
const observedNumberSchema = { [kind]: 'Union', anyOf: [{ [kind]: 'Number', type: 'number' }, { [kind]: 'Null', type: 'null' }] };
const comparisonSchema = { ...objectSchema({ baseline: referenceSchema, with_skill: referenceSchema, metric: { ...objectSchema({ name: stringSchema, unit: stringSchema, baseline: observedNumberSchema, with_skill: observedNumberSchema, limitations: stringsSchema }), required: ['name', 'unit', 'baseline', 'with_skill', 'limitations'] } }), required: ['baseline', 'with_skill', 'metric'] };
export const skillStartSchema = { ...objectSchema({ ...identities, skillId: identifierSchema, version: identifierSchema, bodyDigest: { ...stringSchema, pattern: '^[a-f0-9]{64}$', maxLength: 64 }, reason: stringSchema, prerequisites: stringsSchema, steps: stringsSchema, deviations: stringsSchema }), required: startKeys };
export const skillFinishSchema = { ...objectSchema({ ...identities, outcome: outcomeSchema, deviations: stringsSchema, scores: scoresSchema, evidence: evidenceSchema, comparison: comparisonSchema }), required: [...identityKeys, 'outcome', 'deviations'] };
export const skillCorrectionSchema = { ...objectSchema({ ...identities, correctionId: identifierSchema, target: { ...objectSchema({ seq: { ...stringSchema, pattern: '^[1-9][0-9]*$' }, digest: { ...stringSchema, pattern: '^[a-f0-9]{64}$', maxLength: 64 } }), required: ['seq', 'digest'] }, reason: stringSchema, outcome: outcomeSchema, deviations: stringsSchema, scores: scoresSchema, evidence: evidenceSchema, comparison: comparisonSchema }), required: [...identityKeys, 'correctionId', 'target', 'reason', 'outcome', 'deviations'] };

/** Explicit declarations establish use. Reading a file or counting tools never does. */
export function createSkillObserver({ methods, select, save, history, read, guard = async () => {} } = {}) {
  if (!Array.isArray(methods) || !methods.length || typeof select !== 'function' || typeof save !== 'function' || typeof history !== 'function' || typeof read !== 'function' || typeof guard !== 'function') throw new TypeError('skill observer requires methods and trusted lifecycle adapters');
  const registered = new Map(), active = new Map(), queues = new Map();
  let closed = false;
  const open = () => { if (closed) throw new Error('skill observer disposed'); };
  for (const method of methods) {
    exactKeys(method, ['skillId', 'version', 'bodyDigest', 'body', 'sourceRef']);
    if (!id(method.skillId) || !id(method.version) || !text(method.body, 64000) || !/^[a-f0-9]{64}$/.test(method.bodyDigest ?? '') || hash(method.body) !== method.bodyDigest || !text(method.sourceRef, 240)) throw new TypeError('exact skill ID, version, SHA-256 body and source reference required');
    const key = canonical([method.skillId, method.version]);
    if (registered.has(key)) throw new TypeError('duplicate skill method registration');
    registered.set(key, structuredClone(method));
  }
  async function scoped(context, input) {
    open();
    if (!id(input?.invocationId) || !id(input?.taskRef) || !text(context?.session?.key, 240) || !text(context.session.lane ?? 'main', 240) || context.signal?.aborted) throw new TypeError('trusted active skill session and explicit invocation/task identity required');
    const project = await select(context);
    open();
    if (!text(project, 80)) throw new Error('session has no lifecycle project binding');
    const identity = [project, context.session.key, context.session.lane ?? 'main', input.taskRef, input.invocationId];
    return { project, identity, key: canonical(identity), laneKey: canonical(identity.slice(0, 3)), recordId: 'skill-use-' + hash(canonical(identity)), sessionKey: context.session.key, lane: context.session.lane ?? 'main' };
  }
  async function serial(scope, work) {
    const previous = queues.get(scope.laneKey) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => { open(); return work(); });
    queues.set(scope.laneKey, next);
    try { return await next; } finally { if (queues.get(scope.laneKey) === next) queues.delete(scope.laneKey); }
  }
  async function latest(scope) {
    const result = await history(scope.project, { kind: 'skill', recordId: scope.recordId, limit: 1 });
    const record = result.records[0] ?? null;
    if (record && (record.scope.kind !== 'session' || record.scope.conversationRef !== lifecycleConversationRef(scope.project, scope.sessionKey) || record.data.sessionKey !== scope.sessionKey || record.data.lane !== scope.lane || record.data.taskRef !== scope.identity[3] || record.data.invocationId !== scope.identity[4])) throw new TypeError('skill invocation history scope mismatch');
    return record;
  }
  function event(scope, data, suffix, relations) {
    open();
    validateLifecycleRecordData('skill', data);
    return { eventId: 'skill-' + hash(scope.key + ':' + suffix), recordId: scope.recordId, kind: 'skill', scope: { kind: 'session', sessionKey: scope.sessionKey }, source: { ref: 'host-skill:' + hash(scope.key) + ':' + suffix }, data, ...(relations ? { relations } : {}) };
  }
  function base(scope, input, method) {
    return { skillId: method.skillId, version: method.version, bodyDigest: method.bodyDigest, method, requestId: input.taskRef, taskRef: input.taskRef, invocationId: input.invocationId, stage: 'skill_use', sessionKey: scope.sessionKey, lane: scope.lane, reason: input.reason, prerequisites: input.prerequisites, steps: input.steps, deviations: input.deviations, scores: emptyScores(), evidence: emptyEvidence(), provenance: 'explicit_skill_use' };
  }
  function outcome(input) {
    exactKeys(input.outcome, ['status', 'summary', 'evidence']);
    if (!['completed', 'failed', 'unknown', 'cancelled'].includes(input.outcome.status) || !text(input.outcome.summary) || !list(input.outcome.evidence) || !list(input.deviations)) throw new TypeError('explicit skill outcome and evidence required');
    return { outcome: structuredClone(input.outcome), deviations: structuredClone(input.deviations), scores: input.scores === undefined ? emptyScores() : structuredClone(input.scores), evidence: input.evidence === undefined ? emptyEvidence() : structuredClone(input.evidence) };
  }
  async function comparison(value, scope) {
    if (value === undefined) return {};
    exactKeys(value, ['baseline', 'with_skill', 'metric']);
    exactKeys(value.metric, ['name', 'unit', 'baseline', 'with_skill', 'limitations']);
    if (!text(value.metric.name, 240) || !text(value.metric.unit, 240) || !list(value.metric.limitations) || !['baseline', 'with_skill'].every(key => value.metric[key] === null || (typeof value.metric[key] === 'number' && Number.isFinite(value.metric[key])))) throw new TypeError('comparison requires explicit metric, unit, nullable observations and limitations');
    for (const name of ['baseline', 'with_skill']) {
      const ref = value[name];
      exactKeys(ref, ['kind', 'recordId', 'seq', 'digest']);
      if (!['host_event', 'flow', 'skill'].includes(ref.kind) || !id(ref.recordId) || !/^[1-9][0-9]*$/.test(ref.seq ?? '') || !/^[a-f0-9]{64}$/.test(ref.digest ?? '')) throw new TypeError('comparison requires exact lifecycle evidence references');
      const record = (await history(scope.project, { kind: ref.kind, recordId: ref.recordId, beforeSeq: String(BigInt(ref.seq) + 1n), limit: 1 })).records[0];
      if (!record || record.seq !== ref.seq || record.digest !== ref.digest || (record.scope.kind !== 'project' && (record.scope.kind !== 'session' || record.scope.conversationRef !== lifecycleConversationRef(scope.project, scope.sessionKey)))) throw new TypeError('comparison evidence missing, changed or outside this lifecycle scope');
    }
    if (canonical(value.baseline) === canonical(value.with_skill)) throw new TypeError('comparison baseline and skill evidence must be distinct');
    return { comparison: structuredClone(value) };
  }
  return {
    async start(input, context) {
      exactKeys(input, startKeys);
      if (!text(input.reason) || ![input.prerequisites, input.steps, input.deviations].every(list) || !input.steps.length) throw new TypeError('skill reason, prerequisites, steps and deviations required');
      const method = registered.get(canonical([input.skillId, input.version]));
      if (!method || method.bodyDigest !== input.bodyDigest) throw new TypeError('skill method is not registered at this exact version and body digest');
      const scope = await scoped(context, input);
      return serial(scope, async () => {
        await guard(scope.project, context);
        if ([...active.values()].some(entry => entry.scope.key !== scope.key && entry.scope.sessionKey === scope.sessionKey && entry.scope.lane === scope.lane)) throw new TypeError('finish the current skill use before starting an overlapping use in the same session lane');
        const view = await read(scope.project, context);
        if (view.gaps.some(gap => gap.kind === 'skill' && gap.status === 'partial')) throw new Error('complete skill invocation projection required before starting a use');
        if (view.skills.some(record => record.recordId !== scope.recordId && record.data.provenance === 'explicit_skill_use' && record.data.sessionKey === scope.sessionKey && record.data.lane === scope.lane && record.data.status === 'running')) throw new TypeError('an earlier persistent skill use must be explicitly resumed or finished before starting another');
        const data = { ...base(scope, structuredClone(input), method), observationType: 'start', status: 'running', outcome: null };
        const current = await latest(scope);
        if (current && current.data.startDigest !== hash(canonical(data))) throw new TypeError('skill invocation identity conflict');
        const saved = await save(scope.project, event(scope, { ...data, startDigest: hash(canonical(data)) }, 'start'), context);
        if (!current || current.data.status === 'running') active.set(scope.key, { scope, base: { ...data, startDigest: hash(canonical(data)) }, tools: active.get(scope.key)?.tools ?? new Map() });
        return saved;
      });
    },
    async finish(input, context) {
      exactKeys(input, finishKeys);
      const result = outcome(input), scope = await scoped(context, input);
      return serial(scope, async () => {
        await guard(scope.project, context);
        const current = await latest(scope);
        if (!current) throw new TypeError('explicit skill invocation must start before finish');
        const data = { ...current.data, ...result, ...await comparison(input.comparison, scope), observationType: 'finish', status: result.outcome.status };
        delete data.toolObservation; delete data.correction;
        validateLifecycleRecordData('skill', data);
        active.delete(scope.key);
        const saved = await save(scope.project, event(scope, data, 'finish'), context);
        return saved;
      });
    },
    async correct(input, context) {
      exactKeys(input, correctionKeys);
      if (!id(input.correctionId) || !text(input.reason)) throw new TypeError('explicit skill correction identity and reason required');
      exactKeys(input.target, ['seq', 'digest']);
      if (!/^[1-9][0-9]*$/.test(input.target.seq ?? '') || !/^[a-f0-9]{64}$/.test(input.target.digest ?? '')) throw new TypeError('exact skill correction target required');
      const result = outcome(input), scope = await scoped(context, input);
      return serial(scope, async () => {
        await guard(scope.project, context);
        const current = await latest(scope);
        if (!current) throw new TypeError('skill correction target missing');
        const target = (await history(scope.project, { kind: 'skill', recordId: scope.recordId, beforeSeq: String(BigInt(input.target.seq) + 1n), limit: 1 })).records[0];
        if (!target || target.seq !== input.target.seq || target.digest !== input.target.digest) throw new TypeError('skill correction target mismatch');
        const data = { ...target.data, ...result, ...await comparison(input.comparison, scope), observationType: 'correction', status: result.outcome.status, correction: { correctionId: input.correctionId, reason: input.reason, target: input.target } };
        delete data.toolObservation;
        const relation = { type: 'corrects', kind: 'skill', recordId: scope.recordId, ...input.target };
        validateLifecycleRecordData('skill', data);
        active.delete(scope.key);
        const saved = await save(scope.project, event(scope, data, 'correction-' + input.correctionId, [relation]), context);
        return saved;
      });
    },
    async observeToolCall(payload, context) {
      open();
      if (['kernel_record_lifecycle', 'kernel_record_lifecycle_batch', 'kernel_skill_start', 'kernel_skill_finish', 'kernel_skill_correct'].includes(payload?.name)) return;
      const matches = [...active.values()].filter(entry => entry.scope.sessionKey === context?.session?.key && entry.scope.lane === (context.session.lane ?? 'main'));
      if (!matches.length) return;
      const toolUseId = payload?.toolUseId ?? context.session.toolUseId;
      // A host without a trusted call identity cannot attribute a later result.
      if (!id(toolUseId) || !text(payload?.name, 240)) return;
      for (const entry of matches) {
        const scope = await scoped(context, { invocationId: entry.scope.identity[4], taskRef: entry.scope.identity[3] });
        if (scope.key !== entry.scope.key) continue;
        await serial(scope, async () => {
          if (!active.has(scope.key)) return;
          const previous = entry.tools.get(toolUseId);
          if (previous && previous !== payload.name) throw new TypeError('skill tool call identity conflict');
          entry.tools.set(toolUseId, payload.name);
        });
      }
    },
    async observeToolResult(payload, context) {
      open();
      const matches = [...active.values()].filter(entry => entry.scope.sessionKey === context?.session?.key && entry.scope.lane === (context.session.lane ?? 'main'));
      if (!matches.length) return [];
      if (!id(payload?.toolUseId) || !text(payload.name, 240)) throw new TypeError('trusted skill tool result identity required');
      validateLifecycleRecordData('host_event', { event: 'skill_tool_result', payload });
      const immutable = structuredClone(payload), receipts = [];
      for (const entry of matches) {
        if (!entry.tools.has(immutable.toolUseId)) continue;
        if (entry.tools.get(immutable.toolUseId) !== immutable.name) throw new TypeError('skill tool result name does not match admitted invocation');
        const scope = await scoped(context, { invocationId: entry.scope.identity[4], taskRef: entry.scope.identity[3] });
        if (scope.key !== entry.scope.key) continue;
        receipts.push(await serial(scope, async () => {
          if (!active.has(scope.key)) return null;
          const data = { ...entry.base, observationType: 'tool_result', toolObservation: { toolUseId: immutable.toolUseId, name: immutable.name, status: immutable.result?.isError === true ? 'tool_error' : immutable.result === undefined ? 'unknown' : 'returned', payload: immutable } };
          return save(scope.project, event(scope, data, 'tool-' + hash(immutable.toolUseId)), context);
        }));
      }
      return receipts.filter(Boolean);
    },
    activeUses(context) { return [...active.values()].filter(entry => entry.scope.sessionKey === context?.session?.key && entry.scope.lane === (context.session.lane ?? 'main')).map(entry => ({ invocationId: entry.scope.identity[4], taskRef: entry.scope.identity[3], recordId: entry.scope.recordId })); },
    clearSession(context) { for (const [key, entry] of active) if (entry.scope.sessionKey === context?.session?.key && entry.scope.lane === (context.session.lane ?? 'main')) active.delete(key); },
    close() { closed = true; active.clear(); },
  };
}
