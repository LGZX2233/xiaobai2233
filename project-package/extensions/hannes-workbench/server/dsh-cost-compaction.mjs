import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
const assertActive = signal => signal?.throwIfAborted();

function readSurface(session) {
  if (!session || typeof session.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function' || !Array.isArray(session.surface?.nodes)) throw new TypeError('trusted DSH session surface reader required');
  const seqs = [...session.surface.nodes];
  if (seqs.some(seq => !Number.isSafeInteger(seq) || seq < 0) || new Set(seqs).size !== seqs.length || !Number.isSafeInteger(session.surface.contentGeneration)) throw new TypeError('invalid DSH surface identity');
  const events = seqs.map(seq => {
    const event = session.eventAt(seq);
    if (!event || event.seq !== seq) throw new Error('DSH surface event is unavailable');
    return event;
  });
  const messages = events.map(event => session.deriveEventMessage(event));
  return { seqs, events, messages, generation: session.surface.contentGeneration, digest: digest(messages) };
}

function sameSurface(left, right) {
  return left.generation === right.generation && left.digest === right.digest && left.seqs.length === right.seqs.length && left.seqs.every((seq, index) => seq === right.seqs[index]);
}

// Native compactRegion repeats balance/stability/shrink checks before committing.
// This selector also keeps the newest direct input and an unchanged recent tail.
export function selectDshCompactionRegion(session, { retainTailNodes = 2 } = {}) {
  if (!Number.isSafeInteger(retainTailNodes) || retainTailNodes < 1) throw new TypeError('retainTailNodes must be a positive integer');
  const snapshot = readSurface(session), { seqs, events, messages } = snapshot;
  const cuts = [true], open = new Set();
  let latestInput = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role === 'user' && message.source?.kind === 'user') latestInput = index;
    if (message?.role === 'assistant') for (const block of message.content ?? []) if (block.type === 'tool-call') {
      if (typeof block.id !== 'string' || !block.id || open.has(block.id)) throw new Error('invalid or duplicate DSH tool call');
      open.add(block.id);
    }
    if (message?.role === 'tool') {
      if (!open.delete(message.toolCallId)) throw new Error('unmatched DSH tool result');
    }
    cuts.push(open.size === 0);
  }
  const protectedNode = index => index >= seqs.length - retainTailNodes || index === latestInput || ['system/message', 'developer/message'].includes(events[index].type);
  let best = null;
  for (let begin = 0; begin < seqs.length;) {
    if (protectedNode(begin)) { begin += 1; continue; }
    let end = begin;
    while (end + 1 < seqs.length && !protectedNode(end + 1)) end += 1;
    let start = begin, finish = end;
    while (start <= finish && !cuts[start]) start += 1;
    while (finish >= start && !cuts[finish + 1]) finish -= 1;
    if (start <= finish) {
      const selectedMessages = messages.slice(start, finish + 1).filter(Boolean);
      const bytes = Buffer.byteLength(JSON.stringify(selectedMessages));
      if (selectedMessages.length && (!best || bytes > best.bytes)) best = { start: seqs[start], end: seqs[finish], seqs: seqs.slice(start, finish + 1), messages: selectedMessages, bytes };
    }
    begin = end + 1;
  }
  if (!best) return null;
  const system = events[0]?.type === 'system/message' ? messages[0] : null;
  return { selection: best, snapshot, summarizerInput: { ...(session.requestHeader?.()?.tools === undefined ? {} : { tools: session.requestHeader().tools }), messages: system ? [system, ...best.messages] : best.messages } };
}

function validateOptions(options) {
  if (typeof options.BasicCompactionEngine !== 'function' || typeof options.BasicCompactionEngine.prototype?.compactRegion !== 'function') throw new TypeError('DSH BasicCompactionEngine with compactRegion must be supplied by the deployment');
  if (typeof options.evaluateCompaction !== 'function') throw new TypeError('trusted evaluateCompaction callback required');
  if (options.retainTailNodes !== undefined && (!Number.isSafeInteger(options.retainTailNodes) || options.retainTailNodes < 1)) throw new TypeError('retainTailNodes must be a positive integer');
  if (options.maxSummaryBytes !== undefined && (!Number.isSafeInteger(options.maxSummaryBytes) || options.maxSummaryBytes < 1)) throw new TypeError('maxSummaryBytes must be a positive integer');
  if (options.onOutcome !== undefined && typeof options.onOutcome !== 'function') throw new TypeError('onOutcome must be a function');
  if (options.estimateSummaryTokens !== undefined && typeof options.estimateSummaryTokens !== 'function') throw new TypeError('estimateSummaryTokens must be a synchronous function');
  if ((options.frameSummary === undefined) !== (options.createUserMessage === undefined) || (options.frameSummary !== undefined && (typeof options.frameSummary !== 'function' || typeof options.createUserMessage !== 'function'))) throw new TypeError('DSH frameSummary and createUserMessage must be supplied together');
}

