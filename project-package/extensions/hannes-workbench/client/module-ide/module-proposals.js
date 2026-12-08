import { escape, encode, exactRef, list, modulePathText, truncate } from './format.js';

const messageId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const businessModuleId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

const basisPinPattern = /^(?:[a-f0-9]{64}|none)(?:\/(?:[a-f0-9]{64}|none)){2}$/;
export const projectDiscussionPin = (requirement, intake, draft) =>
  [requirement, intake, draft].map(value => value?.digest ?? 'none').join('/');

export async function projectDiscussionId(projectId, storeId) {
  return 'xiaobai-project-discussion-' + (await digest(JSON.stringify([projectId, storeId]))).slice(0, 32);
}

export const proposalSendAnchor = text => /\n(本次(?:提议|梳理)标识：[A-Za-z0-9-]{16,100})$/.exec(text)?.[1];

export function proposalSendJournal(view) {
  const memory = new Map();
  const key = (scope, purpose) => 'xiaobai:proposal-send:1:' + JSON.stringify([...scope, purpose]);
  const load = (scope, purpose) => {
    const id = key(scope, purpose);
    try {
      const value = view ? view.sessionStorage.getItem(id) : memory.get(id);
      if (value == null) return { available: true, entry: null };
      const entry = JSON.parse(value);
      if (!messageId.test(entry.sessionId ?? '') || !proposalSendAnchor('\n' + entry.anchor) ||
          (entry.contentDigest !== undefined && (typeof entry.contentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(entry.contentDigest) ||
            (entry.afterUser !== null && !messageId.test(entry.afterUser ?? '')))) ||
          (entry.requestId !== undefined && (typeof entry.requestId !== 'string' || !entry.requestId || entry.requestId.length > 256))) {
        return { available: false };
      }
      return { available: true, entry };
    } catch { return { available: false }; }
  };
  function change(scope, purpose, anchor, entry) {
    const previous = load(scope, purpose);
    if (!previous.available || (previous.entry?.anchor ?? null) !== anchor) return false;
    const id = key(scope, purpose);
    try {
      if (entry) {
        const value = JSON.stringify(entry);
        if (view) view.sessionStorage.setItem(id, value);
        else memory.set(id, value);
      } else if (view) view.sessionStorage.removeItem(id);
      else memory.delete(id);
      return true;
    } catch { return false; }
  }
  return { load, change };
}
const create = 'save-business-module';
const merge = 'patch-business-module';
export const moduleProposalWrites = [create, merge];
export function proposalModuleScope(data) {
  const active = list(data?.businessModules).filter(module => !module.archived);
  const sampled = active.slice(0, 16);
  const truncated = data?.coverage?.truncated;
  const partial = !Array.isArray(data?.businessModules) || truncated === true || list(truncated).includes('businessModules');
  return { sampled, loaded: active.length, partial, omitted: active.length - sampled.length };
}
export const BASIS_PROPOSAL_FENCE = 'xiaobai-basis-proposal';
const BASIS_PROPOSAL_LIMIT = 64 * 1024;
const basisFields = ['title', 'goal', 'scope', 'criteria', 'nonGoals', 'modules', 'plan', 'assumptions'];
const basisOpener = /^\s*`{3,}\s*xiaobai-basis-proposal\b/;
export const hasBasisProposalFence = text => typeof text === 'string' && text.split(/\r?\n/).some(line => basisOpener.test(line));

async function digest(text) {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const proposalSendDigest = digest;

function hasFields(value, required, optional = []) {
  return value && !Array.isArray(value) && typeof value === 'object' &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

const proposalText = (value, limit, empty = false) => typeof value === 'string' &&
  !/[\uD800-\uDFFF]/u.test(value) && (empty || value.trim()) && [...value].length <= limit;
const proposalLines = value => Array.isArray(value) && value.length <= 12 && value.every(line => proposalText(line, 500));

// JSON.parse accepts duplicate member names. Check the decoded keys after syntax validation.
function hasUniqueJsonKeys(text) {
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/g) ?? [];
  const containers = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '{' || token === '[') containers.push(token === '{' ? new Set() : null);
    else if (token === '}' || token === ']') containers.pop();
    else if (token[0] === '"' && tokens[index + 1] === ':') {
      const keys = containers.at(-1);
      const key = JSON.parse(token);
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}

export function modelBasisProposal(message) {
  const { text } = message ?? {};
  if (message?.role !== 'assistant' || message.complete === false || typeof text !== 'string' ||
      text.length > BASIS_PROPOSAL_LIMIT || new TextEncoder().encode(text).length > BASIS_PROPOSAL_LIMIT) return null;
  const lines = text.split(/\r?\n/);
  const openers = lines.reduce((result, line, index) => {
    if (basisOpener.test(line)) result.push(index);
    return result;
  }, []);
  if (openers.length !== 1 || lines[openers[0]] !== '```' + BASIS_PROPOSAL_FENCE) return null;
  const end = lines.findIndex((line, index) => index > openers[0] && line === '```');
  if (end < 0) return null;
  const raw = lines.slice(openers[0] + 1, end).join('\n');
  try {
    const value = JSON.parse(raw);
    if (!hasFields(value, basisFields, ['basisPin']) ||
        (Object.hasOwn(value, 'basisPin') && (typeof value.basisPin !== 'string' || !basisPinPattern.test(value.basisPin))) ||
        !proposalText(value.title, 160) || !proposalText(value.goal, 2000) ||
        !proposalText(value.scope, 4000, true) || ![value.criteria, value.nonGoals, value.assumptions].every(proposalLines) ||
        !Array.isArray(value.modules) || value.modules.length > 16 || !Array.isArray(value.plan) || value.plan.length > 16 ||
        !hasUniqueJsonKeys(raw)) return null;
    const reusedModules = new Set();
    const availableCriteria = new Set(value.criteria.map((_, index) => 'requirement-' + (index + 1)));
    for (const module of value.modules) {
      if (!hasFields(module, ['name', 'responsibility'], ['id', 'criterionIds']) || !proposalText(module.name, 160) ||
          !proposalText(module.responsibility, 2400)) return null;
      if (Object.hasOwn(module, 'criterionIds')) {
        const ids = module.criterionIds;
        if (!Array.isArray(ids) || ids.length > availableCriteria.size ||
            new Set(ids).size !== ids.length || !ids.every(id => availableCriteria.has(id))) return null;
      }
      if (Object.hasOwn(module, 'id')) {
        if (typeof module.id !== 'string' || !businessModuleId.test(module.id) || reusedModules.has(module.id)) return null;
        reusedModules.add(module.id);
      }
    }
    if (!value.plan.every(item => hasFields(item, ['label', 'timing']) && proposalText(item.label, 500) &&
        (item.timing === 'now' || item.timing === 'later'))) return null;
    return value;
  } catch { return null; }
}

