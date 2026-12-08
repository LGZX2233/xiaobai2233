// Offline public-price estimates. The host supplies the catalog and assumptions.
// inputTokens is UNCACHED input; API total input must first exclude cache usage.
const MILLION = 1_000_000;
const OWN = (object, key) => Object.hasOwn(object, key);
const INPUT_CATEGORIES = {
  inputTokens: 'input', cacheReadTokens: 'cache_read',
  cacheWrite5mTokens: 'cache_write_5m', cacheWrite1hTokens: 'cache_write_1h',
  cacheWrite30mTokens: 'cache_write_30m', cacheWrite12hTokens: 'cache_write_12h',
  cacheCreateTokens: 'cache_create',
};
const USAGE_CATEGORIES = {...INPUT_CATEGORIES, outputTokens: 'output',
  cacheStorageTokenHours: 'cache_storage_per_1m_token_hour'};
const unknown = (reason, details = {}) => ({status: 'unknown', reason, ...details});

function amount(value, name) {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value))) {
    throw new TypeError(`${name} must be a finite nonnegative number`);
  }
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) throw new TypeError(`${name} must be a finite nonnegative number`);
  return result;
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new TypeError('usage must be an object');
  for (const key of Object.keys(usage)) {
    if (!OWN(USAGE_CATEGORIES, key) && key !== 'totalInputTokens') throw new TypeError(`Unknown usage category: ${key}`);
  }
  const values = Object.fromEntries(Object.keys(USAGE_CATEGORIES).map(key =>
    [key, OWN(usage, key) ? amount(usage[key], key) : 0]));
  const totalInputTokens = Object.keys(INPUT_CATEGORIES).reduce((sum, key) => sum + values[key], 0);
  if (!Number.isFinite(totalInputTokens)) throw new TypeError('totalInputTokens is not finite');
  if (OWN(usage, 'totalInputTokens') && amount(usage.totalInputTokens, 'totalInputTokens') !== totalInputTokens) {
    throw new TypeError('totalInputTokens must equal the sum of mutually exclusive input categories');
  }
  return {...values, totalInputTokens};
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function dateAt(value, timezone = 'UTC') {
  if (validDate(value)) return {day: value, instant: null};
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  if (!validDate(value.slice(0, 10))) return null;
  const instant = new Date(value);
  if (!Number.isFinite(instant.valueOf())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(instant);
    const get = type => parts.find(part => part.type === type)?.value;
    return {day: `${get('year')}-${get('month')}-${get('day')}`, instant};
  } catch { return null; }
}

function dateMatches(entry, at, catalog) {
  const starts = [entry.valid_from, entry.effective_date].filter(value => value != null);
  if (starts.some(value => !validDate(value))) return null;
  const start = starts.length ? starts.sort().at(-1) : catalog.snapshot_date;
  const end = entry.valid_until;
  if ((start != null && !validDate(start)) || (end != null && !validDate(end))) return null;
  if (start == null) return null;
  return at.day >= start && (end == null || at.day <= end);
}

function intervalMatches(intervals, minutes) {
  if (!Array.isArray(intervals) || intervals.length === 0) return null;
  let matches = false;
  for (const interval of intervals) {
    const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(interval);
    if (!match) return null;
    const [, h1, m1, h2, m2] = match.map(Number);
    const start = h1 * 60 + m1, end = h2 * 60 + m2;
    if (h1 > 23 || m1 > 59 || h2 > 24 || m2 > 59 || end > 1440 || start >= end) return null;
    matches ||= minutes >= start && minutes < end;
  }
  return matches;
}

function timeMatches(entry, selection, at) {
  const band = entry.time_band;
  if (!band || (band.label === 'all_hours' && band.intervals?.length === 1 && band.intervals[0] === '00:00-24:00')) return true;
  if (!band.timezone || !at.instant) return null;
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {timeZone: band.timezone, weekday: 'long',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(at.instant);
  } catch { return null; }
  const get = type => parts.find(part => part.type === type)?.value;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  if (band.peak_intervals) {
    if (!Array.isArray(band.peak_weekdays)) return null;
    let holiday = false;
    if (band.exclude_chinese_public_holidays) {
      const evidence = selection.timeEvidence;
      const chineseDay = dateAt(selection.at, 'Asia/Shanghai')?.day;
      if (!evidence?.holidayCalendarVersion || evidence.holidayDate !== chineseDay ||
          typeof evidence.isChinesePublicHoliday !== 'boolean') return null;
      holiday = evidence.isChinesePublicHoliday;
    }
    const inInterval = intervalMatches(band.peak_intervals, minutes);
    if (inInterval == null) return null;
    const peak = band.peak_weekdays.includes(get('weekday')) && !holiday && inInterval;
    if (band.label === 'peak') return peak;
    if (band.label === 'off_peak') return !peak;
    return null;
  }
  return intervalMatches(band.intervals, minutes);
}