/** Build an explicit DSH-native plugin. Disabled by default; no SDK import occurs. */
export function createDshCostCompactionPlugin(options = {}) {
  if (options.enabled !== true) return { name: 'kernel-cost-compaction-disabled', apply() {} };
  validateOptions(options);
  const { BasicCompactionEngine, evaluateCompaction, retainTailNodes = 2, maxSummaryBytes = 262144, onOutcome, frameSummary, createUserMessage, estimateSummaryTokens } = options;
  return {
    name: 'kernel-cost-compaction',
    inject: BasicCompactionEngine.inject ?? ['llm', 'tokenMeter', 'sessions'],
    apply(ctx) {
      // Cordis guards undeclared service property access even when a lookup
      // correctly reports it absent; do not fall through to ctx.compaction.
      const existing = typeof ctx.get === 'function' ? ctx.get('compaction') : ctx.compaction;
      if (existing) throw new Error('DSH compaction service is already installed; explicitly replace its deployment configuration first');
      const lifetime = new AbortController(), prepared = new WeakMap(), activeAgents = new WeakSet(), pending = new Set();
      let closed = false;
      const outcome = async value => {
        try { await onOutcome?.(value); }
        catch (error) { ctx.logger?.warn?.('DSH cost compaction outcome observer failed: ' + String(error.message ?? error)); }
      };
      class RecordCompactionEngine extends BasicCompactionEngine {
        async summarize(input, agent, signal) {
          assertActive(signal);
          const decision = prepared.get(agent);
          if (closed || !decision || decision.inputDigest !== digest(input)) throw new Error('local DSH compaction requires this step exact prepared record summary');
          if (decision.verifyBeforeCommit && await decision.verifyBeforeCommit({ agent, signal }) !== true) throw new Error('trusted records changed before DSH compaction commit');
          assertActive(signal);
          if (!sameSurface(decision.snapshot, readSurface(agent.session)) || decision.headerDigest !== digest(agent.session.requestHeader?.())) throw new Error('DSH surface or request header changed before local summary commit');
          return { summary: [{ type: 'text', text: decision.summary }], provider: 'local', model: 'kernel-record-rebuild' };
        }
      }
      const engine = new RecordCompactionEngine(ctx, { auto: false });
      const off = ctx.on('agent/pre-step', (payload, next) => {
        const work = (async () => {
          if (closed) throw new Error('DSH cost compaction is disposed');
          const signal = payload.signal ? AbortSignal.any([payload.signal, lifetime.signal]) : lifetime.signal;
          assertActive(signal);
          const decision = await next();
          assertActive(signal);
          if (decision?.kind !== 'enter') return decision;
          const { agent, turn, step } = payload;
          if (!agent || !Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(step) || step < 0 || !Array.isArray(decision.messages)) throw new TypeError('trusted DSH pre-step identity and complete enter messages required');
          if (activeAgents.has(agent)) { await outcome({ status: 'skipped', reason: 'concurrent DSH cost compaction for one agent', agent, turn, step }); return decision; }
          activeAgents.add(agent);
          try {
            const region = selectDshCompactionRegion(agent.session, { retainTailNodes });
            if (!region) { await outcome({ status: 'skipped', reason: 'no safe DSH history region', agent, turn, step }); return decision; }
            const selection = { start: region.selection.start, end: region.selection.end, seqs: [...region.selection.seqs], messages: structuredClone(region.selection.messages), selectedMessages: structuredClone(region.selection.messages) };
            const selectedSeqs = new Set(region.selection.seqs);
            const requestHeader = structuredClone(agent.session.requestHeader?.());
            const measureReplacement = summary => {
              if (typeof summary !== 'string' || !summary.trim()) throw new TypeError('nonempty summary required for DSH replacement measurement');
              if (!sameSurface(region.snapshot, readSurface(agent.session))) throw new Error('DSH surface changed before replacement measurement');
              if (digest(requestHeader) !== digest(agent.session.requestHeader?.())) throw new Error('DSH request header changed before replacement measurement');
              const meter = ctx.tokenMeter;
              if (typeof meter?.measure !== 'function' || typeof meter.estimateMessage !== 'function' || (!estimateSummaryTokens && !frameSummary)) return { status: 'unknown', reason: 'DSH token meter and exact summary framing estimator required' };
              const measured = meter.measure(agent.session);
              if (!Array.isArray(measured.nodes) || measured.nodes.length !== region.snapshot.seqs.length || measured.nodes.some((node, index) => node.seq !== region.snapshot.seqs[index]) || !Number.isFinite(measured.totalTokens) || measured.totalTokens < 0) throw new Error('DSH meter does not describe the captured surface');
              const existing = new Map(region.snapshot.messages.filter(Boolean).map(message => [message.id, message]));
              let pendingTokens = 0;
              for (const message of decision.messages) {
                if (message.id && existing.has(message.id)) {
                  if (digest(existing.get(message.id)) !== digest(message)) return { status: 'unknown', reason: 'pending DSH message identity conflicts with current history' };
                  continue;
                }
                if (message.content?.some(block => ['image', 'file'].includes(block.type))) return { status: 'unknown', reason: 'pending media needs route-specific pricing' };
                pendingTokens += meter.estimateMessage(message);
              }
              const summaryTokens = estimateSummaryTokens
                ? estimateSummaryTokens({ summary, agent, signal })
                : meter.estimateMessage(createUserMessage({ content: frameSummary([{ type: 'text', text: summary }]), source: { kind: 'user' } }));
              const selectedTokens = measured.nodes.filter(node => selectedSeqs.has(node.seq)).reduce((total, node) => total + node.tokens, 0);
              if (![pendingTokens, summaryTokens, selectedTokens].every(value => Number.isFinite(value) && value >= 0)) throw new TypeError('invalid DSH token estimate');
              return { status: 'estimated', keepInputTokens: measured.totalTokens + pendingTokens, rebuildInputTokens: measured.totalTokens - selectedTokens + summaryTokens + pendingTokens, selectedTokens, summaryTokens, pendingTokens, measurement: 'dsh-token-meter', includesSystemTools: true, coversRetainedHistory: true };
            };
            const result = await evaluateCompaction({ agent, signal, turn, step, messages: structuredClone(decision.messages), currentMessages: structuredClone(region.snapshot.messages.filter(Boolean)), requestHeader, selection, measureReplacement, surface: { seqs: [...region.snapshot.seqs], generation: region.snapshot.generation, messages: structuredClone(region.snapshot.messages.filter(Boolean)), retainedMessages: structuredClone(region.snapshot.messages.filter((message, index) => message && !selectedSeqs.has(region.snapshot.seqs[index]))) } });
            assertActive(signal);
            if (!result || !['rebuild', 'keep', 'unknown'].includes(result.choice)) throw new TypeError('invalid DSH compaction decision');
            if (result.choice !== 'rebuild') { await outcome({ status: 'skipped', reason: result.choice, decision: result, agent, turn, step }); return decision; }
            if (typeof result.summary !== 'string' || !result.summary.trim() || Buffer.byteLength(result.summary) > maxSummaryBytes) throw new TypeError('bounded nonempty local record summary required');
            if (!sameSurface(region.snapshot, readSurface(agent.session))) throw new Error('DSH surface changed during cost evaluation');
            if (digest(requestHeader) !== digest(agent.session.requestHeader?.())) throw new Error('DSH request header changed during cost evaluation');
            if (result.verifyBeforeCommit !== undefined && typeof result.verifyBeforeCommit !== 'function') throw new TypeError('verifyBeforeCommit must be a function');
            prepared.set(agent, { summary: result.summary, inputDigest: digest(region.summarizerInput), verifyBeforeCommit: result.verifyBeforeCommit, snapshot: region.snapshot, headerDigest: digest(requestHeader) });
            const compacted = await engine.compactRegion(region.selection.start, region.selection.end, agent, signal);
            // A completed native transaction remains a fact if cancellation
            // arrives immediately after its synchronous durable commit.
            await outcome({ status: 'compacted', result: compacted, decision: result, agent, turn, step });
            assertActive(signal);
            return decision;
          } catch (error) {
            if (signal.aborted) throw signal.reason ?? error;
            await outcome({ status: 'failed', reason: String(error.message ?? error), agent, turn, step });
            return decision;
          } finally { prepared.delete(agent); activeAgents.delete(agent); }
        })();
        pending.add(work);
        work.then(() => pending.delete(work), () => pending.delete(work));
        return work;
      });
      ctx.effect(() => async () => {
        closed = true;
        lifetime.abort(new Error('DSH cost compaction disposed'));
        off?.();
        await Promise.allSettled([...pending]);
      });
    },
  };
}

/** Install in a Cordis fiber so service and listeners unload together. */
export async function installDshCostCompaction(ctx, options = {}) {
  if (options.enabled !== true) return { status: 'disabled', async dispose() {} };
  if (!ctx || typeof ctx.plugin !== 'function') throw new TypeError('DSH Cordis context required');
  const plugin = createDshCostCompactionPlugin(options);
  const fiber = ctx.plugin(plugin);
  try { await fiber; } catch (error) { await fiber.dispose?.(); throw error; }
  return { status: 'installed', dispose: () => fiber.dispose() };
}
