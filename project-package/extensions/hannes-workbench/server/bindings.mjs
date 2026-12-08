// Host-owned cache. Never expose bind/update to model tools or browser query services.
export function createBindingStore({ maxAgeMs = 400, now = Date.now } = {}) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) throw new TypeError('positive finite policy lifetime required');
  const bindings = new Map();
  return {
    bind(sessionKey, policy) {
      if (typeof sessionKey !== 'string' || !sessionKey || !policy?.projectId || !policy.taskRef || !policy.asOfSeq) throw new TypeError('trusted session and exact policy required');
      if (policy.taskRef.project_id !== policy.projectId) throw new TypeError('project binding mismatch');
      if (policy.taskRef.object_type !== 'task' || !policy.taskRef.object_id || !policy.taskRef.revision_id || !/^(0|[1-9][0-9]*)$/.test(policy.asOfSeq)) throw new TypeError('exact task reference and watermark required');
      bindings.set(sessionKey, { policy: structuredClone(policy), at: now() });
    },
    resolve(sessionKey) {
      const binding = bindings.get(sessionKey);
      if (!binding) return null;
      return { ...structuredClone(binding.policy), stale: binding.policy.stale === true || now() - binding.at > maxAgeMs };
    },
    unbind(sessionKey) { bindings.delete(sessionKey); },
    clear() { bindings.clear(); },
  };
}