/** Exact provider/model/deployment price selection; does not establish capacity. */
export function selectModelPrice(catalog, selection) {
  if (!catalog || !Array.isArray(catalog.entries)) return unknown('invalid_catalog');
  if (!selection || !['provider', 'modelId', 'mode', 'region', 'at'].every(key => OWN(selection, key))) {
    return unknown('incomplete_price_identity');
  }
  if (!OWN(selection, 'totalInputTokens')) return unknown('missing_input_total');
  const at = dateAt(selection.at, selection.dateTimezone ?? catalog.timezone ?? 'UTC');
  if (!at) return unknown('invalid_price_date');
  const inputTokens = amount(selection.totalInputTokens, 'selection.totalInputTokens');
  const identity = catalog.entries.filter(entry => entry.provider === selection.provider &&
    entry.model_id === selection.modelId && entry.mode === selection.mode && entry.region === selection.region &&
    (entry.reasoning_mode == null || entry.reasoning_mode === selection.reasoningMode) &&
    (entry.deployment == null || entry.deployment === selection.deployment) &&
    (entry.api_family == null || entry.api_family === selection.apiFamily));
  if (!identity.length) return unknown('no_exact_price_identity');
  const matches = [], unresolved = [];
  for (const entry of identity) {
    const dates = dateMatches(entry, at, catalog);
    if (dates === false) continue;
    if (dates == null) { unresolved.push(`${entry.id}:unknown_validity`); continue; }
    if (entry.context_band_status === 'unresolved_boundary') {
      unresolved.push(`${entry.id}:unresolved_price_boundary`); continue;
    }
    const band = entry.context_band;
    if (!band || !['numeric_price_band', 'no_price_tier_published'].includes(entry.context_band_status)) {
      unresolved.push(`${entry.id}:unknown_price_band`); continue;
    }
    const min = band.input_tokens_min_exclusive, max = band.input_tokens_max_inclusive;
    if ((min != null && inputTokens <= amount(min, 'price band min')) ||
        (max != null && inputTokens > amount(max, 'price band max'))) continue;
    const time = timeMatches(entry, selection, at);
    if (time == null) { unresolved.push(`${entry.id}:unknown_time_band`); continue; }
    if (!time) continue;
    if (entry.unit !== 'per_1m_tokens' || !entry.currency) {
      unresolved.push(`${entry.id}:unknown_unit_or_currency`); continue;
    }
    matches.push(entry);
  }
  if (unresolved.length) return unknown('unresolved_price_conditions', {details: unresolved});
  if (matches.length !== 1) return unknown(matches.length ? 'ambiguous_price' : 'no_applicable_price');
  const entry = matches[0];
  return {status: 'selected', entry: structuredClone(entry), entryId: entry.id,
    currency: entry.currency, capacityUnverified: entry.max_context_tokens == null,
    capacityExceeded: entry.max_context_tokens != null && inputTokens > amount(entry.max_context_tokens, 'max_context_tokens')};
}

function qwenCacheRates(entry, selection, usage, cacheRules) {
  const cached = usage.cacheReadTokens + usage.cacheCreateTokens + usage.cacheWrite5mTokens +
    usage.cacheWrite1hTokens + usage.cacheWrite30mTokens + usage.cacheWrite12hTokens;
  if (!cached || entry.provider !== 'alibaba_model_studio') return {rates: {...entry.rates}};
  if (!['explicit_cache', 'implicit_cache'].includes(selection.cacheMode)) return unknown('qwen_cache_mode_required');
  if (usage.cacheWrite5mTokens || usage.cacheWrite1hTokens || usage.cacheWrite30mTokens || usage.cacheWrite12hTokens) {
    return unknown('qwen_use_cache_create_category');
  }
  const matching = (cacheRules?.rules ?? []).filter(rule => rule.provider === entry.provider &&
    rule.mode === selection.cacheMode && rule.region === entry.region &&
    rule.model_ids?.includes(entry.model_id) && rule.api_families?.includes(selection.apiFamily) &&
    !rule.excluded_api_families?.includes(selection.apiFamily) &&
    (selection.deployment == null || rule.deployment === selection.deployment) &&
    !OWN(rule.applicability_exclusions ?? {}, entry.model_id));
  if (matching.length !== 1) return unknown('no_exact_qwen_cache_rule');
  const rule = matching[0];
  if (cached < amount(rule.minimum_prefix_tokens, 'minimum_prefix_tokens')) return unknown('qwen_cache_prefix_too_short');
  const rates = {...entry.rates};
  if (rates.input == null) return unknown('qwen_base_input_unknown');
  if (selection.cacheMode === 'explicit_cache') {
    rates.cache_create = amount(rates.input, 'input') * amount(rule.cache_creation_rate_factor, 'cache_creation_rate_factor');
  } else if (usage.cacheCreateTokens) return unknown('implicit_cache_creation_is_ordinary_input');
  rates.cache_read = amount(rates.input, 'input') * amount(rule.cache_read_rate_factor, 'cache_read_rate_factor');
  return {rates, cacheRuleId: rule.id};
}

