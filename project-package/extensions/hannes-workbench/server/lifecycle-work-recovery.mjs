import { createKernelWorkCorrectionReader } from './work-correction-kernel.mjs';

const SOURCE_PAGE = 100;
const MAX_SCANNED_SOURCES = 1000;
const MAX_CONTEXT_INPUTS = 20;
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const sourceSeq = value => Number.isSafeInteger(value) && value >= 1;

/** Only deployment code can supply bindings, grants and revision/command checks. */
export function createWorkRecovery(policy, readSharedInputs) {
  if (policy === undefined) return null;
  if (!policy || ['resolve', 'requiresBasis'].some(name => typeof policy[name] !== 'function') ||
      typeof readSharedInputs !== 'function') throw new TypeError('trusted work recovery binding, source reader and basis checks required');
  const readKernel = policy.kernel === undefined ? null : createKernelWorkCorrectionReader(policy.kernel);
  if (readKernel ? policy.isResolved !== undefined : typeof policy.isResolved !== 'function') {
    throw new TypeError('configure one trusted work correction resolution source');
  }
  const isResolved = readKernel ? async input => Boolean(await readKernel(input)) : policy.isResolved.bind(policy);

  async function binding(project, invocation) {
    const value = await policy.resolve({ project, invocation });
    invocation.signal?.throwIfAborted();
    if (value === null) return null;
    const modules = value?.affectedModules;
    const correctionRange = value?.revisionFromSeq !== undefined || value?.revisionThroughSeq !== undefined;
    if (!value || !id(value.workId) || !sourceSeq(value.captureFromSeq) || typeof value.canReadSharedInputs !== 'boolean' ||
        (value.shareThroughSeq !== undefined && (!sourceSeq(value.shareThroughSeq) || value.shareThroughSeq < value.captureFromSeq)) ||
        (correctionRange && (!sourceSeq(value.revisionFromSeq) || !sourceSeq(value.revisionThroughSeq) ||
          value.revisionFromSeq < value.captureFromSeq || value.revisionThroughSeq < value.revisionFromSeq ||
          value.shareThroughSeq === undefined || value.revisionThroughSeq > value.shareThroughSeq)) ||
        (modules !== undefined && (!Array.isArray(modules) || !modules.length || modules.length > 100 ||
          !modules.every(id) || new Set(modules).size !== modules.length))) {
      throw new TypeError('invalid trusted work recovery scope');
    }
    return {
      workId: value.workId, captureFromSeq: value.captureFromSeq, canReadSharedInputs: value.canReadSharedInputs,
      ...(value.shareThroughSeq === undefined ? {} : { shareThroughSeq: value.shareThroughSeq }),
      ...(correctionRange ? { revisionFromSeq: value.revisionFromSeq, revisionThroughSeq: value.revisionThroughSeq } : {}),
      ...(modules === undefined ? {} : { affectedModules: [...modules] }),
    };
  }

  async function pending(project, invocation, scope, { limit = MAX_CONTEXT_INPUTS } = {}) {
    const inputs = [];
    const verificationUnavailable = new Set();
    const result = hasMore => ({ inputs, hasMore, verificationUnavailable });
    let before;
    for (let checked = 0; checked < MAX_SCANNED_SOURCES; checked += SOURCE_PAGE) {
      const page = readSharedInputs(project.key, scope.workId, { before, limit: SOURCE_PAGE, correctionsOnly: true });
      for (const input of page) {
        const { sessionKey, seq, workId, sharedWithWork, requiresRevision } = input.data;
        if (workId !== scope.workId || sharedWithWork !== true ||
            input.source.ref !== `host-session:${sessionKey}:${seq}`) {
          throw new Error('invalid persisted work correction source');
        }
        if (requiresRevision !== true) continue;
        let resolved;
        try {
          resolved = await isResolved({ project, invocation, workId: scope.workId, input });
          if (typeof resolved !== 'boolean') throw new Error('trusted work correction resolution is unknown');
        } catch (error) {
          if (limit === 0) throw error;
          resolved = false;
          verificationUnavailable.add(input.recordId);
        }
        invocation.signal?.throwIfAborted();
        if (!resolved) {
          if (inputs.length >= limit) return result(true);
          inputs.push(input);
        }
      }
      if (page.length < SOURCE_PAGE) return result(false);
      before = page.at(-1).seq;
    }
    if (!readSharedInputs(project.key, scope.workId, { before, limit: 1, correctionsOnly: true }).length) return result(false);
    throw new Error('trusted work correction resolution exceeds the bounded search');
  }

  async function toolDependsOnWork(project, invocation, tool, scope) {
    const result = await policy.requiresBasis({ project, invocation, tool, workId: scope.workId });
    invocation.signal?.throwIfAborted();
    if (typeof result !== 'boolean') throw new Error('trusted work correction dependency is unknown');
    return result;
  }

  return { binding, pending, toolDependsOnWork, sourceForInput: readKernel?.sourceForInput };
}

