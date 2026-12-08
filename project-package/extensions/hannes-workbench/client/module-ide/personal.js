// Personal, non-business state for the module IDE: reading positions, local
// drafts, per-object editor selection/focus/scroll/sample snapshots, local
// conversation labels and the person's own node layout.
// Reply drafts stay in a bounded page cache. First-sheet presentation choices
// are independent of project identity and may be kept in browser storage.
import { resolveFirstSheetPlate } from './first-sheet-plate.js';
import { validLocalImage } from '../mascot/local-image.js';

const plateKey = 'xiaobai-first-sheet-plate';
const imageKey = 'xiaobai-first-sheet-custom-image';
const MAX_OPEN_TABS = 10;
const MAX_RETAINED_REPLIES = 64;
const retainedReplies = new Map();
const TAB_KINDS = new Set(['work', 'module', 'conversation', 'document']);
const replyFields = { 'native-reply': 'text', 'native-reply-quote': 'quote' };

const empty = () => ({
  surface: 'overview',
  savedView: false,
  focus: { level: 'project' },
  openTabs: [],
  lastClosedTab: null,
  drafts: {},
  labels: {},
  layout: {},
  compare: [],
  motion: null,
  notes: {},
  objectStates: {},
  workTabs: {},
  conversationSelection: null,
  activityDisclosures: new Map(),
  unresolvedWrites: new Map(),
  moduleIntents: new Map(),
});

function sanitizeSelection(sel) {
  if (!Array.isArray(sel) || sel.length < 2) return null;
  const start = Number(sel[0]);
  const end = Number(sel[1]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0) return null;
  const dir = ['forward', 'backward', 'none'].includes(sel[2]) ? sel[2] : 'none';
  return [Math.floor(start), Math.floor(end), dir];
}

function sanitizeObjectState(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (typeof raw.focusKey === 'string' && raw.focusKey) out.focusKey = raw.focusKey.slice(0, 120);
  const sel = sanitizeSelection(raw.selection);
  if (sel) out.selection = sel;
  if (Number.isFinite(Number(raw.scrollTop)) && Number(raw.scrollTop) >= 0) out.scrollTop = Math.floor(Number(raw.scrollTop));
  if (Number.isFinite(Number(raw.fieldScroll)) && Number(raw.fieldScroll) >= 0) out.fieldScroll = Math.floor(Number(raw.fieldScroll));
  if (raw.scrollRegions && typeof raw.scrollRegions === 'object') {
    out.scrollRegions = Object.fromEntries(Object.entries(raw.scrollRegions).filter(([, pos]) => Number.isFinite(pos)));
  }
  if (typeof raw.selectedSample === 'string' && raw.selectedSample) out.selectedSample = raw.selectedSample.slice(0, 80);
  if (typeof raw.circuitNode === 'string' && raw.circuitNode) out.circuitNode = raw.circuitNode.slice(0, 160);
  if (raw.expandedL2 && typeof raw.expandedL2 === 'object' && !Array.isArray(raw.expandedL2)) {
    out.expandedL2 = Object.fromEntries(
      Object.entries(raw.expandedL2).slice(0, 16).map(([k, v]) => [String(k).slice(0, 40), Boolean(v)])
    );
  }
  if (typeof raw.l3Open === 'boolean') out.l3Open = raw.l3Open;
  if (typeof raw.workTab === 'string' && raw.workTab) out.workTab = raw.workTab.slice(0, 32);
  if (typeof raw.versionDiffOpen === 'boolean') out.versionDiffOpen = raw.versionDiffOpen;
  if (Number.isFinite(Number(raw.updatedAt))) out.updatedAt = Number(raw.updatedAt);
  return out;
}

function tabEntry(tab) {
  if (typeof tab?.id !== 'string' || !tab.id || !TAB_KINDS.has(tab.kind)) return null;
  return {
    kind: tab.kind,
    id: tab.id,
    label: typeof tab.label === 'string' ? tab.label : '',
    detail: typeof tab.detail === 'string' ? tab.detail : '',
    key: typeof tab.key === 'string' && tab.key ? tab.key : tab.kind + ':' + tab.id,
  };
}

function restoreClosedTab(state, tab) {
  const { previousKey, nextKey, index } = state.lastClosedTab;
  const next = state.openTabs.findIndex(item => item.key === nextKey);
  const previous = state.openTabs.findIndex(item => item.key === previousKey);
  const position = next >= 0 ? next : previous >= 0 ? previous + 1 : index;
  state.openTabs.splice(position, 0, tab);
  state.lastClosedTab = null;
}