export async function basisProposalSource(sessionId, message) {
  return { sessionId, messageId: message.id, messageDigest: await digest(message.text) };
}

export function modelModuleProposal(message) {
  if (message?.role !== 'assistant' || message.complete === false || typeof message.text !== 'string' ||
      message.text.length > 8192) return null;
  const lines = message.text.split(/\r?\n/);
  const openers = lines.map((line, index) => /^\s*`{3,}\s*xiaobai-module-proposal\b/.test(line) ? index : -1).filter(index => index >= 0);
  if (openers.length !== 1 || lines[openers[0]] !== '```xiaobai-module-proposal') return null;
  const end = lines.findIndex((line, index) => index > openers[0] && line === '```');
  if (end < 0) return null;
  const raw = lines.slice(openers[0] + 1, end).join('\n');
  try {
    const value = JSON.parse(raw);
    if (!hasFields(value, ['name', 'responsibility', 'requirement'], ['overlapModuleIds', 'basisPin']) || !hasUniqueJsonKeys(raw) ||
        (Object.hasOwn(value, 'basisPin') && (typeof value.basisPin !== 'string' || !basisPinPattern.test(value.basisPin))) ||
        (!value.basisPin && message.text.trim().replace(/\r\n/g, '\n') !== lines.slice(openers[0], end + 1).join('\n')) ||
        ![['name', 160], ['responsibility', 2000], ['requirement', 1000]].every(([key, limit]) =>
          typeof value[key] === 'string' && value[key].trim() && value[key].length <= limit) ||
        ('overlapModuleIds' in value && (!Array.isArray(value.overlapModuleIds) ||
          value.overlapModuleIds.length > 8 || !value.overlapModuleIds.every(id => typeof id === 'string' && messageId.test(id))))) return null;
    return { name:value.name.trim(), responsibility:value.responsibility.trim(), requirement:value.requirement.trim(),
      overlapModuleIds:list(value.overlapModuleIds), ...(value.basisPin && { basisPin: value.basisPin }) };
  } catch { return null; }
}

export function moduleProposalScene(data, target) {
  return Boolean(target?.sessionId && globalThis.crypto?.subtle && Array.isArray(data?.moduleProposalDecisions));
}

export function createProposalSources(render) {
  let active;
  const read = (target, view) => {
    if (!target || view?.status !== 'ready') {
      active = null;
      return [];
    }
    // The native history controls its own pagination. Keep choices anchored to
    // exactly the messages in the authorized window, including older pages.
    const messages = view.messages.filter(message => messageId.test(message.id) &&
      ['assistant', 'user'].includes(message.role) && message.text.trim()).slice().reverse();
    if (active?.key !== target.key) active = { key:target.key, entries:new Map() };
    const entry = active;
    const current = new Map();
    const pending = [];
    for (const message of messages) {
      const previous = entry.entries.get(message.id);
      if (previous?.message.text === message.text && previous.message.role === message.role &&
          previous.message.complete === message.complete) {
        current.set(message.id, previous);
        continue;
      }
      const item = { message, suggested:modelModuleProposal(message) };
      current.set(message.id, item);
      pending.push(digest(JSON.stringify([target.sessionId, message.id])).then(id => { item.id = id; }).catch(() => {}));
    }
    entry.entries = current;
    if (pending.length) void Promise.all(pending).then(() => { if (active === entry) render(); });
    return [...current.values()].filter(item => item.id);
  };
  return { read };
}

export function proposalMatchesDraft(data, sessionId, item) {
  const draft = data?.requirementDraft;
  const suggestion = item?.suggested;
  return Boolean(suggestion && ['draft', 'adopted'].includes(draft?.state) && draft.sessionId === sessionId &&
    list(draft.modules).some(module => module.name === suggestion.name && module.responsibility === suggestion.responsibility));
}

function deferredKey(scope, id) {
  return 'xiaobai:deferred-module-proposal:' + JSON.stringify([scope.projectId, scope.storeId, id]);
}

export function isModuleProposalDeferred(scope, id) {
  try { return globalThis.sessionStorage?.getItem(deferredKey(scope, id)) === '1'; }
  catch { return false; }
}

export function deferModuleProposal(scope, id) {
  try { globalThis.sessionStorage?.setItem(deferredKey(scope, id), '1'); }
  catch { /* A storage-disabled workbench may offer the suggestion again. */ }
}

export function captureModuleReviewFocus(shell, sessionId, triggerAction, current) {
  const dock = shell?.querySelector('[data-native-dock][data-project-talk]');
  if (!dock || dock.dataset.session !== sessionId) return;
  const slot = dock.querySelector('slot[data-native-embed]');
  if (!slot) return;
  const editor = shell.ownerDocument.activeElement;
  const portal = editor?.closest('[data-xiaobai-native-portal]');
  const wasEditing = portal?.assignedSlot === slot && editor.matches('[role="textbox"][contenteditable="true"]') &&
    editor.closest('[data-conversation-session]')?.dataset.conversationSession === sessionId;
  if (!triggerAction && !wasEditing) return;
  return () => {
    if (!current() || !slot.isConnected || slot.closest('[data-native-dock]')?.dataset.session !== sessionId) return;
    let target = editor;
    if (triggerAction) {
      target = [...dock.querySelectorAll('button[data-action]')].find(button => button.dataset.action === triggerAction);
    } else if (portal.assignedSlot !== slot || !portal.contains(editor)) return;
    if (target?.getClientRects().length) target.focus({ preventScroll: true });
  };
}

export function renderModuleProposals(ui, session) {
  const data = ui.data.projection();
  const proposals = ui.proposalSources ?? [];
  const activeSurface = ui.state.surface === 'conversations' || ui.state.surface === 'overview' && ui.state.focus?.workspaceDiscussion;
  if (!activeSurface || typeof ui.ctx.run !== 'function' || ui.ctx.isWriteScopeCurrent?.() === false ||
      !session?.sessionId || ui.state.selectedSessionId !== session.sessionId) return '';
  const draft = data?.requirementDraft;
  const batch = draft?.sessionId === session.sessionId && draft.state === 'draft' && list(draft.modules).length &&
    !['native-model', 'native-message'].includes(draft.sourceKind) &&
    (!draft.intakeRef || draft.intakeRef.digest === data.intake?.ref?.digest) && ui.capability('publish-basis');
  const pending = proposals.filter(item => item.suggested && !data.moduleProposalDecisions.includes(item.id) &&
    !proposalMatchesDraft(data, session.sessionId, item) && (ui.continuousProjectDiscussion || !isModuleProposalDeferred(data, item.id)));
  if (!batch && !pending.length && !ui.moduleProposalNotice) return '';
  const button = (label, action) => `<button type="button" class="desk-native-history-control" data-action="module-ide:ide:studio:${action}">${escape(label)}</button>`;
  return `<aside class="desk-sessionbar" aria-label="对话中的模块建议">
    ${ui.moduleProposalNotice ? `<p role="status">${escape(ui.moduleProposalNotice)}</p>` : ''}
    ${batch ? button('核对整份模块拆分草案', 'adopt-split') : ''}
    ${pending.slice(0, 3).map(item =>
      button('核对模块建议 · ' + truncate(item.suggested.name, 60), 'module-proposal:' + encode(item.message.id))).join('')}
  </aside>`;
}

export function moduleProposalChoices(data, source) {
  return source.items.filter(item => !data.moduleProposalDecisions.includes(item.id) &&
    !proposalMatchesDraft(data, source.sessionId, item));
}

export function proposalSourceOption(data, item) {
  const role = item.message.role === 'assistant' ? '助手' : '你';
  const preview = truncate(item.suggested?.name ?? item.message.text.trim().replace(/\s+/g, ' '), 96);
  return `${role} · ${item.message.id} · ${preview}${isModuleProposalDeferred(data, item.id) ? '（已暂缓）' : ''}`;
}

export async function moduleProposalInput(item, sessionId, requirementRef, requirement) {
  return { sessionId, messageId:item.message.id, messageDigest:await digest(item.message.text), requirementRef, requirement };
}

export function proposalContextModules(data, currentModuleId, item) {
  const active = list(data?.businessModules).filter(module => !module.archived);
  const byId = new Map(active.map(module => [module.id, module]));
  const candidates = new Set([currentModuleId, ...list(item.suggested?.overlapModuleIds)]);
  const suggestedName = item.suggested?.name.trim();
  return active.map(module => ({ ...module, label:(modulePathText(module, byId) || module.name) + ' · ' + module.id,
    relevant:candidates.has(module.id) || module.name === suggestedName,
    mergeable:exactRef(module.ref, data.projectId, 'business_module') && module.ref.object_id === module.id }));
}