/** Usage categories are mutually exclusive; storage is token-hours, not tokens. */
export function priceModelUsage({catalog, cacheRules, selection, usage}) {
  const normalized = normalizeUsage(usage);
  if (selection && OWN(selection, 'totalInputTokens') &&
      amount(selection.totalInputTokens, 'selection.totalInputTokens') !== normalized.totalInputTokens) {
    throw new TypeError('selection.totalInputTokens does not match usage categories');
  }
  const selected = selectModelPrice(catalog, {...selection, totalInputTokens: normalized.totalInputTokens});
  if (selected.status === 'unknown') return selected;
  if (selected.capacityExceeded) return unknown('verified_capacity_exceeded', {entryId: selected.entryId});
  const resolved = qwenCacheRates(selected.entry, selection, normalized, cacheRules);
  if (resolved.status === 'unknown') return resolved;
  const breakdown = {};
  for (const [category, rateKey] of Object.entries(USAGE_CATEGORIES)) {
    const units = normalized[category];
    if (units === 0) { breakdown[category] = 0; continue; }
    if (selected.entry.rate_validity?.[rateKey]?.requires_revalidation) {
      return unknown('rate_requires_revalidation', {entryId: selected.entryId, category});
    }
    const rate = resolved.rates[rateKey];
    if (rate == null) return unknown('missing_rate_for_used_category', {entryId: selected.entryId, category});
    breakdown[category] = units * amount(rate, rateKey) / MILLION;
    if (!Number.isFinite(breakdown[category])) throw new TypeError('estimated cost overflow');
  }
  const cost = Object.values(breakdown).reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(cost)) throw new TypeError('estimated cost overflow');
  return {status: 'calculated', cost, currency: selected.currency, entryId: selected.entryId,
    cacheRuleId: resolved.cacheRuleId ?? null, breakdown,
    totalInputTokens: normalized.totalInputTokens, capacityUnverified: selected.capacityUnverified};
}

function pricedRequest(context, request) {
  if (request && OWN(request, 'cost')) {
    if (!request.currency || request.cost == null) return unknown('unknown_fixed_cost');
    return {status: 'calculated', cost: amount(request.cost, 'cost'), currency: request.currency};
  }
  if (!request) return unknown('missing_request_assumptions');
  return priceModelUsage({...context, selection: request.selection ?? context.selection, usage: request.usage ?? request});
}

/** Compare only future costs. H counts the first rebuilt request. */
export function compareContextCosts({catalog, cacheRules, selection, keep, rebuildFirst,
  rebuildRepeat, preparation = [], keepExtra = [], rebuildExtra = [], remainingRequests = 15,
  minSavingsRatio = 0.1, minSavings = 0, sunkCost = null} = {}) {
  if (!Number.isSafeInteger(remainingRequests) || remainingRequests < 1) {
    throw new TypeError('remainingRequests must be a positive safe integer');
  }
  const ratio = amount(minSavingsRatio, 'minSavingsRatio');
  if (ratio > 1) throw new TypeError('minSavingsRatio must be in [0,1]');
  const minimum = amount(minSavings, 'minSavings');
  if (sunkCost != null) amount(sunkCost, 'sunkCost');
  for (const [name, items] of Object.entries({preparation, keepExtra, rebuildExtra})) {
    if (!Array.isArray(items)) throw new TypeError(`${name} must be an array of explicit costs or requests`);
  }
  const context = {catalog, cacheRules, selection};
  const details = {
    keep: pricedRequest(context, keep), rebuildFirst: pricedRequest(context, rebuildFirst),
    rebuildRepeat: remainingRequests > 1 ? pricedRequest(context, rebuildRepeat) : null,
    preparation: preparation.map(item => pricedRequest(context, item)),
    keepExtra: keepExtra.map(item => pricedRequest(context, item)),
    rebuildExtra: rebuildExtra.map(item => pricedRequest(context, item)),
  };
  const costs = [details.keep, details.rebuildFirst, details.rebuildRepeat,
    ...details.preparation, ...details.keepExtra, ...details.rebuildExtra].filter(Boolean);
  if (costs.some(item => item.status === 'unknown')) {
    return unknown('unknown_future_cost', {choice: 'unknown', remainingRequests, details, sunkCost});
  }
  const currencies = new Set(costs.map(item => item.currency));
  if (currencies.size !== 1) return unknown('mixed_currencies', {choice: 'unknown', remainingRequests, details, sunkCost});
  const sum = items => items.reduce((result, item) => result + item.cost, 0);
  const keepCost = remainingRequests * details.keep.cost + sum(details.keepExtra);
  const rebuildCost = sum(details.preparation) + details.rebuildFirst.cost +
    (remainingRequests - 1) * (details.rebuildRepeat?.cost ?? 0) + sum(details.rebuildExtra);
  const saving = keepCost - rebuildCost;
  const minRequiredSaving = Math.max(minimum, keepCost * ratio);
  if (![keepCost, rebuildCost, saving, minRequiredSaving].every(Number.isFinite)) throw new TypeError('estimated cost overflow');
  return {status: 'calculated', choice: saving > 0 && saving >= minRequiredSaving ? 'rebuild' : 'keep',
    currency: costs[0].currency, keepCost, rebuildCost, saving, minRequiredSaving,
    remainingRequests, details, sunkCost,
    capacityUnverified: costs.some(item => item.capacityUnverified),
    scope: 'future estimates only; sunk cost excluded; prices do not establish model capacity'};
}
