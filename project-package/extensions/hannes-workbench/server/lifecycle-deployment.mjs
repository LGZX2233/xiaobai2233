import { createLifecycleWorkbenchPlugin } from './lifecycle-host.mjs';

// The embedding Host supplies its private session lookup and trusted project map.
// An optional workContinuation policy uses that same invocation identity. It
// supplies current work membership, the authorized share range and basis checks.
// No session key or path is accepted through browser services or model tool input.
export function createLifecycleWorkbenchDeployment({ projects, lifecycleStore, sessionForKey, resolveSessionProject, workContinuation, maxInputEvents=10000, ...options }={}){
  if(typeof sessionForKey!=='function'||typeof resolveSessionProject!=='function')throw new TypeError('trusted Host session lookup and project resolver required');
  if(!Number.isSafeInteger(maxInputEvents)||maxInputEvents<1||maxInputEvents>100000)throw new TypeError('bounded lifecycle input limit required');
  const readSessionInputs = async (key, context, afterSeq) => {
    context?.signal?.throwIfAborted();
    const session = await sessionForKey(key);
    context?.signal?.throwIfAborted();
    const throughSeq = session?.lastSeq;
    if (typeof session?.scan !== 'function' || !Number.isSafeInteger(throughSeq) || throughSeq < 0) throw new Error('trusted Host session ledger unavailable');
    if (throughSeq < afterSeq) throw new Error('trusted Host session ledger watermark regressed');
    const rows = [];
    let fromSeq = afterSeq + 1;
    while (fromSeq <= throughSeq) {
      const page = await session.scan({type:'user/message', fromSeq, toSeq:throughSeq, order:'asc', limit:200});
      context?.signal?.throwIfAborted();
      if (!Array.isArray(page) || page.length > 200) throw new TypeError('invalid Host ledger page');
      if (!page.length) break;
      let previous = fromSeq - 1;
      for (const row of page) {
        if (!row || row.type !== 'user/message' || !Number.isSafeInteger(row.seq) || row.seq < fromSeq || row.seq > throughSeq || row.seq <= previous) throw new TypeError('invalid Host ledger source range or order');
        previous = row.seq;
        // Core hook/context notes also use user/message for ordering. Only
        // principal input is a new requirement; never recapture machine notes.
        if (row.origin !== 'principal' || row.data?.kind === 'runtime_context') continue;
        if (row.data?.kind !== undefined && !['prompt','steer','follow_up'].includes(row.data.kind)) throw new TypeError('unsupported principal input kind');
        rows.push(row);
        if (rows.length > maxInputEvents) throw new Error('Host input ledger exceeds configured capture bound; synchronization pending');
      }
      fromSeq = previous + 1;
    }
    return { rows, throughSeq };
  };
  const readSessionEvents = async (key, context) => (await readSessionInputs(key, context, -1)).rows;
  return createLifecycleWorkbenchPlugin({...options, projects, lifecycleStore, resolveSessionProject, workContinuation, readSessionEvents, readSessionInputs});
}