export function createPersonalState({ editorScope = () => [], replyDraftScope, view = globalThis.window } = {}) {
  let value = empty();
  function refreshFirstSheet() {
    try {
      value.firstSheetPlate = resolveFirstSheetPlate(view?.localStorage?.getItem(plateKey)).id;
      const image = view?.localStorage?.getItem(imageKey);
      value.firstSheetCustomImage = validLocalImage(image) ? image : '';
    } catch {
      value.firstSheetPlate ??= 'astrolabe';
      value.firstSheetCustomImage ??= '';
    }
  }
  refreshFirstSheet();
  const load = () => value;
  const editorKey = (key, scope = editorScope(key)) => JSON.stringify([...scope, key]);
  const replyKey = scope => replyDraftScope && scope[2] ? JSON.stringify([...replyDraftScope, ...scope]) : null;
  function retainReply(key, entry) {
    retainedReplies.delete(key);
    if (!entry?.text && !entry?.quote) return;
    retainedReplies.set(key, entry);
    if (retainedReplies.size > MAX_RETAINED_REPLIES) retainedReplies.delete(retainedReplies.keys().next().value);
  }
  function update(mutator) {
    value = mutator(value) ?? value;
    return value;
  }

  return {
    load,
    get: () => { load(); return value; },
    saveNow() {},
    update,
    refreshFirstSheet,
    setFirstSheetPlate(id) {
      value.firstSheetPlate = resolveFirstSheetPlate(id).id;
      try { view?.localStorage?.setItem(plateKey, value.firstSheetPlate); } catch { return false; }
      return true;
    },
    setFirstSheetCustomImage(image) {
      if (image !== '' && !validLocalImage(image)) return false;
      value.firstSheetCustomImage = image;
      try {
        if (image) view?.localStorage?.setItem(imageKey, image);
        else view?.localStorage?.removeItem(imageKey);
      } catch { return false; }
      return true;
    },
    setSurface(surface) { return update(state => { state.surface = surface; state.savedView = true; }); },
    setFocus(focus) { return update(state => { state.focus = focus && typeof focus === 'object' ? focus : { level: 'project' }; }); },
    setMotion(enabled) { return update(state => { state.motion = enabled === null ? null : Boolean(enabled); }); },
    rebindConversation(moduleId, sessionId, fromWorkId, toWorkId) {
      if (!moduleId || !sessionId || !toWorkId || fromWorkId === toWorkId) return;
      for (const bucket of [value.drafts, value.notes, value.objectStates]) {
        for (const [key, entry] of Object.entries(bucket)) {
          const [module, work, conversation, field] = JSON.parse(key);
          if (module !== moduleId || work !== fromWorkId || conversation !== sessionId) continue;
          const destination = JSON.stringify([moduleId, toWorkId, sessionId, field]);
          if (!Object.hasOwn(bucket, destination)) bucket[destination] = entry;
          delete bucket[key];
        }
      }
      const origin = replyKey([moduleId, fromWorkId, sessionId]);
      const destination = replyKey([moduleId, toWorkId, sessionId]);
      if (origin && retainedReplies.has(origin)) {
        if (!retainedReplies.has(destination)) retainReply(destination, retainedReplies.get(origin));
        retainedReplies.delete(origin);
      }
    },
    draft(keyName, scope = editorScope(keyName)) {
      load();
      const field = Object.hasOwn(replyFields, keyName) && replyFields[keyName];
      const retained = field && replyKey(scope);
      if (retained) return retainedReplies.get(retained)?.[field] ?? '';
      const draft = value.drafts[editorKey(keyName, scope)];
      return typeof draft === 'string' ? draft : '';
    },
    setDraft(keyName, text, scope = editorScope(keyName)) {
      const next = String(text ?? '').slice(0, 12000);
      const field = Object.hasOwn(replyFields, keyName) && replyFields[keyName];
      const retained = field && replyKey(scope);
      if (retained) {
        retainReply(retained, { ...retainedReplies.get(retained), [field]: next });
        return;
      }
      return update(state => {
        const key = editorKey(keyName, scope);
        if (next) state.drafts[key] = next; else delete state.drafts[key];
      });
    },
    note(keyName) { load(); return typeof value.notes[editorKey(keyName)] === 'string' ? value.notes[editorKey(keyName)] : ''; },
    setNote(keyName, text) {
      return update(state => {
        const next = String(text ?? '').slice(0, 8000);
        if (next) state.notes[editorKey(keyName)] = next; else delete state.notes[editorKey(keyName)];
      });
    },
    objectState(objectKey) {
      load();
      if (!objectKey) return {};
      const scope = editorScope(objectKey);
      const saved = value.objectStates[editorKey(objectKey, scope)];
      const retained = retainedReplies.get(replyKey(scope));
      return { ...saved, ...(!saved?.focusKey ? retained?.editor : null) };
    },
    patchObjectState(objectKey, patch) {
      if (!objectKey || !patch || typeof patch !== 'object') return;
      const scope = editorScope(objectKey);
      const retained = patch.focusKey === 'native-reply' && replyKey(scope);
      const previous = retained && retainedReplies.get(retained);
      if (previous) {
        const { focusKey, selection, fieldScroll } = sanitizeObjectState(patch);
        retainReply(retained, { ...previous, editor: { focusKey, selection, fieldScroll } });
      }
      objectKey = editorKey(objectKey, scope);
      return update(state => {
        const prev = state.objectStates[objectKey] ?? {};
        const merged = {
          ...prev,
          ...patch,
          expandedL2: patch.expandedL2
            ? { ...(prev.expandedL2 ?? {}), ...patch.expandedL2 }
            : prev.expandedL2,
          updatedAt: Date.now(),
        };
        state.objectStates[objectKey] = sanitizeObjectState(merged);

      });
    },
    clearObjectFocus(objectKey) {
      if (!objectKey) return;
      objectKey = editorKey(objectKey);
      return update(state => {
        if (!state.objectStates[objectKey]) return;
        delete state.objectStates[objectKey].focusKey;
        delete state.objectStates[objectKey].selection;
      });
    },
    label(sessionId) { load(); return typeof value.labels[sessionId] === 'string' ? value.labels[sessionId] : ''; },
    setLabel(sessionId, label) {
      return update(state => {
        const next = String(label ?? '').trim().slice(0, 80);
        if (next) state.labels[sessionId] = next; else delete state.labels[sessionId];
      });
    },
    layoutFor(scope) { load(); return value.layout[scope] && typeof value.layout[scope] === 'object' ? value.layout[scope] : {}; },
    setLayoutFor(scope, positions) {
      return update(state => {
        state.layout[scope] = positions && typeof positions === 'object' ? positions : {};
        const scopes = Object.keys(state.layout);
        if (scopes.length > 24) delete state.layout[scopes[0]];
      });
    },
    tabs() {
      load();
      return [...value.openTabs];
    },
    openTab(tab) {
      const entry = tabEntry(tab);
      if (!entry) return;
      return update(state => {
        const index = state.openTabs.findIndex(item => item.key === entry.key);
        if (index >= 0) state.openTabs[index] = entry;
        else if (state.lastClosedTab?.tab.key === entry.key) restoreClosedTab(state, entry);
        else state.openTabs = [entry, ...state.openTabs].slice(0, Math.max(MAX_OPEN_TABS, state.openTabs.length));
      });
    },
    closeTab(tabKey) {
      load();
      const index = value.openTabs.findIndex(item => item.key === tabKey);
      if (index < 0) return null;
      const tab = value.openTabs[index];
      update(state => {
        state.lastClosedTab = {
          tab,
          index,
          previousKey: state.openTabs[index - 1]?.key,
          nextKey: state.openTabs[index + 1]?.key,
        };
        state.openTabs.splice(index, 1);
      });
      return tab;
    },
    lastClosedTab() { load(); return value.lastClosedTab?.tab ?? null; },
    undoCloseTab() {
      load();
      const tab = value.lastClosedTab?.tab;
      if (!tab) return null;
      update(state => { restoreClosedTab(state, tab); });
      return tab;
    },
    moveTab(tabKey, targetKey) {
      load();
      const from = value.openTabs.findIndex(item => item.key === tabKey);
      const to = value.openTabs.findIndex(item => item.key === targetKey);
      if (from < 0 || to < 0 || from === to) return false;
      update(state => {
        const [item] = state.openTabs.splice(from, 1);
        state.openTabs.splice(to, 0, item);
      });
      return true;
    },
    compare() { load(); return [...value.compare]; },
    toggleCompare(sessionId) {
      return update(state => {
        const current = state.compare;
        state.compare = current.includes(sessionId) ? current.filter(item => item !== sessionId)
          : [...current.slice(-1), sessionId];
        if (state.compare.length > 2) state.compare = state.compare.slice(-2);
      });
    },
    clearCompare() { return update(state => { state.compare = []; }); },
    resetSurface() { return update(state => { state.surface = 'overview'; state.focus = { level: 'project' }; }); },
  };
}
