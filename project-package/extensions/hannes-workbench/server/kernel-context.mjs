// Trusted deployment adapter for the additive Kernel v2 context renderer.
// Task/ref resolution remains a Host responsibility; browser/model input is
// never used to construct the renderer payload or select a connection.

import { createHash } from 'node:crypto';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const decimal = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : object(value) ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value);
const hash = value => createHash('sha256').update(String(value)).digest('hex');

function assertProjectRef(ref, projectId, label) {
  if (!object(ref) || ref.project_id !== projectId) throw new Error(`${label} must belong to the configured project`);
}

function assertRenderPayload(payload, projectId) {
  if (!object(payload)) throw new TypeError('trusted context renderer returned an object payload');
  assertProjectRef(payload.task_ref, projectId, 'task_ref');
  if (payload.attempt_ref !== undefined && payload.attempt_ref !== null) assertProjectRef(payload.attempt_ref, projectId, 'attempt_ref');
  if (payload.mandatory_refs !== undefined) {
    if (!Array.isArray(payload.mandatory_refs)) throw new TypeError('mandatory_refs must be an array');
    payload.mandatory_refs.forEach((ref, index) => assertProjectRef(ref, projectId, `mandatory_refs[${index}]`));
  }
  return payload;
}

function responseHead(response) {
  const freshness = response?.freshness;
  if (!object(freshness) || freshness.state !== 'fresh' || response.completeness !== 'complete' ||
      !Array.isArray(response.gaps) || response.gaps.length || !Array.isArray(response.required_missing) || response.required_missing.length ||
      !decimal(response.as_of_seq) || !decimal(freshness.store_head_seq)) return null;
  return { asOfSeq: response.as_of_seq, headSeq: freshness.store_head_seq };
}

export function formatKernelContext(data, expectedProjectId) {
  if (!object(data) || data.schema_version !== '2.0.0' || data.project_id !== expectedProjectId ||
      typeof data.renderer_version !== 'string' || typeof data.card !== 'string' || !data.card ||
      !decimal(data.as_of_seq) || !Number.isSafeInteger(data.token_budget) || !Number.isSafeInteger(data.card_tokens) ||
      data.card_tokens > data.token_budget || !/^[a-f0-9]{64}$/.test(data.basis_digest ?? '') ||
      !/^[a-f0-9]{64}$/.test(data.render_digest ?? '') || !object(data.freshness) ||
      !Array.isArray(data.freshness.stale_refs) || !Array.isArray(data.freshness.unknown_verification_ops) ||
      !Array.isArray(data.freshness.mandatory_missing) || data.freshness.mandatory_missing.length ||
      data.freshness.unrecorded_change !== false) throw new TypeError('invalid or incomplete Kernel context.render result');
  if (hash(canonical({ card: data.card, renderer_version: data.renderer_version })) !== data.render_digest) throw new TypeError('Kernel context.render digest mismatch');
  if (data.freshness.stale_refs.length && !data.card.includes('stale pin:')) throw new TypeError('Kernel context.render omitted stale-pin notice');
  if (data.freshness.unknown_verification_ops.length && !data.card.includes('unknown verification operations:')) throw new TypeError('Kernel context.render omitted unknown-operation notice');
  return [
    `[Kernel context.render v2] as_of_seq=${data.as_of_seq}`,
    `basis_digest=${data.basis_digest}`,
    `render_digest=${data.render_digest}`,
    data.card,
  ].join('\n');
}

export async function verifyKernelContextCurrent(connection, data, expectedProjectId) {
  if (!object(data) || data.project_id !== expectedProjectId || !decimal(data.as_of_seq) || typeof connection?.query !== 'function') return false;
  const response = await connection.query({ query: 'project.overview', payload: {} });
  const head = responseHead(response);
  return Boolean(head && head.asOfSeq === data.as_of_seq && head.headSeq === data.as_of_seq);
}

/**
 * Build the two callbacks consumed by createLifecycleWorkbenchPlugin.
 * `resolveConnection` and `resolveContextRequest` are trusted Host functions.
 */
export function createKernelContextCallbacks({ resolveConnection, resolveContextRequest } = {}) {
  if (typeof resolveConnection !== 'function' || typeof resolveContextRequest !== 'function') throw new TypeError('trusted Kernel connection and context resolver required');
  const connectionFor = async project => {
    const connection = await resolveConnection(project);
    if (!connection || typeof connection.contextRender !== 'function' || typeof connection.query !== 'function') throw new Error('Kernel connection lacks context and overview queries');
    return connection;
  };
  return {
    async renderContext({ project, session, position, signal }) {
      signal?.throwIfAborted?.();
      const payload = assertRenderPayload(await resolveContextRequest({ project, session, position, signal }), project.projectId);
      const result = await (await connectionFor(project)).contextRender(payload);
      signal?.throwIfAborted?.();
      if (!object(result?.data)) throw new Error('Kernel context.render returned no data');
      return result.data;
    },
    async verifyContextCurrent({ project, signal, data }) {
      signal?.throwIfAborted?.();
      const current = await verifyKernelContextCurrent(await connectionFor(project), data, project.projectId);
      signal?.throwIfAborted?.();
      return current;
    },
  };
}
