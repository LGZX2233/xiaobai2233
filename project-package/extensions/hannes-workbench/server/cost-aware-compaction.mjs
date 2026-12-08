import { compareContextCosts } from './model-pricing.mjs';
import { renderRecordSummary } from './record-context.mjs';
import { createHash } from 'node:crypto';

const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const tokens = value => Number.isSafeInteger(value) && value >= 0;
const unknown = reason => ({ status: 'unknown', choice: 'unknown', reason });
const cancelled = context => context.signal?.throwIfAborted();
const INPUTS = ['inputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'cacheWrite30mTokens', 'cacheWrite12hTokens', 'cacheCreateTokens'];

function inputTotal(request) {
  if (!request || Object.hasOwn(request, 'cost')) return null;
  const usage = request.usage ?? request;
  if (!INPUTS.every(key => usage[key] === undefined || tokens(usage[key]))) return null;
  return INPUTS.reduce((sum, key) => sum + (usage[key] ?? 0), 0);
}

/** Explicit conditional forecast, including the first cold rebuilt request. */
export function buildContextCostForecast({ selection, measurement, outputTokens,
  cacheProfile, storageTokenHours, remainingRequests = 15, ...extras } = {}) {
  const { keepInputTokens, rebuildInputTokens } = measurement ?? {};
  if (!tokens(keepInputTokens) || !tokens(rebuildInputTokens)) throw new TypeError('complete request measurements required');
  if (!selection || Object.hasOwn(selection, 'totalInputTokens')) throw new TypeError('base price selection must omit request-specific totalInputTokens');
  const outputs = typeof outputTokens === 'number' ? { keep: outputTokens, first: outputTokens, repeat: outputTokens } : outputTokens;
  if (!outputs || !['keep', 'first', 'repeat'].every(key => tokens(outputs[key]))) throw new TypeError('explicit output prediction required');
  if (!storageTokenHours || !['keep', 'first', 'repeat'].every(key => finite(storageTokenHours[key]))) throw new TypeError('explicit token-hour storage predictions required (zero for no storage)');
  const profile = cacheProfile;
  if (!profile || !INPUTS.includes(profile.keepCategory) || !INPUTS.includes(profile.firstCategory) ||
      !INPUTS.includes(profile.repeatCategory) || profile.firstCategory === 'cacheReadTokens' ||
      !tokens(profile.uncachedTokens)) throw new TypeError('explicit cache profile with cold first request required');
  const usage = (count, category, phase) => {
    if (profile.uncachedTokens > count) throw new TypeError('uncached overhead exceeds complete input');
    const result = { inputTokens: profile.uncachedTokens, outputTokens: outputs[phase],
      cacheStorageTokenHours: storageTokenHours[phase], totalInputTokens: count };
    result[category] = (result[category] ?? 0) + count - profile.uncachedTokens;
    return { usage: result };
  };
  return { ...extras, selection, remainingRequests,
    keep: usage(keepInputTokens, profile.keepCategory, 'keep'),
    rebuildFirst: usage(rebuildInputTokens, profile.firstCategory, 'first'),
    rebuildRepeat: usage(rebuildInputTokens, profile.repeatCategory, 'repeat') };
}

/** Offline decision policy. Disabled means no record, meter, forecast or observer work. */
export function createCostAwareCompactionController({ enabled = false, catalog, cacheRules,
  readSnapshot, verifyRecordCoverage, resolveForecast, measureRequest, policy = {}, onDecision } = {}) {
  const active = enabled === true;
  if (active && [readSnapshot, verifyRecordCoverage, resolveForecast].some(fn => typeof fn !== 'function')) {
    throw new TypeError('trusted snapshot, coverage and forecast callbacks required');
  }
  const successful = new Map();
  const publish = async decision => {
    if (typeof onDecision === 'function') {
      const { summary, verifyBeforeCommit, ...observation } = decision;
      try { await onDecision(observation); } catch { /* Observation cannot authorize or block a replacement. */ }
    }
    return decision;
  };
  async function evaluateCompaction(context = {}) {
    if (!active) return { status: 'disabled', choice: 'keep', reason: 'disabled' };
    try {
      cancelled(context);
      const snapshot = await readSnapshot(context);
      cancelled(context);
      const rendered = renderRecordSummary(snapshot, { maxBytes: policy.maxSummaryBytes ?? 131072, maxRecords: policy.maxRecords ?? 1000 });
      if (rendered.status !== 'ready') return publish(unknown(rendered.reason));
      if (!snapshot.records.length) return publish(unknown('no_record_facts'));
      const sessionId = JSON.stringify([snapshot.projectId, snapshot.sessionKey]);
      const compactionKey = createHash('sha256').update(JSON.stringify([sessionId, rendered.basisDigest,
        context.selection?.seqs ?? null, context.selection?.messages ?? null, context.surface?.generation ?? null])).digest('hex');
      if (successful.has(compactionKey)) return publish({ status: 'skipped', choice: 'keep', reason: 'region_already_compacted', basisDigest: rendered.basisDigest });
      const covered = await verifyRecordCoverage({ ...context, snapshot, basisDigest: rendered.basisDigest, recordRefs: rendered.recordRefs });
      cancelled(context);
      if (covered !== true) return publish(unknown('record_coverage_unverified'));
      const measurement = await (measureRequest ? measureRequest({ ...context, summary: rendered.summary }) : context.measureReplacement?.(rendered.summary));
      cancelled(context);
      if (!measurement || measurement.includesSystemTools !== true || measurement.coversRetainedHistory !== true ||
          !tokens(measurement.keepInputTokens) || !tokens(measurement.rebuildInputTokens) || !measurement.measurement) {
        return publish(unknown('complete_request_measurement_required'));
      }
      if (measurement.rebuildInputTokens >= measurement.keepInputTokens) return publish({ status: 'skipped', choice: 'keep', reason: 'request_not_smaller', measurement });
      const forecast = await resolveForecast({ ...context, snapshot, summary: rendered.summary, measurement, policy });
      cancelled(context);
      if (!forecast || inputTotal(forecast.keep) !== measurement.keepInputTokens ||
          inputTotal(forecast.rebuildFirst) !== measurement.rebuildInputTokens ||
          ((forecast.remainingRequests ?? policy.remainingRequests ?? 15) > 1 && inputTotal(forecast.rebuildRepeat) !== measurement.rebuildInputTokens)) {
        return publish(unknown('forecast_input_does_not_match_complete_request'));
      }
      const first = forecast.rebuildFirst.usage ?? forecast.rebuildFirst;
      if ((first.cacheReadTokens ?? 0) !== 0) return publish(unknown('rebuilt_first_request_must_be_cold'));
      const requests = [forecast.keep, forecast.rebuildFirst,
        ...((forecast.remainingRequests ?? policy.remainingRequests ?? 15) > 1 ? [forecast.rebuildRepeat] : [])];
      if (requests.some(request => {
        const usage = request.usage ?? request;
        return !tokens(usage.outputTokens) || !finite(usage.cacheStorageTokenHours);
      })) return publish(unknown('explicit_output_and_storage_predictions_required'));
      const comparison = compareContextCosts({ ...forecast, catalog, cacheRules,
        remainingRequests: forecast.remainingRequests ?? policy.remainingRequests ?? 15,
        minSavingsRatio: forecast.minSavingsRatio ?? policy.minSavingsRatio ?? 0.1,
        minSavings: forecast.minSavings ?? policy.minSavings ?? 0,
        sunkCost: forecast.accumulatedCost?.cost ?? forecast.sunkCost ?? null });
      const threshold = policy.reviewAfterCost;
      if (threshold !== undefined) {
        if (!finite(threshold.cost) || typeof threshold.currency !== 'string' || !finite(forecast.accumulatedCost?.cost) ||
            forecast.accumulatedCost.currency !== threshold.currency || comparison.currency !== threshold.currency) {
          return publish(unknown('cumulative_cost_currency_or_value_unknown'));
        }
        if (forecast.accumulatedCost.cost < threshold.cost) return publish({ ...comparison, choice: 'keep', reason: 'below_cumulative_review_threshold', measurement });
      }
      if (comparison.choice !== 'rebuild') return publish({ ...comparison, measurement });
      const verifyBeforeCommit = async () => {
        cancelled(context);
        const current = await readSnapshot(context);
        cancelled(context);
        const check = renderRecordSummary(current, { maxBytes: policy.maxSummaryBytes ?? 131072, maxRecords: policy.maxRecords ?? 1000 });
        if (check.status !== 'ready' || check.basisDigest !== rendered.basisDigest) return false;
        const stillCovered = await verifyRecordCoverage({ ...context, snapshot: current, basisDigest: rendered.basisDigest, recordRefs: rendered.recordRefs });
        cancelled(context);
        return stillCovered === true;
      };
      if (!await verifyBeforeCommit()) return publish(unknown('record_basis_changed'));
      return publish({ ...comparison, summary: rendered.summary, basisDigest: rendered.basisDigest,
        recordRefs: rendered.recordRefs, measurement, sessionId, compactionKey, verifyBeforeCommit });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return publish(unknown(error instanceof Error ? error.message : String(error)));
    }
  }
  function recordOutcome(outcome) {
    if (outcome?.status === 'compacted' && outcome.decision?.compactionKey) {
      successful.set(outcome.decision.compactionKey, true);
      if (successful.size > 1000) successful.delete(successful.keys().next().value);
    }
  }
  return { enabled: active, evaluateCompaction, recordOutcome };
}
