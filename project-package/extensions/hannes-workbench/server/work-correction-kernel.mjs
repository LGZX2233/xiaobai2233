import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const purpose = 'verify a work correction against its confirmed requirement';
const execute = promisify(execFile);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const refFields = ['project_id', 'object_type', 'object_id', 'revision_id'];
const sameRef = (left, right) => left && right && refFields.every(field => left[field] === right[field]);
const workSourceType = 'project_work_source';
const sourceRef = (ref, project) => ref?.project_id === project.projectId && ref.object_type === workSourceType &&
  id(ref.object_id) && id(ref.revision_id);
const plainRef = ref => Object.fromEntries(refFields.map(key => [key, ref[key]]));

function matchesSource(body, workId, input) {
  const { sessionKey, seq, text } = input.data;
  return body.requiresRevision === true && body.workId === workId && body.sessionId === sessionKey && String(body.startSeq) === seq &&
    Number.isSafeInteger(body.endSeq) && body.endSeq >= body.startSeq && input.source.ref === `host-session:${sessionKey}:${seq}` &&
    body.sharedRequestDigest === createHash('sha256').update(text, 'utf8').digest('hex');
}

function checkedData(reply) {
  const asOf = reply?.as_of_seq;
  if (!/^(0|[1-9][0-9]*)$/.test(asOf ?? '') || reply.data?.as_of_seq !== asOf ||
      reply.freshness?.store_head_seq !== asOf || !Array.isArray(reply.required_missing) || reply.required_missing.length) {
    throw new Error('confirmed work correction basis is unavailable or stale');
  }
  return reply.data;
}

async function runCorrectionBridge({ python, configPath, cwd }, args, input, signal) {
  if (![python, configPath, cwd].every(value => typeof value === 'string' && isAbsolute(value))) {
    throw new TypeError('trusted work correction connection paths required');
  }
  const job = execute(python, ['-B', '-m', 'project_kernel.interfaces.headless.work_correction', '--config', configPath, ...args], {
    cwd, timeout: 10000, maxBuffer: 16000, windowsHide: true, encoding: 'utf8', signal,
    env: { ...process.env, PYTHONUTF8: '1' },
  });
  job.child.stdin.on('error', () => {});
  job.child.stdin.end(JSON.stringify(input));
  const result = JSON.parse((await job).stdout);
  if (result.code) throw new Error('work correction Store operation could not be verified');
  return result;
}

/** Use a deployment's real Kernel connection and its authorized work-to-requirement associations. */
export function createKernelWorkCorrectionReader({ resolveConnection, resolveRequirementIds, resolveSourceRefs, sourceProjector } = {}) {
  if (typeof resolveConnection !== 'function' || typeof resolveRequirementIds !== 'function') {
    throw new TypeError('trusted Kernel connection and work requirement associations required');
  }
  if (resolveSourceRefs !== undefined && typeof resolveSourceRefs !== 'function') throw new TypeError('trusted work source resolver required');
  if (sourceProjector !== undefined && typeof sourceProjector !== 'function') throw new TypeError('trusted work source projector required');
  async function connect(project, invocation) {
    const connection = await resolveConnection(project, invocation);
    if (!connection || typeof connection.query !== 'function' || !project.storeId || connection.config?.projectId !== project.projectId ||
        connection.config.storeId !== project.storeId) throw new Error('work correction connection does not match the project store');
    return connection;
  }
  async function body(connection, ref, digest) {
    const page = checkedData(await connection.query({ query: 'records.get', payload: { purpose, object_ref: plainRef(ref) } }));
    const entry = page.bodies?.find(row => sameRef(row.ref, ref));
    if (!entry?.body || (digest !== undefined && entry.digest !== digest)) throw new Error('work correction exact project revision is unavailable');
    return entry.body;
  }
  async function findSource(connection, refs, project, workId, input) {
    for (const ref of refs) {
      if (sourceRef(ref, project) && matchesSource(await body(connection, ref, ref.digest), workId, input)) return plainRef(ref);
    }
    return null;
  }
  async function readWorkCorrection({ project, invocation, workId, input }) {
    const ids = await resolveRequirementIds({ project, invocation, workId });
    if (!Array.isArray(ids) || ids.length > 20 || !ids.every(id) || new Set(ids).size !== ids.length) {
      throw new Error('trusted work requirement associations are unavailable');
    }
    if (!ids.length) return null;
    const connection = await connect(project, invocation);
    const { sessionKey, seq, text } = input.data;
    const { python, hostConfig, cwd } = connection.config;
    const result = await runCorrectionBridge({ python, configPath: hostConfig, cwd }, ['--check'], {
      projectId: project.projectId, storeId: project.storeId, workId, requirementIds: ids,
      sessionId: sessionKey, sourceSeq: Number(seq), sourceDigest: createHash('sha256').update(text, 'utf8').digest('hex'),
    }, invocation.signal);
    const ref = result.requirementRef;
    if (ref !== null && (ref?.project_id !== project.projectId || ref.object_type !== 'requirement' ||
        !ids.includes(ref.object_id) || !id(ref.revision_id))) throw new Error('resolved requirement is outside the bound work');
    return ref;
  }
  readWorkCorrection.sourceForInput = async ({ project, invocation, workId, input }) => {
    if (!resolveSourceRefs && !sourceProjector) return null;
    const refs = resolveSourceRefs ? await resolveSourceRefs({ project, invocation, workId }) : [];
    if (!Array.isArray(refs) || refs.length > 100 || !refs.every(ref => sourceRef(ref, project))) throw new Error('trusted work source references are unavailable');
    const connection = await connect(project, invocation);
    const found = await findSource(connection, refs, project, workId, input);
    if (found || !sourceProjector) return found;
    const projected = await sourceProjector({ project, invocation, workId, input });
    if (!projected) return null;
    const verified = await findSource(connection, [projected], project, workId, input);
    if (!verified) throw new Error('projected source does not match the shared work input');
    return verified;
  };
  return readWorkCorrection;
}

/** Materialize a source after the recovery hook has authorized its current reader. */
export function createKernelWorkCorrectionSourceProjector({ python, configPath, cwd, resolveWorkRef } = {}) {
  if (![python, configPath, cwd].every(value => typeof value === 'string' && isAbsolute(value)) ||
      typeof resolveWorkRef !== 'function') throw new TypeError('trusted work source projector configuration and bound work resolver required');
  return async function projectSource({ project, invocation, workId, input }) {
    if (input.data.workId !== workId || input.data.sharedWithWork !== true) throw new Error('persisted shared work input required');
    const workRef = await resolveWorkRef({ project, invocation, workId });
    if (workRef === null) return null;
    if (workRef?.project_id !== project.projectId || workRef.object_id !== workId) throw new Error('trusted work source projector scope mismatch');
    const result = await runCorrectionBridge({ python, configPath, cwd }, [],
      { workRef, inputId: input.recordId, journalDigest: input.digest }, invocation.signal);
    if (!sourceRef(result.sourceRef, project)) throw new Error('shared work source projection was not verified');
    return result.sourceRef;
  };
}
