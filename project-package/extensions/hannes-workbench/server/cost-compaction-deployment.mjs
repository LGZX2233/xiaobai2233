import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lifecycleConversationRef } from './lifecycle.mjs';
import { lifecycleSnapshot } from './record-context.mjs';
import { createCostAwareCompactionController } from './cost-aware-compaction.mjs';
import { installDshCostCompaction } from './dsh-cost-compaction.mjs';

async function readJson(path, expectedDigest) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new TypeError('absolute pricing snapshot path required');
  const bytes = await readFile(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedDigest !== undefined && expectedDigest !== sha256) throw new Error('pricing snapshot digest mismatch');
  return { value: JSON.parse(bytes.toString('utf8')), sha256 };
}

/** Load an explicitly deployed offline snapshot; never fetch or update prices. */
export async function loadModelPricingSnapshot({ catalogPath, cacheRulesPath, catalogSha256, cacheRulesSha256 } = {}) {
  const [catalog, rules] = await Promise.all([readJson(catalogPath, catalogSha256), readJson(cacheRulesPath, cacheRulesSha256)]);
  if (!Array.isArray(catalog.value.entries) || !Array.isArray(rules.value.rules)) throw new TypeError('invalid model pricing snapshot');
  return { catalog: catalog.value, cacheRules: rules.value, digests: { catalog: catalog.sha256, cacheRules: rules.sha256 } };
}

/** DSH deployment entry: trusted project map + lifecycle reader + cost policy. */
export async function installDshRecordCompaction(ctx, options = {}) {
  // No SDK, files, records, validation or listeners are touched while disabled.
  if (options.enabled !== true) return { status: 'disabled', enabled: false, async dispose() {} };
  const { projects, lifecycleStore, resolveScope, verifyRecordCoverage, resolveForecast,
    measureRequest, policy, onDecision, onOutcome, pricing } = options;
  if (!Array.isArray(projects) || typeof lifecycleStore?.read !== 'function' || typeof resolveScope !== 'function') {
    throw new TypeError('trusted project whitelist, lifecycle store and scope resolver required');
  }
  const directory = new Map();
  for (const project of projects) {
    if (!project || typeof project.key !== 'string' || !project.key || typeof project.projectId !== 'string' || !project.projectId || directory.has(project.key)) throw new TypeError('invalid compaction project whitelist');
    directory.set(project.key, { ...project });
  }
  const loaded = pricing?.catalog && pricing?.cacheRules ? structuredClone(pricing) : await loadModelPricingSnapshot(pricing);
  const readSnapshot = async context => {
    context.signal?.throwIfAborted();
    const scope = await resolveScope(context);
    context.signal?.throwIfAborted();
    const project = directory.get(scope?.projectKey);
    if (!project || scope.projectId !== project.projectId || typeof scope.sessionKey !== 'string' || !scope.sessionKey) throw new Error('compaction scope is not in the trusted project map');
    const view = await lifecycleStore.read(project.key, { scope: 'all' });
    if (project.storeId !== undefined && view.storeId !== project.storeId) throw new Error('compaction lifecycle store identity mismatch');
    return lifecycleSnapshot(view, { sessionKey: scope.sessionKey, projectId: project.projectId,
      conversationRef: lifecycleConversationRef(project.key, scope.sessionKey) });
  };
  const controller = createCostAwareCompactionController({ enabled: true, catalog: loaded.catalog,
    cacheRules: loaded.cacheRules, readSnapshot, verifyRecordCoverage, resolveForecast, measureRequest, policy, onDecision });
  const installation = await installDshCostCompaction(ctx, { ...options,
    evaluateCompaction: controller.evaluateCompaction,
    onOutcome: async outcome => {
      controller.recordOutcome(outcome);
      await onOutcome?.(outcome);
    } });
  return { ...installation, enabled: true, pricingDigests: loaded.digests ?? null };
}
